/**
 * P07-MAX-LIVE · Readiness Checker (`SCHEDULED_CHECKER`), `secret-provider.ts`,
 * `tls-trust.ts` и расширение `MaxBotApiClient` (`GET /me`, `GET/DELETE/POST /subscriptions`)
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1–§1.3, §5).
 */
import { X509Certificate, createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PeerCertificate } from 'node:tls';
import type {
  AdapterCapabilities,
  DeliveryStatus,
  SendResult,
} from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHANNEL_CHECK_KINDS, ChannelEvidenceServicePorts } from '../src/channels/admin/index.js';
import type { ChannelCheckerPrincipal } from '../src/channels/admin/types.js';
import {
  buildCheckerAdapterRegistryFromEnv,
  buildVerifyMiniAppRoutes,
  parseCheckerEnvironment,
} from '../src/channels/live/checker-cli.js';
import {
  ConnectionSecretError,
  DEFAULT_LIVE_LEGAL_DOCUMENTS,
  READINESS_ALGORITHM_VERSION,
  SECRET_REF_PATTERN,
  assertLiveTlsPreflight,
  buildWebhookTargetUrl,
  computeConfigurationDigest,
  computeSecretMaterialFingerprint,
  createConnectionSecretProvider,
  executeReadinessProbe,
  inspectRussianTrustedCaPool,
  isSelfSignedPeerCertificate,
  isValidSecretRef,
  listPendingCheckRuns,
  loadLiveLegalDocumentsForDigest,
  probeTlsEndpoint,
  processReadinessCheckRun,
  resolveConnectionSecretMaterialSync,
  runPendingReadinessChecks,
  seedLiveLegalDocuments,
  verifyConfigurationDigest,
  type PendingCheckRun,
} from '../src/channels/live/index.js';
import { MaxChannelAdapter, MAX_ADAPTER_CAPABILITIES } from '../src/channels/max/max.adapter.js';
import { MaxBotApiClient, MaxRateLimiter } from '../src/channels/max/max.client.js';
import { MAX_SUPPORTED_UPDATE_TYPES } from '../src/channels/max/max.types.js';
import type { Adapter, AdapterRegistryPort } from '../src/notifications/ports.js';
import {
  Q18_3_PRODUCTION_POLICY,
  computeQ182TextsDigest,
  computeQ183PolicyDigest,
} from '../src/notifications/production-templates.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function derLen(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const hex = len.toString(16);
  const padded = hex.length % 2 === 0 ? hex : `0${hex}`;
  const bytes = Buffer.from(padded, 'hex');
  return Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function makeSyntheticX509Pem(
  commonName: string,
  notBefore: Date,
  notAfter: Date,
  isCa = true,
  issuerCommonName = commonName,
): string {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = Buffer.from('300a06082a8648ce3d040302', 'hex'); // ecdsa-with-SHA256
  const version = derTag(0xa0, derTag(0x02, Buffer.from([0x02])));
  const serial = derTag(0x02, Buffer.from([0x01]));
  const cnOid = Buffer.from('0603550403', 'hex');
  const buildName = (cn: string): Buffer =>
    derTag(0x30, derTag(0x31, derTag(0x30, Buffer.concat([cnOid, derTag(0x0c, Buffer.from(cn, 'utf8'))]))));
  const issuerName = buildName(issuerCommonName);
  const subjectName = buildName(commonName);
  const validity = derTag(0x30, Buffer.concat([derUtcTime(notBefore), derUtcTime(notAfter)]));
  const tbsParts: Buffer[] = [version, serial, sigAlg, issuerName, validity, subjectName, spki];
  if (isCa) {
    const basicConstraints = derTag(0x30, Buffer.concat([
      Buffer.from('0603551d13', 'hex'),
      Buffer.from('0101ff', 'hex'),
      Buffer.from('040530030101ff', 'hex'),
    ]));
    tbsParts.push(derTag(0xa3, derTag(0x30, basicConstraints)));
  }
  const tbs = derTag(0x30, Buffer.concat(tbsParts));
  const sig = sign('sha256', tbs, privateKey);
  const bitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, bitString]));
  const b64 = certDer.toString('base64').match(/.{1,64}/gu)?.join('\n') ?? certDer.toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

const SYNTHETIC_MAX_ACCESS = 'max_syn_token_alpha_001';
const SYNTHETIC_MAX_SECRET = 'max_syn_webhook_secret_001';
const SYNTHETIC_MAX_SECRET_NEXT = 'max_syn_webhook_secret_002';

