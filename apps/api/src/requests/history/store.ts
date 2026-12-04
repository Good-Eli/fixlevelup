/**
 * P07-01b · channel history read (docs/P07-01-CONTRACT.md §6).
 *
 * Two things make this module small and its behaviour hard to get wrong:
 *
 *   1. **The projection is the contract.** A client sees a public number and a
 *      coarse client status. The internal status name, the request id, the city, the
 *      address and the phone number never leave the server, so a page cannot leak
 *      what a later field rename would expose.
 *   2. **The cursor carries its own scope.** The opaque cursor is bound to the
 *      identity, the binding and the cross-channel mode, so a page cannot mix two
 *      different volumes — a mode change invalidates the cursor instead of silently
 *      returning a mixed page (contract §6, rule 5).
 *
 * The scope is a digest, not a signature: it is compared against a value recomputed
 * from the CURRENT binding, so a forged cursor cannot widen the scope — it simply
 * fails to match and the caller is told to start over.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07HistoryItem, P07HistoryPage } from '@fixlevelup/p03-contracts/p07';
import { clientStatusOf } from './status.js';
import { deny } from '../intake/errors.js';
import { hasChannelConnectionControls } from '../intake/channel-availability.js';
import { bindingSuccessorCtes } from '../identity/binding-successors.js';

/** Page size bounds; the upper one keeps one response bounded. */
export const P07_HISTORY_DEFAULT_LIMIT = 20;
export const P07_HISTORY_MAX_LIMIT = 50;

const CURSOR_NAMESPACE = 'p07-history-v2';
const SEPARATOR = '~';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/**
 * `public_number` is a `bigint` in SQL, so a cursor value longer than the type's
 * digits would fail the cast with `22003` and surface as `NOT_READY` (503) — a server
 * error for a client-supplied string. The bound is enforced here, where a forged
 * cursor becomes `INVALID_REQUEST` (400) like any other malformed one.
 */
const PUBLIC_NUMBER = /^\d{1,19}$/;

interface Scope {
  readonly identityId: string;
  /** The current immutable binding id changes with each version (Г3 and consent). */
  readonly bindingId: string;
  readonly mode: string;
  readonly limit: number;
}

/**
 * The digest that binds a cursor to one reading context.
 *
 * `mode` is part of it on purpose: switching a binding between `ALLOWED` and
 * `LOCAL_ONLY` changes the set of visible rows, so an old cursor would otherwise
 * resume at a position that means something different in the new set.
 */
function scopeDigest(scope: Scope): string {
  const hash = createHash('sha256');
  for (const part of [CURSOR_NAMESPACE, scope.identityId, scope.bindingId, scope.mode, String(scope.limit)]) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex').slice(0, 32);
}

export interface HistoryPosition {
  readonly createdAt: string;
  readonly publicNumber: string;
  /** Checked against the graph and legal basis in the same SQL snapshot as the page. */
  readonly visibilityDigest?: string;
}

/** Parses the cursor and checks its root binding before the query checks its graph scope. */
export function readCursor(cursor: string | null, scope: Scope): HistoryPosition | null {
  if (cursor === null) { return null; }
  const parts = cursor.split(SEPARATOR);
  if (parts.length !== 3) { return deny('INVALID_REQUEST'); }
  const [createdAt, publicNumber, digest] = parts;
  if (createdAt === undefined || publicNumber === undefined || digest === undefined) { return deny('INVALID_REQUEST'); }
  if (!INSTANT.test(createdAt) || !PUBLIC_NUMBER.test(publicNumber)
    || BigInt(publicNumber) > 9223372036854775807n) { return deny('INVALID_REQUEST'); }
  if (!/^[a-f0-9]{96}$/.test(digest) || !digest.startsWith(scopeDigest(scope))) { return deny('INVALID_REQUEST'); }
  return { createdAt, publicNumber, visibilityDigest: digest.slice(32) };
}

export function writeCursor(position: HistoryPosition, scope: Scope): string {
  return [position.createdAt, position.publicNumber, scopeDigest(scope) + (position.visibilityDigest ?? '')].join(SEPARATOR);
}

/** Clamps the requested page size; a bad value is a client error, not a silent 20. */
export function readLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) { return deny('INVALID_REQUEST'); }
  return Math.min(limit, P07_HISTORY_MAX_LIMIT);
}

interface HistoryRow {
  readonly publicNumber: string;
  readonly status: string;
  readonly createdAt: string;
}

