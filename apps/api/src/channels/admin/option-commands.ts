import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { refuse } from './errors.js';
import {
  commit, currentPolicy, expectVersion, lockCatalogPointer, lockConnectionKeys, lockConnections, lockControls, replayed,
  resourceLock,
} from './journal.js';
import type { AdminActor, ChannelAdminConfig, CommandRequest } from './journal.js';
import { blockerCode, evaluateReadiness } from './readiness.js';
import type {
  AppliedOutcome, ChannelProvider, CreateChannelOptionDraftBody, PublishChannelCatalogBody, ReadinessBlocker,
  UpdateChannelOptionDraftBody, UpdateChannelPolicyBody, ValidateChannelPublicationBody, ValidateChannelPublicationDTO,
} from './types.js';

/** Option drafts, catalog publication and channel policy (docs/P07-06-CONTRACT.md §4.2, §4.4 п.1/п.3, §4.5). */

interface OptionVersionRow {
  id: string; option_id: string; provider: ChannelProvider; revision: string; lifecycle: 'DRAFT' | 'FINALIZED';
  offer_enabled: boolean; connection_id: string | null; display_label: string; display_order: number; row_version: string;
}
const VERSION_COLUMNS = `id, option_id, provider, revision::text, lifecycle, offer_enabled, connection_id, display_label,
  display_order, row_version::text`;

/** A draft may reference only an existing connection of the same provider (pre-check before the guard trigger). */
async function checkConnectionRef(client: PoolClient, provider: ChannelProvider, connectionId: string | null): Promise<void> {
  if (connectionId === null) { return; }
  const row = (await client.query<{ provider: string }>('SELECT provider FROM foundation.channel_connections WHERE id = $1',
    [connectionId])).rows[0];
  if (!row || row.provider !== provider) { refuse('CHANNEL_EVIDENCE_INVALID'); }
}

