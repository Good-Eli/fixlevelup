import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { updateVisibilitySettings } from '../src/history/access/settings.js';
import { ackMembershipNotice, getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { createWorkerNotificationPort } from '../src/notifications/index.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  DEFAULT_ACTIVITY_POLICY,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createSyntheticTemplates,
  createTestOutboxWorker,
} from './p07-05-test-helpers.js';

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

p07DatabaseIntegration('P07-04a · membership_notices, outbox, ackMembershipNotice & expiration >72h', () => {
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

  it('writes membership_notices + outbox on removeMember (with notifyOthers), acknowledges to SENT, and writes NO_NOTICE when endpoint inactive', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79997040001');
    const bPhone = '+79997040002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);
    const cPhone = '+79997040003';
    const c = await seedAccount(fixture, ring, keySlots, cPhone);

    // Enable notifyOthers on b's visibility settings.
    const bSettingsRes = await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: b.context,
      idempotencyKey: randomUUID(),
      ifMatch: (await fixture.asRuntime(async (tx) => {
        const { getVisibilitySettings } = await import('../src/history/access/settings.js');
        return (await getVisibilitySettings(tx, gate, b.context)).settingsETag;
      })),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: true,
      },
    });
    expect(bSettingsRes.settings.notifyOthers).toBe(true);

    // Build group {a, b, c}
    const iB = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (iB.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: iB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp1 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grp1.groupId) { throw new Error('expected groupId'); }
    const iC = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp1.groupId,
      ifMatch: grp1.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (iC.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: c.context, proof: makeProof(c.context, cPhone) },
      token: iC.linkToken,
      ifMatch: String(grp1.stateVersion),
      idempotencyKey: randomUUID(),
    });

    // Remove b -> writes membership_notices + outbox_events + audit_logs
    const grp2 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    const remB = await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: b.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp2.compositionVersion,
      confirm: true,
    });
    expect(remB.noticeCreated).toBe(true);

    const { rows: [notice] } = await fixture.migrator.query<{
      id: string;
      state: string;
      target_endpoint_id: string;
      outbox_event_id: string | null;
    }>(
      `SELECT id, state, target_endpoint_id, outbox_event_id
         FROM foundation.membership_notices
        WHERE target_endpoint_id = $1::uuid`,
      [b.endpointId],
    );
    expect(notice?.state).toBe('PENDING');
    expect(notice?.outbox_event_id).toBe(notice?.id);

    if (!notice?.outbox_event_id) { throw new Error('expected notice with outbox'); }

    const { rows: [outbox] } = await fixture.migrator.query<{ event_type: string }>(
      `SELECT event_type FROM foundation.outbox_events WHERE id = $1::uuid`,
      [notice.outbox_event_id],
    );
    expect(outbox?.event_type).toBe('P07_MEMBERSHIP_REMOVED_NOTICE');

    // Ack notice -> transitions to SENT.
    const acked = await fixture.asRuntime((tx) =>
      ackMembershipNotice(tx, gate, { context: b.context, noticeId: notice.id }),
    );
    expect(acked.acknowledged).toBe(true);

    const { rows: [afterAck] } = await fixture.migrator.query<{ state: string; closed_at: string | null }>(
      `SELECT state, closed_at::text FROM foundation.membership_notices WHERE id = $1::uuid`,
      [notice.id],
    );
    expect(afterAck?.state).toBe('SENT');
    expect(afterAck?.closed_at).not.toBeNull();

    // Revoke c's binding so c has no active endpoint -> removeMember writes P07_MEMBERSHIP_REMOVED_NO_NOTICE.
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [c.bindingId],
    );
    const grp3 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    const remC = await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: c.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp3.compositionVersion,
      confirm: true,
    });
    expect(remC.noticeCreated).toBe(false);

    const { rows: [noNoticeAudit] } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_MEMBERSHIP_REMOVED_NO_NOTICE'
          AND details->>'removedIdentityId' = $1`,
      [c.identityId],
    );
    expect(noNoticeAudit?.operation).toBe('P07_MEMBERSHIP_REMOVED_NO_NOTICE');
  });

  it('expires >72h PENDING notices via foundation.membership_notices_expire(100) to FAILED + P07_MEMBERSHIP_NOTICE_EXPIRED', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79997040011');
    const bPhone = '+79997040012';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);
    const cPhone = '+79997040013';
    const c = await seedAccount(fixture, ring, keySlots, cPhone);

    const iB = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (iB.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: iB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp1 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grp1.groupId) { throw new Error('expected groupId'); }
    const iC = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp1.groupId,
      ifMatch: grp1.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (iC.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: c.context, proof: makeProof(c.context, cPhone) },
      token: iC.linkToken,
      ifMatch: String(grp1.stateVersion),
      idempotencyKey: randomUUID(),
    });

    // Remove b and c -> creates two PENDING notices.
    const grp2 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: b.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp2.compositionVersion,
      confirm: true,
    });
    const grp3 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: c.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp3.compositionVersion,
      confirm: true,
    });

    // Backdate b's notice > 72h using a new notice id or migrator direct insert on closed membership?
    // Notice terminal_guard only fires BEFORE UPDATE and rejects changing created_at, so delete/reinsert? No, append-only!
    // We can seed a closed membership row's notice >72h? Wait: b's notice already exists for b's membership!
    // Instead, check if c's notice can be replaced? No, membership_notices_membership_key is unique on (membership_id, notice_kind).
    // Wait: we can invite d, remove d WITHOUT notice (or disable trigger? no!), OR revoke d's binding before removeMember so removeMember creates NO notice, then insert a >72h PENDING notice via migrator!
    const dPhone = '+79997040014';
    const d = await seedAccount(fixture, ring, keySlots, dPhone);
    const grp4 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    if (!grp4.groupId) { throw new Error('expected groupId'); }
    const iD = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp4.groupId,
      ifMatch: grp4.compositionVersion,
      targetNumber: dPhone,
      idempotencyKey: randomUUID(),
    });
    if (iD.replayed) { throw new Error('expected fresh invite'); }
    const accD = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: d.context, proof: makeProof(d.context, dPhone) },
      token: iD.linkToken,
      ifMatch: String(grp4.stateVersion),
      idempotencyKey: randomUUID(),
    });
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [d.bindingId],
    );
    const grp5 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: d.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp5.compositionVersion,
      confirm: true,
    });

    const d2ConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const d2Subj = `subj-${randomUUID().slice(0, 8)}`;
    const d2EndpointId = randomUUID();
    const d2BindingId = randomUUID();
    await fixture.asRuntime(async (tx) => {
      await tx.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
        [d2EndpointId, d2ConnId, d2Subj],
      );
      await tx.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
        [d2BindingId, d2EndpointId, d.identityId],
      );
    });

    const staleNoticeId = randomUUID();
    await fixture.migrator.query(
      `INSERT INTO foundation.membership_notices (id, membership_id, notice_kind, target_endpoint_id, state, created_at)
       VALUES ($1::uuid, $2::uuid, 'REMOVED_FROM_GROUP', $3::uuid, 'PENDING', clock_timestamp() - interval '73 hours')`,
      [staleNoticeId, accD.membershipId, d2EndpointId],
    );

    const { rows: [expired] } = await fixture.asRuntime((tx) =>
      tx.query<{ expired_count: number }>(`SELECT foundation.membership_notices_expire(100) AS expired_count`),
    );
    expect(expired?.expired_count).toBe(1);

    const { rows: [staleAfter] } = await fixture.migrator.query<{ state: string; closed_at: string | null }>(
      `SELECT state, closed_at::text FROM foundation.membership_notices WHERE id = $1::uuid`,
      [staleNoticeId],
    );
    expect(staleAfter?.state).toBe('FAILED');
    expect(staleAfter?.closed_at).not.toBeNull();

    const { rows: [expAudit] } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_MEMBERSHIP_NOTICE_EXPIRED' AND correlation_id = $1::uuid`,
      [staleNoticeId],
    );
    expect(expAudit?.operation).toBe('P07_MEMBERSHIP_NOTICE_EXPIRED');

    // Fresh (<72h) PENDING notice for c remains PENDING.
    const { rows: [freshRow] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.membership_notices WHERE target_endpoint_id = $1::uuid`,
      [c.endpointId],
    );
    expect(freshRow?.state).toBe('PENDING');
  });

  let directNoticePhoneSeq = 1000;
  async function seedRemovedNoticeDirect(options?: { readonly ageHours?: number; readonly revokeBinding?: boolean }) {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const seq = directNoticePhoneSeq++;
    const a = await seedAccount(fixture, ring, keySlots, `+7999705${String(seq)}`);
    const bPhone = `+7999706${String(seq)}`;
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    if (options?.ageHours !== undefined) {
      const iB = await inviteToGroup(fixture.runtime, invPorts, {
        context: a.context,
        destinationKind: 'NEW_GROUP',
        targetNumber: bPhone,
        idempotencyKey: randomUUID(),
      });
      if (iB.replayed) { throw new Error('expected fresh invite'); }
      const accB = await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: b.context, proof: makeProof(b.context, bPhone) },
        token: iB.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      });
      // Revoke b's initial binding so removeMember writes NO_NOTICE, then bind a fresh active endpoint for E8
      await fixture.migrator.query(
        `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEMP' WHERE id = $1::uuid`,
        [b.bindingId],
      );
      const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
      await removeMember(fixture.runtime, grpPorts, {
        context: a.context,
        targetIdentityId: b.identityId,
        idempotencyKey: randomUUID(),
        ifMatch: grp.compositionVersion,
        confirm: true,
      });
      const b2ConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
      const b2Subj = `subj-${randomUUID().slice(0, 8)}`;
      const b2EndpointId = randomUUID();
      const b2BindingId = randomUUID();
      await fixture.asRuntime(async (tx) => {
        await tx.query(
          `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
          [b2EndpointId, b2ConnId, b2Subj],
        );
        await tx.query(
          `INSERT INTO foundation.endpoint_bindings
             (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
           VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
          [b2BindingId, b2EndpointId, b.identityId],
        );
      });
      const noticeId = randomUUID();
      await fixture.migrator.query(
        `INSERT INTO foundation.membership_notices (id, membership_id, notice_kind, target_endpoint_id, state, created_at)
         VALUES ($1::uuid, $2::uuid, 'REMOVED_FROM_GROUP', $3::uuid, 'PENDING', clock_timestamp() - ($4::int * interval '1 hour'))`,
        [noticeId, accB.membershipId, b2EndpointId, options.ageHours],
      );
      await fixture.migrator.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $1::uuid, 'P07_MEMBERSHIP_REMOVED_NOTICE', $2::jsonb)`,
        [noticeId, JSON.stringify({ noticeId, membershipId: accB.membershipId, targetEndpointId: b2EndpointId })],
      );
      await fixture.migrator.query(
        `UPDATE foundation.membership_notices SET outbox_event_id = $1::uuid WHERE id = $1::uuid`,
        [noticeId],
      );
      const b2Context: P07ChannelContext = {
        provider: 'TG',
        connectionId: b2ConnId,
        subject: b2Subj,
        displayName: 'Test Client',
        environment: 'SYNTHETIC',
      };
      return { a, b: { ...b, context: b2Context, endpointId: b2EndpointId, bindingId: b2BindingId }, noticeId, audit };
    }

    const iB = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (iB.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: iB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: b.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    });

    if (options?.revokeBinding) {
      await fixture.migrator.query(
        `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
        [b.bindingId],
      );
    }
    const { rows: [notice] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.membership_notices WHERE target_endpoint_id = $1::uuid`,
      [b.endpointId],
    );
    if (!notice) { throw new Error('Expected notice'); }
    return { a, b, noticeId: notice.id, audit };
  }

  function makeNoticeWorker(
    connectionId: string,
    adapter: ReturnType<typeof createControllableAdapter>,
    audit: ReturnType<typeof createHistoryAudit>,
    timing?: { readonly leaseMs: number; readonly sendGuardMarginMs: number; readonly sendTimeoutMs: number; readonly reconcileDelayMs: number },
  ) {
    const notifications = createWorkerNotificationPort({
      adapters: createAdapterRegistry(new Map([[connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      notificationsSince: new Date(0),
      gate,
      audit,
      ...(timing ? { timing } : {}),
    });
    if (!notifications) { throw new Error('Expected notifications port'); }
    return createTestOutboxWorker(fixture.runtime, { notifications });
  }

  it('D94: delivers P07_MEMBERSHIP_REMOVED_NOTICE strictly to target_endpoint_id (no reserve) and maps SENT/UNDELIVERABLE/FAILED', async () => {
    await fixture.migrator.query(`UPDATE foundation.outbox_events SET status = 'EXPANDED' WHERE status = 'PENDING'`);
    // 1. SENT -> membership_notices.state = 'SENT'
    const s1 = await seedRemovedNoticeDirect();
    const ad1 = createControllableAdapter({ provider: 'TG' });
    const w1 = makeNoticeWorker(s1.b.context.connectionId, ad1, s1.audit);
    await w1.runOnce();
    expect(ad1.sendCalls).toHaveLength(1);
    expect(ad1.sendCalls[0]?.route.address).toBe(s1.b.context.subject);
    const { rows: [n1] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.membership_notices WHERE id = $1::uuid`,
      [s1.noticeId],
    );
    expect(n1?.state).toBe('SENT');

    // 2. REVOKED -> UNDELIVERABLE (CHANNEL_REVOKED), no reserve
    const s2 = await seedRemovedNoticeDirect({ revokeBinding: true });
    const ad2 = createControllableAdapter({ provider: 'TG' });
    const w2 = makeNoticeWorker(s2.b.context.connectionId, ad2, s2.audit);
    await w2.runOnce();
    expect(ad2.sendCalls).toHaveLength(0);
    const { rows: [n2] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.membership_notices WHERE id = $1::uuid`,
      [s2.noticeId],
    );
    expect(n2?.state).toBe('UNDELIVERABLE');
    expect(n2?.close_reason).toBe('CHANNEL_REVOKED');

    // 3. UNKNOWN -> FAILED
    const s3 = await seedRemovedNoticeDirect();
    const ad3 = createControllableAdapter({
      provider: 'TG',
      onSend: () => Promise.resolve({ outcome: 'UNKNOWN', externalMessageId: null, retryAfterMs: null, failureKind: null }),
    });
    const w3 = makeNoticeWorker(s3.b.context.connectionId, ad3, s3.audit);
    await w3.runOnce();
    const { rows: [n3] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.membership_notices WHERE id = $1::uuid`,
      [s3.noticeId],
    );
    expect(n3?.state).toBe('FAILED');
  });

  it('E8: handles notice expired before attempt, expired between Phase A and Phase C, lease lost in_flight, and PENDING after RETRY + expire', async () => {
    // Drain any prior pending outbox events from earlier tests
    await fixture.migrator.query(`UPDATE foundation.outbox_events SET status = 'EXPANDED' WHERE status = 'PENDING'`);

    // 1. Expired before attempt creation -> completes outbox without sending
    const s1 = await seedRemovedNoticeDirect({ ageHours: 73 });
    await fixture.asRuntime((tx) => tx.query(`SELECT foundation.membership_notices_expire(100)`));
    const ad1 = createControllableAdapter({ provider: 'TG' });
    const w1 = makeNoticeWorker(s1.b.context.connectionId, ad1, s1.audit);
    await w1.runOnce();
    expect(ad1.sendCalls).toHaveLength(0);
    const { rows: [ob1] } = await fixture.migrator.query<{ status: string }>(
      `SELECT status FROM foundation.outbox_events WHERE id = $1::uuid`,
      [s1.noticeId],
    );
    expect(ob1?.status).toBe('EXPANDED');

    // 2. Expired between Phase A and Phase C (after send) -> Phase C keeps SENT attempt, completes outbox, writes P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED
    const s2 = await seedRemovedNoticeDirect({ ageHours: 73 });
    const ad2 = createControllableAdapter({
      provider: 'TG',
      onSend: async () => {
        await fixture.asRuntime((tx) => tx.query(`SELECT foundation.membership_notices_expire(100)`));
        return { outcome: 'SENT', externalMessageId: 'ext-e8-sent', retryAfterMs: null, failureKind: null };
      },
    });
    const w2 = makeNoticeWorker(s2.b.context.connectionId, ad2, s2.audit);
    await w2.runOnce();
    expect(ad2.sendCalls).toHaveLength(1);
    const { rows: [att2] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.notification_attempts WHERE correlation_id = $1::uuid`,
      [s2.noticeId],
    );
    expect(att2?.state).toBe('SENT');
    const { rows: [ob2] } = await fixture.migrator.query<{ status: string }>(
      `SELECT status FROM foundation.outbox_events WHERE id = $1::uuid`,
      [s2.noticeId],
    );
    expect(ob2?.status).toBe('EXPANDED');
    const { rows: [aud2] } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED' AND details->>'noticeId' = $1`,
      [s2.noticeId],
    );
    expect(aud2?.operation).toBe('P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED');

    // 3. Lease lost with in_flight = true -> membership_notices_expire -> re-claim recovers attempt to UNKNOWN (RECOVERY) + audit
    const s3 = await seedRemovedNoticeDirect({ ageHours: 73 });
    const ad3 = createControllableAdapter({
      provider: 'TG',
      onSend: async () => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return { outcome: 'SENT', externalMessageId: 'ext-late', retryAfterMs: null, failureKind: null };
      },
    });
    const shortTiming = { leaseMs: 120, sendGuardMarginMs: 20, sendTimeoutMs: 80, reconcileDelayMs: 300 };
    const w3 = makeNoticeWorker(s3.b.context.connectionId, ad3, s3.audit, shortTiming);
    await w3.runOnce();
    // Expire notice and release lease so re-claim can run
    await fixture.asRuntime((tx) => tx.query(`SELECT foundation.membership_notices_expire(100)`));
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [s3.noticeId],
    );
    await w3.runOnce();
    const { rows: [att3] } = await fixture.migrator.query<{ state: string; settled_by: string | null }>(
      `SELECT state, settled_by FROM foundation.notification_attempts WHERE correlation_id = $1::uuid`,
      [s3.noticeId],
    );
    expect(att3?.state).toBe('UNKNOWN');
    expect(att3?.settled_by).toBe('RECOVERY');
    const { rows: [aud3] } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED' AND details->>'noticeId' = $1`,
      [s3.noticeId],
    );
    expect(aud3?.operation).toBe('P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED');

    // 4. PENDING (in_flight = false) after RETRY + membership_notices_expire -> settles attempt FAILED/NOTICE_EXPIRED without sending
    await fixture.migrator.query(`UPDATE foundation.outbox_events SET status = 'EXPANDED' WHERE status = 'PENDING'`);
    const s4 = await seedRemovedNoticeDirect({ ageHours: 73 });
    let calls4 = 0;
    const ad4 = createControllableAdapter({
      provider: 'TG',
      onSend: () => {
        calls4++;
        return Promise.resolve({ outcome: 'FAILED', externalMessageId: null, retryAfterMs: 1, failureKind: 'RATE_LIMIT' });
      },
    });
    const w4 = makeNoticeWorker(s4.b.context.connectionId, ad4, s4.audit);
    await w4.runOnce();
    expect(calls4).toBe(1);
    await fixture.asRuntime((tx) => tx.query(`SELECT foundation.membership_notices_expire(100)`));
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [s4.noticeId],
    );
    await w4.runOnce();
    expect(calls4).toBe(1); // Did NOT send again
    const { rows: [att4] } = await fixture.migrator.query<{ state: string; failure_code: string | null }>(
      `SELECT state, failure_code FROM foundation.notification_attempts WHERE correlation_id = $1::uuid`,
      [s4.noticeId],
    );
    expect(att4?.state).toBe('FAILED');
    expect(att4?.failure_code).toBe('NOTICE_EXPIRED');
  });
});
