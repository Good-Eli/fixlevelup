import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, declineInvitation, inviteToGroup, revokeInvitation } from '../src/history/invitations/service.js';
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

p07DatabaseIntegration('P07-04a · invitation slot release on decline and revoke', () => {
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

  it('allows max 5 pending slots for NEW_GROUP and releases slot immediately on decline or revoke', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const ports = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const inviter = await seedAccount(fixture, ring, keySlots, '+79994440001');

    const tokens: { id: string; token: string; phone: string; account: Awaited<ReturnType<typeof seedAccount>> }[] = [];
    for (let i = 2; i <= 6; i += 1) {
      const phone = `+7999444000${String(i)}`;
      const account = await seedAccount(fixture, ring, keySlots, phone);
      const issued = await inviteToGroup(fixture.runtime, ports, {
        context: inviter.context,
        destinationKind: 'NEW_GROUP',
        targetNumber: phone,
        idempotencyKey: randomUUID(),
      });
      if (issued.replayed) { throw new Error('expected fresh invite'); }
      tokens.push({ id: issued.invitationId, token: issued.linkToken, phone, account });
    }

    // 6th pending slot blocked with QUOTA.
    await expect(inviteToGroup(fixture.runtime, ports, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79994440007',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'QUOTA' });

    const tok0 = tokens[0];
    const tok1 = tokens[1];
    if (!tok0 || !tok1) { throw new Error('expected tokens'); }

    // Decline slot #1 -> frees 1 slot.
    await declineInvitation(fixture.runtime, ports, {
      claim: { context: tok0.account.context, proof: makeProof(tok0.account.context, tok0.phone) },
      token: tok0.token,
      idempotencyKey: randomUUID(),
    });

    const refill1 = await inviteToGroup(fixture.runtime, ports, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79994440007',
      idempotencyKey: randomUUID(),
    });
    expect(refill1.replayed).toBe(false);

    // Revoke slot #2 -> frees 1 slot.
    await revokeInvitation(fixture.runtime, ports, {
      context: inviter.context,
      invitationId: tok1.id,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const refill2 = await inviteToGroup(fixture.runtime, ports, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79994440008',
      idempotencyKey: randomUUID(),
    });
    expect(refill2.replayed).toBe(false);
  });

  it('supersedes 5 pending EXISTING_GROUP invitations to SUPERSEDED (COMPOSITION_CHANGED) on removeMember', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const ports = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79994450001');
    const bPhone = '+79994450002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    const initInv = await inviteToGroup(fixture.runtime, ports, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (initInv.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, ports, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: initInv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grp.groupId) { throw new Error('expected groupId'); }

    const pendingIds: string[] = [];
    for (let i = 3; i <= 7; i += 1) {
      const issued = await inviteToGroup(fixture.runtime, ports, {
        context: a.context,
        destinationKind: 'EXISTING_GROUP',
        groupId: grp.groupId,
        ifMatch: grp.compositionVersion,
        targetNumber: `+7999445000${String(i)}`,
        idempotencyKey: randomUUID(),
      });
      if (issued.replayed) { throw new Error('expected fresh invite'); }
      pendingIds.push(issued.invitationId);
    }

    // 6th EXISTING_GROUP slot is blocked by QUOTA.
    await expect(inviteToGroup(fixture.runtime, ports, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp.groupId,
      ifMatch: grp.compositionVersion,
      targetNumber: '+79994450008',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'QUOTA' });

    // Remove member b -> bumps state_version and supersedes all 5 pending invitations.
    await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: b.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    });

    const { rows } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.history_group_invitations WHERE id = ANY($1::uuid[])`,
      [pendingIds],
    );
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.state === 'SUPERSEDED' && r.close_reason === 'COMPOSITION_CHANGED')).toBe(true);

    // All 5 slots are released for the new compositionVersion.
    const grpAfter = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grpAfter.groupId) { throw new Error('expected groupId after'); }
    expect(grpAfter.pendingInvitations).toHaveLength(0);
    const reissued = await inviteToGroup(fixture.runtime, ports, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grpAfter.groupId,
      ifMatch: grpAfter.compositionVersion,
      targetNumber: '+79994450008',
      idempotencyKey: randomUUID(),
    });
    expect(reissued.replayed).toBe(false);
  });
});
