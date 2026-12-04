import { createHash } from 'node:crypto';
import type { P05ChannelProvider } from '@fixlevelup/p03-contracts/p05';
import type { PoolClient } from 'pg';
import type { SingleCityContext } from '../../settings/geography/city-context.js';
import type { StaffEvidence } from '../intake/basis.js';
import { requestBasisSql } from './basis.js';
import { deny } from '../intake/errors.js';
import { isRegistryInstant } from './filters.js';
import type { RegistryQuery } from './filters.js';
import { SEARCH_RESULT_LIMIT } from '../search/contract.js';

interface RegistryPosition {
  readonly createdAt: string;
  readonly publicNumber: string;
}

export type CrmContractVersion = 'p06-v1' | 'p07-v1';

export interface RegistrySource {
  readonly code: string;
  readonly provider: P05ChannelProvider | null;
}

export interface RegistryItem extends RegistryPosition {
  readonly id: string;
  readonly type: string;
  readonly status: string;
  readonly version: number;
}

export interface RegistrySourceItem extends RegistryItem {
  readonly source: RegistrySource;
}

export interface RegistryRow extends RegistryItem {
  readonly evidenceId: string | null;
  readonly procedureRevision: string | null;
  readonly validUntil: Date | null;
  readonly sourceCode?: string;
  readonly sourceProvider?: P05ChannelProvider | null;
}

export const registryVisibleFields = `request.id, request.public_number::text AS "publicNumber",
  to_char(request.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
  request.type, request.status, request.row_version AS version,
  manual.id AS "evidenceId", manual.procedure_revision AS "procedureRevision", manual.valid_until AS "validUntil"`;

export const registryBasisJoins = `
  LEFT JOIN foundation.request_session_submits AS submit ON submit.request_id = request.id
  LEFT JOIN foundation.request_staff_evidence AS manual
    ON manual.request_id = request.id AND manual.purpose = 'MANUAL_INTAKE'`;

/**
 * The visibility predicate of every CRM read.
 *
 * The admitted profile controls whether the channel branch exists in the schema.
 */
export function registryVisibilitySql(requireCurrentDocument: boolean, hasChannelRequests: boolean): string {
  return requestBasisSql(requireCurrentDocument, hasChannelRequests);
}

export function readRegistryEvidence(row: Pick<RegistryRow,'evidenceId'|'procedureRevision'|'validUntil'>): StaffEvidence | null {
  if (row.evidenceId === null) { return null; }
  if (row.procedureRevision === null || row.validUntil === null) { return deny('NOT_READY'); }
  return { id:row.evidenceId,procedureRevision:row.procedureRevision,validUntil:row.validUntil };
}

const MIN_SCAN_SIZE = 30;
// A revoked-but-not-yet-expired external manual basis can make SQL candidates
// invisible only after the issuer check. Bound total candidates examined while
// the policy/consent locks are held; never return a partial page on exhaustion.
const MAX_REGISTRY_CANDIDATES = 512;

function cursorScope(city: SingleCityContext, query: RegistryQuery): string {
  return createHash('sha256').update(JSON.stringify([
    'p06-registry-v1', city.cityId, city.cityVersionId, query.from, query.to, query.status, query.urgency,
    query.categoryId, query.districtId, query.sourceId, query.contactMode, query.provider,
  ])).digest('hex');
}

const searchMatch = {
  number:'request.public_number = $2::bigint',
  name:'token.name_token = $2::bytea',
  phone:'token.phone_token = $2::bytea',
};

const searchJoin = `JOIN p06_crm.contact_search AS token ON token.request_id=request.id AND token.city_id=request.city_id
  AND token.contact_revision_id=request.current_contact_revision_id`;

/**
 * A phone search may expose the association even without returning the phone itself.
 *
 * Deliberately UNCHANGED by P07-01. The call-policy conjunct of core §6.3 is a
 * separate predicate (`callAllowedSql` in `registry/basis.ts`) that this slice only
 * provides: the dashboard `activeCallback` and the phone search must keep their exact
 * P05 semantics, and the `request_call_policies` table does not exist on the S3
 * snapshot at all. P07-01 therefore composes it NOWHERE on a read path — the column
 * exists, the rule is stated once, and the consumer that composes it belongs to a
 * later slice that owns call decisions. `readRequestBasis` answers "may this request be
 * seen", which is a different question from "may this person be called".
 */
export const livePhonePermission = `EXISTS (
  SELECT FROM foundation.request_preference_revisions AS preference
  JOIN foundation.phone_permission_events AS permission ON permission.request_id=preference.request_id
  WHERE preference.request_id=request.id AND preference.id=request.current_preference_revision_id
    AND preference.contact_mode='PHONE' AND permission.contact_revision_id=request.current_contact_revision_id
    AND permission.purpose='REQUEST_SERVICE_CALL' AND permission.action='GIVEN'
    AND NOT EXISTS (SELECT FROM foundation.phone_permission_events AS revoked WHERE revoked.supersedes_given_id=permission.id)
)`;

