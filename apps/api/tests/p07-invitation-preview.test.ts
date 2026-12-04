import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelForm, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { getMyGroup, previewRemoval, removeMember } from '../src/history/groups/service.js';
import {
  dispatchClientHttpRequest,
  sendClientProblem,
  type ClientHistoryHttpDeps,
} from '../src/history/http/client-routes.js';
import {
  acceptInvitation,
  inviteToGroup,
  previewInvitation,
  previewInvitationForInviter,
  reissueInvitation,
} from '../src/history/invitations/service.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { replaceNumberWithPool } from '../src/requests/identity/api.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit, type ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { deny } from '../src/requests/intake/errors.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { createCatalog, p07DatabaseIntegration, sqlStateOf, startP07Database, type P07Fixture } from './p07-fixture.js';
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

async function seedChannelRequestFor(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  catalog: { readonly categoryId: string; readonly faultId: string },
  context: P07ChannelContext,
  phone: string,
  street: string,
  notes: string,
): Promise<string> {
  const ports: ChannelSubmitPorts = {
    ring,
    keySlots,
    policyId: fixture.policyId,
    activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
    workflow: () => Promise.resolve('wf-r2-p05-v1'),
    target: () => 'NEW',
    aggregate: async (tx, input) => {
      const cfg = { ring, keySlots, environment: keySlots.environment };
      const contactId = input.row.current_contact_revision_id;
      const prefId = input.row.current_preference_revision_id;
      const addrId = input.row.current_address_revision_id;
      const appId = input.row.current_appliance_revision_id;
      if (!contactId || !prefId || !addrId || !appId) { throw new Error('missing revision ids'); }
      await writeContact(tx, cfg, input.row.id, contactId, 1, 'MESSENGER', input.contact);
      await writeChannelPreference(tx, input.row.id, prefId, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
      await writeAddress(tx, cfg, input.row, addrId, 1, input.form.address);
      await writeAppliance(tx, cfg, input.row.id, appId, 1, input.form.appliance, input.form.fault);
    },
  };
  const form: P07ChannelForm = {
    appliance: { categoryId: catalog.categoryId, modelText: 'Preview Washer' },
    fault: { faultIds: [catalog.faultId], description: 'Private fault details' },
    address: { street, building: '42', apartment: '7', accessNotes: notes },
    preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
    noCall: true,
    consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
  };
  const outcome = await fixture.asRuntime((tx) =>
    applyChannelSubmit(tx, ports, { channel: context, proof: makeProof(context, phone), idempotencyKey: randomUUID(), form }),
  );
  return outcome.receipt.publicNumber;
}

p07DatabaseIntegration('P07-04a · previewInvitation bootstrap, number match, audit before disclosure & count-only previews', () => {
  let fixture: P07Fixture;
  const ring = makeRing();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const journal = new LocalDurableRevocationJournal();
  let catalog: { readonly categoryId: string; readonly faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
    catalog = await createCatalog(fixture);
  });
  afterAll(async () => { await fixture.close(); });

  it('bootstraps unbound recipient, verifies target number match, and writes synchronous audit_logs before disclosure', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const inviter = await seedAccount(fixture, ring, keySlots, '+79997020001');
    const unboundPhone = '+79997020002';
    const unboundConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const unboundContext: P07ChannelContext = {
      provider: 'TG',
      connectionId: unboundConnId,
      subject: `unbound-${randomUUID().slice(0, 8)}`,
      displayName: 'Unbound Recipient',
      environment: 'SYNTHETIC',
    };

    const issued = await inviteToGroup(fixture.runtime, invPorts, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: unboundPhone,
      idempotencyKey: randomUUID(),
    });
    if (issued.replayed) { throw new Error('expected fresh invite'); }

    // Mismatched number proof must fail with INVITATION_INVALID before disclosure.
    const wrongAccount = await seedAccount(fixture, ring, keySlots, '+79997020099');
    await expect(fixture.asRuntime((tx) =>
      previewInvitation(tx, invPorts, {
        token: issued.linkToken,
        claim: { context: wrongAccount.context, proof: makeProof(wrongAccount.context, '+79997020099') },
      }),
    )).rejects.toMatchObject({ code: 'INVITATION_INVALID' });

    // Failing audit port must block previewInvitation before disclosure (DEPENDENCY_UNAVAILABLE).
    const failingAudit = { record: () => Promise.reject(new Error('audit unavailable')) };
    await expect(fixture.asRuntime((tx) =>
      previewInvitation(tx, {
        ...invPorts,
        audit: {
          record: async () => {
            try { return await failingAudit.record(); }
            catch { return deny('DEPENDENCY_UNAVAILABLE'); }
          },
        },
      }, {
        token: issued.linkToken,
        claim: { context: unboundContext, proof: makeProof(unboundContext, unboundPhone) },
      }),
    )).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });

    // Unbound recipient preview bootstraps identity/binding, writes audit_logs synchronously, and preserves PENDING state.
    const auditBefore = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.audit_logs`,
    );
    const preview = await fixture.asRuntime((tx) =>
      previewInvitation(tx, invPorts, {
        token: issued.linkToken,
        claim: { context: unboundContext, proof: makeProof(unboundContext, unboundPhone) },
      }),
    );
    expect(preview.canAccept).toBe(true);
    expect(preview.destinationKind).toBe('NEW_GROUP');
    expect(preview.inviter.provider).toBe('TG');
    expect(preview.settingsETag).toMatch(/^"p07s-[A-Za-z0-9_-]+"$/);

    const auditAfter = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.audit_logs`,
    );
    expect(Number(auditAfter.rows[0]?.count ?? '0')).toBeGreaterThan(Number(auditBefore.rows[0]?.count ?? '0'));

    const { rows: [invRow] } = await fixture.migrator.query<{ state: string; consumed_at: string | null }>(
      `SELECT state, consumed_at::text FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [issued.invitationId],
    );
    expect(invRow?.state).toBe('PENDING');
    expect(invRow?.consumed_at).toBeNull();
  });

  it('previewInvitationForInviter and previewRemoval return counts only without request numbers or addresses', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const aPhone = '+79997020021';
    const bPhone = '+79997020022';
    const a = await seedAccount(fixture, ring, keySlots, aPhone);
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    const secretStreetA = 'ул. Секретная-А';
    const secretNotesA = 'PRIVATE-NOTES-ALPHA';
    const pubA = await seedChannelRequestFor(fixture, ring, keySlots, catalog, a.context, aPhone, secretStreetA, secretNotesA);

    const secretStreetB = 'ул. Секретная-Б';
    const secretNotesB = 'PRIVATE-NOTES-BETA';
    const pubB = await seedChannelRequestFor(fixture, ring, keySlots, catalog, b.context, bPhone, secretStreetB, secretNotesB);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }

    const inviterPreview = await fixture.asRuntime((tx) =>
      previewInvitationForInviter(tx, invPorts, { context: a.context, invitationId: inv.invitationId }),
    );
    expect(inviterPreview.visibleRequestCount).toBe(1);
    const inviterJson = JSON.stringify(inviterPreview);
    expect(inviterJson).not.toContain(pubA);
    expect(inviterJson).not.toContain(pubB);
    expect(inviterJson).not.toContain(secretStreetA);
    expect(inviterJson).not.toContain(secretNotesA);

    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
    const removalPreview = await fixture.asRuntime((tx) =>
      previewRemoval(tx, grpPorts, { context: a.context, targetIdentityId: b.identityId }),
    );
    expect(removalPreview.compositionVersion).toBe(grp.compositionVersion);
    expect(removalPreview.hiddenFromReaderCount).toBe(1);
    expect(removalPreview.hiddenFromOthersCount).toBe(1);
    expect(removalPreview.noticeDeliverable).toBe(true);
    const removalJson = JSON.stringify(removalPreview);
    expect(removalJson).not.toContain(pubA);
    expect(removalJson).not.toContain(pubB);
    expect(removalJson).not.toContain(secretStreetB);
    expect(removalJson).not.toContain(secretNotesB);
  });

  it('verifies recipient across NUMBER_DIGEST key rotation and records 2-phase INVITATION fence on reissueInvitation', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPortsOld = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const inviter = await seedAccount(fixture, ring, keySlots, '+79995020001');
    const targetPhone = '+79995020002';

    // Issue invitation under num-2026-01.
    const issued = await inviteToGroup(fixture.runtime, invPortsOld, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: targetPhone,
      idempotencyKey: randomUUID(),
    });
    if (issued.replayed) { throw new Error('expected fresh invite'); }

    // Rotate active NUMBER_DIGEST key to num-2026-02 (keeping num-2026-01 in keyring for verification).
    const rotatedRing = loadKeyring({
      kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
      hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') }],
      numberDigest: [
        { keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') },
        { keyId: 'num-2026-02', secretHex: secretHex('p07-04-num-2026-02') },
      ],
      preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
      clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
      activeKekId: 'kek-2026-01',
      activeHmacKeyId: 'hmac-2026-01',
      activeNumberDigestKeyId: 'num-2026-02',
      activePreliminaryCodeKeyId: 'code-2026-01',
      activeClientHandleKeyId: 'handle-2026-02',
    });
    const invPortsRotated = {
      ring: rotatedRing,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    // Unbound recipient bootstraps under rotatedRing (num-2026-02) and previews + accepts invitation issued under num-2026-01.
    const targetConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const targetCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: targetConnId,
      subject: `rot-${randomUUID().slice(0, 8)}`,
      displayName: 'Rotated Recipient',
      environment: 'SYNTHETIC',
    };

    const preview = await fixture.asRuntime((tx) =>
      previewInvitation(tx, invPortsRotated, {
        token: issued.linkToken,
        claim: { context: targetCtx, proof: makeProof(targetCtx, targetPhone) },
      }),
    );
    expect(preview.canAccept).toBe(true);

    // Wrong number under rotated key is rejected.
    const wrongConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const wrongCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: wrongConnId,
      subject: `wrong-rot-${randomUUID().slice(0, 8)}`,
      displayName: 'Wrong Recipient',
      environment: 'SYNTHETIC',
    };
    await expect(fixture.asRuntime((tx) =>
      previewInvitation(tx, invPortsRotated, {
        token: issued.linkToken,
        claim: { context: wrongCtx, proof: makeProof(wrongCtx, '+79995029999') },
      }),
    )).rejects.toMatchObject({ code: 'INVITATION_INVALID' });

    // Reissue the invitation and verify 2-phase INVITATION fence on parent invitation.
    const reissued = await reissueInvitation(fixture.runtime, invPortsRotated, {
      context: inviter.context,
      invitationId: issued.invitationId,
      idempotencyKey: randomUUID(),
    });
    if (reissued.replayed) { throw new Error('expected fresh reissue'); }

    const journalEntry = journal.snapshot().find(
      (e) => e.scopeKind === 'INVITATION' && e.scopeId === issued.invitationId && e.fenceKind === 'INVITATION_CLOSED',
    );
    expect(journalEntry?.state).toBe('COMMITTED');

    const { rows: [fenceRow] } = await fixture.migrator.query<{ fence_kind: string }>(
      `SELECT fence_kind FROM foundation.restore_fence_applied WHERE scope_kind = 'INVITATION' AND scope_id = $1::uuid`,
      [issued.invitationId],
    );
    expect(fenceRow?.fence_kind).toBe('INVITATION_CLOSED');

    // Accept the reissued invitation under rotated key.
    const accepted = await acceptInvitation(fixture.runtime, invPortsRotated, {
      claim: { context: targetCtx, proof: makeProof(targetCtx, targetPhone) },
      token: reissued.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    expect(accepted.applied).toBe(true);
  });

  it('allows an already-bound recipient (period created under k1) to accept an invitation under k1 after rotation to k2', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPortsK1 = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const inviter = await seedAccount(fixture, ring, keySlots, '+79995030001');
    const boundPhone = '+79995030002';
    const boundRecipient = await seedAccount(fixture, ring, keySlots, boundPhone);

    // Issue invitation under k1 while recipient's period is also under k1.
    const issued = await inviteToGroup(fixture.runtime, invPortsK1, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: boundPhone,
      idempotencyKey: randomUUID(),
    });
    if (issued.replayed) { throw new Error('expected fresh invite'); }

    // Rotate active NUMBER_DIGEST key to k2.
    const ringK2 = loadKeyring({
      kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
      hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') }],
      numberDigest: [
        { keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') },
        { keyId: 'num-2026-02', secretHex: secretHex('p07-04-num-2026-02') },
      ],
      preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
      clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
      activeKekId: 'kek-2026-01',
      activeHmacKeyId: 'hmac-2026-01',
      activeNumberDigestKeyId: 'num-2026-02',
      activePreliminaryCodeKeyId: 'code-2026-01',
      activeClientHandleKeyId: 'handle-2026-02',
    });
    const invPortsK2 = {
      ring: ringK2,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const preview = await fixture.asRuntime((tx) =>
      previewInvitation(tx, invPortsK2, {
        token: issued.linkToken,
        claim: { context: boundRecipient.context, proof: makeProof(boundRecipient.context, boundPhone) },
      }),
    );
    expect(preview.canAccept).toBe(true);

    const accepted = await acceptInvitation(fixture.runtime, invPortsK2, {
      claim: { context: boundRecipient.context, proof: makeProof(boundRecipient.context, boundPhone) },
      token: issued.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    expect(accepted.applied).toBe(true);

    const { rows: [cmdRow] } = await fixture.migrator.query<{
      outcome: string;
      accept_proof_id: string | null;
      result_group_id: string;
      result_membership_id: string;
      audit_id: string;
    }>(
      `SELECT outcome, accept_proof_id, result_group_id, result_membership_id, audit_id
         FROM foundation.history_group_command_results
        WHERE result_invitation_id = $1::uuid AND operation = 'ACCEPT_INVITATION'`,
      [issued.invitationId],
    );
    expect(cmdRow?.outcome).toBe('ACCEPTED');
    expect(cmdRow?.accept_proof_id).toBeTruthy();
    if (!cmdRow) { throw new Error('Expected ACCEPT_INVITATION command result row'); }

    // Negative SQL test: inserting an ACCEPTED command result whose channel_proofs.number_digest <> inv.target_number_digest is rejected (23514).
    const mismatchProofId = randomUUID();
    const mismatchDigest = numberDigest(ringK2, 'SYNTHETIC', '+79999999999').digest;
    await fixture.migrator.query(
      `INSERT INTO foundation.channel_proofs
         (id, connection_id, endpoint_id, method, sender_link_kind, number_digest, payload_sha256, issued_at, received_at, valid_until, state)
       VALUES ($1, $2, $3, 'TG_CONTACT_REQUEST', 'TG_USER_ID_MATCH', $4, $5, clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour', 'FRESH')`,
      [mismatchProofId, boundRecipient.context.connectionId, boundRecipient.endpointId, mismatchDigest, 'b'.repeat(64)],
    );
    expect(await sqlStateOf(() => fixture.migrator.query(
      `INSERT INTO foundation.history_group_command_results
         (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
          result_invitation_id, result_group_id, result_membership_id,
          accept_proof_id, accept_endpoint_id, audit_id, state_version)
       VALUES ('ACCEPT_INVITATION', $1, $2, 'hmac-2026-01', $3, 'ACCEPTED',
               $4::uuid, $5::uuid, $6::uuid, $7::uuid, $8::uuid, $9::uuid, 1)`,
      [
        `C:${boundRecipient.identityId}`,
        randomBytes(32),
        randomBytes(32),
        issued.invitationId,
        cmdRow.result_group_id,
        cmdRow.result_membership_id,
        mismatchProofId,
        boundRecipient.endpointId,
        cmdRow.audit_id,
      ],
    ))).toBe('23514');
  });

  it('rejects self-invite in previewInvitation with canAccept=false and GROUP_CONFLICT', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const selfPhone = '+79997080101';
    const selfAcc = await seedAccount(fixture, ring, keySlots, selfPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: selfAcc.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: selfPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }

    const preview = await fixture.asRuntime((tx) =>
      previewInvitation(tx, invPorts, {
        token: inv.linkToken,
        claim: { context: selfAcc.context, proof: makeProof(selfAcc.context, selfPhone) },
      }),
    );
    expect(preview.canAccept).toBe(false);
    expect(preview.blockingReason).toBe('GROUP_CONFLICT');
  });

  it('rejects previewRemoval and removeMember with GROUP_CONFLICT (409) in a 1-member group', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const soloOwner = await seedAccount(fixture, ring, keySlots, '+79997080201');
    const soloMemberPhone = '+79997080202';
    const soloMember = await seedAccount(fixture, ring, keySlots, soloMemberPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: soloOwner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: soloMemberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: soloMember.context, proof: makeProof(soloMember.context, soloMemberPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp2 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, soloOwner.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: soloOwner.context,
      targetIdentityId: soloMember.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp2.compositionVersion,
      confirm: true,
    });

    const grp1 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, soloOwner.context));
    expect(grp1.members).toHaveLength(1);

    await expect(fixture.asRuntime((tx) =>
      previewRemoval(tx, grpPorts, { context: soloOwner.context, targetIdentityId: soloOwner.identityId }),
    )).rejects.toMatchObject({ code: 'GROUP_CONFLICT', status: 409 });

    await expect(removeMember(fixture.runtime, grpPorts, {
      context: soloOwner.context,
      idempotencyKey: randomUUID(),
      ifMatch: grp1.compositionVersion,
      confirm: true,
    })).rejects.toMatchObject({ code: 'GROUP_CONFLICT', status: 409 });
  });

  async function callClientRoute(
    deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
    input: {
      readonly method: string;
      readonly path: string;
      readonly context: P07ChannelContext;
      readonly idempotencyKey: string;
      readonly ifMatch?: string;
      readonly body?: unknown;
    },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    let statusCode = 200;
    let rawBody = '';
    let headersSent = false;
    const req = {
      method: input.method,
      url: input.path,
      headers: {
        'idempotency-key': input.idempotencyKey,
        ...(input.ifMatch !== undefined ? { 'if-match': input.ifMatch } : {}),
      },
      body: input.body ?? {},
    } as unknown as IncomingMessage & { body?: unknown };
    const res = {
      get statusCode() { return statusCode; },
      set statusCode(v: number) { statusCode = v; },
      get headersSent() { return headersSent; },
      destroyed: false,
      setHeader() { /* noop */ },
      end(chunk?: string | Buffer) {
        headersSent = true;
        if (chunk !== undefined) {
          rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        }
      },
    } as unknown as ServerResponse;

    try {
      await dispatchClientHttpRequest({ ...deps, resolveChannelContext: () => input.context }, req, res);
    } catch (error) {
      sendClientProblem(res, error);
    }
    const parsed = rawBody.length > 0 ? (JSON.parse(rawBody) as { data?: Record<string, unknown> } & Record<string, unknown>) : {};
    return {
      status: statusCode,
      body: parsed.data ?? parsed,
    };
  }

  it('POST /api/v1/client/group/leave idempotent replay returns 200 with replayed: true', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };
    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const owner = await seedAccount(fixture, ring, keySlots, '+79997080301');
    const leaverPhone = '+79997080302';
    const leaver = await seedAccount(fixture, ring, keySlots, leaverPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: leaverPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: leaver.context, proof: makeProof(leaver.context, leaverPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, leaver.context));
    const idemKey = randomUUID();

    const first = await callClientRoute(deps, {
      method: 'POST',
      path: '/api/v1/client/group/leave',
      context: leaver.context,
      idempotencyKey: idemKey,
      ifMatch: grp.compositionVersion,
      body: { confirm: true },
    });
    expect(first.status).toBe(200);
    expect(first.body['replayed']).not.toBe(true);

    const replay = await callClientRoute(deps, {
      method: 'POST',
      path: '/api/v1/client/group/leave',
      context: leaver.context,
      idempotencyKey: idemKey,
      ifMatch: grp.compositionVersion,
      body: { confirm: true },
    });
    expect(replay.status).toBe(200);
    expect(replay.body['replayed']).toBe(true);
  });

  it('supports IDEMPOTENCY_HMAC + NUMBER_DIGEST key rotation idempotent replay for inviteToGroup and acceptInvitation (201 then 200)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const ringRotated = loadKeyring({
      kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
      hmac: [
        { keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') },
        { keyId: 'hmac-2026-02', secretHex: secretHex('p07-04-hmac-2026-02') },
      ],
      numberDigest: [
        { keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') },
        { keyId: 'num-2026-02', secretHex: secretHex('p07-04-num-2026-02') },
      ],
      preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
      clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
      activeKekId: 'kek-2026-01',
      activeHmacKeyId: 'hmac-2026-02',
      activeNumberDigestKeyId: 'num-2026-02',
      activePreliminaryCodeKeyId: 'code-2026-01',
      activeClientHandleKeyId: 'handle-2026-02',
    });
    const deps1: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };
    const deps2: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      ...deps1,
      ring: ringRotated,
    };

    const inviter = await seedAccount(fixture, ring, keySlots, '+79997080401');
    const targetPhone = '+79997080402';
    const accepter = await seedAccount(fixture, ring, keySlots, targetPhone);

    const inviteKey = randomUUID();
    const inv1 = await callClientRoute(deps1, {
      method: 'POST',
      path: '/api/v1/client/group/invitations',
      context: inviter.context,
      idempotencyKey: inviteKey,
      body: { destinationKind: 'NEW_GROUP', targetNumber: targetPhone },
    });
    expect(inv1.status).toBe(201);
    expect(inv1.body['replayed']).not.toBe(true);

    const inv2 = await callClientRoute(deps2, {
      method: 'POST',
      path: '/api/v1/client/group/invitations',
      context: inviter.context,
      idempotencyKey: inviteKey,
      body: { destinationKind: 'NEW_GROUP', targetNumber: targetPhone },
    });
    expect(inv2.status).toBe(200);
    expect(inv2.body['replayed']).toBe(true);
    expect(inv2.body['invitationId']).toBe(inv1.body['invitationId']);

    const token = inv1.body['linkToken'] as string;
    const acceptKey = randomUUID();
    const acceptProof = makeProof(accepter.context, targetPhone);

    const acc1 = await callClientRoute(deps1, {
      method: 'POST',
      path: '/api/v1/client/group/invitations/accept',
      context: accepter.context,
      idempotencyKey: acceptKey,
      ifMatch: '0',
      body: { token, proof: acceptProof },
    });
    expect(acc1.status).toBe(201);
    expect(acc1.body['replayed']).not.toBe(true);

    const acc2 = await callClientRoute(deps2, {
      method: 'POST',
      path: '/api/v1/client/group/invitations/accept',
      context: accepter.context,
      idempotencyKey: acceptKey,
      ifMatch: '0',
      body: { token, proof: acceptProof },
    });
    expect(acc2.status).toBe(200);
    expect(acc2.body['replayed']).toBe(true);
    expect(acc2.body['membershipId']).toBe(acc1.body['membershipId']);
  });

  it('keeps PENDING invitation intact on isolated mismatch and closes to SUPERSEDED/FENCE_RESTORED after number replacement (R2-P1-3)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const inviter1 = await seedAccount(fixture, ring, keySlots, '+79997080501');
    const bPhone = '+79997080502';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    const inv1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: inviter1.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv1.replayed) { throw new Error('expected fresh invite 1'); }

    // Unbound endpoint on the same phone where B's period is still open -> isolated identity != expected_identity_id.
    const bIsoConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const bIsoCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: bIsoConnId,
      subject: `iso-${randomUUID().slice(0, 8)}`,
      displayName: 'Isolated Endpoint',
      environment: 'SYNTHETIC',
    };
    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: bIsoCtx, proof: makeProof(bIsoCtx, bPhone) },
      token: inv1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 404, code: 'INVITATION_INVALID' });

    const { rows: [afterIsoRow] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [inv1.invitationId],
    );
    expect(afterIsoRow?.state).toBe('PENDING');

    // B's real bound endpoint can still accept inv1.
    const accepted1 = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: inv1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    expect(accepted1.applied).toBe(true);
    expect(accepted1.replayed).toBe(false);

    // Issue a second invitation to B, then replace B's number so B's old number period closes.
    const inviter2 = await seedAccount(fixture, ring, keySlots, '+79997080503');
    const inv2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: inviter2.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv2.replayed) { throw new Error('expected fresh invite 2'); }

    await replaceNumberWithPool(
      fixture.runtime,
      {
        ring,
        keySlots,
        revocationGate: gate,
        staffCapability: { permits: () => Promise.resolve(false) },
        activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
        revocationJournal: journal,
      },
      { kind: 'C', context: b.context },
      {
        expectedBindingVersion: 1,
        newClaim: { context: b.context, proof: makeProof(b.context, '+79997080599') },
        key: randomUUID(),
      },
    );

    // New owner of bPhone opens inv2 -> closes inv2 to SUPERSEDED / FENCE_RESTORED and returns 404 INVITATION_INVALID.
    const bNewOwnerConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const bNewOwnerCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: bNewOwnerConnId,
      subject: `new-owner-${randomUUID().slice(0, 8)}`,
      displayName: 'New Number Owner',
      environment: 'SYNTHETIC',
    };
    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: bNewOwnerCtx, proof: makeProof(bNewOwnerCtx, bPhone) },
      token: inv2.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 404, code: 'INVITATION_INVALID' });

    const { rows: [supRow] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [inv2.invitationId],
    );
    expect(supRow?.state).toBe('SUPERSEDED');
    expect(supRow?.close_reason).toBe('FENCE_RESTORED');

    await expect(fixture.asRuntime((tx) =>
      previewInvitation(tx, invPorts, {
        token: inv2.linkToken,
        claim: { context: bNewOwnerCtx, proof: makeProof(bNewOwnerCtx, bPhone) },
      }),
    )).rejects.toMatchObject({ status: 404, code: 'INVITATION_INVALID' });

    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: bNewOwnerCtx, proof: makeProof(bNewOwnerCtx, bPhone) },
      token: inv2.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 404, code: 'INVITATION_INVALID' });
  });

  it('serializes concurrent G1 <-> G2 cross-accept invitations with zero 40P01 deadlocks (R2-P1-4)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const a1Phone = '+79997080601';
    const a2Phone = '+79997080602';
    const a1 = await seedAccount(fixture, ring, keySlots, a1Phone);
    const a2 = await seedAccount(fixture, ring, keySlots, a2Phone);

    const invG1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a1.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: a2Phone,
      idempotencyKey: randomUUID(),
    });
    if (invG1.replayed) { throw new Error('expected fresh G1 invite'); }

    const invG2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: a2.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: a1Phone,
      idempotencyKey: randomUUID(),
    });
    if (invG2.replayed) { throw new Error('expected fresh G2 invite'); }

    const results = await Promise.allSettled([
      acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: a2.context, proof: makeProof(a2.context, a2Phone) },
        token: invG1.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      }),
      acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: a1.context, proof: makeProof(a1.context, a1Phone) },
        token: invG2.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      }),
    ]);

    for (const res of results) {
      if (res.status === 'rejected') {
        const reason = res.reason as { readonly code?: string } | null;
        expect(reason?.code).not.toBe('40P01');
      }
    }
    expect(results.some((res) => res.status === 'fulfilled')).toBe(true);
  });

  it('returns GROUP_CONFLICT across preview, accept (before proof consumption), NEW_GROUP invite, and reissue when open membership is in restore_unresolved_scopes (R3-P2-2)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const groupOwner = await seedAccount(fixture, ring, keySlots, '+79997080701');
    const memberPhone = '+79997080702';
    const member = await seedAccount(fixture, ring, keySlots, memberPhone);
    const outsideInviter = await seedAccount(fixture, ring, keySlots, '+79997080703');

    // Member issues a NEW_GROUP invitation before joining groupOwner's group so reissueInvitation can target it later.
    const memberPreInv = await inviteToGroup(fixture.runtime, invPorts, {
      context: member.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79997080704',
      idempotencyKey: randomUUID(),
    });
    if (memberPreInv.replayed) { throw new Error('expected fresh member pre-invitation'); }

    // Member joins groupOwner's group, creating an open left_at IS NULL membership.
    const joinInv = await inviteToGroup(fixture.runtime, invPorts, {
      context: groupOwner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (joinInv.replayed) { throw new Error('expected fresh join invitation'); }
    const joined = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeProof(member.context, memberPhone) },
      token: joinInv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // Outside inviter sends a NEW_GROUP invitation to member.
    const incomingInv = await inviteToGroup(fixture.runtime, invPorts, {
      context: outsideInviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (incomingInv.replayed) { throw new Error('expected fresh incoming invitation'); }

    // Mark member's open membership as UNRESOLVED in restore_unresolved_scopes('MEMBERSHIP').
    await fixture.migrator.query(
      `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
       VALUES ('MEMBERSHIP', $1::uuid, $2::uuid)
       ON CONFLICT DO NOTHING`,
      [joined.membershipId, randomUUID()],
    );

    try {
      const preview = await fixture.asRuntime((tx) =>
        previewInvitation(tx, invPorts, {
          token: incomingInv.linkToken,
          claim: { context: member.context, proof: makeProof(member.context, memberPhone) },
        }),
      );
      expect(preview.canAccept).toBe(false);
      expect(preview.blockingReason).toBe('GROUP_CONFLICT');

      const conflictProof = makeProof(member.context, memberPhone);
      await expect(acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: member.context, proof: conflictProof },
        token: incomingInv.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ status: 409, code: 'GROUP_CONFLICT' });

      const { rows: proofConsumedRows } = await fixture.migrator.query<{ proof_id: string }>(
        `SELECT proof_id FROM foundation.channel_proof_consumptions WHERE consumer_id = $1::uuid`,
        [incomingInv.invitationId],
      );
      expect(proofConsumedRows).toHaveLength(0);

      const { rows: recordedProofRows } = await fixture.migrator.query<{ id: string }>(
        `SELECT id FROM foundation.channel_proofs WHERE payload_sha256 = $1`,
        [conflictProof.payloadSha256],
      );
      expect(recordedProofRows).toHaveLength(0);

      await expect(inviteToGroup(fixture.runtime, invPorts, {
        context: member.context,
        destinationKind: 'NEW_GROUP',
        targetNumber: '+79997080705',
        idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ status: 409, code: 'GROUP_CONFLICT' });

      await expect(reissueInvitation(fixture.runtime, invPorts, {
        context: member.context,
        invitationId: memberPreInv.invitationId,
        idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ status: 409, code: 'GROUP_CONFLICT' });
    } finally {
      await fixture.migrator.query(
        `DELETE FROM foundation.restore_unresolved_scopes WHERE scope_kind = 'MEMBERSHIP' AND scope_id = $1::uuid`,
        [joined.membershipId],
      );
    }
  });

  it('rejects acceptInvitation with INVITATION_INVALID (404) and closes to SUPERSEDED/FENCE_RESTORED when expected identity switches number away and back after target_anchor_at (R3-P3-2)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const numberPorts = {
      ring,
      keySlots,
      revocationGate: gate,
      staffCapability: { permits: () => Promise.resolve(false) },
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      revocationJournal: journal,
    };

    const inviter = await seedAccount(fixture, ring, keySlots, '+79997080801');
    const origPhone = '+79997080802';
    const tempPhone = '+79997080899';
    const invitee = await seedAccount(fixture, ring, keySlots, origPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: inviter.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: origPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }

    // Confirm expected_identity_id is populated on the invitation.
    const { rows: [issuedRow] } = await fixture.migrator.query<{ expected_identity_id: string | null }>(
      `SELECT expected_identity_id FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [inv.invitationId],
    );
    expect(issuedRow?.expected_identity_id).toBe(invitee.identityId);

    // Invitee replaces origPhone -> tempPhone after target_anchor_at...
    const rep1 = await replaceNumberWithPool(
      fixture.runtime,
      numberPorts,
      { kind: 'C', context: invitee.context },
      {
        expectedBindingVersion: 1,
        newClaim: { context: invitee.context, proof: makeProof(invitee.context, tempPhone) },
        key: randomUUID(),
      },
    );

    // ...and then switches back tempPhone -> origPhone.
    await new Promise((r) => setTimeout(r, 15));
    await replaceNumberWithPool(
      fixture.runtime,
      numberPorts,
      { kind: 'C', context: invitee.context },
      {
        expectedBindingVersion: rep1.bindingVersion,
        newClaim: { context: invitee.context, proof: makeProof(invitee.context, origPhone) },
        key: randomUUID(),
      },
    );

    await new Promise((r) => setTimeout(r, 15));
    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: invitee.context, proof: makeProof(invitee.context, origPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 404, code: 'INVITATION_INVALID' });

    const { rows: [closedRow] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [inv.invitationId],
    );
    expect(closedRow?.state).toBe('SUPERSEDED');
    expect(closedRow?.close_reason).toBe('FENCE_RESTORED');
  });
});
