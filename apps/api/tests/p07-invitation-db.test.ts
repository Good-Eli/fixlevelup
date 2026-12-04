import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import {
  acceptInvitation,
  declineInvitation,
  inviteToGroup,
  reissueInvitation,
} from '../src/history/invitations/service.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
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
    method: 'TG_CONTACT_REQUEST',
    number: phoneE164,
    payloadSha256,
    issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(), fresh: true },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject },
  };
}

async function seedAccount(fixture: P07Fixture, ring: KeyringConfig, keySlots: PayloadKeySlots, phone: string) {
  const connectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
  const subject = `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = { provider: 'TG', connectionId, subject, displayName: 'Test Client', environment: 'SYNTHETIC' };
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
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
       VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
      [bindingId, endpointId, identityId],
    );
    await client.query(
      `INSERT INTO foundation.consent_records (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
       SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
         FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [randomUUID(), endpointId, fixture.consentDocumentVersionId, randomUUID()],
    );
  });
  return { context, identityId, endpointId, bindingId };
}

p07DatabaseIntegration('P07-04a · invitations issue/reissue/decline/supersede & atomic audit rollback', () => {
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

  it('handles reissue (non-replayable token), decline, and inviter-leave auto-supersede', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79993330001');
    const bPhone = '+79993330002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    const issueKey = randomUUID();
    const issued = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: issueKey,
    });
    expect(issued.replayed).toBe(false);
    const replayed = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: issueKey,
    });
    expect(replayed.replayed).toBe(true);
    if (replayed.replayed) {
      expect(replayed.linkToken).toBeNull();
      expect(replayed.tokenNotReplayable).toBe(true);
    }
    if (issued.replayed) { throw new Error('unreachable'); }

    const reissued = await reissueInvitation(fixture.runtime, invPorts, {
      context: a.context,
      invitationId: issued.invitationId,
      idempotencyKey: randomUUID(),
    });
    expect(reissued.replayed).toBe(false);
    if (reissued.replayed) { throw new Error('unreachable'); }

    // Old token is superseded -> INVITATION_INVALID / SUPERSEDED; new token can be declined.
    await expect(declineInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: issued.linkToken,
      idempotencyKey: randomUUID(),
    })).rejects.toThrow();

    const declined = await declineInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: reissued.linkToken,
      idempotencyKey: randomUUID(),
    });
    expect(declined.declined).toBe(true);

    // Form group A+B, invite C, then A leaves -> C's pending invitation is auto-superseded.
    const i2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (i2.replayed) { throw new Error('unreachable'); }
    const accB = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: i2.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const cPhone = '+79993330003';
    const c = await seedAccount(fixture, ring, keySlots, cPhone);
    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grp.groupId) { throw new Error('expected groupId'); }
    const i3 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp.groupId,
      ifMatch: grp.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (i3.replayed) { throw new Error('unreachable'); }

    await removeMember(fixture.runtime, grpPorts, {
      context: b.context,
      targetIdentityId: a.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    });

    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: c.context, proof: makeProof(c.context, cPhone) },
      token: i3.linkToken,
      ifMatch: String(accB.stateVersion),
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'INVITATION_SUPERSEDED' });
  });

  it('rolls back in-tx audit_logs atomically when command fails', async () => {
    const beforeCountRes = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.audit_logs WHERE operation = 'P07_GROUP_INVITATION_ISSUED'`,
    );
    const beforeCount = Number(beforeCountRes.rows[0]?.count ?? '0');

    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const a = await seedAccount(fixture, ring, keySlots, '+79993330004');

    await expect(inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: randomUUID(),
      ifMatch: '1',
      targetNumber: '+79993330005',
      idempotencyKey: randomUUID(),
    })).rejects.toThrow();

    const afterCountRes = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.audit_logs WHERE operation = 'P07_GROUP_INVITATION_ISSUED'`,
    );
    expect(Number(afterCountRes.rows[0]?.count ?? '0')).toBe(beforeCount);
  });
});
