/**
 * P07-VK · приёмочный тест контура `04c` `/vk/files` в композиции `T` (`D105`):
 *   - прямой SQL-сидинг в изолированной БД `T` (`SYNTHETIC_TEST` в `channel_proofs`
 *     по `025:345`, привязка `LOCAL_ONLY`, согласие `REQUEST_PROCESSING`, заявка,
 *     фото `04c` `JPEG / PNG / WebP`, отклонение `PDF` по `Q04c-5`, и `OPEN_FILES_SHEET`
 *     в `channel_ui_actions`) без ослабления runtime-барьера `D105` в `p07.ts:437`;
 *   - 5 маршрутов `VkMiniAppFilesController` (`/api/v1/channels/vk/miniapp/files/*`) с
 *     аутентификацией `X-Vk-Launch-Params` (`verifyVkLaunchParams`), `Cache-Control: no-store`,
 *     запретом query string (`400`), отсутствием `sourceKind`, аудитом `P07_READ_CLIENT_FILE`
 *     и мгновенным отказом после отзыва согласия;
 *   - проверка работы в связке с `createVkTCompositionModule` + `NestApplication`.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { Test } from '@nestjs/testing';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import type { ConnectionSecretMaterial } from '../src/channels/shared/ports.js';
import {
  createVkTCompositionModule,
  dispatchVkMiniAppFilesRequest,
  type VkMiniAppFilesDeps,
} from '../src/channels/vk/index.js';
import { authorizeClientRead } from '../src/history/access/authorize.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import { fenceClientFileGrantsForConsent } from '../src/files/client-files/access.js';
import type { ClientFilesServicePorts } from '../src/files/client-files/types.js';
import { sealClientHandle } from '../src/requests/crypto/client-handle.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import {
  createRequestRow,
  writeAddress,
  writeAppliance,
  writeContact,
  writePreference,
} from '../src/requests/intake/store.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
  createTestKeyring,
  createTestRevocationJournal,
  initReadyGate,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { createCatalog, p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const EXPECTED_APP_ID = '51900001';
const SYNTHETIC_APP_SECRET = 'synthetic-vk-files-app-secret-v1';
const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-vk-files-webhook-secret-v1';
const SYNTHETIC_ACCESS_TOKEN = 'synthetic-vk-files-access-token-v1';
const GROUP_ID = '555666777';

function signVkLaunchParams(userId: string, appId: string, appSecret: string, tsSec: number): string {
  const encodeRfc3986 = (v: string): string =>
    encodeURIComponent(v).replace(/[!'()*]/gu, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  const pairs: [string, string][] = [
    ['vk_app_id', appId],
    ['vk_platform', 'mobile_web'],
    ['vk_ts', String(tsSec)],
    ['vk_user_id', userId],
  ];
  const canonical = pairs
    .slice()
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${encodeRfc3986(v)}`)
    .join('&');
  const sign = createHmac('sha256', appSecret).update(canonical, 'utf8').digest('base64url');
  return `${canonical}&sign=${sign}`;
}

function makeHttpReqRes(options: {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}): {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly result: { status: number; headers: Record<string, string>; body: Buffer };
} {
  const req = new PassThrough() as unknown as IncomingMessage;
  req.method = options.method;
  req.url = options.url;
  req.headers = {};
  req.headersDistinct = {};
  for (const [k, v] of Object.entries(options.headers)) {
    const lower = k.toLowerCase();
    req.headers[lower] = v;
    req.headersDistinct[lower] = [v];
  }
  const chunks: Buffer[] = [];
  const result = {
    status: 200,
    headers: {} as Record<string, string>,
    body: Buffer.alloc(0),
  };
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | number) {
      result.headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: Buffer | string) {
      result.status = res.statusCode;
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      result.body = Buffer.concat(chunks);
    },
  } as unknown as ServerResponse;
  return { req, res, result };
}

p07DatabaseIntegration('P07-VK · 04c /vk/files в композиции T (SQL-сидинг при сохранении D105, 5 маршрутов, отзыв согласия)', () => {
  let fixture: P07Fixture | undefined;

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 120_000);

  afterAll(async () => {
    await fixture?.close();
  }, 30_000);

  it('обслуживает 5 маршрутов /api/v1/channels/vk/miniapp/files/* с X-Vk-Launch-Params, photo-only без sourceKind и отзывом согласия', async () => {
    if (!fixture) { throw new Error('fixture not ready'); }
    const ring = createTestKeyring();
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    const storage = createTestClientFileStorage();
    const ledger = createTestClientFileLedger();
    const journal = createTestRevocationJournal();
    const gate = await initReadyGate(fixture, journal);
    const audit = createHistoryAudit(fixture.runtime);

    const connectionId = await seedChannelConnection(fixture, 'VK', 'SYNTHETIC');
    const catalog = await createCatalog(fixture);
    const subject = '918273645';
    const phone = '+79990001122';
    const e164 = normalizeE164(phone);
    const dig = numberDigest(ring, 'SYNTHETIC', e164);
    const identityId = randomUUID();
    const numberId = randomUUID();
    const endpointId = randomUUID();
    const bindingId = randomUUID();
    const requestProcessingConsentId = randomUUID();

    const fx = fixture;
    await fx.asRuntime(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid, $2::text))`, [
        connectionId,
        subject,
      ]);
      await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1::uuid)`, [identityId]);
      const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
      const ref = { environment: 'SYNTHETIC' as const, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
      const sealed = sealManagedPayload(ref, ring, plaintext);
      await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
      await client.query(
        `INSERT INTO foundation.phone_identity_numbers
           (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9)`,
        [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext],
      );
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
         VALUES ($1::uuid, $2::uuid, $3::varchar, 'ACTIVE')`,
        [endpointId, connectionId, subject],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
        [bindingId, endpointId, identityId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         SELECT $1::uuid, $2::uuid, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4::uuid
           FROM foundation.legal_document_versions v
          WHERE v.id = $3::uuid`,
        [requestProcessingConsentId, endpointId, fx.consentDocumentVersionId, randomUUID()],
      );
    });
    const bound = { endpointId, identityId, bindingId, requestProcessingConsentId };
    const ctx: P07ChannelContext = {
      provider: 'VK',
      connectionId,
      subject,
      displayName: 'Test Client',
      environment: 'SYNTHETIC',
    };

    // 1. Прямой SQL-сидинг VK-заявки (D105 в p07.ts:437 остаётся нетронутым; 025:345 допускает SYNTHETIC_TEST в SYNTHETIC)
    const requestId = randomUUID();
    const proofId = randomUUID();
    const eventId = randomUUID();
    const issuedAt = new Date();
    const receivedAt = new Date(issuedAt.getTime() + 100);
    const validUntil = new Date(issuedAt.getTime() + 600_000);
    const proofSha = createHash('sha256').update(`vk-proof:${connectionId}:${subject}:${proofId}`).digest('hex');

    await fx.asRuntime(async (client) => {
      const { rows: [srcRow] } = await client.query<{ entry_id: string; version_id: string }>(
        `SELECT e.id AS entry_id, e.current_version_id AS version_id
           FROM foundation.reference_entries e
          WHERE e.type = 'REQUEST_SOURCE' AND e.code = 'CHANNEL_VK'`,
      );
      if (!srcRow) { throw new Error('CHANNEL_VK reference entry missing'); }

      const ids = {
        contact: randomUUID(),
        preference: randomUUID(),
        address: randomUUID(),
        appliance: randomUUID(),
        assessment: null,
      };
      const row = await createRequestRow(client, {
        id: requestId,
        customerId: randomUUID(),
        cityId: fx.cityId,
        cityVersionId: fx.cityVersionId,
        policyId: fx.policyId,
        type: 'REPAIR',
        status: 'NEW',
        revisions: ids,
      });
      const cfg = { ring, keySlots, environment: 'SYNTHETIC' as const };
      await writeContact(client, cfg, row.id, ids.contact, 1, 'MESSENGER', { name: 'Клиент VK', phone });
      await writePreference(client, row.id, ids.preference, 1, 'MESSENGER', 'Europe/Moscow', undefined, undefined);
      await writeAddress(client, cfg, row, ids.address, 1, { street: 'Тверская', building: '1' });
      await writeAppliance(client, cfg, row.id, ids.appliance, 1, { categoryId: catalog.categoryId }, { faultIds: [catalog.faultId] });
      await client.query(
        `INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid)`,
        [row.id, srcRow.entry_id, srcRow.version_id],
      );
      await client.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, number_digest, payload_sha256,
            sender_link_kind, issued_at, received_at, valid_until, state)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'SYNTHETIC_TEST', $4, $5,
                 'SYNTHETIC', $6::timestamptz, $7::timestamptz, $8::timestamptz, 'FRESH')`,
        [proofId, connectionId, bound.endpointId, dig.digest, proofSha,
          issuedAt.toISOString(), receivedAt.toISOString(), validUntil.toISOString()],
      );
      await client.query(
        `INSERT INTO foundation.request_channel_origins
           (request_id, provider, connection_id, endpoint_id, identity_id, proof_id, consent_id, binding_id)
         VALUES ($1::uuid, 'VK', $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid)`,
        [row.id, connectionId, bound.endpointId, bound.identityId, proofId, bound.requestProcessingConsentId, bound.bindingId],
      );
      await client.query(
        `UPDATE foundation.channel_proofs
            SET state = 'CONSUMED', consumed_by_request_id = $2::uuid
          WHERE id = $1::uuid`,
        [proofId, row.id],
      );
      await writeEffect(
        client,
        ring,
        row,
        { actor: { kind: 'C', id: bound.endpointId }, command: 'CreateRepair', key: randomUUID(), target: null, match: null, body: {} },
        eventId,
        randomUUID(),
      );
      await client.query(
        `INSERT INTO foundation.request_call_policies (request_id, mode, source, event_id)
         VALUES ($1::uuid, 'DO_NOT_CALL', 'CUSTOMER_CHANNEL', $2::uuid)`,
        [row.id, eventId],
      );
    });

    // 2. Получаем CARD_READ requestHandle и загружаем фото (JPEG + WebP) и PDF (Q04c-5 -> REJECTED)
    const filesPorts: ClientFilesServicePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      storage,
      ledger,
      sanitizer: createTestClientFileSanitizer(),
      quarantineBucket: 'vk-quarantine',
      sanitizedBucket: 'vk-sanitized',
      runtimeEpoch: () => 1,
      fStorageReader: (bucket, key) => storage.getObject(bucket, key),
    };

    const targetRequestHandle = await fixture.asRuntime(async (client) => {
      const access = await authorizeClientRead(client, gate, {
        context: ctx,
        requestId,
        mode: 'READ',
        requestLock: 'SHARE',
      });
      return sealClientHandle(ring, access, {
        purpose: 'CARD_READ',
        readerIdentityId: access.reader.identityId,
        readerEndpointId: access.reader.endpointId,
      });
    });

    const jpegBytes = Buffer.from('synthetic-vk-jpeg-photo-bytes', 'utf8');
    const jpegIntent = await createClientFileIntent(fixture.runtime, filesPorts, {
      context: ctx,
      targetRequestHandle,
      consentId: bound.requestProcessingConsentId,
      declaredMime: 'image/jpeg',
      declaredBytes: jpegBytes.byteLength,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, filesPorts, {
      context: ctx,
      intentId: jpegIntent.intentId,
      rawBytes: jpegBytes,
    });
    const jpegPub = await processAndPublishClientFile(fixture.runtime, filesPorts, jpegIntent.intentId);
    expect(jpegPub.state).toBe('READY');

    const webpBytes = Buffer.from('synthetic-vk-webp-photo-bytes', 'utf8');
    const webpIntent = await createClientFileIntent(fixture.runtime, filesPorts, {
      context: ctx,
      targetRequestHandle,
      consentId: bound.requestProcessingConsentId,
      declaredMime: 'image/webp',
      declaredBytes: webpBytes.byteLength,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, filesPorts, {
      context: ctx,
      intentId: webpIntent.intentId,
      rawBytes: webpBytes,
    });
    const webpPub = await processAndPublishClientFile(fixture.runtime, filesPorts, webpIntent.intentId);
    expect(webpPub.state).toBe('READY');

    const pdfIntent = await createClientFileIntent(fixture.runtime, filesPorts, {
      context: ctx,
      targetRequestHandle,
      consentId: bound.requestProcessingConsentId,
      declaredMime: 'application/pdf',
      declaredBytes: 8,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, filesPorts, {
      context: ctx,
      intentId: pdfIntent.intentId,
      rawBytes: Buffer.from('%PDF-1.4', 'utf8'),
    });
    const pdfPub = await processAndPublishClientFile(fixture.runtime, filesPorts, pdfIntent.intentId);
    expect(pdfPub.state).toBe('REJECTED');

    // 3. Выпускаем токен шторки OPEN_FILES_SHEET
    const { token: actionToken } = await createPgUiActionStore(fixture.runtime).issue({
      connectionId,
      subject,
      actionKind: 'OPEN_FILES_SHEET',
      targetRef: requestId,
      singleUse: false,
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const launchParams = signVkLaunchParams(subject, EXPECTED_APP_ID, SYNTHETIC_APP_SECRET, nowSec);
    const material: ConnectionSecretMaterial = {
      connectionId,
      provider: 'VK',
      environment: 'SYNTHETIC',
      activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
      groupId: GROUP_ID,
      confirmationToken: 'syn-conf',
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      appSecret: SYNTHETIC_APP_SECRET,
    };

    const filesDeps: VkMiniAppFilesDeps = {
      ...filesPorts,
      pool: fixture.runtime,
      expectedEnvironment: 'SYNTHETIC',
      resolveConnection: (id) => Promise.resolve(
        id === connectionId
          ? { material, expectedAppId: EXPECTED_APP_ID, state: 'ACTIVE', maintenance: false }
          : null,
      ),
    };
    const baseHeaders = {
      'x-vk-launch-params': launchParams,
      'x-channel-connection-id': connectionId,
    };

    // Query-строка строго даёт 400 + no-store
    const badQuery = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap?requestId=leak',
      headers: baseHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, badQuery.req, badQuery.res, { actionToken });
    expect(badQuery.result.status).toBe(400);
    expect(badQuery.result.headers['cache-control']).toContain('no-store');

    // Поддельный X-Vk-Launch-Params -> 401 + no-store
    const badAuth = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap',
      headers: { ...baseHeaders, 'x-vk-launch-params': `${launchParams.slice(0, -1)}X` },
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, badAuth.req, badAuth.res, { actionToken });
    expect(badAuth.result.status).toBe(401);
    expect(badAuth.result.headers['cache-control']).toContain('no-store');

    // Протухший vk_ts -> 401 + no-store
    const expiredLaunchParams = signVkLaunchParams(subject, EXPECTED_APP_ID, SYNTHETIC_APP_SECRET, nowSec - 3601);
    const expiredAuth = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap',
      headers: { ...baseHeaders, 'x-vk-launch-params': expiredLaunchParams },
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, expiredAuth.req, expiredAuth.res, { actionToken });
    expect(expiredAuth.result.status).toBe(401);
    expect(expiredAuth.result.headers['cache-control']).toContain('no-store');

    // Чужой vk_app_id -> 401 + no-store
    const wrongAppLaunchParams = signVkLaunchParams(subject, '99999999', SYNTHETIC_APP_SECRET, nowSec);
    const wrongAppAuth = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap',
      headers: { ...baseHeaders, 'x-vk-launch-params': wrongAppLaunchParams },
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, wrongAppAuth.req, wrongAppAuth.res, { actionToken });
    expect(wrongAppAuth.result.status).toBe(401);
    expect(wrongAppAuth.result.headers['cache-control']).toContain('no-store');

    // SUSPENDED и maintenance -> CHANNEL_NOT_READY + no-store
    const suspendedDeps: VkMiniAppFilesDeps = {
      ...filesDeps,
      resolveConnection: (id) => Promise.resolve(
        id === connectionId
          ? { material, expectedAppId: EXPECTED_APP_ID, state: 'SUSPENDED', maintenance: false }
          : null,
      ),
    };
    const suspendedRes = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap',
      headers: baseHeaders,
    });
    await dispatchVkMiniAppFilesRequest(suspendedDeps, suspendedRes.req, suspendedRes.res, { actionToken });
    expect(suspendedRes.result.status).not.toBe(200);
    expect(JSON.parse(suspendedRes.result.body.toString('utf8'))).toMatchObject({ code: 'CHANNEL_NOT_READY' });
    expect(suspendedRes.result.headers['cache-control']).toContain('no-store');

    const maintDeps: VkMiniAppFilesDeps = {
      ...filesDeps,
      resolveConnection: (id) => Promise.resolve(
        id === connectionId
          ? { material, expectedAppId: EXPECTED_APP_ID, state: 'ACTIVE', maintenance: true }
          : null,
      ),
    };
    const maintRes = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap',
      headers: baseHeaders,
    });
    await dispatchVkMiniAppFilesRequest(maintDeps, maintRes.req, maintRes.res, { actionToken });
    expect(maintRes.result.status).not.toBe(200);
    expect(JSON.parse(maintRes.result.body.toString('utf8'))).toMatchObject({ code: 'CHANNEL_NOT_READY' });
    expect(maintRes.result.headers['cache-control']).toContain('no-store');

    // Маршрут 1: POST /bootstrap -> { requestHandle, files } без sourceKind
    const boot = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/vk/miniapp/files/bootstrap',
      headers: baseHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, boot.req, boot.res, { actionToken });
    expect(boot.result.status).toBe(200);
    expect(boot.result.headers['cache-control']).toContain('no-store');
    const bootJson = JSON.parse(boot.result.body.toString('utf8')) as {
      requestHandle: string;
      files: { id: string; mime: string; bytes: number; sourceKind?: unknown }[];
    };
    expect(bootJson.files).toHaveLength(2);
    for (const file of bootJson.files) {
      expect('sourceKind' in file).toBe(false);
    }

    const fileId = jpegPub.fileId;
    if (!fileId) { throw new Error('expected jpeg fileId'); }
    const handleHeaders = { ...baseHeaders, 'x-request-handle': bootJson.requestHandle };

    // Не-фото файл (отклонённый PDF) отклоняется на /metadata и /claims (404 + no-store)
    const pdfMeta = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/vk/miniapp/files/${pdfIntent.intentId}/metadata`,
      headers: handleHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, pdfMeta.req, pdfMeta.res);
    expect(pdfMeta.result.status).toBe(404);
    expect(pdfMeta.result.headers['cache-control']).toContain('no-store');

    const pdfClaim = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/vk/miniapp/files/${pdfIntent.intentId}/claims`,
      headers: handleHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, pdfClaim.req, pdfClaim.res);
    expect(pdfClaim.result.status).toBe(404);
    expect(pdfClaim.result.headers['cache-control']).toContain('no-store');

    // Маршрут 2: GET /:fileId/metadata -> без sourceKind
    const meta = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/metadata`,
      headers: handleHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, meta.req, meta.res);
    expect(meta.result.status).toBe(200);
    const metaJson = JSON.parse(meta.result.body.toString('utf8')) as Record<string, unknown>;
    expect(metaJson['mime']).toBe('image/jpeg');
    expect('sourceKind' in metaJson).toBe(false);

    // Маршрут 3: POST /:fileId/claims
    const claimReq = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/claims`,
      headers: handleHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, claimReq.req, claimReq.res);
    expect(claimReq.result.status).toBe(201);
    const claimJson = JSON.parse(claimReq.result.body.toString('utf8')) as {
      claimId: string;
      claimSecret: string;
      issueGeneration: number;
    };
    const claimHeaders = { ...handleHeaders, 'x-file-claim-secret': claimJson.claimSecret };

    // Маршрут 4: GET /:fileId/claims/:claimId/content
    const contentReq = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/claims/${claimJson.claimId}/content`,
      headers: claimHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, contentReq.req, contentReq.res);
    expect(contentReq.result.status).toBe(200);
    expect(contentReq.result.headers['content-type']).toBe('image/jpeg');
    expect(contentReq.result.headers['x-content-type-options']).toBe('nosniff');
    expect(contentReq.result.headers['cache-control']).toContain('no-store');
    expect(contentReq.result.body).toEqual(jpegBytes);

    // Маршрут 5: POST /:fileId/claims/:claimId/release
    const releaseReq = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/claims/${claimJson.claimId}/release`,
      headers: claimHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, releaseReq.req, releaseReq.res, {
      issueGeneration: claimJson.issueGeneration,
      reason: 'CLOSED',
    });
    expect(releaseReq.result.status).toBe(200);
    expect(JSON.parse(releaseReq.result.body.toString('utf8'))).toEqual({ released: true });

    // Проверка через реальный NestJS + boundedJson (VkChannelModule + RouteFamilyPolicy /api/v1/channels/vk/miniapp/files)
    const mod = createVkTCompositionModule({
      pool: fixture.runtime,
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' },
      logger: new SafeLogger('api'),
      offerPorts: { revocationGate: gate, revocationJournal: journal, clientFileLedger: ledger },
      overrides: {
        keyring: ring,
        storage,
        connections: [{
          connectionId,
          environment: 'SYNTHETIC',
          groupId: GROUP_ID,
          webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
          confirmationToken: 'syn-conf',
          accessToken: SYNTHETIC_ACCESS_TOKEN,
          expectedAppId: EXPECTED_APP_ID,
          appSecret: SYNTHETIC_APP_SECRET,
        }],
      },
    });
    const moduleRef = await Test.createTestingModule({ imports: [mod] }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(boundedJson);
    await app.listen(0, '127.0.0.1');
    try {
      const addr = (app.getHttpServer() as Server).address() as AddressInfo;
      const base = `http://127.0.0.1:${String(addr.port)}`;
      const httpBoot = await fetch(`${base}/api/v1/channels/vk/miniapp/files/bootstrap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vk-Launch-Params': launchParams,
          'X-Channel-Connection-Id': connectionId,
        },
        body: JSON.stringify({ actionToken }),
      });
      expect(httpBoot.status).toBe(200);
      expect(httpBoot.headers.get('cache-control')).toContain('no-store');

      // Превышение 16 KiB -> RouteFamilyPolicy JSON problem { ok: false, code: 'PAYLOAD_TOO_LARGE' }
      const http413 = await fetch(`${base}/api/v1/channels/vk/miniapp/files/bootstrap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vk-Launch-Params': launchParams,
          'X-Channel-Connection-Id': connectionId,
        },
        body: JSON.stringify({ actionToken: 'a'.repeat(17_000) }),
      });
      expect(http413.status).toBe(413);
      expect(http413.headers.get('cache-control')).toContain('no-store');
      expect(await http413.json()).toEqual({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    } finally {
      await app.close();
    }

    // Аудит P07_READ_CLIENT_FILE зафиксирован
    const { rows: auditRows } = await fixture.runtime.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM foundation.audit_logs
        WHERE operation = 'P07_READ_CLIENT_FILE'
          AND details->>'requestId' = $1`,
      [requestId],
    );
    expect(auditRows[0]?.cnt).toBeGreaterThanOrEqual(1);

    // Выдача claim до отзыва согласия, затем отзыв согласия REQUEST_PROCESSING -> мгновенный отказ на content и metadata
    const preRevokeClaimReq = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/claims`,
      headers: handleHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, preRevokeClaimReq.req, preRevokeClaimReq.res);
    expect(preRevokeClaimReq.result.status).toBe(201);
    const preRevokeClaim = JSON.parse(preRevokeClaimReq.result.body.toString('utf8')) as {
      claimId: string;
      claimSecret: string;
    };

    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
         SELECT $1::uuid, c.channel_endpoint_id, c.document_id, c.document_version_id, 'REQUEST_PROCESSING', 'REVOKED',
                c.legal_basis, 'CHANNEL', $2::uuid, c.id
           FROM foundation.consent_records c
          WHERE c.id = $3::uuid`,
        [randomUUID(), randomUUID(), bound.requestProcessingConsentId],
      );
      await fenceClientFileGrantsForConsent(client, bound.requestProcessingConsentId);
    });

    const afterRevokeContent = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/claims/${preRevokeClaim.claimId}/content`,
      headers: { ...handleHeaders, 'x-file-claim-secret': preRevokeClaim.claimSecret },
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, afterRevokeContent.req, afterRevokeContent.res);
    expect([404, 409]).toContain(afterRevokeContent.result.status);
    expect(afterRevokeContent.result.headers['cache-control']).toContain('no-store');

    const afterRevokeMeta = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/vk/miniapp/files/${fileId}/metadata`,
      headers: handleHeaders,
    });
    await dispatchVkMiniAppFilesRequest(filesDeps, afterRevokeMeta.req, afterRevokeMeta.res);
    expect([403, 404, 409]).toContain(afterRevokeMeta.result.status);
    expect(afterRevokeMeta.result.headers['cache-control']).toContain('no-store');
  });
});