/**
 * D25's local and cross-channel reachability are independent.
 *
 * §4.7 adds a THIRD condition for a request whose access basis is the А3 phone
 * binding (`origin.created_event_id IS NOT NULL`): the customer's own confirmation
 * must still describe the CURRENT contact revision, and the origin's endpoint must
 * still be the one bound to this identity. A stale origin stays for audit, but the
 * client's access closes when the contact changes or the binding is revoked — an
 * identity match alone is not enough, and neither is a cross-channel walk.
 *
 * "A suitable attestation exists" is NOT the question. The origin names ONE chain
 * (`created_event_id`, `proof_id`, `endpoint_id`) and the read has to check that the
 * attestation belongs to THAT chain: the same event, the same proof and the consumed
 * invitation the event spent. `request_channel_origins` is keyed by `request_id`, so
 * the join is deterministic — there is exactly one origin and one chain per request.
 * Without the link a confirmation of some other binding of the same request (or of a
 * superseded one) would keep this origin open.
 */
export const HISTORY_VISIBILITY_SQL = `(
  (
    (origin.endpoint_id=$2 AND EXISTS (SELECT FROM local_walk WHERE identity_id=origin.identity_id))
    OR EXISTS (SELECT FROM cross_walk WHERE identity_id=origin.identity_id)
  )
  AND EXISTS (SELECT FROM foundation.consent_records consent
    WHERE consent.id=origin.consent_id
      AND consent.purpose='REQUEST_PROCESSING'
      AND consent.action='GIVEN'
      AND NOT EXISTS (SELECT FROM foundation.consent_records revoked WHERE revoked.supersedes_id=consent.id))
  AND (
    origin.created_event_id IS NULL
    OR EXISTS (SELECT FROM foundation.request_contact_attestations attestation
        JOIN foundation.request_phone_link_challenges invitation
          ON invitation.id=attestation.invitation_id
        WHERE attestation.request_id=origin.request_id
          AND attestation.contact_revision_id=request.current_contact_revision_id
          AND attestation.state='CLIENT_CONFIRMED' AND attestation.source='CHANNEL'
          AND attestation.event_id=origin.created_event_id
          AND attestation.proof_id=origin.proof_id
          AND invitation.request_id=origin.request_id
          AND invitation.contact_revision_id=attestation.contact_revision_id
          AND invitation.state='CONSUMED'
          AND invitation.consumed_event_id=origin.created_event_id
          AND invitation.consumed_proof_id=origin.proof_id
          AND invitation.consumed_endpoint_id=origin.endpoint_id)
  )
)`;

/** The database, not the supplied mode, determines which bases are still effective. */
function activeBindingsSql(hasControls: boolean): string {
  return `
  SELECT binding.id,binding.identity_id,binding.endpoint_id,binding.binding_version,binding.cross_channel_mode,
    CASE WHEN binding.cross_channel_mode='ALLOWED' THEN CASE
      WHEN binding.cross_channel_basis='PLATFORM_UNRESTRICTED' AND connection.provider='TG' THEN 'TG'
      WHEN binding.cross_channel_basis='CUSTOMER_CONSENT' AND connection.provider='MAX' AND consent.id IS NOT NULL
        AND EXISTS (SELECT FROM foundation.legal_documents document WHERE document.id=consent.document_id
          AND document.current_version_id=consent.document_version_id
          AND document.purpose='CROSS_CHANNEL_IDENTITY' AND document.kind='CONSENT_FORM')
        AND NOT EXISTS (SELECT FROM foundation.consent_records revoked WHERE revoked.supersedes_id=consent.id)
        THEN concat('MAX:',consent.id,':',consent.document_version_id)
    END END AS cross_basis
  FROM foundation.endpoint_bindings binding
  JOIN foundation.channel_endpoints endpoint ON endpoint.id=binding.endpoint_id AND endpoint.state='ACTIVE'
  JOIN foundation.channel_connections connection ON connection.id=endpoint.connection_id AND connection.state='ACTIVE'
  ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls connection_ctl ON connection_ctl.connection_id=connection.id' : ''}
  LEFT JOIN foundation.consent_records consent ON consent.id=binding.cross_channel_consent_id
    AND consent.channel_endpoint_id=endpoint.id AND consent.purpose='CROSS_CHANNEL_IDENTITY'
    AND consent.source='CHANNEL' AND consent.action='GIVEN'
  WHERE binding.state='ACTIVE'${hasControls ? `
    -- P07-06 §4.4 п.6: a connection in maintenance contributes no active binding.
    AND coalesce(connection_ctl.maintenance,false)=false` : ''}`;
}

/**
 * Read under the caller's admission locks. One statement supplies one snapshot for
 * graph, consent, cursor scope and page, including when there are no visible rows.
 */
