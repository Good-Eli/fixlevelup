import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { readTimeline } from '../src/requests/card/store.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { bindPhoneEndpoint, createPreliminary, issuePhoneLink, redeemPreliminary } from '../src/requests/intake/preliminary.js';
import { requestRow, type RequestRow } from '../src/requests/intake/store.js';
import { createChannelRequest, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import { createMemoryKeySlots, DEFAULT_ACTIVITY_POLICY, seedChannelConnection } from './p07-04-test-helpers.js';
import { createDraftBasis, createFormSession, phoneRequestWriter } from './p07-preliminary-fixture.js';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) { throw new Error(`Missing ${label}`); }
  return value;
}

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function createKeyring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04b-tl-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04b-tl-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04b-tl-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04b-tl-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04b-tl-handle') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

function makeProof(context: P07ChannelContext, phone: string): P07ChannelProof {
  const issuedAt = new Date(Date.now() - 60_000);
  const receivedAt = new Date(Date.now() - 30_000);
  const validUntil = new Date(Date.now() + 600_000);
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
    number: phone,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: true,
    },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : { kind: 'MAX_BOT_HMAC', hmacVerified: true },
  };
}

async function seedChannelAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  provider: 'TG' | 'VK' | 'MAX',
  phone: string,
) {
  const connectionId = await seedChannelConnection(fixture, provider, 'SYNTHETIC');
  const subject = `${provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const rpConsentId = randomUUID();

  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const sealed = sealManagedPayload(ref, ring, plaintext);
    plaintext.fill(0);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(`
      INSERT INTO foundation.phone_identity_numbers
        (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);

    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );
    await client.query(`
      INSERT INTO foundation.endpoint_bindings
        (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
      VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5)`,
    [bindingId, endpointId, identityId, provider === 'TG' ? 'ALLOWED' : 'LOCAL_ONLY', provider === 'TG' ? 'PLATFORM_UNRESTRICTED' : null]);
    await client.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
      SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
        FROM foundation.legal_document_versions v WHERE v.id = $3`,
    [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()]);
  });

  return { connectionId, endpointId, identityId, bindingId, rpConsentId, digest: dig.digest };
}

p07DatabaseIntegration('P07-04b · readTimeline C events (CreateRepair@1 & BindPhoneRequestEndpoint@v>1 for TG|VK|MAX, unknown -> NOT_READY)', () => {
  let fixture: P07Fixture;
  const ring = createKeyring();
  const keySlots = createMemoryKeySlots();
  let basis: Awaited<ReturnType<typeof createDraftBasis>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    basis = await createDraftBasis(fixture);
  });
  afterAll(async () => { await fixture.close(); });

  it('permits (C, CreateRepair, v=1) for TG, VK, and MAX', async () => {
    for (const [idx, provider] of (['TG', 'VK', 'MAX'] as const).entries()) {
      const acc = await seedChannelAccount(fixture, ring, keySlots, provider, `+7999910000${String(idx + 1)}`);
      const requestId = await createChannelRequest(fixture, {
        connectionId: acc.connectionId,
        endpointId: acc.endpointId,
        identityId: acc.identityId,
        bindingId: acc.bindingId,
        proofId: randomUUID(),
        consentId: acc.rpConsentId,
        numberDigest: acc.digest,
        provider,
      });

      const timeline = await fixture.asRuntime(async (client) => {
        const row = must(await requestRow(client, requestId, false), 'requestRow');
        return readTimeline(client, row, true);
      });
      expect(timeline.items).toHaveLength(1);
      expect(timeline.items[0]).toMatchObject({
        version: 1,
        command: 'CreateRepair',
        actorKind: 'C',
        actorChannel: provider,
      });

      // With hasChannelRequests=false, actorChannel is null -> NOT_READY.
      await expect(fixture.asRuntime(async (client) => {
        const row = must(await requestRow(client, requestId, false), 'requestRow');
        return readTimeline(client, row, false);
      })).rejects.toMatchObject({ code: 'NOT_READY' });
    }
  });

  it('permits (C, BindPhoneRequestEndpoint, v>1) for TG, MAX, and VK', async () => {
    const pPorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC' as const,
      codeTtlMs: 30 * 60_000,
      invitationTtlMs: 60 * 60_000,
      draftTtlMs: 7 * 86_400_000,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      serviceNumber: () => Promise.resolve('+79000000000'),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null, invitationIssue: null, invitationRedeem: null },
      draftSource: () => Promise.resolve({ entryId: basis.sourceEntryId, versionId: basis.sourceVersionId }),
      contactNumberDigest: (_c: PoolClient, input: { contactRevisionId: string }) => Promise.resolve(digests.get(input.contactRevisionId)),
    };
    const digests = new Map<string, Buffer>();

    // TG & MAX through real bindPhoneEndpoint.
    for (const [idx, provider] of (['TG', 'MAX'] as const).entries()) {
      const owner = await createFormSession(fixture);
      const phone = `+7999920000${String(idx + 1)}`;
      const prelim = await fixture.asRuntime((client) => createPreliminary(client, pPorts, {
        key: randomUUID(),
        sessionId: owner.sessionId,
        sessionRecheck: () => Promise.resolve(new Date()),
        draft: {
          appliance: { categoryId: basis.categoryId, modelText: 'TL' },
          fault: { faultIds: [], otherDescription: 'Test' },
          address: { street: 'ул. Тест', building: '1' },
          preferredWindows: [{ from: '2026-12-10T09:00:00.000Z', to: '2026-12-10T12:00:00.000Z' }],
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceId: owner.consentId },
        },
      }));
      const written: { revisionId?: string; digest?: Buffer } = {};
      const redeemed = await fixture.asRuntime((client) => redeemPreliminary(client, pPorts, {
        preliminaryId: prelim.preliminaryId,
        code: prelim.code,
        staffId: fixture.staffId,
        cityId: fixture.cityId,
        key: randomUUID(),
        ifMatch: prelim.version,
        contact: { name: 'Client', phone },
        source: 'PHONE',
      }, phoneRequestWriter(fixture, basis, ring, written)));
      const revId = must(written.revisionId, 'revisionId');
      digests.set(revId, must(written.digest, 'digest'));

      const staffTag = await fixture.asRuntime(async (c) => requestRepresentation('STAFF', must(await requestRow(c, redeemed.requestId, false), 'reqRow'), true).etag);
      const invited = await fixture.asRuntime((c) => issuePhoneLink(c, pPorts, {
        requestId: redeemed.requestId,
        contactRevisionId: revId,
        staffId: fixture.staffId,
        callRef: `call-${randomUUID()}`,
        key: randomUUID(),
        ifMatch: staffTag,
      }));
      const connId = await seedChannelConnection(fixture, provider, 'SYNTHETIC');
      const ctx: P07ChannelContext = {
        provider,
        connectionId: connId,
        subject: `${provider.toLowerCase()}-bind-${randomUUID().slice(0, 8)}`,
        displayName: 'Client',
        environment: 'SYNTHETIC',
      };
      const cTag = await fixture.asRuntime(async (c) => requestRepresentation('C', must(await requestRow(c, redeemed.requestId, false), 'reqRow'), true).etag);
      await fixture.asRuntime((c) => bindPhoneEndpoint(c, pPorts, {
        invitationId: invited.invitationId,
        token: invited.token,
        channel: ctx,
        proof: makeProof(ctx, phone),
        key: randomUUID(),
        acceptedTerms: true,
        consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        ifMatch: cTag,
      }));

      const timeline = await fixture.asRuntime(async (c) => readTimeline(c, must(await requestRow(c, redeemed.requestId, false), 'reqRow'), true));
      const bindEvent = timeline.items.find((item) => item.command === 'BindPhoneRequestEndpoint');
      expect(bindEvent).toMatchObject({
        version: 2,
        command: 'BindPhoneRequestEndpoint',
        actorKind: 'C',
        actorChannel: provider,
      });
    }

    // VK BindPhoneRequestEndpoint (v=2) verified against readTimeline SQL join.
    const vkOwner = await createFormSession(fixture);
    const vkPhone = '+79999200003';
    const vkPrelim = await fixture.asRuntime((client) => createPreliminary(client, pPorts, {
      key: randomUUID(),
      sessionId: vkOwner.sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      draft: {
        appliance: { categoryId: basis.categoryId, modelText: 'TL' },
        fault: { faultIds: [], otherDescription: 'Test' },
        address: { street: 'ул. Тест', building: '1' },
        preferredWindows: [{ from: '2026-12-10T09:00:00.000Z', to: '2026-12-10T12:00:00.000Z' }],
        noCall: false,
        consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceId: vkOwner.consentId },
      },
    }));
    const vkWritten: { revisionId?: string; digest?: Buffer } = {};
    const vkRedeemed = await fixture.asRuntime((client) => redeemPreliminary(client, pPorts, {
      preliminaryId: vkPrelim.preliminaryId,
      code: vkPrelim.code,
      staffId: fixture.staffId,
      cityId: fixture.cityId,
      key: randomUUID(),
      ifMatch: vkPrelim.version,
      contact: { name: 'VK Client', phone: vkPhone },
      source: 'PHONE',
    }, phoneRequestWriter(fixture, basis, ring, vkWritten)));
    const vkRevId = must(vkWritten.revisionId, 'vkRevId');
    const vkDigest = must(vkWritten.digest, 'vkDigest');
    digests.set(vkRevId, vkDigest);

    const vkStaffTag = await fixture.asRuntime(async (c) => requestRepresentation('STAFF', must(await requestRow(c, vkRedeemed.requestId, false), 'vkReqRow'), true).etag);
    const vkInvited = await fixture.asRuntime((c) => issuePhoneLink(c, pPorts, {
      requestId: vkRedeemed.requestId,
      contactRevisionId: vkRevId,
      staffId: fixture.staffId,
      callRef: `call-${randomUUID()}`,
      key: randomUUID(),
      ifMatch: vkStaffTag,
    }));
    const vkAcc = await seedChannelAccount(fixture, ring, keySlots, 'VK', vkPhone);
    await fixture.basis(async (client) => {
      const proofId = randomUUID();
      const evId = randomUUID();
      const corrId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const attId = randomUUID();
      await client.query(`
        INSERT INTO foundation.channel_proofs
          (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
        VALUES ($1, $2, $3, 'SYNTHETIC_TEST', $4, $5, 'SYNTHETIC', clock_timestamp() - interval '60 seconds',
          clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [proofId, vkAcc.connectionId, vkAcc.endpointId, vkDigest, randomBytes(32).toString('hex')]);
      await client.query(`UPDATE foundation.channel_proofs SET state = 'CONSUMED', consumed_by_request_id = $2 WHERE id = $1`, [proofId, vkRedeemed.requestId]);
      const details = JSON.stringify({ requestId: vkRedeemed.requestId, status: 'NEW', version: 2 });
      await client.query(`UPDATE foundation.requests SET status = 'NEW' WHERE id = $1`, [vkRedeemed.requestId]);
      await client.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_channel_endpoint_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'BindPhoneRequestEndpoint', $3, 'BindPhoneRequestEndpoint', $4, 'C', $5, 2, $6, $7::jsonb)`,
      [evId, vkRedeemed.requestId, `C:${vkAcc.endpointId}`, randomUUID(), vkAcc.endpointId, corrId, details]);
      await client.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'BindPhoneRequestEndpoint', $2, $3::jsonb)`,
        [auditId, corrId, details]);
      await client.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, evId, JSON.stringify({ requestId: vkRedeemed.requestId, version: 2 })]);
      await client.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 2, $3, 'BindPhoneRequestEndpoint', 'hmac-2026-01', $4, 'NEW', $5, $6)`,
      [evId, vkRedeemed.requestId, corrId, randomBytes(32), auditId, outboxId]);
      await client.query(`
        UPDATE foundation.request_phone_link_challenges
           SET state = 'CONSUMED', consumed_at = clock_timestamp(), consumed_event_id = $2,
               consumed_proof_id = $3, consumed_endpoint_id = $4
         WHERE id = $1`,
      [vkInvited.invitationId, evId, proofId, vkAcc.endpointId]);
      await client.query(`
        INSERT INTO foundation.request_channel_origins
          (request_id, provider, connection_id, endpoint_id, identity_id, proof_id, consent_id, binding_id, created_event_id)
        VALUES ($1, 'VK', $2, $3, $4, $5, $6, $7, $8)`,
      [vkRedeemed.requestId, vkAcc.connectionId, vkAcc.endpointId, vkAcc.identityId, proofId, vkAcc.rpConsentId, vkAcc.bindingId, evId]);
      await client.query(`
        INSERT INTO foundation.request_contact_attestations
          (id, request_id, contact_revision_id, state, source, event_id, invitation_id, proof_id)
        VALUES ($1, $2, $3, 'CLIENT_CONFIRMED', 'CHANNEL', $4, $5, $6)`,
      [attId, vkRedeemed.requestId, vkRevId, evId, vkInvited.invitationId, proofId]);
    });

    const vkTimeline = await fixture.asRuntime(async (c) => readTimeline(c, must(await requestRow(c, vkRedeemed.requestId, false), 'vkReqRow'), true));
    expect(vkTimeline.items[0]).toMatchObject({
      version: 2,
      command: 'BindPhoneRequestEndpoint',
      actorKind: 'C',
      actorChannel: 'VK',
    });
  });

  it('rejects unknown or disallowed C timeline events with NOT_READY', async () => {
    const fakeRow = { id: randomUUID(), row_version: 2 } as unknown as RequestRow;
    const cases = [
      { version: 2, command: 'CancelRequest', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: 'TG' },
      { version: 2, command: 'ChangeDetails', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: 'TG' },
      { version: 2, command: 'CreateRepair', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: 'TG' },
      { version: 1, command: 'BindPhoneRequestEndpoint', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: 'MAX' },
      { version: 1, command: 'CreateRepair', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: null },
      { version: 2, command: 'ApproveQuote', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: 'VK' },
    ];
    for (const row of cases) {
      const stubClient = {
        query: () => Promise.resolve({ rows: [row] }),
      } as unknown as PoolClient;
      let err: unknown;
      try {
        await readTimeline(stubClient, fakeRow, true);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RequestFailure);
      expect((err as RequestFailure).code).toBe('NOT_READY');
    }
  });
});