export async function readRegistrySearch(client: PoolClient, cityId: string,
  query: { kind:'number'; key:string } | { kind:'name'|'phone'; key:Buffer },
  isCurrent: ((evidence: StaffEvidence) => boolean) | undefined, hasChannelRequests = false) {
  const byContact = query.kind !== 'number';
  const from = `FROM foundation.requests AS request ${byContact ? searchJoin : ''}`;
  const selection = `SELECT ${registryVisibleFields} ${from} ${registryBasisJoins}
    WHERE request.city_id=$1 ${byContact ? 'AND token.city_id=$1' : ''} AND ${searchMatch[query.kind]}
      AND ${registryVisibilitySql(byContact, hasChannelRequests)} ${query.kind === 'phone' ? `AND ${livePhonePermission}` : ''}`;
  const order = byContact ? 'token' : 'request';
  const wanted = await collectSearchMatches(client,selection,order,[cityId,query.key],isCurrent);
  if (!wanted.length) { return { items:[],manualEvidence:[],truncated:false }; }
  // Lock only the bounded final set in one globally ordered pass. RC then verifies
  // the live index and source again after any wait on those rows.
  const ids = wanted.map(row => row.id);
  await client.query('SELECT id FROM foundation.requests WHERE id=ANY($1::uuid[]) AND city_id=$2 ORDER BY id FOR SHARE', [ids,cityId]);
  const { rows } = await client.query<RegistryRow>(`${selection}
    AND request.id=ANY($3::uuid[]) ORDER BY request.created_at DESC, request.public_number DESC`,[cityId,query.key,ids]);
  if (rows.length !== ids.length) { return deny('NOT_READY'); }
  const manualEvidence: StaffEvidence[] = [];
  for (const row of rows) {
    const evidence = readRegistryEvidence(row);
    if (evidence) { manualEvidence.push(evidence); }
  }
  const items = rows.slice(0,SEARCH_RESULT_LIMIT).map(({id,publicNumber,createdAt,type,status,version}) =>
    ({id,publicNumber,createdAt,type,status,version}));
  return { items,manualEvidence,truncated:rows.length > SEARCH_RESULT_LIMIT };
}

async function collectSearchMatches(client: PoolClient, selection: string, order: 'token'|'request', bind: [string,string|Buffer],
  isCurrent: ((evidence: StaffEvidence) => boolean) | undefined) {
  const batchSize = 64;
  const visible: RegistryRow[] = [];
  let after: RegistryPosition | undefined;
  for (let batch = 0; batch < 8; batch++) {
    const cursor = after ? `AND (${order}.created_at,${order}.public_number) < ($3::timestamptz,$4::bigint)` : '';
    const { rows } = await client.query<RegistryRow>(`${selection} ${cursor}
      ORDER BY ${order}.created_at DESC,${order}.public_number DESC LIMIT ${String(batchSize)}`,
    after ? [...bind,after.createdAt,after.publicNumber] : bind);
    for (const row of rows) {
      const evidence = readRegistryEvidence(row);
      if (evidence && !isCurrent?.(evidence)) { continue; }
      visible.push(row);
      if (visible.length > SEARCH_RESULT_LIMIT) { return visible; }
    }
    if (rows.length < batchSize) { return visible; }
    after = rows.at(-1);
  }
  return deny('NOT_READY');
}

function cursorPosition(cursor: string, scope: string): RegistryPosition {
  const [createdAt, publicNumber, digest, extra] = cursor.split('~', 4);
  if (extra !== undefined || digest !== scope || createdAt === undefined || !isRegistryInstant(createdAt)
    || publicNumber === undefined || !/^[1-9]\d{0,18}$/.test(publicNumber)
    || BigInt(publicNumber) > 9223372036854775807n) {
    return deny('INVALID_REQUEST');
  }
  return { createdAt, publicNumber };
}

