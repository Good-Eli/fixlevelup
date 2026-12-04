import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { createWorkerNotificationPort } from '../src/notifications/index.js';
import type { Adapter } from '../src/notifications/ports.js';
import {
  claimChannelLink,
  confirmChannelLink,
  issueChannelLink,
  readChannelLink,
  spendClaimAttempt,
  type ChannelLinkPorts,
  type LinkSession,
} from '../src/requests/intake/channel-link.js';
import { requestRepresentation, writeEffect } from '../src/requests/intake/effects.js';
import { bindPhoneEndpoint, createPhoneIntake, issuePhoneLink } from '../src/requests/intake/preliminary.js';
import { requestRow, updateRequestRow, writeContact } from '../src/requests/intake/store.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createMemoryKeySlots,
  createP0705Keyring,
  createSyntheticTemplates,
  createTestOutboxWorker,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, seedWaitingRequest, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createDraftBasis,
  createFormSession,
  harness,
  phoneRequestWriter,
  sampleDraft,
  syntheticNumber,
  type PreliminaryHarness,
} from './p07-preliminary-fixture.js';

p07DatabaseIntegration('P07-05a notification route resolution (A1 / A2 / A3)', () => {
  let fixture: P07Fixture;
  let close: (() => Promise<void>) | undefined;
  let ring: ReturnType<typeof createP0705Keyring>;
  let keySlots: ReturnType<typeof createMemoryKeySlots>;
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;
  let prelimHarness: PreliminaryHarness;
  let gate: Awaited<ReturnType<typeof initReadyGate>>['gate'];

  beforeAll(async () => {
    fixture = await startP07Database();
    close = () => fixture.close();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    basics = await seedCatalogBasics(fixture);
    prelimHarness = harness(fixture, await createDraftBasis(fixture));
    ({ gate } = await initReadyGate(fixture));
  });

  afterAll(async () => {
    await close?.();
  });

  function makeChannelLinkPorts(connectionId: string): ChannelLinkPorts {
    return {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      linkTtlMs: 30 * 60 * 1000,
      claimAttempts: 5,
      activityPolicy: () => ({ months: 6, revision: 'p07-05-route-test' }),
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      readiness: () => Promise.resolve({ connectionId }),
      permits: () => Promise.resolve({ platform: true, optIn: true }),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      syntheticChannel: (ch) => ch.environment === 'SYNTHETIC',
    };
  }

  async function etagOf(client: PoolClient, requestId: string, actor: 'F' | 'C' | 'STAFF'): Promise<string> {
    const row = await requestRow(client, requestId, false);
    if (!row) {
      throw new Error(`Missing request ${requestId}`);
    }
    return requestRepresentation(actor, row, true).etag;
  }

  async function countAttempts(requestId: string): Promise<number> {
    const { rows: [row] } = await fixture.runtime.query<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM foundation.notification_attempts WHERE request_id = $1::uuid',
      [requestId],
    );
    return Number(row?.cnt ?? 0);
  }

  async function getAttempts(requestId: string) {
    const { rows } = await fixture.runtime.query<{
      purpose: string;
      request_version: number | null;
      client_status: string | null;
      state: string;
      connection_id: string | null;
      endpoint_id: string | null;
    }>(
      `SELECT purpose, request_version, client_status, state, connection_id, endpoint_id
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid
        ORDER BY created_at ASC`,
      [requestId],
    );
    return rows;
  }

  async function drainPendingOutbox(runOnce: () => Promise<void>): Promise<void> {
    for (;;) {
      const { rows: [row] } = await fixture.runtime.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM foundation.outbox_events
          WHERE status = 'PENDING'
            AND event_type IN ('REQUEST_EFFECT_RECORDED', 'REQUEST_READY_FOR_ASSIGNMENT', 'REQUEST_CALLBACK_INTENT')`,
      );
      if (Number(row?.cnt ?? 0) === 0) {
        return;
      }
      await runOnce();
    }
  }

  it('routes A2 bot submit from request_channel_origins and sends REQUEST_ACCEPTED', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79001112201');
    const adapter = createControllableAdapter({ provider: 'TG' });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });

    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79001112201');
    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    const attempts = await getAttempts(submitted.receipt.requestId);
    expect(attempts).toEqual([
      {
        purpose: 'REQUEST_ACCEPTED',
        request_version: 1,
        client_status: 'ACCEPTED',
        state: 'SENT',
        connection_id: account.context.connectionId,
        endpoint_id: account.endpointId,
      },
    ]);
    expect(adapter.sendCalls).toHaveLength(1);
    expect(adapter.sendCalls[0]?.route.endpointId).toBe(account.endpointId);
  });

  it('completes A1 web request without attempts before binding, skips version < v_route, and routes after 03a binding', async () => {
    const connectionId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const adapter = createControllableAdapter({ provider: 'TG' });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });

    // Case 1: Web submit before binding -> outbox completes with 0 attempts
    const waiting1 = await seedWaitingRequest(fixture, { provider: 'TG' });
    await drainPendingOutbox(worker.runOnce);
    expect(await countAttempts(waiting1.requestId)).toBe(0);
    expect(adapter.sendCalls).toHaveLength(0);

    // Case 2: Web submit + 03a link completion BEFORE worker runs -> v1 (< v_route=2) is skipped, v2 (= v_route=2) sends REQUEST_ACCEPTED
    const waiting2 = await seedWaitingRequest(fixture, { provider: 'TG' });
    const linkPorts = makeChannelLinkPorts(connectionId);
    const session: LinkSession = { sessionId: waiting2.sessionId, recheck: () => Promise.resolve(new Date()) };

    const issued = await fixture.asRuntime(async (client) => {
      const ifMatch = await etagOf(client, waiting2.requestId, 'F');
      return issueChannelLink(client, linkPorts, {
        requestId: waiting2.requestId,
        session,
        key: randomUUID(),
        ifMatch,
      });
    });

    const subject = `tg-a1-${randomUUID().slice(0, 8)}`;
    const channelCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId,
      subject,
      displayName: 'Web User',
      environment: 'SYNTHETIC',
    };
    const proof = makeProof(channelCtx, '+79001112202');

    const attempt = await fixture.asRuntime((client) =>
      spendClaimAttempt(client, linkPorts, {
        linkId: issued.linkId,
        token: issued.token,
      }),
    );

    await fixture.asRuntime((client) =>
      claimChannelLink(client, linkPorts, {
        linkId: issued.linkId,
        token: issued.token,
        attempt,
        channel: channelCtx,
        proof,
        acceptedTerms: true,
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        consentEvidenceRef: randomUUID(),
        key: randomUUID(),
      }),
    );

    const read = await fixture.asRuntime((client) =>
      readChannelLink(client, linkPorts, {
        session,
        requestId: waiting2.requestId,
        linkId: issued.linkId,
      }),
    );
    if (read.candidateVersion === null || read.pairing === null) {
      throw new Error('Expected claimed link to expose candidateVersion and pairing');
    }
    const { candidateVersion, pairing } = read;

    const confirmed = await fixture.asRuntime(async (client) => {
      const ifMatch = await etagOf(client, waiting2.requestId, 'F');
      return confirmChannelLink(client, linkPorts, {
        linkId: issued.linkId,
        session,
        candidateVersion,
        pairing,
        confirmed: true,
        key: randomUUID(),
        ifMatch,
      });
    });
    expect(confirmed.version).toBe(2);

    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    const attempts = await getAttempts(waiting2.requestId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      purpose: 'REQUEST_ACCEPTED',
      request_version: 2,
      client_status: 'UNDER_REVIEW',
      state: 'SENT',
      connection_id: connectionId,
    });
    expect(adapter.sendCalls).toHaveLength(1);
  });

  it('completes A3 phone request without attempts before binding, skips version < v_route, and routes after 03b binding', async () => {
    const connectionId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const adapter = createControllableAdapter({ provider: 'TG' });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });

    async function createPhoneRequest() {
      const owner = await createFormSession(fixture);
      const phone = syntheticNumber();
      const written: { revisionId?: string; digest?: Buffer } = {};
      const created = await fixture.asRuntime((client) =>
        createPhoneIntake(client, { staffId: fixture.staffId }, async (extraDetails) => {
          const writer = phoneRequestWriter(fixture, prelimHarness.basis, prelimHarness.ring, written);
          const receipt = await writer(client, {
            draft: sampleDraft(fixture, owner.consentId, prelimHarness.basis.categoryId),
            cityId: fixture.cityId,
            sessionId: owner.sessionId,
            staffId: fixture.staffId,
            key: randomUUID(),
            extraDetails,
            contact: { name: 'Phone User', phone },
          });
          return { receipt, replayed: false };
        }),
      );
      if (written.revisionId && written.digest) {
        prelimHarness.digests.set(written.revisionId, written.digest);
      }
      return { requestId: created.requestId, phone };
    }

    // Case 1: Phone request before binding -> outbox completes with 0 attempts
    const req1 = await createPhoneRequest();
    await drainPendingOutbox(worker.runOnce);
    expect(await countAttempts(req1.requestId)).toBe(0);
    expect(adapter.sendCalls).toHaveLength(0);

    // Case 2: Phone request + 03b BindPhoneRequestEndpoint BEFORE worker runs -> v1 (< v_route=2) is skipped, v2 (= v_route=2) sends REQUEST_ACCEPTED
    const req2 = await createPhoneRequest();
    const issued = await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, req2.requestId, false);
      if (!row?.current_contact_revision_id) {
        throw new Error(`Missing contact revision for ${req2.requestId}`);
      }
      const ifMatch = requestRepresentation('STAFF', row, true).etag;
      return issuePhoneLink(client, prelimHarness.ports(), {
        requestId: req2.requestId,
        staffId: fixture.staffId,
        callRef: `call-${randomUUID()}`,
        contactRevisionId: row.current_contact_revision_id,
        key: randomUUID(),
        ifMatch,
      });
    });

    const subject = `tg-a3-${randomUUID().slice(0, 8)}`;
    const channelCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId,
      subject,
      displayName: 'Phone Bound User',
      environment: 'SYNTHETIC',
    };
    const proof = makeProof(channelCtx, req2.phone);

    await fixture.asRuntime(async (client) => {
      const ifMatch = await etagOf(client, req2.requestId, 'C');
      return bindPhoneEndpoint(client, prelimHarness.ports(), {
        invitationId: issued.invitationId,
        token: issued.token,
        channel: channelCtx,
        proof,
        key: randomUUID(),
        acceptedTerms: true,
        consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        ifMatch,
      });
    });

    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    const attempts = await getAttempts(req2.requestId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      purpose: 'REQUEST_ACCEPTED',
      request_version: 2,
      client_status: 'ACCEPTED',
      state: 'SENT',
      connection_id: connectionId,
    });
    expect(adapter.sendCalls).toHaveLength(1);
  });

  it('[MUST-01b] A3 phone request stops delivering STATUS_CHANGED to previous contact after manager ChangeContact', async () => {
    const connectionId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const adapter = createControllableAdapter({ provider: 'TG' });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });

    const owner = await createFormSession(fixture);
    const phone = syntheticNumber();
    const written: { revisionId?: string; digest?: Buffer } = {};
    const created = await fixture.asRuntime((client) =>
      createPhoneIntake(client, { staffId: fixture.staffId }, async (extraDetails) => {
        const writer = phoneRequestWriter(fixture, prelimHarness.basis, prelimHarness.ring, written);
        const receipt = await writer(client, {
          draft: sampleDraft(fixture, owner.consentId, prelimHarness.basis.categoryId),
          cityId: fixture.cityId,
          sessionId: owner.sessionId,
          staffId: fixture.staffId,
          key: randomUUID(),
          extraDetails,
          contact: { name: 'Phone User', phone },
        });
        return { receipt, replayed: false };
      }),
    );
    if (written.revisionId && written.digest) {
      prelimHarness.digests.set(written.revisionId, written.digest);
    }

    const issued = await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, created.requestId, false);
      if (!row?.current_contact_revision_id) {
        throw new Error(`Missing contact revision for ${created.requestId}`);
      }
      const ifMatch = requestRepresentation('STAFF', row, true).etag;
      return issuePhoneLink(client, prelimHarness.ports(), {
        requestId: created.requestId,
        staffId: fixture.staffId,
        callRef: `call-${randomUUID()}`,
        contactRevisionId: row.current_contact_revision_id,
        key: randomUUID(),
        ifMatch,
      });
    });

    const channelCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId,
      subject: `tg-a3-chg-${randomUUID().slice(0, 8)}`,
      displayName: 'Phone Bound User',
      environment: 'SYNTHETIC',
    };
    const proof = makeProof(channelCtx, phone);

    await fixture.asRuntime(async (client) => {
      const ifMatch = await etagOf(client, created.requestId, 'C');
      return bindPhoneEndpoint(client, prelimHarness.ports(), {
        invitationId: issued.invitationId,
        token: issued.token,
        channel: channelCtx,
        proof,
        key: randomUUID(),
        acceptedTerms: true,
        consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        ifMatch,
      });
    });

    await drainPendingOutbox(worker.runOnce);
    expect(adapter.sendCalls).toHaveLength(1);

    // Manager records StartReview (MANAGER_REVIEW), then ChangeContact (new current_contact_revision_id), then CancelRequest (CANCELLED)
    await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, created.requestId, true);
      if (!row) {
        throw new Error(`Missing request ${created.requestId}`);
      }
      const reviewed = await updateRequestRow(client, row, 'MANAGER_REVIEW', row.type, {
        contact: row.current_contact_revision_id,
        address: row.current_address_revision_id,
        appliance: row.current_appliance_revision_id,
        preference: row.current_preference_revision_id,
        assessment: row.current_assessment_id,
      });
      await writeEffect(
        client,
        prelimHarness.ring,
        reviewed,
        { actor: { kind: 'STAFF', id: fixture.staffId }, command: 'StartReview', key: randomUUID(), target: null, match: null, body: {} },
        randomUUID(),
        randomUUID(),
      );
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

    await fixture.asRuntime(async (client) => {
      const reviewed = await requestRow(client, created.requestId, true);
      if (!reviewed) {
        throw new Error(`Missing request ${created.requestId}`);
      }
      const newContactId = randomUUID();
      const nextPhone = syntheticNumber();
      await writeContact(
        client,
        { ring: prelimHarness.ring, keySlots, environment: 'SYNTHETIC' },
        reviewed.id,
        newContactId,
        reviewed.row_version + 1,
        'PHONE',
        { name: 'Replaced Phone User', phone: nextPhone },
      );
      const changed = await updateRequestRow(client, reviewed, reviewed.status, reviewed.type, {
        contact: newContactId,
        address: reviewed.current_address_revision_id,
        appliance: reviewed.current_appliance_revision_id,
        preference: reviewed.current_preference_revision_id,
        assessment: reviewed.current_assessment_id,
      });
      await writeEffect(
        client,
        prelimHarness.ring,
        changed,
        {
          actor: { kind: 'STAFF', id: fixture.staffId },
          command: 'ChangeContact',
          key: randomUUID(),
          target: null,
          match: null,
          body: { contact: { name: 'Replaced Phone User', phone: nextPhone } },
        },
        randomUUID(),
        randomUUID(),
      );
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

    await fixture.asRuntime(async (client) => {
      const changed = await requestRow(client, created.requestId, true);
      if (!changed) {
        throw new Error(`Missing request ${created.requestId}`);
      }
      const cancelled = await updateRequestRow(client, changed, 'CANCELLED', changed.type, {
        contact: changed.current_contact_revision_id,
        address: changed.current_address_revision_id,
        appliance: changed.current_appliance_revision_id,
        preference: changed.current_preference_revision_id,
        assessment: changed.current_assessment_id,
      });
      await writeEffect(
        client,
        prelimHarness.ring,
        cancelled,
        { actor: { kind: 'STAFF', id: fixture.staffId }, command: 'CancelRequest', key: randomUUID(), target: null, match: null, body: {} },
        randomUUID(),
        randomUUID(),
      );
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    // Previous contact must NOT receive STATUS_CHANGED after ChangeContact
    expect(adapter.sendCalls).toHaveLength(1);
    const attempts = await getAttempts(created.requestId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.purpose).toBe('REQUEST_ACCEPTED');
  });
});
