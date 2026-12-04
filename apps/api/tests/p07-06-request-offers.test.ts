/**
 * P07-06a · RequestOffers, GET /public/customer-channels, ChannelLinkPorts.readiness
 * & deadlock-free races (docs/P07-06-CONTRACT.md §4.6, §8 `p07-06-request-offers`).
 */
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import {
  CHANNEL_ADMIN_CONFIG, CHANNEL_ADMIN_POOL, CHANNEL_CHECK_KINDS, ChannelAdminFailure, ChannelEvidenceServicePorts,
  PublicCustomerChannelsController, commandRequest, createChannelOfferPorts, createChannelOptionDraft,
  parseCreateDraft, parseMaintenance, parsePublish, parseReason, publishChannelCatalog,
  setChannelConnectionState, setChannelMaintenance, validateChannelPublication,
} from '../src/channels/admin/index.js';
import type { ChannelAdminConfig, ChannelCheckerPrincipal, ChannelRecorderPrincipal } from '../src/channels/admin/index.js';
import { confirmOffer, lockConsent } from '../src/requests/intake/basis.js';
import { channelActivityPolicy } from '../src/requests/intake/channel-policy.js';
import {
  claimChannelLink, confirmChannelLink, issueChannelLink, pairingChallenge, spendClaimAttempt,
  type ChannelLinkPorts,
} from '../src/requests/intake/channel-link.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { requestRow } from '../src/requests/intake/store.js';
import { createMemoryKeySlots, createP0705Keyring, makeProof } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CHECKER: ChannelCheckerPrincipal = { kind: 'SCHEDULED_CHECKER', identity: 'offers-checker' };
const RECORDER: ChannelRecorderPrincipal = { kind: 'RECORDER', identity: 'offers-recorder' };
const DIGEST_64 = '1'.repeat(64);
const CHECKSUM_64 = '2'.repeat(64);

async function failureCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    throw new Error('Expected RequestFailure');
  } catch (error) {
    if (error instanceof RequestFailure) { return error.code; }
    throw error;
  }
}

