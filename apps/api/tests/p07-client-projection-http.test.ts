import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ClientProjection, GroupHistoryPage, P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import {
  createClientFilesHttpPort,
  processAndPublishClientFile,
  runClientFileRetentionPass,
} from '../src/files/client-files/index.js';
import { dispatchClientHttpRequest, sendClientProblem, type ClientHistoryHttpDeps } from '../src/history/http/client-routes.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import {
  confirmNumberPrompt,
  dismissNumberPrompt,
  evaluateNumberPrompt,
  getNotificationSettings,
  setReserveNotifications,
} from '../src/notifications/index.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { MANAGED_PAYLOAD_KEY_MARKER, sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { replaceNumber } from '../src/requests/identity/number-change.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { bindPhoneEndpoint, createPreliminary, issuePhoneLink, redeemPreliminary } from '../src/requests/intake/preliminary.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { requestRow } from '../src/requests/intake/store.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  initReadyGate,
  seedChannelConnection,
} from './p07-04-test-helpers.js';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) { throw new Error(`Missing ${label}`); }
  return value;
}

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function createKeyring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04b-proj-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04b-proj-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04b-proj-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04b-proj-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04b-proj-handle') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

function makeChannelProof(context: P07ChannelContext, phone: string): P07ChannelProof {
  const issuedAt = new Date(Date.now() - 60_000);
  const receivedAt = new Date(Date.now() - 30_000);
  const validUntil = new Date(Date.now() + 600_000);
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
    number: phone,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: true,
    },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : { kind: 'MAX_BOT_HMAC', hmacVerified: true },
  };
}

async function callClientHttpRaw(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  reqSpec: {
    readonly method: string;
    readonly url: string;
    readonly context: P07ChannelContext;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ status: number; headers: Record<string, string>; rawBody: Buffer }> {
  const headersMap = new Map<string, string>();
  let statusCode = 200;
  const chunks: Buffer[] = [];
  let headersSent = false;
  const req = {
    method: reqSpec.method,
    url: reqSpec.url,
    headers: reqSpec.headers ?? {},
    ...(reqSpec.body !== undefined ? { body: reqSpec.body } : {}),
  } as unknown as IncomingMessage & { body?: unknown };
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v: number) { statusCode = v; },
    get headersSent() { return headersSent; },
    destroyed: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headersMap.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    },
    end(chunk?: string | Buffer) {
      headersSent = true;
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      }
    },
  } as unknown as ServerResponse;

  try {
    await dispatchClientHttpRequest({ ...deps, resolveChannelContext: () => reqSpec.context }, req, res);
  } catch (error) {
    sendClientProblem(res, error);
  }
  return {
    status: statusCode,
    headers: Object.fromEntries(headersMap.entries()),
    rawBody: Buffer.concat(chunks),
  };
}

async function callClientHttp(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  reqSpec: {
    readonly method: string;
    readonly url: string;
    readonly context: P07ChannelContext;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const res = await callClientHttpRaw(deps, reqSpec);
  const text = res.rawBody.toString('utf8');
  return {
    status: res.status,
    headers: res.headers,
    body: text.length > 0 ? (JSON.parse(text) as unknown) : null,
  };
}

async function seedCrossDoc(fixture: P07Fixture): Promise<string> {
  const docId = randomUUID();
  const verId = randomUUID();
  const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for P07-04b projection tests.';
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.legal_documents (id, purpose, kind) VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
      [docId],
    );
    await client.query(`
      INSERT INTO foundation.legal_document_versions
        (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
      VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-Channel Consent', $3,
        encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:p07-04b', $4)`,
    [verId, docId, body, fixture.staffId]);
    await client.query(
      `UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`,
      [docId, verId],
    );
  });
  return verId;
}

async function seedAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  options: {
    readonly provider: 'TG' | 'VK' | 'MAX';
    readonly phone: string;
    readonly crossMode?: 'ALLOWED' | 'LOCAL_ONLY';
    readonly crossDocVersionId?: string;
    readonly connectionId?: string;
    readonly displayName?: string;
  },
): Promise<{
  readonly context: P07ChannelContext;
  readonly identityId: string;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly rpConsentId: string;
}> {
  const connectionId = options.connectionId ?? await seedChannelConnection(fixture, options.provider, 'SYNTHETIC');
  const subject = `${options.provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider: options.provider,
    connectionId,
    subject,
    displayName: options.displayName ?? 'Иван Тестов',
    environment: 'SYNTHETIC',
  };
  const e164 = normalizeE164(options.phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const rpConsentId = randomUUID();

  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const sealed = sealManagedPayload(ref, ring, plaintext);
    plaintext.fill(0);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(`
      INSERT INTO foundation.phone_identity_numbers
        (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);

    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );

    const mode = options.crossMode ?? (options.provider === 'TG' ? 'ALLOWED' : 'LOCAL_ONLY');
    const initialMode = options.provider === 'TG' ? mode : (mode === 'LOCAL_ONLY' ? 'LOCAL_ONLY' : 'CONSENT_REQUIRED');
    const initialBasis = options.provider === 'TG' && initialMode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null;

    await client.query(`
      INSERT INTO foundation.endpoint_bindings
        (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
      VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5, NULL)`,
    [bindingId, endpointId, identityId, initialMode, initialBasis]);

    await client.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
      SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
        FROM foundation.legal_document_versions v WHERE v.id = $3`,
    [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()]);

    if (mode === 'ALLOWED' && options.provider === 'MAX' && options.crossDocVersionId) {
      const crossConsentId = randomUUID();
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
        SELECT $1, $2, v.document_id, v.id, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', v.legal_basis, 'CHANNEL', $4
          FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [crossConsentId, endpointId, options.crossDocVersionId, randomUUID()]);
      await client.query(
        `UPDATE foundation.endpoint_bindings
            SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'CONSENT_CHANGED'
          WHERE id = $1`,
        [bindingId],
      );
      await client.query(`
        INSERT INTO foundation.endpoint_bindings
          (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
        VALUES ($1, $2, $3, 2, 'ACTIVE', 'ALLOWED', 'CUSTOMER_CONSENT', $4)`,
      [randomUUID(), endpointId, identityId, crossConsentId]);
    }
  });

  return { context, identityId, endpointId, bindingId, rpConsentId };
}

async function seedCatalog(fixture: P07Fixture) {
  const districtId = randomUUID();
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const brandId = randomUUID();
  const brandVersionId = randomUUID();
  const modelId = randomUUID();
  const modelVersionId = randomUUID();
  const faultId = randomUUID();
  const faultVersionId = randomUUID();
  const phoneSourceId = randomUUID();
  const phoneSourceVersionId = randomUUID();

  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'Центральный', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
      [categoryId, `cat-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Стиральная машина', $3)`,
      [categoryVersionId, categoryId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [categoryId, categoryVersionId]);

    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'BRAND', $2)`,
      [brandId, `brd-${brandId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'TestBrand', $3)`,
      [brandVersionId, brandId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [brandId, brandVersionId]);

    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id, brand_id) VALUES ($1, 'MODEL', $2, $3, $4)`,
      [modelId, `mod-${modelId.slice(0, 8)}`, categoryId, brandId]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'WM-1000', $3)`,
      [modelVersionId, modelId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [modelId, modelVersionId]);

    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
      [faultId, `flt-${faultId.slice(0, 8)}`, categoryId]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Не сливает воду', $3)`,
      [faultVersionId, faultId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [faultId, faultVersionId]);

    await client.query(`INSERT INTO foundation.reference_entries (id, type, scope, city_id, code) VALUES ($1, 'REQUEST_SOURCE', 'COMPANY', NULL, $2)`,
      [phoneSourceId, `PHONE_${phoneSourceId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.reference_entry_versions (id, entry_id, type, city_id, version, label, valid_from, source_ref, reviewed_by)
      VALUES ($1, $2, 'REQUEST_SOURCE', NULL, 1, 'Телефон', clock_timestamp(), 'system:p07-04b', NULL)`,
    [phoneSourceVersionId, phoneSourceId]);
    await client.query(`UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`, [phoneSourceId, phoneSourceVersionId]);
  });

  return {
    districtId,
    categoryId,
    categoryVersionId,
    modelId,
    modelVersionId,
    faultId,
    faultVersionId,
    phoneSourceId,
    phoneSourceVersionId,
  };
}

