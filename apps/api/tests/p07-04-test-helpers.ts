/**
 * Shared test harness helpers for P07-04 (04a / 04b / 04c) isolated DB suites.
 * Never matched by `vitest run p07-` (`*.test.ts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { P07ChannelContext, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import type { ClientFileLedgerPort, ClientFileSanitizerPort, ClientFileStoragePort } from '../src/files/client-files/types.js';
import { createHistoryAudit, type HistoryAuditPort } from '../src/history/access/audit.js';
import type { RevocationJournalEntry, RevocationJournalPort, RevocationPrepareInput } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlotRef, PayloadKeySlots, PayloadKeyWrap } from '../src/requests/crypto/payload-key-directory.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import { DEFAULT_ACTIVITY_POLICY } from '../src/requests/identity/continuation.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { deny } from '../src/requests/intake/errors.js';
import { seedConnectionControls, type P07Fixture } from './p07-fixture.js';

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

export function createTestKeyring(options?: {
  readonly retiredHandleKey?: { readonly keyId: string; readonly retiredAt: Date };
  readonly extraHmacKeyId?: string;
}): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
    hmac: [
      { keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') },
      ...(options?.extraHmacKeyId
        ? [{ keyId: options.extraHmacKeyId, secretHex: secretHex(`p07-04-${options.extraHmacKeyId}`) }]
        : []),
    ],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
    clientHandle: [
      { keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') },
      ...(options?.retiredHandleKey
        ? [{
            keyId: options.retiredHandleKey.keyId,
            secretHex: secretHex(`p07-04-${options.retiredHandleKey.keyId}`),
            retiredAt: options.retiredHandleKey.retiredAt.toISOString(),
          }]
        : []),
    ],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

export function createMemoryKeySlots(environment = 'SYNTHETIC'): PayloadKeySlots {
  const store = new Map<string, PayloadKeyWrap>();
  const key = (ref: PayloadKeySlotRef) =>
    `${ref.environment}:${ref.requestId}:${ref.cellId}:${ref.kind}:${String(ref.revision)}`;
  return {
    environment,
    create(ref, wrap) {
      store.set(key(ref), wrap);
      return Promise.resolve();
    },
    read(ref) {
      const found = store.get(key(ref));
      if (!found) { return Promise.reject(new Error(`Missing key slot ${key(ref)}`)); }
      return Promise.resolve(found);
    },
  };
}

export interface TestRevocationJournal extends RevocationJournalPort {
  injectPrepareError: Error | null;
  injectCommitError: Error | null;
  attestedAfterRestore: boolean;
  entries(): readonly RevocationJournalEntry[];
}

export function createTestRevocationJournal(): TestRevocationJournal {
  const entries: RevocationJournalEntry[] = [];
  let lsn = 0;
  return {
    injectPrepareError: null,
    injectCommitError: null,
    attestedAfterRestore: true,
    entries: () => [...entries],
    prepare(input: RevocationPrepareInput) {
      if (this.injectPrepareError) { return Promise.reject(this.injectPrepareError); }
      lsn += 1;
      const entry: RevocationJournalEntry = {
        prepareLsn: lsn,
        correlationId: input.correlationId,
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        auxRequestId: input.auxRequestId ?? null,
        fenceKind: input.fenceKind,
        fenceValue: input.fenceValue,
        state: 'PREPARED',
        localTxid: null,
      };
      entries.push(entry);
      return Promise.resolve({ correlationId: input.correlationId, prepareLsn: lsn });
    },
    commit(correlationId: string, commitToken: string) {
      if (this.injectCommitError) { return Promise.reject(this.injectCommitError); }
      const idx = entries.findIndex((e) => e.correlationId === correlationId);
      const cur = idx >= 0 ? entries[idx] : undefined;
      if (cur) {
        entries[idx] = { ...cur, state: 'COMMITTED', localTxid: commitToken };
      }
      return Promise.resolve();
    },
    abort(correlationId: string) {
      const idx = entries.findIndex((e) => e.correlationId === correlationId);
      const cur = idx >= 0 ? entries[idx] : undefined;
      if (cur) {
        entries[idx] = { ...cur, state: 'ABORTED' };
      }
      return Promise.resolve();
    },
    confirmedHighWatermark() {
      return Promise.resolve({ highWatermark: entries.length, attestedAfterRestore: this.attestedAfterRestore });
    },
    readAll(throughLsn: number) {
      return Promise.resolve(entries.filter((e) => e.prepareLsn <= throughLsn));
    },
  };
}

export function createTestClientFileStorage(): ClientFileStoragePort & { readonly objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    putObject(bucket, key, bytes) {
      objects.set(`${bucket}/${key}`, Buffer.from(bytes));
      return Promise.resolve();
    },
    getObject(bucket, key) {
      const found = objects.get(`${bucket}/${key}`);
      if (!found) { return Promise.resolve().then(() => deny('NOT_FOUND')); }
      return Promise.resolve(Buffer.from(found));
    },
    deleteObject(bucket, key) {
      objects.delete(`${bucket}/${key}`);
      return Promise.resolve();
    },
    objectExists(bucket, key) {
      return Promise.resolve(objects.has(`${bucket}/${key}`));
    },
  };
}

export interface TestClientFileLedger extends ClientFileLedgerPort {
  confirmedGeneration: number;
  attestedAfterRestore: boolean;
  continuous: boolean;
  events: { seq: number; hash: string; eventId: string; intentId: string }[];
}

export function createTestClientFileLedger(): TestClientFileLedger {
  const events: { seq: number; hash: string; eventId: string; intentId: string }[] = [];
  return {
    confirmedGeneration: 1,
    attestedAfterRestore: true,
    continuous: true,
    events,
    currentHead() {
      const last = events.at(-1);
      return Promise.resolve({
        confirmedGeneration: this.confirmedGeneration,
        headSeq: last?.seq ?? 0,
        headHash: last?.hash ?? '0'.repeat(64),
        attestedAfterRestore: this.attestedAfterRestore,
      });
    },
    appendDeletionEvent(input) {
      const seq = (events.at(-1)?.seq ?? 0) + 1;
      const hash = createHash('sha256')
        .update(`${String(seq)}:${input.eventId}:${input.intentId}`)
        .digest('hex');
      events.push({ seq, hash, eventId: input.eventId, intentId: input.intentId });
      return Promise.resolve({ seq, hash });
    },
    verifyLineage() {
      const last = events.at(-1);
      return Promise.resolve({
        continuous: this.continuous,
        headSeq: last?.seq ?? 0,
        headHash: last?.hash ?? '0'.repeat(64),
      });
    },
    readDeletionEvents(upToSeq: number) {
      return Promise.resolve(events.filter((e) => e.seq <= upToSeq).map((e) => ({ ...e })));
    },
  };
}

export function createTestClientFileSanitizer(): ClientFileSanitizerPort {
  return {
    sanitize(declaredMime, rawBytes) {
      if (declaredMime === 'application/pdf') {
        return Promise.resolve({ kind: 'REJECTED', reason: 'UNSUPPORTED_DOCUMENT_PIPELINE' });
      }
      if (declaredMime === 'image/jpeg' || declaredMime === 'image/png' || declaredMime === 'image/webp') {
        return Promise.resolve({
          kind: 'SANITIZED',
          output: {
            mime: declaredMime,
            bytes: Buffer.from(rawBytes),
            width: 64,
            height: 64,
          },
        });
      }
      return Promise.resolve({ kind: 'REJECTED', reason: 'UNSUPPORTED_MIME' });
    },
  };
}

export function createReadyGate(): RevocationRuntimeGate {
  const gate = new RevocationRuntimeGate();
  gate.markReady(randomUUID());
  return gate;
}

export async function initReadyGate(
  fixture: P07Fixture,
  journal: RevocationJournalPort = createTestRevocationJournal(),
): Promise<RevocationRuntimeGate> {
  const gate = new RevocationRuntimeGate();
  const reconciler = new RevocationReconciler();
  await reconciler.reconcile(fixture.runtime, journal, gate);
  return gate;
}

export async function seedCrossChannelConsentDoc(fixture: P07Fixture): Promise<{
  readonly documentId: string;
  readonly versionId: string;
}> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  await fixture.basis(async (client) => {
    const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for P07-04 tests.';
    const contentHash = createHash('sha256').update(body, 'utf8').digest('hex');
    await client.query(`
      INSERT INTO foundation.legal_documents (id, purpose, kind, code)
      VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', $2)`,
    [documentId, `p07-cross-${documentId.slice(0, 8)}`]);
    await client.query(`
      INSERT INTO foundation.legal_document_versions
        (id, document_id, version, purpose, kind, legal_basis, content_sha256, content_text, effective_from, reviewed_by)
      VALUES ($1, $2, 1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 'CONSENT', $3, $4, clock_timestamp(), $5)`,
    [versionId, documentId, contentHash, body, fixture.staffId]);
    await client.query(`UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`, [documentId, versionId]);
  });
  return { documentId, versionId };
}

export async function seedChannelConnection(
  fixture: P07Fixture,
  provider: P07Provider,
  environment = 'SYNTHETIC',
): Promise<string> {
  const connectionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(`
      INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
      VALUES ($1, $2, $3, $4, 'ACTIVE')`,
    [connectionId, provider, `ext-${connectionId.slice(0, 8)}`, environment]);
    await seedConnectionControls(client, connectionId);
  });
  return connectionId;
}

export function makeProof(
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
    method: context.provider === 'TG'
      ? 'TG_CONTACT_REQUEST'
      : context.provider === 'MAX'
        ? 'MAX_BOT_CONTACT'
        : 'SYNTHETIC_TEST',
    number: phoneE164,
    payloadSha256,
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: true,
    },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : context.provider === 'MAX'
        ? { kind: 'MAX_BOT_HMAC', hmacVerified: true }
        : { kind: 'SYNTHETIC', synthetic: true },
  };
}

export async function seedBoundAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  options: {
    readonly provider?: P07Provider;
    readonly environment?: 'LIVE' | 'SYNTHETIC';
    readonly phone: string;
    readonly crossMode?: 'ALLOWED' | 'LOCAL_ONLY' | 'CONSENT_REQUIRED';
    readonly crossBasis?: 'PLATFORM_UNRESTRICTED' | 'CUSTOMER_CONSENT' | null;
    readonly crossDocVersionId?: string;
    readonly connectionId?: string;
    readonly subject?: string;
  },
): Promise<{
  readonly context: P07ChannelContext;
  readonly identityId: string;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly requestProcessingConsentId: string;
  readonly crossConsentId: string | null;
}> {
  const provider = options.provider ?? 'TG';
  const environment = options.environment ?? 'SYNTHETIC';
  const connectionId = options.connectionId ?? await seedChannelConnection(fixture, provider, environment);
  const subject = options.subject ?? `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider,
    connectionId,
    subject,
    displayName: 'Test Client',
    environment,
  };
  const e164 = normalizeE164(options.phone);
  const dig = numberDigest(ring, environment, e164);

  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const rpConsentId = randomUUID();
  let crossConsentId: string | null = null;

  await fixture.runtime.connect().then(async (client) => {
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit = on');
      await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
      const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
      const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
      const sealed = sealManagedPayload(ref, ring, plaintext);
      await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
      await client.query(`
        INSERT INTO foundation.phone_identity_numbers
          (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);

      await client.query(`
        INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
        VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject]);

      const mode = options.crossMode ?? (provider === 'TG' ? 'ALLOWED' : 'LOCAL_ONLY');
      const basis = options.crossBasis ?? (mode === 'ALLOWED' && provider === 'TG' ? 'PLATFORM_UNRESTRICTED' : null);

      if (mode === 'ALLOWED' && provider === 'MAX' && options.crossDocVersionId) {
        crossConsentId = randomUUID();
        await client.query(`
          INSERT INTO foundation.consent_records
            (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
          SELECT $1, $2, v.document_id, v.id, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', v.legal_basis, 'CHANNEL', $4
            FROM foundation.legal_document_versions v WHERE v.id = $3`,
        [crossConsentId, endpointId, options.crossDocVersionId, randomUUID()]);
      }

      await client.query(`
        INSERT INTO foundation.consent_records
          (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
        SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
          FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()]);

      await client.query(`
        INSERT INTO foundation.endpoint_bindings
          (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
        VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5, $6)`,
      [bindingId, endpointId, identityId, mode, basis, crossConsentId]);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  return {
    context,
    identityId,
    endpointId,
    bindingId,
    bindingVersion: 1,
    requestProcessingConsentId: rpConsentId,
    crossConsentId,
  };
}

export async function seedCatalogAndDistrict(fixture: P07Fixture): Promise<{
  readonly districtId: string;
  readonly categoryId: string;
  readonly modelId: string;
  readonly faultId: string;
  readonly sourceEntryId: string;
  readonly sourceVersionId: string;
}> {
  const districtId = randomUUID();
  const categoryId = randomUUID();
  const catVerId = randomUUID();
  const brandId = randomUUID();
  const brandVerId = randomUUID();
  const modelId = randomUUID();
  const modVerId = randomUUID();
  const faultId = randomUUID();
  const faultVerId = randomUUID();
  const sourceEntryId = randomUUID();
  const sourceVersionId = randomUUID();

  await fixture.basis(async (client) => {
    await client.query(`
      INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version)
      VALUES ($1, $2, $3, 'Центральный', 1)`,
    [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`]);

    await client.query(`
      INSERT INTO foundation.catalog_directory_entries (id, kind, code)
      VALUES ($1, 'CATEGORY', $2)`,
    [categoryId, `cat-${categoryId.slice(0, 8)}`]);
    await client.query(`
      INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
      VALUES ($1, $2, 1, 'Стиральная машина', $3)`,
    [catVerId, categoryId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [categoryId, catVerId]);

    await client.query(`
      INSERT INTO foundation.catalog_directory_entries (id, kind, code)
      VALUES ($1, 'BRAND', $2)`,
    [brandId, `brand-${brandId.slice(0, 8)}`]);
    await client.query(`
      INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
      VALUES ($1, $2, 1, 'TestBrand', $3)`,
    [brandVerId, brandId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [brandId, brandVerId]);

    await client.query(`
      INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id, brand_id)
      VALUES ($1, 'MODEL', $2, $3, $4)`,
    [modelId, `mod-${modelId.slice(0, 8)}`, categoryId, brandId]);
    await client.query(`
      INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
      VALUES ($1, $2, 1, 'WM-1000', $3)`,
    [modVerId, modelId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [modelId, modVerId]);

    await client.query(`
      INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id)
      VALUES ($1, 'FAULT', $2, $3)`,
    [faultId, `flt-${faultId.slice(0, 8)}`, categoryId]);
    await client.query(`
      INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
      VALUES ($1, $2, 1, 'Не сливает воду', $3)`,
    [faultVerId, faultId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [faultId, faultVerId]);

    await client.query(`
      INSERT INTO foundation.reference_entries (id, type, scope, code)
      VALUES ($1, 'REQUEST_SOURCE', 'CITY', $2)`,
    [sourceEntryId, `src-${sourceEntryId.slice(0, 8)}`]);
    await client.query(`
      INSERT INTO foundation.reference_entry_versions (id, entry_id, version, type, scope, label, reviewed_by)
      VALUES ($1, $2, 1, 'REQUEST_SOURCE', 'CITY', 'Bot Channel', $3)`,
    [sourceVersionId, sourceEntryId, fixture.staffId]);
    await client.query(`UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`, [sourceEntryId, sourceVersionId]);
  });

  return { districtId, categoryId, modelId, faultId, sourceEntryId, sourceVersionId };
}

export { DEFAULT_ACTIVITY_POLICY, createHistoryAudit };
export type { HistoryAuditPort };

export async function seedFullChannelRequest(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  catalog: Awaited<ReturnType<typeof seedCatalogAndDistrict>>,
  owner: {
    readonly context: P07ChannelContext;
    readonly identityId: string;
    readonly endpointId: string;
    readonly bindingId: string;
    readonly requestProcessingConsentId: string;
    readonly phone: string;
  },
  options?: {
    readonly street?: string;
    readonly building?: string;
    readonly notes?: string;
    readonly modelText?: string;
    readonly description?: string;
    readonly status?: string;
  },
): Promise<{ readonly requestId: string; readonly publicNumber: string }> {
  const { applyChannelSubmit } = await import('../src/requests/intake/channel.js');
  const { writeAddress, writeAppliance, writeContact, writePreference } = await import('../src/requests/intake/store.js');
  const proof = makeProof(owner.context, owner.phone);
  const idempotencyKey = randomUUID();

  let publicNumber: string;

  const client = await fixture.runtime.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    const out = await applyChannelSubmit(
      client,
      {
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
          if (
            !input.row.current_contact_revision_id ||
            !input.row.current_preference_revision_id ||
            !input.row.current_address_revision_id ||
            !input.row.current_appliance_revision_id
          ) {
            throw new Error('Missing revision ids on created request');
          }
          await writeContact(tx, cfg, input.row.id, input.row.current_contact_revision_id, 1, 'MESSENGER', input.contact);
          await writePreference(tx, input.row.id, input.row.current_preference_revision_id, 1, 'MESSENGER', input.timezone, undefined, undefined, input.form.preferredWindows);
          await writeAddress(tx, cfg, input.row, input.row.current_address_revision_id, 1, input.form.address);
          await writeAppliance(tx, cfg, input.row.id, input.row.current_appliance_revision_id, 1, input.form.appliance, input.form.fault);
        },
      },
      {
        channel: owner.context,
        proof,
        idempotencyKey,
        form: {
          appliance: {
            categoryId: catalog.categoryId,
            modelId: catalog.modelId,
            modelText: options?.modelText ?? 'Custom ModelText',
          },
          fault: {
            faultIds: [catalog.faultId],
            description: options?.description ?? 'Private problem description text',
          },
          address: {
            districtId: catalog.districtId,
            street: options?.street ?? 'ул. Ленина',
            building: options?.building ?? '10',
            apartment: '5',
            accessNotes: options?.notes ?? 'SECRET INTERNAL STAFF NOTE',
          },
          preferredWindows: [{ from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z' }],
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      },
    );
    await client.query('COMMIT');
    publicNumber = out.receipt.publicNumber;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const { rows: [r] } = await fixture.migrator.query<{ id: string }>(
    `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
    [publicNumber],
  );
  if (!r) {
    throw new Error(`Created request ${publicNumber} not found`);
  }
  const requestId = r.id;
  if (options?.status) {
    await fixture.migrator.query(`UPDATE foundation.requests SET status = $2 WHERE id = $1::uuid`, [requestId, options.status]);
  }
  return { requestId, publicNumber };
}
