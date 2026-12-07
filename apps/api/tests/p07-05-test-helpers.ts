/**
 * Shared test harness helpers for P07-05 (05a / 05b) isolated DB suites.
 * Never matched by `vitest run p07-` (`*.test.ts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  AdapterCapabilities,
  ChannelProofMethod,
  DeliveryQuery,
  DeliveryStatus,
  OutboundMessage,
  P07ChannelContext,
  P07ChannelProof,
  P07Provider,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import { expectedProofMethods } from '../src/channels/shared/ports.js';
import { createHistoryAudit } from '../src/history/access/audit.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { OutboxStore } from '../src/infrastructure/outbox/outbox-store.js';
import { OutboxWorker, type OutboxHandler, type OutboxNotificationPort } from '../src/infrastructure/outbox/outbox-worker.js';
import type { Adapter, AdapterRegistryPort } from '../src/notifications/ports.js';
import { createSyntheticTemplates } from '../src/notifications/synthetic-templates.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlotRef, PayloadKeySlots, PayloadKeyWrap } from '../src/requests/crypto/payload-key-directory.js';
import type { StaffCapabilityPort } from '../src/requests/identity/api.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit, type ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { seedConnectionControls, type P07Fixture } from './p07-fixture.js';

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

export function createP0705Keyring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-05-kek-2026-01') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-05-hmac-2026-01') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-05-num-2026-01') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-05-code-2026-01') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-05-handle-2026-02') }],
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

export async function initReadyGate(fixture: P07Fixture): Promise<{
  readonly gate: RevocationRuntimeGate;
  readonly journal: LocalDurableRevocationJournal;
  readonly audit: ReturnType<typeof createHistoryAudit>;
}> {
  const gate = new RevocationRuntimeGate();
  const journal = new LocalDurableRevocationJournal();
  await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
  return { gate, journal, audit: createHistoryAudit(fixture.runtime) };
}

export function createTestOutboxStore(pool: Pool): OutboxStore {
  const store = Object.create(OutboxStore.prototype) as OutboxStore;
  Object.assign(store, { pool, closing: false });
  return store;
}

export function createTestOutboxWorker(
  pool: Pool,
  options?: {
    readonly handlers?: ReadonlyMap<string, OutboxHandler> | undefined;
    readonly notifications?: OutboxNotificationPort | undefined;
  },
): {
  readonly worker: OutboxWorker;
  readonly store: OutboxStore;
  readonly runOnce: () => Promise<void>;
  readonly stop: () => Promise<void>;
} {
  const store = createTestOutboxStore(pool);
  const logger = new SafeLogger('worker');
  const handlers = new Map<string, OutboxHandler>(options?.handlers ?? []);
  if (options?.notifications) {
    for (const [eventType, handler] of options.notifications.bind(store)) {
      handlers.set(eventType, handler);
    }
  }
  const abort = new AbortController();
  const worker = Object.create(OutboxWorker.prototype) as OutboxWorker;
  const internals = {
    owner: randomUUID(),
    database: { ready: () => Promise.resolve(true), onModuleDestroy: () => Promise.resolve(undefined) },
    store,
    maintenancePool: pool,
    nextMaintenanceAt: 0,
    handlers,
    abort,
    closing: false,
    logger,
    notificationPorts: options?.notifications ? [options.notifications] : [],
  };
  Object.assign(worker, internals);
  return {
    worker,
    store,
    runOnce: () => (worker as unknown as { processOne: () => Promise<void> }).processOne(),
    stop: () => {
      internals.closing = true;
      Object.assign(worker, { closing: true });
      abort.abort();
      return Promise.resolve();
    },
  };
}

export interface SendCallRecord {
  readonly route: SendRoute;
  readonly message: OutboundMessage;
  readonly abortedAtExit: boolean;
}

export interface QueryCallRecord {
  readonly route: SendRoute;
  readonly query: DeliveryQuery;
}

export interface ControllableAdapterOptions {
  readonly provider?: P07Provider;
  readonly deliveryStatusQuery?: boolean;
  readonly reconciliationKeySupport?: boolean;
  readonly onSend?: (route: SendRoute, message: OutboundMessage, signal?: AbortSignal) => Promise<SendResult>;
  readonly onQueryDelivery?: (route: SendRoute, query: DeliveryQuery) => Promise<DeliveryStatus>;
}

/** Canonical `contactProof.methods` per provider (`P07-ADAPTER-CONTRACT` §2.1). */
const CONTACT_PROOF_METHODS: Readonly<Record<P07Provider, readonly ChannelProofMethod[]>> = {
  TG: expectedProofMethods('TG'),
  VK: expectedProofMethods('VK'),
  MAX: expectedProofMethods('MAX'),
};