async function seedReadyTg(fixture: P07Fixture, ports: ChannelEvidenceServicePorts): Promise<string> {
  const connId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
      VALUES ($1, 'TG', $2, 'SYNTHETIC', 'ACTIVE')`, [connId, `off-${connId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.channel_connection_controls (connection_id, current_revision, maintenance, row_version, updated_by)
      VALUES ($1, NULL, false, 1, $2)`, [connId, fixture.staffId]);
    await client.query(`INSERT INTO foundation.channel_connection_revisions
      (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
      VALUES ($1, $2, 1, 'k1', 'tg-v1', 'vault://tg/k1', $3, 'init', $4)`,
    [randomUUID(), connId, DIGEST_64, fixture.staffId]);
    await client.query(`UPDATE foundation.channel_connection_controls SET current_revision = 1, row_version = 2 WHERE connection_id = $1`, [connId]);
  });

  const runIds: string[] = [];
  await fixture.asRuntime(async (client) => {
    for (const kind of CHANNEL_CHECK_KINDS) {
      const id = randomUUID();
      runIds.push(id);
      await client.query(`INSERT INTO foundation.channel_check_runs
        (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, requested_by, correlation_id, state, due_at)
        VALUES ($1, $2, 'SYNTHETIC', $3, 1, 'k1', 'tg-v1', $4, $5, 'PENDING', clock_timestamp())`,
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
        VALUES ($1, $2, 'SYNTHETIC', 'TG', 'REQUEST_CONFIRMATION', $3, 'tg-v1', 'REVIEWED_SOURCE', 'doc', $4, 'VERIFIED',
          clock_timestamp() - interval '1 minute', clock_timestamp() + interval '365 days', $5, 'ok')`,
      [id, connId, cap, CHECKSUM_64, fixture.staffId]);
    }
  });
  const liveRunId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.channel_live_acceptance_runs
      (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref, capability_evidence_id,
       purpose, participant_ref, authorization_ref, requested_by, state)
      VALUES ($1, $2, 'SYNTHETIC', 1, 'k1', 'tg-v1', $3, 'REQUEST_CONFIRMATION', 'p1', 'a1', $4, 'PENDING')`,
    [liveRunId, connId, bindingId, fixture.staffId]);
  });
  await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: liveRunId });
  await ports.recordLiveAcceptance(RECORDER, {
    runId: liveRunId, reportRef: 'rep', reportChecksum: CHECKSUM_64, outcome: 'PASS',
    completedAt: new Date(Date.now() + 1000).toISOString(), reviewerStaffId: fixture.staffId,
  });
  return connId;
}

p07DatabaseIntegration('P07-06a RequestOffers, public catalog & deadlock-free races (§4.6)', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: () => Promise<void>;
  let servicePorts: ChannelEvidenceServicePorts;
  const configT: ChannelAdminConfig = { environment: 'SYNTHETIC', composition: 'T' };

  beforeAll(async () => {
    fixture = await startP07Database({ runtimePoolMax: 10 });
    servicePorts = new ChannelEvidenceServicePorts(fixture.runtime);
    const moduleRef = await Test.createTestingModule({
      controllers: [PublicCustomerChannelsController],
      providers: [
        { provide: CHANNEL_ADMIN_CONFIG, useValue: configT },
        { provide: CHANNEL_ADMIN_POOL, useValue: fixture.runtime },
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer() as Server;
    closeApp = () => app.close();
  }, 120_000);

  afterAll(async () => {
    await closeApp();
    await fixture.close();
  });

  it('serves GET /public/customer-channels, validates RequestOffers and ChannelLinkPorts.readiness', async () => {
    // Empty catalog -> items: [], supportedActions: [], Cache-Control: no-store
    const emptyRes = await request(server).get('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION').expect(200);
    expect(emptyRes.headers['cache-control']).toBe('no-store');
    expect(emptyRes.body).toMatchObject({ data: { purpose: 'REQUEST_CONFIRMATION', items: [] } });

    // Missing or invalid purpose -> 400
    await request(server).get('/api/v1/public/customer-channels').expect(400);
    await request(server).get('/api/v1/public/customer-channels?purpose=AUTH').expect(400);

    // Publish ready TG + disabled VK
    const tgConn = await seedReadyTg(fixture, servicePorts);
    const tgDraft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'TG',
      commandRequest('CreateChannelOptionDraft', 'TG', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: true, connectionId: tgConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'Telegram', displayOrder: 1, reason: 'tg' }), false)));
    const vkDraft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'VK',
      commandRequest('CreateChannelOptionDraft', 'VK', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: false, connectionId: null, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'VK', displayOrder: 2, reason: 'vk' }), false)));

    const pub1 = await fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
        parsePublish({ draftIds: [tgDraft.entityId, vkDraft.entityId],
          expectedDraftVersions: { [tgDraft.entityId]: 1, [vkDraft.entityId]: 1 }, reason: 'pub1' }), true)));
    const catalog1Id = pub1.entityId;

    // Public catalog shows only TG with supportedActions: []
    const pubRes = await request(server).get('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION').expect(200);
    expect(pubRes.body).toMatchObject({
      data: {
        catalogVersionId: catalog1Id,
        purpose: 'REQUEST_CONFIRMATION',
        items: [{ optionVersionId: tgDraft.entityId, provider: 'TG', label: 'Telegram', displayOrder: 1, supportedActions: [] }],
      },
    });

    const offerPorts = createChannelOfferPorts({ environment: 'SYNTHETIC' });

    // Valid RequestOffers -> OfferBasis with validUntil
    const basis = await fixture.asRuntime(async (c) => {
      await offerPorts.requestOffers.lock(c);
      return offerPorts.requestOffers.validateNewOffer(c, {
        provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, purpose: 'REQUEST_CONFIRMATION',
      });
    });
    expect(basis.basisId).toBe(tgDraft.entityId);
    expect(basis.validUntil).toBeInstanceOf(Date);

    // Disabled entry -> CHANNEL_OFFER_DISABLED
    expect(await failureCode(() => fixture.asRuntime(async (c) => {
      await offerPorts.requestOffers.lock(c);
      return offerPorts.requestOffers.validateNewOffer(c, {
        provider: 'VK', catalogVersionId: catalog1Id, optionVersionId: vkDraft.entityId, purpose: 'REQUEST_CONFIRMATION',
      });
    }))).toBe('CHANNEL_OFFER_DISABLED');

    // Catalog mismatch -> CHANNEL_OPTIONS_CHANGED
    expect(await failureCode(() => fixture.asRuntime(async (c) => {
      await offerPorts.requestOffers.lock(c);
      return offerPorts.requestOffers.validateNewOffer(c, {
        provider: 'TG', catalogVersionId: randomUUID(), optionVersionId: tgDraft.entityId, purpose: 'REQUEST_CONFIRMATION',
      });
    }))).toBe('CHANNEL_OPTIONS_CHANGED');

    // Suspend connection -> CHANNEL_NOT_READY in validateNewOffer and undefined in readiness
    await fixture.asRuntime(c => setChannelConnectionState(c, { staffId: fixture.staffId }, tgConn, 'SUSPENDED',
      commandRequest('SuspendChannelConnection', tgConn, { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
        parseReason({ reason: 'pause' }), true)));

    expect(await failureCode(() => fixture.asRuntime(async (c) => {
      await offerPorts.requestOffers.lock(c);
      return offerPorts.requestOffers.validateNewOffer(c, {
        provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, purpose: 'REQUEST_CONFIRMATION',
      });
    }))).toBe('CHANNEL_NOT_READY');

    const linkSuspended = await fixture.asRuntime(c => offerPorts.readiness(c, {
      provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, readinessBasisId: tgDraft.entityId,
    }));
    expect(linkSuspended).toBeUndefined();

    // Resume connection -> ready again
    await fixture.asRuntime(c => setChannelConnectionState(c, { staffId: fixture.staffId }, tgConn, 'ACTIVE',
      commandRequest('ResumeChannelConnection', tgConn, { idempotencyKey: randomUUID(), ifMatch: '"v3"' },
        parseReason({ reason: 'resume' }), true)));

    // A-off in catalog2: validateNewOffer on catalog1 -> CHANNEL_OPTIONS_CHANGED, but ChannelLinkPorts.readiness on saved catalog1 still passes!
    const tgOffDraft = await fixture.asRuntime(c => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'TG',
      commandRequest('CreateChannelOptionDraft', 'TG', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: false, connectionId: tgConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'Telegram', displayOrder: 1, reason: 'a-off' }), false)));
    await fixture.asRuntime(c => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
        parsePublish({ draftIds: [tgOffDraft.entityId], expectedDraftVersions: { [tgOffDraft.entityId]: 1 }, reason: 'pub2' }), true)));

    expect(await failureCode(() => fixture.asRuntime(async (c) => {
      await offerPorts.requestOffers.lock(c);
      return offerPorts.requestOffers.validateNewOffer(c, {
        provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, purpose: 'REQUEST_CONFIRMATION',
      });
    }))).toBe('CHANNEL_OPTIONS_CHANGED');

    const linkAfterAOff = await fixture.asRuntime(c => offerPorts.readiness(c, {
      provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, readinessBasisId: tgDraft.entityId,
    }));
    expect(linkAfterAOff).toEqual({ connectionId: tgConn });

    // peekChoiceConnection is lock-free and returns connectionId
    const peeked = await fixture.asRuntime(c => offerPorts.peekChoiceConnection(c, {
      provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, readinessBasisId: tgDraft.entityId,
    }));
    expect(peeked).toEqual({ connectionId: tgConn });

    // Concurrent readiness + Suspend/Resume + Maintenance ON/OFF: zero 40P01 deadlocks
    const raceResults = await Promise.allSettled([
      fixture.asRuntime(c => offerPorts.readiness(c, {
        provider: 'TG', catalogVersionId: catalog1Id, optionVersionId: tgDraft.entityId, readinessBasisId: tgDraft.entityId,
      })),
      fixture.asRuntime(c => setChannelMaintenance(c, { staffId: fixture.staffId }, tgConn,
        commandRequest('SetChannelMaintenance', tgConn, { idempotencyKey: randomUUID(), ifMatch: '"v4"' },
          parseMaintenance({ mode: 'ON', reason: 'race' }), true))),
      fixture.asRuntime(c => setChannelConnectionState(c, { staffId: fixture.staffId }, tgConn, 'SUSPENDED',
        commandRequest('SuspendChannelConnection', tgConn, { idempotencyKey: randomUUID(), ifMatch: '"v4"' },
          parseReason({ reason: 'race' }), true))),
    ]);
    for (const res of raceResults) {
      if (res.status === 'rejected') {
        expect(res.reason).not.toBeInstanceOf(TypeError);
        expect((res.reason as { code?: string }).code).not.toBe('40P01');
        expect(
          res.reason instanceof ChannelAdminFailure || res.reason instanceof RequestFailure,
        ).toBe(true);
      }
    }
  });

  it('enforces NIT-01 last-offer guard in validateChannelPublication (R) and runs full submitForm + issue/claim/confirm + Suspend/Maintenance race without 40P01', async () => {
    const tgConn = await seedReadyTg(fixture, servicePorts);

    // Create a fresh enabled TG draft and publish it onto the current catalog (row_version is currently 3 from previous test)
    const curCatRow = await fixture.asRuntime(async (c) =>
      (await c.query<{ row_version: string }>('SELECT row_version::text FROM foundation.channel_offer_catalog_current WHERE singleton')).rows[0],
    );
    const curCatVer = Number(curCatRow?.row_version ?? '1');

    const tgOnDraft = await fixture.asRuntime((c) => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'TG',
      commandRequest('CreateChannelOptionDraft', 'TG', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: true, connectionId: tgConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'Telegram Live', displayOrder: 1, reason: 'enable tg' }), false)));

    const pubOn = await fixture.asRuntime((c) => publishChannelCatalog(c, { staffId: fixture.staffId }, configT,
      commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: `"v${String(curCatVer)}"` },
        parsePublish({ draftIds: [tgOnDraft.entityId], expectedDraftVersions: { [tgOnDraft.entityId]: 1 }, reason: 'pub on' }), true)));
    const activeCatalogId = pubOn.entityId;
    const activeCatVersion = pubOn.rowVersion ?? curCatVer + 1;

    // Create draft turning off the last enabled offer (TG)
    const tgOffDraft = await fixture.asRuntime((c) => createChannelOptionDraft(c, { staffId: fixture.staffId }, 'TG',
      commandRequest('CreateChannelOptionDraft', 'TG', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateDraft({ offerEnabled: false, connectionId: tgConn, purposeBundle: 'REQUEST_CONFIRMATION',
          displayLabel: 'Telegram Off', displayOrder: 1, reason: 'disable last offer' }), false)));

    // NIT-01: validateChannelPublication in R (callbackOnlyProfileAccepted=false) -> valid: false with CHANNEL_LAST_OFFER_GUARD
    const valR = await fixture.asRuntime((c) => validateChannelPublication(
      c,
      { environment: 'SYNTHETIC', composition: 'R', callbackOnlyProfileAccepted: false },
      { expectedCatalogVersion: activeCatVersion, draftIds: [tgOffDraft.entityId] },
    ));
    expect(valR.valid).toBe(false);
    const valRBlockers = [
      ...((valR as { blockers?: readonly { code: string }[] }).blockers ?? []),
      ...valR.items.flatMap((item) => item.blockers),
    ];
    expect(valRBlockers.some((b) => b.code === 'CHANNEL_LAST_OFFER_GUARD')).toBe(true);

    // In R with callbackOnlyProfileAccepted=true, and in T, disabling the last offer is valid
    const valRCallback = await fixture.asRuntime((c) => validateChannelPublication(
      c,
      { environment: 'SYNTHETIC', composition: 'R', callbackOnlyProfileAccepted: true },
      { expectedCatalogVersion: activeCatVersion, draftIds: [tgOffDraft.entityId] },
    ));
    expect(valRCallback.valid).toBe(true);

    const valT = await fixture.asRuntime((c) => validateChannelPublication(
      c,
      configT,
      { expectedCatalogVersion: activeCatVersion, draftIds: [tgOffDraft.entityId] },
    ));
    expect(valT.valid).toBe(true);

    // Full concurrency race: submitForm + issueChannelLink + claimChannelLink + confirmChannelLink + Suspend + Maintenance
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const offerPorts = createChannelOfferPorts({ environment: 'SYNTHETIC' });

    const linkPorts: ChannelLinkPorts = {
      ring: keyring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      linkTtlMs: 300_000,
      claimAttempts: 5,
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      readiness: offerPorts.readiness,
      peekChoiceConnection: offerPorts.peekChoiceConnection,
      permits: () => Promise.resolve({ platform: true, optIn: true }),
      activityPolicy: channelActivityPolicy,
      syntheticChannel: (c) => c.environment === 'SYNTHETIC',
    };

    const seedChoiceWaiting = async () => {
      const reqId = randomUUID();
      const sessId = randomUUID();
      await fixture.basis(async (client) => {
        const evId = randomUUID();
        const custId = randomUUID();
        const corrId = randomUUID();
        const audId = randomUUID();
        const obId = randomUUID();
        const catId = randomUUID();
        const catVerId = randomUUID();
        const srcId = randomUUID();
        const srcVerId = randomUUID();
        const consentId = randomUUID();
        const cRev = randomUUID();
        const pRev = randomUUID();
        const aRev = randomUUID();
        const dRev = randomUUID();
        const details = JSON.stringify({ requestId: reqId, status: 'WAITING_TELEGRAM_LINK', version: 1 });
        await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code) VALUES ($1,'CATEGORY',$2)`, [catId, `cat-${catId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by) VALUES ($1,$2,1,'Cat',$3)`, [catVerId, catId, fixture.staffId]);
        await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1`, [catId, catVerId]);
        await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code) VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`, [srcId, `FORM_${srcId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.reference_entry_versions (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by) VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Form',clock_timestamp(),'system:test',NULL)`, [srcVerId, srcId]);
        await client.query(`UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1`, [srcId, srcVerId]);
        await client.query(`INSERT INTO foundation.customers(id) VALUES ($1)`, [custId]);
        await client.query(`INSERT INTO foundation.requests (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status,current_contact_revision_id,current_address_revision_id,current_appliance_revision_id,current_preference_revision_id) VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','WAITING_TELEGRAM_LINK',$6,$7,$8,$9)`,
          [reqId, custId, fixture.cityId, fixture.cityVersionId, fixture.policyId, cRev, aRev, dRev, pRev]);
        for (const [id, kind] of [[cRev, 'CONTACT'], [aRev, 'ADDRESS'], [dRev, 'DETAILS']] as const) {
          await client.query(`INSERT INTO foundation.request_payload_cells (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context) VALUES ($1,$2,$3,1,'payload-2026-01',$4,$5,$6,$7,'p05/payload/v1/synthetic')`,
            [id, reqId, kind, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16)]);
        }
        await client.query(`INSERT INTO foundation.request_contact_revisions (id,request_id,revision,mode,payload_cell_id) VALUES ($1,$2,1,'MESSENGER',$1)`, [cRev, reqId]);
        await client.query(`INSERT INTO foundation.request_address_revisions (id,request_id,revision,payload_cell_id) VALUES ($1,$2,1,$1)`, [aRev, reqId]);
        await client.query(`INSERT INTO foundation.request_appliance_revisions (id,request_id,revision,category_id,category_version_id,payload_cell_id) VALUES ($1,$2,1,$3,$4,$1)`, [dRev, reqId, catId, catVerId]);
        await client.query(`INSERT INTO foundation.request_preference_revisions (id,request_id,revision,preferred_windows,contact_mode) VALUES ($1,$2,1,'[]'::jsonb,'MESSENGER')`, [pRev, reqId]);
        await client.query(`INSERT INTO foundation.request_intake_provenance (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`, [reqId, srcId, srcVerId]);
        await client.query(`INSERT INTO foundation.request_channel_choices (request_id,provider,catalog_version_id,option_version_id,readiness_basis_id) VALUES ($1,'TG',$2,$3,$3)`,
          [reqId, activeCatalogId, tgOnDraft.entityId]);
        await client.query(`INSERT INTO foundation.request_sessions (id,secret_hash,intake_city_id,intake_city_version_id,expires_at) VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`,
          [sessId, createHash('sha256').update(sessId, 'utf8').digest('hex'), fixture.cityId, fixture.cityVersionId]);
        await client.query(`INSERT INTO foundation.consent_records (id,session_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref) SELECT $1,$2,v.document_id,v.id,'REQUEST_PROCESSING','GIVEN',v.legal_basis,'FORM',$3 FROM foundation.legal_document_versions v WHERE v.id=$4 AND v.document_id=$5`,
          [consentId, sessId, randomUUID(), fixture.consentDocumentVersionId, fixture.consentDocumentId]);
        await client.query(`INSERT INTO foundation.request_events (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_session_id,resulting_version,correlation_id,details) VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'F',$5,1,$6,$7::jsonb)`,
          [evId, reqId, `F:${sessId}`, randomUUID(), sessId, corrId, details]);
        await client.query(`INSERT INTO foundation.audit_logs (id,operation,correlation_id,details) VALUES ($1,'CreateRepair',$2,$3::jsonb)`, [audId, corrId, details]);
        await client.query(`INSERT INTO foundation.outbox_events (id,event_id,event_type,payload) VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`, [obId, evId, JSON.stringify({ requestId: reqId, version: 1 })]);
        await client.query(`INSERT INTO foundation.request_command_receipts (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id) VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,'WAITING_TELEGRAM_LINK',$5,$6)`,
          [evId, reqId, corrId, randomBytes(32), audId, obId]);
        await client.query(`INSERT INTO foundation.request_session_submits (session_id,request_id,customer_id,intake_city_id,intake_city_version_id,consent_id,document_id,document_version_id,event_id,submit_command) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CreateRepair')`,
          [sessId, reqId, custId, fixture.cityId, fixture.cityVersionId, consentId, fixture.consentDocumentId, fixture.consentDocumentVersionId, evId]);
      });
      const etag = await fixture.asRuntime(async (client) => {
        const row = await requestRow(client, reqId, false);
        if (!row) { throw new Error('Missing waiting request'); }
        return requestRepresentation('F', row, true).etag;
      });
      return {
        requestId: reqId,
        etag,
        session: { sessionId: sessId, recheck: () => Promise.resolve(new Date(Date.now() + 60_000)) },
      };
    };

    const wIssue = await seedChoiceWaiting();
    const wClaim = await seedChoiceWaiting();
    const wConfirm = await seedChoiceWaiting();

    const issuedForClaim = await fixture.asRuntime((c) => issueChannelLink(c, linkPorts, {
      requestId: wClaim.requestId,
      ifMatch: wClaim.etag,
      key: randomUUID(),
      session: wClaim.session,
    }));

    const issuedForConfirm = await fixture.asRuntime((c) => issueChannelLink(c, linkPorts, {
      requestId: wConfirm.requestId,
      ifMatch: wConfirm.etag,
      key: randomUUID(),
      session: wConfirm.session,
    }));
    const claimAttempt = await fixture.asRuntime((c) => spendClaimAttempt(c, linkPorts, {
      linkId: issuedForConfirm.linkId,
      token: issuedForConfirm.token,
    }));
    const confirmSubject = `tg-confirm-${randomBytes(4).toString('hex')}`;
    const confirmCtx = {
      provider: 'TG' as const,
      connectionId: tgConn,
      subject: confirmSubject,
      displayName: 'Confirm Client',
      environment: 'SYNTHETIC' as const,
    };
    await fixture.asRuntime((c) => claimChannelLink(c, linkPorts, {
      channel: confirmCtx,
      proof: makeProof(confirmCtx, '+79997778899'),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      acceptedTerms: true,
      consentEvidenceRef: randomUUID(),
      token: issuedForConfirm.token,
      linkId: issuedForConfirm.linkId,
      attempt: claimAttempt,
      key: randomUUID(),
    }));
    const { rows: [confirmLinkMeta] } = await fixture.migrator.query<{ candidate_proof_id: string; token_key_id: string }>(
      `SELECT candidate_proof_id, token_key_id FROM foundation.channel_link_challenges WHERE id = $1::uuid`,
      [issuedForConfirm.linkId],
    );
    if (!confirmLinkMeta?.candidate_proof_id) { throw new Error('Missing candidate_proof_id'); }
    const pairing = pairingChallenge(
      keyring,
      issuedForConfirm.linkId,
      1,
      confirmLinkMeta.candidate_proof_id,
      confirmLinkMeta.token_key_id,
    );

    const claimSubject = `tg-claim-${randomBytes(4).toString('hex')}`;
    const claimCtx = {
      provider: 'TG' as const,
      connectionId: tgConn,
      subject: claimSubject,
      displayName: 'Claim Client',
      environment: 'SYNTHETIC' as const,
    };
    const claimAttempt2 = await fixture.asRuntime((c) => spendClaimAttempt(c, linkPorts, {
      linkId: issuedForClaim.linkId,
      token: issuedForClaim.token,
    }));

    // Mirrors RequestIntake.submitForm DAG lock order: offers.lock -> lockConsent -> confirmOffer
    const runSubmitFormPath = () => fixture.asRuntime(async (c: PoolClient) => {
      await offerPorts.requestOffers.lock(c);
      await lockConsent(c);
      return confirmOffer(c, offerPorts.requestOffers, {
        provider: 'TG',
        catalogVersionId: activeCatalogId,
        optionVersionId: tgOnDraft.entityId,
        purpose: 'REQUEST_CONFIRMATION',
      });
    });

    const raceAll = await Promise.allSettled([
      runSubmitFormPath(),
      runSubmitFormPath(),
      fixture.asRuntime((c) => issueChannelLink(c, linkPorts, {
        requestId: wIssue.requestId,
        ifMatch: wIssue.etag,
        key: randomUUID(),
        session: wIssue.session,
      })),
      fixture.asRuntime((c) => claimChannelLink(c, linkPorts, {
        channel: claimCtx,
        proof: makeProof(claimCtx, '+79997778800'),
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        acceptedTerms: true,
        consentEvidenceRef: randomUUID(),
        token: issuedForClaim.token,
        linkId: issuedForClaim.linkId,
        attempt: claimAttempt2,
        key: randomUUID(),
      })),
      fixture.asRuntime((c) => confirmChannelLink(c, linkPorts, {
        linkId: issuedForConfirm.linkId,
        session: wConfirm.session,
        candidateVersion: 1,
        pairing,
        confirmed: true,
        key: randomUUID(),
        ifMatch: wConfirm.etag,
      })),
      fixture.asRuntime((c) => setChannelMaintenance(c, { staffId: fixture.staffId }, tgConn,
        commandRequest('SetChannelMaintenance', tgConn, { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
          parseMaintenance({ mode: 'ON', reason: 'race maint' }), true))),
      fixture.asRuntime((c) => setChannelConnectionState(c, { staffId: fixture.staffId }, tgConn, 'SUSPENDED',
        commandRequest('SuspendChannelConnection', tgConn, { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
          parseReason({ reason: 'race suspend' }), true))),
    ]);

    for (const res of raceAll) {
      if (res.status === 'rejected') {
        expect(res.reason).not.toBeInstanceOf(TypeError);
        expect((res.reason as { code?: string }).code).not.toBe('40P01');
        expect(
          res.reason instanceof ChannelAdminFailure || res.reason instanceof RequestFailure,
        ).toBe(true);
      }
    }
  });
});
