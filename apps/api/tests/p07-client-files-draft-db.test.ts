/**
 * P07-04c · Intake draft lifecycle, submitChannel with/without draftId,
 * PRESUBMIT_EXPIRED 6 NOT EXISTS + EXISTS(created_binding=true) guards,
 * and post-expiry max+1 re-binding across resolveBinding / createIsolation / recordReissue.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import type { P07ChannelContext, P07ChannelForm, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import {
  cancelClientIntakeDraft,
  expireStaleIntakeDrafts,
  openClientIntakeDraft,
} from '../src/files/client-files/draft.js';
import { createClientFileIntent } from '../src/files/client-files/lifecycle.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import {
  recordReissueWithPool,
  replaceNumberWithPool,
  type ContinuationApiPorts,
} from '../src/requests/identity/api.js';
import { createIsolation, decideContinuation, recordReissue, revokeOpenIntakeDrafts } from '../src/requests/identity/continuation.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import {
  applyChannelSubmit,
  recordProof,
  requireProof,
  resolveBinding,
  type ChannelSubmitPorts,
} from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeContact, writePreference } from '../src/requests/intake/store.js';
import {
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { createCatalog, createRequestWithEvent, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function makeProof(
  context: P07ChannelContext,
  phoneE164: string,
  options?: { readonly issuedAt?: Date; readonly validUntil?: Date },
): P07ChannelProof {
  const issuedAt = options?.issuedAt ?? new Date();
  const receivedAt = new Date(issuedAt.getTime() + 100);
  const validUntil = options?.validUntil ?? new Date(issuedAt.getTime() + 600_000);
  const payloadSha256 = createHash('sha256').update(`${context.connectionId}:${context.subject}:${phoneE164}:${issuedAt.toISOString()}`).digest('hex');
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : context.provider === 'MAX' ? 'MAX_BOT_CONTACT' : 'SYNTHETIC_TEST',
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

async function seedAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: ReturnType<typeof createMemoryKeySlots>,
  options: { readonly phone: string; readonly provider?: P07Provider; readonly connectionId?: string },
) {
  const provider = options.provider ?? 'TG';
  const environment = 'SYNTHETIC';
  const connectionId = options.connectionId ?? await seedChannelConnection(fixture, provider, environment);
  const subject = `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = { provider, connectionId, subject, displayName: 'Test Client', environment };
  const e164 = normalizeE164(options.phone);
  const dig = numberDigest(ring, environment, e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const rpConsentId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ring, Buffer.from(JSON.stringify({ number: e164 }), 'utf8'));
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(`
      INSERT INTO foundation.phone_identity_numbers
        (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
    await client.query(`INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject]);
    await client.query(`
      INSERT INTO foundation.endpoint_bindings
        (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
      VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
    [bindingId, endpointId, identityId]);
    await client.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
      SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
        FROM foundation.legal_document_versions v WHERE v.id = $3`,
    [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()]);
  });
  return { context, identityId, endpointId, bindingId, bindingVersion: 1, requestProcessingConsentId: rpConsentId, crossConsentId: null };
}

async function seedCatalog(fixture: P07Fixture) {
  const { categoryId, faultId } = await createCatalog(fixture);
  const districtId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'Центральный', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
  });
  return { districtId, categoryId, faultId };
}

const secretHex = (seed: string): string => createHash('sha256').update(seed, 'utf8').digest('hex');

function makeKeyring(): KeyringConfig {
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

function makeForm(
  fixture: P07Fixture,
  catalog: Awaited<ReturnType<typeof seedCatalog>>,
): P07ChannelForm {
  return {
    appliance: {
      categoryId: catalog.categoryId,
      modelText: 'WM-1000',
    },
    fault: {
      faultIds: [catalog.faultId],
      description: 'Leaking water',
    },
    address: {
      districtId: catalog.districtId,
      street: 'ул. Мира',
      building: '12',
      apartment: '4',
      accessNotes: 'Draft submit test',
    },
    preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
    noCall: false,
    consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
  };
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return value;
}

function makeSubmitPorts(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: ReturnType<typeof createMemoryKeySlots>,
): ChannelSubmitPorts {
  return {
    ring,
    keySlots,
    policyId: fixture.policyId,
    activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    city: () => Promise.resolve({
      cityId: fixture.cityId,
      cityVersionId: fixture.cityVersionId,
      timezone: 'Europe/Moscow',
    }),
    workflow: () => Promise.resolve('wf-r2-p05-v1'),
    target: () => 'NEW',
    aggregate: async (tx, input) => {
      const cfg = { ring, keySlots, environment: keySlots.environment };
      await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contact_rev'), 1, 'MESSENGER', input.contact);
      await writePreference(
        tx,
        input.row.id,
        must(input.row.current_preference_revision_id, 'pref_rev'),
        1,
        'MESSENGER',
        input.timezone,
        undefined,
        undefined,
        input.form.preferredWindows,
      );
      await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addr_rev'), 1, input.form.address);
      await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'app_rev'), 1, input.form.appliance, input.form.fault);
    },
  };
}

p07DatabaseIntegration('P07-04c · intake drafts, submitChannel & PRESUBMIT_EXPIRED', () => {
  let fixture: P07Fixture;
  const ring = makeKeyring();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const ledger = createTestClientFileLedger();
  let catalog: Awaited<ReturnType<typeof seedCatalog>>;
  let connectionId: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    await new RevocationReconciler().reconcile(fixture.runtime, createTestRevocationJournal(), gate);
    catalog = await seedCatalog(fixture);
    connectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
  });

  afterAll(async () => {
    await fixture.close();
  });

  const makeContext = (subject?: string): P07ChannelContext => ({
    provider: 'TG',
    connectionId,
    subject: subject ?? `subj-${randomUUID().slice(0, 8)}`,
    displayName: 'Draft User',
    environment: 'SYNTHETIC',
  });

  it('replays openClientIntakeDraft, rejects changed key with IDEMPOTENCY_KEY_REUSED, and cancels draft + intents', async () => {
    const ctx = makeContext();
    const phone = '+79990010001';
    const key = randomUUID();
    const ports = { ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const d1 = await openClientIntakeDraft(fixture.runtime, ports, {
      context: ctx,
      proof: makeProof(ctx, phone),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: key,
    });
    expect(d1.replayed).toBe(false);
    expect(d1.bindingVersion).toBe(1);

    const d2 = await openClientIntakeDraft(fixture.runtime, ports, {
      context: ctx,
      proof: makeProof(ctx, phone),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: key,
    });
    expect(d2.replayed).toBe(true);
    expect(d2.draftId).toBe(d1.draftId);
    expect(d2.bindingVersion).toBe(1);

    await expect(openClientIntakeDraft(fixture.runtime, ports, {
      context: ctx,
      proof: makeProof(ctx, phone),
      documentVersionId: randomUUID(),
      evidenceRef: randomUUID(),
      idempotencyKey: key,
    })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    const intent = await createClientFileIntent(fixture.runtime, { ring, gate, ledger }, {
      context: ctx,
      draftId: d1.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 1024,
      idempotencyKey: randomUUID(),
    });
    expect(intent.state).toBe('REGISTERED');

    const cancel1 = await cancelClientIntakeDraft(fixture.runtime, { ring, gate }, {
      context: ctx,
      draftId: d1.draftId,
      idempotencyKey: randomUUID(),
    });
    expect(cancel1.cancelled).toBe(true);

    // Idempotent replay of cancel on already-CANCELLED draft.
    const cancel2 = await cancelClientIntakeDraft(fixture.runtime, { ring, gate }, {
      context: ctx,
      draftId: d1.draftId,
      idempotencyKey: randomUUID(),
    });
    expect(cancel2.cancelled).toBe(true);

    const { rows: [intentRow] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.client_file_intents WHERE id = $1::uuid`,
      [intent.intentId],
    );
    expect(intentRow?.state).toBe('CANCELLED');
  });

  it('supports submitChannel with and without draftId, enforces IDEMPOTENCY_KEY_REUSED, single-use draft, and final guards', async () => {
    const submitPorts = makeSubmitPorts(fixture, ring, keySlots);

    // 1. Legacy submitChannel without draftId preserves legacy fingerprint & replays cleanly.
    const legacyOwner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990010002',
      provider: 'TG',
      connectionId,
    });
    const legacyKey = randomUUID();
    const legacyForm = makeForm(fixture, catalog);
    const leg1 = await fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: legacyOwner.context,
      proof: makeProof(legacyOwner.context, '+79990010002'),
      idempotencyKey: legacyKey,
      form: legacyForm,
    }));
    expect(leg1.replayed).toBe(false);

    const leg2 = await fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: legacyOwner.context,
      proof: makeProof(legacyOwner.context, '+79990010002'),
      idempotencyKey: legacyKey,
      form: legacyForm,
    }));
    expect(leg2.replayed).toBe(true);
    expect(leg2.receipt.publicNumber).toBe(leg1.receipt.publicNumber);

    // 2. submitChannel with draftId consumes draft & reserved proofId, rejects changed attachmentIntentIds on replay, and is single-use.
    const ctx = makeContext();
    const phone = '+79990010003';
    const draft = await openClientIntakeDraft(fixture.runtime, {
      ring,
      keySlots,
      gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: ctx,
      proof: makeProof(ctx, phone),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    const intent = await createClientFileIntent(fixture.runtime, { ring, gate, ledger }, {
      context: ctx,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 512,
      idempotencyKey: randomUUID(),
    });

    const draftSubmitKey = randomUUID();
    const draftForm = makeForm(fixture, catalog);
    const sub1 = await fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: ctx,
      proof: makeProof(ctx, phone),
      idempotencyKey: draftSubmitKey,
      form: draftForm,
      draftId: draft.draftId,
      attachmentIntentIds: [intent.intentId],
    }));
    expect(sub1.replayed).toBe(false);

    // Replay with changed attachmentIntentIds -> IDEMPOTENCY_KEY_REUSED.
    await expect(fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: ctx,
      proof: makeProof(ctx, phone),
      idempotencyKey: draftSubmitKey,
      form: draftForm,
      draftId: draft.draftId,
      attachmentIntentIds: [],
    }))).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    // Single-use draft: new idempotencyKey with already-CONSUMED draft -> NOT_FOUND.
    await expect(fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: ctx,
      proof: makeProof(ctx, phone),
      idempotencyKey: randomUUID(),
      form: draftForm,
      draftId: draft.draftId,
      attachmentIntentIds: [intent.intentId],
    }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Verify proof_id and draft state + client_intake_draft_consume_final_guard.
    const { rows: [draftRow] } = await fixture.migrator.query<{
      state: string;
      consumed_by_request_id: string;
      proof_id: string;
    }>(`SELECT state, consumed_by_request_id, proof_id FROM foundation.client_intake_draft WHERE id = $1::uuid`, [draft.draftId]);
    const checkedDraft = must(draftRow, 'draftRow');
    expect(checkedDraft.state).toBe('CONSUMED');
    expect(checkedDraft.consumed_by_request_id).toBeTruthy();

    const { rows: [proofRow] } = await fixture.migrator.query<{
      state: string;
      consumed_by_request_id: string;
    }>(`SELECT state, consumed_by_request_id FROM foundation.channel_proofs WHERE id = $1::uuid`, [checkedDraft.proof_id]);
    expect(proofRow?.state).toBe('CONSUMED');
    expect(proofRow?.consumed_by_request_id).toBe(checkedDraft.consumed_by_request_id);

    // Guard prevents overwriting consumed_by_request_id on client_intake_draft.
    await expect(fixture.migrator.query(
      `UPDATE foundation.client_intake_draft SET consumed_by_request_id = $2::uuid WHERE id = $1::uuid`,
      [draft.draftId, randomUUID()],
    )).rejects.toThrow();

    // Guard prevents reusing the consumed proof_id on another request.
    await expect(fixture.migrator.query(
      `UPDATE foundation.channel_proofs SET consumed_by_request_id = $2::uuid WHERE id = $1::uuid`,
      [checkedDraft.proof_id, randomUUID()],
    )).rejects.toThrow();
  });

  it('rejects draft submit with CONSENT_REQUIRED on withdrawn consent and CHANNEL_PROOF_REQUIRED after G3 number change', async () => {
    const submitPorts = makeSubmitPorts(fixture, ring, keySlots);

    // Case A: withdrawn consent.
    const ctxA = makeContext();
    const phoneA = '+79990010004';
    const dA = await openClientIntakeDraft(fixture.runtime, {
      ring,
      keySlots,
      gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: ctxA,
      proof: makeProof(ctxA, phoneA),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    const { rows: [draftARow] } = await fixture.migrator.query<{
      consent_id: string;
      endpoint_id: string;
    }>(`SELECT consent_id, endpoint_id FROM foundation.client_intake_draft WHERE id = $1::uuid`, [dA.draftId]);
    const checkedDraftA = must(draftARow, 'draftARow');

    await fixture.migrator.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, supersedes_id, evidence_ref)
      SELECT $1::uuid, $2::uuid, document_id, document_version_id, purpose, 'REVOKED', legal_basis, source, id, $4::uuid
        FROM foundation.consent_records WHERE id = $3::uuid`,
    [randomUUID(), checkedDraftA.endpoint_id, checkedDraftA.consent_id, randomUUID()]);

    await expect(fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: ctxA,
      proof: makeProof(ctxA, phoneA),
      idempotencyKey: randomUUID(),
      form: makeForm(fixture, catalog),
      draftId: dA.draftId,
      attachmentIntentIds: [],
    }))).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });

    // Case B: G3 number change closes prior phone_identity_numbers.valid_to -> CHANNEL_PROOF_REQUIRED.
    const ctxB = makeContext();
    const phoneB = '+79990010005';
    const dB = await openClientIntakeDraft(fixture.runtime, {
      ring,
      keySlots,
      gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: ctxB,
      proof: makeProof(ctxB, phoneB),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    const { rows: [draftBRow] } = await fixture.migrator.query<{ identity_id: string }>(
      `SELECT identity_id FROM foundation.client_intake_draft WHERE id = $1::uuid`,
      [dB.draftId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.phone_identity_numbers SET valid_to = clock_timestamp(), ended_reason = 'SUPERSEDED' WHERE identity_id = $1::uuid AND valid_to IS NULL`,
      [must(draftBRow, 'draftBRow').identity_id],
    );

    await expect(fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: ctxB,
      proof: makeProof(ctxB, phoneB),
      idempotencyKey: randomUUID(),
      form: makeForm(fixture, catalog),
      draftId: dB.draftId,
      attachmentIntentIds: [],
    }))).rejects.toMatchObject({ code: 'CHANNEL_PROOF_REQUIRED' });
  });

  it('expires stale drafts with PRESUBMIT_EXPIRED, protects live/ordinary/D2 bindings, handles reverse D1/D2 expiry, and allocates max+1 on re-binding', async () => {
    const submitPorts = makeSubmitPorts(fixture, ring, keySlots);

    // 1. Live D2 request protection: D1 creates binding, D2 creates request, D1 expires -> binding stays ACTIVE.
    const ctxLive = makeContext();
    const phoneLive = '+79990010006';
    const d1Live = await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, limits: { draftTtlSeconds: 1 },
    }, {
      context: ctxLive,
      proof: makeProof(ctxLive, phoneLive),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const d2Live = await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: ctxLive,
      proof: makeProof(ctxLive, phoneLive),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    await fixture.asRuntime((c) => applyChannelSubmit(c, submitPorts, {
      channel: ctxLive,
      proof: makeProof(ctxLive, phoneLive),
      idempotencyKey: randomUUID(),
      form: makeForm(fixture, catalog),
      draftId: d2Live.draftId,
      attachmentIntentIds: [],
    }));
    await new Promise((r) => setTimeout(r, 1100));
    await expireStaleIntakeDrafts(fixture.runtime);
    const { rows: [liveBinding] } = await fixture.migrator.query<{ state: string }>(
      `SELECT eb.state FROM foundation.endpoint_bindings eb
       JOIN foundation.client_intake_draft d ON d.binding_id = eb.id
       WHERE d.id = $1::uuid`,
      [d1Live.draftId],
    );
    expect(liveBinding?.state).toBe('ACTIVE');

    // 2. Ordinary binding protection: seedAccount creates binding without draft -> draft with created_binding=false expires -> binding stays ACTIVE.
    const ordinary = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990010007',
      provider: 'TG',
      connectionId,
    });
    await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, limits: { draftTtlSeconds: 1 },
    }, {
      context: ordinary.context,
      proof: makeProof(ordinary.context, '+79990010007'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    await new Promise((r) => setTimeout(r, 1100));
    await expireStaleIntakeDrafts(fixture.runtime);
    const { rows: [ordBinding] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.endpoint_bindings WHERE id = $1::uuid`,
      [ordinary.bindingId],
    );
    expect(ordBinding?.state).toBe('ACTIVE');

    // 3. Reverse D1/D2 expiry: D1 (created_binding=true) expires while D2 (created_binding=false) is OPEN; then D2 expires -> binding revoked once.
    const ctxRev = makeContext();
    const phoneRev = '+79990010008';
    const shortEnd = new Date(Date.now() + 500);
    const dRev1 = await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, limits: { draftTtlSeconds: 1 },
    }, {
      context: ctxRev,
      proof: makeProof(ctxRev, phoneRev, { validUntil: shortEnd }),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, limits: { draftTtlSeconds: 2 },
    }, {
      context: ctxRev,
      proof: makeProof(ctxRev, phoneRev, { validUntil: shortEnd }),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    await new Promise((r) => setTimeout(r, 1100));
    const rep1 = await expireStaleIntakeDrafts(fixture.runtime);
    expect(rep1.deactivatedBindings).toBe(0);

    await new Promise((r) => setTimeout(r, 1100));
    const rep2 = await expireStaleIntakeDrafts(fixture.runtime);
    expect(rep2.deactivatedBindings).toBe(1);

    const { rows: [revBinding] } = await fixture.migrator.query<{
      id: string;
      endpoint_id: string;
      state: string;
      revoke_reason: string | null;
      binding_version: number;
    }>(`
      SELECT eb.id, eb.endpoint_id, eb.state, eb.revoke_reason, eb.binding_version
        FROM foundation.endpoint_bindings eb
        JOIN foundation.client_intake_draft d ON d.binding_id = eb.id
       WHERE d.id = $1::uuid`,
    [dRev1.draftId]);
    const checkedRevBinding = must(revBinding, 'revBinding');
    expect(checkedRevBinding.state).toBe('REVOKED');
    expect(checkedRevBinding.revoke_reason).toBe('PRESUBMIT_EXPIRED');
    expect(checkedRevBinding.binding_version).toBe(1);

    // 4. Re-binding after PRESUBMIT_EXPIRED allocates max+1 across resolveBinding, createIsolation, and recordReissue.
    const rebindOutcome = await fixture.asRuntime((client: PoolClient) => decideContinuation(client, {
      ring, keySlots, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, { claim: { context: ctxRev, proof: makeProof(ctxRev, '+79990010099') }, creatingRequest: false }));
    expect(rebindOutcome.result.bindingVersion).toBe(2);

    // Also verify resolveBinding directly allocates max+1 (= 3) after another PRESUBMIT_EXPIRED.
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'PRESUBMIT_EXPIRED'
       WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
      [checkedRevBinding.endpoint_id],
    );
    await fixture.asRuntime((client) => resolveBinding(client, {
      id: randomUUID(),
      endpointId: checkedRevBinding.endpoint_id,
      identityId: rebindOutcome.result.identityId,
      provider: 'TG',
    }));
    const { rows: [rb3Row] } = await fixture.migrator.query<{ binding_version: number }>(
      `SELECT binding_version FROM foundation.endpoint_bindings WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
      [checkedRevBinding.endpoint_id],
    );
    expect(rb3Row?.binding_version).toBe(3);

    // Verify createIsolation allocates max+1 (= 4) after PRESUBMIT_EXPIRED.
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'PRESUBMIT_EXPIRED'
       WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
      [checkedRevBinding.endpoint_id],
    );
    const iso = await fixture.asRuntime(async (client) => {
      const p = makeProof(ctxRev, '+79990010099');
      const num = requireProof(ring, ctxRev, p);
      const proofRow = await recordProof(client, {
        id: randomUUID(),
        connectionId,
        endpointId: checkedRevBinding.endpoint_id,
        method: p.method,
        senderLinkKind: p.senderLink.kind,
        number: num,
        payloadSha256: p.payloadSha256,
        issuedAt: p.issuedAt,
        receivedAt: p.admission.receivedAt,
        validUntil: p.admission.validUntil,
      });
      return createIsolation(client, {
        endpointId: checkedRevBinding.endpoint_id,
        proofId: proofRow.id,
        number: num,
        rule: 'B4',
        reason: 'REISSUED',
      });
    });
    expect(iso.bindingVersion).toBe(4);

    // Verify recordReissue allocates max+1 (= 5) when old binding on endpoint was PRESUBMIT_EXPIRED.
    const reqForReissue = await fixture.asRuntime((client) => applyChannelSubmit(client, submitPorts, {
      channel: ctxRev,
      proof: makeProof(ctxRev, '+79990010099'),
      idempotencyKey: randomUUID(),
      form: makeForm(fixture, catalog),
    }));
    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
      [reqForReissue.receipt.publicNumber],
    );
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'PRESUBMIT_EXPIRED'
       WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
      [checkedRevBinding.endpoint_id],
    );
    const reissueRes = await fixture.asRuntime((client) => recordReissue(client, {
      ring,
      keySlots,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      reissueEvidence: {
        permitsCity: () => Promise.resolve(true),
        verify: (_c, q) => Promise.resolve({
          evidenceRef: q.evidenceRef,
          staffId: q.staffId,
          requestId: q.requestId,
          endpointId: q.endpointId,
          numberDigest: q.numberDigest,
          digestKeyId: q.digestKeyId,
          oldNumberId: q.oldNumberId,
          cityId: q.cityId,
          kind: 'CARRIER_REISSUE' as const,
          verifiedAt: new Date().toISOString(),
        }),
      },
    }, {
      requestId: must(reqRow, 'reqRow').id,
      staffId: fixture.staffId,
      key: randomUUID(),
      evidenceRef: randomUUID(),
      newOwnerClaim: { context: ctxRev, proof: makeProof(ctxRev, '+79990010099') },
    }));
    expect(reissueRes.replayed).toBe(false);
    const { rows: [reissuedBinding] } = await fixture.migrator.query<{ binding_version: number }>(
      `SELECT binding_version FROM foundation.endpoint_bindings WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
      [checkedRevBinding.endpoint_id],
    );
    expect(reissuedBinding?.binding_version).toBe(5);

    // 5. Serious revoke_reason stays blocked.
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'SECURITY_REVOKE'
       WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
      [checkedRevBinding.endpoint_id],
    );
    await expect(fixture.asRuntime((client) => decideContinuation(client, {
      ring, keySlots, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, { claim: { context: ctxRev, proof: makeProof(ctxRev, '+79990010099') }, creatingRequest: false })))
      .rejects.toMatchObject({ code: 'BINDING_REVOKED' });
  });

  it('transitions OPEN -> REVOKED (BINDING_REVOKED), resolves expire vs submit race, replays sorted attachmentIntentIds, and serves draft HTTP routes', async () => {
    const { Readable } = await import('node:stream');
    const { dispatchClientHttpRequest } = await import('../src/history/http/client-routes.js');
    const { createClientFilesHttpPort } = await import('../src/files/client-files/index.js');
    const {
      createHistoryAudit,
      createTestClientFileSanitizer,
      createTestClientFileStorage,
      createTestRevocationJournal,
    } = await import('./p07-04-test-helpers.js');
    const storage = createTestClientFileStorage();
    const sanitizer = createTestClientFileSanitizer();

    // 1. OPEN -> REVOKED (BINDING_REVOKED) via expireStaleIntakeDrafts.
    const ctxRev: P07ChannelContext = {
      provider: 'TG',
      connectionId,
      subject: `subj-${randomUUID().slice(0, 8)}`,
      displayName: 'Revoked Draft',
      environment: 'SYNTHETIC',
    };
    const revDraft = await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: ctxRev,
      proof: makeProof(ctxRev, '+79990010111'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'NUMBER_CHANGED'
       WHERE endpoint_id = (SELECT endpoint_id FROM foundation.client_intake_draft WHERE id = $1::uuid) AND state = 'ACTIVE'`,
      [revDraft.draftId],
    );
    await expireStaleIntakeDrafts(fixture.runtime, { limit: 100, everBoundFixed: true });
    const { rows: [revRow] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.client_intake_draft WHERE id = $1::uuid`,
      [revDraft.draftId],
    );
    expect(revRow?.state).toBe('REVOKED');
    expect(revRow?.close_reason).toBe('BINDING_REVOKED');

    // 2. Concurrent race: expireStaleIntakeDrafts vs applyChannelSubmit on an expired draft.
    const ctxRace: P07ChannelContext = {
      provider: 'TG',
      connectionId,
      subject: `subj-${randomUUID().slice(0, 8)}`,
      displayName: 'Race Draft',
      environment: 'SYNTHETIC',
    };
    const raceDraft = await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, limits: { draftTtlSeconds: 1 },
    }, {
      context: ctxRace,
      proof: makeProof(ctxRace, '+79990010112'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const [expRes, subRes] = await Promise.allSettled([
      expireStaleIntakeDrafts(fixture.runtime, { limit: 100, everBoundFixed: true }),
      fixture.asRuntime((client) => applyChannelSubmit(client, {
        ring,
        keySlots,
        policyId: fixture.policyId,
        activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
        city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
        workflow: () => Promise.resolve('wf-r2-p05-v1'),
        target: () => 'NEW',
        aggregate: async (tx, input) => {
          const cfg = { ring, keySlots, environment: keySlots.environment };
          await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contact_rev'), 1, 'MESSENGER', input.contact);
          await writePreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'pref_rev'), 1, 'MESSENGER', input.timezone, undefined, undefined, input.form.preferredWindows);
          await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addr_rev'), 1, input.form.address);
          await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'app_rev'), 1, input.form.appliance, input.form.fault);
        },
      }, {
        channel: ctxRace,
        proof: makeProof(ctxRace, '+79990010112'),
        idempotencyKey: randomUUID(),
        form: makeForm(fixture, catalog),
        draftId: raceDraft.draftId,
        attachmentIntentIds: [],
      })),
    ]);
    expect(expRes.status).toBe('fulfilled');
    expect(subRes.status).toBe('rejected');

    // 3. Replay submitChannel with different order of attachmentIntentIds ([id1, id2] vs [id2, id1]).
    const accSort = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990010113',
      provider: 'TG',
      connectionId,
    });
    const sortDraft = await openClientIntakeDraft(fixture.runtime, {
      ring, keySlots, gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: accSort.context,
      proof: makeProof(accSort.context, '+79990010113'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const filePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: createHistoryAudit(fixture.runtime),
      journal: new LocalDurableRevocationJournal(),
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      storage,
      ledger,
      sanitizer,
      quarantineBucket: 'q-bucket',
      sanitizedBucket: 's-bucket',
    };
    const i1 = await createClientFileIntent(fixture.runtime, filePorts, {
      context: accSort.context,
      draftId: sortDraft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 32,
      idempotencyKey: randomUUID(),
    });
    const i2 = await createClientFileIntent(fixture.runtime, filePorts, {
      context: accSort.context,
      draftId: sortDraft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 32,
      idempotencyKey: randomUUID(),
    });
    const sortSubmitKey = randomUUID();
    const submitPorts = {
      ring,
      keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      target: () => 'NEW' as const,
      aggregate: async (tx: Parameters<Parameters<P07Fixture['asRuntime']>[0]>[0], input: {
        readonly row: {
          readonly id: string;
          readonly city_id: string;
          readonly current_contact_revision_id: string | null;
          readonly current_preference_revision_id: string | null;
          readonly current_address_revision_id: string | null;
          readonly current_appliance_revision_id: string | null;
        };
        readonly contact: Parameters<typeof writeContact>[6];
        readonly timezone: string;
        readonly form: P07ChannelForm;
      }) => {
        const cfg = { ring, keySlots, environment: keySlots.environment };
        await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contact_rev'), 1, 'MESSENGER', input.contact);
        await writePreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'pref_rev'), 1, 'MESSENGER', input.timezone, undefined, undefined, input.form.preferredWindows);
        await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addr_rev'), 1, input.form.address);
        await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'app_rev'), 1, input.form.appliance, input.form.fault);
      },
    };
    const sub1 = await fixture.asRuntime((client) => applyChannelSubmit(client, submitPorts, {
      channel: accSort.context,
      proof: makeProof(accSort.context, '+79990010113'),
      idempotencyKey: sortSubmitKey,
      form: makeForm(fixture, catalog),
      draftId: sortDraft.draftId,
      attachmentIntentIds: [i1.intentId, i2.intentId],
    }));
    const sub2 = await fixture.asRuntime((client) => applyChannelSubmit(client, submitPorts, {
      channel: accSort.context,
      proof: makeProof(accSort.context, '+79990010113'),
      idempotencyKey: sortSubmitKey,
      form: makeForm(fixture, catalog),
      draftId: sortDraft.draftId,
      attachmentIntentIds: [i2.intentId, i1.intentId],
    }));
    expect(sub2.replayed).toBe(true);
    expect(sub2.receipt.publicNumber).toBe(sub1.receipt.publicNumber);

    // 4. HTTP routes: POST /intake-drafts, POST /file-intents (without consentId), POST /intake-drafts/:id/cancel.
    const httpAcc = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990010114',
      provider: 'TG',
      connectionId,
    });
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: filePorts.audit,
      journal: createTestRevocationJournal(),
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientFiles: createClientFilesHttpPort(fixture.runtime, filePorts),
      resolveChannelContext: () => httpAcc.context,
    };
    const callHttp = async (method: string, url: string, body: Record<string, unknown>, idempKey = randomUUID()) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]), {
        method,
        url,
        headers: {
          'x-channel-provider': httpAcc.context.provider,
          'x-channel-connection-id': httpAcc.context.connectionId,
          'x-channel-subject': httpAcc.context.subject,
          'x-channel-environment': httpAcc.context.environment,
          'idempotency-key': idempKey,
          'content-type': 'application/json',
        },
      });
      const resObj = {
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: '',
        setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
        end(chunk?: string | Buffer) { if (chunk !== undefined) { this.body += chunk.toString(); } },
      };
      await dispatchClientHttpRequest(
        deps,
        req as never,
        resObj as never,
      );
      const parsed = resObj.body ? JSON.parse(resObj.body) as { data?: Record<string, unknown> } : {};
      return { statusCode: resObj.statusCode, json: parsed.data ?? {} };
    };

    const httpDraftKey = randomUUID();
    const httpDraftRes = await callHttp('POST', '/api/v1/client/intake-drafts', {
      proof: makeProof(httpAcc.context, '+79990010114'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
    }, httpDraftKey);
    expect(httpDraftRes.statusCode).toBe(201);
    const httpDraftId = String(httpDraftRes.json['draftId']);

    const httpDraftReplayRes = await callHttp('POST', '/api/v1/client/intake-drafts', {
      proof: makeProof(httpAcc.context, '+79990010114'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
    }, httpDraftKey);
    expect(httpDraftReplayRes.statusCode).toBe(200);
    expect(httpDraftReplayRes.json['replayed']).toBe(true);
    expect(httpDraftReplayRes.json['draftId']).toBe(httpDraftId);

    const httpIntentKey = randomUUID();
    const httpIntentRes = await callHttp('POST', '/api/v1/client/file-intents', {
      draftId: httpDraftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
    }, httpIntentKey);
    expect(httpIntentRes.statusCode).toBe(201);
    expect(typeof httpIntentRes.json['intentId']).toBe('string');

    const httpIntentReplayRes = await callHttp('POST', '/api/v1/client/file-intents', {
      draftId: httpDraftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
    }, httpIntentKey);
    expect(httpIntentReplayRes.statusCode).toBe(200);
    expect(httpIntentReplayRes.json['replayed']).toBe(true);
    expect(httpIntentReplayRes.json['intentId']).toBe(httpIntentRes.json['intentId']);

    const httpCancelRes = await callHttp('POST', `/api/v1/client/intake-drafts/${httpDraftId}/cancel`, {});
    expect(httpCancelRes.statusCode).toBe(200);
    expect(httpCancelRes.json['cancelled']).toBe(true);
  });

  it('synchronously revokes OPEN drafts and cancels open client_file_intents on replaceNumber (G3) and recordReissueWithPool (B4) with audit and freed quota', async () => {
    const revJournal = new LocalDurableRevocationJournal();
    const revGate = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, revJournal, revGate);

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
      revocationJournal: revJournal,
      revocationGate: revGate,
    };

    // 1. G3: replaceNumberWithPool while draft.state = 'OPEN' with open client_file_intents.
    const g3Phone = '+79990010201';
    const g3Acc = await seedAccount(fixture, ring, keySlots, { phone: g3Phone, provider: 'TG', connectionId });
    const g3Draft = await openClientIntakeDraft(fixture.runtime, {
      ring,
      keySlots,
      gate: revGate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: g3Acc.context,
      proof: makeProof(g3Acc.context, g3Phone),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const g3Intent = await createClientFileIntent(fixture.runtime, { ring, gate: revGate, ledger }, {
      context: g3Acc.context,
      draftId: g3Draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 128,
      idempotencyKey: randomUUID(),
    });
    expect(g3Intent.state).toBe('REGISTERED');

    await replaceNumberWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'C', context: g3Acc.context },
      {
        expectedBindingVersion: 1,
        newClaim: { context: g3Acc.context, proof: makeProof(g3Acc.context, '+79990010202') },
        key: randomUUID(),
      },
    );

    const { rows: [g3DraftAfter] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.client_intake_draft WHERE id = $1::uuid`,
      [g3Draft.draftId],
    );
    expect(g3DraftAfter?.state).toBe('REVOKED');

    const { rows: [g3IntentAfter] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.client_file_intents WHERE id = $1::uuid`,
      [g3Intent.intentId],
    );
    expect(g3IntentAfter?.state).toBe('CANCELLED');

    const { rows: g3Audits } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_CLIENT_INTAKE_DRAFT_REVOKED'
          AND details->>'draftId' = $1`,
      [g3Draft.draftId],
    );
    expect(g3Audits.length).toBeGreaterThanOrEqual(1);

    // Quota freed: active open intents for this identity dropped to 0.
    const { rows: [g3ActiveIntents] } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.client_file_intents
        WHERE owner_identity_id = $1::uuid AND state IN ('REGISTERED','QUARANTINED','SANITIZING','READY')`,
      [g3Acc.identityId],
    );
    expect(Number(g3ActiveIntents?.count ?? -1)).toBe(0);

    // 2. B4: recordReissueWithPool while old holder has OPEN draft with open client_file_intents.
    const b4Phone = '+79990010203';
    const b4Acc = await seedAccount(fixture, ring, keySlots, { phone: b4Phone, provider: 'TG', connectionId });
    const b4ReqId = await createRequestWithEvent(fixture);

    const b4Draft = await openClientIntakeDraft(fixture.runtime, {
      ring,
      keySlots,
      gate: revGate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: b4Acc.context,
      proof: makeProof(b4Acc.context, b4Phone),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const b4Intent = await createClientFileIntent(fixture.runtime, { ring, gate: revGate, ledger }, {
      context: b4Acc.context,
      draftId: b4Draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 128,
      idempotencyKey: randomUUID(),
    });
    expect(b4Intent.state).toBe('REGISTERED');

    const newHolderCtx = makeContext();
    await recordReissueWithPool(
      fixture.runtime,
      contPorts,
      { kind: 'STAFF', staffId: fixture.staffId },
      {
        requestId: b4ReqId,
        newOwnerClaim: { context: newHolderCtx, proof: makeProof(newHolderCtx, b4Phone) },
        evidenceRef: randomUUID(),
        key: randomUUID(),
      },
    );

    const { rows: [b4DraftAfter] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.client_intake_draft WHERE id = $1::uuid`,
      [b4Draft.draftId],
    );
    expect(b4DraftAfter?.state).toBe('REVOKED');

    const { rows: [b4IntentAfter] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.client_file_intents WHERE id = $1::uuid`,
      [b4Intent.intentId],
    );
    expect(b4IntentAfter?.state).toBe('CANCELLED');

    const { rows: b4Audits } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_CLIENT_INTAKE_DRAFT_REVOKED'
          AND details->>'draftId' = $1`,
      [b4Draft.draftId],
    );
    expect(b4Audits.length).toBeGreaterThanOrEqual(1);
  });

  it('runs replaceNumber and continueHistory cleanly on 001-036 schema without 42P01 (P0-6)', async () => {
    const pre037 = await startP07Database({ stopBefore: '20261204000200_p07_client_files' });
    try {
      const preKeySlots = createMemoryKeySlots('SYNTHETIC');
      const preGate = new RevocationRuntimeGate();
      const preJournal = new LocalDurableRevocationJournal();
      await new RevocationReconciler().reconcile(pre037.runtime, preJournal, preGate);
      const preConnId = await seedChannelConnection(pre037, 'TG', 'SYNTHETIC');
      const preAcc = await seedAccount(pre037, ring, preKeySlots, {
        phone: '+79990010301',
        provider: 'TG',
        connectionId: preConnId,
      });

      await expect(pre037.asRuntime((tx) => revokeOpenIntakeDrafts(tx, preAcc.bindingId))).resolves.toBeUndefined();
    } finally {
      await pre037.close();
    }
  });
});
