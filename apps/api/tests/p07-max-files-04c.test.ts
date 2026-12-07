/**
 * P07-MAX · приёмочный тест безопасного CDN-загрузчика (`MAX-04`), правила `Q04c-5`
 * (публикация `JPEG/PNG/WebP`, штатный `REJECTED` на PDF) и 5 маршрутов
 * `max.miniapp-files.ts` (`MAX-03`: `/bootstrap` без `sourceKind`, `/metadata` без
 * `sourceKind`, `/claims`, `/content`, `/release` с `Cache-Control: no-store`,
 * `400` на query string, отзыв согласия -> `STALE_CLAIM`/`404`)
 * (docs/P07-MAX-CONTRACT.md §6, §8).
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import type { ConnectionSecretMaterial } from '../src/channels/shared/ports.js';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { changeCrossChannelConsent } from '../src/requests/identity/number-change.js';
import { continueHistory, DEFAULT_ACTIVITY_POLICY } from '../src/requests/identity/continuation.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeContact, writePreference } from '../src/requests/intake/store.js';
import { openClientIntakeDraft } from '../src/files/client-files/draft.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import type { ClientFilesServicePorts } from '../src/files/client-files/types.js';
import {
  createSharpClientFileSanitizer,
  dispatchMaxMiniAppFilesRequest,
  downloadMaxCdnAttachment,
  isBlockedIpAddress,
  MAX_DOWNLOAD_LIMIT_BYTES,
  MaxCdnDownloadError,
  type MaxMiniAppFilesDeps,
} from '../src/channels/max/index.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
  createTestKeyring,
  createTestRevocationJournal,
  initReadyGate,
  makeProof,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { seedCatalogBasics } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CONNECTION_ID = '88888888-8888-4888-8888-888888888888';
const SYNTHETIC_ACCESS_KEY = 'synthetic-max-access-key-v1';

const MATERIAL: ConnectionSecretMaterial = {
  connectionId: CONNECTION_ID,
  provider: 'MAX',
  environment: 'SYNTHETIC',
  activeWebhookSecrets: ['synthetic-max-webhook-secret-v1'],
  accessToken: SYNTHETIC_ACCESS_KEY,
};

function signInitData(accessToken: string, userId: string, authDateSec: number): string {
  const userJson = `{"id":${userId},"first_name":"Мария"}`;
  const pairs: [string, string][] = [
    ['auth_date', String(authDateSec)],
    ['query_id', 'qry-files-1'],
    ['user', userJson],
  ];
  const dataCheckString = pairs
    .slice()
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  return new URLSearchParams([...pairs, ['hash', hash]]).toString();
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

describe('P07-MAX · безопасный CDN-загрузчик MAX-04 (SSRF, TLS, редиректы, 10 MiB)', () => {
  it('блокирует приватные, loopback, link-local, CGNAT, multicast и IPv4-mapped адреса', () => {
    for (const bad of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.10', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
      expect(isBlockedIpAddress(bad)).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('2001:4860:4860::8888')).toBe(false);
  });

  it('скачивает файл с pinned lookup, servername, TLS >= 1.2, без Authorization/ca и ограничивает <= 1 редирект и <= 10 MiB', async () => {
    const observedOptions: Record<string, unknown>[] = [];
    let destroyedOnOversize = false;
    let redirectResDestroyed = 0;
    let redirectResResumed = 0;
    let mode: 'ok' | 'redirect-once' | 'redirect-twice' | 'oversize-stream' = 'ok';

    const fakeHttpsRequest = (reqOpts: Record<string, unknown>, cb: (res: IncomingMessage) => void): ClientRequest => {
      observedOptions.push(reqOpts);
      // Проверяем pinned lookup синхронно
      const lookup = reqOpts['lookup'] as (h: string, o: unknown, fn: (e: null, a: string, f: number) => void) => void;
      lookup('cdn.max.ru', {}, (_err, addr, family) => {
        expect(addr).toBe('93.184.216.34');
        expect(family).toBe(4);
      });

      const req = new EventEmitter() as unknown as ClientRequest;
      req.destroy = () => {
        destroyedOnOversize = true;
        return req;
      };
      req.end = () => {
        const res = new EventEmitter() as unknown as IncomingMessage;
        let isRedirectResponse = false;
        res.resume = () => {
          if (isRedirectResponse) { redirectResResumed += 1; }
          return res;
        };
        res.destroy = () => {
          if (isRedirectResponse) { redirectResDestroyed += 1; }
          return res;
        };

        if (mode === 'redirect-once' && observedOptions.length === 1) {
          isRedirectResponse = true;
          res.statusCode = 302;
          res.headers = { location: 'https://edge.mycdn.me/photo.jpg' };
          cb(res);
          return req;
        }
        if (mode === 'redirect-twice') {
          isRedirectResponse = true;
          res.statusCode = 302;
          res.headers = { location: 'https://edge.mycdn.me/next.jpg' };
          cb(res);
          return req;
        }

        res.statusCode = 200;
        res.headers = { 'content-type': 'image/jpeg' };
        cb(res);
        if (mode === 'oversize-stream') {
          res.emit('data', Buffer.alloc(6 * 1024 * 1024, 0xaa));
          res.emit('data', Buffer.alloc(5 * 1024 * 1024, 0xbb));
          return req;
        }
        res.emit('data', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        res.emit('end');
        return req;
      };
      return req;
    };

    const publicDns = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    const logs: string[] = [];

    // 1. Успешное скачивание: нет Authorization, нет ca, minVersion = TLSv1.2
    const file = await downloadMaxCdnAttachment(
      'https://cdn.max.ru/pic.jpg?sig=secret-sig',
      { allowedCdnHostSuffixes: ['.max.ru', '.mycdn.me'] },
      { dnsLookup: publicDns, httpsRequest: fakeHttpsRequest as never, logger: { event: (e) => logs.push(e) } },
    );
    expect(file.byteSize).toBe(4);
    expect(file.declaredMime).toBe('image/jpeg');
    expect(observedOptions[0]?.['servername']).toBe('cdn.max.ru');
    expect(observedOptions[0]?.['minVersion']).toBe('TLSv1.2');
    expect('ca' in (observedOptions[0] ?? {})).toBe(false);
    const sentHeaders = observedOptions[0]?.['headers'] as Record<string, string>;
    expect(sentHeaders['Authorization']).toBeUndefined();
    expect(sentHeaders['authorization']).toBeUndefined();

    // 2. Один редирект внутри allowlist проходит, закрывая первое соединение (destroy, не resume)
    observedOptions.length = 0;
    redirectResDestroyed = 0;
    redirectResResumed = 0;
    mode = 'redirect-once';
    const redirected = await downloadMaxCdnAttachment(
      'https://cdn.max.ru/pic.jpg',
      { allowedCdnHostSuffixes: ['.max.ru', '.mycdn.me'] },
      { dnsLookup: publicDns, httpsRequest: fakeHttpsRequest as never },
    );
    expect(redirected.byteSize).toBe(4);
    expect(observedOptions).toHaveLength(2);
    expect(redirectResDestroyed).toBe(1);
    expect(redirectResResumed).toBe(0);

    // 2б. Таймаут покрывает фазу DNS-разрешения (зависший DNS обрывается в пределах timeoutMs)
    await expect(
      downloadMaxCdnAttachment(
        'https://cdn.max.ru/slow-dns.jpg',
        { allowedCdnHostSuffixes: ['.max.ru'], timeoutMs: 25 },
        {
          dnsLookup: () => new Promise(() => undefined),
          httpsRequest: fakeHttpsRequest as never,
          logger: { event: (e) => logs.push(e) },
        },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'DOWNLOAD_FAILED' }));

    // 3. Второй редирект отклоняется
    observedOptions.length = 0;
    mode = 'redirect-twice';
    await expect(
      downloadMaxCdnAttachment(
        'https://cdn.max.ru/pic.jpg',
        { allowedCdnHostSuffixes: ['.max.ru', '.mycdn.me'] },
        { dnsLookup: publicDns, httpsRequest: fakeHttpsRequest as never, logger: { event: (e) => logs.push(e) } },
      ),
    ).rejects.toThrow(MaxCdnDownloadError);

    // 4. Потоковое превышение 10 MiB вызывает req.destroy()
    mode = 'oversize-stream';
    await expect(
      downloadMaxCdnAttachment(
        'https://cdn.max.ru/huge.jpg',
        { allowedCdnHostSuffixes: ['.max.ru'], maxBytes: MAX_DOWNLOAD_LIMIT_BYTES },
        { dnsLookup: publicDns, httpsRequest: fakeHttpsRequest as never, logger: { event: (e) => logs.push(e) } },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'FILE_TOO_LARGE' }));
    expect(destroyedOnOversize).toBe(true);
    expect(logs).toContain('channel_file_download_failed');

    // 5. SSRF по приватному IP и чужой домен отклоняются до httpsRequest
    await expect(
      downloadMaxCdnAttachment(
        'https://cdn.max.ru/ssrf.jpg',
        { allowedCdnHostSuffixes: ['.max.ru'] },
        {
          dnsLookup: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
          httpsRequest: fakeHttpsRequest as never,
        },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'SSRF_BLOCKED' }));

    // 6. Аудит P07-MAX: application/octet-stream от CDN не затирает declaredMime='image/jpeg'
    const octetStreamReq = (_opts: unknown, cb: (res: EventEmitter & { statusCode: number; headers: Record<string, string>; complete: boolean; destroy: () => void }) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; complete: boolean; destroy: () => void };
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/octet-stream' };
        res.complete = true;
        res.destroy = () => undefined;
        cb(res);
        res.emit('data', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        res.emit('end');
      };
      return req;
    };
    const octetResult = await downloadMaxCdnAttachment(
      'https://cdn.max.ru/raw-photo.bin',
      { allowedCdnHostSuffixes: ['.max.ru'], declaredMime: 'image/jpeg' },
      { dnsLookup: publicDns, httpsRequest: octetStreamReq as never },
    );
    expect(octetResult.declaredMime).toBe('image/jpeg');

    await expect(
      downloadMaxCdnAttachment(
        'https://evil.example/a.jpg',
        { allowedCdnHostSuffixes: ['.max.ru'] },
        { dnsLookup: publicDns, httpsRequest: fakeHttpsRequest as never },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'URL_NOT_ALLOWED' }));
  });

  it('аудит-регрессия: блокирует NAT64/IPv4-compat/IPv4-translated/6to4/Teredo/site-local/TEST-NET, отклоняет битые hostnames и логирует синхронный throw httpsRequest', async () => {
    for (const badIp of [
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::127.0.0.1',
      '::7f00:1',
      '::ffff:0:7f00:1',
      '2002:7f00:1::',
      '2001:0::1',
      'fec0::1',
      '192.0.2.1',
    ]) {
      expect(isBlockedIpAddress(badIp)).toBe(true);
    }

    const publicDns = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    for (const badUrl of ['https://..max.ru/a.jpg', 'https://[::1]/a.jpg', 'https://cdn.max.ru./a.jpg']) {
      await expect(
        downloadMaxCdnAttachment(
          badUrl,
          { allowedCdnHostSuffixes: ['.max.ru'] },
          { dnsLookup: publicDns },
        ),
      ).rejects.toThrow(expect.objectContaining({ code: 'URL_NOT_ALLOWED' }));
    }

    const logs: string[] = [];
    await expect(
      downloadMaxCdnAttachment(
        'https://cdn.max.ru/sync-throw.jpg',
        { allowedCdnHostSuffixes: ['.max.ru'] },
        {
          dnsLookup: publicDns,
          httpsRequest: () => {
            throw new Error('sync socket init error');
          },
          logger: { event: (e) => { logs.push(e); } },
        },
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'DOWNLOAD_FAILED' }));
    expect(logs).toContain('channel_file_download_failed');
  });

  it('аудит-регрессия R3: IPv6 с %zone блокируется, битый percent-encoding в dispatchMaxMiniAppFilesRequest -> 400 + no-store, sharp режет анимацию и EXIF', async () => {
    // 1. IPv6 с %zone-id блокируется как небезопасный адрес.
    expect(isBlockedIpAddress('2001:4860::1%eth0')).toBe(true);

    // 2. Битый percent-encoding в URL-пути возвращает 400 + Cache-Control: no-store, а не 500.
    const badPath = makeHttpReqRes({
      method: 'GET',
      url: '/api/v1/channels/max/miniapp/files/%ZZ/metadata',
      headers: {
        'x-channel-connection-id': CONNECTION_ID,
        'x-max-init-data': 'dummy',
      },
    });
    await dispatchMaxMiniAppFilesRequest(
      {
        pool: { connect: () => Promise.reject(new Error('unused')) },
        expectedEnvironment: 'SYNTHETIC',
        resolveConnection: () => Promise.resolve(null),
        audit: createHistoryAudit({ connect: () => Promise.reject(new Error('unused')) }),
        gate: new RevocationRuntimeGate(),
        ledger: createTestClientFileLedger(),
        ring: createTestKeyring(),
        storage: createTestClientFileStorage(),
        fStorageReader: () => Promise.reject(new Error('unused')),
      },
      badPath.req,
      badPath.res,
    );
    expect(badPath.result.status).toBe(400);
    expect(badPath.result.headers['cache-control']).toContain('no-store');

    // 3. createSharpClientFileSanitizer удаляет EXIF и отклоняет многостраничные/анимированные изображения.
    const sanitizer = createSharpClientFileSanitizer();
    const withExif = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 40, b: 80 } },
    })
      .withMetadata({ exif: { IFD0: { ImageDescription: 'secret-gps-note' } } })
      .jpeg()
      .toBuffer();
    const cleanRes = await sanitizer.sanitize('image/jpeg', withExif);
    expect(cleanRes.kind).toBe('SANITIZED');
    if (cleanRes.kind === 'SANITIZED') {
      const cleanMeta = await sharp(cleanRes.output.bytes).metadata();
      expect(cleanMeta.exif).toBeUndefined();
    }

    const frame1 = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    }).png().toBuffer();
    const frame2 = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
    }).png().toBuffer();
    const multiPageWebp = await sharp([frame1, frame2], { join: { animated: true } })
      .webp()
      .toBuffer();
    const multiMeta = await sharp(multiPageWebp).metadata();
    expect(multiMeta.pages).toBe(2);
    const animRes = await sanitizer.sanitize('image/webp', multiPageWebp);
    expect(animRes).toEqual({ kind: 'REJECTED', reason: 'UNSUPPORTED_ANIMATION' });
  });
});

p07DatabaseIntegration('P07-MAX · БД 04c (Q04c-5 фото vs PDF REJECTED) и 5 маршрутов max.miniapp-files.ts (MAX-03)', () => {
  let fixture: P07Fixture;
  let connectionId = '';
  let crossDocVersionId = '';
  const ring = createTestKeyring();

  beforeAll(async () => {
    fixture = await startP07Database();
    connectionId = await seedChannelConnection(fixture, 'MAX', 'SYNTHETIC');
    crossDocVersionId = await fixture.basis(async (client) => {
      const documentId = randomUUID();
      const versionId = randomUUID();
      const body = 'Synthetic cross-channel consent for P07-MAX files suite';
      await client.query(`INSERT INTO foundation.legal_documents(id, purpose, kind)
        VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`, [documentId]);
      await client.query(`INSERT INTO foundation.legal_document_versions
          (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
        VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Synthetic consent', $3,
          encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:p07-max', $4)`,
      [versionId, documentId, body, fixture.staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1', [documentId, versionId]);
      return versionId;
    });
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 30_000);

  it('публикует JPEG и WebP, переводит PDF в REJECTED и обслуживает все 5 маршрутов max.miniapp-files.ts (query 400 + отзыв согласия с выданным claim)', async () => {
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    const journal = createTestRevocationJournal();
    const gate = await initReadyGate(fixture, journal);
    const catalog = await seedCatalogBasics(fixture);
    const audit = createHistoryAudit(fixture.runtime);
    const ledger = createTestClientFileLedger();
    const storage = createTestClientFileStorage();
    const sanitizer = createTestClientFileSanitizer();

    const filesPorts: ClientFilesServicePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      ledger,
      storage,
      sanitizer,
      quarantineBucket: 'quarantine-bucket',
      sanitizedBucket: 'sanitized-bucket',
      runtimeEpoch: () => 1,
      fStorageReader: () => Promise.resolve(Buffer.alloc(0)),
      limits: { maxIdentityConcurrentStreams: 2 },
    };

    const subject = '9007199254742001';
    const ctx: P07ChannelContext = { provider: 'MAX', connectionId, subject, environment: 'SYNTHETIC' };
    const proof = makeProof(ctx, '+79007778899');

    await fixture.asRuntime(async (client) => {
      await continueHistory(
        client,
        { ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY },
        { claim: { context: ctx, proof }, key: `cont-files-${randomUUID()}` },
      );
      await changeCrossChannelConsent(
        client,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'GIVEN',
          claim: { context: ctx, proof },
          documentVersionId: crossDocVersionId,
          expectedBindingVersion: 1,
          evidenceRef: randomUUID(),
          key: `consent-files-${randomUUID()}`,
        },
      );
    });

    const draft = await openClientIntakeDraft(fixture.runtime, filesPorts, {
      proof,
      context: ctx,
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    // 1. Загружаем JPEG -> READY
    const jpegIntent = await createClientFileIntent(fixture.runtime, filesPorts, {
      context: ctx,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 8,
      idempotencyKey: randomUUID(),
    });
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    await uploadClientFileAttempt(fixture.runtime, filesPorts, {
      context: ctx,
      intentId: jpegIntent.intentId,
      rawBytes: jpegBytes,
    });
    const jpegPub = await processAndPublishClientFile(fixture.runtime, filesPorts, jpegIntent.intentId);
    expect(jpegPub.state).toBe('READY');
    expect(jpegPub.fileId).toBeTruthy();

    // 1б. Загружаем WebP -> READY
    const webpBytes = Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'latin1');
    const webpIntent = await createClientFileIntent(fixture.runtime, filesPorts, {
      context: ctx,
      draftId: draft.draftId,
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
    expect(webpPub.fileId).toBeTruthy();

    // 2. Загружаем PDF -> штатный REJECTED по 037 DDL / Q04c-5
    const pdfIntent = await createClientFileIntent(fixture.runtime, filesPorts, {
      context: ctx,
      draftId: draft.draftId,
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

    // 3. Создаём заявку с опубликованным JPEG
    const requestRow = await fixture.asRuntime((client) =>
      applyChannelSubmit(
        client,
        {
          ring,
          keySlots,
          policyId: fixture.policyId,
          activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
          revocationGate: gate,
          city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
          workflow: () => Promise.resolve('wf-r2-p05-v1'),
          target: () => 'NEW',
          aggregate: async (c, inp) => {
            const cfg = { ring, keySlots, environment: keySlots.environment };
            if (!inp.row.current_contact_revision_id || !inp.row.current_preference_revision_id
              || !inp.row.current_address_revision_id || !inp.row.current_appliance_revision_id) {
              throw new Error('Missing revision ids');
            }
            await writeContact(c, cfg, inp.row.id, inp.row.current_contact_revision_id, 1, 'MESSENGER', inp.contact);
            await writePreference(c, inp.row.id, inp.row.current_preference_revision_id, 1, 'MESSENGER', inp.timezone, undefined, undefined, inp.form.preferredWindows);
            await writeAddress(c, cfg, inp.row, inp.row.current_address_revision_id, 1, inp.form.address);
            await writeAppliance(c, cfg, inp.row.id, inp.row.current_appliance_revision_id, 1, inp.form.appliance, inp.form.fault);
          },
        },
        {
          channel: ctx,
          proof,
          draftId: draft.draftId,
          attachmentIntentIds: [jpegIntent.intentId, webpIntent.intentId],
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId: catalog.categoryId },
            fault: { faultIds: [catalog.faultId] },
            address: { street: 'Ленина', building: '1' },
            noCall: true,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );

    const requestId = requestRow.receipt.requestId;
    const actionStore = createPgUiActionStore(fixture.runtime);
    const { token: actionToken } = await actionStore.issue({
      connectionId,
      subject,
      actionKind: 'OPEN_FILES_SHEET',
      targetRef: requestId,
      singleUse: false,
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const initData = signInitData(SYNTHETIC_ACCESS_KEY, subject, nowSec);
    const filesDeps: MaxMiniAppFilesDeps = {
      ...filesPorts,
      pool: fixture.runtime,
      expectedEnvironment: 'SYNTHETIC',
      resolveConnection: (id) => Promise.resolve(id === connectionId ? { material: { ...MATERIAL, connectionId }, state: 'ACTIVE', maintenance: false } : null),
    };

    const baseHeaders = {
      'x-max-init-data': initData,
      'x-channel-connection-id': connectionId,
    };

    // Query-строка строго даёт 400 + Cache-Control: no-store
    const queryRefusal = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/max/miniapp/files/bootstrap?requestId=leak',
      headers: baseHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, queryRefusal.req, queryRefusal.res, { actionToken });
    expect(queryRefusal.result.status).toBe(400);
    expect(queryRefusal.result.headers['cache-control']).toContain('no-store');

    // Маршрут 1: POST /bootstrap -> { requestHandle, files } без sourceKind
    const boot = makeHttpReqRes({
      method: 'POST',
      url: '/api/v1/channels/max/miniapp/files/bootstrap',
      headers: baseHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, boot.req, boot.res, { actionToken });
    expect(boot.result.status).toBe(200);
    expect(boot.result.headers['cache-control']).toContain('no-store');
    const bootJson = JSON.parse(boot.result.body.toString('utf8')) as {
      requestHandle: string;
      files: { id: string; mime: string; bytes: number; sourceKind?: unknown }[];
    };
    expect(bootJson.files).toHaveLength(2);
    const jpegFile = bootJson.files.find((f) => f.id === jpegPub.fileId);
    const webpFile = bootJson.files.find((f) => f.id === webpPub.fileId);
    expect(jpegFile).toBeDefined();
    expect(jpegFile?.mime).toBe('image/jpeg');
    expect(webpFile).toBeDefined();
    expect(webpFile?.mime).toBe('image/webp');
    for (const file of bootJson.files) {
      expect('sourceKind' in file).toBe(false);
    }

    const fileId = jpegPub.fileId;
    const webpFileId = webpPub.fileId;
    if (!fileId || !webpFileId) { throw new Error('expected published fileIds'); }
    const handleHeaders = { ...baseHeaders, 'x-request-handle': bootJson.requestHandle };

    // Маршрут 2: GET /:fileId/metadata -> без sourceKind (JPEG и WebP)
    const meta = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/metadata`,
      headers: handleHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, meta.req, meta.res);
    expect(meta.result.status).toBe(200);
    const metaJson = JSON.parse(meta.result.body.toString('utf8')) as Record<string, unknown>;
    expect('sourceKind' in metaJson).toBe(false);

    const webpMeta = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/max/miniapp/files/${webpFileId}/metadata`,
      headers: handleHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, webpMeta.req, webpMeta.res);
    expect(webpMeta.result.status).toBe(200);
    const webpMetaJson = JSON.parse(webpMeta.result.body.toString('utf8')) as Record<string, unknown>;
    expect(webpMetaJson['mime']).toBe('image/webp');
    expect('sourceKind' in webpMetaJson).toBe(false);

    // Маршрут 3: POST /:fileId/claims
    const claimReq = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/claims`,
      headers: handleHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, claimReq.req, claimReq.res);
    expect(claimReq.result.status).toBe(201);
    const claimJson = JSON.parse(claimReq.result.body.toString('utf8')) as {
      claimId: string;
      claimSecret: string;
      issueGeneration: number;
    };

    // Query-строка строго даёт 400 + Cache-Control: no-store на ВСЕХ остальных 4 маршрутах (bootstrap уже проверен выше)
    const claimHeaders = { ...handleHeaders, 'x-file-claim-secret': claimJson.claimSecret };
    const queryRouteChecks: readonly {
      readonly method: string;
      readonly url: string;
      readonly headers: Record<string, string>;
      readonly body?: unknown;
    }[] = [
      {
        method: 'GET',
        url: `/api/v1/channels/max/miniapp/files/${fileId}/metadata?initData=leak`,
        headers: handleHeaders,
      },
      {
        method: 'POST',
        url: `/api/v1/channels/max/miniapp/files/${fileId}/claims?requestHandle=leak`,
        headers: handleHeaders,
      },
      {
        method: 'GET',
        url: `/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimJson.claimId}/content?requestHandle=leak`,
        headers: claimHeaders,
      },
      {
        method: 'POST',
        url: `/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimJson.claimId}/release?initData=leak`,
        headers: claimHeaders,
        body: { issueGeneration: claimJson.issueGeneration, reason: 'CLOSED' },
      },
    ];
    for (const check of queryRouteChecks) {
      const q = makeHttpReqRes({ method: check.method, url: check.url, headers: check.headers });
      await dispatchMaxMiniAppFilesRequest(filesDeps, q.req, q.res, check.body);
      expect(q.result.status).toBe(400);
      expect(q.result.headers['cache-control']).toContain('no-store');
    }

    // Маршрут 4: GET /:fileId/claims/:claimId/content
    const contentReq = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimJson.claimId}/content`,
      headers: claimHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, contentReq.req, contentReq.res);
    expect(contentReq.result.status).toBe(200);
    expect(contentReq.result.headers['content-type']).toBe('image/jpeg');
    expect(contentReq.result.headers['x-content-type-options']).toBe('nosniff');
    expect(contentReq.result.headers['cache-control']).toContain('no-store');

    // Маршрут 5: POST /:fileId/claims/:claimId/release
    const releaseReq = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimJson.claimId}/release`,
      headers: claimHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, releaseReq.req, releaseReq.res, {
      issueGeneration: claimJson.issueGeneration,
      reason: 'CLOSED',
    });
    expect(releaseReq.result.status).toBe(200);
    expect(JSON.parse(releaseReq.result.body.toString('utf8'))).toEqual({ released: true });

    // Выдаём валидный claim ДО отзыва согласия, затем отзываем согласие и пробуем /claims/:claimId/content
    const preRevokeClaimReq = makeHttpReqRes({
      method: 'POST',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/claims`,
      headers: handleHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, preRevokeClaimReq.req, preRevokeClaimReq.res);
    expect(preRevokeClaimReq.result.status).toBe(201);
    const preRevokeClaim = JSON.parse(preRevokeClaimReq.result.body.toString('utf8')) as {
      claimId: string;
      claimSecret: string;
      issueGeneration: number;
    };

    // Отзыв согласия -> мгновенный 409 (STALE_CLAIM) или 404 на ранее выданном claim и на metadata
    await fixture.asRuntime((client) =>
      changeCrossChannelConsent(
        client,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'REVOKED',
          context: ctx,
          expectedBindingVersion: 2,
          evidenceRef: randomUUID(),
          key: `rev-${randomUUID()}`,
        },
      ),
    );

    const afterRevokeContent = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/claims/${preRevokeClaim.claimId}/content`,
      headers: { ...handleHeaders, 'x-file-claim-secret': preRevokeClaim.claimSecret },
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, afterRevokeContent.req, afterRevokeContent.res);
    expect([404, 409]).toContain(afterRevokeContent.result.status);
    expect(afterRevokeContent.result.headers['cache-control']).toContain('no-store');
    if (afterRevokeContent.result.status === 409) {
      const errBody = JSON.parse(afterRevokeContent.result.body.toString('utf8')) as { code?: string };
      expect(errBody.code).toBe('STALE_CLAIM');
    }

    const afterRevoke = makeHttpReqRes({
      method: 'GET',
      url: `/api/v1/channels/max/miniapp/files/${fileId}/metadata`,
      headers: handleHeaders,
    });
    await dispatchMaxMiniAppFilesRequest(filesDeps, afterRevoke.req, afterRevoke.res);
    expect([403, 404, 409]).toContain(afterRevoke.result.status);
    expect(afterRevoke.result.headers['cache-control']).toContain('no-store');
  });
});
