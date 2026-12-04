import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup, revokeInvitation } from '../src/history/invitations/service.js';
import { readClientCard } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import {
  resetRestoreReconciliationState,
  RevocationReconciler,
  RevocationRuntimeGate,
} from '../src/history/revocation/reconciler.js';
import { sealClientHandle } from '../src/requests/crypto/client-handle.js';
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
import { decideContinuation } from '../src/requests/identity/continuation.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit, type ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { createCatalog, createRequestWithEvent, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestRevocationJournal,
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
    method: context.provider === 'TG'
      ? 'TG_CONTACT_REQUEST'
      : context.provider === 'MAX'
        ? 'MAX_BOT_CONTACT'
        : 'SYNTHETIC_TEST',
    number: phoneE164,
    payloadSha256,
    issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(), fresh: true },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : context.provider === 'MAX'
        ? { kind: 'MAX_BOT_HMAC', hmacVerified: true }
        : { kind: 'SYNTHETIC', synthetic: true },
  };
}

async function seedCrossChannelDoc(fixture: P07Fixture): Promise<{ documentId: string; versionId: string }> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  await fixture.basis(async (client) => {
    const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for P07-04 restore tests.';
    await client.query(
      `INSERT INTO foundation.legal_documents (id, purpose, kind) VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
      [documentId],
    );
    await client.query(
      `INSERT INTO foundation.legal_document_versions
         (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
       VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-Channel Consent', $3,
               encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'CONSENT', 'synthetic:p07-04', $4)`,
      [versionId, documentId, body, fixture.staffId],
    );
    await client.query(`UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`, [documentId, versionId]);
  });
  return { documentId, versionId };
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
  return { context, identityId, numberId, endpointId, bindingId, rpConsentId };
}

p07DatabaseIntegration('P07-04a · RevocationJournalPort prepare fail, RevocationReconciler across all 7 scopes & unresolved clear', () => {
  let fixture: P07Fixture;
  const ring = makeRing();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const journal = new LocalDurableRevocationJournal();
  let crossDoc: { documentId: string; versionId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    crossDoc = await seedCrossChannelDoc(fixture);
    await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
  });
  afterAll(async () => { await fixture.close(); });

  it('blocks DB writes when RevocationJournalPort.prepare fails and rejects unattested / gapped journal with DEPENDENCY_UNAVAILABLE', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const a = await seedAccount(fixture, ring, keySlots, '+79997060001');
    const bPhone = '+79997060002';
    const b = await seedAccount(fixture, ring, keySlots, bPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }

    // 1. Fail prepare on revokeInvitation -> invitation stays PENDING.
    journal.setFailNextPrepare(true);
    await expect(revokeInvitation(fixture.runtime, invPorts, {
      context: a.context,
      invitationId: inv.invitationId,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const { rows: [stillPending] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.history_group_invitations WHERE id = $1::uuid`,
      [inv.invitationId],
    );
    expect(stillPending?.state).toBe('PENDING');

    // Accept to form group {a, b}.
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));

    // 2. Fail prepare on removeMember -> membership stays open.
    journal.setFailNextPrepare(true);
    await expect(removeMember(fixture.runtime, grpPorts, {
      context: a.context,
      targetIdentityId: b.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const { rows: [bMem] } = await fixture.migrator.query<{ left_at: string | null }>(
      `SELECT left_at::text FROM foundation.history_group_memberships WHERE identity_id = $1::uuid AND left_at IS NULL`,
      [b.identityId],
    );
    expect(bMem?.left_at).toBeNull();

    // 3. Fail prepare on updateVisibilitySettings (with hidden) -> no settings row created.
    const curSettings = await fixture.asRuntime((tx) => getVisibilitySettings(tx, gate, a.context));
    journal.setFailNextPrepare(true);
    await expect(updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: a.context,
      idempotencyKey: randomUUID(),
      ifMatch: curSettings.settingsETag,
      patch: {
        addressVisible: false,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: true,
      },
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const { rows: settingsRows } = await fixture.migrator.query(
      `SELECT 1 FROM foundation.identity_visibility_settings WHERE identity_id = $1::uuid`,
      [a.identityId],
    );
    expect(settingsRows).toHaveLength(0);
  });

  it('rejects unattested or gapped journal with DEPENDENCY_UNAVAILABLE (503)', async () => {
    const a = await seedAccount(fixture, ring, keySlots, '+79997060009');

    // Unattested journal -> reconciler throws DEPENDENCY_UNAVAILABLE (503).
    const unattested = new LocalDurableRevocationJournal();
    unattested.setWatermarkAttested(false);
    await expect(new RevocationReconciler().reconcile(fixture.runtime, unattested, gate))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });

    // LSN gap -> reconciler throws DEPENDENCY_UNAVAILABLE (503).
    const gapped = new LocalDurableRevocationJournal();
    gapped.injectRawEntry({
      prepareLsn: 2,
      correlationId: randomUUID(),
      scopeKind: 'SETTINGS',
      scopeId: a.identityId,
      auxRequestId: null,
      fenceKind: 'SETTINGS_HIDDEN',
      fenceValue: '1',
      state: 'COMMITTED',
      localTxid: null,
    });
    await expect(new RevocationReconciler().reconcile(fixture.runtime, gapped, gate))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('records BINDING fences from replaceNumber, recordReissue, and changeCrossChannelConsent', async () => {
    const fencedJournal = new LocalDurableRevocationJournal();
    const fencedGate = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, fencedJournal, fencedGate);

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
      revocationJournal: fencedJournal,
      revocationGate: fencedGate,
    };
    const api = identityContinuationApi(fixture.runtime, contPorts);

    // A) replaceNumberWithPool prepares & commits BINDING + NUMBER_REPLACED fences
    const u1 = await seedAccount(fixture, ring, keySlots, '+79997060021', 'TG');
    const rep = await replaceNumberWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'C', context: u1.context },
      { expectedBindingVersion: 1, newClaim: { context: u1.context, proof: makeProof(u1.context, '+79997060022') }, key: randomUUID() },
    );
    expect(rep.bindingVersion).toBe(2);
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'BINDING' && e.scopeId === u1.bindingId && e.fenceValue === 'NUMBER_REPLACED' && e.state === 'COMMITTED',
    )).toBe(true);
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'NUMBER' && e.scopeId === u1.numberId && e.fenceKind === 'NUMBER_REPLACED' && e.fenceValue === 'SUPERSEDED' && e.state === 'COMMITTED',
    )).toBe(true);

    // B) changeCrossChannelConsentWithPool (MAX GIVEN -> no fence; REVOKED -> CONSENT_WITHDRAWN + BINDING)
    const u2Phone = '+79997060023';
    const u2 = await seedAccount(fixture, ring, keySlots, u2Phone, 'MAX');
    const journalLenBeforeGiven = fencedJournal.snapshot().length;
    await changeCrossChannelConsentWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'C', context: u2.context },
      {
        action: 'GIVEN',
        expectedBindingVersion: 1,
        evidenceRef: randomUUID(),
        key: randomUUID(),
        documentVersionId: crossDoc.versionId,
        claim: { context: u2.context, proof: makeProof(u2.context, u2Phone) },
      },
    );
    expect(fencedJournal.snapshot().length).toBe(journalLenBeforeGiven);
    await changeCrossChannelConsentWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'C', context: u2.context },
      {
        action: 'REVOKED',
        expectedBindingVersion: 2,
        evidenceRef: randomUUID(),
        key: randomUUID(),
        context: u2.context,
      },
    );
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'CONSENT' && e.fenceKind === 'CONSENT_WITHDRAWN' && e.state === 'COMMITTED',
    )).toBe(true);
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'BINDING' && e.fenceValue === 'CONSENT_WITHDRAWN' && e.state === 'COMMITTED',
    )).toBe(true);

    // C) recordReissueWithPool prepares & commits NUMBER_REISSUED + BINDING fence on previous holder's binding
    const u3Phone = '+79997060024';
    const u3 = await seedAccount(fixture, ring, keySlots, u3Phone, 'TG');
    const reqId = await createRequestWithEvent(fixture);
    const newConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const newCtx: P07ChannelContext = { provider: 'TG', connectionId: newConnId, subject: `reissue-${randomUUID().slice(0, 8)}`, displayName: 'New Owner', environment: 'SYNTHETIC' };
    await recordReissueWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'STAFF', staffId: fixture.staffId },
      {
        requestId: reqId,
        newOwnerClaim: { context: newCtx, proof: makeProof(newCtx, u3Phone) },
        evidenceRef: randomUUID(),
        key: randomUUID(),
      },
    );
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'NUMBER' && e.scopeId === u3.numberId && e.fenceKind === 'NUMBER_REISSUED' && e.fenceValue === 'REISSUED' && e.state === 'COMMITTED',
    )).toBe(true);
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'BINDING' && e.scopeId === u3.bindingId && e.fenceValue === 'NUMBER_REISSUED' && e.state === 'COMMITTED',
    )).toBe(true);

    // D) completeLinkConfirmationWithPool prepares & commits BINDING fence for isolated newBinding
    const u4Phone = '+79997060025';
    const u4 = await seedAccount(fixture, ring, keySlots, u4Phone, 'TG');
    const isoConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const isoCtx: P07ChannelContext = { provider: 'TG', connectionId: isoConnId, subject: `iso-${randomUUID().slice(0, 8)}`, displayName: 'Isolated', environment: 'SYNTHETIC' };
    const iso = await api.continueHistory(
      { kind: 'C', context: isoCtx },
      { claim: { context: isoCtx, proof: makeProof(isoCtx, u4Phone) }, key: randomUUID() },
    );
    expect(iso.outcome).toBe('ISOLATED');
    const handoff = await api.prepareLinkHandoff(
      { kind: 'C', context: isoCtx },
      { context: isoCtx, proof: makeProof(isoCtx, u4Phone) },
    );
    const issuedConf = await api.issueLinkConfirmation(
      { kind: 'C', context: u4.context },
      { pairHandle: handoff.pairHandle, key: randomUUID() },
    );
    await api.presentLinkProof(
      { kind: 'C', context: u4.context },
      { confirmationId: issuedConf.confirmationId, claim: { context: u4.context, proof: makeProof(u4.context, u4Phone) } },
    );
    await api.presentLinkProof(
      { kind: 'C', context: isoCtx },
      { confirmationId: issuedConf.confirmationId, claim: { context: isoCtx, proof: makeProof(isoCtx, u4Phone) } },
    );
    const completedConf = await completeLinkConfirmationWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'C', context: u4.context },
      { confirmationId: issuedConf.confirmationId, key: randomUUID() },
    );
    expect(completedConf.outcome).toBe('CONTINUED');
    expect(fencedJournal.snapshot().some((e) =>
      e.scopeKind === 'BINDING' && e.scopeId === iso.bindingId && e.fenceValue === 'CONTINUATION' && e.state === 'COMMITTED',
    )).toBe(true);
  });

  it('reconciles all 7 scope kinds after snapshot rollback & clears restore_unresolved_scopes via restore_reconcile_clear_unresolved', async () => {
    const recJournal = new LocalDurableRevocationJournal();
    const recGate = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, recJournal, recGate);

    const audit = createHistoryAudit(fixture.runtime);
    const invPorts = { ring, keySlots, gate: recGate, audit, journal: recJournal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate: recGate, audit, journal: recJournal };

    // Seed accounts & group {m1, m2} + pending invitation invPending
    const m1 = await seedAccount(fixture, ring, keySlots, '+79997060031');
    const m2Phone = '+79997060032';
    const m2 = await seedAccount(fixture, ring, keySlots, m2Phone);
    const i1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: m1.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: m2Phone,
      idempotencyKey: randomUUID(),
    });
    if (i1.replayed) { throw new Error('expected fresh invite'); }
    const accM2 = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: m2.context, proof: makeProof(m2.context, m2Phone) },
      token: i1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, m1.context));
    if (!grp.groupId) { throw new Error('expected groupId'); }
    const iPending = await inviteToGroup(fixture.runtime, invPorts, {
      context: m1.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp.groupId,
      ifMatch: grp.compositionVersion,
      targetNumber: '+79997060033',
      idempotencyKey: randomUUID(),
    });
    if (iPending.replayed) { throw new Error('expected fresh invite'); }

    // Seed SETTINGS row with all true for m1, separate BINDING / CONSENT / NUMBER account uScope, and CLIENT_FILE rows
    await updateVisibilitySettings(fixture.runtime, audit, ring, recGate, recJournal, {
      context: m1.context,
      idempotencyKey: randomUUID(),
      ifMatch: (await fixture.asRuntime((tx) => getVisibilitySettings(tx, recGate, m1.context))).settingsETag,
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: true,
      },
    });
    const uBinding = await seedAccount(fixture, ring, keySlots, '+79997060034');
    const uConsent = await seedAccount(fixture, ring, keySlots, '+79997060035');
    const uNumber = await seedAccount(fixture, ring, keySlots, '+79997060036');
    const iStandalone = await inviteToGroup(fixture.runtime, invPorts, {
      context: uConsent.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79997060037',
      idempotencyKey: randomUUID(),
    });
    if (iStandalone.replayed) { throw new Error('expected fresh invite'); }
    const reqId = await createRequestWithEvent(fixture);
    const intentId = randomUUID();
    const attemptId = randomUUID();
    const quarantineId = randomUUID();
    const sanitizedId = randomUUID();
    const fileId = randomUUID();
    const claimId = randomUUID();
    const fileSha = randomBytes(32);
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.client_file_intents
           (id, request_id, owner_identity_id, owner_endpoint_id, owner_binding_id, owner_consent_id,
            idempotency_key_digest, fingerprint_key_id, fingerprint, declared_mime, declared_bytes, state, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'hmac-2026-01',$8,'image/png',64,'REGISTERED',clock_timestamp()+interval '1 hour')`,
        [intentId, reqId, uNumber.identityId, uNumber.endpointId, uNumber.bindingId, uNumber.rpConsentId, randomBytes(32), randomBytes(32)],
      );
      await client.query(
        `INSERT INTO foundation.client_file_attempts
           (id, intent_id, attempt_no, owner_identity_id, owner_endpoint_id, storage_bucket, object_key, byte_size, sha256, key_id, nonce, aad_context, state)
         VALUES ($1,$2,1,$3,$4,'b','k',64,$5,'kek-2026-01',$6,'aad','UPLOADED')`,
        [attemptId, intentId, uNumber.identityId, uNumber.endpointId, randomBytes(32), randomBytes(12)],
      );
      await client.query(
        `UPDATE foundation.client_file_attempts SET state = 'VERIFIED', verified_at = clock_timestamp() WHERE id = $1`,
        [attemptId],
      );
      await client.query(
        `INSERT INTO foundation.client_file_quarantine_objects
           (id, intent_id, attempt_id, storage_bucket, object_key, byte_size, sha256, state)
         VALUES ($1,$2,$3,'b','q',64,$4,'STORED')`,
        [quarantineId, intentId, attemptId, randomBytes(32)],
      );
      await client.query(
        `UPDATE foundation.client_file_intents SET state = 'QUARANTINED' WHERE id = $1`,
        [intentId],
      );
      await client.query(
        `UPDATE foundation.client_file_intents SET state = 'SANITIZING' WHERE id = $1`,
        [intentId],
      );
      await client.query(
        `INSERT INTO foundation.client_file_sanitized
           (id, intent_id, quarantine_id, attempt_id, storage_bucket, object_key, verified_mime, byte_size, sha256, width, height, key_id, nonce, aad_context, state)
         VALUES ($1,$2,$3,$4,'b','s','image/png',64,$5,64,64,'kek-2026-01',$6,'aad','READY')`,
        [sanitizedId, intentId, quarantineId, attemptId, fileSha, randomBytes(12)],
      );
      await client.query(
        `UPDATE foundation.client_file_quarantine_objects SET state = 'RELEASED' WHERE id = $1`,
        [quarantineId],
      );
      await client.query(
        `UPDATE foundation.client_file_intents SET state = 'READY' WHERE id = $1`,
        [intentId],
      );
      await client.query(
        `INSERT INTO foundation.client_file_publications
           (file_id, intent_id, sanitized_id, owner_identity_id, owner_consent_id, mime, byte_size, sha256)
         VALUES ($1,$2,$3,$4,$5,'image/png',64,$6)`,
        [fileId, intentId, sanitizedId, uNumber.identityId, uNumber.rpConsentId, fileSha],
      );
      await client.query(
        `INSERT INTO foundation.client_file_privacy_controls (intent_id, owner_identity_id, access_epoch)
         VALUES ($1,$2,1)`,
        [intentId, uNumber.identityId],
      );
      await client.query(
        `INSERT INTO foundation.request_client_files
           (request_id, file_id, intent_id, attached_by_identity_id, attached_by_endpoint_id, state)
         VALUES ($1,$2,$3,$4,$5,'LIVE')`,
        [reqId, fileId, intentId, uNumber.identityId, uNumber.endpointId],
      );
      await client.query(
        `INSERT INTO foundation.client_file_access_grants
           (claim_id, request_id, source_kind, file_id, publication_id, reader_identity_id, reader_endpoint_id,
            access_basis_kind, binding_id, binding_version, access_epoch, runtime_epoch, origin_consent_id, file_consent_id,
            issue_generation, claim_secret_sha256, expires_at)
         VALUES ($1,$2,'C',$3,$3,$4,$5,'OWN',$6,1,1,1,$7,$7,1,$8,clock_timestamp()+interval '1 hour')`,
        [claimId, reqId, fileId, uNumber.identityId, uNumber.endpointId, uNumber.bindingId, uNumber.rpConsentId, randomBytes(32)],
      );
    });

    const preHandle = sealClientHandle(
      ring,
      { requestId: reqId, ownerIdentityId: uNumber.identityId, accessEpoch: '0' },
      { readerIdentityId: m1.identityId, readerEndpointId: m1.endpointId, purpose: 'CARD_READ' },
    );
    expect(preHandle.length).toBeGreaterThan(0);

    // Simulate snapshot rollback: reset restore_reconciliation_state + gate, verify fail-closed before reconcile.
    await fixture.basis((c) => resetRestoreReconciliationState(c));
    recGate.resetInMemory();
    await expect(fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, m1.context)))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((tx) => readGroupHistory(tx, { ring, gate: recGate }, { context: m1.context, cursor: null })))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((tx) => readClientCard(tx, { ring, keySlots, environment: keySlots.environment, gate: recGate, audit }, { context: m1.context, requestHandle: preHandle })))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: m2.context, proof: makeProof(m2.context, m2Phone) },
      token: i1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(updateVisibilitySettings(fixture.runtime, audit, ring, recGate, recJournal, {
      context: m1.context,
      idempotencyKey: randomUUID(),
      ifMatch: '"p07s-dummy"',
      patch: {
        addressVisible: false,
        contactsVisible: false,
        filesVisible: false,
        messagesVisible: false,
        manageAllowed: false,
        notifyOthers: false,
      },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const uBindingReissue = await seedAccount(fixture, ring, keySlots, '+79997060105');
    const uBindingConsent = await seedAccount(fixture, ring, keySlots, '+79997060106');

    // Record 9 COMMITTED fences + 1 PREPARED unresolved fence in journal (post-snapshot commits).
    const committedFences: { scopeKind: 'MEMBERSHIP' | 'SETTINGS' | 'INVITATION' | 'BINDING' | 'CONSENT' | 'NUMBER' | 'CLIENT_FILE'; scopeId: string; auxRequestId?: string; fenceKind: 'REVOKED' | 'SETTINGS_HIDDEN' | 'INVITATION_CLOSED' | 'CONSENT_WITHDRAWN' | 'NUMBER_REPLACED' | 'FILE_DETACHED'; fenceValue: string }[] = [
      { scopeKind: 'MEMBERSHIP', scopeId: accM2.membershipId, fenceKind: 'REVOKED', fenceValue: 'REMOVED' },
      { scopeKind: 'SETTINGS', scopeId: m1.identityId, fenceKind: 'SETTINGS_HIDDEN', fenceValue: '2' },
      { scopeKind: 'INVITATION', scopeId: iStandalone.invitationId, fenceKind: 'INVITATION_CLOSED', fenceValue: 'REVOKED' },
      { scopeKind: 'BINDING', scopeId: uBinding.bindingId, fenceKind: 'REVOKED', fenceValue: 'NUMBER_REPLACED' },
      { scopeKind: 'BINDING', scopeId: uBindingReissue.bindingId, fenceKind: 'REVOKED', fenceValue: 'NUMBER_REISSUED' },
      { scopeKind: 'BINDING', scopeId: uBindingConsent.bindingId, fenceKind: 'REVOKED', fenceValue: 'CONSENT_WITHDRAWN' },
      { scopeKind: 'CONSENT', scopeId: uConsent.rpConsentId, fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'REVOKED' },
      { scopeKind: 'NUMBER', scopeId: uNumber.numberId, fenceKind: 'NUMBER_REPLACED', fenceValue: 'SUPERSEDED' },
      { scopeKind: 'CLIENT_FILE', scopeId: fileId, auxRequestId: reqId, fenceKind: 'FILE_DETACHED', fenceValue: 'DETACHED' },
    ];
    for (const f of committedFences) {
      const cid = randomUUID();
      await recJournal.prepare({ correlationId: cid, ...f });
      await recJournal.commit(cid, cid);
    }
    const unresolvedCorrId = randomUUID();
    await recJournal.prepare({
      correlationId: unresolvedCorrId,
      scopeKind: 'SETTINGS',
      scopeId: m2.identityId,
      fenceKind: 'SETTINGS_HIDDEN',
      fenceValue: '1',
    });

    const report1 = await new RevocationReconciler().reconcile(fixture.runtime, recJournal, recGate);
    expect(report1.appliedCount).toBe(10);
    expect(report1.unresolvedCount).toBe(1);

    // Verify all 7 scope reconciliations in DB:
    const { rows: [m2Mem] } = await fixture.migrator.query<{ left_at: string | null }>(
      `SELECT left_at::text FROM foundation.history_group_memberships WHERE id = $1::uuid`, [accM2.membershipId]);
    expect(m2Mem?.left_at).not.toBeNull();

    const { rows: [m1Set] } = await fixture.migrator.query<{
      address_visible: boolean;
      contacts_visible: boolean;
      files_visible: boolean;
      messages_visible: boolean;
      manage_allowed: boolean;
      notify_others: boolean;
    }>(
      `SELECT address_visible, contacts_visible, files_visible, messages_visible, manage_allowed, notify_others
         FROM foundation.identity_visibility_settings WHERE identity_id = $1::uuid`,
      [m1.identityId],
    );
    expect(m1Set).toEqual({
      address_visible: false,
      contacts_visible: false,
      files_visible: false,
      messages_visible: false,
      manage_allowed: false,
      notify_others: false,
    });

    const { rows: [invAfter] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.history_group_invitations WHERE id = $1::uuid`, [iStandalone.invitationId]);
    expect(invAfter).toEqual({ state: 'SUPERSEDED', close_reason: 'FENCE_RESTORED' });

    const { rows: [bindAfter] } = await fixture.migrator.query<{ state: string; revoke_reason: string | null }>(
      `SELECT state, revoke_reason FROM foundation.endpoint_bindings WHERE id = $1::uuid`, [uBinding.bindingId]);
    expect(bindAfter).toEqual({ state: 'REVOKED', revoke_reason: 'NUMBER_CHANGED' });

    const { rows: [bindReissueAfter] } = await fixture.migrator.query<{ state: string; revoke_reason: string | null }>(
      `SELECT state, revoke_reason FROM foundation.endpoint_bindings WHERE id = $1::uuid`, [uBindingReissue.bindingId]);
    expect(bindReissueAfter).toEqual({ state: 'REVOKED', revoke_reason: 'NUMBER_REISSUED' });

    const { rows: [bindConsentAfter] } = await fixture.migrator.query<{ state: string; revoke_reason: string | null }>(
      `SELECT state, revoke_reason FROM foundation.endpoint_bindings WHERE id = $1::uuid`, [uBindingConsent.bindingId]);
    expect(bindConsentAfter).toEqual({ state: 'REVOKED', revoke_reason: 'CONSENT_CHANGED' });

    const { rows: [consRev] } = await fixture.migrator.query<{ action: string }>(
      `SELECT action FROM foundation.consent_records WHERE supersedes_id = $1::uuid`, [uConsent.rpConsentId]);
    expect(consRev?.action).toBe('REVOKED');

    const { rows: [numAfter] } = await fixture.migrator.query<{ valid_to: string | null; ended_reason: string | null }>(
      `SELECT valid_to::text, ended_reason FROM foundation.phone_identity_numbers WHERE id = $1::uuid`, [uNumber.numberId]);
    expect(numAfter?.valid_to).not.toBeNull();
    expect(numAfter?.ended_reason).toBe('SUPERSEDED');

    const { rows: [cfAfter] } = await fixture.migrator.query<{ state: string; access_epoch: string; fenced_at: string | null }>(
      `SELECT rcf.state, pc.access_epoch::text, g.fenced_at::text
         FROM foundation.request_client_files rcf
         JOIN foundation.client_file_privacy_controls pc ON pc.intent_id = rcf.intent_id
         JOIN foundation.client_file_access_grants g ON g.file_id = rcf.file_id AND g.request_id = rcf.request_id
        WHERE rcf.request_id = $1::uuid AND rcf.file_id = $2::uuid`,
      [reqId, fileId],
    );
    expect(cfAfter?.state).toBe('DETACHED');
    expect(cfAfter?.access_epoch).toBe('2');
    expect(cfAfter?.fenced_at).not.toBeNull();

    // Unresolved scope present -> resolving it to ABORTED & re-reconciling clears restore_unresolved_scopes via restore_reconcile_clear_unresolved.
    const { rows: unresolvedBefore } = await fixture.migrator.query(
      `SELECT 1 FROM foundation.restore_unresolved_scopes WHERE correlation_id = $1::uuid`, [unresolvedCorrId]);
    expect(unresolvedBefore).toHaveLength(1);

    await recJournal.abort(unresolvedCorrId);
    const report2 = await new RevocationReconciler().reconcile(fixture.runtime, recJournal, recGate);
    expect(report2.unresolvedCount).toBe(0);

    const { rows: unresolvedAfter } = await fixture.migrator.query(
      `SELECT 1 FROM foundation.restore_unresolved_scopes WHERE correlation_id = $1::uuid`, [unresolvedCorrId]);
    expect(unresolvedAfter).toHaveLength(0);
  });

  it('enforces UNRESOLVED across all 7 scopes (incl. NUMBER in decideContinuation), handles PREPARE->COMMIT/ABORT, and reconciles NUMBER_REISSUED + isolated group access', async () => {
    const j = new LocalDurableRevocationJournal();
    const g = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);

    const audit = createHistoryAudit(fixture.runtime);
    const catalog = await createCatalog(fixture);
    const submitPorts: ChannelSubmitPorts = {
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

    // 1. UNRESOLVED NUMBER blocks decideContinuation, UNRESOLVED BINDING/SETTINGS/CONSENT/MEMBERSHIP/INVITATION/CLIENT_FILE block assertScopeResolved.
    const uNum = await seedAccount(fixture, ring, keySlots, '+79997070001');
    const unresolvedNumCorr = randomUUID();
    const unresolvedBindCorr = randomUUID();
    const unresolvedSetCorr = randomUUID();
    const unresolvedConsCorr = randomUUID();
    const unresolvedMemCorr = randomUUID();
    const unresolvedInvCorr = randomUUID();
    const unresolvedFileCorr = randomUUID();

    const dummyMemId = randomUUID();
    const dummyInvId = randomUUID();
    const dummyFileId = randomUUID();
    await j.prepare({ correlationId: unresolvedNumCorr, scopeKind: 'NUMBER', scopeId: uNum.numberId, fenceKind: 'NUMBER_REPLACED', fenceValue: 'SUPERSEDED' });
    await j.prepare({ correlationId: unresolvedBindCorr, scopeKind: 'BINDING', scopeId: uNum.bindingId, fenceKind: 'REVOKED', fenceValue: 'NUMBER_REPLACED' });
    await j.prepare({ correlationId: unresolvedSetCorr, scopeKind: 'SETTINGS', scopeId: uNum.identityId, fenceKind: 'SETTINGS_HIDDEN', fenceValue: '1' });
    await j.prepare({ correlationId: unresolvedConsCorr, scopeKind: 'CONSENT', scopeId: uNum.rpConsentId, fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'REVOKED' });
    await j.prepare({ correlationId: unresolvedMemCorr, scopeKind: 'MEMBERSHIP', scopeId: dummyMemId, fenceKind: 'REVOKED', fenceValue: 'REMOVED' });
    await j.prepare({ correlationId: unresolvedInvCorr, scopeKind: 'INVITATION', scopeId: dummyInvId, fenceKind: 'INVITATION_CLOSED', fenceValue: 'REVOKED' });
    await j.prepare({ correlationId: unresolvedFileCorr, scopeKind: 'CLIENT_FILE', scopeId: dummyFileId, auxRequestId: randomUUID(), fenceKind: 'FILE_DETACHED', fenceValue: 'DETACHED' });

    await fixture.basis((c) => resetRestoreReconciliationState(c));
    g.resetInMemory();
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);

    // Unbound endpoint presenting uNum's phone hits decideContinuation -> blocked on UNRESOLVED NUMBER.
    const newConn = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const newCtx: P07ChannelContext = { provider: 'TG', connectionId: newConn, subject: `unres-num-${randomUUID().slice(0, 8)}`, displayName: 'Test', environment: 'SYNTHETIC' };
    await expect(fixture.asRuntime((tx) =>
      decideContinuation(tx, { ring, keySlots, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, revocationGate: g }, {
        claim: { context: newCtx, proof: makeProof(newCtx, '+79997070001') },
        creatingRequest: false,
      }),
    )).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await j.abort(unresolvedNumCorr);

    await fixture.asRuntime(async (tx) => {
      await expect(g.assertScopeResolved(tx, 'BINDING', uNum.bindingId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(g.assertScopeResolved(tx, 'SETTINGS', uNum.identityId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(g.assertScopeResolved(tx, 'CONSENT', uNum.rpConsentId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(g.assertScopeResolved(tx, 'MEMBERSHIP', dummyMemId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(g.assertScopeResolved(tx, 'INVITATION', dummyInvId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(g.assertScopeResolved(tx, 'CLIENT_FILE', dummyFileId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    // Operational checks for BINDING, SETTINGS, CONSENT, MEMBERSHIP, INVITATION UNRESOLVED scopes:
    await expect(fixture.asRuntime((tx) => getMyGroup(tx, { ring, keySlots, gate: g, journal: j, audit }, uNum.context)))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Clear BINDING unresolved temporarily to verify SETTINGS unresolved masks visibility settings.
    await j.abort(unresolvedBindCorr);
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    const maskedVis = await fixture.asRuntime((tx) => getVisibilitySettings(tx, g, uNum.context));
    expect(maskedVis.settings).toMatchObject({
      addressVisible: false, contactsVisible: false, filesVisible: false,
      messagesVisible: false, manageAllowed: false, notifyOthers: false,
    });
    // UNRESOLVED CONSENT on uNum -> test INVITATION, MEMBERSHIP, CONSENT via real operations on uNum + invitee.
    const uInvitee = await seedAccount(fixture, ring, keySlots, '+79997070002');
    await j.abort(unresolvedConsCorr);
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    const issued = await inviteToGroup(fixture.runtime, { ring, keySlots, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, gate: g, journal: j, audit }, {
      context: uNum.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79997070002',
      idempotencyKey: randomUUID(),
    });
    const invToken = issued.linkToken ?? '';
    expect(invToken.length).toBeGreaterThan(0);
    // UNRESOLVED INVITATION blocks acceptInvitation (INVITATION_INVALID).
    const uInvCorr = randomUUID();
    await j.prepare({ correlationId: uInvCorr, scopeKind: 'INVITATION', scopeId: issued.invitationId, fenceKind: 'INVITATION_CLOSED', fenceValue: 'REVOKED' });
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    await expect(acceptInvitation(fixture.runtime, { ring, keySlots, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, gate: g, journal: j, audit }, {
      claim: { context: uInvitee.context, proof: makeProof(uInvitee.context, '+79997070002') },
      token: invToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await j.abort(uInvCorr);
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    const accepted = await acceptInvitation(fixture.runtime, { ring, keySlots, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, gate: g, journal: j, audit }, {
      claim: { context: uInvitee.context, proof: makeProof(uInvitee.context, '+79997070002') },
      token: invToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });
    const grpBeforeRem = await fixture.asRuntime((tx) => getMyGroup(tx, { ring, keySlots, gate: g, journal: j, audit }, uNum.context));
    // UNRESOLVED MEMBERSHIP on uNum blocks removeMember (NOT_FOUND).
    const uMemCorr = randomUUID();
    await j.prepare({ correlationId: uMemCorr, scopeKind: 'MEMBERSHIP', scopeId: accepted.membershipId, fenceKind: 'REVOKED', fenceValue: 'REMOVED' });
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    await expect(removeMember(fixture.runtime, { ring, keySlots, gate: g, journal: j, audit }, {
      context: uNum.context,
      targetIdentityId: uInvitee.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grpBeforeRem.compositionVersion,
      confirm: true,
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await j.abort(uMemCorr);
    // Re-prepare UNRESOLVED CONSENT on real request's consent_id and verify readClientCard fails closed (NOT_FOUND).
    const consCatalog = await createCatalog(fixture);
    const consSubmitPorts: ChannelSubmitPorts = {
      ring,
      keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      revocationGate: g,
      city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      target: () => 'NEW',
      aggregate: async (tx, inp) => {
        const cfg = { ring, keySlots, environment: keySlots.environment };
        if (!inp.row.current_contact_revision_id || !inp.row.current_preference_revision_id
          || !inp.row.current_address_revision_id || !inp.row.current_appliance_revision_id) {
          throw new Error('Missing revision ids');
        }
        await writeContact(tx, cfg, inp.row.id, inp.row.current_contact_revision_id, 1, 'MESSENGER', inp.contact);
        await writeChannelPreference(tx, inp.row.id, inp.row.current_preference_revision_id, 1, 'MESSENGER', inp.timezone, inp.form.preferredWindows ?? []);
        await writeAddress(tx, cfg, inp.row, inp.row.current_address_revision_id, 1, inp.form.address);
        await writeAppliance(tx, cfg, inp.row.id, inp.row.current_appliance_revision_id, 1, inp.form.appliance, inp.form.fault);
      },
    };
    const consSubmitOut = await fixture.asRuntime((tx) =>
      applyChannelSubmit(tx, consSubmitPorts, {
        channel: uNum.context,
        proof: makeProof(uNum.context, '+79997070001'),
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: consCatalog.categoryId, modelText: 'Test Washer' },
          fault: { faultIds: [consCatalog.faultId], description: 'Unresolved consent test' },
          address: { street: 'ул. Ленина', building: '1', apartment: '1', accessNotes: 'Note' },
          preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      }),
    );
    const { rows: [consOrigin] } = await fixture.migrator.query<{ request_id: string; consent_id: string }>(
      `SELECT o.request_id, o.consent_id
         FROM foundation.request_channel_origins o
         JOIN foundation.requests r ON r.id = o.request_id
        WHERE r.public_number = $1::bigint`,
      [consSubmitOut.receipt.publicNumber],
    );
    if (!consOrigin) { throw new Error('Expected origin row'); }
    await j.prepare({ correlationId: unresolvedConsCorr, scopeKind: 'CONSENT', scopeId: consOrigin.consent_id, fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'REVOKED' });
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    await expect(fixture.asRuntime((tx) => readClientCard(tx, { ring, keySlots, environment: keySlots.environment, gate: g, audit }, {
      context: uNum.context,
      requestHandle: sealClientHandle(ring, { requestId: consOrigin.request_id, ownerIdentityId: uNum.identityId, accessEpoch: '0' }, { readerIdentityId: uNum.identityId, readerEndpointId: uNum.endpointId, purpose: 'CARD_READ' }),
    }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // PREPARE + ABORT clears unresolved; PREPARE before snapshot + COMMITTED after snapshot applies on reconcile.
    const preCommitCorr = randomUUID();
    await j.prepare({ correlationId: preCommitCorr, scopeKind: 'SETTINGS', scopeId: uNum.identityId, fenceKind: 'SETTINGS_HIDDEN', fenceValue: '1' });
    for (const id of [unresolvedNumCorr, unresolvedBindCorr, unresolvedSetCorr, unresolvedConsCorr, unresolvedMemCorr, unresolvedInvCorr, unresolvedFileCorr]) {
      await j.abort(id);
    }
    await j.commit(preCommitCorr, preCommitCorr);
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    const { rows: [setRow] } = await fixture.migrator.query<{ address_visible: boolean }>(
      `SELECT address_visible FROM foundation.identity_visibility_settings WHERE identity_id = $1::uuid`,
      [uNum.identityId],
    );
    expect(setRow?.address_visible).toBe(false);

    // 2. NUMBER_REISSUED reconciliation + isolated branch request accessible in group after recordReissueWithPool.
    const oldPhone = '+79997070099';
    const oldHolder = await seedAccount(fixture, ring, keySlots, oldPhone, 'TG');
    const isoConn = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const isoCtx: P07ChannelContext = { provider: 'TG', connectionId: isoConn, subject: `iso-grp-${randomUUID().slice(0, 8)}`, displayName: 'New Owner', environment: 'SYNTHETIC' };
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
      revocationJournal: j,
      revocationGate: g,
    };
    const api = identityContinuationApi(fixture.runtime, contPorts);
    // Isolate isoCtx via ambiguous ownership, then submit a request on isoCtx.
    const isoRes = await api.continueHistory(
      { kind: 'C', context: isoCtx },
      { claim: { context: isoCtx, proof: makeProof(isoCtx, oldPhone) }, key: randomUUID() },
    );
    expect(isoRes.outcome).toBe('ISOLATED');

    const submitOut = await fixture.asRuntime((tx) =>
      applyChannelSubmit(tx, submitPorts, {
        channel: isoCtx,
        proof: makeProof(isoCtx, oldPhone),
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Isolated Washer' },
          fault: { faultIds: [catalog.faultId], description: 'Reissued branch request' },
          address: { street: 'ул. Садовая', building: '8', apartment: '1', accessNotes: 'Note' },
          preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      }),
    );

    const reqForReissue = await createRequestWithEvent(fixture);
    await recordReissueWithPool(fixture.runtime, contPorts, { kind: 'STAFF', staffId: fixture.staffId }, {
      requestId: reqForReissue,
      newOwnerClaim: { context: isoCtx, proof: makeProof(isoCtx, oldPhone) },
      evidenceRef: randomUUID(),
      key: randomUUID(),
    });

    // Simulate snapshot rollback + reconcile of NUMBER_REISSUED + BINDING fences.
    await fixture.basis((c) => resetRestoreReconciliationState(c));
    g.resetInMemory();
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);

    const { rows: [oldNumAfter] } = await fixture.migrator.query<{ ended_reason: string | null }>(
      `SELECT ended_reason FROM foundation.phone_identity_numbers WHERE id = $1::uuid`,
      [oldHolder.numberId],
    );
    expect(oldNumAfter?.ended_reason).toBe('REISSUED');

    // Join a group with peer; peer sees the isolated branch's request via GROUP access (NUMBER_REISSUED in evaluateOwnerGroupBasis).
    const peerPhone = '+79997070003';
    const peer = await seedAccount(fixture, ring, keySlots, peerPhone, 'TG');
    const invPorts = { ring, keySlots, gate: g, audit, journal: j, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: isoCtx,
      destinationKind: 'NEW_GROUP',
      targetNumber: peerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: peer.context, proof: makeProof(peer.context, peerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const peerHist = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate: g }, { context: peer.context, cursor: null }),
    );
    expect(peerHist.items.some((item) => item.publicNumber === submitOut.receipt.publicNumber)).toBe(true);
  });

  it('keeps journal entry PREPARED (never ABORTED) when journal.commit throws after local PG COMMIT, stays fail-closed, and applies fence on reconcile after restore', async () => {
    const j = createTestRevocationJournal();
    const g = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, j, g);

    const audit = createHistoryAudit(fixture.runtime);
    const a = await seedAccount(fixture, ring, keySlots, '+79997080001');
    const curSettings = await fixture.asRuntime((tx) => getVisibilitySettings(tx, g, a.context));

    j.injectCommitError = new Error('simulated external journal commit failure');
    await expect(updateVisibilitySettings(fixture.runtime, audit, ring, g, j, {
      context: a.context,
      idempotencyKey: randomUUID(),
      ifMatch: curSettings.settingsETag,
      patch: {
        addressVisible: false,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: true,
      },
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    j.injectCommitError = null;

    // Journal entry MUST remain PREPARED (never ABORTED) because local PostgreSQL COMMIT succeeded.
    const entries = j.entries().filter((e) => e.scopeKind === 'SETTINGS' && e.scopeId === a.identityId);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (!entry) { throw new Error('Expected prepared journal entry'); }
    expect(entry.state).toBe('PREPARED');

    // Simulate snapshot rollback, while journal keeps the PREPARED entry.
    await fixture.basis((c) => resetRestoreReconciliationState(c));
    g.resetInMemory();

    // Gate stays fail-closed until reconciled.
    await expect(fixture.asRuntime((tx) => g.assertRuntimeReady(tx))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Reconcile while PREPARED -> marks scope UNRESOLVED (still fail-closed on scope).
    const r1 = await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    expect(r1.unresolvedCount).toBe(1);
    await expect(fixture.asRuntime((tx) => g.assertScopeResolved(tx, 'SETTINGS', a.identityId)))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Once the journal entry is committed and reconciled after restore, the revocation fence is applied.
    await j.commit(entry.correlationId, 'restored-txid');
    const r2 = await new RevocationReconciler().reconcile(fixture.runtime, j, g);
    expect(r2.unresolvedCount).toBe(0);
    await expect(fixture.asRuntime((tx) => g.assertRuntimeReady(tx))).resolves.toBeUndefined();

    const { rows: [setAfter] } = await fixture.migrator.query<{ manage_allowed: boolean; address_visible: boolean }>(
      `SELECT manage_allowed, address_visible FROM foundation.identity_visibility_settings WHERE identity_id = $1::uuid`,
      [a.identityId],
    );
    expect(setAfter).toEqual({ manage_allowed: false, address_visible: false });
  });
});