export function createControllableAdapter(options?: ControllableAdapterOptions): Adapter & {
  readonly sendCalls: SendCallRecord[];
  readonly queryCalls: QueryCallRecord[];
  setOnSend: (fn: NonNullable<ControllableAdapterOptions['onSend']>) => void;
  setOnQueryDelivery: (fn: NonNullable<ControllableAdapterOptions['onQueryDelivery']>) => void;
} {
  const sendCalls: SendCallRecord[] = [];
  const queryCalls: QueryCallRecord[] = [];
  let onSend = options?.onSend ?? (() => Promise.resolve({
    outcome: 'SENT' as const,
    externalMessageId: `ext-${randomUUID().slice(0, 8)}`,
    retryAfterMs: null,
    failureKind: null,
  }));
  let onQueryDelivery = options?.onQueryDelivery ?? (() => Promise.resolve('DELIVERED' as const));

  const caps: AdapterCapabilities = {
    provider: options?.provider ?? 'TG',
    contactProof: {
      available: true,
      methods: CONTACT_PROOF_METHODS[options?.provider ?? 'TG'],
      requiresPrivateChat: true,
      requiresUserAction: true,
      requiresSignedLaunchParams: false,
    },
    dedupe: { key: ['connectionId', 'externalEventId'], monotonic: false, scope: 'CONNECTION' },
    answer: { supported: true, tokenTtlSeconds: 60 },
    send: { maxBytes: 4096, idempotency: 'PLATFORM_ID' },
    deliveryStatusQuery: options?.deliveryStatusQuery ?? true,
    reconciliationKeySupport: options?.reconciliationKeySupport ?? true,
    rateLimitHints: true,
  };

  return {
    sendCalls,
    queryCalls,
    setOnSend(fn) { onSend = fn; },
    setOnQueryDelivery(fn) { onQueryDelivery = fn; },
    capabilities: () => caps,
    async send(route, message, signal) {
      try {
        const res = await onSend(route, message, signal);
        sendCalls.push({ route, message, abortedAtExit: signal?.aborted ?? false });
        return res;
      } catch (error) {
        sendCalls.push({ route, message, abortedAtExit: signal?.aborted ?? false });
        throw error;
      }
    },
    async queryDelivery(route, query) {
      queryCalls.push({ route, query });
      return onQueryDelivery(route, query);
    },
  };
}

export function createAdapterRegistry(map: ReadonlyMap<string, Adapter>): AdapterRegistryPort {
  return {
    forConnection: (connectionId) => map.get(connectionId),
  };
}

export async function seedConnection(
  fixture: P07Fixture,
  provider: P07Provider = 'TG',
  environment: 'SYNTHETIC' | 'LIVE' = 'SYNTHETIC',
): Promise<string> {
  const connectionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
       VALUES ($1::uuid, $2, $3, $4, 'ACTIVE')`,
      [connectionId, provider, `ext-conn-${connectionId.slice(0, 8)}`, environment],
    );
    await seedConnectionControls(client, connectionId);
  });
  return connectionId;
}

export function makeProof(context: P07ChannelContext, phoneE164: string, options?: {
  readonly fresh?: boolean;
  readonly issuedAt?: Date;
  readonly receivedAt?: Date;
}): P07ChannelProof {
  const issuedAt = options?.issuedAt ?? new Date(Date.now() - 60_000);
  const receivedAt = options?.receivedAt ?? new Date(issuedAt.getTime() + 1_000);
  const validUntil = new Date(issuedAt.getTime() + 600_000);
  const method = context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT';
  const senderLink = context.provider === 'TG'
    ? ({ kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject } as const)
    : ({ kind: 'MAX_BOT_HMAC', hmacVerified: true } as const);
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method,
    number: phoneE164,
    payloadSha256: createHash('sha256')
      .update(`${context.connectionId}:${context.subject}:${phoneE164}:${randomUUID()}`)
      .digest('hex'),
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: options?.fresh ?? true,
    },
    senderLink,
  };
}

export async function seedBoundAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  phone: string,
  options?: {
    readonly provider?: P07Provider;
    readonly connectionId?: string;
    readonly mode?: 'ALLOWED' | 'LOCAL_ONLY';
    readonly withProof?: boolean;
  },
): Promise<{
  readonly context: P07ChannelContext;
  readonly identityId: string;
  readonly numberPeriodId: string;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly consentId: string;
}> {
  const provider = options?.provider ?? 'TG';
  const connectionId = options?.connectionId ?? await seedConnection(fixture, provider, 'SYNTHETIC');
  const subject = `${provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider,
    connectionId,
    subject,
    displayName: 'Test Client',
    environment: 'SYNTHETIC',
  };
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberPeriodId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const consentId = randomUUID();
  const mode = options?.mode ?? 'ALLOWED';

  await fixture.asRuntime(async (client) => {
    await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [identityId]);
    const ref = {
      environment: keySlots.environment,
      requestId: identityId,
      cellId: numberPeriodId,
      kind: 'IDENTITY_PHONE' as const,
      revision: 1,
    };
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const sealed = sealManagedPayload(ref, ring, plaintext);
    plaintext.fill(0);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });

    await client.query(
      `INSERT INTO foundation.phone_identity_numbers
         (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [numberPeriodId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext],
    );
    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );
    await client.query(
      `INSERT INTO foundation.endpoint_bindings
         (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5, $6)`,
      [
        bindingId,
        endpointId,
        identityId,
        mode,
        mode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null,
        null,
      ],
    );
    await client.query(
      `INSERT INTO foundation.consent_records
         (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
       SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
         FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [consentId, endpointId, fixture.consentDocumentVersionId, randomUUID()],
    );
    if (options?.withProof !== false) {
      await client.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
        [
          randomUUID(),
          connectionId,
          endpointId,
          provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
          dig.digest,
          createHash('sha256').update(`seed-proof-${endpointId}`).digest('hex'),
          provider === 'TG' ? 'TG_USER_ID_MATCH' : 'MAX_BOT_HMAC',
        ],
      );
    }
  });

  return { context, identityId, numberPeriodId, endpointId, bindingId, consentId };
}