export async function createChannelOptionDraft(client: PoolClient, actor: AdminActor, provider: ChannelProvider,
  request: CommandRequest<CreateChannelOptionDraftBody>): Promise<AppliedOutcome> {
  await resourceLock(client, `p07-adm:opt-draft:${provider}`);
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  const option = (await client.query<{ id: string }>('SELECT id FROM foundation.customer_channel_options WHERE provider = $1',
    [provider])).rows[0];
  if (!option) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const draft = await client.query(`SELECT 1 FROM foundation.customer_channel_option_versions
    WHERE option_id = $1 AND lifecycle = 'DRAFT'`, [option.id]);
  if (draft.rowCount !== 0) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  const body = request.body;
  await checkConnectionRef(client, provider, body.connectionId);
  const next = (await client.query<{ revision: string }>(`SELECT (coalesce(max(revision), 0) + 1)::text AS revision
    FROM foundation.customer_channel_option_versions WHERE option_id = $1`, [option.id])).rows[0];
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.customer_channel_option_versions
      (id, option_id, provider, revision, lifecycle, offer_enabled, connection_id, purpose_bundle, display_label,
       display_order, admin_reason, created_by, row_version)
    VALUES ($1, $2, $3, $4, 'DRAFT', $5, $6, $7, $8, $9, $10, $11, 1)`,
  [id, option.id, provider, Number(next?.revision ?? '1'), body.offerEnabled, body.connectionId, body.purposeBundle,
    body.displayLabel, body.displayOrder, body.reason, actor.staffId]);
  return commit(client, actor, request, { entityId: id, rowVersion: 1 }, {
    reason: body.reason, provider, optionVersionId: id, offerEnabled: body.offerEnabled, connectionId: body.connectionId });
}

export async function updateChannelOptionDraft(client: PoolClient, actor: AdminActor, provider: ChannelProvider, draftId: string,
  request: CommandRequest<UpdateChannelOptionDraftBody>): Promise<AppliedOutcome> {
  const row = (await client.query<OptionVersionRow>(`SELECT ${VERSION_COLUMNS}
    FROM foundation.customer_channel_option_versions WHERE id = $1 AND provider = $2 FOR NO KEY UPDATE`,
  [draftId, provider])).rows[0];
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!row) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  expectVersion(request, Number(row.row_version));
  if (row.lifecycle !== 'DRAFT') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  const body = request.body;
  if (body.connectionId !== undefined) { await checkConnectionRef(client, provider, body.connectionId); }
  const rowVersion = Number(row.row_version) + 1;
  const next = {
    offerEnabled: body.offerEnabled ?? row.offer_enabled,
    connectionId: body.connectionId === undefined ? row.connection_id : body.connectionId,
    displayLabel: body.displayLabel ?? row.display_label,
    displayOrder: body.displayOrder ?? row.display_order,
  };
  await client.query(`UPDATE foundation.customer_channel_option_versions
    SET offer_enabled = $2, connection_id = $3, display_label = $4, display_order = $5, admin_reason = $6, row_version = $7
    WHERE id = $1`, [draftId, next.offerEnabled, next.connectionId, next.displayLabel, next.displayOrder, body.reason, rowVersion]);
  return commit(client, actor, request, { entityId: draftId, rowVersion }, {
    reason: body.reason, provider, optionVersionId: draftId,
    old: { offerEnabled: row.offer_enabled, connectionId: row.connection_id, displayLabel: row.display_label, displayOrder: row.display_order },
    new: next });
}

interface EntryRow extends OptionVersionRow { catalog_id: string }

async function catalogEntries(client: Pick<PoolClient, 'query'>, catalogId: string): Promise<EntryRow[]> {
  return (await client.query<EntryRow>(`SELECT e.catalog_id, v.id, v.option_id, v.provider, v.revision::text, v.lifecycle,
      v.offer_enabled, v.connection_id, v.display_label, v.display_order, v.row_version::text
    FROM foundation.channel_offer_catalog_entries e
    JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
    WHERE e.catalog_id = $1 ORDER BY v.provider`, [catalogId])).rows;
}

/** Blockers of one candidate version; disabled versions publish without a healthy connection. */
async function candidateBlockers(client: PoolClient, config: ChannelAdminConfig, version: OptionVersionRow): Promise<readonly ReadinessBlocker[]> {
  if (!version.offer_enabled) { return []; }
  if (version.connection_id === null) { return [{ layer: 'B', code: 'CHANNEL_EVIDENCE_MISSING' }]; }
  const verdict = await evaluateReadiness(client, { connectionId: version.connection_id }, config.environment);
  return verdict.blockers;
}

export async function publishChannelCatalog(client: PoolClient, actor: AdminActor, config: ChannelAdminConfig,
  request: CommandRequest<PublishChannelCatalogBody>): Promise<AppliedOutcome> {
  const body = request.body;
  // (1) catalog pointer FOR UPDATE → drafts FOR NO KEY UPDATE (TOCTOU with UpdateChannelOptionDraft).
  const pointer = await lockCatalogPointer(client, 'UPDATE');
  const drafts = (await client.query<OptionVersionRow>(`SELECT ${VERSION_COLUMNS}
    FROM foundation.customer_channel_option_versions WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`,
  [[...body.draftIds]])).rows;
  const current = await catalogEntries(client, pointer.catalogId);
  const byProvider = new Map<ChannelProvider, OptionVersionRow>(current.map(row => [row.provider, row]));
  for (const draft of drafts) { byProvider.set(draft.provider, draft); }
  const enabledConnections = [...byProvider.values()]
    .filter(row => row.offer_enabled && row.connection_id !== null).map(row => row.connection_id as string);
  // (2) SHARED → (5) KEY SHARE → (6) SHARE, each by ascending connection id.
  await lockConnectionKeys(client, enabledConnections, 'shared');
  await lockConnections(client, enabledConnections, 'KEY SHARE');
  const controls = await lockControls(client, enabledConnections, 'SHARE');
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  expectVersion(request, pointer.rowVersion);
  if (drafts.length !== body.draftIds.length) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  if (new Set(drafts.map(draft => draft.provider)).size !== drafts.length) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  for (const draft of drafts) {
    if (draft.lifecycle !== 'DRAFT') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
    if (body.expectedDraftVersions[draft.id] !== Number(draft.row_version)) { return refuse('PRECONDITION_FAILED'); }
  }
  const blockers: ReadinessBlocker[] = [];
  for (const draft of drafts) { blockers.push(...await candidateBlockers(client, config, draft)); }
  // Carried-over enabled entries: only maintenance is checked; readiness is filtered at offer time.
  const draftProviders = new Set(drafts.map(draft => draft.provider));
  for (const row of current) {
    if (draftProviders.has(row.provider) || !row.offer_enabled || row.connection_id === null) { continue; }
    if (controls.find(control => control.connectionId === row.connection_id)?.maintenance === true) {
      blockers.push({ layer: 'B', code: 'CHANNEL_MAINTENANCE_CONFLICT', detail: row.provider });
    }
  }
  if (blockers.length > 0) { return refuse(blockerCode(blockers), blockers); }
  const enabledAfter = [...byProvider.values()].filter(row => row.offer_enabled).length;
  if (config.composition === 'R' && enabledAfter === 0 && config.callbackOnlyProfileAccepted !== true) {
    return refuse('CHANNEL_LAST_OFFER_GUARD');
  }
  for (const draft of drafts) {
    const finalized = await client.query(`UPDATE foundation.customer_channel_option_versions
      SET lifecycle = 'FINALIZED', finalized_at = clock_timestamp(), row_version = row_version + 1
      WHERE id = $1 AND row_version = $2 AND lifecycle = 'DRAFT'`, [draft.id, Number(draft.row_version)]);
    if (finalized.rowCount !== 1) { return refuse('PRECONDITION_FAILED'); }
  }
  const catalogId = randomUUID();
  await client.query(`INSERT INTO foundation.channel_offer_catalog_versions (id, revision, previous_id, reason, created_by)
    VALUES ($1, $2, $3, $4, $5)`, [catalogId, pointer.revision + 1, pointer.catalogId, body.reason, actor.staffId]);
  for (const row of [...byProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider))) {
    await client.query(`INSERT INTO foundation.channel_offer_catalog_entries (catalog_id, option_version_id, option_id, provider)
      VALUES ($1, $2, $3, $4)`, [catalogId, row.id, row.option_id, row.provider]);
  }
  const rowVersion = pointer.rowVersion + 1;
  await client.query(`UPDATE foundation.channel_offer_catalog_current
    SET catalog_id = $1, row_version = $2, updated_at = clock_timestamp() WHERE singleton`, [catalogId, rowVersion]);
  // Outbox invalidation of the published catalog; no handler consumes it in 06a.
  await client.query(`INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
    VALUES ($1, $2, 'P07_CHANNEL_CATALOG_PUBLISHED', $3::jsonb)`,
  [randomUUID(), catalogId, JSON.stringify({ catalogId, revision: pointer.revision + 1, previousCatalogId: pointer.catalogId })]);
  return commit(client, actor, request, { entityId: catalogId, rowVersion }, {
    reason: body.reason, previousCatalogId: pointer.catalogId, catalogId, revision: pointer.revision + 1,
    finalizedDraftIds: drafts.map(draft => draft.id),
    entries: [...byProvider.values()].map(row => ({ provider: row.provider, optionVersionId: row.id,
      offerEnabled: row.offer_enabled, connectionId: row.connection_id })) });
}

/** Dry run of a publication: no locks, no journal, no writes, no external probes. */
export async function validateChannelPublication(client: PoolClient, config: ChannelAdminConfig,
  body: ValidateChannelPublicationBody): Promise<ValidateChannelPublicationDTO> {
  const pointer = (await client.query<{ catalog_id: string; row_version: string }>(`SELECT catalog_id, row_version::text
    FROM foundation.channel_offer_catalog_current WHERE singleton`)).rows[0];
  const currentCatalogVersion = Number(pointer?.row_version ?? '0');
  const drafts = (await client.query<OptionVersionRow>(`SELECT ${VERSION_COLUMNS}
    FROM foundation.customer_channel_option_versions WHERE id = ANY($1::uuid[]) ORDER BY provider`, [[...body.draftIds]])).rows;
  if (drafts.length !== body.draftIds.length) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  if (new Set(drafts.map(draft => draft.provider)).size !== drafts.length) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const current = pointer ? await catalogEntries(client, pointer.catalog_id) : [];
  const byProvider = new Map<ChannelProvider, OptionVersionRow>(current.map(row => [row.provider, row]));
  for (const draft of drafts) { byProvider.set(draft.provider, draft); }
  const enabledAfter = [...byProvider.values()].filter(row => row.offer_enabled).length;
  const lastOfferBlocked = config.composition === 'R' && enabledAfter === 0 && config.callbackOnlyProfileAccepted !== true;
  const items = [];
  for (const draft of drafts) {
    const blockers: ReadinessBlocker[] = draft.lifecycle === 'DRAFT' ? [...await candidateBlockers(client, config, draft)]
      : [{ layer: 'B', code: 'CHANNEL_EVIDENCE_CONFLICT', detail: 'NOT_DRAFT' }];
    if (lastOfferBlocked) {
      blockers.push({ layer: 'B', code: 'CHANNEL_LAST_OFFER_GUARD' });
    }
    items.push({ provider: draft.provider, optionVersionId: draft.id, publishable: blockers.length === 0, blockers });
  }
  return {
    valid: !lastOfferBlocked && currentCatalogVersion === body.expectedCatalogVersion && items.every(item => item.publishable),
    currentCatalogVersion,
    items,
  };
}

export async function updateChannelPolicy(client: PoolClient, actor: AdminActor,
  request: CommandRequest<UpdateChannelPolicyBody>): Promise<AppliedOutcome> {
  // (7) policy pointer FOR UPDATE.
  const current = await currentPolicy(client, true);
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  expectVersion(request, current.rowVersion);
  const body = request.body;
  const id = randomUUID();
  const revision = current.revision + 1;
  await client.query(`INSERT INTO foundation.channel_policy_versions
      (id, revision, inactivity_months, proof_ttl_minutes, callback_daily_limit, ctech_ttl_hours, clive_ttl_days,
       d_ttl_days, reason, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
  [id, revision, body.inactivityMonths, body.proofTtlMinutes, body.callbackDailyLimit, body.ctechTtlHours,
    body.cliveTtlDays, body.dTtlDays, body.reason, actor.staffId]);
  const rowVersion = current.rowVersion + 1;
  await client.query(`UPDATE foundation.channel_policy_current SET version_id = $1, row_version = $2, updated_at = clock_timestamp()
    WHERE singleton`, [id, rowVersion]);
  const values = (p: Pick<UpdateChannelPolicyBody, 'inactivityMonths' | 'proofTtlMinutes' | 'callbackDailyLimit'
    | 'ctechTtlHours' | 'cliveTtlDays' | 'dTtlDays'>) => ({ inactivityMonths: p.inactivityMonths,
    proofTtlMinutes: p.proofTtlMinutes, callbackDailyLimit: p.callbackDailyLimit, ctechTtlHours: p.ctechTtlHours,
    cliveTtlDays: p.cliveTtlDays, dTtlDays: p.dTtlDays });
  return commit(client, actor, request, { entityId: id, rowVersion }, {
    reason: body.reason, oldVersionId: current.versionId, oldRevision: current.revision, newVersionId: id, newRevision: revision,
    old: values(current), new: values(body) });
}
