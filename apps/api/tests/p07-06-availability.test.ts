/**
 * P07-06a · Unified availability gate (`maintenance = true` across P07-01..05),
 * `peekReaderIdentity` neutral 404, split `processAndPublishClientFile`,
 * historical metadata preservation, and full `issue -> claim -> confirm` matrix
 * (docs/P07-06-CONTRACT.md §4.4 п.6, §4.6, §8 `p07-06-availability`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createGeneralInquiry } from '../src/contact-tasks/tasks.js';
import { admitClientFileRead, claimClientFileRead } from '../src/files/client-files/access.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import { ACTIVE_BINDING_CROSS_BASIS_SQL, lockReaderContext, peekReaderIdentity } from '../src/history/access/authorize.js';
import { acceptInvitation, inviteToGroup, previewInvitation } from '../src/history/invitations/service.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { checkPrimaryCommunicationRight, selectPrimaryEndpoint } from '../src/notifications/routing.js';
import { getNotificationSettings, setReserveNotifications } from '../src/notifications/settings.js';
import { sealClientHandle } from '../src/requests/crypto/client-handle.js';
import { channelActivityPolicy } from '../src/requests/intake/channel-policy.js';
import { lockConnection } from '../src/requests/intake/channel.js';
import {
  claimChannelLink,
  confirmChannelLink,
  issueChannelLink,
  pairingChallenge,
  spendClaimAttempt,
  type ChannelLinkPorts,
} from '../src/requests/intake/channel-link.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { requestRow } from '../src/requests/intake/store.js';
import {
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
} from './p07-04-test-helpers.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';
import {
  p07DatabaseIntegration,
  seedWaitingRequest,
  startP07Database,
  type P07Fixture,
} from './p07-fixture.js';

p07DatabaseIntegration('P07-06a availability gates and issue->claim->confirm matrix (§4.4 п.6, §4.6, §8)', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 180_000);

  afterAll(async () => {
    await fixture.close();
  });

  async function setMaintenanceFlag(connectionId: string, maintenance: boolean): Promise<void> {
    await fixture.asRuntime((client) =>
      client.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = $2,
                maintenance_reason = CASE WHEN $2 THEN 'test maintenance' ELSE NULL END,
                row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [connectionId, maintenance],
      ),
    );
  }

  async function setConnectionState(connectionId: string, state: 'ACTIVE' | 'SUSPENDED'): Promise<void> {
    await fixture.asRuntime(async (client) => {
      await client.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))`,
        [connectionId],
      );
      await client.query(`UPDATE foundation.channel_connections SET state = $2 WHERE id = $1::uuid`, [connectionId, state]);
    });
  }

  it('closes admission across P07-01, P07-04, and P07-05 gates when maintenance=true, including neutral 404 on admitClientFileRead', async () => {
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const { gate, journal, audit } = await initReadyGate(fixture);

    const connId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const acc = await seedBoundAccount(fixture, keyring, keySlots, '+79994445566', {
      provider: 'TG',
      connectionId: connId,
    });
    const inviterConnId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const inviter = await seedBoundAccount(fixture, keyring, keySlots, '+79994445500', {
      provider: 'TG',
      connectionId: inviterConnId,
    });
    const invPorts = { ring: keyring, keySlots, gate, audit, journal, activityPolicy: channelActivityPolicy };
    const validInv = await inviteToGroup(fixture.runtime, invPorts, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79994445566',
      idempotencyKey: randomUUID(),
    });
    if (validInv.replayed) { throw new Error('Expected fresh invitation'); }

    // Seed file_runtime_epochs & request-bound client file intent BEFORE enabling maintenance
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.file_runtime_epochs(singleton, namespace_id, epoch, mode)
         VALUES (true, $1::uuid, 1, 'ACTIVE')
         ON CONFLICT (singleton) DO NOTHING`,
        [randomUUID()],
      );
    });
    const basics = await seedCatalogBasics(fixture);
    await submitChannelRequest(fixture, keyring, keySlots, basics, acc.context, '+79994445566');
    const filePorts = {
      ring: keyring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      activityPolicy: channelActivityPolicy,
      storage: createTestClientFileStorage(),
      ledger: createTestClientFileLedger(),
      sanitizer: createTestClientFileSanitizer(),
      quarantineBucket: 'q-bucket',
      sanitizedBucket: 's-bucket',
    };
    const ownerHist = await fixture.asRuntime((c) =>
      readGroupHistory(c, { ring: keyring, gate }, { context: acc.context, cursor: null, limit: 20 }),
    );
    const reqHandle = ownerHist.items[0]?.requestHandle;
    if (!reqHandle) { throw new Error('Expected requestHandle from readGroupHistory'); }
    const fileIntent = await createClientFileIntent(fixture.runtime, filePorts, {
      context: acc.context,
      targetRequestHandle: reqHandle,
      declaredMime: 'image/png',
      declaredBytes: 64,
      consentId: acc.consentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, filePorts, {
      context: acc.context,
      intentId: fileIntent.intentId,
      rawBytes: Buffer.alloc(64, 0x89),
    });

    const seeded = await seedWaitingRequest(fixture, { provider: 'TG' });
    const reqId = seeded.requestId;
    await setMaintenanceFlag(connId, true);

    // P07-01 lockConnection -> CHANNEL_NOT_READY
    await expect(
      fixture.asRuntime((client) => lockConnection(client, {
        provider: 'TG',
        connectionId: connId,
        environment: 'SYNTHETIC',
        subject: acc.context.subject,
      })),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    // P07-04 peekReaderIdentity & lockReaderContext & readGroupHistory -> NOT_FOUND
    await expect(
      fixture.asRuntime((client) => peekReaderIdentity(client, acc.context)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      fixture.asRuntime((client) => lockReaderContext(client, gate, acc.context)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      fixture.asRuntime((client) => readGroupHistory(client, { ring: keyring, gate }, { context: acc.context, cursor: null })),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // P07-04 admitClientFileRead -> neutral 404 NOT_FOUND (never 409 STALE_CLAIM)
    const handle = sealClientHandle(
      keyring,
      { requestId: reqId, ownerIdentityId: acc.identityId, accessEpoch: '1' },
      { readerIdentityId: acc.identityId, readerEndpointId: acc.endpointId, purpose: 'CARD_READ' },
    );
    const head = { confirmedGeneration: 1, headSeq: 1, headHash: '0'.repeat(64), attestedAfterRestore: true as const };
    await expect(
      admitClientFileRead(
        fixture.runtime,
        {
          ring: keyring,
          gate,
          ledger: { currentHead: () => Promise.resolve(head) } as never,
          storage: { getObject: () => Promise.resolve(Buffer.alloc(0)) } as never,
          runtimeEpoch: () => Promise.resolve(1),
          fStorageReader: { readObject: () => Promise.resolve(Buffer.alloc(0)) } as never,
        },
        {
          context: acc.context,
          requestHandle: handle,
          fileId: randomUUID(),
          claimId: randomUUID(),
          claimSecret: 'secret-value-at-least-16-chars',
        },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      claimClientFileRead(
        fixture.runtime,
        {
          ring: keyring,
          gate,
          ledger: { currentHead: () => Promise.resolve(head) },
        } as never,
        {
          context: acc.context,
          requestHandle: handle,
          fileId: randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // P07-04 ACTIVE_BINDING_CROSS_BASIS_SQL excludes maintenance connection
    const activeRows = await fixture.asRuntime(async (client) =>
      (await client.query(`WITH ab AS (${ACTIVE_BINDING_CROSS_BASIS_SQL}) SELECT id FROM ab WHERE identity_id = $1::uuid`, [acc.identityId])).rowCount,
    );
    expect(activeRows).toBe(0);

    // P07-04 previewInvitation & acceptInvitation exclude preBound when connection is in maintenance
    // (resolveInvitationRecipient maps CHANNEL_NOT_READY from fallback decideContinuation to INVITATION_INVALID)
    await expect(
      fixture.asRuntime((client) =>
        previewInvitation(
          client,
          invPorts,
          {
            token: validInv.linkToken,
            claim: { context: acc.context, proof: makeProof(acc.context, '+79994445566') },
          },
        ),
      ),
    ).rejects.toMatchObject({ code: 'INVITATION_INVALID' });

    await expect(
      acceptInvitation(
        fixture.runtime,
        invPorts,
        {
          token: validInv.linkToken,
          ifMatch: '0',
          idempotencyKey: randomUUID(),
          claim: { context: acc.context, proof: makeProof(acc.context, '+79994445566') },
        },
      ),
    ).rejects.toMatchObject({ code: 'INVITATION_INVALID' });

    // P07-04c processAndPublishClientFile under maintenance: sanitizes to READY, but does NOT bind to request_client_files
    const publishedUnderMaint = await processAndPublishClientFile(fixture.runtime, filePorts, fileIntent.intentId);
    expect(publishedUnderMaint.state).toBe('READY');
    expect(publishedUnderMaint.fileId).not.toBeNull();
    expect(publishedUnderMaint.attachedRequestId).toBeNull();
    const { rows: attachedUnderMaint } = await fixture.runtime.query(
      `SELECT 1 FROM foundation.request_client_files WHERE intent_id = $1::uuid`,
      [fileIntent.intentId],
    );
    expect(attachedUnderMaint).toHaveLength(0);

    // P07-05 notifications/settings (both get and set enabled=false) -> NOT_FOUND / CHANNEL_NOT_READY
    await expect(
      fixture.asRuntime((client) => getNotificationSettings(client, gate, acc.context)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: acc.context,
        enabled: false,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // P07-05 contact-tasks -> CHANNEL_PROOF_REQUIRED (matching SUSPENDED)
    await expect(
      createGeneralInquiry(
        fixture.runtime,
        {
          ring: keyring,
          environment: 'SYNTHETIC',
          gate,
        },
        {
          context: acc.context,
          text: 'Need help',
          cityId: fixture.cityId,
          idempotencyKey: randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_PROOF_REQUIRED' });

    // P07-05 routing checkPrimaryCommunicationRight -> CHANNEL_MAINTENANCE
    const ep = await fixture.asRuntime((client) =>
      selectPrimaryEndpoint(client, {
        connectionId: connId,
        endpointId: acc.endpointId,
        identityId: acc.identityId,
      }),
    );
    if (!ep) { throw new Error('Expected primary endpoint'); }
    expect(ep.connectionMaintenance).toBe(true);
    const comm = await fixture.asRuntime((client) => checkPrimaryCommunicationRight(client, ep, null));
    expect(comm).toBe('CHANNEL_MAINTENANCE');

    await setMaintenanceFlag(connId, false);

    // Positive control: once maintenance is OFF, valid invitation preview succeeds via preBound
    const previewOk = await fixture.asRuntime((client) =>
      previewInvitation(client, invPorts, {
        token: validInv.linkToken,
        claim: { context: acc.context, proof: makeProof(acc.context, '+79994445566') },
      }),
    );
    expect(previewOk.destinationKind).toBe('NEW_GROUP');
  });

  it('enforces the full issue -> claim -> confirm matrix (§4.6) including A-off, evidence failure, maintenance/SUSPENDED, missing E, and idempotent replay', async () => {
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const connId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const acc = await seedBoundAccount(fixture, keyring, keySlots, '+79995556677', {
      provider: 'TG',
      connectionId: connId,
    });

    const createPorts = (overrides?: Partial<ChannelLinkPorts>): ChannelLinkPorts => ({
      ring: keyring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      linkTtlMs: 300_000,
      claimAttempts: 5,
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      readiness: () => Promise.resolve({ connectionId: connId }),
      permits: () => Promise.resolve({ platform: true, optIn: true }),
      activityPolicy: channelActivityPolicy,
      syntheticChannel: (c) => c.environment === 'SYNTHETIC',
      ...overrides,
    });

    const seedWaiting = async () => {
      const seeded = await seedWaitingRequest(fixture, { provider: 'TG' });
      const etag = await fixture.asRuntime(async (client) => {
        const row = await requestRow(client, seeded.requestId, false);
        if (!row) { throw new Error('Missing waiting request'); }
        return requestRepresentation('F', row, true).etag;
      });
      return {
        requestId: seeded.requestId,
        connectionId: connId,
        etag,
        session: { sessionId: seeded.sessionId, recheck: () => Promise.resolve(new Date(Date.now() + 60_000)) },
      };
    };

    const doClaim = async (linkId: string, token: string, phone: string, subjectSuffix: string,
      overrides?: Partial<ChannelLinkPorts>, key = randomUUID()) => {
      const p = createPorts(overrides);
      const attempt = await fixture.asRuntime((client) => spendClaimAttempt(client, p, { linkId, token }));
      const ctx = { ...acc.context, connectionId: connId, subject: `tg-claim-${subjectSuffix}` };
      return fixture.asRuntime((client) => claimChannelLink(client, p, {
        channel: ctx,
        proof: makeProof(ctx, phone),
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        acceptedTerms: true,
        consentEvidenceRef: randomUUID(),
        token,
        linkId,
        attempt,
        key,
      }));
    };

    const tokenKeyIdOf = async (linkId: string) => {
      const { rows: [r] } = await fixture.migrator.query<{ token_key_id: string }>(
        'SELECT token_key_id FROM foundation.channel_link_challenges WHERE id = $1::uuid', [linkId]);
      if (!r) { throw new Error('Missing challenge'); }
      return r.token_key_id;
    };

    const proofIdOf = async (linkId: string) => {
      const { rows: [r] } = await fixture.migrator.query<{ candidate_proof_id: string }>(
        'SELECT candidate_proof_id FROM foundation.channel_link_challenges WHERE id = $1::uuid', [linkId]);
      if (!r?.candidate_proof_id) { throw new Error('Missing candidate_proof_id'); }
      return r.candidate_proof_id;
    };

    // 1. A-off (catalog hidden) is allowed on all 3 steps: issue -> claim -> confirm
    const w1 = await seedWaiting();
    const issueKey1 = randomUUID();
    const issued1 = await fixture.asRuntime((client) =>
      issueChannelLink(client, createPorts({ readiness: () => Promise.resolve({ connectionId: w1.connectionId }) }), {
        requestId: w1.requestId,
        ifMatch: w1.etag,
        key: issueKey1,
        session: w1.session,
      }),
    );
    expect(issued1.linkId).toBeTruthy();

    const claimKey1 = randomUUID();
    const claimSubj1 = `1-${randomBytes(4).toString('hex')}`;
    const claimed1 = await doClaim(issued1.linkId, issued1.token, '+79995556677', claimSubj1, undefined, claimKey1);
    expect(claimed1.accepted).toBe(true);

    // Idempotent replay of claim while link is CANDIDATE succeeds even when readiness fails or maintenance=true
    await setMaintenanceFlag(w1.connectionId, true);
    const replayedClaim = await doClaim(
      issued1.linkId, issued1.token, '+79995556677', claimSubj1,
      { readiness: () => Promise.resolve(undefined) }, claimKey1,
    );
    expect(replayedClaim.accepted).toBe(true);
    await setMaintenanceFlag(w1.connectionId, false);

    // 2. Evidence failure (readiness -> undefined) -> 409 CHANNEL_NOT_READY on issue, non-replayed claim, non-replayed confirm
    const wFail = await seedWaiting();
    await expect(
      fixture.asRuntime((client) =>
        issueChannelLink(client, createPorts({ readiness: () => Promise.resolve(undefined) }), {
          requestId: wFail.requestId,
          ifMatch: wFail.etag,
          key: randomUUID(),
          session: wFail.session,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    const wClaimFail = await seedWaiting();
    const issuedClaimFail = await fixture.asRuntime((client) =>
      issueChannelLink(client, createPorts(), {
        requestId: wClaimFail.requestId,
        ifMatch: wClaimFail.etag,
        key: randomUUID(),
        session: wClaimFail.session,
      }),
    );
    await expect(
      doClaim(issuedClaimFail.linkId, issuedClaimFail.token, '+79995556678', `cf-${randomBytes(4).toString('hex')}`, {
        readiness: () => Promise.resolve(undefined),
      }),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    // 3. maintenance = true -> 409 CHANNEL_NOT_READY on issue & confirm, 404 NOT_FOUND on claim
    await setMaintenanceFlag(wFail.connectionId, true);
    await expect(
      fixture.asRuntime((client) =>
        issueChannelLink(client, createPorts({ readiness: () => Promise.resolve({ connectionId: wFail.connectionId }) }), {
          requestId: wFail.requestId,
          ifMatch: wFail.etag,
          key: randomUUID(),
          session: wFail.session,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    await expect(
      doClaim(issuedClaimFail.linkId, issuedClaimFail.token, '+79995556679', `maint-${randomBytes(4).toString('hex')}`),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const pairing1 = pairingChallenge(keyring, issued1.linkId, 1, await proofIdOf(issued1.linkId), await tokenKeyIdOf(issued1.linkId));
    await expect(
      fixture.asRuntime((client) =>
        confirmChannelLink(client, createPorts(), {
          linkId: issued1.linkId,
          session: w1.session,
          candidateVersion: 1,
          pairing: pairing1,
          confirmed: true,
          key: randomUUID(),
          ifMatch: w1.etag,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });
    await setMaintenanceFlag(wFail.connectionId, false);

    // 4. SUSPENDED -> 409 CHANNEL_NOT_READY on issue & confirm, 404 NOT_FOUND on claim
    await setConnectionState(wFail.connectionId, 'SUSPENDED');
    await expect(
      fixture.asRuntime((client) =>
        issueChannelLink(client, createPorts({ readiness: () => Promise.resolve({ connectionId: wFail.connectionId }) }), {
          requestId: wFail.requestId,
          ifMatch: wFail.etag,
          key: randomUUID(),
          session: wFail.session,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    await expect(
      doClaim(issuedClaimFail.linkId, issuedClaimFail.token, '+79995556680', `susp-${randomBytes(4).toString('hex')}`),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      fixture.asRuntime((client) =>
        confirmChannelLink(client, createPorts(), {
          linkId: issued1.linkId,
          session: w1.session,
          candidateVersion: 1,
          pairing: pairing1,
          confirmed: true,
          key: randomUUID(),
          ifMatch: w1.etag,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });
    await setConnectionState(wFail.connectionId, 'ACTIVE');

    // 5. Evidence failure & missing E (permits: false) on confirm -> 409 CHANNEL_NOT_READY
    await expect(
      fixture.asRuntime((client) =>
        confirmChannelLink(client, createPorts({ readiness: () => Promise.resolve(undefined) }), {
          linkId: issued1.linkId,
          session: w1.session,
          candidateVersion: 1,
          pairing: pairing1,
          confirmed: true,
          key: randomUUID(),
          ifMatch: w1.etag,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    await expect(
      fixture.asRuntime((client) =>
        confirmChannelLink(client, createPorts({ permits: () => Promise.resolve({ platform: false, optIn: true }) }), {
          linkId: issued1.linkId,
          session: w1.session,
          candidateVersion: 1,
          pairing: pairing1,
          confirmed: true,
          key: randomUUID(),
          ifMatch: w1.etag,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_READY' });

    // Confirm succeeds when A-off (readiness resolves to connectionId) & E permits
    const confirmKey1 = randomUUID();
    const confirmed1 = await fixture.asRuntime((client) =>
      confirmChannelLink(client, createPorts(), {
        linkId: issued1.linkId,
        session: w1.session,
        candidateVersion: 1,
        pairing: pairing1,
        confirmed: true,
        key: confirmKey1,
        ifMatch: w1.etag,
      }),
    );
    expect(confirmed1.replayed).toBe(false);

    // 6. Idempotent replays of issue and confirm succeed even when readiness later fails or maintenance=true
    await setMaintenanceFlag(w1.connectionId, true);
    const replayedIssue = await fixture.asRuntime((client) =>
      issueChannelLink(client, createPorts({ readiness: () => Promise.resolve(undefined) }), {
        requestId: w1.requestId,
        ifMatch: w1.etag,
        key: issueKey1,
        session: w1.session,
      }),
    );
    expect(replayedIssue.linkId).toBe(issued1.linkId);

    const replayedConfirm = await fixture.asRuntime((client) =>
      confirmChannelLink(client, createPorts({ readiness: () => Promise.resolve(undefined) }), {
        linkId: issued1.linkId,
        session: w1.session,
        candidateVersion: 1,
        pairing: pairing1,
        confirmed: true,
        key: confirmKey1,
        ifMatch: w1.etag,
      }),
    );
    expect(replayedConfirm.replayed).toBe(true);
    await setMaintenanceFlag(w1.connectionId, false);
  });
});