export async function seedCatalogBasics(fixture: P07Fixture): Promise<{
  readonly districtId: string;
  readonly categoryId: string;
  readonly faultId: string;
}> {
  const districtId = randomUUID();
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const faultId = randomUUID();
  const faultVersionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version)
       VALUES ($1, $2, $3, 'TestDistrict', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
      [categoryId, `cat-${categoryId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
       VALUES ($1, $2, 1, 'Washer', $3)`,
      [categoryVersionId, categoryId, fixture.staffId],
    );
    await client.query(
      `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
      [categoryId, categoryVersionId],
    );
    await client.query(
      `INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
      [faultId, `flt-${faultId.slice(0, 8)}`, categoryId],
    );
    await client.query(
      `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
       VALUES ($1, $2, 1, 'Leak', $3)`,
      [faultVersionId, faultId, fixture.staffId],
    );
    await client.query(
      `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
      [faultId, faultVersionId],
    );
  });
  return { districtId, categoryId, faultId };
}

export async function submitChannelRequest(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  basics: { readonly districtId: string; readonly categoryId: string; readonly faultId: string },
  context: P07ChannelContext,
  phone: string,
  options?: { readonly noCall?: boolean },
) {
  const proof = makeProof(context, phone);
  const submitPorts: ChannelSubmitPorts = {
    ring,
    keySlots,
    policyId: fixture.policyId,
    activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
    workflow: () => Promise.resolve('wf-r2-p05-v1'),
    target: () => 'NEW',
    aggregate: async (inner, input) => {
      const contact = input.row.current_contact_revision_id;
      const address = input.row.current_address_revision_id;
      const appliance = input.row.current_appliance_revision_id;
      const preference = input.row.current_preference_revision_id;
      if (!contact || !address || !appliance || !preference) { throw new Error('Missing revision ids'); }
      const cfg = { ring, keySlots, environment: keySlots.environment };
      await writeContact(inner, cfg, input.row.id, contact, 1, 'MESSENGER', input.contact);
      await writeAddress(inner, cfg, input.row, address, 1, input.form.address);
      await writeAppliance(inner, cfg, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
      await writeChannelPreference(inner, input.row.id, preference, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
    },
  };

  return fixture.asRuntime(async (client) => {
    const res = await applyChannelSubmit(client, submitPorts, {
      channel: context,
      proof,
      idempotencyKey: randomUUID(),
      form: {
        appliance: { categoryId: basics.categoryId },
        fault: { faultIds: [basics.faultId], description: 'Not draining' },
        address: { districtId: basics.districtId, street: 'Lenina', building: '10' },
        preferredWindows: [],
        noCall: options?.noCall ?? false,
        consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
      },
    });
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    return res;
  });
}

export function createStaffCapabilityAllowAll(allowedCityIds?: ReadonlySet<string>): StaffCapabilityPort {
  return {
    permits(_client: PoolClient, input) {
      if (!allowedCityIds) { return Promise.resolve(true); }
      return Promise.resolve(allowedCityIds.has(input.cityId));
    },
  };
}

export { createSyntheticTemplates };
