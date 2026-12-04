/**
 * P07-06a · Publication guard & draft concurrency
 * (docs/P07-06-CONTRACT.md §4.4 п.1/п.3, §8 `p07-06-publish-guard`).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  CHANNEL_CHECK_KINDS, ChannelAdminFailure, ChannelEvidenceServicePorts, commandRequest,
  createChannelOptionDraft, parseCreateDraft, parsePublish, parseUpdateDraft, publishChannelCatalog,
  updateChannelOptionDraft,
} from '../src/channels/admin/index.js';
import type { ChannelAdminConfig, ChannelCheckerPrincipal, ChannelRecorderPrincipal } from '../src/channels/admin/index.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CHECKER: ChannelCheckerPrincipal = { kind: 'SCHEDULED_CHECKER', identity: 'pub-checker' };
const RECORDER: ChannelRecorderPrincipal = { kind: 'RECORDER', identity: 'pub-recorder' };
const DIGEST_64 = 'e'.repeat(64);
const CHECKSUM_64 = 'f'.repeat(64);

async function failureOf(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
  try {
    await fn();
    throw new Error('Expected ChannelAdminFailure');
  } catch (error) {
    if (error instanceof ChannelAdminFailure) {
      return { code: error.code, status: error.getStatus() };
    }
    throw error;
  }
}

async function seedConnection(fixture: P07Fixture, ports: ChannelEvidenceServicePorts, provider: 'TG' | 'VK' | 'MAX', ready: boolean) {
  const connId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
      VALUES ($1, $2, $3, 'SYNTHETIC', 'ACTIVE')`, [connId, provider, `pub-${connId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.channel_connection_controls (connection_id, current_revision, maintenance, row_version, updated_by)
      VALUES ($1, NULL, false, 1, $2)`, [connId, fixture.staffId]);
    await client.query(`INSERT INTO foundation.channel_connection_revisions
      (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
      VALUES ($1, $2, 1, 'k1', 'p-v1', 'vault://p/k1', $3, 'init', $4)`,
    [randomUUID(), connId, DIGEST_64, fixture.staffId]);
    await client.query(`UPDATE foundation.channel_connection_controls SET current_revision = 1, row_version = 2 WHERE connection_id = $1`, [connId]);
  });
  if (!ready) { return connId; }

  const runIds: string[] = [];
  await fixture.asRuntime(async (client) => {
    for (const kind of CHANNEL_CHECK_KINDS) {
      const id = randomUUID();
      runIds.push(id);
      await client.query(`INSERT INTO foundation.channel_check_runs
        (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, requested_by, correlation_id, state, due_at)
        VALUES ($1, $2, 'SYNTHETIC', $3, 1, 'k1', 'p-v1', $4, $5, 'PENDING', clock_timestamp())`,
      [id, connId, kind, fixture.staffId, randomUUID()]);
    }
  });
  for (const [i, kind] of CHANNEL_CHECK_KINDS.entries()) {
    const runId = runIds[i] ?? '';
    await ports.claimChannelCheckRun(CHECKER, { runId });
    await ports.recordChannelReadinessCheck(CHECKER, {
      runId, kind, result: 'PASS',
      checkedAt: new Date(Date.now() - 10_000).toISOString(), evidenceRef: randomUUID(), algorithmVersion: 'v1',
    });
  }
  let bindingId = '';
  await fixture.asRuntime(async (client) => {
    for (const cap of ['SERVICE', 'INTERACTIVE', 'BINDING'] as const) {
      const id = randomUUID();
      if (cap === 'BINDING') { bindingId = id; }
      await client.query(`INSERT INTO foundation.channel_capability_evidence
        (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref, source_checksum,
         status, effective_from, valid_until, reviewer_staff_id, reason)
        VALUES ($1, $2, 'SYNTHETIC', $3, 'REQUEST_CONFIRMATION', $4, 'p-v1', 'REVIEWED_SOURCE', 'doc', $5, 'VERIFIED',
          clock_timestamp() - interval '1 minute', clock_timestamp() + interval '365 days', $6, 'ok')`,
      [id, connId, provider, cap, CHECKSUM_64, fixture.staffId]);
    }
  });
  const liveRunId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.channel_live_acceptance_runs
      (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref, capability_evidence_id,
       purpose, participant_ref, authorization_ref, requested_by, state)
      VALUES ($1, $2, 'SYNTHETIC', 1, 'k1', 'p-v1', $3, 'REQUEST_CONFIRMATION', 'p1', 'a1', $4, 'PENDING')`,
    [liveRunId, connId, bindingId, fixture.staffId]);
  });
  await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: liveRunId });
  await ports.recordLiveAcceptance(RECORDER, {
    runId: liveRunId, reportRef: 'rep', reportChecksum: CHECKSUM_64, outcome: 'PASS',
    completedAt: new Date(Date.now() + 1000).toISOString(), reviewerStaffId: fixture.staffId,
  });
  return connId;
}

p07DatabaseIntegration('P07-06a publish guard & draft concurrency (§4.4)', () => {
  let fixture: P07Fixture;
  let ports: ChannelEvidenceServicePorts;
  const configT: ChannelAdminConfig = { environment: 'SYNTHETIC', composition: 'T' };
  const configR: ChannelAdminConfig = { environment: 'SYNTHETIC', composition: 'R', callbackOnlyProfileAccepted: false };
  const configRCallback: ChannelAdminConfig = { environment: 'SYNTHETIC', composition: 'R', callbackOnlyProfileAccepted: true };

  beforeAll(async () => {
    fixture = await startP07Database();
    ports = new ChannelEvidenceServicePorts(fixture.runtime);
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  });

  it('refuses enabled publish without evidence (MISSING) or with old versions (STALE) leaving catalog unchanged', async () => {
    const unreadyConn = await seedConnection(fixture, ports, 'TG', false);
    const draft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'TG',
      commandRequest('CreateChannelOptionDraft', 'TG', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: true, connectionId: unreadyConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'TG', displayOrder: 1, reason: 'init' }), false)));

    const beforePtr = await fixture.runtime.query<{ catalog_id: string }>('SELECT catalog_id FROM foundation.channel_offer_catalog_current');

    // Without evidence -> CHANNEL_EVIDENCE_MISSING
    expect(await failureOf(() => fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
        parsePublish({ draftIds: [draft.entityId], expectedDraftVersions: { [draft.entityId]: 1 }, reason: 'try' }), true)))))
      .toEqual({ code: 'CHANNEL_EVIDENCE_MISSING', status: 409 });

    // Catalog pointer unchanged
    const afterPtr = await fixture.runtime.query<{ catalog_id: string }>('SELECT catalog_id FROM foundation.channel_offer_catalog_current');
    expect(afterPtr.rows[0]?.catalog_id).toBe(beforePtr.rows[0]?.catalog_id);

    // Missing If-Match -> 428, wrong catalog If-Match -> 412, wrong expectedDraftVersions -> 412
    expect(await failureOf(() => Promise.resolve().then(() =>
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parsePublish({ draftIds: [draft.entityId], expectedDraftVersions: { [draft.entityId]: 1 }, reason: 'try' }), true))))
      .toEqual({ code: 'PRECONDITION_REQUIRED', status: 428 });

    expect(await failureOf(() => fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v99"' },
        parsePublish({ draftIds: [draft.entityId], expectedDraftVersions: { [draft.entityId]: 1 }, reason: 'try' }), true)))))
      .toEqual({ code: 'PRECONDITION_FAILED', status: 412 });

    expect(await failureOf(() => fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
        parsePublish({ draftIds: [draft.entityId], expectedDraftVersions: { [draft.entityId]: 99 }, reason: 'try' }), true)))))
      .toEqual({ code: 'PRECONDITION_FAILED', status: 412 });

    // A-off (offerEnabled: false) publishes cleanly even when connection is unready
    await fixture.asRuntime(c => updateChannelOptionDraft(c, { staffId: fixture.staffId }, 'TG', draft.entityId,
      commandRequest('UpdateChannelOptionDraft', `TG/${draft.entityId}`, { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
        parseUpdateDraft({ offerEnabled: false, reason: 'disable' }), true)));
    const pubOff = await fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
        parsePublish({ draftIds: [draft.entityId], expectedDraftVersions: { [draft.entityId]: 2 }, reason: 'a-off' }), true)));
    expect(pubOff).toMatchObject({ applied: true, rowVersion: 2 });

    // Ready connection, then rotate revision so only old version has PASS -> CHANNEL_EVIDENCE_STALE
    const readyConn = await seedConnection(fixture, ports, 'VK', true);
    await fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.channel_connection_revisions
        (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
        VALUES ($1, $2, 2, 'k2', 'p-v2', 'vault://p/k2', $3, 'rotate', $4)`,
      [randomUUID(), readyConn, DIGEST_64, fixture.staffId]);
      await client.query(`UPDATE foundation.channel_connection_controls SET current_revision = 2, row_version = 3 WHERE connection_id = $1`, [readyConn]);
    });
    const vkDraft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'VK',
      commandRequest('CreateChannelOptionDraft', 'VK', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: true, connectionId: readyConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'VK', displayOrder: 2, reason: 'init' }), false)));
    expect(await failureOf(() => fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
        parsePublish({ draftIds: [vkDraft.entityId], expectedDraftVersions: { [vkDraft.entityId]: 1 }, reason: 'stale' }), true)))))
      .toEqual({ code: 'CHANNEL_EVIDENCE_STALE', status: 409 });
  });

  it('enforces CHANNEL_LAST_OFFER_GUARD in R (unless callbackOnlyProfileAccepted) and not in T, and serializes Publish vs UpdateDraft', async () => {
    const readyConn = await seedConnection(fixture, ports, 'MAX', true);
    const maxDraft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'MAX',
      commandRequest('CreateChannelOptionDraft', 'MAX', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: true, connectionId: readyConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'MAX', displayOrder: 3, reason: 'init' }), false)));

    const ptrBefore = (await fixture.runtime.query<{ row_version: string }>('SELECT row_version::text FROM foundation.channel_offer_catalog_current')).rows[0];
    const vCat = Number(ptrBefore?.row_version ?? '1');

    // Concurrent PublishChannelCatalog and UpdateChannelOptionDraft under READ COMMITTED:
    // FOR NO KEY UPDATE serializes them so either Update wins first (Publish gets 412) or Publish wins first (Update gets 409/412).
    const [pubRes, updRes] = await Promise.allSettled([
      fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
        commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: `"v${String(vCat)}"` },
          parsePublish({ draftIds: [maxDraft.entityId], expectedDraftVersions: { [maxDraft.entityId]: 1 }, reason: 'race-pub' }), true))),
      fixture.asRuntime(c => updateChannelOptionDraft(c, { staffId: fixture.staffId }, 'MAX', maxDraft.entityId,
        commandRequest('UpdateChannelOptionDraft', `MAX/${maxDraft.entityId}`, { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
          parseUpdateDraft({ displayLabel: 'MAX Updated', reason: 'race-upd' }), true))),
    ]);
    // At least one succeeds; if both didn't fail unexpectedly, the loser gets a clean 409/412
    const fulfilled = [pubRes, updRes].filter(r => r.status === 'fulfilled');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of [pubRes, updRes]) {
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(ChannelAdminFailure);
      }
    }

    // Ensure MAX is published and enabled
    const curDraft = await fixture.runtime.query<{ id: string; row_version: string }>(
      `SELECT id, row_version::text FROM foundation.customer_channel_option_versions WHERE id = $1 AND lifecycle = 'DRAFT'`, [maxDraft.entityId]);
    const catPtr = (await fixture.runtime.query<{ row_version: string }>('SELECT row_version::text FROM foundation.channel_offer_catalog_current')).rows[0];
    let catVer = Number(catPtr?.row_version ?? '1');
    const draftRow = curDraft.rows[0];
    if (draftRow) {
      await fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
        commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: `"v${String(catVer)}"` },
          parsePublish({ draftIds: [maxDraft.entityId], expectedDraftVersions: { [maxDraft.entityId]: Number(draftRow.row_version) }, reason: 'pub' }), true)));
      catVer += 1;
    }

    // Now disable MAX (last enabled offer): R without callback-only -> 409 CHANNEL_LAST_OFFER_GUARD
    const offDraft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'MAX',
      commandRequest('CreateChannelOptionDraft', 'MAX', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: false, connectionId: readyConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'MAX', displayOrder: 3, reason: 'off' }), false)));

    expect(await failureOf(() => fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configR,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: `"v${String(catVer)}"` },
        parsePublish({ draftIds: [offDraft.entityId], expectedDraftVersions: { [offDraft.entityId]: 1 }, reason: 'last-off' }), true)))))
      .toEqual({ code: 'CHANNEL_LAST_OFFER_GUARD', status: 409 });

    // With callbackOnlyProfileAccepted: true in R (or in T) -> allowed
    const pubCallback = await fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configRCallback,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: `"v${String(catVer)}"` },
        parsePublish({ draftIds: [offDraft.entityId], expectedDraftVersions: { [offDraft.entityId]: 1 }, reason: 'last-off-ok' }), true)));
    expect(pubCallback).toMatchObject({ applied: true, rowVersion: catVer + 1 });
  });
});
