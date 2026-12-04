/**
 * P07-04c · C-branch retention scheduler (`runClientFileRetentionPass`),
 * `assertReviewed037Profile`, and `verifyAndRestore037Cutover` fail-closed
 * ledger verification, post-snapshot deletion reconciliation, CLIENT_FILE
 * FENCE_RESTORED revocations, and EPOCH_DRAINED prior-epoch grant draining.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import {
  admitClientFileRead,
  authorizeClientFileMetadata,
  claimClientFileRead,
} from '../src/files/client-files/access.js';
import { detachClientRequestFile } from '../src/files/client-files/detach.js';
import { openClientIntakeDraft } from '../src/files/client-files/draft.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import { runClientFileRetentionPass } from '../src/files/client-files/retention.js';
import {
  assertReviewed037Profile,
  P07_037_HEAD,
  P07_037_RESTORE_PROFILE,
  verifyAndRestore037Cutover,
} from '../src/files/file-restore/p07-client-restore.js';
import { readClientCard } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { createClientFilesHttpPort } from '../src/files/client-files/index.js';
import { LocalDurableRevocationJournal, type RevocationJournalPort } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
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
  const out = await fixture.asRuntime((client) => applyChannelSubmit(client, {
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
    channel: owner.context,
    proof: makeProof(owner.context, owner.phone),
    idempotencyKey: randomUUID(),
    form: {
      appliance: { categoryId: catalog.categoryId, modelText: 'WM-1000' },
      fault: { faultIds: [catalog.faultId], description: 'Restore test' },
      address: { districtId: catalog.districtId, street: 'ул. Ленина', building: '10', apartment: '5', accessNotes: 'Restore test' },
      preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
      noCall: false,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
    },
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

p07DatabaseIntegration('P07-04c · retention pass, 037 profile & restore cutover', () => {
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

  const makePorts = (overrides?: {
    ledger?: ReturnType<typeof createTestClientFileLedger>;
    gate?: RevocationRuntimeGate;
    journal?: RevocationJournalPort;
    limits?: { intentTtlSeconds?: number };
  }) => ({
    ring,
    keySlots,
    environment: 'SYNTHETIC',
    gate: overrides?.gate ?? gate,
    audit: createHistoryAudit(fixture.runtime),
    journal: overrides?.journal ?? createTestRevocationJournal(),
    activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    storage,
    ledger: overrides?.ledger ?? ledger,
    sanitizer,
    quarantineBucket: 'q-bucket',
    sanitizedBucket: 's-bucket',
    ...(overrides?.limits ? { limits: overrides.limits } : {}),
  });

  it('runs C-branch retention pass: deletes expired, cancelled, and detached files into CONFIRMED_ABSENT/ERASED while preserving <24h unattached & LIVE files', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040001',
      provider: 'TG',
      connectionId,
    });
    const ports = makePorts();
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990040001',
    });
    const histInit = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const handle = must(histInit.items[0], 'histInit[0]').requestHandle;

    // 1. LIVE attached file — must be preserved.
    const liveIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: liveIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x01),
    });
    await processAndPublishClientFile(fixture.runtime, ports, liveIntent.intentId);

    // 2. Fresh (<24h) unattached draft file — must be preserved.
    const draft = await openClientIntakeDraft(fixture.runtime, ports, {
      context: owner.context,
      proof: makeProof(owner.context, '+79990040001'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const freshIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 32,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: freshIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x02),
    });
    await processAndPublishClientFile(fixture.runtime, ports, freshIntent.intentId);

    // 3. Expired unattached file — must be deleted -> CONFIRMED_ABSENT.
    const expPorts = makePorts({ limits: { intentTtlSeconds: 1 } });
    const expIntent = await createClientFileIntent(fixture.runtime, expPorts, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 32,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, expPorts, {
      context: owner.context,
      intentId: expIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x03),
    });
    await processAndPublishClientFile(fixture.runtime, expPorts, expIntent.intentId);
    await new Promise((r) => setTimeout(r, 1100));

    // 4. Cancelled intent — must be deleted -> CONFIRMED_ABSENT.
    const cancelIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/webp',
      declaredBytes: 32,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: cancelIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x04),
    });
    await fixture.migrator.query(
      `UPDATE foundation.client_file_intents SET state = 'CANCELLED', closed_at = clock_timestamp() WHERE id = $1::uuid`,
      [cancelIntent.intentId],
    );

    // 5. Detached attached file — must be deleted -> CONFIRMED_ABSENT and request_client_files -> ERASED.
    const detIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: detIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x05),
    });
    const detPub = await processAndPublishClientFile(fixture.runtime, ports, detIntent.intentId);
    const card = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
    }, { context: owner.context, requestHandle: handle }));
    await detachClientRequestFile(fixture.runtime, { ring, gate, journal: new LocalDurableRevocationJournal() }, {
      context: owner.context,
      requestHandle: handle,
      fileId: must(detPub.fileId, 'detPub.fileId'),
      ifMatch: card.etag,
      idempotencyKey: randomUUID(),
    });

    const report = await runClientFileRetentionPass(fixture.runtime, ports, 100);
    expect(report.processedIntents).toBe(3);
    expect(report.deletedObjects).toBeGreaterThanOrEqual(5);

    const { rows: states } = await fixture.migrator.query<{ intent_id: string; delete_state: string }>(
      `SELECT intent_id, delete_state FROM foundation.client_file_privacy_controls WHERE intent_id = ANY($1::uuid[])`,
      [[liveIntent.intentId, freshIntent.intentId, expIntent.intentId, cancelIntent.intentId, detIntent.intentId]],
    );
    const byId = new Map(states.map((r) => [r.intent_id, r.delete_state]));
    expect(byId.get(liveIntent.intentId)).toBe('OPEN');
    expect(byId.get(freshIntent.intentId)).toBe('OPEN');
    expect(byId.get(expIntent.intentId)).toBe('CONFIRMED_ABSENT');
    expect(byId.get(cancelIntent.intentId)).toBe('CONFIRMED_ABSENT');
    expect(byId.get(detIntent.intentId)).toBe('CONFIRMED_ABSENT');

    const { rows: [detRcf] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.request_client_files WHERE intent_id = $1::uuid`,
      [detIntent.intentId],
    );
    expect(detRcf?.state).toBe('ERASED');
  });

  it('validates assertReviewed037Profile and fails closed (503 DEPENDENCY_UNAVAILABLE) on unattested or gapped ledger', async () => {
    expect(assertReviewed037Profile(P07_037_HEAD)).toBe(P07_037_RESTORE_PROFILE);
    expect(() => assertReviewed037Profile('20261204000100_p07_unreviewed')).toThrow(/Unreviewed 037 schema profile/);

    const restoreGate = new RevocationRuntimeGate();
    const journal = createTestRevocationJournal();

    // Unattested ledger -> 503 DEPENDENCY_UNAVAILABLE and gate stays closed.
    const unattestedLedger = createTestClientFileLedger();
    unattestedLedger.attestedAfterRestore = false;
    await expect(verifyAndRestore037Cutover(fixture.runtime, {
      ledger: unattestedLedger,
      storage,
      journal,
      gate: restoreGate,
      currentRuntimeEpoch: 2,
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', status: 503 });

    // Gapped ledger -> 503 DEPENDENCY_UNAVAILABLE.
    const gappedLedger = createTestClientFileLedger();
    gappedLedger.continuous = false;
    await expect(verifyAndRestore037Cutover(fixture.runtime, {
      ledger: gappedLedger,
      storage,
      journal,
      gate: restoreGate,
      currentRuntimeEpoch: 2,
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', status: 503 });
  });

  it('applies post-snapshot ledger deletions, CLIENT_FILE FENCE_RESTORED revocations, and EPOCH_DRAINED prior-epoch grants before opening reads', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040002',
      provider: 'TG',
      connectionId,
    });
    const restoreLedger = createTestClientFileLedger();
    const restoreJournal = createTestRevocationJournal();
    const ports = makePorts({ ledger: restoreLedger, journal: restoreJournal });
    const { requestId } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990040002',
    });
    const histInit = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const handle = must(histInit.items[0], 'histInit[0]').requestHandle;

    // 1. Create a prior-epoch active grant (runtime_epoch = 1).
    const activeIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: activeIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x0a),
    });
    const activePub = await processAndPublishClientFile(fixture.runtime, ports, activeIntent.intentId);
    const priorGrant = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: must(activePub.fileId, 'activePub.fileId'),
    });

    // 2. Simulate post-snapshot deletion in LEDGERED state whose object still exists in storage.
    const postIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: postIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x0b),
    });
    const postPub = await processAndPublishClientFile(fixture.runtime, ports, postIntent.intentId);
    await fixture.migrator.query(
      `UPDATE foundation.request_client_files SET state = 'DETACHED', detached_at = clock_timestamp() WHERE intent_id = $1::uuid`,
      [postIntent.intentId],
    );
    const eventId = randomUUID();
    const { rows: [sanRow] } = await fixture.migrator.query<{ id: string; storage_bucket: string; object_key: string }>(
      `SELECT id, storage_bucket, object_key FROM foundation.client_file_sanitized WHERE intent_id = $1::uuid`,
      [postIntent.intentId],
    );
    const checkedSan = must(sanRow, 'sanRow');
    const appended = await restoreLedger.appendDeletionEvent({
      eventId,
      intentId: postIntent.intentId,
      items: [{ attemptKind: 'SANITIZED', attemptId: checkedSan.id, objectKey: checkedSan.object_key }],
    });
    await fixture.migrator.query(`
      UPDATE foundation.client_file_privacy_controls
         SET delete_state = 'PENDING_LEDGER', delete_event_id = $2::uuid, ledger_seq = $3, ledger_hash = $4
       WHERE intent_id = $1::uuid`,
    [postIntent.intentId, eventId, appended.seq, appended.hash]);
    await fixture.migrator.query(`
      INSERT INTO foundation.client_file_delete_items
        (event_id, intent_id, attempt_kind, attempt_id, storage_bucket, object_key, write_proof)
      VALUES ($1::uuid, $2::uuid, 'SANITIZED', $3::uuid, $4, $5, 'VERIFIED_SETTLED')`,
    [eventId, postIntent.intentId, checkedSan.id, checkedSan.storage_bucket, checkedSan.object_key]);

    // 3. Simulate a COMMITTED CLIENT_FILE revocation in journal not yet applied in DB.
    const fencedCorrId = randomUUID();
    await restoreJournal.prepare({
      correlationId: fencedCorrId,
      scopeKind: 'CLIENT_FILE',
      scopeId: must(postPub.fileId, 'postPub.fileId'),
      auxRequestId: requestId,
      fenceKind: 'FILE_DETACHED',
      fenceValue: 'DETACHED',
    });
    await restoreJournal.commit(fencedCorrId, fencedCorrId);

    // 4. Run verifyAndRestore037Cutover with currentRuntimeEpoch = 2.
    const freshGate = new RevocationRuntimeGate();
    const restoreReport = await verifyAndRestore037Cutover(fixture.runtime, {
      ledger: restoreLedger,
      storage,
      journal: restoreJournal,
      gate: freshGate,
      currentRuntimeEpoch: 2,
    });
    expect(restoreReport.profile).toBe(P07_037_RESTORE_PROFILE);
    expect(restoreReport.head).toBe(P07_037_HEAD);
    expect(restoreReport.reconciledDeletions).toBeGreaterThanOrEqual(1);
    expect(restoreReport.drainedGrants).toBeGreaterThanOrEqual(1);

    // Verify post-snapshot deletion finished: CONFIRMED_ABSENT, ERASED, object removed from storage.
    const { rows: [postPc] } = await fixture.migrator.query<{ delete_state: string }>(
      `SELECT delete_state FROM foundation.client_file_privacy_controls WHERE intent_id = $1::uuid`,
      [postIntent.intentId],
    );
    expect(postPc?.delete_state).toBe('CONFIRMED_ABSENT');
    expect(await storage.objectExists(checkedSan.storage_bucket, checkedSan.object_key)).toBe(false);

    // Verify prior-epoch grant was drained with EPOCH_DRAINED.
    const { rows: [grantRow] } = await fixture.migrator.query<{ settle_reason: string | null }>(
      `SELECT settle_reason FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid`,
      [priorGrant.claimId],
    );
    expect(grantRow?.settle_reason).toBe('EPOCH_DRAINED');

    // Verify CLIENT_FILE FENCE_RESTORED revocation was recorded in restore_fence_applied.
    const { rows: [fenceRow] } = await fixture.migrator.query<{ fence_value: string }>(
      `SELECT fence_value FROM foundation.restore_fence_applied WHERE correlation_id = $1::uuid`,
      [fencedCorrId],
    );
    expect(fenceRow?.fence_value).toBe('DETACHED');
  });

  it('reconciles external ledger deletions on OPEN snapshot, enforces CLIENT_FILE UNRESOLVED, and fails closed (503) on unattested ledger in retention', async () => {
    await new RevocationReconciler().reconcile(fixture.runtime, createTestRevocationJournal(), gate);
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040003',
      provider: 'TG',
      connectionId,
    });
    const extLedger = createTestClientFileLedger();
    const extJournal = createTestRevocationJournal();
    const ports = makePorts({ ledger: extLedger, journal: extJournal });
    const { requestId } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990040003',
    });
    const histInit = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const handle = must(histInit.items[0], 'histInit[0]').requestHandle;

    // 1. Unattached intent with delete_state = 'OPEN' in DB snapshot, but deletion event present in external ledger.
    const extIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: extIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x55),
    });
    const { rows: [attRow] } = await fixture.migrator.query<{ id: string; storage_bucket: string; object_key: string }>(
      `SELECT id, storage_bucket, object_key FROM foundation.client_file_attempts WHERE intent_id = $1::uuid`,
      [extIntent.intentId],
    );
    const checkedAtt = must(attRow, 'attRow');
    await extLedger.appendDeletionEvent({
      eventId: randomUUID(),
      intentId: extIntent.intentId,
      items: [{ attemptKind: 'RAW', attemptId: checkedAtt.id, objectKey: checkedAtt.object_key }],
    });

    // 2. Live file + active claim, then mark CLIENT_FILE UNRESOLVED in restore_unresolved_scopes.
    const liveIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: liveIntent.intentId,
      rawBytes: Buffer.alloc(32, 0x66),
    });
    const livePub = await processAndPublishClientFile(fixture.runtime, ports, liveIntent.intentId);
    const liveFileId = must(livePub.fileId, 'livePub.fileId');

    // Run cutover first so external ledger deletion is reconciled on the OPEN snapshot.
    const freshGate = new RevocationRuntimeGate();
    await verifyAndRestore037Cutover(fixture.runtime, {
      ledger: extLedger,
      storage,
      journal: extJournal,
      gate: freshGate,
      currentRuntimeEpoch: 2,
    });
    const { rows: [extPc] } = await fixture.migrator.query<{ delete_state: string }>(
      `SELECT delete_state FROM foundation.client_file_privacy_controls WHERE intent_id = $1::uuid`,
      [extIntent.intentId],
    );
    expect(extPc?.delete_state).toBe('CONFIRMED_ABSENT');
    expect(await storage.objectExists(checkedAtt.storage_bucket, checkedAtt.object_key)).toBe(false);

    // Issue claim in epoch 2 before inserting CLIENT_FILE UNRESOLVED scope.
    const liveClaim = await claimClientFileRead(fixture.runtime, { ...ports, gate: freshGate, runtimeEpoch: () => 2 }, {
      context: owner.context,
      requestHandle: handle,
      fileId: liveFileId,
    });

    // Insert CLIENT_FILE UNRESOLVED scope for liveFileId.
    await fixture.migrator.query(`
      INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, aux_request_id, correlation_id)
      VALUES ('CLIENT_FILE', $1::uuid, $2::uuid, $3::uuid)
      ON CONFLICT DO NOTHING`,
    [liveFileId, requestId, randomUUID()]);

    const card = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate: freshGate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, { ...ports, gate: freshGate }),
    }, { context: owner.context, requestHandle: handle }));
    expect((card.projection.files ?? []).some((f) => f.id === liveFileId)).toBe(false);

    await expect(authorizeClientFileMetadata(fixture.runtime, { ...ports, gate: freshGate }, {
      context: owner.context,
      requestHandle: handle,
      fileId: liveFileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(claimClientFileRead(fixture.runtime, { ...ports, gate: freshGate }, {
      context: owner.context,
      requestHandle: handle,
      fileId: liveFileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(detachClientRequestFile(fixture.runtime, { ring, gate: freshGate, journal: new LocalDurableRevocationJournal() }, {
      context: owner.context,
      requestHandle: handle,
      fileId: liveFileId,
      ifMatch: card.etag,
      idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(admitClientFileRead(fixture.runtime, { ...ports, gate: freshGate, runtimeEpoch: () => 2 }, {
      context: owner.context,
      requestHandle: handle,
      fileId: liveFileId,
      claimId: liveClaim.claimId,
      claimSecret: liveClaim.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });

    // Unattested ledger -> 503 DEPENDENCY_UNAVAILABLE on runClientFileRetentionPass.
    extLedger.attestedAfterRestore = false;
    await expect(runClientFileRetentionPass(fixture.runtime, { storage, ledger: extLedger }, 10))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', status: 503 });

    // Clean up unresolved scope & restore gate for subsequent tests if any.
    await fixture.migrator.query(
      `DELETE FROM foundation.restore_unresolved_scopes WHERE scope_kind = 'CLIENT_FILE' AND scope_id = $1::uuid`,
      [liveFileId],
    );
  });

  it('reconciles snapshot with LIVE file + OPEN delete_state when detached in RevocationJournal and deleted in ClientFileLedger', async () => {
    await new RevocationReconciler().reconcile(fixture.runtime, createTestRevocationJournal(), gate);
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040004',
      provider: 'TG',
      connectionId,
    });
    const mixLedger = createTestClientFileLedger();
    const mixJournal = new LocalDurableRevocationJournal();
    const ports = makePorts({ ledger: mixLedger, journal: mixJournal });
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990040004',
    });
    const histInit = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const handle = must(histInit.items[0], 'histInit[0]').requestHandle;

    const intent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent.intentId,
      rawBytes: Buffer.alloc(32, 0x77),
    });
    const pub = await processAndPublishClientFile(fixture.runtime, ports, intent.intentId);
    const fileId = must(pub.fileId, 'pub.fileId');

    const { rows: [sanRow] } = await fixture.migrator.query<{ id: string; storage_bucket: string; object_key: string }>(
      `SELECT id, storage_bucket, object_key FROM foundation.client_file_sanitized WHERE intent_id = $1::uuid`,
      [intent.intentId],
    );
    const checkedSan = must(sanRow, 'sanRow');

    // Produce the real CLIENT_FILE journal entry via detachClientRequestFile, then roll back DB snapshot to LIVE + OPEN.
    const card = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
    }, { context: owner.context, requestHandle: handle }));
    await detachClientRequestFile(fixture.runtime, { ring, gate, journal: mixJournal }, {
      context: owner.context,
      requestHandle: handle,
      fileId,
      ifMatch: card.etag,
      idempotencyKey: randomUUID(),
    });

    await fixture.migrator.query(`ALTER TABLE foundation.request_client_files DISABLE TRIGGER USER`);
    await fixture.migrator.query(`ALTER TABLE foundation.request_file_client_detachments DISABLE TRIGGER USER`);
    await fixture.migrator.query(`ALTER TABLE foundation.client_file_command_results DISABLE TRIGGER USER`);
    await fixture.migrator.query(`ALTER TABLE foundation.restore_fence_applied DISABLE TRIGGER USER`);
    try {
      await fixture.migrator.query(
        `UPDATE foundation.request_client_files
            SET state = 'LIVE', detached_at = NULL
          WHERE file_id = $1::uuid`,
        [fileId],
      );
      await fixture.migrator.query(
        `DELETE FROM foundation.request_file_client_detachments WHERE file_id = $1::uuid`,
        [fileId],
      );
      await fixture.migrator.query(
        `DELETE FROM foundation.client_file_command_results WHERE file_id = $1::uuid`,
        [fileId],
      );
      await fixture.migrator.query(
        `DELETE FROM foundation.restore_fence_applied WHERE scope_kind = 'CLIENT_FILE' AND scope_id = $1::uuid`,
        [fileId],
      );
      await fixture.migrator.query(
        `UPDATE foundation.restore_reconciliation_state SET reconciled_watermark = 0 WHERE singleton = true`,
      );
    } finally {
      await fixture.migrator.query(`ALTER TABLE foundation.restore_fence_applied ENABLE TRIGGER USER`);
      await fixture.migrator.query(`ALTER TABLE foundation.client_file_command_results ENABLE TRIGGER USER`);
      await fixture.migrator.query(`ALTER TABLE foundation.request_file_client_detachments ENABLE TRIGGER USER`);
      await fixture.migrator.query(`ALTER TABLE foundation.request_client_files ENABLE TRIGGER USER`);
    }

    await mixLedger.appendDeletionEvent({
      eventId: randomUUID(),
      intentId: intent.intentId,
      items: [{ attemptKind: 'SANITIZED', attemptId: checkedSan.id, objectKey: checkedSan.object_key }],
    });

    const freshGate = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, mixJournal, freshGate);
    const report = await verifyAndRestore037Cutover(fixture.runtime, {
      ledger: mixLedger,
      storage,
      journal: mixJournal,
      gate: freshGate,
      currentRuntimeEpoch: 2,
    });
    expect(report.reconciledDeletions).toBeGreaterThanOrEqual(1);

    const { rows: [rcfRow] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.request_client_files WHERE file_id = $1::uuid`,
      [fileId],
    );
    expect(rcfRow?.state).toBe('ERASED');

    const { rows: [pcRow] } = await fixture.migrator.query<{ delete_state: string }>(
      `SELECT delete_state FROM foundation.client_file_privacy_controls WHERE intent_id = $1::uuid`,
      [intent.intentId],
    );
    expect(pcRow?.delete_state).toBe('CONFIRMED_ABSENT');
    expect(await storage.objectExists(checkedSan.storage_bucket, checkedSan.object_key)).toBe(false);
  });

  it('settles expired unsettled client_file_access_grants with settle_reason = CLOSED without 23514 in claimClientFileRead and runClientFileRetentionPass (R3-P0-1)', async () => {
    const expJournal = createTestRevocationJournal();
    const expLedger = createTestClientFileLedger();
    const freshGate = new RevocationRuntimeGate();
    await new RevocationReconciler().reconcile(fixture.runtime, expJournal, freshGate);
    const ports = makePorts({ ledger: expLedger, journal: expJournal, gate: freshGate });

    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040005',
      provider: 'TG',
      connectionId,
    });
    await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990040005',
    });
    const histInit = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate: freshGate,
    }, { context: owner.context, cursor: null, limit: 20 }));
    const handle = must(histInit.items[0], 'histInit[0]').requestHandle;

    // 1. Expired unsettled grant on a LIVE file -> claimClientFileRead settles it with CLOSED (no 23514).
    const intent1 = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent1.intentId,
      rawBytes: Buffer.alloc(32, 0x81),
    });
    const pub1 = await processAndPublishClientFile(fixture.runtime, ports, intent1.intentId);
    const fileId1 = must(pub1.fileId, 'pub1.fileId');

    const claim1 = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: fileId1,
    });

    await fixture.migrator.query(`ALTER TABLE foundation.client_file_access_grants DISABLE TRIGGER USER`);
    try {
      await fixture.migrator.query(
        `UPDATE foundation.client_file_access_grants
            SET created_at = clock_timestamp() - interval '10 seconds',
                expires_at = clock_timestamp() - interval '1 second'
          WHERE claim_id = $1::uuid`,
        [claim1.claimId],
      );
    } finally {
      await fixture.migrator.query(`ALTER TABLE foundation.client_file_access_grants ENABLE TRIGGER USER`);
    }

    const claim1Reissued = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: fileId1,
    });
    expect(claim1Reissued.claimId).not.toBe(claim1.claimId);

    const { rows: [grant1After] } = await fixture.migrator.query<{
      settled_at: string | null;
      settle_reason: string | null;
    }>(
      `SELECT settled_at::text, settle_reason FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid`,
      [claim1.claimId],
    );
    expect(grant1After?.settled_at).not.toBeNull();
    expect(grant1After?.settle_reason).toBe('CLOSED');

    // 2. Second expired unsettled grant on a detached file -> runClientFileRetentionPass settles it with CLOSED (no 23514).
    const intent2 = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: 32,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent2.intentId,
      rawBytes: Buffer.alloc(32, 0x82),
    });
    const pub2 = await processAndPublishClientFile(fixture.runtime, ports, intent2.intentId);
    const fileId2 = must(pub2.fileId, 'pub2.fileId');

    const claim2 = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: fileId2,
    });

    await fixture.migrator.query(
      `UPDATE foundation.request_client_files
          SET state = 'DETACHED', detached_at = clock_timestamp()
        WHERE intent_id = $1::uuid AND state = 'LIVE'`,
      [intent2.intentId],
    );
    await fixture.migrator.query(`ALTER TABLE foundation.client_file_access_grants DISABLE TRIGGER USER`);
    try {
      await fixture.migrator.query(
        `UPDATE foundation.client_file_access_grants
            SET created_at = clock_timestamp() - interval '10 seconds',
                expires_at = clock_timestamp() - interval '1 second'
          WHERE claim_id = $1::uuid`,
        [claim2.claimId],
      );
    } finally {
      await fixture.migrator.query(`ALTER TABLE foundation.client_file_access_grants ENABLE TRIGGER USER`);
    }

    const retentionReport = await runClientFileRetentionPass(fixture.runtime, { storage, ledger: expLedger }, 100);
    expect(retentionReport.processedIntents).toBeGreaterThanOrEqual(1);

    const { rows: [grant2After] } = await fixture.migrator.query<{
      settled_at: string | null;
      settle_reason: string | null;
    }>(
      `SELECT settled_at::text, settle_reason FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid`,
      [claim2.claimId],
    );
    expect(grant2After?.settled_at).not.toBeNull();
    expect(grant2After?.settle_reason).toBe('CLOSED');

    const { rows: [pc2After] } = await fixture.migrator.query<{ delete_state: string }>(
      `SELECT delete_state FROM foundation.client_file_privacy_controls WHERE intent_id = $1::uuid`,
      [intent2.intentId],
    );
    expect(pc2After?.delete_state).toBe('CONFIRMED_ABSENT');
  });
});
