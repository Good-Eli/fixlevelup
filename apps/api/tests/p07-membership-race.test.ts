import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import {
  changeCrossChannelConsentWithPool,
  completeLinkConfirmationWithPool,
  identityContinuationApi,
  recordReissueWithPool,
  replaceNumberWithPool,
  type ContinuationApiPorts,
} from '../src/requests/identity/api.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { createRequestWithEvent, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  DEFAULT_ACTIVITY_POLICY,
  seedChannelConnection,
} from './p07-04-test-helpers.js';

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function makeRing(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

function makeProof(context: P07ChannelContext, phoneE164: string): P07ChannelProof {
  const issuedAt = new Date();
  const receivedAt = new Date(issuedAt.getTime() + 100);
  const validUntil = new Date(issuedAt.getTime() + 600_000);
  const payloadSha256 = createHash('sha256')
    .update(`${context.connectionId}:${context.subject}:${phoneE164}:${issuedAt.toISOString()}:${randomUUID()}`)
    .digest('hex');
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'MAX' ? 'MAX_BOT_CONTACT' : 'TG_CONTACT_REQUEST',
    number: phoneE164,
    payloadSha256,
    issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(), fresh: true },
    senderLink: context.provider === 'MAX'
      ? { kind: 'MAX_BOT_HMAC', hmacVerified: true }
      : { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject },
  };
}