async function submitChannelRequest(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  catalog: Awaited<ReturnType<typeof seedCatalog>>,
  owner: { readonly context: P07ChannelContext; readonly phone: string },
  options?: {
    readonly modelText?: string;
    readonly description?: string;
    readonly notes?: string;
    readonly draftId?: string;
    readonly attachmentIntentIds?: readonly string[];
  },
): Promise<{ readonly requestId: string; readonly publicNumber: string }> {
  const proof = makeChannelProof(owner.context, owner.phone);
  const out = await fixture.asRuntime((client) =>
    applyChannelSubmit(
      client,
      {
        ring,
        keySlots,
        policyId: fixture.policyId,
        activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
        city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
        workflow: () => Promise.resolve('wf-r2-p05-v1'),
        target: () => 'NEW',
        aggregate: async (tx, input) => {
          const cfg = { ring, keySlots, environment: keySlots.environment };
          await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contactRev'), 1, 'MESSENGER', input.contact);
          await writeChannelPreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'prefRev'), 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
          await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addrRev'), 1, {
            ...input.form.address,
            notes: options?.notes ?? 'SECRET INTERNAL STAFF NOTE',
          } as typeof input.form.address);
          await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'appRev'), 1, input.form.appliance, input.form.fault);
        },
      },
      {
        channel: owner.context,
        proof,
        idempotencyKey: randomUUID(),
        ...(options?.draftId ? { draftId: options.draftId } : {}),
        ...(options?.attachmentIntentIds ? { attachmentIntentIds: options.attachmentIntentIds } : {}),
        form: {
          appliance: {
            categoryId: catalog.categoryId,
            modelId: catalog.modelId,
            modelText: options?.modelText ?? 'Custom ModelText +79990001122',
          },
          fault: {
            faultIds: [catalog.faultId],
            description: options?.description ?? 'Private problem text: call +79990001122 at ul. Lenina 10',
          },
          address: {
            districtId: catalog.districtId,
            street: 'ул. Ленина',
            building: '10',
            apartment: '5',
          },
          preferredWindows: [{ from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z' }],
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      },
    ),
  );
  const { rows: [row] } = await fixture.migrator.query<{ id: string }>(
    `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
    [out.receipt.publicNumber],
  );
  return { requestId: must(row, 'reqRow').id, publicNumber: out.receipt.publicNumber };
}

p07DatabaseIntegration('P07-04b · Client projection HTTP, pagination, Q04-6, Q04-14 & Q04-17', () => {
  let fixture: P07Fixture;
  const ring = createKeyring();
  const keySlots = createMemoryKeySlots();
  let gate: RevocationRuntimeGate;
  let catalog: Awaited<ReturnType<typeof seedCatalog>>;
  let crossDocVersionId: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    gate = await initReadyGate(fixture);
    catalog = await seedCatalog(fixture);
    crossDocVersionId = await seedCrossDoc(fixture);
  });
  afterAll(async () => { await fixture.close(); });

  it('paginates /api/v1/client/history with 96-hex cursor across >1 batch and rejects stale visibilityDigest with 400 MALFORMED', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const ownerPhone = '+79994100001';
    const otherPhone = '+79994100002';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: ownerPhone });
    const other = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: otherPhone });

    // Join owner and other into a group, create 3 owner requests and 51 newer other requests
    // whose origin consent is then withdrawn so readGroupHistory must skip >1 SQL batch (batchSize=50).
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const preInv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: otherPhone,
      idempotencyKey: randomUUID(),
    });
    if (preInv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: other.context, proof: makeChannelProof(other.context, otherPhone) },
      token: preInv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const r1 = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: owner.context, phone: ownerPhone });
    const r2 = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: owner.context, phone: ownerPhone });
    const r3 = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: owner.context, phone: ownerPhone });
    for (let i = 0; i < 51; i += 1) {
      await submitChannelRequest(fixture, ring, keySlots, catalog, { context: other.context, phone: otherPhone });
    }
    await fixture.asRuntime(async (client) => {
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, session_id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
        SELECT $1, c.session_id, c.channel_endpoint_id, c.document_id, c.document_version_id, c.purpose,
               'REVOKED', c.legal_basis, c.source, $3, c.id
          FROM foundation.consent_records c WHERE c.id = $2`,
      [randomUUID(), other.rpConsentId, randomUUID()]);
    });

    const p1 = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/history?limit=2',
      context: owner.context,
    });
    expect(p1.status).toBe(200);
    expect(p1.headers['cache-control']).toContain('no-store');
    const page1 = (p1.body as { data: GroupHistoryPage }).data;
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.nextCursor).toMatch(/^[^~]+~\d+~[a-f0-9]{96}$/);

    const cursor1 = must(page1.nextCursor, 'page1.nextCursor');
    const p2 = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/history?limit=2&cursor=${encodeURIComponent(cursor1)}`,
      context: owner.context,
    });
    expect(p2.status).toBe(200);
    const page2 = (p2.body as { data: GroupHistoryPage }).data;
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();

    const collected = [...page1.items, ...page2.items].map((i) => i.publicNumber);
    expect(collected).toEqual([r3.publicNumber, r2.publicNumber, r1.publicNumber]);

    // Mutate group composition -> visibilityDigest changes -> old cursor must fail with 400 MALFORMED.
    const member = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: '+79994100003' });
    const grpRes = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/group', context: owner.context });
    const grpData = (grpRes.body as { data: { groupId: string; stateVersion: number; compositionVersion: string } }).data;
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grpData.groupId,
      ifMatch: grpData.compositionVersion,
      targetNumber: '+79994100003',
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeChannelProof(member.context, '+79994100003') },
      token: inv.linkToken,
      ifMatch: String(grpData.stateVersion),
      idempotencyKey: randomUUID(),
    });

    const stale = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/history?limit=2&cursor=${encodeURIComponent(cursor1)}`,
      context: owner.context,
    });
    expect(stale.status).toBe(400);
    expect((stale.body as { code: string }).code).toBe('MALFORMED');
  }, 30_000);

  it('serves GET /api/v1/client/requests/:handle with exact ClientProjection fields, Q04-6, Q04-14, Q04-17, Cache-Control & ETag', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const ownerPhone = '+79994200001';
    const readerPhone = '+79994200002';
    const ownerTg = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: ownerPhone });
    const reader = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: readerPhone });

    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: ownerTg.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: readerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: reader.context, proof: makeChannelProof(reader.context, readerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // Seed TG request.
    const tgReq = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: ownerTg.context, phone: ownerPhone });

    // Reader history gives handle to owner's TG request.
    const histRes = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: reader.context });
    expect(histRes.status).toBe(200);
    const readerItem = (histRes.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === tgReq.publicNumber);
    expect(readerItem).toBeDefined();

    // Default visibility: contactsVisible=false, addressVisible=false.
    // Q04-6: city shown, district=null, line=null; Q04-17: free-text hidden, catalog type/model visible.
    const cardDefault = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(must(readerItem, 'readerItem').requestHandle)}`,
      context: reader.context,
    });
    expect(cardDefault.status).toBe(200);
    expect(cardDefault.headers['cache-control']).toContain('no-store');
    expect(cardDefault.headers['etag']).toMatch(/^"p07-[A-Za-z0-9_-]+"$/);
    const proj0 = (cardDefault.body as { data: ClientProjection }).data;
    expect(Object.keys(proj0).sort()).toEqual([
      'address',
      'allowedCommands',
      'channel',
      'clientStatus',
      'compositionVersion',
      'contact',
      'createdAt',
      'desiredTime',
      'equipment',
      'facts',
      'files',
      'messages',
      'problemDescription',
      'publicNumber',
      'requestHandle',
      'timeline',
      'type',
      'updatedAt',
      'visibilityVersion',
    ].filter(Boolean).sort());
    expect(proj0.requestHandle).not.toBe(tgReq.requestId);
    expect(proj0.channel).toBe('TG');
    expect(proj0.address).toEqual({ city: 'Synthetic P07 city', district: null, line: null });
    expect(proj0.contact).toBeNull();
    expect(proj0.equipment).toEqual({ type: 'Стиральная машина', model: 'WM-1000' });
    expect(proj0.problemDescription).toBe('Не сливает воду');

    // Q04-17: (contactsVisible=true, addressVisible=false) still hides free-text & district/line.
    const vis0 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/visibility-settings', context: ownerTg.context });
    const put1 = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: ownerTg.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(vis0.headers['etag'], 'vis0.etag') },
      body: { addressVisible: false, contactsVisible: true, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });
    expect(put1.status).toBe(200);

    const hist1 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: reader.context });
    const handle1 = must((hist1.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === tgReq.publicNumber), 'handle1').requestHandle;
    const card1 = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(handle1)}`, context: reader.context });
    expect(card1.status).toBe(200);
    const proj1 = (card1.body as { data: ClientProjection }).data;
    expect(proj1.contact).toEqual({ name: 'Иван Тестов', phone: ownerPhone });
    expect(proj1.address).toEqual({ city: 'Synthetic P07 city', district: null, line: null });
    expect(proj1.problemDescription).toBe('Не сливает воду');

    // Q04-17: (contactsVisible=false, addressVisible=true) shows district+line (without notes!), still hides free-text.
    const put2 = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: ownerTg.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(put1.headers['etag'], 'put1.etag') },
      body: { addressVisible: true, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });
    expect(put2.status).toBe(200);

    const hist2 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: reader.context });
    const handle2 = must((hist2.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === tgReq.publicNumber), 'handle2').requestHandle;
    const card2 = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(handle2)}`, context: reader.context });
    expect(card2.status).toBe(200);
    const proj2 = (card2.body as { data: ClientProjection }).data;
    expect(proj2.contact).toBeNull();
    expect(proj2.address.city).toBe('Synthetic P07 city');
    expect(proj2.address.district).toBe('Центральный');
    expect(proj2.address.line).toContain('ул. Ленина');
    expect(proj2.address.line).not.toContain('SECRET INTERNAL STAFF NOTE');
    expect(proj2.problemDescription).toBe('Не сливает воду');

    // Q04-17: (contactsVisible=true, addressVisible=true) unlocks free-text problemDescription!
    const put3 = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: ownerTg.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(put2.headers['etag'], 'put2.etag') },
      body: { addressVisible: true, contactsVisible: true, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });
    expect(put3.status).toBe(200);

    const hist3 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: reader.context });
    const handle3 = must((hist3.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === tgReq.publicNumber), 'handle3').requestHandle;
    const card3 = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(handle3)}`, context: reader.context });
    expect(card3.status).toBe(200);
    const proj3 = (card3.body as { data: ClientProjection }).data;
    expect(proj3.equipment).toEqual({ type: 'Стиральная машина', model: 'WM-1000 (Custom ModelText +79990001122)' });
    expect(proj3.problemDescription).toBe('Не сливает воду; Private problem text: call +79990001122 at ul. Lenina 10');

    // OWN reader sees full address, contact, and free-text even when settings are all false.
    const put4 = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: ownerTg.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(put3.headers['etag'], 'put3.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });
    expect(put4.status).toBe(200);
    const ownHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: ownerTg.context });
    const ownHandle = must((ownHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === tgReq.publicNumber), 'ownHandle').requestHandle;
    const ownCard = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(ownHandle)}`, context: ownerTg.context });
    expect(ownCard.status).toBe(200);
    const ownProj = (ownCard.body as { data: ClientProjection }).data;
    expect(ownProj.contact).toEqual({ name: 'Иван Тестов', phone: ownerPhone });
    expect(ownProj.address.district).toBe('Центральный');
    expect(ownProj.address.line).toContain('ул. Ленина');
    expect(ownProj.equipment).toEqual({ type: 'Стиральная машина', model: 'WM-1000 (Custom ModelText +79990001122)' });
    expect(ownProj.problemDescription).toBe('Не сливает воду; Private problem text: call +79990001122 at ul. Lenina 10');

    // Q04-17: modelText without modelId + otherDescription with description.
    const noModelOut = await fixture.asRuntime((client) =>
      applyChannelSubmit(
        client,
        {
          ring,
          keySlots,
          policyId: fixture.policyId,
          activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
          city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
          workflow: () => Promise.resolve('wf-r2-p05-v1'),
          target: () => 'NEW',
          aggregate: async (tx, input) => {
            const cfg = { ring, keySlots, environment: keySlots.environment };
            await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contactRev'), 1, 'MESSENGER', input.contact);
            await writeChannelPreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'prefRev'), 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
            await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addrRev'), 1, input.form.address);
            await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'appRev'), 1, input.form.appliance, input.form.fault);
          },
        },
        {
          channel: ownerTg.context,
          proof: makeChannelProof(ownerTg.context, ownerPhone),
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId: catalog.categoryId, modelText: 'CustomModelNoId' },
            fault: { faultIds: [catalog.faultId], description: 'DescPart', otherDescription: 'OtherPart' },
            address: { districtId: catalog.districtId, street: 'ул. Ленина', building: '10' },
            preferredWindows: [{ from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );
    const histNoModelHidden = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: reader.context });
    const handleNoModelHidden = must((histNoModelHidden.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === noModelOut.receipt.publicNumber), 'handleNoModelHidden').requestHandle;
    const cardNoModelHidden = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(handleNoModelHidden)}`, context: reader.context });
    expect(cardNoModelHidden.status).toBe(200);
    const projNoModelHidden = (cardNoModelHidden.body as { data: ClientProjection }).data;
    expect(projNoModelHidden.equipment.model).toBeNull();
    expect(projNoModelHidden.problemDescription).toBe('Не сливает воду');

    const putShowDetails = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: ownerTg.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(put4.headers['etag'], 'put4.etag') },
      body: { addressVisible: true, contactsVisible: true, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });
    expect(putShowDetails.status).toBe(200);
    const histNoModelShown = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: reader.context });
    const handleNoModelShown = must((histNoModelShown.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === noModelOut.receipt.publicNumber), 'handleNoModelShown').requestHandle;
    const cardNoModelShown = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(handleNoModelShown)}`, context: reader.context });
    expect(cardNoModelShown.status).toBe(200);
    const projNoModelShown = (cardNoModelShown.body as { data: ClientProjection }).data;
    expect(projNoModelShown.equipment.model).toBe('CustomModelNoId');
    expect(projNoModelShown.problemDescription).toBe('Не сливает воду; DescPart; OtherPart');

    // Q04-14: MAX channel.
    const maxPhone = '+79994200003';
    const maxOwner = await seedAccount(fixture, ring, keySlots, {
      provider: 'MAX',
      phone: maxPhone,
      crossMode: 'ALLOWED',
      crossDocVersionId,
    });
    const maxReq = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: maxOwner.context, phone: maxPhone });
    const maxHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: maxOwner.context });
    const maxHandle = must((maxHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === maxReq.publicNumber), 'maxHandle').requestHandle;
    const maxCard = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(maxHandle)}`, context: maxOwner.context });
    expect(maxCard.status).toBe(200);
    expect((maxCard.body as { data: ClientProjection }).data.channel).toBe('MAX');

    // Q04-14: VK channel.
    const vkPhone = '+79994200004';
    const vkOwner = await seedAccount(fixture, ring, keySlots, { provider: 'VK', phone: vkPhone });
    const vkReqId = randomUUID();
    await fixture.basis(async (client) => {
      const custId = randomUUID();
      const contactId = randomUUID();
      const addrId = randomUUID();
      const appId = randomUUID();
      const prefId = randomUUID();
      const evId = randomUUID();
      const corrId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const proofId = randomUUID();
      const srcId = randomUUID();
      const srcVerId = randomUUID();
      await client.query(`INSERT INTO foundation.reference_entries (id, type, scope, city_id, code) VALUES ($1, 'REQUEST_SOURCE', 'COMPANY', NULL, $2)`,
        [srcId, `VK_SRC_${srcId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.reference_entry_versions (id, entry_id, type, city_id, version, label, valid_from, source_ref, reviewed_by)
        VALUES ($1, $2, 'REQUEST_SOURCE', NULL, 1, 'VK Bot', clock_timestamp(), 'system:p07-04b', NULL)`, [srcVerId, srcId]);
      await client.query(`UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`, [srcId, srcVerId]);
      await client.query(`INSERT INTO foundation.customers(id) VALUES ($1)`, [custId]);
      await client.query(`
        INSERT INTO foundation.requests
          (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id, type, status,
           current_contact_revision_id, current_address_revision_id, current_appliance_revision_id, current_preference_revision_id)
        VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'NEW', $6, $7, $8, $9)`,
      [vkReqId, custId, fixture.cityId, fixture.cityVersionId, fixture.policyId, contactId, addrId, appId, prefId]);
      const vkPayloads: readonly [string, 'CONTACT' | 'ADDRESS' | 'DETAILS', unknown][] = [
        [contactId, 'CONTACT', { name: 'VK Client', phone: vkPhone }],
        [addrId, 'ADDRESS', { street: 'ул. ВК', building: '1' }],
        [appId, 'DETAILS', { description: 'VK description text' }],
      ];
      for (const [cellId, kind, val] of vkPayloads) {
        const ref = { environment: 'SYNTHETIC', requestId: vkReqId, cellId, kind, revision: 1 };
        const pt = Buffer.from(JSON.stringify(val).padEnd(16, ' '), 'utf8');
        const sealed = sealManagedPayload(ref, ring, pt);
        pt.fill(0);
        await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
        await client.query(`
          INSERT INTO foundation.request_payload_cells
            (id, request_id, kind, revision, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)`,
        [cellId, vkReqId, kind, MANAGED_PAYLOAD_KEY_MARKER, Buffer.alloc(0), sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
      }
      await client.query(`INSERT INTO foundation.request_contact_revisions (id, request_id, revision, mode, payload_cell_id) VALUES ($1, $2, 1, 'MESSENGER', $1)`,
        [contactId, vkReqId]);
      await client.query(`INSERT INTO foundation.request_address_revisions (id, request_id, revision, payload_cell_id) VALUES ($1, $2, 1, $1)`,
        [addrId, vkReqId]);
      await client.query(`INSERT INTO foundation.request_appliance_revisions (id, request_id, revision, category_id, category_version_id, payload_cell_id) VALUES ($1, $2, 1, $3, $4, $1)`,
        [appId, vkReqId, catalog.categoryId, catalog.categoryVersionId]);
      await client.query(`INSERT INTO foundation.request_preference_revisions (id, request_id, revision, preferred_windows, contact_mode) VALUES ($1, $2, 1, '[]'::jsonb, 'MESSENGER')`,
        [prefId, vkReqId]);
      await client.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [vkReqId, srcId, srcVerId]);
      const vkDetails = JSON.stringify({ requestId: vkReqId, status: 'NEW', version: 1 });
      await client.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_channel_endpoint_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'C', $5, 1, $6, $7::jsonb)`,
      [evId, vkReqId, `C:${vkOwner.endpointId}`, randomUUID(), vkOwner.endpointId, corrId, vkDetails]);
      await client.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'CreateRepair', $2, $3::jsonb)`,
        [auditId, corrId, vkDetails]);
      await client.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, evId, JSON.stringify({ requestId: vkReqId, version: 1 })]);
      await client.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 1, $3, 'CreateRepair', 'hmac-2026-01', $4, 'NEW', $5, $6)`,
      [evId, vkReqId, corrId, randomBytes(32), auditId, outboxId]);
      const vkDig = numberDigest(ring, 'SYNTHETIC', vkPhone).digest;
      await client.query(`
        INSERT INTO foundation.channel_proofs
          (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
        VALUES ($1, $2, $3, 'SYNTHETIC_TEST', $4, $5, 'SYNTHETIC', clock_timestamp() - interval '60 seconds',
          clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [proofId, vkOwner.context.connectionId, vkOwner.endpointId, vkDig, randomBytes(32).toString('hex')]);
      await client.query(`UPDATE foundation.channel_proofs SET state = 'CONSUMED', consumed_by_request_id = $2 WHERE id = $1`, [proofId, vkReqId]);
      await client.query(`
        INSERT INTO foundation.request_channel_origins
          (request_id, provider, connection_id, endpoint_id, identity_id, proof_id, consent_id, binding_id)
        VALUES ($1, 'VK', $2, $3, $4, $5, $6, $7)`,
      [vkReqId, vkOwner.context.connectionId, vkOwner.endpointId, vkOwner.identityId, proofId, vkOwner.rpConsentId, vkOwner.bindingId]);
      await client.query(`INSERT INTO foundation.request_call_policies (request_id, mode, source, event_id) VALUES ($1, 'DO_NOT_CALL', 'CUSTOMER_CHANNEL', $2)`,
        [vkReqId, evId]);
    });
    const { rows: [vkRow] } = await fixture.migrator.query<{ public_number: string }>(`SELECT public_number::text FROM foundation.requests WHERE id = $1`, [vkReqId]);
    const vkHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: vkOwner.context });
    const vkHandle = must((vkHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === must(vkRow, 'vkRow').public_number), 'vkHandle').requestHandle;
    const vkCard = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(vkHandle)}`, context: vkOwner.context });
    expect(vkCard.status).toBe(200);
    expect((vkCard.body as { data: ClientProjection }).data.channel).toBe('VK');

    // Q04-14: PHONE channel (A3 BindPhoneRequestEndpoint).
    const phoneNum = '+79994200005';
    const sessionId = randomUUID();
    const formConsentId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.request_sessions(id, secret_hash, intake_city_id, intake_city_version_id, expires_at)
        VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 hour')`,
      [sessionId, createHash('sha256').update(sessionId, 'utf8').digest('hex'), fixture.cityId, fixture.cityVersionId]);
      await client.query(`INSERT INTO foundation.consent_records(id, session_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
        SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'FORM', $3
          FROM foundation.legal_document_versions v WHERE v.id = $4`,
      [formConsentId, sessionId, randomUUID(), fixture.consentDocumentVersionId]);
    });
    const pPorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC' as const,
      codeTtlMs: 30 * 60_000,
      invitationTtlMs: 60 * 60_000,
      draftTtlMs: 7 * 86_400_000,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      serviceNumber: () => Promise.resolve('+79000000000'),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null, invitationIssue: null, invitationRedeem: null },
      draftSource: () => Promise.resolve({ entryId: catalog.phoneSourceId, versionId: catalog.phoneSourceVersionId }),
      contactNumberDigest: () => Promise.resolve(numberDigest(ring, 'SYNTHETIC', phoneNum).digest),
    };
    const prelim = await fixture.asRuntime((client) => createPreliminary(client, pPorts, {
      key: randomUUID(),
      sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      draft: {
        appliance: { categoryId: catalog.categoryId, modelText: 'Phone Model' },
        fault: { faultIds: [], otherDescription: 'Phone fault' },
        address: { street: 'ул. Мира', building: '1' },
        preferredWindows: [{ from: '2026-12-10T09:00:00.000Z', to: '2026-12-10T12:00:00.000Z' }],
        noCall: false,
        consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceId: formConsentId },
      },
    }));
    const written: { revisionId?: string } = {};
    const redeemed = await fixture.asRuntime((client) => redeemPreliminary(client, pPorts, {
      preliminaryId: prelim.preliminaryId,
      code: prelim.code,
      staffId: fixture.staffId,
      cityId: fixture.cityId,
      key: randomUUID(),
      ifMatch: prelim.version,
      contact: { name: 'Phone Client', phone: phoneNum },
      source: 'PHONE',
    }, async (tx, input) => {
      const requestId = randomUUID();
      const customerId = randomUUID();
      const eventId = randomUUID();
      const correlationId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const contactId = randomUUID();
      const preferenceId = randomUUID();
      const addressId = randomUUID();
      const applianceId = randomUUID();
      const details = JSON.stringify({ requestId, status: 'NEW', version: 1, ...input.extraDetails });
      await tx.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
      const { rows: [req] } = await tx.query<{ public_number: string }>(`
        INSERT INTO foundation.requests
          (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id,
           type, status, current_contact_revision_id, current_address_revision_id, current_appliance_revision_id, current_preference_revision_id)
        VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'NEW', $6, $7, $8, $9)
        RETURNING public_number::text`,
      [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId, contactId, addressId, applianceId, preferenceId]);
      const payloads: readonly [string, 'CONTACT' | 'ADDRESS' | 'DETAILS', unknown][] = [
        [contactId, 'CONTACT', { name: input.contact.name, phone: input.contact.phone }],
        [addressId, 'ADDRESS', { street: 'ул. Мира', building: '1' }],
        [applianceId, 'DETAILS', { modelText: 'Phone Model', otherDescription: 'Phone fault' }],
      ];
      for (const [cellId, kind, val] of payloads) {
        const ref = { environment: 'SYNTHETIC', requestId, cellId, kind, revision: 1 };
        const pt = Buffer.from(JSON.stringify(val).padEnd(16, ' '), 'utf8');
        const sealed = sealManagedPayload(ref, ring, pt);
        pt.fill(0);
        await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
        await tx.query(`
          INSERT INTO foundation.request_payload_cells
            (id, request_id, kind, revision, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)`,
        [cellId, requestId, kind, MANAGED_PAYLOAD_KEY_MARKER, Buffer.alloc(0), sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
      }
      await tx.query(`INSERT INTO foundation.request_contact_revisions (id, request_id, revision, mode, payload_cell_id) VALUES ($1, $2, 1, 'PHONE', $1)`,
        [contactId, requestId]);
      await tx.query(`INSERT INTO foundation.request_address_revisions (id, request_id, revision, payload_cell_id) VALUES ($1, $2, 1, $1)`,
        [addressId, requestId]);
      await tx.query(`INSERT INTO foundation.request_appliance_revisions (id, request_id, revision, category_id, category_version_id, payload_cell_id) VALUES ($1, $2, 1, $3, $4, $1)`,
        [applianceId, requestId, catalog.categoryId, catalog.categoryVersionId]);
      await tx.query(`INSERT INTO foundation.request_preference_revisions (id, request_id, revision, preferred_windows, contact_mode) VALUES ($1, $2, 1, '[]'::jsonb, 'PHONE')`,
        [preferenceId, requestId]);
      await tx.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [requestId, catalog.phoneSourceId, catalog.phoneSourceVersionId]);
      const evidenceId = randomUUID();
      const phoneEvidenceId = randomUUID();
      await tx.query(`
        INSERT INTO foundation.request_staff_evidence (id, request_id, staff_id, purpose, procedure_revision, valid_until)
        VALUES ($1, $2, $3, 'MANUAL_INTAKE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour'),
               ($4, $2, $3, 'PHONE_GIVE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour')`,
      [evidenceId, requestId, input.staffId, phoneEvidenceId]);
      await tx.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_staff_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'STAFF', $5, 1, $6, $7::jsonb)`,
      [eventId, requestId, `STAFF:${input.staffId}`, randomUUID(), input.staffId, correlationId, details]);
      await tx.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'CreateRepair', $2, $3::jsonb)`,
        [auditId, correlationId, details]);
      await tx.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
      await tx.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 1, $3, 'CreateRepair', 'hmac-2026-01', $4, 'NEW', $5, $6)`,
      [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
      await tx.query(`
        INSERT INTO foundation.phone_permission_events (id, request_id, contact_revision_id, action, event_id, staff_evidence_id)
        VALUES ($1, $2, $3, 'GIVEN', $4, $5)`,
      [randomUUID(), requestId, contactId, eventId, phoneEvidenceId]);
      written.revisionId = contactId;
      return { eventId, requestId, status: 'NEW', publicNumber: must(req, 'req').public_number, version: 1, applied: true };
    }));
    const staffTag = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, redeemed.requestId, false);
      return requestRepresentation('STAFF', must(r, 'staff requestRow'), true).etag;
    });
    const invitedPhone = await fixture.asRuntime((client) => issuePhoneLink(client, pPorts, {
      requestId: redeemed.requestId,
      contactRevisionId: must(written.revisionId, 'written.revisionId'),
      staffId: fixture.staffId,
      callRef: `call-${randomUUID()}`,
      key: randomUUID(),
      ifMatch: staffTag,
    }));
    const phoneCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: ownerTg.context.connectionId,
      subject: `tg-phone-${randomUUID().slice(0, 8)}`,
      displayName: 'Phone Client',
      environment: 'SYNTHETIC',
    };
    const cTag = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, redeemed.requestId, false);
      return requestRepresentation('C', must(r, 'c requestRow'), true).etag;
    });
    await fixture.asRuntime((client) => bindPhoneEndpoint(client, pPorts, {
      invitationId: invitedPhone.invitationId,
      token: invitedPhone.token,
      channel: phoneCtx,
      proof: makeChannelProof(phoneCtx, phoneNum),
      key: randomUUID(),
      acceptedTerms: true,
      consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: cTag,
    }));
    const phoneHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: phoneCtx });
    const phoneHandle = must((phoneHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === redeemed.publicNumber), 'phoneHandle').requestHandle;
    const phoneCard = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(phoneHandle)}`, context: phoneCtx });
    expect(phoneCard.status).toBe(200);
    expect((phoneCard.body as { data: ClientProjection }).data.channel).toBe('SITE');

    // Q04-14: Direct STAFF manual intake (without intake_preliminary_conversions) -> channel === 'PHONE'.
    const directPhoneNum = '+79994200007';
    const directReqId = randomUUID();
    const directContactRevId = randomUUID();
    await fixture.basis(async (tx) => {
      const customerId = randomUUID();
      const addrId = randomUUID();
      const appId = randomUUID();
      const prefId = randomUUID();
      const eventId = randomUUID();
      const corrId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const evidenceId = randomUUID();
      const phoneEvidenceId = randomUUID();
      const details = JSON.stringify({ requestId: directReqId, status: 'NEW', version: 1 });
      await tx.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
      await tx.query(`
        INSERT INTO foundation.requests
          (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id,
           type, status, current_contact_revision_id, current_address_revision_id, current_appliance_revision_id, current_preference_revision_id)
        VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'NEW', $6, $7, $8, $9)`,
      [directReqId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId, directContactRevId, addrId, appId, prefId]);
      const payloads: readonly [string, 'CONTACT' | 'ADDRESS' | 'DETAILS', unknown][] = [
        [directContactRevId, 'CONTACT', { name: 'Direct Phone Client', phone: directPhoneNum }],
        [addrId, 'ADDRESS', { street: 'ул. Прямая', building: '2' }],
        [appId, 'DETAILS', { modelText: 'Direct Model', otherDescription: 'Direct fault' }],
      ];
      for (const [cellId, kind, val] of payloads) {
        const ref = { environment: 'SYNTHETIC', requestId: directReqId, cellId, kind, revision: 1 };
        const pt = Buffer.from(JSON.stringify(val).padEnd(16, ' '), 'utf8');
        const sealed = sealManagedPayload(ref, ring, pt);
        pt.fill(0);
        await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
        await tx.query(`
          INSERT INTO foundation.request_payload_cells
            (id, request_id, kind, revision, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)`,
        [cellId, directReqId, kind, MANAGED_PAYLOAD_KEY_MARKER, Buffer.alloc(0), sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
      }
      await tx.query(`INSERT INTO foundation.request_contact_revisions (id, request_id, revision, mode, payload_cell_id) VALUES ($1, $2, 1, 'PHONE', $1)`,
        [directContactRevId, directReqId]);
      await tx.query(`INSERT INTO foundation.request_address_revisions (id, request_id, revision, payload_cell_id) VALUES ($1, $2, 1, $1)`,
        [addrId, directReqId]);
      await tx.query(`INSERT INTO foundation.request_appliance_revisions (id, request_id, revision, category_id, category_version_id, payload_cell_id) VALUES ($1, $2, 1, $3, $4, $1)`,
        [appId, directReqId, catalog.categoryId, catalog.categoryVersionId]);
      await tx.query(`INSERT INTO foundation.request_preference_revisions (id, request_id, revision, preferred_windows, contact_mode) VALUES ($1, $2, 1, '[]'::jsonb, 'PHONE')`,
        [prefId, directReqId]);
      await tx.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [directReqId, catalog.phoneSourceId, catalog.phoneSourceVersionId]);
      await tx.query(`
        INSERT INTO foundation.request_staff_evidence (id, request_id, staff_id, purpose, procedure_revision, valid_until)
        VALUES ($1, $2, $3, 'MANUAL_INTAKE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour'),
               ($4, $2, $3, 'PHONE_GIVE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour')`,
      [evidenceId, directReqId, fixture.staffId, phoneEvidenceId]);
      await tx.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_staff_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'STAFF', $5, 1, $6, $7::jsonb)`,
      [eventId, directReqId, `STAFF:${fixture.staffId}`, randomUUID(), fixture.staffId, corrId, details]);
      await tx.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'CreateRepair', $2, $3::jsonb)`,
        [auditId, corrId, details]);
      await tx.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, eventId, JSON.stringify({ requestId: directReqId, version: 1 })]);
      await tx.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 1, $3, 'CreateRepair', 'hmac-2026-01', $4, 'NEW', $5, $6)`,
      [eventId, directReqId, corrId, randomBytes(32), auditId, outboxId]);
      await tx.query(`
        INSERT INTO foundation.phone_permission_events (id, request_id, contact_revision_id, action, event_id, staff_evidence_id)
        VALUES ($1, $2, $3, 'GIVEN', $4, $5)`,
      [randomUUID(), directReqId, directContactRevId, eventId, phoneEvidenceId]);
    });
    const directStaffTag = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, directReqId, false);
      return requestRepresentation('STAFF', must(r, 'direct staff requestRow'), true).etag;
    });
    const directPPorts = {
      ...pPorts,
      contactNumberDigest: () => Promise.resolve(numberDigest(ring, 'SYNTHETIC', directPhoneNum).digest),
    };
    const directInvitedPhone = await fixture.asRuntime((client) => issuePhoneLink(client, directPPorts, {
      requestId: directReqId,
      contactRevisionId: directContactRevId,
      staffId: fixture.staffId,
      callRef: `call-${randomUUID()}`,
      key: randomUUID(),
      ifMatch: directStaffTag,
    }));
    const directPhoneCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: ownerTg.context.connectionId,
      subject: `tg-direct-${randomUUID().slice(0, 8)}`,
      displayName: 'Direct Phone Client',
      environment: 'SYNTHETIC',
    };
    const directCTag = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, directReqId, false);
      return requestRepresentation('C', must(r, 'direct c requestRow'), true).etag;
    });
    await fixture.asRuntime((client) => bindPhoneEndpoint(client, directPPorts, {
      invitationId: directInvitedPhone.invitationId,
      token: directInvitedPhone.token,
      channel: directPhoneCtx,
      proof: makeChannelProof(directPhoneCtx, directPhoneNum),
      key: randomUUID(),
      acceptedTerms: true,
      consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: directCTag,
    }));
    const { rows: [directReqRow] } = await fixture.migrator.query<{ public_number: string }>(
      `SELECT public_number::text FROM foundation.requests WHERE id = $1`,
      [directReqId],
    );
    const directHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: directPhoneCtx });
    const directHandle = must((directHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === must(directReqRow, 'directReqRow').public_number), 'directHandle').requestHandle;
    const directCard = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(directHandle)}`, context: directPhoneCtx });
    expect(directCard.status).toBe(200);
    expect((directCard.body as { data: ClientProjection }).data.channel).toBe('PHONE');

    // Q04-14: SITE channel (A1 CompleteChannelLink / request_session_submits).
    const siteReqId = randomUUID();
    const siteSessionId = randomUUID();
    const catChoiceId = randomUUID();
    const optChoiceId = randomUUID();
    const siteOwner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: '+79994200006' });
    await fixture.basis(async (client) => {
      const custId = randomUUID();
      const contactId = randomUUID();
      const addrId = randomUUID();
      const appId = randomUUID();
      const prefId = randomUUID();
      const formConsentId = randomUUID();
      const ev1Id = randomUUID();
      const corr1Id = randomUUID();
      const audit1Id = randomUUID();
      const outbox1Id = randomUUID();
      const srcId = randomUUID();
      const srcVerId = randomUUID();

      await client.query(`INSERT INTO foundation.reference_entries (id, type, scope, city_id, code) VALUES ($1, 'REQUEST_SOURCE', 'COMPANY', NULL, $2)`,
        [srcId, `SITE_SRC_${srcId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.reference_entry_versions (id, entry_id, type, city_id, version, label, valid_from, source_ref, reviewed_by)
        VALUES ($1, $2, 'REQUEST_SOURCE', NULL, 1, 'Сайт', clock_timestamp(), 'system:p07-04b', NULL)`, [srcVerId, srcId]);
      await client.query(`UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`, [srcId, srcVerId]);
      await client.query(`INSERT INTO foundation.customers(id) VALUES ($1)`, [custId]);
      await client.query(`
        INSERT INTO foundation.requests
          (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id, type, status,
           current_contact_revision_id, current_address_revision_id, current_appliance_revision_id, current_preference_revision_id)
        VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'WAITING_TELEGRAM_LINK', $6, $7, $8, $9)`,
      [siteReqId, custId, fixture.cityId, fixture.cityVersionId, fixture.policyId, contactId, addrId, appId, prefId]);
      const sitePayloads: readonly [string, 'CONTACT' | 'ADDRESS' | 'DETAILS', unknown][] = [
        [contactId, 'CONTACT', { name: 'Site Client', phone: '+79994200006' }],
        [addrId, 'ADDRESS', { street: 'ул. Сайта', building: '2' }],
        [appId, 'DETAILS', { description: 'Site description text' }],
      ];
      for (const [cellId, kind, val] of sitePayloads) {
        const ref = { environment: 'SYNTHETIC', requestId: siteReqId, cellId, kind, revision: 1 };
        const pt = Buffer.from(JSON.stringify(val).padEnd(16, ' '), 'utf8');
        const sealed = sealManagedPayload(ref, ring, pt);
        pt.fill(0);
        await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
        await client.query(`
          INSERT INTO foundation.request_payload_cells
            (id, request_id, kind, revision, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)`,
        [cellId, siteReqId, kind, MANAGED_PAYLOAD_KEY_MARKER, Buffer.alloc(0), sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
      }
      await client.query(`INSERT INTO foundation.request_contact_revisions (id, request_id, revision, mode, payload_cell_id) VALUES ($1, $2, 1, 'MESSENGER', $1)`,
        [contactId, siteReqId]);
      await client.query(`INSERT INTO foundation.request_address_revisions (id, request_id, revision, payload_cell_id) VALUES ($1, $2, 1, $1)`,
        [addrId, siteReqId]);
      await client.query(`INSERT INTO foundation.request_appliance_revisions (id, request_id, revision, category_id, category_version_id, payload_cell_id) VALUES ($1, $2, 1, $3, $4, $1)`,
        [appId, siteReqId, catalog.categoryId, catalog.categoryVersionId]);
      await client.query(`INSERT INTO foundation.request_preference_revisions (id, request_id, revision, preferred_windows, contact_mode) VALUES ($1, $2, 1, '[]'::jsonb, 'MESSENGER')`,
        [prefId, siteReqId]);
      await client.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [siteReqId, srcId, srcVerId]);
      await client.query(`INSERT INTO foundation.request_channel_choices (request_id, provider, catalog_version_id, option_version_id, readiness_basis_id)
        VALUES ($1, 'TG', $2, $3, $4)`, [siteReqId, catChoiceId, optChoiceId, randomUUID()]);
      await client.query(`INSERT INTO foundation.request_sessions (id, secret_hash, intake_city_id, intake_city_version_id, expires_at)
        VALUES ($1, $2, $3, $4, clock_timestamp() + interval '1 hour')`,
      [siteSessionId, createHash('sha256').update(siteSessionId, 'utf8').digest('hex'), fixture.cityId, fixture.cityVersionId]);
      await client.query(`INSERT INTO foundation.consent_records (id, session_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
        SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'FORM', $3
          FROM foundation.legal_document_versions v WHERE v.id = $4`,
      [formConsentId, siteSessionId, randomUUID(), fixture.consentDocumentVersionId]);
      const d1 = JSON.stringify({ requestId: siteReqId, status: 'WAITING_TELEGRAM_LINK', version: 1 });
      await client.query(`INSERT INTO foundation.request_events (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_session_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'F', $5, 1, $6, $7::jsonb)`,
      [ev1Id, siteReqId, `F:${siteSessionId}`, randomUUID(), siteSessionId, corr1Id, d1]);
      await client.query(`INSERT INTO foundation.audit_logs (id, operation, correlation_id, details) VALUES ($1, 'CreateRepair', $2, $3::jsonb)`, [audit1Id, corr1Id, d1]);
      await client.query(`INSERT INTO foundation.outbox_events (id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outbox1Id, ev1Id, JSON.stringify({ requestId: siteReqId, version: 1 })]);
      await client.query(`INSERT INTO foundation.request_command_receipts (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 1, $3, 'CreateRepair', 'hmac-2026-01', $4, 'WAITING_TELEGRAM_LINK', $5, $6)`,
      [ev1Id, siteReqId, corr1Id, randomBytes(32), audit1Id, outbox1Id]);
      await client.query(`INSERT INTO foundation.request_session_submits (session_id, request_id, customer_id, intake_city_id, intake_city_version_id, consent_id, document_id, document_version_id, event_id, submit_command)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'CreateRepair')`,
      [siteSessionId, siteReqId, custId, fixture.cityId, fixture.cityVersionId, formConsentId, fixture.consentDocumentId, fixture.consentDocumentVersionId, ev1Id]);
    });

    await fixture.basis(async (client) => {
      const proofId = randomUUID();
      const chId = randomUUID();
      const ev2Id = randomUUID();
      const corr2Id = randomUUID();
      const audit2Id = randomUUID();
      const outbox2Id = randomUUID();
      const dig = numberDigest(ring, 'SYNTHETIC', '+79994200006').digest;

      await client.query(`
        INSERT INTO foundation.channel_proofs
          (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
        VALUES ($1, $2, $3, 'TG_CONTACT_REQUEST', $4, $5, 'TG_USER_ID_MATCH', clock_timestamp() - interval '60 seconds',
          clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [proofId, siteOwner.context.connectionId, siteOwner.endpointId, dig, randomBytes(32).toString('hex')]);
      await client.query(`
        INSERT INTO foundation.channel_link_challenges
          (id, request_id, session_id, provider, connection_id, catalog_version_id, option_version_id, token_hash, token_key_id, expires_at, state)
        VALUES ($1, $2, $3, 'TG', $4, $5, $6, $7, 'hmac-2026-01', clock_timestamp() + interval '1 hour', 'ISSUED')`,
      [chId, siteReqId, siteSessionId, siteOwner.context.connectionId, catChoiceId, optChoiceId, randomBytes(32)]);
      await client.query(`
        UPDATE foundation.channel_link_challenges
           SET state = 'CANDIDATE', candidate_version = 1, candidate_endpoint_id = $2,
               candidate_proof_id = $3, candidate_digest = $4, candidate_mask = '+7999***0006', claimed_at = clock_timestamp()
         WHERE id = $1`,
      [chId, siteOwner.endpointId, proofId, dig]);
      await client.query(`UPDATE foundation.requests SET status = 'MANAGER_REVIEW' WHERE id = $1`, [siteReqId]);
      const d2 = JSON.stringify({ requestId: siteReqId, status: 'MANAGER_REVIEW', version: 2 });
      await client.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_session_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CompleteChannelLink', $3, 'CompleteChannelLink', $4, 'F', $5, 2, $6, $7::jsonb)`,
      [ev2Id, siteReqId, `F:${siteSessionId}`, randomUUID(), siteSessionId, corr2Id, d2]);
      await client.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'CompleteChannelLink', $2, $3::jsonb)`,
        [audit2Id, corr2Id, d2]);
      await client.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outbox2Id, ev2Id, JSON.stringify({ requestId: siteReqId, version: 2 })]);
      await client.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 2, $3, 'CompleteChannelLink', 'hmac-2026-01', $4, 'MANAGER_REVIEW', $5, $6)`,
      [ev2Id, siteReqId, corr2Id, randomBytes(32), audit2Id, outbox2Id]);
      await client.query(`
        INSERT INTO foundation.channel_link_completions
          (request_id, challenge_id, event_id, endpoint_id, binding_id, proof_id, consent_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [siteReqId, chId, ev2Id, siteOwner.endpointId, siteOwner.bindingId, proofId, siteOwner.rpConsentId]);
      await client.query(`
        INSERT INTO foundation.request_channel_origins
          (request_id, provider, connection_id, endpoint_id, identity_id, proof_id, consent_id, binding_id)
        VALUES ($1, 'TG', $2, $3, $4, $5, $6, $7)`,
      [siteReqId, siteOwner.context.connectionId, siteOwner.endpointId, siteOwner.identityId, proofId, siteOwner.rpConsentId, siteOwner.bindingId]);
      await client.query(`UPDATE foundation.channel_proofs SET state = 'CONSUMED', consumed_by_request_id = $2 WHERE id = $1`, [proofId, siteReqId]);
      await client.query(`UPDATE foundation.channel_link_challenges SET state = 'CONFIRMED', consumed_event_id = $2, consumed_at = clock_timestamp() WHERE id = $1`,
      [chId, ev2Id]);
    });
    const { rows: [siteRow] } = await fixture.migrator.query<{ public_number: string }>(
      `SELECT public_number::text FROM foundation.requests WHERE id = $1`, [siteReqId],
    );
    const siteHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: siteOwner.context });
    const siteHandle = must((siteHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === must(siteRow, 'siteRow').public_number), 'siteHandle').requestHandle;
    const siteCard = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(siteHandle)}`, context: siteOwner.context });
    expect(siteCard.status).toBe(200);
    expect((siteCard.body as { data: ClientProjection }).data.channel).toBe('SITE');
  }, 30_000);

  it('shows only faults of current_appliance_revision_id at pinned fault_version_id (ignoring prior revisions and later catalog renames)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const phone = '+79994300001';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone, crossMode: 'ALLOWED' });
    const reqId = randomUUID();
    const fault2Id = randomUUID();
    const fault2Ver1 = randomUUID();
    const fault2Ver2 = randomUUID();
    const appRev1Id = randomUUID();
    const appRev2Id = randomUUID();

    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
        [fault2Id, `flt2-${fault2Id.slice(0, 8)}`, catalog.categoryId]);
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Шумит при отжиме', $3)`,
        [fault2Ver1, fault2Id, fixture.staffId]);
      await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [fault2Id, fault2Ver1]);

      const custId = randomUUID();
      const contactId = randomUUID();
      const addrId = randomUUID();
      const prefId = randomUUID();
      const evId = randomUUID();
      const corrId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const proofId = randomUUID();
      await client.query(`INSERT INTO foundation.customers(id) VALUES ($1)`, [custId]);
      await client.query(`
        INSERT INTO foundation.requests
          (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id, type, status,
           current_contact_revision_id, current_address_revision_id, current_appliance_revision_id, current_preference_revision_id)
        VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'NEW', $6, $7, $8, $9)`,
      [reqId, custId, fixture.cityId, fixture.cityVersionId, fixture.policyId, contactId, addrId, appRev2Id, prefId]);

      const revPayloads: readonly [string, 'CONTACT' | 'ADDRESS' | 'DETAILS', number, unknown][] = [
        [contactId, 'CONTACT', 1, { name: 'Rev Client', phone }],
        [addrId, 'ADDRESS', 1, { street: 'ул. Ленина', building: '10' }],
        [appRev1Id, 'DETAILS', 1, { description: 'Rev1 Desc' }],
        [appRev2Id, 'DETAILS', 2, { description: 'Rev2 Desc' }],
      ];
      for (const [cellId, kind, revision, val] of revPayloads) {
        const ref = { environment: 'SYNTHETIC', requestId: reqId, cellId, kind, revision };
        const pt = Buffer.from(JSON.stringify(val).padEnd(16, ' '), 'utf8');
        const sealed = sealManagedPayload(ref, ring, pt);
        pt.fill(0);
        await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
        await client.query(`
          INSERT INTO foundation.request_payload_cells
            (id, request_id, kind, revision, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [cellId, reqId, kind, revision, MANAGED_PAYLOAD_KEY_MARKER, Buffer.alloc(0), sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
      }
      await client.query(`INSERT INTO foundation.request_contact_revisions (id, request_id, revision, mode, payload_cell_id) VALUES ($1, $2, 1, 'MESSENGER', $1)`,
        [contactId, reqId]);
      await client.query(`INSERT INTO foundation.request_address_revisions (id, request_id, revision, payload_cell_id) VALUES ($1, $2, 1, $1)`,
        [addrId, reqId]);
      await client.query(`INSERT INTO foundation.request_appliance_revisions (id, request_id, revision, category_id, category_version_id, payload_cell_id) VALUES ($1, $2, 1, $3, $4, $1), ($5, $2, 2, $3, $4, $5)`,
        [appRev1Id, reqId, catalog.categoryId, catalog.categoryVersionId, appRev2Id]);
      await client.query(`
        INSERT INTO foundation.request_faults (id, request_id, appliance_revision_id, fault_id, fault_version_id, category_id)
        VALUES ($1, $2, $3, $4, $5, $6), ($7, $2, $8, $9, $10, $6)`,
      [randomUUID(), reqId, appRev1Id, catalog.faultId, catalog.faultVersionId, catalog.categoryId,
        randomUUID(), appRev2Id, fault2Id, fault2Ver1]);
      await client.query(`INSERT INTO foundation.request_preference_revisions (id, request_id, revision, preferred_windows, contact_mode) VALUES ($1, $2, 1, '[]'::jsonb, 'MESSENGER')`,
        [prefId, reqId]);
      await client.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [reqId, catalog.phoneSourceId, catalog.phoneSourceVersionId]);
      const details = JSON.stringify({ requestId: reqId, status: 'NEW', version: 1 });
      await client.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_channel_endpoint_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'C', $5, 1, $6, $7::jsonb)`,
      [evId, reqId, `C:${owner.endpointId}`, randomUUID(), owner.endpointId, corrId, details]);
      await client.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'CreateRepair', $2, $3::jsonb)`,
        [auditId, corrId, details]);
      await client.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, evId, JSON.stringify({ requestId: reqId, version: 1 })]);
      await client.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 1, $3, 'CreateRepair', 'hmac-2026-01', $4, 'NEW', $5, $6)`,
      [evId, reqId, corrId, randomBytes(32), auditId, outboxId]);
      const dig = numberDigest(ring, 'SYNTHETIC', phone).digest;
      await client.query(`
        INSERT INTO foundation.channel_proofs
          (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
        VALUES ($1, $2, $3, 'SYNTHETIC_TEST', $4, $5, 'SYNTHETIC', clock_timestamp() - interval '60 seconds',
          clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [proofId, owner.context.connectionId, owner.endpointId, dig, randomBytes(32).toString('hex')]);
      await client.query(`UPDATE foundation.channel_proofs SET state = 'CONSUMED', consumed_by_request_id = $2 WHERE id = $1`, [proofId, reqId]);
      await client.query(`
        INSERT INTO foundation.request_channel_origins
          (request_id, provider, connection_id, endpoint_id, identity_id, proof_id, consent_id, binding_id)
        VALUES ($1, 'TG', $2, $3, $4, $5, $6, $7)`,
      [reqId, owner.context.connectionId, owner.endpointId, owner.identityId, proofId, owner.rpConsentId, owner.bindingId]);
      await client.query(`INSERT INTO foundation.request_call_policies (request_id, mode, source, event_id) VALUES ($1, 'DO_NOT_CALL', 'CUSTOMER_CHANNEL', $2)`,
        [reqId, evId]);
    });

    // Later catalog rename to v2 in a separate transaction must not affect the pinned fault_version_id (v1).
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 2, 'Переименованная поломка v2', $3)`,
        [fault2Ver2, fault2Id, fixture.staffId]);
      await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [fault2Id, fault2Ver2]);
    });

    const { rows: [reqRow] } = await fixture.migrator.query<{ public_number: string }>(
      `SELECT public_number::text FROM foundation.requests WHERE id = $1`,
      [reqId],
    );
    const hist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    const handle = must((hist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === must(reqRow, 'reqRow').public_number), 'handle').requestHandle;
    const card = await callClientHttp(deps, { method: 'GET', url: `/api/v1/client/requests/${encodeURIComponent(handle)}`, context: owner.context });
    expect(card.status).toBe(200);
    const proj = (card.body as { data: ClientProjection }).data;
    expect(proj.problemDescription).toBe('Шумит при отжиме; Rev2 Desc');
  });

  it('projects ClientProjection.messages as { id, createdAt, body } only without RequestMessage internal fields', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const msgId = randomUUID();
    const createdAt = new Date().toISOString();
    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientMessages: {
        listVisibleMessages: () => Promise.resolve([{
          id: msgId,
          requestId: randomUUID(),
          visibility: 'CLIENT_VISIBLE',
          authorKind: 'STAFF',
          requestVersion: 3,
          createdAt,
          body: 'Мастер выехал',
        }] as unknown as readonly { readonly id: string; readonly createdAt: string; readonly body: string }[]),
        listClientMessages: () => Promise.resolve([]),
        sendClientMessage: () => Promise.reject(new Error('unused')),
      },
    };

    const phone = '+79994400001';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone, crossMode: 'ALLOWED' });
    const req = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: owner.context, phone });

    const hist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    expect(hist.status).toBe(200);
    const handle = must(
      (hist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === req.publicNumber),
      'handle',
    ).requestHandle;

    const card = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(handle)}`,
      context: owner.context,
    });
    expect(card.status).toBe(200);
    const proj = (card.body as { data: ClientProjection }).data;
    expect(proj.messages).toEqual([{ id: msgId, createdAt, body: 'Мастер выехал' }]);
    const firstMsg = must(proj.messages?.[0], 'proj.messages[0]') as unknown as Record<string, unknown>;
    expect(Object.keys(firstMsg).sort()).toEqual(['body', 'createdAt', 'id']);
    expect(firstMsg['requestId']).toBeUndefined();
    expect(firstMsg['visibility']).toBeUndefined();
    expect(firstMsg['authorKind']).toBeUndefined();
    expect(firstMsg['requestVersion']).toBeUndefined();
  });

  it('executes full 04c HTTP E2E flow with repeated claim+content (200, settled_at, no 429) and retention deletion after detach', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = new LocalDurableRevocationJournal();
    const storage = createTestClientFileStorage();
    const ledger = createTestClientFileLedger();
    const sanitizer = createTestClientFileSanitizer();
    const filePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      storage,
      ledger,
      sanitizer,
      quarantineBucket: 'q-bucket',
      sanitizedBucket: 's-bucket',
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };
    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientFiles: createClientFilesHttpPort(fixture.runtime, filePorts),
    };

    const phone = '+79994500001';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone, crossMode: 'ALLOWED' });

    // 1. POST /api/v1/client/intake-drafts (documentVersionId + evidenceRef) -> 201
    const draftRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/intake-drafts',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        proof: makeChannelProof(owner.context, phone),
        documentVersionId: fixture.consentDocumentVersionId,
        evidenceRef: randomUUID(),
      },
    });
    expect(draftRes.status).toBe(201);
    const draftId = (draftRes.body as { data: { draftId: string } }).data.draftId;

    // 2. POST /api/v1/client/file-intents -> 201
    const rawBytes = Buffer.alloc(256, 0xab);
    const intentRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/file-intents',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        draftId,
        declaredMime: 'image/jpeg',
        declaredBytes: rawBytes.byteLength,
      },
    });
    expect(intentRes.status).toBe(201);
    const intentId = (intentRes.body as { data: { intentId: string } }).data.intentId;

    // 3. PUT /api/v1/client/file-intents/:intentId/content -> 201
    const uploadRes = await callClientHttp(deps, {
      method: 'PUT',
      url: `/api/v1/client/file-intents/${encodeURIComponent(intentId)}/content`,
      context: owner.context,
      body: rawBytes,
    });
    expect(uploadRes.status).toBe(201);

    // 4. Publish + submitChannel -> request created
    const pub = await processAndPublishClientFile(fixture.runtime, filePorts, intentId);
    expect(pub.state).toBe('READY');
    const fileId = must(pub.fileId, 'pub.fileId');

    const submitted = await submitChannelRequest(
      fixture,
      ring,
      keySlots,
      catalog,
      { context: owner.context, phone },
      { draftId, attachmentIntentIds: [intentId] },
    );

    const hist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    expect(hist.status).toBe(200);
    const requestHandle = must(
      (hist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.publicNumber),
      'requestHandle',
    ).requestHandle;

    // 5. GET /api/v1/client/requests/:handle/files/:fileId/metadata -> 200
    const metaRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/metadata`,
      context: owner.context,
    });
    expect(metaRes.status).toBe(200);
    // R3-P3-4: metadata HTTP DTO must not expose internal sourceKind
    const metaJson = (metaRes.body as { data: Record<string, unknown> }).data;
    expect('sourceKind' in metaJson).toBe(false);

    // 6. Repeated POST .../claim + GET .../content
    const claim1Res = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/claim`,
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(claim1Res.status).toBe(200);
    const claim1 = (claim1Res.body as { data: { claimId: string; claimSecret: string } }).data;

    const content1Res = await callClientHttpRaw(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/content?claimId=${encodeURIComponent(claim1.claimId)}`,
      context: owner.context,
      headers: { 'x-file-claim-secret': claim1.claimSecret },
    });
    expect(content1Res.status).toBe(200);
    expect(content1Res.headers['x-content-type-options']).toBe('nosniff');
    expect(content1Res.headers['content-disposition']).toMatch(/^attachment; filename=/);

    const { rows: [grantAfterFirst] } = await fixture.migrator.query<{
      settled_at: Date | null;
      settle_reason: string | null;
    }>(
      `SELECT settled_at, settle_reason FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid`,
      [claim1.claimId],
    );
    expect(grantAfterFirst?.settled_at).not.toBeNull();
    expect(grantAfterFirst?.settle_reason).toBe('CLOSED');

    // Second POST .../claim + GET .../content succeeds 200 (NOT 429)
    const claim2Res = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/claim`,
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(claim2Res.status).toBe(200);
    const claim2 = (claim2Res.body as { data: { claimId: string; claimSecret: string } }).data;

    const content2Res = await callClientHttpRaw(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/content?claimId=${encodeURIComponent(claim2.claimId)}`,
      context: owner.context,
      headers: { 'x-file-claim-secret': claim2.claimSecret },
    });
    expect(content2Res.status).toBe(200);
    expect(content2Res.headers['x-content-type-options']).toBe('nosniff');
    expect(content2Res.headers['content-disposition']).toMatch(/^attachment; filename=/);

    // 7. Detach the file via HTTP and run runClientFileRetentionPass proving S3 deletion is not blocked by unsettled grants.
    const cardRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}`,
      context: owner.context,
    });
    expect(cardRes.status).toBe(200);
    const detachRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/detach`,
      context: owner.context,
      headers: {
        'idempotency-key': randomUUID(),
        'if-match': must(cardRes.headers['etag'], 'cardRes.etag'),
      },
      body: { confirm: true },
    });
    expect(detachRes.status).toBe(200);
    // R3-P0-2: detach HTTP DTO must not expose internal requestId or sourceKind
    const detachBody = (detachRes.body as { data: Record<string, unknown> }).data;
    expect(detachBody).toMatchObject({ detached: true, fileId });
    expect('requestId' in detachBody).toBe(false);
    expect('sourceKind' in detachBody).toBe(false);
    expect(storage.objects.size).toBeGreaterThan(0);

    const retention = await runClientFileRetentionPass(fixture.runtime, filePorts);
    expect(retention.deletedObjects).toBeGreaterThanOrEqual(1);
    expect(storage.objects.size).toBe(0);
  });

  it('R2-P1-1: rejects claim release with missing/wrong x-file-claim-secret, foreign context, or wrong fileId/handle (404, settled_at NULL) and releases on valid request', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = new LocalDurableRevocationJournal();
    const storage = createTestClientFileStorage();
    const ledger = createTestClientFileLedger();
    const sanitizer = createTestClientFileSanitizer();
    const filePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      storage,
      ledger,
      sanitizer,
      quarantineBucket: 'q-bucket',
      sanitizedBucket: 's-bucket',
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };
    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientFiles: createClientFilesHttpPort(fixture.runtime, filePorts),
    };

    const phone = '+79994500010';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone, crossMode: 'ALLOWED' });
    const outsider = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: '+79994500011', crossMode: 'ALLOWED' });

    const draftRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/intake-drafts',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        proof: makeChannelProof(owner.context, phone),
        documentVersionId: fixture.consentDocumentVersionId,
        evidenceRef: randomUUID(),
      },
    });
    expect(draftRes.status).toBe(201);
    const draftId = (draftRes.body as { data: { draftId: string } }).data.draftId;

    const rawBytes = Buffer.alloc(128, 0xcd);
    const intentRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/file-intents',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: { draftId, declaredMime: 'image/jpeg', declaredBytes: rawBytes.byteLength },
    });
    expect(intentRes.status).toBe(201);
    const intentId = (intentRes.body as { data: { intentId: string } }).data.intentId;

    const uploadRes = await callClientHttp(deps, {
      method: 'PUT',
      url: `/api/v1/client/file-intents/${encodeURIComponent(intentId)}/content`,
      context: owner.context,
      body: rawBytes,
    });
    expect(uploadRes.status).toBe(201);

    const pub = await processAndPublishClientFile(fixture.runtime, filePorts, intentId);
    expect(pub.state).toBe('READY');
    const fileId = must(pub.fileId, 'pub.fileId');

    const submitted = await submitChannelRequest(
      fixture,
      ring,
      keySlots,
      catalog,
      { context: owner.context, phone },
      { draftId, attachmentIntentIds: [intentId] },
    );

    const hist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    expect(hist.status).toBe(200);
    const requestHandle = must(
      (hist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.publicNumber),
      'requestHandle',
    ).requestHandle;

    const claimRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/claim`,
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(claimRes.status).toBe(200);
    const claim = (claimRes.body as { data: { claimId: string; claimSecret: string; issueGeneration: number } }).data;

    const releaseUrl = `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(fileId)}/claims/${encodeURIComponent(claim.claimId)}/release`;
    const releaseBody = { issueGeneration: claim.issueGeneration, reason: 'CLOSED' };

    // (a) missing x-file-claim-secret -> 404 NOT_FOUND
    const missingSecretRes = await callClientHttp(deps, {
      method: 'POST',
      url: releaseUrl,
      context: owner.context,
      body: releaseBody,
    });
    expect(missingSecretRes.status).toBe(404);
    expect((missingSecretRes.body as { code: string }).code).toBe('NOT_FOUND');

    // (b) wrong x-file-claim-secret -> 404 NOT_FOUND
    const wrongSecretRes = await callClientHttp(deps, {
      method: 'POST',
      url: releaseUrl,
      context: owner.context,
      headers: { 'x-file-claim-secret': 'w'.repeat(32) },
      body: releaseBody,
    });
    expect(wrongSecretRes.status).toBe(404);
    expect((wrongSecretRes.body as { code: string }).code).toBe('NOT_FOUND');

    // (c) foreign context -> 404 NOT_FOUND
    const foreignCtxRes = await callClientHttp(deps, {
      method: 'POST',
      url: releaseUrl,
      context: outsider.context,
      headers: { 'x-file-claim-secret': claim.claimSecret },
      body: releaseBody,
    });
    expect(foreignCtxRes.status).toBe(404);
    expect((foreignCtxRes.body as { code: string }).code).toBe('NOT_FOUND');

    // (d) wrong fileId and wrong handle -> 404 NOT_FOUND
    const wrongFileRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}/files/${encodeURIComponent(randomUUID())}/claims/${encodeURIComponent(claim.claimId)}/release`,
      context: owner.context,
      headers: { 'x-file-claim-secret': claim.claimSecret },
      body: releaseBody,
    });
    expect(wrongFileRes.status).toBe(404);
    expect((wrongFileRes.body as { code: string }).code).toBe('NOT_FOUND');

    const wrongHandleRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent('invalid-handle-value')}/files/${encodeURIComponent(fileId)}/claims/${encodeURIComponent(claim.claimId)}/release`,
      context: owner.context,
      headers: { 'x-file-claim-secret': claim.claimSecret },
      body: releaseBody,
    });
    expect(wrongHandleRes.status).toBe(404);
    expect((wrongHandleRes.body as { code: string }).code).toBe('NOT_FOUND');

    // settled_at must still be NULL after all rejected attempts.
    const { rows: [grantBeforeValid] } = await fixture.migrator.query<{ settled_at: Date | null }>(
      `SELECT settled_at FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid`,
      [claim.claimId],
    );
    expect(grantBeforeValid?.settled_at).toBeNull();

    // Valid release -> 200 { released: true } and settled_at IS NOT NULL.
    const validReleaseRes = await callClientHttp(deps, {
      method: 'POST',
      url: releaseUrl,
      context: owner.context,
      headers: { 'x-file-claim-secret': claim.claimSecret },
      body: releaseBody,
    });
    expect(validReleaseRes.status).toBe(200);
    expect((validReleaseRes.body as { data: { released: boolean } }).data).toEqual({ released: true });

    const { rows: [grantAfterValid] } = await fixture.migrator.query<{ settled_at: Date | null }>(
      `SELECT settled_at FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid`,
      [claim.claimId],
    );
    expect(grantAfterValid?.settled_at).not.toBeNull();
  });

  it('R2-P0-3: strips internal ContactTask fields from inquiries, callbacks, and contact-tasks withdraw HTTP DTOs', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = new LocalDurableRevocationJournal();
    const phone = '+79994500020';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone, crossMode: 'ALLOWED' });
    const submitted = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: owner.context, phone });
    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
      [submitted.publicNumber],
    );
    const requestId = must(reqRow, 'reqRow').id;
    const taskId = randomUUID();
    const createdAt = '2026-12-04T05:00:00.000Z';
    const closedAt = '2026-12-04T05:05:00.000Z';

    const makeFullContactTask = (kind: 'GENERAL_INQUIRY' | 'CALLBACK_REQUEST', state: 'OPEN' | 'WITHDRAWN') => ({
      id: taskId,
      kind,
      state,
      requestId,
      identityId: owner.identityId,
      endpointId: owner.endpointId,
      cityId: fixture.cityId,
      citySource: 'PROFILE',
      assigneeStaffId: fixture.staffId,
      createdAt,
      closedAt: state === 'WITHDRAWN' ? closedAt : null,
    });

    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientContactTasks: {
        createGeneralInquiry: () => Promise.resolve({ task: makeFullContactTask('GENERAL_INQUIRY', 'OPEN'), replayed: false }),
        requestCallback: () => Promise.resolve({ task: makeFullContactTask('CALLBACK_REQUEST', 'OPEN'), replayed: false }),
        withdrawContactTask: () => Promise.resolve({ task: makeFullContactTask('CALLBACK_REQUEST', 'WITHDRAWN'), replayed: false }),
      },
    };

    const hist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    expect(hist.status).toBe(200);
    const requestHandle = must(
      (hist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.publicNumber),
      'requestHandle',
    ).requestHandle;

    const inquiryRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/inquiries',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: { text: 'Need status update', cityId: fixture.cityId },
    });
    expect(inquiryRes.status).toBe(201);

    const callbackRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/callbacks',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: { requestHandle, numberPeriodId: randomUUID(), confirmCallToOwnNumber: true },
    });
    expect(callbackRes.status).toBe(201);

    const withdrawRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/contact-tasks/${encodeURIComponent(taskId)}/withdraw`,
      context: owner.context,
    });
    expect(withdrawRes.status).toBe(200);

    for (const res of [inquiryRes, callbackRes, withdrawRes]) {
      const task = (res.body as { data: { task: Record<string, unknown> } }).data.task;
      expect(Object.keys(task).sort()).toEqual(['closedAt', 'createdAt', 'kind', 'requestHandle', 'state', 'taskId']);
      expect(task['taskId']).toBe(taskId);
      expect(typeof task['requestHandle']).toBe('string');
      for (const forbiddenKey of ['requestId', 'identityId', 'endpointId', 'cityId', 'citySource', 'assigneeStaffId']) {
        expect(Object.hasOwn(task, forbiddenKey)).toBe(false);
      }
    }
  });

  it('R3-P1-1: POST /api/v1/client/number-prompts/:id/confirm returns { promptId, state, replaced: true, replayed, bindingVersion, changedAt } without internal IDs (real + filtered)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const phone1 = '+79994500031';
    const phone2 = '+79994500032';
    const phone3 = '+79994500033';

    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: phone1, crossMode: 'ALLOWED' });
    const ep2ConnId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const ep2Id = randomUUID();
    const ep2Context: P07ChannelContext = {
      provider: 'TG',
      connectionId: ep2ConnId,
      subject: `tg-r3-p1-${randomUUID().slice(0, 8)}`,
      displayName: 'Second TG Endpoint',
      environment: 'SYNTHETIC',
    };
    const ep1Dig = numberDigest(ring, 'SYNTHETIC', normalizeE164(phone1)).digest;
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
         VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
        [ep2Id, ep2ConnId, ep2Context.subject],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
        [randomUUID(), ep2Id, owner.identityId],
      );
      await client.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'TG_CONTACT_REQUEST', $4, $5, 'TG_USER_ID_MATCH',
           clock_timestamp() - interval '60 seconds', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
        [randomUUID(), ep2ConnId, ep2Id, ep1Dig, randomBytes(32).toString('hex')],
      );
    });

    const baseNow = Date.now();
    const proofForReplace: P07ChannelProof = {
      ...makeChannelProof(owner.context, phone2),
      issuedAt: new Date(baseNow + 2_000).toISOString(),
      admission: {
        receivedAt: new Date(baseNow + 3_000).toISOString(),
        validUntil: new Date(baseNow + 600_000).toISOString(),
        fresh: true,
      },
    };
    await fixture.asRuntime((client) =>
      replaceNumber(
        client,
        { ring, keySlots, revocationGate: gate },
        {
          expectedBindingVersion: 1,
          newClaim: { context: owner.context, proof: proofForReplace },
          key: randomUUID(),
        },
      ),
    );

    const promptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
    const evaluated = await fixture.asRuntime((client) => evaluateNumberPrompt(client, promptPorts, ep2Id));
    const promptId = must(evaluated, 'evaluated prompt').promptId;

    // 1) Real confirmNumberPrompt over HTTP when number is replaced (DISMISSED + replaced: true)
    const realDeps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientNotifications: {
        getNotificationSettings: (client, ctx) => getNotificationSettings(client, gate, ctx),
        setReserveNotifications: (input) => setReserveNotifications(fixture.runtime, { gate, audit }, input),
        confirmNumberPrompt: (input) =>
          confirmNumberPrompt(fixture.runtime, { ...promptPorts, revocationJournal: journal }, input),
        dismissNumberPrompt: (input) => dismissNumberPrompt(fixture.runtime, { gate }, input),
      },
    };

    const proofForConfirm: P07ChannelProof = {
      ...makeChannelProof(ep2Context, phone3),
      issuedAt: new Date(baseNow + 10_000).toISOString(),
      admission: {
        receivedAt: new Date(baseNow + 11_000).toISOString(),
        validUntil: new Date(baseNow + 600_000).toISOString(),
        fresh: true,
      },
    };
    const realRes = await callClientHttp(realDeps, {
      method: 'POST',
      url: `/api/v1/client/number-prompts/${encodeURIComponent(promptId)}/confirm`,
      context: ep2Context,
      headers: { 'idempotency-key': randomUUID() },
      body: { proof: proofForConfirm },
    });
    expect(realRes.status).toBe(200);
    const realData = (realRes.body as { data: Record<string, unknown> }).data;
    expect(typeof realData['changedAt']).toBe('string');
    expect(Object.keys(realData).sort()).toEqual([
      'bindingVersion',
      'changedAt',
      'promptId',
      'replaced',
      'replayed',
      'state',
    ]);
    expect(realData).toMatchObject({
      promptId,
      state: 'DISMISSED',
      replaced: true,
      replayed: false,
      bindingVersion: 2,
    });
    for (const forbiddenKey of ['identityId', 'oldNumberId', 'newNumberId', 'bindingId']) {
      expect(forbiddenKey in realData).toBe(false);
    }

    // 2) Mocked confirmNumberPrompt with extra internal ReplaceNumberResult fields -> HTTP filter strips them
    const mockedPromptId = randomUUID();
    const changedAt = '2026-12-04T06:00:00.000Z';
    const mockedDeps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientNotifications: {
        getNotificationSettings: (client, ctx) => getNotificationSettings(client, gate, ctx),
        setReserveNotifications: (input) => setReserveNotifications(fixture.runtime, { gate, audit }, input),
        confirmNumberPrompt: () =>
          Promise.resolve({
            promptId: mockedPromptId,
            state: 'DISMISSED' as const,
            replaced: true as const,
            replayed: false,
            bindingVersion: 2,
            changedAt,
            identityId: randomUUID(),
            oldNumberId: randomUUID(),
            newNumberId: randomUUID(),
            bindingId: randomUUID(),
          }),
        dismissNumberPrompt: (input) => dismissNumberPrompt(fixture.runtime, { gate }, input),
      },
    };
    const filteredRes = await callClientHttp(mockedDeps, {
      method: 'POST',
      url: `/api/v1/client/number-prompts/${encodeURIComponent(mockedPromptId)}/confirm`,
      context: ep2Context,
      headers: { 'idempotency-key': randomUUID() },
      body: { proof: makeChannelProof(ep2Context, phone3) },
    });
    expect(filteredRes.status).toBe(200);
    const filteredData = (filteredRes.body as { data: Record<string, unknown> }).data;
    expect(filteredData).toEqual({
      promptId: mockedPromptId,
      state: 'DISMISSED',
      replaced: true,
      replayed: false,
      bindingVersion: 2,
      changedAt,
    });
    for (const forbiddenKey of ['identityId', 'oldNumberId', 'newNumberId', 'bindingId']) {
      expect(forbiddenKey in filteredData).toBe(false);
    }

    const baseNotifications = must(mockedDeps.clientNotifications, 'clientNotifications');
    const maxHintDeps = {
      ...mockedDeps,
      clientNotifications: {
        ...baseNotifications,
        confirmNumberPrompt: () => Promise.resolve({
          promptId: mockedPromptId,
          state: 'DISMISSED',
          replaced: false,
          replayed: false,
          maxNewProfileHint: true,
        }),
      },
    };
    const maxHintRes = await callClientHttp(maxHintDeps, {
      method: 'POST',
      url: `/api/v1/client/number-prompts/${encodeURIComponent(mockedPromptId)}/confirm`,
      context: ep2Context,
      headers: { 'idempotency-key': randomUUID() },
      body: { proof: makeChannelProof(ep2Context, phone3) },
    });
    expect(maxHintRes.status).toBe(200);
    expect((maxHintRes.body as { data: Record<string, unknown> }).data).toEqual({
      promptId: mockedPromptId,
      state: 'DISMISSED',
      replaced: false,
      replayed: false,
      maxNewProfileHint: true,
    });
  });

  it('R3-P2-1: POST /api/v1/client/inquiries returns 503 NOT_READY when sealRequestHandleOrNull receives DEPENDENCY_UNAVAILABLE on a task with requestId', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = new LocalDurableRevocationJournal();
    const phone = '+79994500041';
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone, crossMode: 'ALLOWED' });
    const submitted = await submitChannelRequest(fixture, ring, keySlots, catalog, { context: owner.context, phone });
    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
      [submitted.publicNumber],
    );
    const requestId = must(reqRow, 'reqRow').id;

    const unreadyGate = Object.assign(new RevocationRuntimeGate(), {
      assertRuntimeReady: () => Promise.reject(new RequestFailure('DEPENDENCY_UNAVAILABLE')),
    });

    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate: unreadyGate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientContactTasks: {
        createGeneralInquiry: () =>
          Promise.resolve({
            task: {
              id: randomUUID(),
              kind: 'GENERAL_INQUIRY',
              state: 'OPEN',
              requestId,
              createdAt: '2026-12-04T06:10:00.000Z',
              closedAt: null,
            },
            replayed: false,
          }),
        requestCallback: () => Promise.reject(new Error('unused')),
        withdrawContactTask: () => Promise.reject(new Error('unused')),
      },
    };

    const res = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/inquiries',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID() },
      body: { text: 'Need status update', cityId: fixture.cityId },
    });
    expect(res.status).toBe(503);
    expect((res.body as { code: string }).code).toBe('NOT_READY');
  });

  it('R3-P2-3: GET /number-prompts/current, /contact-tasks/open, and /callback-context return 503 NOT_READY when optional ports are undefined', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = new LocalDurableRevocationJournal();
    const owner = await seedAccount(fixture, ring, keySlots, { provider: 'TG', phone: '+79994500051', crossMode: 'ALLOWED' });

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

    for (const url of [
      '/api/v1/client/number-prompts/current',
      '/api/v1/client/contact-tasks/open',
      '/api/v1/client/callback-context',
    ]) {
      const res = await callClientHttp(deps, {
        method: 'GET',
        url,
        context: owner.context,
      });
      expect(res.status).toBe(503);
      expect((res.body as { code: string }).code).toBe('NOT_READY');
    }
  });
});
