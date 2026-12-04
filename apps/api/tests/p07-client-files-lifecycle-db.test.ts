/**
 * P07-04c · Client file lifecycle: per-identity quota (maxOwnerFiles / maxOwnerBytes),
 * PDF rejection freeing quota, image sanitization -> READY, partial ready + late bind
 * after draft.expires_at within intent.expires_at, Q04c-4 post-submit upload without
 * bumping requests.row_version, and 037 append-only / LIVE deletion guards.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelForm, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { openClientIntakeDraft } from '../src/files/client-files/draft.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit, type ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { writeAddress, writeAppliance, writeContact, writePreference } from '../src/requests/intake/store.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { createCatalog, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function makeProof(context: P07ChannelContext, phoneE164: string): P07ChannelProof {
  const issuedAt = new Date();
  const receivedAt = new Date(issuedAt.getTime() + 100);
  const validUntil = new Date(issuedAt.getTime() + 600_000);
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

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return value;
}

async function seedFullChannelRequest(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: ReturnType<typeof createMemoryKeySlots>,
  catalog: Awaited<ReturnType<typeof seedCatalog>>,
  owner: { readonly context: P07ChannelContext; readonly phone: string },
): Promise<{ readonly requestId: string; readonly publicNumber: string }> {
  const out = await fixture.asRuntime((client) => applyChannelSubmit(client, makeSubmitPorts(fixture, ring, keySlots), {
    channel: owner.context,
    proof: makeProof(owner.context, owner.phone),
    idempotencyKey: randomUUID(),
    form: makeForm(fixture, catalog),
  }));
  const { rows: [r] } = await fixture.migrator.query<{ id: string }>(
    `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
    [out.receipt.publicNumber],
  );
  return { requestId: must(r, 'request').id, publicNumber: out.receipt.publicNumber };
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
  return {
    districtId,
    categoryId,
    modelId: undefined as unknown as string,
    faultId,
    sourceEntryId: '',
    sourceVersionId: '',
  };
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
    appliance: { categoryId: catalog.categoryId, modelText: 'WM-1000' },
    fault: { faultIds: [catalog.faultId], description: 'Lifecycle test' },
    address: {
      districtId: catalog.districtId,
      street: 'ул. Садовая',
      building: '5',
      apartment: '2',
      accessNotes: 'Lifecycle test',
    },
    preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
    noCall: false,
    consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
  };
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
        tx, input.row.id, must(input.row.current_preference_revision_id, 'pref_rev'), 1, 'MESSENGER',
        input.timezone, undefined, undefined, input.form.preferredWindows,
      );
      await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addr_rev'), 1, input.form.address);
      await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'app_rev'), 1, input.form.appliance, input.form.fault);
    },
  };
}

p07DatabaseIntegration('P07-04c · client file lifecycle, quota, PDF rejection, late bind & 037 guards', () => {
  let fixture: P07Fixture;
  const ring = makeKeyring();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const storage = createTestClientFileStorage();
  const ledger = createTestClientFileLedger();
  const sanitizer = createTestClientFileSanitizer();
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

  const makePorts = (limits?: {
    maxOwnerFiles?: number;
    maxOwnerBytes?: number;
    draftTtlSeconds?: number;
    intentTtlSeconds?: number;
  }) => ({
    ring,
    keySlots,
    environment: 'SYNTHETIC',
    gate,
    audit: createHistoryAudit(fixture.runtime),
    activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    storage,
    ledger,
    sanitizer,
    quarantineBucket: 'q-bucket',
    sanitizedBucket: 's-bucket',
    ...(limits ? { limits } : {}),
  });

  it('enforces per-identity maxOwnerFiles/maxOwnerBytes QUOTA (429) and frees quota when PDF is REJECTED at publish', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020001',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts({ maxOwnerFiles: 2, maxOwnerBytes: 2048 });
    const draft = await openClientIntakeDraft(fixture.runtime, ports, {
      context: owner.context,
      proof: makeProof(owner.context, '+79990020001'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    // Register 1st intent (PDF, 1024 bytes) + upload to quarantine.
    const pdfIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'application/pdf',
      declaredBytes: 1024,
      idempotencyKey: randomUUID(),
    });
    expect(pdfIntent.state).toBe('REGISTERED');
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: pdfIntent.intentId,
      rawBytes: Buffer.alloc(1024, 0x25),
    });

    // Exceeding maxOwnerBytes (1024 + 1025 > 2048) -> QUOTA (429).
    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 1025,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'QUOTA', status: 429 });

    // Register 2nd intent (1024 bytes) -> hits maxOwnerFiles = 2.
    await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 1024,
      idempotencyKey: randomUUID(),
    });

    // 3rd intent -> QUOTA (429) on maxOwnerFiles.
    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 100,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'QUOTA', status: 429 });

    // Publish PDF -> REJECTED, freeing both file count and byte quota.
    const pdfPub = await processAndPublishClientFile(fixture.runtime, ports, pdfIntent.intentId);
    expect(pdfPub.state).toBe('REJECTED');
    expect(pdfPub.fileId).toBeNull();

    // Now registering a 1024-byte image succeeds.
    const imgIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 1024,
      idempotencyKey: randomUUID(),
    });
    expect(imgIntent.state).toBe('REGISTERED');
  });

  it('supports partial ready on submitChannel, late post-submit bind after draft.expires_at within intent.expires_at, and blocks EXPIRED', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020002',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts({ draftTtlSeconds: 5, intentTtlSeconds: 86400 });
    const draft = await openClientIntakeDraft(fixture.runtime, ports, {
      context: owner.context,
      proof: makeProof(owner.context, '+79990020002'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    // File 1: READY before submitChannel.
    const readyIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 256,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: readyIntent.intentId,
      rawBytes: Buffer.alloc(256, 0xaa),
    });
    const readyPub = await processAndPublishClientFile(fixture.runtime, ports, readyIntent.intentId);
    expect(readyPub.state).toBe('READY');
    expect(readyPub.fileId).toBeTruthy();

    // File 2: QUARANTINED at submitChannel time (still sanitizing).
    const lateIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/webp',
      declaredBytes: 300,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: lateIntent.intentId,
      rawBytes: Buffer.alloc(300, 0xbb),
    });

    // File 3: QUARANTINED at submitChannel time, will expire past intent.expires_at (24h).
    const expiredIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 200,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: expiredIntent.intentId,
      rawBytes: Buffer.alloc(200, 0xcc),
    });

    const submitRes = await fixture.asRuntime((c) => applyChannelSubmit(c, makeSubmitPorts(fixture, ring, keySlots), {
      channel: owner.context,
      proof: makeProof(owner.context, '+79990020002'),
      idempotencyKey: randomUUID(),
      form: makeForm(fixture, catalog),
      draftId: draft.draftId,
      attachmentIntentIds: [readyIntent.intentId, lateIntent.intentId, expiredIntent.intentId],
    }));

    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
      [submitRes.receipt.publicNumber],
    );
    const requestId = must(reqRow, 'reqRow').id;

    // Only File 1 is attached immediately.
    const { rows: attachedNow } = await fixture.migrator.query<{ file_id: string }>(
      `SELECT file_id FROM foundation.request_client_files WHERE request_id = $1::uuid AND state = 'LIVE'`,
      [requestId],
    );
    expect(attachedNow.map((r) => r.file_id)).toEqual([readyPub.fileId]);

    // Expire draft.expires_at in the past, while lateIntent.expires_at is still in the future -> late bind MUST succeed.
    await new Promise((r) => setTimeout(r, 5100));
    const latePub = await processAndPublishClientFile(fixture.runtime, ports, lateIntent.intentId);
    expect(latePub.state).toBe('READY');
    expect(latePub.attachedRequestId).toBe(requestId);

    // Expire expiredIntent.expires_at -> processAndPublishClientFile returns EXPIRED and does NOT attach.
    const shortPorts = makePorts({ intentTtlSeconds: 1 });
    const shortDraft = await openClientIntakeDraft(fixture.runtime, shortPorts, {
      context: owner.context,
      proof: makeProof(owner.context, '+79990020002'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const shortExpIntent = await createClientFileIntent(fixture.runtime, shortPorts, {
      context: owner.context,
      draftId: shortDraft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 200,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, shortPorts, {
      context: owner.context,
      intentId: shortExpIntent.intentId,
      rawBytes: Buffer.alloc(200, 0xcc),
    });
    await new Promise((r) => setTimeout(r, 1100));
    const expPub = await processAndPublishClientFile(fixture.runtime, shortPorts, shortExpIntent.intentId);
    expect(expPub.state).toBe('EXPIRED');
    expect(expPub.attachedRequestId).toBeNull();
  });

  it('blocks late bind on revoked manageAllowed, revoked owner_consent_id, and closed request', async () => {
    const ports = makePorts();
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    // 1. Revoked manageAllowed blocks group member's late bind.
    const ownerA = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020003',
      provider: 'TG',
      connectionId,
    });
    const memberB = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020004',
      provider: 'TG',
      connectionId,
    });
    const issued = await inviteToGroup(fixture.runtime, invPorts, {
      context: ownerA.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79990020004',
      idempotencyKey: randomUUID(),
    });
    if (!issued.replayed) {
      await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: memberB.context, proof: makeProof(memberB.context, '+79990020004') },
        token: issued.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      });
    }
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...ownerA,
      phone: '+79990020003',
    });

    const visBefore = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, ownerA.context));
    await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: ownerA.context,
      ifMatch: visBefore.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: false,
      },
    });

    const histB = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: memberB.context, cursor: null, limit: 20 }));
    const handleB = must(histB.items[0], 'histB[0]').requestHandle;
    const grpIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: memberB.context,
      targetRequestHandle: handleB,
      declaredMime: 'image/jpeg',
      declaredBytes: 128,
      consentId: memberB.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: memberB.context,
      intentId: grpIntent.intentId,
      rawBytes: Buffer.alloc(128, 0x11),
    });

    // Revoke manageAllowed before publish/bind.
    const visMid = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, ownerA.context));
    await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: ownerA.context,
      ifMatch: visMid.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: false,
      },
    });
    const grpPub = await processAndPublishClientFile(fixture.runtime, ports, grpIntent.intentId);
    expect(grpPub.state).toBe('READY');
    expect(grpPub.attachedRequestId).toBeNull();

    // 2. Revoked owner_consent_id blocks late bind.
    const histA = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: ownerA.context, cursor: null, limit: 20 }));
    const handleA = must(histA.items[0], 'histA[0]').requestHandle;
    const consentIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: ownerA.context,
      targetRequestHandle: handleA,
      declaredMime: 'image/jpeg',
      declaredBytes: 128,
      consentId: ownerA.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: ownerA.context,
      intentId: consentIntent.intentId,
      rawBytes: Buffer.alloc(128, 0x22),
    });
    await fixture.migrator.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, supersedes_id, evidence_ref)
      SELECT $1::uuid, $2::uuid, document_id, document_version_id, purpose, 'REVOKED', legal_basis, source, id, $4::uuid
        FROM foundation.consent_records WHERE id = $3::uuid`,
    [randomUUID(), ownerA.endpointId, ownerA.requestProcessingConsentId, randomUUID()]);
    const consentPub = await processAndPublishClientFile(fixture.runtime, ports, consentIntent.intentId);
    expect(consentPub.state).toBe('READY');
    expect(consentPub.attachedRequestId).toBeNull();

    // 3. Closed request blocks late bind.
    const ownerC = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020005',
      provider: 'TG',
      connectionId,
    });
    const { requestId: reqC } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...ownerC,
      phone: '+79990020005',
    });
    const histC = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: ownerC.context, cursor: null, limit: 20 }));
    const handleC = must(histC.items[0], 'reqItemC').requestHandle;
    const closedIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: ownerC.context,
      targetRequestHandle: handleC,
      declaredMime: 'image/png',
      declaredBytes: 128,
      consentId: ownerC.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: ownerC.context,
      intentId: closedIntent.intentId,
      rawBytes: Buffer.alloc(128, 0x33),
    });
    await fixture.asRuntime(async (tx) => {
      const { rows: [reqRow] } = await tx.query<{
        id: string;
        public_number: string;
        customer_id: string;
        city_id: string;
        intake_city_version_id: string;
        intake_policy_revision_id: string;
        workflow_package_id: string;
        type: string;
        status: string;
        row_version: number;
      }>(
        `UPDATE foundation.requests SET status = 'CLOSED', row_version = row_version + 1 WHERE id = $1::uuid
         RETURNING id, public_number::text, customer_id, city_id, intake_city_version_id, intake_policy_revision_id, workflow_package_id, type, status, row_version`,
        [reqC],
      );
      const checkedReq = must(reqRow, 'reqRow');
      await writeEffect(tx, ring, {
        ...checkedReq,
        public_number: checkedReq.public_number,
        type: checkedReq.type as 'REPAIR',
        status: 'CLOSED',
        current_contact_revision_id: null,
        current_preference_revision_id: null,
        current_address_revision_id: null,
        current_appliance_revision_id: null,
        current_assessment_id: null,
      }, {
        actor: { kind: 'STAFF', id: fixture.staffId },
        command: 'ReadyForDispatch',
        key: randomUUID(),
        target: reqC,
        match: String(checkedReq.row_version - 1),
        body: {},
      }, randomUUID(), randomUUID());
    });
    const closedPub = await processAndPublishClientFile(fixture.runtime, ports, closedIntent.intentId);
    expect(closedPub.state).toBe('READY');
    expect(closedPub.attachedRequestId).toBeNull();
  });

  it('supports Q04c-4 post-submit upload without bumping requests.row_version and enforces 037 append-only/LIVE deletion guards', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020006',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts();
    const { requestId } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990020006',
    });

    const { rows: [beforeReq] } = await fixture.migrator.query<{ row_version: number }>(
      `SELECT row_version FROM foundation.requests WHERE id = $1::uuid`,
      [requestId],
    );

    const hist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const handle = must(hist.items[0], 'hist[0]').requestHandle;
    const intent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/jpeg',
      declaredBytes: 256,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent.intentId,
      rawBytes: Buffer.alloc(256, 0x44),
    });
    const pub = await processAndPublishClientFile(fixture.runtime, ports, intent.intentId);
    expect(pub.state).toBe('READY');
    expect(pub.attachedRequestId).toBe(requestId);

    const { rows: [afterReq] } = await fixture.migrator.query<{ row_version: number }>(
      `SELECT row_version FROM foundation.requests WHERE id = $1::uuid`,
      [requestId],
    );
    expect(afterReq?.row_version).toBe(beforeReq?.row_version);

    // 037 guard: cannot transition client_file_privacy_controls to PENDING_LEDGER while request_client_files is LIVE.
    await expect(fixture.migrator.query(
      `UPDATE foundation.client_file_privacy_controls SET delete_state = 'PENDING_LEDGER', delete_event_id = $2::uuid WHERE intent_id = $1::uuid`,
      [intent.intentId, randomUUID()],
    )).rejects.toThrow();

    // 037 append-only guard: cannot DELETE or UPDATE protected columns on client_file_publications / request_client_files.
    await expect(fixture.migrator.query(
      `UPDATE foundation.client_file_publications SET mime = 'image/png' WHERE file_id = $1::uuid`,
      [pub.fileId],
    )).rejects.toThrow();
    await expect(fixture.migrator.query(
      `DELETE FROM foundation.request_client_files WHERE file_id = $1::uuid`,
      [pub.fileId],
    )).rejects.toThrow();
  });

  it('rejects createClientFileIntent without REQUEST_PROCESSING, on manageAllowed=false (403), with foreign consentId, and on MANAGER_ENTERED_UNVERIFIED request (404)', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020010',
      provider: 'TG',
      connectionId,
    });
    const otherMember = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020011',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts();
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990020010',
    });

    // Form group with otherMember.
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const issued = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79990020011',
      idempotencyKey: randomUUID(),
    });
    if (!issued.replayed) {
      await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: otherMember.context, proof: makeProof(otherMember.context, '+79990020011') },
        token: issued.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      });
    }

    const ownerHist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const ownerHandle = must(ownerHist.items[0], 'ownerHist[0]').requestHandle;

    const memberHist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: otherMember.context, cursor: null, limit: 20 }));
    const memberHandle = must(memberHist.items[0], 'memberHist[0]').requestHandle;

    // 1. Missing consentId and documentVersionId/evidenceRef -> CONSENT_REQUIRED.
    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: ownerHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });

    // 2. Foreign consentId (belonging to otherMember) -> CONSENT_REQUIRED.
    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: ownerHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: otherMember.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });

    // 3. manageAllowed = false for group member -> stale pre-change handle returns 404 NOT_FOUND, fresh handle returns 403 FORBIDDEN.
    const vis = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, ports.audit, ring, gate, journal, {
      context: owner.context,
      ifMatch: vis.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: false,
      },
    });
    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: otherMember.context,
      targetRequestHandle: memberHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: otherMember.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const freshMemberHist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: otherMember.context, cursor: null, limit: 20 }));
    const freshMemberHandle = must(freshMemberHist.items[0], 'freshMemberHist[0]').requestHandle;

    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: otherMember.context,
      targetRequestHandle: freshMemberHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: otherMember.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Unconfirmed/unattested request (no CLIENT_CONFIRMED attestation) -> 404 NOT_FOUND.
    const { sealClientHandle } = await import('../src/requests/crypto/client-handle.js');
    const unattestedReqId = randomUUID();
    const unattestedHandle = sealClientHandle(ring, {
      requestId: unattestedReqId,
      ownerIdentityId: owner.identityId,
      accessEpoch: '1',
    }, {
      readerIdentityId: owner.identityId,
      readerEndpointId: owner.endpointId,
      purpose: 'CARD_READ',
    });
    await expect(createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: unattestedHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // 5. Pre-submit draft / quarantine without request -> MANAGER -> NOT_FOUND (not visible via staff or request_client_files).
    const preDraft = await openClientIntakeDraft(fixture.runtime, ports, {
      context: owner.context,
      proof: makeProof(owner.context, '+79990020010'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const preIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: preDraft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 64,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: preIntent.intentId,
      rawBytes: Buffer.alloc(64, 0x5a),
    });
    const { rows: preAttached } = await fixture.migrator.query<{ file_id: string }>(
      `SELECT file_id FROM foundation.request_client_files WHERE intent_id = $1::uuid`,
      [preIntent.intentId],
    );
    expect(preAttached).toHaveLength(0);
    const { authorizeClientFileMetadata } = await import('../src/files/client-files/access.js');
    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: ownerHandle,
      fileId: preIntent.intentId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('R2-P0-2: expires post-submit QUARANTINED intent at processAndPublishClientFile without TypeError', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020012',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts({ intentTtlSeconds: 1 });
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990020012',
    });
    const hist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const requestHandle = must(hist.items[0], 'hist[0]').requestHandle;

    const intent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: requestHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent.intentId,
      rawBytes: Buffer.alloc(64, 0x3a),
    });

    await new Promise((resolve) => setTimeout(resolve, 1100));

    const out = await processAndPublishClientFile(fixture.runtime, ports, intent.intentId);
    expect(out).toEqual({ state: 'EXPIRED', fileId: null, attachedRequestId: null });
  });

  it('R2-P1-5: rejects direct runtime INSERT with state=READY and mismatched client_file_publications_insert_guard', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020013',
      provider: 'TG',
      connectionId,
    });
    const other = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990020014',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts();
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990020013',
    });
    const hist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const requestHandle = must(hist.items[0], 'hist[0]').requestHandle;

    const intent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: requestHandle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent.intentId,
      rawBytes: Buffer.alloc(64, 0x4b),
    });
    const pub = await processAndPublishClientFile(fixture.runtime, ports, intent.intentId);
    expect(pub.state).toBe('READY');
    const fileId = must(pub.fileId, 'pub.fileId');

    const { rows: [sanRow] } = await fixture.migrator.query<{
      sanitized_id: string;
      mime: string;
      byte_size: string;
      sha256: Buffer;
    }>(
      `SELECT sanitized_id, mime, byte_size::text, sha256
       FROM foundation.client_file_publications
       WHERE file_id = $1::uuid`,
      [fileId],
    );
    const san = must(sanRow, 'sanRow');

    // 1. fixlevelup_runtime cannot directly INSERT client_file_intents with state = 'READY' (42501 column privilege refusal).
    await expect(fixture.runtime.query(
      `INSERT INTO foundation.client_file_intents
         (id, request_id, owner_identity_id, owner_endpoint_id, owner_binding_id, owner_consent_id,
          idempotency_key_digest, fingerprint_key_id, fingerprint, declared_mime, declared_bytes, state, expires_at)
       VALUES ($1::uuid, NULL, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
               $6::bytea, 'k1', $7::bytea, 'image/jpeg', 64, 'READY', clock_timestamp() + interval '5 minutes')`,
      [
        randomUUID(),
        owner.identityId,
        owner.endpointId,
        owner.bindingId,
        owner.requestProcessingConsentId,
        createHash('sha256').update(randomUUID()).digest(),
        createHash('sha256').update(randomUUID()).digest(),
      ],
    )).rejects.toMatchObject({ code: '42501' });

    // 2. client_file_publications_insert_guard rejects (23514) mismatched sanitized_id, owner_identity_id,
    //    owner_consent_id, mime, byte_size, or sha256 against a READY intent + READY sanitized pair.
    const insertPublication = (overrides: {
      sanitizedId?: string;
      ownerIdentityId?: string;
      ownerConsentId?: string;
      mime?: string;
      byteSize?: string;
      sha256?: Buffer;
    }) => fixture.migrator.query(
      `INSERT INTO foundation.client_file_publications
         (file_id, intent_id, sanitized_id, owner_identity_id, owner_consent_id, mime, byte_size, sha256)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::bigint, $8::bytea)`,
      [
        randomUUID(),
        intent.intentId,
        overrides.sanitizedId ?? san.sanitized_id,
        overrides.ownerIdentityId ?? owner.identityId,
        overrides.ownerConsentId ?? owner.requestProcessingConsentId,
        overrides.mime ?? san.mime,
        overrides.byteSize ?? san.byte_size,
        overrides.sha256 ?? san.sha256,
      ],
    );

    await expect(insertPublication({ sanitizedId: randomUUID() })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPublication({ ownerIdentityId: other.identityId })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPublication({ ownerConsentId: other.requestProcessingConsentId })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPublication({ mime: 'image/png' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPublication({ byteSize: String(Number(san.byte_size) + 1) })).rejects.toMatchObject({ code: '23514' });
    await expect(insertPublication({ sha256: createHash('sha256').update('mismatch').digest() })).rejects.toMatchObject({ code: '23514' });
  });
});