async function seedAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  phone: string,
  provider: P07Provider = 'TG',
) {
  const connectionId = await seedChannelConnection(fixture, provider, 'SYNTHETIC');
  const subject = `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = { provider, connectionId, subject, displayName: 'Test Client', environment: 'SYNTHETIC' };
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const rpConsentId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ring, plaintext);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(
      `INSERT INTO foundation.phone_identity_numbers (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext],
    );
    await client.query(`INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`, [endpointId, connectionId, subject]);
    await client.query(
      `INSERT INTO foundation.endpoint_bindings (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5, NULL)`,
      [
        bindingId,
        endpointId,
        identityId,
        provider === 'TG' ? 'ALLOWED' : provider === 'MAX' ? 'CONSENT_REQUIRED' : 'LOCAL_ONLY',
        provider === 'TG' ? 'PLATFORM_UNRESTRICTED' : null,
      ],
    );
    await client.query(
      `INSERT INTO foundation.consent_records (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
       SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
         FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()],
    );
  });
  return { context, identityId, endpointId, bindingId };
}

p07DatabaseIntegration('P07-04a · concurrent accept serialized by p07_identity_lock_key', () => {
  let fixture: P07Fixture;
  const ring = makeRing();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const journal = new LocalDurableRevocationJournal();

  beforeAll(async () => {
    fixture = await startP07Database();
    await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
  });
  afterAll(async () => { await fixture.close(); });

  it('serializes concurrent accepts for the same identity so at most one succeeds', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const ports = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const inv1 = await seedAccount(fixture, ring, keySlots, '+79992220001');
    const inv2 = await seedAccount(fixture, ring, keySlots, '+79992220002');
    const targetPhone = '+79992220003';
    const target = await seedAccount(fixture, ring, keySlots, targetPhone);

    const issue1 = await inviteToGroup(fixture.runtime, ports, {
      context: inv1.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: targetPhone,
      idempotencyKey: randomUUID(),
    });
    const issue2 = await inviteToGroup(fixture.runtime, ports, {
      context: inv2.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: targetPhone,
      idempotencyKey: randomUUID(),
    });
    if (issue1.replayed || issue2.replayed) { throw new Error('Expected fresh tokens'); }

    const results = await Promise.allSettled([
      acceptInvitation(fixture.runtime, ports, {
        claim: { context: target.context, proof: makeProof(target.context, targetPhone) },
        token: issue1.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      }),
      acceptInvitation(fixture.runtime, ports, {
        claim: { context: target.context, proof: makeProof(target.context, targetPhone) },
        token: issue2.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    const { rows } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.history_group_memberships WHERE identity_id = $1::uuid AND left_at IS NULL`,
      [target.identityId],
    );
    expect(Number(rows[0]?.count)).toBe(1);
  });

  it('serializes concurrent removeMember vs inviteToGroup/acceptInvitation and keeps state_version monotonic', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79992230001');
    const bPhone = '+79992230002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);
    const cPhone = '+79992230003';
    const c = await seedAccount(fixture, ring, keySlots, cPhone);

    const i1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (i1.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: i1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grp.groupId) { throw new Error('expected groupId'); }

    const i2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp.groupId,
      ifMatch: grp.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (i2.replayed) { throw new Error('expected fresh invite'); }

    const [remRes, accRes] = await Promise.allSettled([
      removeMember(fixture.runtime, grpPorts, {
        context: a.context,
        targetIdentityId: b.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: grp.compositionVersion,
        confirm: true,
      }),
      acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: c.context, proof: makeProof(c.context, cPhone) },
        token: i2.linkToken,
        ifMatch: String(grp.stateVersion),
        idempotencyKey: randomUUID(),
      }),
    ]);

    const successes = [remRes, accRes].filter((r) => r.status === 'fulfilled');
    expect(successes).toHaveLength(1);

    const { rows: [grpRow] } = await fixture.migrator.query<{ state_version: number }>(
      `SELECT state_version FROM foundation.history_groups WHERE id = $1::uuid`,
      [grp.groupId],
    );
    expect(grpRow?.state_version).toBe(grp.stateVersion + 1);
  });

  it('serializes G3 replaceNumberWithPool with removeMember via p07_identity_lock_key', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };
    const contPorts: ContinuationApiPorts = {
      ring,
      keySlots,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      staffCapability: { permits: () => Promise.resolve(true) },
      revocationJournal: journal,
      revocationGate: gate,
    };

    const a = await seedAccount(fixture, ring, keySlots, '+79992240001');
    const bPhone = '+79992240002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    const i1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (i1.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: i1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));

    const [repOutcome, remOutcome] = await Promise.allSettled([
      replaceNumberWithPool(fixture.runtime, contPorts, { kind: 'C', context: b.context }, {
        expectedBindingVersion: 1,
        newClaim: { context: b.context, proof: makeProof(b.context, '+79992240099') },
        key: randomUUID(),
      }),
      removeMember(fixture.runtime, grpPorts, {
        context: a.context,
        targetIdentityId: b.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: grp.compositionVersion,
        confirm: true,
      }),
    ]);

    if (repOutcome.status === 'rejected') { throw repOutcome.reason; }
    if (remOutcome.status === 'rejected') { throw remOutcome.reason; }
    expect(repOutcome.status).toBe('fulfilled');
    expect(remOutcome.status).toBe('fulfilled');

    const { rows: [bMem] } = await fixture.migrator.query<{ left_at: string | null }>(
      `SELECT left_at::text FROM foundation.history_group_memberships WHERE identity_id = $1::uuid`,
      [b.identityId],
    );
    expect(bMem?.left_at).not.toBeNull();
  });

  it('serializes B4 recordReissueWithPool, B3.1 completeLinkConfirmationWithPool, and changeCrossChannelConsentWithPool with removeMember', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };
    const contPorts: ContinuationApiPorts = {
      ring,
      keySlots,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      staffCapability: { permits: () => Promise.resolve(true) },
      reissueEvidence: {
        permitsCity: () => Promise.resolve(true),
        verify: (_c, input) => Promise.resolve({
          staffId: input.staffId,
          cityId: input.cityId,
          requestId: input.requestId,
          endpointId: input.endpointId,
          numberDigest: input.numberDigest,
          digestKeyId: input.digestKeyId,
          oldNumberId: input.oldNumberId,
          evidenceRef: input.evidenceRef,
        }),
      },
      revocationJournal: journal,
      revocationGate: gate,
    };
    const api = identityContinuationApi(fixture.runtime, contPorts);

    // 1. B4 recordReissueWithPool vs removeMember
    const a1 = await seedAccount(fixture, ring, keySlots, '+79992250001');
    const b1Phone = '+79992250002';
    const b1 = await seedAccount(fixture, ring, keySlots, b1Phone);
    const i1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a1.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: b1Phone,
      idempotencyKey: randomUUID(),
    });
    if (i1.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b1.context, proof: makeProof(b1.context, b1Phone) },
      token: i1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const grp1 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a1.context));
    const reqId = await createRequestWithEvent(fixture);
    const newConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const newCtx: P07ChannelContext = { provider: 'TG', connectionId: newConnId, subject: `reissue-race-${randomUUID().slice(0, 8)}`, displayName: 'New', environment: 'SYNTHETIC' };

    const [reissueRes, rem1Res] = await Promise.allSettled([
      recordReissueWithPool(fixture.runtime, contPorts, { kind: 'STAFF', staffId: fixture.staffId }, {
        requestId: reqId,
        newOwnerClaim: { context: newCtx, proof: makeProof(newCtx, b1Phone) },
        evidenceRef: randomUUID(),
        key: randomUUID(),
      }),
      removeMember(fixture.runtime, grpPorts, {
        context: a1.context,
        targetIdentityId: b1.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: grp1.compositionVersion,
        confirm: true,
      }),
    ]);
    expect(reissueRes.status).toBe('fulfilled');
    expect(rem1Res.status).toBe('fulfilled');

    // 2. B3.1 completeLinkConfirmationWithPool vs removeMember
    const a2 = await seedAccount(fixture, ring, keySlots, '+79992250003');
    const b2Phone = '+79992250004';
    const b2 = await seedAccount(fixture, ring, keySlots, b2Phone);
    const i2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a2.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: b2Phone,
      idempotencyKey: randomUUID(),
    });
    if (i2.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b2.context, proof: makeProof(b2.context, b2Phone) },
      token: i2.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const grp2 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a2.context));

    const isoApi = identityContinuationApi(fixture.runtime, {
      ...contPorts,
      ownership: { resolve: () => Promise.resolve({ kind: 'AMBIGUOUS' }) },
    });
    const isoConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const isoCtx: P07ChannelContext = { provider: 'TG', connectionId: isoConnId, subject: `iso-race-${randomUUID().slice(0, 8)}`, displayName: 'Iso', environment: 'SYNTHETIC' };
    const isoRes = await isoApi.continueHistory(
      { kind: 'C', context: isoCtx },
      { claim: { context: isoCtx, proof: makeProof(isoCtx, b2Phone) }, key: randomUUID() },
    );
    expect(isoRes.outcome).toBe('ISOLATED');
    const handoff = await api.prepareLinkHandoff(
      { kind: 'C', context: isoCtx },
      { context: isoCtx, proof: makeProof(isoCtx, b2Phone) },
    );
    const issuedConf = await api.issueLinkConfirmation(
      { kind: 'C', context: b2.context },
      { pairHandle: handoff.pairHandle, key: randomUUID() },
    );
    await api.presentLinkProof(
      { kind: 'C', context: b2.context },
      { confirmationId: issuedConf.confirmationId, claim: { context: b2.context, proof: makeProof(b2.context, b2Phone) } },
    );
    await api.presentLinkProof(
      { kind: 'C', context: isoCtx },
      { confirmationId: issuedConf.confirmationId, claim: { context: isoCtx, proof: makeProof(isoCtx, b2Phone) } },
    );

    const [confRes, rem2Res] = await Promise.allSettled([
      completeLinkConfirmationWithPool(fixture.runtime, contPorts, { kind: 'C', context: b2.context }, {
        confirmationId: issuedConf.confirmationId,
        key: randomUUID(),
      }),
      removeMember(fixture.runtime, grpPorts, {
        context: a2.context,
        targetIdentityId: b2.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: grp2.compositionVersion,
        confirm: true,
      }),
    ]);
    expect(confRes.status).toBe('fulfilled');
    expect(rem2Res.status).toBe('fulfilled');

    // 3. changeCrossChannelConsentWithPool (MAX) vs removeMember
    const crossDocId = randomUUID();
    const crossVerId = randomUUID();
    await fixture.basis(async (client) => {
      const { rows: [existing] } = await client.query<{ id: string; current_version_id: string }>(
        `SELECT id, current_version_id FROM foundation.legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM' LIMIT 1`,
      );
      if (existing?.current_version_id) {
        return;
      }
      const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for P07-04 race tests.';
      await client.query(
        `INSERT INTO foundation.legal_documents (id, purpose, kind) VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
        [crossDocId],
      );
      await client.query(
        `INSERT INTO foundation.legal_document_versions
           (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
         VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-Channel Consent', $3,
                 encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'CONSENT', 'synthetic:p07-04', $4)`,
        [crossVerId, crossDocId, body, fixture.staffId],
      );
      await client.query(
        `UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`,
        [crossDocId, crossVerId],
      );
    });
    const { rows: [docRow] } = await fixture.migrator.query<{ current_version_id: string }>(
      `SELECT current_version_id FROM foundation.legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM' LIMIT 1`,
    );
    if (!docRow?.current_version_id) { throw new Error('expected cross-channel doc'); }

    const a3 = await seedAccount(fixture, ring, keySlots, '+79992250005');
    const b3Phone = '+79992250006';
    const b3 = await seedAccount(fixture, ring, keySlots, b3Phone, 'MAX');
    const i3 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a3.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: b3Phone,
      idempotencyKey: randomUUID(),
    });
    if (i3.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b3.context, proof: makeProof(b3.context, b3Phone) },
      token: i3.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const grp3 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a3.context));

    const [consentRes, rem3Res] = await Promise.allSettled([
      changeCrossChannelConsentWithPool(fixture.runtime, contPorts, { kind: 'C', context: b3.context }, {
        action: 'GIVEN',
        expectedBindingVersion: 1,
        evidenceRef: randomUUID(),
        key: randomUUID(),
        documentVersionId: docRow.current_version_id,
        claim: { context: b3.context, proof: makeProof(b3.context, b3Phone) },
      }),
      removeMember(fixture.runtime, grpPorts, {
        context: a3.context,
        targetIdentityId: b3.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: grp3.compositionVersion,
        confirm: true,
      }),
    ]);
    expect(consentRes.status).toBe('fulfilled');
    expect(rem3Res.status).toBe('fulfilled');
  });
});