describe('P07-MAX-LIVE · secret-provider.ts, tls-trust.ts, MaxBotApiClient и readiness-checker', () => {
  it('валидирует строчный secretRef, отображает env:<name> через .toUpperCase(), читает file:<path> и проверяет configurationDigest', async () => {
    expect(isValidSecretRef('env:max_bot_live')).toBe(true);
    expect(isValidSecretRef('file:/run/secrets/max_bot_live')).toBe(true);
    expect(isValidSecretRef('env:MAX_BOT_LIVE')).toBe(false);
    expect(isValidSecretRef('ab')).toBe(false);
    expect(SECRET_REF_PATTERN.test('env:max_bot_live')).toBe(true);

    const envPayload = JSON.stringify({
      accessToken: SYNTHETIC_MAX_ACCESS,
      activeWebhookSecrets: [SYNTHETIC_MAX_SECRET, SYNTHETIC_MAX_SECRET_NEXT],
    });
    const provider = createConnectionSecretProvider({
      env: { MAX_BOT_LIVE: envPayload },
      readSecretFile: (path) => {
        if (path === '/run/secrets/max_bot_live') {
          return Promise.resolve(envPayload);
        }
        return Promise.reject(new Error('ENOENT'));
      },
    });

    const connId = randomUUID();
    const resolvedEnv = await provider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'env:max_bot_live',
    });
    expect(resolvedEnv.accessToken).toBe(SYNTHETIC_MAX_ACCESS);
    expect(resolvedEnv.activeWebhookSecrets).toEqual([SYNTHETIC_MAX_SECRET, SYNTHETIC_MAX_SECRET_NEXT]);

    const resolvedFile = await provider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'file:/run/secrets/max_bot_live',
    });
    expect(resolvedFile.accessToken).toBe(SYNTHETIC_MAX_ACCESS);

    // Отказ на uppercase, обходе пути (..) и неизвестной схеме.
    await expect(provider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'env:MAX_BOT_LIVE',
    })).rejects.toMatchObject({ name: 'ConnectionSecretError', code: 'INVALID_SECRET_REF' } satisfies Partial<ConnectionSecretError>);

    await expect(provider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'file:/run/../etc/passwd',
    })).rejects.toMatchObject({ name: 'ConnectionSecretError', code: 'SECRET_FILE_UNSAFE' } satisfies Partial<ConnectionSecretError>);

    await expect(provider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'vault://p/k1',
    })).rejects.toMatchObject({ name: 'ConnectionSecretError', code: 'SECRET_REF_UNSUPPORTED' } satisfies Partial<ConnectionSecretError>);

    const fp1 = computeSecretMaterialFingerprint(resolvedEnv);
    const digest = computeConfigurationDigest({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      secretFingerprint: fp1,
      webPublicOrigin: 'https://bot.example.ru',
    });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyConfigurationDigest(digest, {
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      secretFingerprint: fp1,
      webPublicOrigin: 'https://bot.example.ru',
    })).toBe(true);

    // Смена токена при прежнем secretRef меняет отпечаток и не проходит проверку дайджеста.
    const rotatedFp = computeSecretMaterialFingerprint({
      ...resolvedEnv,
      accessToken: 'max_syn_token_rotated_002',
    });
    expect(verifyConfigurationDigest(digest, {
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      secretFingerprint: rotatedFp,
      webPublicOrigin: 'https://bot.example.ru',
    })).toBe(false);
  });

  it('tls-trust.ts проверяет НУЦ Минцифры РФ через getCACertificates + X509Certificate, отвергает NODE_TLS_REJECT_UNAUTHORIZED=0 и self-signed', async () => {
    const validRootPem = makeSyntheticX509Pem(
      'Russian Trusted Root CA',
      new Date('2025-01-01T00:00:00Z'),
      new Date('2035-01-01T00:00:00Z'),
    );
    const expiredSubPem = makeSyntheticX509Pem(
      'Russian Trusted Sub CA',
      new Date('2020-01-01T00:00:00Z'),
      new Date('2021-01-01T00:00:00Z'),
    );
    const parsed = new X509Certificate(validRootPem);
    expect(parsed.subject).toContain('Russian Trusted Root CA');

    // Запрет NODE_TLS_REJECT_UNAUTHORIZED=0
    const disabled = inspectRussianTrustedCaPool({
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      getCACertificates: () => [validRootPem],
    });
    expect(disabled).toMatchObject({ ok: false, reasonCode: 'TLS_VERIFICATION_DISABLED' });
    expect(() => assertLiveTlsPreflight({
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      getCACertificates: () => [validRootPem],
    })).toThrow(/TLS_VERIFICATION_DISABLED/);

    // Отсутствующий сертификат НУЦ -> RUSSIAN_TRUSTED_CA_MISSING
    const missing = inspectRussianTrustedCaPool({
      env: {},
      getCACertificates: () => [makeSyntheticX509Pem('Other Root CA', new Date('2025-01-01T00:00:00Z'), new Date('2035-01-01T00:00:00Z'))],
    });
    expect(missing).toMatchObject({ ok: false, reasonCode: 'RUSSIAN_TRUSTED_CA_MISSING' });

    // Просроченный сертификат НУЦ -> TLS_CA_EXPIRED
    const expired = inspectRussianTrustedCaPool({
      env: {},
      now: new Date('2026-12-06T00:00:00Z'),
      getCACertificates: () => [expiredSubPem],
    });
    expect(expired).toMatchObject({ ok: false, reasonCode: 'TLS_CA_EXPIRED', expiredMatches: 1 });

    // Валидный пул 'default' -> PASS; 'system' без 'default' и leaf-сертификат (ca=false) -> FAIL
    const ok = assertLiveTlsPreflight({
      env: {},
      now: new Date('2026-12-06T00:00:00Z'),
      getCACertificates: (type) => (type === 'default' ? [validRootPem] : []),
    });
    expect(ok.ok).toBe(true);
    expect(ok.matchedSubjects).toContain('Russian Trusted Root CA');

    const systemOnly = inspectRussianTrustedCaPool({
      env: {},
      now: new Date('2026-12-06T00:00:00Z'),
      getCACertificates: (type) => (type === 'system' ? [validRootPem] : []),
    });
    expect(systemOnly).toMatchObject({ ok: false, reasonCode: 'RUSSIAN_TRUSTED_CA_MISSING' });

    const leafCertPem = makeSyntheticX509Pem(
      'Russian Trusted Root CA',
      new Date('2025-01-01T00:00:00Z'),
      new Date('2035-01-01T00:00:00Z'),
      false,
    );
    expect(new X509Certificate(leafCertPem).ca).toBe(false);
    const leafRejected = inspectRussianTrustedCaPool({
      env: {},
      now: new Date('2026-12-06T00:00:00Z'),
      getCACertificates: (type) => (type === 'default' ? [leafCertPem] : []),
    });
    expect(leafRejected).toMatchObject({ ok: false, reasonCode: 'RUSSIAN_TRUSTED_CA_MISSING' });

    // TLS 1.2+ handshake helper: принимает TLSv1.3 authorized=true, отвергает self-signed и TLSv1.1
    const goodTls = await probeTlsEndpoint({
      url: 'https://platform-api2.max.ru',
      env: {},
      tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
    });
    expect(goodTls).toEqual({ ok: true, reasonCode: null, authorized: true, protocol: 'TLSv1.3' });

    const selfSignedTls = await probeTlsEndpoint({
      url: 'https://webhook.example.ru',
      env: {},
      tlsConnect: () => Promise.resolve({ authorized: false, protocol: 'TLSv1.3', selfSigned: true }),
    });
    expect(selfSignedTls).toMatchObject({ ok: false, reasonCode: 'TLS_CERT_SELF_SIGNED' });

    const oldProtocolTls = await probeTlsEndpoint({
      url: 'https://platform-api2.max.ru',
      env: {},
      tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.1', selfSigned: false }),
    });
    expect(oldProtocolTls).toMatchObject({ ok: false, reasonCode: 'TLS_PROTOCOL_UNSUPPORTED' });

    // Строгая проверка порта 443: любой нестандартный порт (например, :8443) отвергается с TLS_INVALID_URL.
    let tlsConnectCalled = false;
    const non443Tls = await probeTlsEndpoint({
      url: 'https://bot.example.ru:8443',
      env: {},
      tlsConnect: () => {
        tlsConnectCalled = true;
        return Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false });
      },
    });
    expect(non443Tls).toEqual({ ok: false, reasonCode: 'TLS_INVALID_URL', authorized: false, protocol: null });
    expect(tlsConnectCalled).toBe(false);

    const runTlsNon443 = await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: randomUUID(),
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'TLS',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: 'a'.repeat(64),
      },
      {
        pool: { connect: () => Promise.reject(new Error('unused')), query: () => Promise.resolve({ rows: [] }) } as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'],
        adapterRegistry: { forConnection: () => undefined },
        env: {},
        webPublicOrigin: 'https://bot.example.ru:8443',
        caInspection: { getCACertificates: () => [validRootPem], now: new Date('2026-12-06T00:00:00Z') },
        tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
      },
    );
    expect(runTlsNon443).toEqual({ result: 'FAIL', reasonCode: 'TLS_INVALID_URL' });
  });

  it('MaxBotApiClient GET/DELETE не передают body и Content-Type, а проба WEBHOOK очищает старые подписки до POST /subscriptions', async () => {
    const connId = randomUUID();
    const targetUrl = buildWebhookTargetUrl('https://bot.example.ru', 'MAX', connId);
    const staleUrl = 'https://old-staging.example.ru/channels/max/webhook/stale';
    const subscriptionsState: { url: string; update_types: string[] }[] = [
      { url: staleUrl, update_types: ['message_created'] },
    ];
    const httpLog: { method: string; url: string; hasBody: boolean; hasContentType: boolean }[] = [];

    const maxClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        const headerKeys = Object.keys(init.headers).map((k) => k.toLowerCase());
        httpLog.push({
          method: init.method,
          url,
          hasBody: init.body !== undefined,
          hasContentType: headerKeys.includes('content-type'),
        });
        const parsedUrl = new URL(url);
        if (init.method === 'GET' && parsedUrl.pathname === '/me') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve('{"user_id":9007199254740993,"is_bot":true,"name":"FixBot"}'),
          });
        }
        if (init.method === 'GET' && parsedUrl.pathname === '/subscriptions') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ subscriptions: [...subscriptionsState] })),
          });
        }
        if (init.method === 'DELETE' && parsedUrl.pathname === '/subscriptions') {
          const delUrl = parsedUrl.searchParams.get('url');
          const idx = subscriptionsState.findIndex((s) => s.url === delUrl);
          if (idx >= 0) {
            subscriptionsState.splice(idx, 1);
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ success: true })),
          });
        }
        if (init.method === 'POST' && parsedUrl.pathname === '/subscriptions') {
          const payload = JSON.parse(init.body ?? '{}') as { url: string; update_types: string[]; secret: string };
          subscriptionsState.push({ url: payload.url, update_types: payload.update_types });
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ success: true })),
          });
        }
        return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('{}') });
      },
    });

    const env = {
      MAX_BOT_LIVE: JSON.stringify({ accessToken: SYNTHETIC_MAX_ACCESS, activeWebhookSecrets: [SYNTHETIC_MAX_SECRET] }),
    };
    const secretProvider = createConnectionSecretProvider({ env });
    const material = await secretProvider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'env:max_bot_live',
    });
    const digest = computeConfigurationDigest({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      secretFingerprint: computeSecretMaterialFingerprint(material),
      webPublicOrigin: 'https://bot.example.ru',
      miniappOrigin: 'https://app.fixlevelup.ru',
      apiBaseUrl: 'https://platform-api2.max.ru',
    });

    const adapter = new MaxChannelAdapter({ material, client: maxClient });
    const adapterRegistry: AdapterRegistryPort = {
      forConnection: (id) => (id.toLowerCase() === connId.toLowerCase() ? adapter : undefined),
    };
    const validRootPem = makeSyntheticX509Pem(
      'Russian Trusted Root CA',
      new Date('2025-01-01T00:00:00Z'),
      new Date('2035-01-01T00:00:00Z'),
    );

    const baseRun: Omit<PendingCheckRun, 'runId' | 'checkKind'> = {
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      configurationRevision: '1',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      configurationDigest: digest,
    };
    const poolStub = {
      connect: () => Promise.reject(new Error('unused')),
      query: () => Promise.resolve({ rows: [] }),
    };

    for (const kind of CHANNEL_CHECK_KINDS) {
      const outcome = await executeReadinessProbe(
        { ...baseRun, runId: randomUUID(), checkKind: kind },
        {
          pool: poolStub as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'],
          adapterRegistry,
          secretProvider,
          maxClient,
          env,
          webPublicOrigin: 'https://bot.example.ru',
          caInspection: { getCACertificates: () => [validRootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
          verifyMiniAppRoutes: () => true,
          enforceQ18Digests: false,
        },
      );
      expect(outcome).toEqual({ result: 'PASS' });
    }

    // Проверяем порядок GET /subscriptions -> DELETE старого -> POST нового -> GET проверки.
    const webhookCalls = httpLog.filter((c) => c.url.includes('/subscriptions'));
    expect(webhookCalls.map((c) => c.method)).toEqual(['GET', 'DELETE', 'POST', 'GET']);
    for (const call of httpLog) {
      if (call.method === 'GET' || call.method === 'DELETE') {
        expect(call.hasBody).toBe(false);
        expect(call.hasContentType).toBe(false);
      } else {
        expect(call.hasBody).toBe(true);
        expect(call.hasContentType).toBe(true);
      }
    }
    expect(subscriptionsState).toHaveLength(1);
    expect(subscriptionsState[0]?.url).toBe(targetUrl);
  });

  it('WEBHOOK проба дедуплицирует DELETE и при дубликате targetUrl удаляет и перерегистрирует 1 чистую подписку', async () => {
    const connId = randomUUID();
    const targetUrl = buildWebhookTargetUrl('https://bot.example.ru', 'MAX', connId);
    const staleUrl = 'https://stale.example.ru/channels/max/webhook/old';
    let subscriptionsState: { url: string; update_types: string[] }[] = [
      { url: targetUrl, update_types: [...MAX_SUPPORTED_UPDATE_TYPES] },
      { url: targetUrl, update_types: [...MAX_SUPPORTED_UPDATE_TYPES] },
      { url: staleUrl, update_types: ['message_created'] },
      { url: staleUrl, update_types: ['message_created'] },
    ];
    const deleteCalls: string[] = [];
    let postCalls = 0;

    const maxClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        const parsedUrl = new URL(url);
        if (init.method === 'GET' && parsedUrl.pathname === '/subscriptions') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ subscriptions: [...subscriptionsState] })),
          });
        }
        if (init.method === 'DELETE' && parsedUrl.pathname === '/subscriptions') {
          const delUrl = parsedUrl.searchParams.get('url') ?? '';
          deleteCalls.push(delUrl);
          subscriptionsState = subscriptionsState.filter((s) => s.url !== delUrl);
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ success: true })),
          });
        }
        if (init.method === 'POST' && parsedUrl.pathname === '/subscriptions') {
          postCalls += 1;
          const payload = JSON.parse(init.body ?? '{}') as { url: string; update_types: string[] };
          subscriptionsState.push({ url: payload.url, update_types: payload.update_types });
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ success: true })),
          });
        }
        return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('{}') });
      },
    });

    const env = {
      MAX_BOT_LIVE: JSON.stringify({ accessToken: SYNTHETIC_MAX_ACCESS, activeWebhookSecrets: [SYNTHETIC_MAX_SECRET] }),
    };
    const outcome = await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'WEBHOOK',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: 'a'.repeat(64),
      },
      {
        pool: { connect: () => Promise.reject(new Error('unused')), query: () => Promise.resolve({ rows: [] }) } as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'],
        adapterRegistry: { forConnection: () => undefined },
        secretProvider: createConnectionSecretProvider({ env }),
        maxClient,
        env,
        webPublicOrigin: 'https://bot.example.ru',
      },
    );

    expect(outcome).toEqual({ result: 'PASS' });
    expect(deleteCalls).toEqual([targetUrl, staleUrl]);
    expect(postCalls).toBe(1);
    expect(subscriptionsState).toHaveLength(1);
    expect(subscriptionsState[0]?.url).toBe(targetUrl);
  });

  it('processReadinessCheckRun перехватывает исключение пробы и фиксирует UNKNOWN + PROBE_EXECUTION_ERROR', async () => {
    const connId = randomUUID();
    const runId = randomUUID();
    const dbNow = '2026-12-06T20:20:00.000000Z';
    let currentState = 'PENDING';
    const recordedResults: { result: unknown; reasonCode: unknown }[] = [];

    const mockClient = {
      query: (sql: string, params?: readonly unknown[]) => {
        if (sql.includes('FROM foundation.channel_check_runs WHERE id = $1 FOR UPDATE')) {
          return Promise.resolve({
            rows: [{
              id: runId,
              connection_id: connId,
              environment: 'LIVE',
              check_kind: 'ADAPTER',
              configuration_revision: '1',
              credential_key_version: 'k1',
              protocol_ref: 'max-bot-v1',
              state: currentState,
            }],
            rowCount: 1,
          });
        }
        if (sql.includes("SET state = 'RUNNING'")) {
          currentState = 'RUNNING';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('channel_policy_current')) {
          return Promise.resolve({
            rows: [{
              version_id: randomUUID(), revision: '1', inactivity_months: 12, proof_ttl_minutes: 15,
              callback_daily_limit: 5, ctech_ttl_hours: 24, clive_ttl_days: 90, d_ttl_days: 365,
            }],
            rowCount: 1,
          });
        }
        if (sql.includes('INSERT INTO foundation.channel_readiness_checks')) {
          recordedResults.push({ result: params?.[5], reasonCode: params?.[11] });
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('UPDATE foundation.channel_check_runs SET state = $2')) {
          currentState = typeof params?.[1] === 'string' ? params[1] : '';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('clock_timestamp()')) {
          return Promise.resolve({ rows: [{ now: dbNow }], rowCount: 1 });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
      release: () => undefined,
    };

    const mockPool = {
      connect: () => Promise.resolve(mockClient),
      query: (sql: string, params?: readonly unknown[]) => mockClient.query(sql, params),
    };

    const stubAdapter: Adapter = {
      send: () => Promise.resolve({ outcome: 'SENT', externalMessageId: '1', retryAfterMs: null, failureKind: null } satisfies SendResult),
      queryDelivery: () => Promise.resolve('UNKNOWN' satisfies DeliveryStatus),
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES } satisfies AdapterCapabilities),
    };

    const summary = await processReadinessCheckRun(
      {
        runId,
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'ADAPTER',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: 'a'.repeat(64),
      },
      {
        pool: mockPool as unknown as Parameters<typeof processReadinessCheckRun>[1]['pool'],
        adapterRegistry: { forConnection: () => stubAdapter },
        verifyMiniAppRoutes: () => Promise.reject(new Error('unexpected miniapp check crash')),
      },
    );

    expect(summary.result).toBe('UNKNOWN');
    expect(summary.reasonCode).toBe('PROBE_EXECUTION_ERROR');
    expect(currentState).toBe('FAILED');
    expect(recordedResults).toEqual([{ result: 'UNKNOWN', reasonCode: 'PROBE_EXECUTION_ERROR' }]);
  });

  it('src/channels/live/ не содержит статических импортов закрытых каталогов channels/vk или channels/telegram', () => {
    const liveDir = resolve(import.meta.dirname, '../src/channels/live');
    for (const file of readdirSync(liveDir).filter((f) => f.endsWith('.ts'))) {
      const content = readFileSync(resolve(liveDir, file), 'utf8');
      expect(content).not.toMatch(/(?:^\s*import\b[^;]*\bfrom\s+['"]|^\s*import\s+['"])[^'"]*(?:channels\/vk|channels\/telegram|\.\.\/vk\/|\.\.\/telegram\/)/mu);
      if (file !== 'checker-cli.ts') {
        expect(content).not.toMatch(/(?:from\s+['"]|import\s*\(\s*['"])[^'"]*(?:channels\/vk|channels\/telegram|\.\.\/vk\/|\.\.\/telegram\/)/u);
      }
    }
    // Проверяем, что AdapterRegistryPort возвращает undefined для неизвестного connectionId -> FAIL ADAPTER_NOT_REGISTERED.
    const emptyRegistry: AdapterRegistryPort = { forConnection: () => undefined };
    const stubAdapter: Adapter = {
      send: () => Promise.resolve({ outcome: 'SENT', externalMessageId: '1', retryAfterMs: null, failureKind: null } satisfies SendResult),
      queryDelivery: () => Promise.resolve('UNKNOWN' satisfies DeliveryStatus),
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES } satisfies AdapterCapabilities),
    };
    expect(stubAdapter.capabilities().provider).toBe('MAX');
    return expect(executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: randomUUID(),
        provider: 'VK',
        environment: 'LIVE',
        checkKind: 'ADAPTER',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'vk-v5.199',
        secretRef: 'env:vk_bot_live',
        configurationDigest: 'a'.repeat(64),
      },
      {
        pool: { connect: () => Promise.reject(new Error('unused')), query: () => Promise.resolve({ rows: [] }) } as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'],
        adapterRegistry: emptyRegistry,
      },
    )).resolves.toEqual({ result: 'FAIL', reasonCode: 'ADAPTER_NOT_REGISTERED' });
  });

  it('readiness-checker fail-closed на отсутствии Q18 в LIVE, ошибках CREDENTIAL/WEBHOOK/ADAPTER, нестрогих origin и частичной ошибке batch', async () => {
    const connId = randomUUID();
    const env = {
      MAX_BOT_LIVE: JSON.stringify({ accessToken: SYNTHETIC_MAX_ACCESS, activeWebhookSecrets: [SYNTHETIC_MAX_SECRET] }),
    };
    const secretProvider = createConnectionSecretProvider({ env });
    const material = await secretProvider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'env:max_bot_live',
    });
    const digest = computeConfigurationDigest({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      secretFingerprint: computeSecretMaterialFingerprint(material),
      webPublicOrigin: 'https://bot.example.ru',
      miniappOrigin: 'https://app.fixlevelup.ru',
      apiBaseUrl: 'https://platform-api2.max.ru',
    });
    const poolStub = {
      connect: () => Promise.reject(new Error('unused')),
      query: () => Promise.resolve({ rows: [] }),
    } as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'];

    // LIVE CONFIG без FIXLEVELUP_Q18_* -> FAIL Q18_3_DIGEST_MISSING
    const q18Missing = await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'CONFIG',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      {
        pool: poolStub,
        adapterRegistry: { forConnection: () => undefined },
        secretProvider,
        env,
        webPublicOrigin: 'https://bot.example.ru',
      },
    );
    expect(q18Missing).toEqual({ result: 'FAIL', reasonCode: 'Q18_3_DIGEST_MISSING' });

    // buildWebhookTargetUrl отвергает path/query/hash
    expect(() => buildWebhookTargetUrl('https://bot.example.ru/subpath', 'MAX', connId)).toThrow(/INVALID_ORIGIN/);
    expect(() => buildWebhookTargetUrl('https://bot.example.ru?a=1', 'MAX', connId)).toThrow(/INVALID_ORIGIN/);
    expect(() => buildWebhookTargetUrl('https://bot.example.ru#frag', 'MAX', connId)).toThrow(/INVALID_ORIGIN/);

    // CREDENTIAL: is_bot === false -> MAX_NOT_A_BOT; 401 -> CREDENTIAL_INVALID; TG -> PROVIDER_FROZEN_D115
    const notBotClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"user_id":1,"is_bot":false}') }),
    });
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'CREDENTIAL',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, maxClient: notBotClient, env },
    )).toEqual({ result: 'FAIL', reasonCode: 'MAX_NOT_A_BOT' });

    const unauthorizedClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: () => Promise.resolve({ ok: false, status: 401, text: () => Promise.resolve('{"message":"unauthorized"}') }),
    });
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'CREDENTIAL',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, maxClient: unauthorizedClient, env },
    )).toEqual({ result: 'FAIL', reasonCode: 'CREDENTIAL_INVALID' });

    const tgEnv = { TG_BOT_LIVE: JSON.stringify({ botToken: '123456789:ABCdef', activeWebhookSecrets: ['tg_sec_1'] }) };
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'TG',
        environment: 'LIVE',
        checkKind: 'CREDENTIAL',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'tg-bot-v1',
        secretRef: 'env:tg_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider: createConnectionSecretProvider({ env: tgEnv }), env: tgEnv },
    )).toEqual({ result: 'FAIL', reasonCode: 'PROVIDER_FROZEN_D115' });

    // WEBHOOK: revision > 1 принудительно пересоздаёт подписку даже при совпадении URL, и проверяет WEBHOOK_SUBSCRIPTION_MISMATCH
    const targetUrl = buildWebhookTargetUrl('https://bot.example.ru', 'MAX', connId);
    const rev2Methods: string[] = [];
    const rev2Client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (_url, init) => {
        rev2Methods.push(init.method);
        if (init.method === 'GET') {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ subscriptions: [{ url: targetUrl, update_types: [...MAX_SUPPORTED_UPDATE_TYPES] }] })),
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true })) });
      },
    });
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'WEBHOOK',
        configurationRevision: '2',
        credentialKeyVersion: 'k2',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, maxClient: rev2Client, env, webPublicOrigin: 'https://bot.example.ru' },
    )).toEqual({ result: 'PASS' });
    expect(rev2Methods).toEqual(['GET', 'DELETE', 'POST', 'GET']);

    const mismatchClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (_url, init) => {
        if (init.method === 'GET') {
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ subscriptions: [] })) });
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true })) });
      },
    });
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'WEBHOOK',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, maxClient: mismatchClient, env, webPublicOrigin: 'https://bot.example.ru' },
    )).toEqual({ result: 'FAIL', reasonCode: 'WEBHOOK_SUBSCRIPTION_MISMATCH' });

    // ADAPTER: ADAPTER_PROVIDER_MISMATCH и MINIAPP_ROUTES_MISSING
    const vkAdapterStub: Adapter = {
      send: () => Promise.resolve({ outcome: 'SENT', externalMessageId: '1', retryAfterMs: null, failureKind: null }),
      queryDelivery: () => Promise.resolve('UNKNOWN'),
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES, provider: 'VK' }),
    };
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'ADAPTER',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => vkAdapterStub } },
    )).toEqual({ result: 'FAIL', reasonCode: 'ADAPTER_PROVIDER_MISMATCH' });

    const maxAdapterStub = new MaxChannelAdapter({ material, client: notBotClient });
    expect(await executeReadinessProbe(
      {
        runId: randomUUID(),
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'ADAPTER',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      { pool: poolStub, adapterRegistry: { forConnection: () => maxAdapterStub }, verifyMiniAppRoutes: () => false },
    )).toEqual({ result: 'FAIL', reasonCode: 'MINIAPP_ROUTES_MISSING' });

    // runPendingReadinessChecks продолжает пакет после CHANNEL_EVIDENCE_STALE на первом run
    const staleRunId = randomUUID();
    const okRunId = randomUUID();
    let okRunState = 'PENDING';
    const batchClient = {
      query: (sql: string, params?: readonly unknown[]) => {
        if (sql.includes('FROM foundation.channel_check_runs r')) {
          return Promise.resolve({
            rows: [
              {
                run_id: staleRunId,
                connection_id: connId,
                provider: 'MAX',
                environment: 'LIVE',
                check_kind: 'ADAPTER',
                configuration_revision: '1',
                credential_key_version: 'k1',
                protocol_ref: 'max-bot-v1',
                secret_ref: 'env:max_bot_live',
                configuration_digest: digest,
              },
              {
                run_id: okRunId,
                connection_id: connId,
                provider: 'MAX',
                environment: 'LIVE',
                check_kind: 'ADAPTER',
                configuration_revision: '1',
                credential_key_version: 'k1',
                protocol_ref: 'max-bot-v1',
                secret_ref: 'env:max_bot_live',
                configuration_digest: digest,
              },
            ],
          });
        }
        if (sql.includes('FROM foundation.channel_check_runs WHERE id = $1 FOR UPDATE')) {
          const targetId = params?.[0];
          return Promise.resolve({
            rows: [{
              id: targetId,
              connection_id: connId,
              environment: 'LIVE',
              check_kind: 'ADAPTER',
              configuration_revision: '1',
              credential_key_version: 'k1',
              protocol_ref: 'max-bot-v1',
              state: targetId === staleRunId ? 'OBSOLETE' : okRunState,
            }],
            rowCount: 1,
          });
        }
        if (sql.includes("SET state = 'RUNNING'")) {
          okRunState = 'RUNNING';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('channel_policy_current')) {
          return Promise.resolve({
            rows: [{
              version_id: randomUUID(), revision: '1', inactivity_months: 12, proof_ttl_minutes: 15,
              callback_daily_limit: 5, ctech_ttl_hours: 24, clive_ttl_days: 90, d_ttl_days: 365,
            }],
            rowCount: 1,
          });
        }
        if (sql.includes('UPDATE foundation.channel_check_runs SET state = $2')) {
          okRunState = typeof params?.[1] === 'string' ? params[1] : '';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('clock_timestamp()')) {
          return Promise.resolve({ rows: [{ now: '2026-12-06T20:25:00.000000Z' }], rowCount: 1 });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
      release: () => undefined,
    };
    const batchPool = {
      connect: () => Promise.resolve(batchClient),
      query: (sql: string, params?: readonly unknown[]) => batchClient.query(sql, params),
    } as unknown as Parameters<typeof runPendingReadinessChecks>[0]['pool'];
    const batchSummaries = await runPendingReadinessChecks({
      pool: batchPool,
      adapterRegistry: { forConnection: () => maxAdapterStub },
    });
    expect(batchSummaries).toHaveLength(1);
    expect(batchSummaries[0]?.runId).toBe(okRunId);
    expect(batchSummaries[0]?.result).toBe('PASS');
  });

  it('checker-cli.ts (parseCheckerEnvironment + buildCheckerAdapterRegistryFromEnv с VK) и secret-provider.ts (FS/symlink/oversized/malformed)', async () => {
    expect(parseCheckerEnvironment({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE' })).toBe('LIVE');
    expect(parseCheckerEnvironment({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' })).toBe('SYNTHETIC');
    expect(() => parseCheckerEnvironment({})).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT/);
    expect(() => parseCheckerEnvironment({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'DEV' })).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT/);

    const maxConnId = randomUUID();
    const vkConnId = randomUUID();
    const cliEnv = {
      MAX_BOT_LIVE: JSON.stringify({ accessToken: SYNTHETIC_MAX_ACCESS, activeWebhookSecrets: [SYNTHETIC_MAX_SECRET] }),
      VK_BOT_LIVE: JSON.stringify({
        groupId: '123456',
        confirmationToken: 'vk_conf_1',
        accessToken: 'vk_tok_1',
        appSecret: 'vk_app_sec_1',
        activeWebhookSecrets: ['vk_wh_1'],
      }),
    };
    const cliPool = {
      connect: () => Promise.reject(new Error('unused')),
      query: () => Promise.resolve({
        rows: [
          { id: maxConnId, provider: 'MAX', secret_ref: 'env:max_bot_live' },
          { id: vkConnId, provider: 'VK', secret_ref: 'env:vk_bot_live' },
          { id: randomUUID(), provider: 'VK', secret_ref: 'env:missing_vk_secret' },
        ],
      }),
    } as unknown as Parameters<typeof buildCheckerAdapterRegistryFromEnv>[0];
    const registry = await buildCheckerAdapterRegistryFromEnv(cliPool, 'LIVE', cliEnv, new SafeLogger('worker'));
    expect(registry.forConnection(maxConnId)?.capabilities().provider).toBe('MAX');
    expect(registry.forConnection(vkConnId)?.capabilities().provider).toBe('VK');

    // Реальная ФС для secret-provider.ts (относительный lowercase-путь под SECRET_REF_PATTERN)
    const dir = `tmp-p07-secret-${randomUUID().toLowerCase()}`;
    mkdirSync(dir);
    try {
      const validFile = `${dir}/max_secret.json`;
      const linkFile = `${dir}/max_secret_link.json`;
      const oversizedFile = `${dir}/oversized.json`;
      const malformedFile = `${dir}/malformed.json`;
      writeFileSync(validFile, cliEnv.MAX_BOT_LIVE, 'utf8');
      writeFileSync(oversizedFile, JSON.stringify({ accessToken: 'a'.repeat(200), activeWebhookSecrets: ['b'] }), 'utf8');
      writeFileSync(malformedFile, '{not-json', 'utf8');

      const fsProvider = createConnectionSecretProvider({ maxFileBytes: 128 });
      const resolvedAsync = await fsProvider.resolve({
        connectionId: maxConnId,
        provider: 'MAX',
        environment: 'LIVE',
        secretRef: `file:${validFile}`,
      });
      expect(resolvedAsync.accessToken).toBe(SYNTHETIC_MAX_ACCESS);
      const resolvedSync = resolveConnectionSecretMaterialSync({
        connectionId: maxConnId,
        provider: 'MAX',
        environment: 'LIVE',
        secretRef: `file:${validFile}`,
      });
      expect(resolvedSync.accessToken).toBe(SYNTHETIC_MAX_ACCESS);

      await expect(fsProvider.resolve({
        connectionId: maxConnId,
        provider: 'MAX',
        environment: 'LIVE',
        secretRef: `file:${oversizedFile}`,
      })).rejects.toMatchObject({ code: 'SECRET_FILE_UNSAFE' });

      await expect(fsProvider.resolve({
        connectionId: maxConnId,
        provider: 'MAX',
        environment: 'LIVE',
        secretRef: `file:${dir}/does-not-exist.json`,
      })).rejects.toMatchObject({ code: 'SECRET_MISSING' });

      await expect(fsProvider.resolve({
        connectionId: maxConnId,
        provider: 'MAX',
        environment: 'LIVE',
        secretRef: `file:${malformedFile}`,
      })).rejects.toMatchObject({ code: 'SECRET_MALFORMED' });

      let symlinkCreated = false;
      try {
        symlinkSync(resolve(validFile), resolve(linkFile));
        symlinkCreated = true;
      } catch {
        // На Windows без Developer Mode создание symlink может требовать прав администратора.
      }
      if (symlinkCreated) {
        await expect(fsProvider.resolve({
          connectionId: maxConnId,
          provider: 'MAX',
          environment: 'LIVE',
          secretRef: `file:${linkFile}`,
        })).rejects.toMatchObject({ code: 'SECRET_FILE_UNSAFE' });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('VK CREDENTIAL и WEBHOOK пробы обрабатывают PASS, FAIL, indeterminate UNKNOWN и перехватывают исключения', async () => {
    const connId = randomUUID();
    const env = {
      VK_BOT_LIVE: JSON.stringify({
        groupId: '123456',
        confirmationToken: 'vk_conf_1',
        accessToken: 'vk_tok_1',
        activeWebhookSecrets: ['vk_wh_1'],
      }),
    };
    const secretProvider = createConnectionSecretProvider({ env });
    const poolStub = {
      connect: () => Promise.reject(new Error('unused')),
      query: () => Promise.resolve({ rows: [] }),
    } as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'];

    const baseVkRun = (checkKind: 'CREDENTIAL' | 'WEBHOOK'): PendingCheckRun => ({
      runId: randomUUID(),
      connectionId: connId,
      provider: 'VK',
      environment: 'LIVE',
      checkKind,
      configurationRevision: '1',
      credentialKeyVersion: 'k1',
      protocolRef: 'vk-v5.199',
      secretRef: 'env:vk_bot_live',
      configurationDigest: 'a'.repeat(64),
    });

    const passProbe = {
      getGroupById: () => Promise.resolve({ ok: true }),
      reconcileCallbackServer: () => Promise.resolve({ ok: true }),
    };
    expect(await executeReadinessProbe(baseVkRun('CREDENTIAL'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: passProbe, env,
    })).toEqual({ result: 'PASS' });
    expect(await executeReadinessProbe(baseVkRun('WEBHOOK'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: passProbe, env, webPublicOrigin: 'https://bot.example.ru',
    })).toEqual({ result: 'PASS' });

    const failProbe = {
      getGroupById: () => Promise.resolve({ ok: false, reasonCode: 'VK_TOKEN_REVOKED' }),
      reconcileCallbackServer: () => Promise.resolve({ ok: false, reasonCode: 'VK_CALLBACK_DENIED' }),
    };
    expect(await executeReadinessProbe(baseVkRun('CREDENTIAL'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: failProbe, env,
    })).toEqual({ result: 'FAIL', reasonCode: 'VK_TOKEN_REVOKED' });
    expect(await executeReadinessProbe(baseVkRun('WEBHOOK'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: failProbe, env, webPublicOrigin: 'https://bot.example.ru',
    })).toEqual({ result: 'FAIL', reasonCode: 'VK_CALLBACK_DENIED' });

    const indeterminateProbe = {
      getGroupById: () => Promise.resolve({ ok: false, indeterminate: true, reasonCode: 'VK_RATE_LIMITED' }),
      reconcileCallbackServer: () => Promise.resolve({ ok: false, indeterminate: true }),
    };
    expect(await executeReadinessProbe(baseVkRun('CREDENTIAL'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: indeterminateProbe, env,
    })).toEqual({ result: 'UNKNOWN', reasonCode: 'VK_RATE_LIMITED' });
    expect(await executeReadinessProbe(baseVkRun('WEBHOOK'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: indeterminateProbe, env, webPublicOrigin: 'https://bot.example.ru',
    })).toEqual({ result: 'UNKNOWN', reasonCode: 'VK_WEBHOOK_PROBE_INDETERMINATE' });

    const throwingProbe = {
      getGroupById: () => Promise.reject(new Error('network reset')),
      reconcileCallbackServer: () => Promise.reject(new Error('socket timeout')),
    };
    expect(await executeReadinessProbe(baseVkRun('CREDENTIAL'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: throwingProbe, env,
    })).toEqual({ result: 'UNKNOWN', reasonCode: 'VK_CREDENTIAL_PROBE_INDETERMINATE' });
    expect(await executeReadinessProbe(baseVkRun('WEBHOOK'), {
      pool: poolStub, adapterRegistry: { forConnection: () => undefined }, secretProvider, vkProbe: throwingProbe, env, webPublicOrigin: 'https://bot.example.ru',
    })).toEqual({ result: 'UNKNOWN', reasonCode: 'VK_WEBHOOK_PROBE_INDETERMINATE' });
  });

  it('CONFIG отвергает не-HTTPS/не-443 miniappOrigin с INVALID_MINIAPP_ORIGIN и listPendingCheckRuns фильтрует по due_at <= clock_timestamp()', async () => {
    const connId = randomUUID();
    const env = {
      MAX_BOT_LIVE: JSON.stringify({ accessToken: SYNTHETIC_MAX_ACCESS, activeWebhookSecrets: [SYNTHETIC_MAX_SECRET] }),
    };
    const poolStub = {
      connect: () => Promise.reject(new Error('unused')),
      query: () => Promise.resolve({ rows: [] }),
    } as unknown as Parameters<typeof executeReadinessProbe>[1]['pool'];

    for (const badMiniapp of ['http://app.fixlevelup.ru', 'https://app.fixlevelup.ru:8443', 'https://app.fixlevelup.ru/path']) {
      const outcome = await executeReadinessProbe(
        {
          runId: randomUUID(),
          connectionId: connId,
          provider: 'MAX',
          environment: 'LIVE',
          checkKind: 'CONFIG',
          configurationRevision: '1',
          credentialKeyVersion: 'k1',
          protocolRef: 'max-bot-v1',
          secretRef: 'env:max_bot_live',
          configurationDigest: 'a'.repeat(64),
        },
        {
          pool: poolStub,
          adapterRegistry: { forConnection: () => undefined },
          secretProvider: createConnectionSecretProvider({ env }),
          env,
          webPublicOrigin: 'https://bot.example.ru',
          miniappOrigin: badMiniapp,
          enforceQ18Digests: false,
        },
      );
      expect(outcome).toEqual({ result: 'FAIL', reasonCode: 'INVALID_MINIAPP_ORIGIN' });
    }

    const capturedSql: string[] = [];
    const listPool: Parameters<typeof listPendingCheckRuns>[0] = {
      query: ((sql: string) => {
        capturedSql.push(sql);
        return Promise.resolve({ rows: [] });
      }) as Parameters<typeof listPendingCheckRuns>[0]['query'],
    };
    await listPendingCheckRuns(listPool, { environment: 'LIVE' });
    expect(capturedSql[0]).toContain('r.due_at <= clock_timestamp()');
  });

  it('isSelfSignedPeerCertificate отвергает пустой {}, инвариантен к порядку ключей и проверяет raw X509Certificate', () => {
    expect(isSelfSignedPeerCertificate({} as PeerCertificate)).toBe(false);
    expect(isSelfSignedPeerCertificate({ issuer: {}, subject: {} } as PeerCertificate)).toBe(false);
    expect(isSelfSignedPeerCertificate({
      issuer: { CN: 'example.ru', O: 'FixLevelUp' },
      subject: { O: 'FixLevelUp', CN: 'example.ru' },
    } as unknown as PeerCertificate)).toBe(true);
    expect(isSelfSignedPeerCertificate({
      issuer: { CN: 'Root CA' },
      subject: { CN: 'Leaf' },
    } as unknown as PeerCertificate)).toBe(false);

    const selfSignedPem = makeSyntheticX509Pem('Self Signed Leaf', new Date('2025-01-01T00:00:00Z'), new Date('2035-01-01T00:00:00Z'), false);
    const caSignedLeafPem = makeSyntheticX509Pem('Leaf Host', new Date('2025-01-01T00:00:00Z'), new Date('2035-01-01T00:00:00Z'), false, 'Russian Trusted Sub CA');
    expect(isSelfSignedPeerCertificate({ raw: new X509Certificate(selfSignedPem).raw } as PeerCertificate)).toBe(true);
    expect(isSelfSignedPeerCertificate({ raw: new X509Certificate(caSignedLeafPem).raw } as PeerCertificate)).toBe(false);
  });

  it('buildVerifyMiniAppRoutes fail-closed в LIVE без origin/при невалидном origin и проверяет все 5 маршрутов miniapp/files', async () => {
    // Unset in LIVE -> fail closed; unset in SYNTHETIC -> undefined
    const liveUnset = buildVerifyMiniAppRoutes({}, 'LIVE');
    expect(liveUnset).toBeDefined();
    expect(await liveUnset?.('MAX')).toBe(false);
    expect(buildVerifyMiniAppRoutes({}, 'SYNTHETIC')).toBeUndefined();

    // Non-HTTPS / non-443 -> fail closed
    for (const badOrigin of ['http://api.fixlevelup.ru', 'https://api.fixlevelup.ru:8443', 'https://user:pass@api.fixlevelup.ru']) {
      const badChecker = buildVerifyMiniAppRoutes({ FIXLEVELUP_API_PUBLIC_ORIGIN: badOrigin }, 'LIVE');
      expect(await badChecker?.('MAX')).toBe(false);
    }

    // All 5 routes returning 401 -> PASS (true)
    const probedUrls: { method: string; url: string; redirect: string }[] = [];
    const okChecker = buildVerifyMiniAppRoutes(
      { FIXLEVELUP_API_PUBLIC_ORIGIN: 'https://api.fixlevelup.ru/' },
      'LIVE',
      (url, init) => {
        probedUrls.push({ method: init.method, url, redirect: init.redirect });
        return Promise.resolve({ status: 401 });
      },
    );
    expect(await okChecker?.('MAX')).toBe(true);
    expect(probedUrls).toHaveLength(5);
    expect(probedUrls.every((p) => p.redirect === 'error')).toBe(true);
    expect(probedUrls.map((p) => `${p.method} ${new URL(p.url).pathname}`)).toEqual([
      'POST /api/v1/channels/max/miniapp/files/bootstrap',
      'GET /api/v1/channels/max/miniapp/files/00000000-0000-4000-8000-000000000000/metadata',
      'POST /api/v1/channels/max/miniapp/files/00000000-0000-4000-8000-000000000000/claims',
      'GET /api/v1/channels/max/miniapp/files/00000000-0000-4000-8000-000000000000/claims/00000000-0000-4000-8000-000000000000/content',
      'POST /api/v1/channels/max/miniapp/files/00000000-0000-4000-8000-000000000000/claims/00000000-0000-4000-8000-000000000000/release',
    ]);

    // If any single route (e.g. 5th) returns 404 -> FAIL (false)
    const partialFailChecker = buildVerifyMiniAppRoutes(
      { FIXLEVELUP_API_PUBLIC_ORIGIN: 'https://api.fixlevelup.ru' },
      'LIVE',
      (url) => Promise.resolve({ status: url.endsWith('/release') ? 404 : 401 }),
    );
    expect(await partialFailChecker?.('VK')).toBe(false);
  });
});

p07DatabaseIntegration('P07-MAX-LIVE · БД C-tech через ChannelEvidenceServicePorts(pool)', () => {
  let fixture: P07Fixture;
  const CHECKER: ChannelCheckerPrincipal = { kind: 'SCHEDULED_CHECKER', identity: 'p07-live-checker-db' };

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 60_000);

  it('claimChannelCheckRun -> 5 проб (CONFIG, CREDENTIAL, WEBHOOK, TLS, ADAPTER) -> recordChannelReadinessCheck в реальной БД', async () => {
    await seedLiveLegalDocuments(fixture.runtime, { reviewedBy: fixture.staffId });
    const legalDocs = await fixture.asRuntime((c) => loadLiveLegalDocumentsForDigest(c));
    expect(legalDocs).toHaveLength(DEFAULT_LIVE_LEGAL_DOCUMENTS.length);
    const q182 = computeQ182TextsDigest(legalDocs);
    const q183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);

    const connId = randomUUID();
    const env = {
      MAX_BOT_LIVE: JSON.stringify({ accessToken: SYNTHETIC_MAX_ACCESS, activeWebhookSecrets: [SYNTHETIC_MAX_SECRET] }),
      FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
      FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
    };
    const secretProvider = createConnectionSecretProvider({ env });
    const material = await secretProvider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'env:max_bot_live',
    });
    const digest = computeConfigurationDigest({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      credentialKeyVersion: 'k1',
      protocolRef: 'max-bot-v1',
      secretRef: 'env:max_bot_live',
      secretFingerprint: computeSecretMaterialFingerprint(material),
      webPublicOrigin: 'https://bot.example.ru',
      miniappOrigin: 'https://app.fixlevelup.ru',
      apiBaseUrl: 'https://platform-api2.max.ru',
    });

    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
         VALUES ($1, 'MAX', $2, 'LIVE', 'ACTIVE')`,
        [connId, `max-live-${connId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.channel_connection_controls (connection_id, current_revision, maintenance, row_version, updated_by)
         VALUES ($1, NULL, false, 1, $2)`,
        [connId, fixture.staffId],
      );
      await client.query(
        `INSERT INTO foundation.channel_connection_revisions
         (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
         VALUES ($1, $2, 1, 'k1', 'max-bot-v1', 'env:max_bot_live', $3, 'init', $4)`,
        [randomUUID(), connId, digest, fixture.staffId],
      );
      await client.query(
        `UPDATE foundation.channel_connection_controls SET current_revision = 1, row_version = 2 WHERE connection_id = $1`,
        [connId],
      );
      for (const kind of CHANNEL_CHECK_KINDS) {
        await client.query(
          `INSERT INTO foundation.channel_check_runs
           (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, requested_by, correlation_id, state, due_at)
           VALUES ($1, $2, 'LIVE', $3, 1, 'k1', 'max-bot-v1', $4, $5, 'PENDING', clock_timestamp())`,
          [randomUUID(), connId, kind, fixture.staffId, randomUUID()],
        );
      }
    });

    const targetUrl = buildWebhookTargetUrl('https://bot.example.ru', 'MAX', connId);
    const subs: { url: string; update_types: string[] }[] = [{ url: 'https://stale.example.ru/hook', update_types: ['message_created'] }];
    const maxClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        const p = new URL(url);
        if (init.method === 'GET' && p.pathname === '/me') {
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"user_id":9007199254740993,"is_bot":true}') });
        }
        if (init.method === 'GET' && p.pathname === '/subscriptions') {
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ subscriptions: [...subs] })) });
        }
        if (init.method === 'DELETE' && p.pathname === '/subscriptions') {
          const u = p.searchParams.get('url');
          const idx = subs.findIndex((s) => s.url === u);
          if (idx >= 0) { subs.splice(idx, 1); }
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true })) });
        }
        if (init.method === 'POST' && p.pathname === '/subscriptions') {
          const b = JSON.parse(init.body ?? '{}') as { url: string; update_types: string[] };
          subs.push({ url: b.url, update_types: b.update_types });
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true })) });
        }
        return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('{}') });
      },
    });
    const adapter = new MaxChannelAdapter({ material, client: maxClient });
    const validRootPem = makeSyntheticX509Pem(
      'Russian Trusted Root CA',
      new Date('2025-01-01T00:00:00Z'),
      new Date('2035-01-01T00:00:00Z'),
    );

    const summaries = await runPendingReadinessChecks(
      {
        pool: fixture.runtime,
        principal: CHECKER,
        adapterRegistry: { forConnection: (id) => (id.toLowerCase() === connId.toLowerCase() ? adapter : undefined) },
        secretProvider,
        maxClient,
        env,
        webPublicOrigin: 'https://bot.example.ru',
        caInspection: { getCACertificates: () => [validRootPem], now: new Date('2026-12-06T00:00:00Z') },
        tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
      },
      { environment: 'LIVE', connectionId: connId },
    );

    expect(summaries).toHaveLength(5);
    expect(summaries.every((s) => s.result === 'PASS' && s.reasonCode === null)).toBe(true);
    expect(subs).toHaveLength(1);
    expect(subs[0]?.url).toBe(targetUrl);

    const dbChecks = await fixture.runtime.query<{
      check_kind: string; result: string; reason_code: string | null; algorithm_version: string; evidence_ref: string;
    }>(
      `SELECT check_kind, result, reason_code, algorithm_version, evidence_ref::text
         FROM foundation.channel_readiness_checks
        WHERE connection_id = $1`,
      [connId],
    );
    expect(dbChecks.rows).toHaveLength(5);
    for (const row of dbChecks.rows) {
      expect(row.result).toBe('PASS');
      expect(row.reason_code).toBeNull();
      expect(row.algorithm_version).toBe(READINESS_ALGORITHM_VERSION);
      expect(row.evidence_ref).toMatch(/^[0-9a-f-]{36}$/);
    }

    // Негативный тест: NODE_TLS_REJECT_UNAUTHORIZED=0 фиксирует FAILED + TLS_VERIFICATION_DISABLED.
    const failRunId = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_check_runs
         (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, requested_by, correlation_id, state, due_at)
         VALUES ($1, $2, 'LIVE', 'TLS', 1, 'k1', 'max-bot-v1', $3, $4, 'PENDING', clock_timestamp())`,
        [failRunId, connId, fixture.staffId, randomUUID()],
      );
    });
    const failSummary = await processReadinessCheckRun(
      {
        runId: failRunId,
        connectionId: connId,
        provider: 'MAX',
        environment: 'LIVE',
        checkKind: 'TLS',
        configurationRevision: '1',
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        secretRef: 'env:max_bot_live',
        configurationDigest: digest,
      },
      {
        pool: fixture.runtime,
        principal: CHECKER,
        adapterRegistry: { forConnection: () => adapter },
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
        webPublicOrigin: 'https://bot.example.ru',
      },
    );
    expect(failSummary.result).toBe('FAIL');
    expect(failSummary.reasonCode).toBe('TLS_VERIFICATION_DISABLED');
    const ports = new ChannelEvidenceServicePorts(fixture.runtime);
    expect(ports).toBeInstanceOf(ChannelEvidenceServicePorts);
    const shaCheck = createHash('sha256').update('ok').digest('hex');
    expect(shaCheck).toHaveLength(64);
  });
});