export async function readChannelPage(client: PoolClient, input: {
  readonly identityId: string; readonly endpointId: string; readonly mode: string;
  readonly bindingId: string; readonly position: HistoryPosition | null; readonly limit: number;
}): Promise<P07HistoryPage> {
  const hasControls = await hasChannelConnectionControls(client);
  const { rows: [result] } = await client.query<{ overflow: boolean; visibility: string; page: HistoryRow[] }>(`
    WITH RECURSIVE active_bindings AS NOT MATERIALIZED (${activeBindingsSql(hasControls)}),
    root AS (
      SELECT id,binding_version,cross_basis FROM active_bindings
      WHERE id=$3 AND endpoint_id=$2 AND identity_id=$1 AND cross_channel_mode=$7
    ), ${bindingSuccessorCtes('all')}, edges AS (
      SELECT chain.edge_id,chain.identity_id,chain.prior_identity_id,chain.endpoint_id,active.id AS binding_id,active.cross_basis
      FROM binding_chain chain JOIN active_bindings active ON active.id=chain.binding_id
    ), local_walk(identity_id,depth) AS (
      SELECT $1::uuid,0 FROM root
      UNION
      SELECT edges.prior_identity_id,local_walk.depth+1 FROM local_walk
      JOIN edges ON edges.identity_id=local_walk.identity_id AND edges.endpoint_id=$2 AND edges.binding_id=$3
      WHERE local_walk.depth<33
    ), cross_walk(identity_id,depth) AS (
      SELECT $1::uuid,0 FROM root WHERE root.cross_basis IS NOT NULL
      UNION
      SELECT edges.prior_identity_id,cross_walk.depth+1 FROM cross_walk
      JOIN edges ON edges.identity_id=cross_walk.identity_id AND edges.cross_basis IS NOT NULL
      WHERE cross_walk.depth<33
    ), scope AS (
      SELECT root.binding_version,root.cross_basis,
        EXISTS (SELECT FROM local_walk WHERE depth=33) OR EXISTS (SELECT FROM cross_walk WHERE depth=33) AS overflow,
        (SELECT jsonb_agg(jsonb_build_array(edges.edge_id,edges.binding_id,local_access.allowed,cross_access.allowed,
            CASE WHEN cross_access.allowed THEN edges.cross_basis END) ORDER BY edges.edge_id,edges.binding_id)
         FROM edges
         CROSS JOIN LATERAL (SELECT edges.endpoint_id=$2 AND edges.binding_id=$3
           AND EXISTS (SELECT FROM local_walk WHERE identity_id=edges.identity_id) AS allowed) local_access
         CROSS JOIN LATERAL (SELECT edges.cross_basis IS NOT NULL
           AND EXISTS (SELECT FROM cross_walk WHERE identity_id=edges.identity_id) AS allowed) cross_access
         WHERE local_access.allowed OR cross_access.allowed) AS active_edges
      FROM root
    )
    SELECT scope.overflow,jsonb_build_array(scope.binding_version,scope.cross_basis,scope.active_edges)::text AS visibility,
      coalesce((SELECT jsonb_agg(row_to_json(page) ORDER BY page."createdAt" DESC,page."publicNumber"::bigint DESC)
        FROM (
          SELECT request.public_number::text AS "publicNumber",request.status,
            to_char(request.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
          FROM foundation.request_channel_origins origin JOIN foundation.requests request ON request.id=origin.request_id
          WHERE NOT scope.overflow AND ${HISTORY_VISIBILITY_SQL}
            AND ($4::timestamptz IS NULL OR (request.created_at,request.public_number)<($4::timestamptz,$5::bigint))
          ORDER BY request.created_at DESC,request.public_number DESC LIMIT $6
        ) page), '[]'::jsonb) AS page
    FROM scope`, [input.identityId, input.endpointId, input.bindingId, input.position?.createdAt ?? null,
    input.position?.publicNumber ?? null, input.limit + 1, input.mode]);
  if (!result) { return deny('BINDING_REVOKED'); }
  if (result.overflow) { return deny('NOT_READY'); }
  const visibilityDigest = createHash('sha256').update(result.visibility, 'utf8').digest('hex');
  if (input.position && input.position.visibilityDigest !== visibilityDigest) { return deny('INVALID_REQUEST'); }

  const page = result.page.slice(0, input.limit);
  const items: P07HistoryItem[] = page.map((row) => ({
    publicNumber: row.publicNumber,
    clientStatus: clientStatusOf(row.status),
  }));
  const last = page.at(-1);
  const nextCursor = result.page.length > input.limit && last !== undefined
    ? writeCursor({ createdAt: last.createdAt, publicNumber: last.publicNumber, visibilityDigest }, input)
    : null;
  return { items, nextCursor };
}

/** True when the value is a well-formed identifier the cursor may carry. */
export function isHistoryIdentity(value: string): boolean {
  return UUID.test(value);
}