async function scanRegistry(client: Pick<PoolClient, 'query'>, city: SingleCityContext, query: RegistryQuery,
  after: RegistryPosition | null, scanSize: number, hasChannelRequests: boolean,
  contractVersion: CrmContractVersion = 'p06-v1') {
  const values: (string | number)[] = [city.cityId];
  const predicates = ['request.city_id = $1'];
  const bind = (value: string | number): string => '$' + String(values.push(value));
  const filters = [
    ['request.created_at >=', query.from],
    ['request.created_at <', query.to],
    ['request.status =', query.status],
    ['appliance.category_id =', query.categoryId],
    ['address.district_id =', query.districtId],
    ['preference.urgency =', query.urgency],
    ['preference.contact_mode =', query.contactMode === 'CHANNEL' ? 'MESSENGER' : query.contactMode],
    ['source.source_entry_id =', query.sourceId],
    // A channel request has no `request_channel_choices` row: its provider lives in
    // the origin. Filtering on `channel.provider` alone would hide every `C` request
    // from a provider filter (contract 7.2).
    [hasChannelRequests ? 'coalesce(channel.provider, origin.provider) =' : 'channel.provider =', query.provider],
  ] as const;
  for (const [expression, value] of filters) {
    if (value !== null) { predicates.push(expression + ' ' + bind(value)); }
  }
  if (after !== null) {
    predicates.push(`(request.created_at, request.public_number) < (${bind(after.createdAt)}::timestamptz, ${bind(after.publicNumber)}::bigint)`);
  }
  const sourceFields = contractVersion === 'p07-v1'
    ? `, source_entry.code AS "sourceCode", ${hasChannelRequests ? 'coalesce(channel.provider, origin.provider)' : 'channel.provider'} AS "sourceProvider"`
    : '';
  const sourceJoin = contractVersion === 'p07-v1'
    ? 'LEFT JOIN foundation.reference_entries AS source_entry ON source_entry.id = source.source_entry_id'
    : '';
  const { rows } = await client.query<RegistryRow>(`
    SELECT ${registryVisibleFields}${sourceFields}
    FROM foundation.requests AS request
    LEFT JOIN foundation.request_appliance_revisions AS appliance
      ON appliance.request_id = request.id AND appliance.id = request.current_appliance_revision_id
    LEFT JOIN foundation.request_address_revisions AS address
      ON address.request_id = request.id AND address.id = request.current_address_revision_id
    LEFT JOIN foundation.request_preference_revisions AS preference
      ON preference.request_id = request.id AND preference.id = request.current_preference_revision_id
    LEFT JOIN foundation.request_intake_provenance AS source ON source.request_id = request.id
    ${sourceJoin}
    LEFT JOIN foundation.request_channel_choices AS channel ON channel.request_id = request.id
    ${hasChannelRequests ? 'LEFT JOIN foundation.request_channel_origins AS origin ON origin.request_id = request.id' : ''}
    ${registryBasisJoins}
    WHERE ${predicates.join(' AND ')} AND ${registryVisibilitySql(false, hasChannelRequests)}
    ORDER BY request.created_at DESC, request.public_number DESC
    LIMIT ${bind(scanSize)}
  `, values);
  return rows;
}

/** The caller authorizes the city and holds the legal document lock through the final proof. */
export async function readVisibleRegistry(client: PoolClient, city: SingleCityContext, query: RegistryQuery,
  isCurrent: ((evidence: StaffEvidence) => boolean) | undefined, hasChannelRequests = false,
  contractVersion: CrmContractVersion = 'p06-v1') {
  const scope = cursorScope(city, query);
  let after = query.cursor === null ? null : cursorPosition(query.cursor, scope);
  const visible: (RegistryItem | RegistrySourceItem)[] = [];
  const scanSize = Math.max(MIN_SCAN_SIZE, query.limit + 1);
  const manualEvidence: StaffEvidence[] = [];
  let scanned = 0;
  while (visible.length <= query.limit) {
    const remaining = MAX_REGISTRY_CANDIDATES - scanned;
    const batchLimit = Math.min(scanSize, remaining + 1);
    const rows = await scanRegistry(client, city, query, after, batchLimit, hasChannelRequests, contractVersion);
    const exhausted = rows.length > remaining;
    const candidates = exhausted ? rows.slice(0, remaining) : rows;
    for (const row of candidates) {
      const evidence = readRegistryEvidence(row);
      if (evidence) {
        if (!isCurrent?.(evidence)) { continue; }
        manualEvidence.push(evidence);
      }
      const { id, publicNumber, createdAt, type, status, version } = row;
      if (contractVersion === 'p07-v1') {
        if (typeof row.sourceCode !== 'string') { return deny('NOT_READY'); }
        visible.push({ id, publicNumber, createdAt, type, status, version,
          source: { code: row.sourceCode, provider: row.sourceProvider ?? null } });
      } else {
        visible.push({ id, publicNumber, createdAt, type, status, version });
      }
      if (visible.length > query.limit) { break; }
    }
    scanned += candidates.length;
    // A complete requested page is enough; its cursor is based only on visible
    // rows. Otherwise, a sentinel beyond the candidate budget proves that the
    // remaining page cannot be established within the bounded work budget.
    if (visible.length > query.limit) { break; }
    if (exhausted) { return deny('NOT_READY'); }
    const lastScanned = candidates.at(-1);
    if (rows.length < batchLimit || lastScanned === undefined) { break; }
    if (scanned >= MAX_REGISTRY_CANDIDATES) { return deny('NOT_READY'); }
    after = lastScanned;
  }
  const items = visible.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items, manualEvidence,
    nextCursor: visible.length > query.limit && last !== undefined
      ? `${last.createdAt}~${last.publicNumber}~${scope}` : null,
  };
}
