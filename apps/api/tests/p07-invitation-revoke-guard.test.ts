import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import {
  acceptInvitation,
  inviteToGroup,
  revokeInvitation,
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

p07DatabaseIntegration('P07-04a · invitation revoke guard, triggers, race with accept & 2-phase INVITATION fence', () => {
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

  it('closes invitation REVOKED via trigger, computes is_initiator, blocks former member, and writes 2-phase INVITATION fence', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79997010001');
    const bPhone = '+79997010002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);
    const cPhone = '+79997010003';
    const c = await seedAccount(fixture, ring, keySlots, cPhone);

    // Form group {a, b}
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

    // b invites c -> a (non-initiator active member) revokes it; trigger sets is_initiator = false & closes REVOKED.
    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, b.context));
    if (!grp.groupId) { throw new Error('expected groupId'); }
    const i2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: b.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp.groupId,
      ifMatch: grp.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (i2.replayed) { throw new Error('expected fresh invite'); }

    const revRes = await revokeInvitation(fixture.runtime, invPorts, {
      context: a.context,
      invitationId: i2.invitationId,
      ifMatch: String(grp.stateVersion),
      idempotencyKey: randomUUID(),
    });
    expect(revRes.replayed).toBe(false);

    const { rows: [invRow] } = await fixture.migrator.query<{
      state: string;
      close_reason: string | null;
      closed_at: string | null;
    }>(
      `SELECT state, close_reason, closed_at::text FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [i2.invitationId],
    );
    expect(invRow?.state).toBe('REVOKED');
    expect(invRow?.close_reason).toBe('REVOKED');
    expect(invRow?.closed_at).not.toBeNull();

    const { rows: [revRow] } = await fixture.migrator.query<{ is_initiator: boolean; reason: string }>(
      `SELECT is_initiator, reason FROM foundation.history_group_invitation_revocations WHERE invitation_id = $1::uuid`,
      [i2.invitationId],
    );
    expect(revRow?.is_initiator).toBe(false);
    expect(revRow?.reason).toBe('REVOKED');

    // Verify 2-phase INVITATION fence in journal and restore_fence_applied.
    const journalEntry = journal.snapshot().find((e) => e.scopeKind === 'INVITATION' && e.scopeId === i2.invitationId);
    expect(journalEntry?.state).toBe('COMMITTED');
    expect(journalEntry?.fenceKind).toBe('INVITATION_CLOSED');

    const { rows: [fenceRow] } = await fixture.migrator.query<{ fence_kind: string; fence_value: string }>(
      `SELECT fence_kind, fence_value FROM foundation.restore_fence_applied WHERE scope_kind = 'INVITATION' AND scope_id = $1::uuid`,
      [i2.invitationId],
    );
    expect(fenceRow?.fence_kind).toBe('INVITATION_CLOSED');
    expect(fenceRow?.fence_value).toBe('REVOKED');

    // Subsequent accept on revoked invitation fails with INVITATION_INVALID.
    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: c.context, proof: makeProof(c.context, cPhone) },
      token: i2.linkToken,
      ifMatch: String(grp.stateVersion),
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });

    // Remove a from group; a new invitation issued by b cannot be revoked by former member a (trigger/service denies).
    await removeMember(fixture.runtime, grpPorts, {
      context: b.context,
      targetIdentityId: a.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    });
    const grpAfter = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, b.context));
    if (!grpAfter.groupId) { throw new Error('expected groupId after'); }
    const i3 = await inviteToGroup(fixture.runtime, invPorts, {
      context: b.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grpAfter.groupId,
      ifMatch: grpAfter.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (i3.replayed) { throw new Error('expected fresh invite'); }

    await expect(revokeInvitation(fixture.runtime, invPorts, {
      context: a.context,
      invitationId: i3.invitationId,
      ifMatch: String(grpAfter.stateVersion),
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Direct trigger check: former member a inserting into history_group_invitation_revocations is rejected.
    const sqlCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `INSERT INTO foundation.history_group_invitation_revocations (invitation_id, revoked_by_binding_id, revoked_by_identity_id, reason)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'REVOKED')`,
        [i3.invitationId, a.bindingId, a.identityId],
      );
    });
    expect(sqlCode).toBe('23514');
  });

  it('races revokeInvitation vs acceptInvitation so exactly one wins and loser sees INVITATION_INVALID', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const inviter = await seedAccount(fixture, ring, keySlots, '+79997010011');
    const targetPhone = '+79997010012';
    const target = await seedAccount(fixture, ring, keySlots, targetPhone);

    const issued = await inviteToGroup(fixture.runtime, invPorts, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: targetPhone,
      idempotencyKey: randomUUID(),
    });
    if (issued.replayed) { throw new Error('expected fresh invite'); }

    const [revOutcome, accOutcome] = await Promise.allSettled([
      revokeInvitation(fixture.runtime, invPorts, {
        context: inviter.context,
        invitationId: issued.invitationId,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      }),
      acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: target.context, proof: makeProof(target.context, targetPhone) },
        token: issued.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      }),
    ]);

    const fulfilled = [revOutcome, accOutcome].filter((r) => r.status === 'fulfilled');
    const rejected = [revOutcome, accOutcome].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rej = rejected[0];
    if (!rej) { throw new Error('expected rejection'); }
    expect(rej.reason).toMatchObject({ code: 'INVITATION_INVALID' });
  });
});
