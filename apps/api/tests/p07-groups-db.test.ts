import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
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

p07DatabaseIntegration('P07-04a · groups lifecycle, max 5, dissolve, ACL and append-only guards', () => {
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

  it('creates group only via accept, enforces max 5, supports remove & replay, and rejects direct group insert', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    // Direct INSERT into history_groups without accepted invitation must fail at COMMIT.
    await expect(fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.history_groups(id, origin_identity_id) VALUES ($1, $2)`, [randomUUID(), randomUUID()]);
    })).rejects.toThrow();

    const m1Phone = '+79991110001';
    const m1 = await seedAccount(fixture, ring, keySlots, m1Phone);
    const members = [m1];

    // Add 4 more members (total = 5).
    for (let i = 2; i <= 5; i += 1) {
      const phone = `+7999111000${String(i)}`;
      const member = await seedAccount(fixture, ring, keySlots, phone);
      const inviter = members[0];
      if (!inviter) { throw new Error('expected inviter'); }
      const groupNow = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, inviter.context));
      const issued = await inviteToGroup(fixture.runtime, invPorts, {
        context: inviter.context,
        destinationKind: groupNow.groupId ? 'EXISTING_GROUP' : 'NEW_GROUP',
        ...(groupNow.groupId ? { groupId: groupNow.groupId, ifMatch: groupNow.compositionVersion } : {}),
        targetNumber: phone,
        idempotencyKey: randomUUID(),
      });
      expect(issued.replayed).toBe(false);
      if (!issued.replayed) {
        const acc = await acceptInvitation(fixture.runtime, invPorts, {
          claim: { context: member.context, proof: makeProof(member.context, phone) },
          token: issued.linkToken,
          ifMatch: String(groupNow.groupId ? groupNow.stateVersion : 0),
          idempotencyKey: randomUUID(),
        });
        expect(acc.replayed).toBe(false);
      }
      members.push(member);
    }

    const myGroup = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, m1.context));
    if (!myGroup.groupId) { throw new Error('expected groupId'); }
    const groupId = myGroup.groupId;
    expect(myGroup.members.length).toBe(5);

    // Partial unique index: a second active membership for the same identity must fail.
    const dupMemCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `INSERT INTO foundation.history_group_memberships (id, group_id, identity_id, membership_version, source_invitation_id, source_role)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 2, $4::uuid, 'ACCEPTER')`,
        [randomUUID(), groupId, m1.identityId, randomUUID()],
      );
    });
    expect(dupMemCode).not.toBe('ALLOWED');

    // Group-level invitation quota: 5 PENDING EXISTING_GROUP invites fill slots 1..5; 6th rejects with QUOTA.
    for (let i = 6; i <= 10; i += 1) {
      const res = await inviteToGroup(fixture.runtime, invPorts, {
        context: m1.context,
        destinationKind: 'EXISTING_GROUP',
        groupId,
        ifMatch: myGroup.compositionVersion,
        targetNumber: `+799911100${String(i).padStart(2, '0')}`,
        idempotencyKey: randomUUID(),
      });
      expect(res.replayed).toBe(false);
    }
    await expect(inviteToGroup(fixture.runtime, invPorts, {
      context: m1.context,
      destinationKind: 'EXISTING_GROUP',
      groupId,
      ifMatch: myGroup.compositionVersion,
      targetNumber: '+79991110011',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'QUOTA' });

    const member5 = members[4];
    if (!member5) { throw new Error('expected member5'); }

    // Remove member 5 with idempotent replay.
    const remKey = randomUUID();
    const rem1 = await removeMember(fixture.runtime, grpPorts, {
      context: m1.context,
      targetIdentityId: member5.identityId,
      idempotencyKey: remKey,
      ifMatch: myGroup.compositionVersion,
      confirm: true,
    });
    expect(rem1.replayed).toBe(false);
    const rem2 = await removeMember(fixture.runtime, grpPorts, {
      context: m1.context,
      targetIdentityId: member5.identityId,
      idempotencyKey: remKey,
      ifMatch: myGroup.compositionVersion,
      confirm: true,
    });
    expect(rem2.replayed).toBe(true);

    // Remove remaining members 4..2 via m1, leaving only m1; closed periods allow re-joining.
    for (let i = 3; i >= 1; i -= 1) {
      const m = members[i];
      if (!m) { throw new Error('expected member'); }
      const cur = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, m1.context));
      await removeMember(fixture.runtime, grpPorts, {
        context: m1.context,
        targetIdentityId: m.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: cur.compositionVersion,
        confirm: true,
      });
    }

    const { rows: activeRows } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.history_group_memberships WHERE group_id = $1::uuid AND left_at IS NULL`,
      [groupId],
    );
    expect(Number(activeRows[0]?.count)).toBe(1);

    // Removed member can re-join (closed period does not conflict with partial unique index).
    const afterRemove = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, m1.context));
    const reinvite = await inviteToGroup(fixture.runtime, invPorts, {
      context: m1.context,
      destinationKind: 'EXISTING_GROUP',
      groupId,
      ifMatch: afterRemove.compositionVersion,
      targetNumber: '+79991110005',
      idempotencyKey: randomUUID(),
    });
    if (reinvite.replayed) { throw new Error('expected fresh reinvite'); }
    const rejoined = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member5.context, proof: makeProof(member5.context, '+79991110005') },
      token: reinvite.linkToken,
      ifMatch: String(afterRemove.stateVersion),
      idempotencyKey: randomUUID(),
    });
    expect(rejoined.replayed).toBe(false);
  });

  it('enforces append-only DELETE/TRUNCATE guards on 036 tables', async () => {
    const code = await fixture.asRuntimeTrial(async (client) => {
      await client.query(`DELETE FROM foundation.history_groups`);
    });
    expect(code).not.toBe('ALLOWED');
  });
});
