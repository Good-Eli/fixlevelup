/**
 * P07-MAX-LIVE · Recorder Runner (`RECORDER`), `report-store.ts` scrubber,
 * проба `VK-L4` через `AdapterRegistryPort`, `MAX-L5` (`?user_id=`) и шаг 7
 * публикации каталога `06a` (docs/P07-MAX-LIVE-CONTRACT.md §1.2, §3.2–§3.3, §4.1, §5).
 */
import { X509Certificate, createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type {
  AdapterCapabilities,
  DeliveryStatus,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHANNEL_CHECK_KINDS,
  ChannelAdminFailure,
  commandRequest,
  createChannelConnection,
  createChannelOptionDraft,
  parseCapabilityEvidence,
  parseCheckRuns,
  parseCreateConnection,
  parseCreateDraft,
  parsePublish,
  parseReviseConfiguration,
  parseStartLive,
  parseUpdateDraft,
  parseValidatePublication,
  publishChannelCatalog,
  readPublicCustomerChannels,
  recordChannelCapabilityEvidence,
  requestChannelReadinessChecks,
  reviseChannelConnectionConfiguration,
  revokeLiveAcceptance,
  startChannelLiveAcceptance,
  updateChannelOptionDraft,
  validateChannelPublication,
} from '../src/channels/admin/index.js';
import type { ChannelAdminConfig, ChannelCheckerPrincipal } from '../src/channels/admin/index.js';
import {
  ReportScrubberError,
  assertNoSensitiveReportData,
  buildWebhookTargetUrl,
  computeConfigurationDigest,
  computeSecretMaterialFingerprint,
  createConnectionSecretProvider,
  createLocalReportStore,
  createS3ReportStore,
  executeLiveAcceptanceRun,
  loadLiveLegalDocumentsForDigest,
  loadLiveProbeEvidenceFromFile,
  parseLiveProbeEvidence,
  resolveLiveAcceptanceCliEnvironment,
  runLiveAcceptanceWithPool,
  runPendingReadinessChecks,
  seedLiveLegalDocuments,
  type LiveAcceptanceReport,
  type VkCrossChannelPolicyVerdict,
} from '../src/channels/live/index.js';
import { MaxChannelAdapter, MAX_ADAPTER_CAPABILITIES } from '../src/channels/max/max.adapter.js';
import { MaxBotApiClient, MaxRateLimiter } from '../src/channels/max/max.client.js';
import type { Adapter, AdapterRegistryPort } from '../src/notifications/ports.js';
import {
  Q18_3_PRODUCTION_POLICY,
  computeQ182TextsDigest,
  computeQ183PolicyDigest,
} from '../src/notifications/production-templates.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function derLen(len: number): Buffer {
  if (len < 0x80) { return Buffer.from([len]); }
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

function makeSyntheticRootPem(): string {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = Buffer.from('300a06082a8648ce3d040302', 'hex');
  const version = derTag(0xa0, derTag(0x02, Buffer.from([0x02])));
  const serial = derTag(0x02, Buffer.from([0x01]));
  const cnVal = derTag(0x0c, Buffer.from('Russian Trusted Root CA', 'utf8'));
  const rdn = derTag(0x31, derTag(0x30, Buffer.concat([Buffer.from('0603550403', 'hex'), cnVal])));
  const name = derTag(0x30, rdn);
  const validity = derTag(0x30, Buffer.concat([
    derUtcTime(new Date('2025-01-01T00:00:00Z')),
    derUtcTime(new Date('2035-01-01T00:00:00Z')),
  ]));
  const basicConstraints = derTag(0x30, Buffer.concat([
    Buffer.from('0603551d13', 'hex'),
    Buffer.from('0101ff', 'hex'),
    Buffer.from('040530030101ff', 'hex'),
  ]));
  const extensions = derTag(0xa3, derTag(0x30, basicConstraints));
  const tbs = derTag(0x30, Buffer.concat([version, serial, sigAlg, name, validity, name, spki, extensions]));
  const sig = sign('sha256', tbs, privateKey);
  const bitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, bitString]));
  const b64 = certDer.toString('base64').match(/.{1,64}/gu)?.join('\n') ?? certDer.toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

function makeBaseReport(overrides?: Partial<LiveAcceptanceReport>): LiveAcceptanceReport {
  return {
    schemaVersion: 1,
    provider: 'MAX',
    connectionId: randomUUID(),
    configurationRevision: 1,
    credentialKeyVersion: 'k1',
    protocolRef: 'max-bot-v1',
    gitSha: 'deadbeef',
    q18_2_texts_digest: 'a'.repeat(64),
    q18_3_policy_digest: 'b'.repeat(64),
    russianTrustedCaVerified: true,
    participantRef: 'participant-max-01',
    authorizationRef: 'auth-owner-01',
    scenarios: [{ id: 'MAX-L1', status: 'PASS' }],
    notReadyBoundaries: ['P09B', 'P11A'],
    vkProofAutoEnable: false,
    ...overrides,
  };
}

describe('P07-MAX-LIVE · report-store scrubber и проба VK-L4 / TG FROZEN', () => {
  it('report-store отвергает E.164 телефоны, токены, подписанные CDN URL, vcf_info и запрещённые ПД-ключи, и пишет неизменяемый SHA-256 отчёт', async () => {
    expect(() => { assertNoSensitiveReportData(makeBaseReport({ participantRef: '+79991234567' })); })
      .toThrow(ReportScrubberError);
    expect(() => {
      assertNoSensitiveReportData(makeBaseReport({
        scenarios: [{ id: 'MAX-L4', status: 'FAIL', detail: 'https://cdn.example.ru/f.jpg?X-Amz-Signature=abcd1234' }],
      }));
    }).toThrow(/REPORT_CONTAINS_SIGNED_CDN_URL/);
    expect(() => {
      assertNoSensitiveReportData(makeBaseReport({
        scenarios: [{ id: 'MAX-L2', status: 'FAIL', detail: 'BEGIN:VCARD\nTEL:+79991112233' }],
      }));
    }).toThrow(ReportScrubberError);
    expect(() => {
      assertNoSensitiveReportData(makeBaseReport({
        scenarios: [{
          id: 'MAX-L2',
          status: 'FAIL',
          detail: `user=%7B%22id%22%3A1%7D&auth_date=1700000000&hash=${'a'.repeat(64)}`,
        }],
      }));
    }).toThrow(/REPORT_CONTAINS_VCARD_OR_INIT_DATA/);
    expect(() => { assertNoSensitiveReportData({ ...makeBaseReport(), vcf_info: 'x' }); })
      .toThrow(/REPORT_CONTAINS_FORBIDDEN_KEY/);
    expect(() => {
      assertNoSensitiveReportData(makeBaseReport({
        scenarios: [{ id: 'MAX-L1', status: 'FAIL', detail: 'leaked-syn-secret-999' }],
      }), ['leaked-syn-secret-999']);
    }).toThrow(/REPORT_CONTAINS_SENSITIVE_VALUE/);

    // Обезличенная VK-диагностика (без реального номера) проходит scrubber.
    const vkReport = makeBaseReport({
      provider: 'VK',
      vkDirectSendProbe: { outcome: 'SENT', idempotentReplayMatched: true },
      vkPhoneDiagnostic: {
        entries: [{
          platform: 'iOS',
          clientVersion: '8.100',
          fieldShapes: { is_verified: 'boolean', phone_number: 'string', sign: 'string' },
        }],
        negativeTestUnverifiedPhone: 'NO_SIGN_RETURNED',
        vkPhoneServerVerificationBasis: 'SIGN_ONLY_FOR_VERIFIED',
        vkCrossChannelPolicyVerdict: 'CUSTOMER_CONSENT',
      },
    });
    expect(() => { assertNoSensitiveReportData(vkReport); }).not.toThrow();

    const dir = mkdtempSync(resolve(tmpdir(), 'p07-live-reports-'));
    try {
      const store = createLocalReportStore(dir);
      const runId = randomUUID();
      const saved = await store.writeReport(runId, vkReport);
      expect(saved.reportRef).toBe(`report/${runId}.json`);
      expect(saved.reportChecksum).toMatch(/^[0-9a-f]{64}$/);
      const content = readFileSync(resolve(dir, `${runId}.json`), 'utf8');
      expect(createHash('sha256').update(content, 'utf8').digest('hex')).toBe(saved.reportChecksum);
      expect(readdirSync(dir)).toEqual([`${runId}.json`]);
      // Повторная запись того же отчёта (равный SHA-256) идемпотентна, а другой payload отклоняется.
      const replayed = await store.writeReport(runId, vkReport);
      expect(replayed).toEqual(saved);
      await expect(store.writeReport(runId, { ...vkReport, gitSha: 'tampered' })).rejects.toThrow();
      await expect(store.writeReport('not-a-uuid', vkReport)).rejects.toMatchObject({ reasonCode: 'REPORT_INVALID_RUN_ID' });

      // Snake_case / kebab-case запрещённые ключи и TOKEN_PATTERNS
      for (const badKey of ['access_token', 'bot_token', 'webhook_secret', 'active_webhook_secrets', 'app_secret', 'confirmation_token', 'secret_token', 'init_data', 'raw_body', 'full_name', 'access-token']) {
        expect(() => { assertNoSensitiveReportData({ ...makeBaseReport(), [badKey]: 'secret-val' }); })
          .toThrow(/REPORT_CONTAINS_FORBIDDEN_KEY/);
      }
      for (const tokenSample of [
        '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789',
        'vk1.a_abcdefghijklmnopqrstuvwx',
        'Bearer abcdefghijklmnop1234',
        '-----BEGIN PRIVATE KEY-----\nAAA',
        'tma_abcdefghijklm',
      ]) {
        expect(() => {
          assertNoSensitiveReportData(makeBaseReport({ scenarios: [{ id: 'MAX-L1', status: 'FAIL', detail: tokenSample }] }));
        }).toThrow(/REPORT_CONTAINS_BOT_TOKEN/);
      }

      // createS3ReportStore: валидная запись и отказ при reportRef > 200 символов
      const s3Puts: { bucket: string; key: string }[] = [];
      const s3Store = createS3ReportStore({
        putImmutableJson: (bucket, key) => { s3Puts.push({ bucket, key }); return Promise.resolve(); },
      }, 'live-bucket', 'reports');
      const s3Res = await s3Store.writeReport(runId, vkReport);
      expect(s3Res.reportRef).toBe(`s3://live-bucket/reports/${runId}.json`);
      expect(s3Puts).toHaveLength(1);

      const longS3Store = createS3ReportStore({
        putImmutableJson: () => Promise.resolve(),
      }, 'b'.repeat(160), 'p'.repeat(20));
      await expect(longS3Store.writeReport(runId, vkReport)).rejects.toThrow(/200 characters/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('VK-L4 вызывает AdapterRegistryPort.forConnection(connectionId).send со всеми 7 полями SendRoute и фиксирует vkProofAutoEnable: false', async () => {
    const connId = randomUUID();
    const runId = randomUUID();
    const staffId = randomUUID();
    const dbNow = '2026-12-06T20:15:00.123456Z';
    const capturedRoutes: SendRoute[] = [];
    const recordedCalls: Record<string, unknown>[] = [];
    let currentState = 'PENDING';

    const mockClient = {
      query: (sql: string, params?: readonly unknown[]) => {
        if (sql.includes('FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE')) {
          return Promise.resolve({
            rows: [{ id: runId, connection_id: connId, state: currentState, started_at_text: '2026-12-06T20:14:59.000000Z' }],
            rowCount: 1,
          });
        }
        if (sql.includes("SET state = 'RUNNING'")) {
          currentState = 'RUNNING';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('SELECT $1::timestamptz >= $2::timestamptz AS ok')) {
          return Promise.resolve({ rows: [{ ok: true }], rowCount: 1 });
        }
        if (sql.includes('FROM foundation.staff WHERE id = $1')) {
          return Promise.resolve({ rows: [{}], rowCount: 1 });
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
        if (sql.includes('INSERT INTO foundation.channel_live_acceptances')) {
          recordedCalls.push({ params });
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('FROM foundation.channel_live_acceptance_runs r') && sql.includes('JOIN foundation.channel_connections c')) {
          return Promise.resolve({
            rows: [{
              id: runId,
              connection_id: connId,
              provider: 'VK',
              environment: 'SYNTHETIC',
              configuration_revision: '1',
              credential_key_version: 'k1',
              protocol_ref: 'vk-v5.199',
              capability_evidence_id: randomUUID(),
              participant_ref: '200000001',
              authorization_ref: 'auth-vk-q22',
              requested_by: staffId,
            }],
            rowCount: 1,
          });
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

    const vkCaps: AdapterCapabilities = {
      provider: 'VK',
      contactProof: {
        available: false,
        methods: [],
        requiresPrivateChat: true,
        requiresUserAction: true,
        requiresSignedLaunchParams: true,
      },
      dedupe: { key: ['connectionId', 'event_id'], monotonic: false, scope: 'CONNECTION' },
      answer: { supported: true, tokenTtlSeconds: 60 },
      send: { maxBytes: 4096, idempotency: 'PLATFORM_ID' },
      deliveryStatusQuery: false,
      reconciliationKeySupport: false,
      rateLimitHints: true,
    };
    const vkStubAdapter: Adapter = {
      send: (route: SendRoute): Promise<SendResult> => {
        capturedRoutes.push(route);
        return Promise.resolve({
          outcome: 'SENT',
          externalMessageId: `vk-msg-${route.idempotencyRef}`,
          retryAfterMs: null,
          failureKind: null,
        });
      },
      queryDelivery: (): Promise<DeliveryStatus> => Promise.resolve('UNKNOWN'),
      capabilities: () => vkCaps,
    };
    const registry: AdapterRegistryPort = {
      forConnection: (id) => (id.toLowerCase() === connId.toLowerCase() ? vkStubAdapter : undefined),
    };

    const dir = mkdtempSync(resolve(tmpdir(), 'p07-vk-live-'));
    try {
      const endpointId = randomUUID();
      const summary = await executeLiveAcceptanceRun(runId, {
        pool: mockPool as unknown as Parameters<typeof executeLiveAcceptanceRun>[1]['pool'],
        adapterRegistry: registry,
        reportStore: createLocalReportStore(dir),
        probes: {
          vkL4EndpointId: endpointId,
          vkL5: () => Promise.resolve({
            ok: true,
            entries: [
              { platform: 'iOS', clientVersion: '8.99', fieldShapes: { is_verified: 'boolean', phone_number: 'string', sign: 'string' } },
              { platform: 'Android', clientVersion: '8.98', fieldShapes: { is_verified: 'boolean', phone_number: 'string', sign: 'string' } },
              { platform: 'Web', clientVersion: 'web-2026', fieldShapes: { isValid: 'boolean', phone_number: 'string', sign: 'string' } },
              { platform: 'm.vk.ru', clientVersion: 'mweb-2026', fieldShapes: { isValid: 'boolean', phone_number: 'string', sign: 'string' } },
            ],
            negativeTestUnverifiedPhone: 'SIGN_OMITTED_FOR_UNVERIFIED',
            vkPhoneServerVerificationBasis: 'SIGN_ONLY_FOR_VERIFIED',
            vkCrossChannelPolicyVerdict: 'CUSTOMER_CONSENT',
          }),
        },
      });

      expect(summary.outcome).toBe('PASS');
      expect(summary.completedAt).toBe(dbNow);
      expect(summary.reviewerStaffId).toBe(staffId);
      expect(summary.report.vkProofAutoEnable).toBe(false);
      expect(summary.report.vkPhoneDiagnostic?.vkCrossChannelPolicyVerdict).toBe('CUSTOMER_CONSENT');
      expect(summary.report.notReadyBoundaries).toEqual(['P09B', 'P11A']);
      expect(summary.report.vkDirectSendProbe).toEqual({ outcome: 'SENT', idempotentReplayMatched: true });
      expect(capturedRoutes).toHaveLength(2);
      expect(capturedRoutes[0]).toEqual({
        provider: 'VK',
        connectionId: connId,
        endpointId,
        address: '200000001',
        purpose: 'SERVICE',
        routingGeneration: 0,
        idempotencyRef: `vk-l4-${runId}`,
      });
      expect(capturedRoutes[1]?.idempotencyRef).toBe(capturedRoutes[0]?.idempotencyRef);
      expect(recordedCalls).toHaveLength(1);

      // Невалидный Q18-3 дайджест отклоняется ДО beginChannelLiveAcceptanceRun (run остаётся PENDING).
      currentState = 'PENDING';
      await expect(executeLiveAcceptanceRun(runId, {
        pool: mockPool as unknown as Parameters<typeof executeLiveAcceptanceRun>[1]['pool'],
        adapterRegistry: registry,
        reportStore: createLocalReportStore(dir),
        env: { FIXLEVELUP_Q18_3_POLICY_DIGEST: 'bad-digest' },
      })).rejects.toThrow(/Q18_3_DIGEST_INVALID/);
      expect(currentState).toBe('PENDING');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('live-acceptance-runner fail-closed в LIVE без проб, фиксирует TG FROZEN, MAX FAIL, исключение пробы -> FAIL и sensitiveValues из secretProvider', async () => {
    const connId = randomUUID();
    const staffId = randomUUID();
    const rootPem = makeSyntheticRootPem();
    const q182 = computeQ182TextsDigest([
      { purpose: 'REQUEST_PROCESSING', kind: 'CONSENT_FORM', checksum: 'a'.repeat(64) },
      { purpose: 'CROSS_CHANNEL_IDENTITY', kind: 'CONSENT_FORM', checksum: 'b'.repeat(64) },
    ]);
    const q183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);
    const liveEnv = {
      FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
      FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
      MAX_BOT_LIVE: JSON.stringify({
        accessToken: 'max_live_secret_token_xyz',
        activeWebhookSecrets: ['max_live_wh_secret_xyz'],
      }),
    };

    const makeMockPool = (provider: 'MAX' | 'VK' | 'TG', environment: 'LIVE' | 'SYNTHETIC', secretRef?: string) => {
      const runId = randomUUID();
      let currentState = 'PENDING';
      const recordedOutcomes: unknown[] = [];
      const mockClient = {
        query: (sql: string, params?: readonly unknown[]) => {
          if (sql.includes('FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE')) {
            return Promise.resolve({
              rows: [{ id: runId, connection_id: connId, state: currentState, started_at_text: '2026-12-06T20:14:59.000000Z' }],
              rowCount: 1,
            });
          }
          if (sql.includes("SET state = 'RUNNING'")) {
            currentState = 'RUNNING';
            return Promise.resolve({ rows: [], rowCount: 1 });
          }
          if (sql.includes('SELECT $1::timestamptz >= $2::timestamptz AS ok')) {
            return Promise.resolve({ rows: [{ ok: true }], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.staff WHERE id = $1')) {
            return Promise.resolve({ rows: [{}], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.legal_documents')) {
            const purpose = params?.[0];
            const checksum = purpose === 'REQUEST_PROCESSING'
              ? 'a'.repeat(64)
              : purpose === 'CROSS_CHANNEL_IDENTITY'
                ? 'b'.repeat(64)
                : undefined;
            if (!checksum || typeof purpose !== 'string') {
              return Promise.resolve({ rows: [], rowCount: 0 });
            }
            return Promise.resolve({
              rows: [{
                id: randomUUID(),
                document_id: randomUUID(),
                purpose,
                kind: 'CONSENT_FORM',
                version: 1,
                title: 'Consent',
                body: 'Body',
                checksum,
                legal_basis: '152-ФЗ',
                source_ref: 'ref',
                reviewed_by: staffId,
                published_at: new Date(),
              }],
              rowCount: 1,
            });
          }
          if (sql.includes('FROM foundation.channel_connection_revisions')) {
            return Promise.resolve({ rows: secretRef ? [{ secret_ref: secretRef }] : [], rowCount: secretRef ? 1 : 0 });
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
          if (sql.includes('INSERT INTO foundation.channel_live_acceptances')) {
            recordedOutcomes.push(params?.[1]);
            currentState = 'DONE';
            return Promise.resolve({ rows: [], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.channel_live_acceptance_runs r') && sql.includes('JOIN foundation.channel_connections c')) {
            return Promise.resolve({
              rows: [{
                id: runId,
                connection_id: connId,
                provider,
                environment,
                configuration_revision: '1',
                credential_key_version: 'k1',
                protocol_ref: `${provider.toLowerCase()}-v1`,
                capability_evidence_id: randomUUID(),
                participant_ref: '200000001',
                authorization_ref: 'auth-test',
                requested_by: staffId,
              }],
              rowCount: 1,
            });
          }
          if (sql.includes('clock_timestamp()')) {
            return Promise.resolve({ rows: [{ now: '2026-12-06T20:15:00.123456Z' }], rowCount: 1 });
          }
          return Promise.resolve({ rows: [], rowCount: 0 });
        },
        release: () => undefined,
      };
      return {
        runId,
        getState: () => currentState,
        recordedOutcomes,
        pool: {
          connect: () => Promise.resolve(mockClient),
          query: (sql: string, params?: readonly unknown[]) => mockClient.query(sql, params),
        } as unknown as Parameters<typeof executeLiveAcceptanceRun>[1]['pool'],
      };
    };

    const okAdapter: Adapter = {
      send: (route: SendRoute): Promise<SendResult> => Promise.resolve({
        outcome: 'SENT',
        externalMessageId: `msg-${route.idempotencyRef}`,
        retryAfterMs: null,
        failureKind: null,
      }),
      queryDelivery: (): Promise<DeliveryStatus> => Promise.resolve('UNKNOWN'),
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES }),
    };
    const vkAdapter: Adapter = {
      ...okAdapter,
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES, provider: 'VK', contactProof: { ...MAX_ADAPTER_CAPABILITIES.contactProof, methods: [] } }),
    };

    const dir = mkdtempSync(resolve(tmpdir(), 'p07-runner-edges-'));
    try {
      const reportStore = createLocalReportStore(dir);

      // 1. LIVE MAX без maxL2/maxL3/maxL4 -> FAIL с PROBE_EVIDENCE_REQUIRED
      const maxMissingProbes = makeMockPool('MAX', 'LIVE');
      const maxNoProbesRes = await executeLiveAcceptanceRun(maxMissingProbes.runId, {
        pool: maxMissingProbes.pool,
        adapterRegistry: { forConnection: () => okAdapter },
        reportStore,
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
        },
      });
      expect(maxNoProbesRes.outcome).toBe('FAIL');
      expect(maxNoProbesRes.report.scenarios.find((s) => s.id === 'MAX-L1')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });
      expect(maxNoProbesRes.report.scenarios.find((s) => s.id === 'MAX-L2')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });
      expect(maxNoProbesRes.report.scenarios.find((s) => s.id === 'MAX-L3')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });
      expect(maxNoProbesRes.report.scenarios.find((s) => s.id === 'MAX-L4')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });

      // 2. LIVE VK без vkL1..vkL5 -> FAIL с PROBE_EVIDENCE_REQUIRED
      const vkMissingProbes = makeMockPool('VK', 'LIVE');
      const vkNoProbesRes = await executeLiveAcceptanceRun(vkMissingProbes.runId, {
        pool: vkMissingProbes.pool,
        adapterRegistry: { forConnection: () => vkAdapter },
        reportStore,
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
        },
      });
      expect(vkNoProbesRes.outcome).toBe('FAIL');
      expect(vkNoProbesRes.report.scenarios.find((s) => s.id === 'VK-L1')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });
      expect(vkNoProbesRes.report.scenarios.find((s) => s.id === 'VK-L4')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });
      expect(vkNoProbesRes.report.scenarios.find((s) => s.id === 'VK-L5')).toMatchObject({ status: 'FAIL', detail: 'PROBE_EVIDENCE_REQUIRED' });

      // 3. TG FROZEN outcome
      const tgRun = makeMockPool('TG', 'LIVE');
      const tgRes = await executeLiveAcceptanceRun(tgRun.runId, {
        pool: tgRun.pool,
        adapterRegistry: { forConnection: () => undefined },
        reportStore,
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
        },
      });
      expect(tgRes.outcome).toBe('FAIL');
      expect(tgRes.report.scenarios).toHaveLength(5);
      expect(tgRes.report.scenarios.every((s) => s.status === 'FROZEN')).toBe(true);

      // 4. MAX FAIL outcome (провал пробы L4)
      const maxFailRun = makeMockPool('MAX', 'LIVE');
      const maxFailRes = await executeLiveAcceptanceRun(maxFailRun.runId, {
        pool: maxFailRun.pool,
        adapterRegistry: { forConnection: () => okAdapter },
        reportStore,
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
          maxL2: () => Promise.resolve({ ok: true }),
          maxL3: () => Promise.resolve({ ok: true }),
          maxL4: () => Promise.resolve({ ok: false, detail: 'miniapp-500' }),
        },
      });
      expect(maxFailRes.outcome).toBe('FAIL');
      expect(maxFailRun.recordedOutcomes).toEqual(['FAIL']);

      // 5. Неожиданное исключение пробы -> фиксируется FAIL (а не зависший RUNNING)
      const crashRun = makeMockPool('MAX', 'LIVE');
      const crashRes = await executeLiveAcceptanceRun(crashRun.runId, {
        pool: crashRun.pool,
        adapterRegistry: { forConnection: () => okAdapter },
        reportStore,
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
          maxL2: () => Promise.reject(new Error('unexpected crash')),
        },
      });
      expect(crashRes.outcome).toBe('FAIL');
      expect(crashRes.report.scenarios).toEqual([{ id: 'MAX-L-ERROR', status: 'FAIL', detail: 'PROBE_EXECUTION_ERROR' }]);
      expect(crashRun.getState()).toBe('DONE');

      // 6. Автосбор секретов из channel_connection_revisions + secretProvider блокирует утечку токена в detail
      const leakRun = makeMockPool('MAX', 'LIVE', 'env:max_bot_live');
      await expect(executeLiveAcceptanceRun(leakRun.runId, {
        pool: leakRun.pool,
        adapterRegistry: { forConnection: () => okAdapter },
        reportStore,
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
          maxL2: () => Promise.resolve({ ok: false, detail: 'token=max_live_secret_token_xyz' }),
          maxL3: () => Promise.resolve({ ok: true }),
          maxL4: () => Promise.resolve({ ok: true }),
        },
      })).rejects.toThrow(/REPORT_CONTAINS_SENSITIVE_VALUE/);

      // 7. resolveLiveAcceptanceCliEnvironment берёт окружение из БД и отказывает при конфликте
      expect(resolveLiveAcceptanceCliEnvironment('LIVE', {})).toBe('LIVE');
      expect(resolveLiveAcceptanceCliEnvironment('SYNTHETIC', { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' })).toBe('SYNTHETIC');
      expect(() => resolveLiveAcceptanceCliEnvironment('LIVE', { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' }))
        .toThrow(/disagrees/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('отклоняет неформатированные и форматированные российские номера в report-store, но не даёт ложных срабатываний, и проверяет S3 reportRef <= 200 до putImmutableJson', async () => {
    for (const phoneSample of [
      '79991234567',
      '89991234567',
      'phone=79991234567',
      'tel:89991234567',
      '+7 (999) 123-45-67',
      '+7-999-123-45-67',
      '8 (999) 123-45-67',
      'contact 8-999-123-45-67 ok',
    ]) {
      expect(() => {
        assertNoSensitiveReportData(makeBaseReport({
          scenarios: [{ id: 'MAX-L2', status: 'FAIL', detail: phoneSample }],
        }));
      }).toThrow(ReportScrubberError);
    }

    // Валидные поля отчёта (UUID, SHA-256, ISO timestamp, gitSha, clientVersions, participantRef) не вызывают ложных срабатываний.
    const validReport = makeBaseReport({
      connectionId: '79991234-5678-4999-8999-123456789012',
      gitSha: '89991234567abcdef01234567890123456789012',
      q18_2_texts_digest: '799912345670'.repeat(5) + 'abcd',
      q18_3_policy_digest: '899912345670'.repeat(5) + 'ef01',
      participantRef: '9007199254740995',
      scenarios: [{
        id: 'MAX-L1',
        status: 'PASS',
        clientVersions: { iOS: '8.100.1', Web: '2026-12-06T20:15:00.123456Z' },
        detail: '2026-12-06T20:15:00.123456Z ok',
      }],
    });
    expect(() => { assertNoSensitiveReportData(validReport); }).not.toThrow();

    let putCalls = 0;
    const oversizedStore = createS3ReportStore({
      putImmutableJson: () => {
        putCalls += 1;
        return Promise.resolve();
      },
    }, 'b'.repeat(160), 'p'.repeat(20));
    await expect(oversizedStore.writeReport(randomUUID(), validReport)).rejects.toThrow(/200 characters/);
    expect(putCalls).toBe(0);
  });

  it('отказывает fail-closed в LIVE без probes.maxL1 (PROBE_EVIDENCE_REQUIRED) и разрешает endpointId из channel_endpoints', async () => {
    const connId = randomUUID();
    const staffId = randomUUID();
    const runId = randomUUID();
    const resolvedEndpointId = randomUUID();
    const rootPem = makeSyntheticRootPem();
    const q182 = computeQ182TextsDigest([
      { purpose: 'REQUEST_PROCESSING', kind: 'CONSENT_FORM', checksum: 'a'.repeat(64) },
      { purpose: 'CROSS_CHANNEL_IDENTITY', kind: 'CONSENT_FORM', checksum: 'b'.repeat(64) },
    ]);
    const q183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);
    const liveEnv = { FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182, FIXLEVELUP_Q18_3_POLICY_DIGEST: q183 };
    const capturedEndpointIds: string[] = [];

    let currentState = 'PENDING';
    const mockClient = {
      query: (sql: string, params?: readonly unknown[]) => {
        if (sql.includes('FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE')) {
          return Promise.resolve({
            rows: [{ id: runId, connection_id: connId, state: currentState, started_at_text: '2026-12-06T20:14:59.000000Z' }],
            rowCount: 1,
          });
        }
        if (sql.includes("SET state = 'RUNNING'")) {
          currentState = 'RUNNING';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('SELECT $1::timestamptz >= $2::timestamptz AS ok')) {
          return Promise.resolve({ rows: [{ ok: true }], rowCount: 1 });
        }
        if (sql.includes('FROM foundation.staff WHERE id = $1')) {
          return Promise.resolve({ rows: [{}], rowCount: 1 });
        }
        if (sql.includes('FROM foundation.legal_documents')) {
          const purpose = params?.[0];
          const checksum = purpose === 'REQUEST_PROCESSING' ? 'a'.repeat(64) : purpose === 'CROSS_CHANNEL_IDENTITY' ? 'b'.repeat(64) : undefined;
          if (!checksum || typeof purpose !== 'string') {
            return Promise.resolve({ rows: [], rowCount: 0 });
          }
          return Promise.resolve({
            rows: [{
              id: randomUUID(), document_id: randomUUID(), purpose, kind: 'CONSENT_FORM', version: 1,
              title: 'Consent', body: 'Body', checksum, legal_basis: '152-ФЗ', source_ref: 'ref',
              reviewed_by: staffId, published_at: new Date(),
            }],
            rowCount: 1,
          });
        }
        if (sql.includes('FROM foundation.channel_endpoints')) {
          return Promise.resolve({ rows: [{ id: resolvedEndpointId }], rowCount: 1 });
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
        if (sql.includes('INSERT INTO foundation.channel_live_acceptances')) {
          currentState = 'DONE';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('FROM foundation.channel_live_acceptance_runs r') && sql.includes('JOIN foundation.channel_connections c')) {
          return Promise.resolve({
            rows: [{
              id: runId, connection_id: connId, provider: 'MAX', environment: 'LIVE',
              configuration_revision: '1', credential_key_version: 'k1', protocol_ref: 'max-bot-v1',
              capability_evidence_id: randomUUID(), participant_ref: '9007199254740995',
              authorization_ref: 'auth-test', requested_by: staffId,
            }],
            rowCount: 1,
          });
        }
        if (sql.includes('clock_timestamp()')) {
          return Promise.resolve({ rows: [{ now: '2026-12-06T20:15:00.123456Z' }], rowCount: 1 });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
      release: () => undefined,
    };
    const pool = {
      connect: () => Promise.resolve(mockClient),
      query: (sql: string, params?: readonly unknown[]) => mockClient.query(sql, params),
    } as unknown as Parameters<typeof executeLiveAcceptanceRun>[1]['pool'];

    const okAdapter: Adapter = {
      send: (route: SendRoute): Promise<SendResult> => {
        capturedEndpointIds.push(route.endpointId);
        return Promise.resolve({ outcome: 'SENT', externalMessageId: 'm1', retryAfterMs: null, failureKind: null });
      },
      queryDelivery: (): Promise<DeliveryStatus> => Promise.resolve('UNKNOWN'),
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES }),
    };

    const dir = mkdtempSync(resolve(tmpdir(), 'p07-max-l1-fail-closed-'));
    try {
      const summary = await executeLiveAcceptanceRun(runId, {
        pool,
        adapterRegistry: { forConnection: () => okAdapter },
        reportStore: createLocalReportStore(dir),
        env: liveEnv,
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
          maxL2: () => Promise.resolve({ ok: true }),
          maxL3: () => Promise.resolve({ ok: true }),
          maxL4: () => Promise.resolve({ ok: true }),
        },
      });
      expect(summary.outcome).toBe('FAIL');
      expect(summary.report.scenarios.find((s) => s.id === 'MAX-L1')).toEqual({
        id: 'MAX-L1',
        status: 'FAIL',
        detail: 'PROBE_EVIDENCE_REQUIRED',
      });
      expect(capturedEndpointIds).toEqual([resolvedEndpointId]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('VK-L5 фиксирует vkCrossChannelPolicyVerdict (PLATFORM_UNRESTRICTED / CUSTOMER_CONSENT) и дефолтный fallback', async () => {
    const connId = randomUUID();
    const runId = randomUUID();
    const staffId = randomUUID();
    let currentState = 'PENDING';
    const mockClient = {
      query: (sql: string) => {
        if (sql.includes('FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE')) {
          return Promise.resolve({
            rows: [{ id: runId, connection_id: connId, state: currentState, started_at_text: '2026-12-06T20:14:59.000000Z' }],
            rowCount: 1,
          });
        }
        if (sql.includes("SET state = 'RUNNING'")) {
          currentState = 'RUNNING';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('INSERT INTO foundation.channel_live_acceptances')) {
          currentState = 'DONE';
          return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('SELECT $1::timestamptz >= $2::timestamptz AS ok')) {
          return Promise.resolve({ rows: [{ ok: true }], rowCount: 1 });
        }
        if (sql.includes('FROM foundation.staff WHERE id = $1')) {
          return Promise.resolve({ rows: [{}], rowCount: 1 });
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
        if (sql.includes('FROM foundation.channel_live_acceptance_runs r') && sql.includes('JOIN foundation.channel_connections c')) {
          return Promise.resolve({
            rows: [{
              id: runId, connection_id: connId, provider: 'VK', environment: 'SYNTHETIC',
              configuration_revision: '1', credential_key_version: 'k1', protocol_ref: 'vk-v5.199',
              capability_evidence_id: randomUUID(), participant_ref: '200000002',
              authorization_ref: 'auth-vk', requested_by: staffId,
            }],
            rowCount: 1,
          });
        }
        if (sql.includes('clock_timestamp()')) {
          return Promise.resolve({ rows: [{ now: '2026-12-06T20:15:00.123456Z' }], rowCount: 1 });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      },
      release: () => undefined,
    };
    const pool = {
      connect: () => Promise.resolve(mockClient),
      query: (sql: string) => mockClient.query(sql),
    } as unknown as Parameters<typeof executeLiveAcceptanceRun>[1]['pool'];
    const vkAdapter: Adapter = {
      send: (route: SendRoute): Promise<SendResult> => Promise.resolve({
        outcome: 'SENT', externalMessageId: `vk-${route.idempotencyRef}`, retryAfterMs: null, failureKind: null,
      }),
      queryDelivery: (): Promise<DeliveryStatus> => Promise.resolve('UNKNOWN'),
      capabilities: () => ({ ...MAX_ADAPTER_CAPABILITIES, provider: 'VK', contactProof: { ...MAX_ADAPTER_CAPABILITIES.contactProof, methods: [] } }),
    };

    const dir = mkdtempSync(resolve(tmpdir(), 'p07-vk-verdict-'));
    try {
      const defaultSummary = await executeLiveAcceptanceRun(runId, {
        pool,
        adapterRegistry: { forConnection: () => vkAdapter },
        reportStore: createLocalReportStore(dir),
      });
      expect(defaultSummary.report.vkPhoneDiagnostic?.vkCrossChannelPolicyVerdict).toBe('CUSTOMER_CONSENT');

      const verdicts: readonly VkCrossChannelPolicyVerdict[] = ['PLATFORM_UNRESTRICTED', 'CUSTOMER_CONSENT'];
      for (const verdict of verdicts) {
        currentState = 'PENDING';
        const subDir = mkdtempSync(resolve(tmpdir(), `p07-vk-verdict-${verdict}-`));
        try {
          const res = await executeLiveAcceptanceRun(runId, {
            pool,
            adapterRegistry: { forConnection: () => vkAdapter },
            reportStore: createLocalReportStore(subDir),
            probes: {
              vkL5: () => Promise.resolve({
                ok: true,
                entries: [{ platform: 'Web', clientVersion: 'web-2026', fieldShapes: { phone_number: 'string', sign: 'string' } }],
                negativeTestUnverifiedPhone: 'BLOCKED_IN_D105',
                vkPhoneServerVerificationBasis: 'SIGN_ONLY_FOR_VERIFIED',
                vkCrossChannelPolicyVerdict: verdict,
              }),
            },
          });
          expect(res.report.vkPhoneDiagnostic?.vkCrossChannelPolicyVerdict).toBe(verdict);
        } finally {
          rmSync(subDir, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parseLiveProbeEvidence, runLiveAcceptanceWithPool и проверка дайджеста Q18-2 внутри executeLiveAcceptanceRun в LIVE', async () => {
    const endpointId = randomUUID();
    const validEvidence = {
      maxL1: { ok: true, detail: 'nuz-tls-ok' },
      maxL2: { ok: true },
      maxL3: { ok: true },
      maxL4: { ok: true },
      maxL5EndpointId: endpointId,
      vkL1: { ok: true },
      vkL2: { ok: true },
      vkL3: { ok: true },
      vkL4EndpointId: endpointId,
      vkL4PermissionDenied: true,
      vkL5: {
        ok: true,
        entries: [{ platform: 'iOS', clientVersion: '8.100', fieldShapes: { phone_number: 'string', sign: 'string' } }],
        negativeTestUnverifiedPhone: 'SIGN_OMITTED',
        vkPhoneServerVerificationBasis: 'SIGN_ONLY_FOR_VERIFIED',
        vkCrossChannelPolicyVerdict: 'PLATFORM_UNRESTRICTED',
      },
      gitSha: 'abc1234def',
    };
    const parsed = parseLiveProbeEvidence(validEvidence);
    expect(parsed.gitSha).toBe('abc1234def');
    expect(parsed.probes.maxL5EndpointId).toBe(endpointId);
    expect(await parsed.probes.maxL1?.()).toEqual({ ok: true, detail: 'nuz-tls-ok' });
    expect(await parsed.probes.vkL4PermissionDenied?.()).toBe(true);
    expect((await parsed.probes.vkL5?.())?.vkCrossChannelPolicyVerdict).toBe('PLATFORM_UNRESTRICTED');

    // Отказ fail-closed при невалидном файле / неизвестном ключе / отсутствии vkCrossChannelPolicyVerdict
    expect(() => parseLiveProbeEvidence({ unknownKey: true })).toThrow(/unexpected key/);
    expect(() => parseLiveProbeEvidence({
      vkL5: {
        ok: true,
        entries: [],
        negativeTestUnverifiedPhone: 'X',
        vkPhoneServerVerificationBasis: 'SERVER_API_REQUIRED',
      },
    })).toThrow(/vkCrossChannelPolicyVerdict/);

    const dir = mkdtempSync(resolve(tmpdir(), 'p07-probe-evidence-'));
    try {
      const evidencePath = resolve(dir, 'evidence.json');
      writeFileSync(evidencePath, JSON.stringify({
        maxL1: { ok: true, detail: 'from-file-l1' },
        maxL2: { ok: true },
        maxL3: { ok: true },
        maxL4: { ok: true },
        maxL5EndpointId: endpointId,
        gitSha: 'file-git-sha-99',
      }), 'utf8');

      const fromFile = await loadLiveProbeEvidenceFromFile(evidencePath);
      expect(fromFile.gitSha).toBe('file-git-sha-99');
      expect(await fromFile.probes.maxL1?.()).toEqual({ ok: true, detail: 'from-file-l1' });
      await expect(loadLiveProbeEvidenceFromFile(resolve(dir, 'missing.json'))).rejects.toThrow();

      // runLiveAcceptanceWithPool читает evidence-файл, прокидывает gitSha и проверяет Q18-2 в LIVE
      const connId = randomUUID();
      const runId = randomUUID();
      const staffId = randomUUID();
      const rootPem = makeSyntheticRootPem();
      const q182 = computeQ182TextsDigest([
        { purpose: 'REQUEST_PROCESSING', kind: 'CONSENT_FORM', checksum: 'a'.repeat(64) },
        { purpose: 'CROSS_CHANNEL_IDENTITY', kind: 'CONSENT_FORM', checksum: 'b'.repeat(64) },
      ]);
      const q183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);

      let currentState = 'PENDING';
      const mockClient = {
        query: (sql: string, params?: readonly unknown[]) => {
          if (sql.includes('FROM foundation.channel_connections cc')) {
            return Promise.resolve({ rows: [{ id: connId, provider: 'MAX', secret_ref: 'env:max_bot_live' }], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE')) {
            return Promise.resolve({
              rows: [{ id: runId, connection_id: connId, state: currentState, started_at_text: '2026-12-06T20:14:59.000000Z' }],
              rowCount: 1,
            });
          }
          if (sql.includes("SET state = 'RUNNING'")) {
            currentState = 'RUNNING';
            return Promise.resolve({ rows: [], rowCount: 1 });
          }
          if (sql.includes('SELECT $1::timestamptz >= $2::timestamptz AS ok')) {
            return Promise.resolve({ rows: [{ ok: true }], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.staff WHERE id = $1')) {
            return Promise.resolve({ rows: [{}], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.legal_documents')) {
            const purpose = params?.[0];
            const checksum = purpose === 'REQUEST_PROCESSING' ? 'a'.repeat(64) : purpose === 'CROSS_CHANNEL_IDENTITY' ? 'b'.repeat(64) : undefined;
            if (!checksum || typeof purpose !== 'string') {
              return Promise.resolve({ rows: [], rowCount: 0 });
            }
            return Promise.resolve({
              rows: [{
                id: randomUUID(), document_id: randomUUID(), purpose, kind: 'CONSENT_FORM', version: 1,
                title: 'Consent', body: 'Body', checksum, legal_basis: '152-ФЗ', source_ref: 'ref',
                reviewed_by: staffId, published_at: new Date(),
              }],
              rowCount: 1,
            });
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
          if (sql.includes('INSERT INTO foundation.channel_live_acceptances')) {
            currentState = 'DONE';
            return Promise.resolve({ rows: [], rowCount: 1 });
          }
          if (sql.includes('FROM foundation.channel_live_acceptance_runs r') && sql.includes('JOIN foundation.channel_connections c')) {
            return Promise.resolve({
              rows: [{
                id: runId, connection_id: connId, provider: 'MAX', environment: 'LIVE',
                configuration_revision: '1', credential_key_version: 'k1', protocol_ref: 'max-bot-v1',
                capability_evidence_id: randomUUID(), participant_ref: '9007199254740995',
                authorization_ref: 'auth-test', requested_by: staffId,
              }],
              rowCount: 1,
            });
          }
          if (sql.includes('clock_timestamp()')) {
            return Promise.resolve({ rows: [{ now: '2026-12-06T20:15:00.123456Z' }], rowCount: 1 });
          }
          return Promise.resolve({ rows: [], rowCount: 0 });
        },
        release: () => undefined,
      };
      const pool = {
        connect: () => Promise.resolve(mockClient),
        query: (sql: string, params?: readonly unknown[]) => mockClient.query(sql, params),
      } as unknown as Parameters<typeof runLiveAcceptanceWithPool>[0];

      // Q18-2 отсутствует в LIVE -> отказ ДО beginChannelLiveAcceptanceRun (run остаётся PENDING)
      await expect(runLiveAcceptanceWithPool(
        pool,
        runId,
        {
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
          FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE: evidencePath,
        },
        new SafeLogger('worker'),
        createLocalReportStore(dir),
        { caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') } },
      )).rejects.toThrow(/Q18_2_DIGEST_MISSING/);
      expect(currentState).toBe('PENDING');

      // Q18-2 mismatch в LIVE -> Q18_2_DIGEST_MISMATCH
      await expect(executeLiveAcceptanceRun(runId, {
        pool,
        adapterRegistry: { forConnection: () => undefined },
        reportStore: createLocalReportStore(dir),
        env: {
          FIXLEVELUP_Q18_2_TEXTS_DIGEST: '0'.repeat(64),
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
        },
      })).rejects.toThrow(/Q18_2_DIGEST_MISMATCH/);

      // Невалидный FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE -> отказ fail-closed
      const badEvidencePath = resolve(dir, 'bad-evidence.json');
      writeFileSync(badEvidencePath, '{not-json', 'utf8');
      await expect(runLiveAcceptanceWithPool(
        pool,
        runId,
        {
          FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
          FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE: badEvidencePath,
        },
        new SafeLogger('worker'),
        createLocalReportStore(dir),
      )).rejects.toThrow();

      // Успешный вызов runLiveAcceptanceWithPool с evidence-файлом (gitSha из файла; MAX-L5 провалится на stub endpoint, но L1..L4 и gitSha из файла применятся)
      const withFileSummary = await runLiveAcceptanceWithPool(
        pool,
        runId,
        {
          FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
          FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE: evidencePath,
        },
        new SafeLogger('worker'),
        createLocalReportStore(dir),
        { caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') } },
      );
      expect(withFileSummary.report.gitSha).toBe('file-git-sha-99');
      expect(withFileSummary.report.scenarios.find((s) => s.id === 'MAX-L1')).toEqual({
        id: 'MAX-L1',
        status: 'PASS',
        detail: 'from-file-l1',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function adminFailureOf(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
  try {
    await fn();
    throw new Error('Expected ChannelAdminFailure');
  } catch (error) {
    if (error instanceof ChannelAdminFailure) {
      return { code: error.code, status: error.getStatus() };
    }
    throw error;
  }
}

p07DatabaseIntegration('P07-MAX-LIVE · сквозной 06a конвейер MAX (`C-tech` -> `D` -> `RECORDER` `C-live` -> публикация)', () => {
  let fixture: P07Fixture;
  const CHECKER: ChannelCheckerPrincipal = { kind: 'SCHEDULED_CHECKER', identity: 'p07-live-e2e-checker' };
  const adminConfig: ChannelAdminConfig = { environment: 'LIVE', composition: 'T' };

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 60_000);

  it('проходит полный цикл MAX LIVE 06a, проверяет 412/409 и публикует MAX в public/customer-channels без публикации VK/TG', async () => {
    await seedLiveLegalDocuments(fixture.runtime, { reviewedBy: fixture.staffId });

    // Шаг 1: CreateChannelConnection + ReviseChannelConnectionConfiguration
    const created = await fixture.asRuntime((c) => createChannelConnection(
      c,
      { staffId: fixture.staffId },
      commandRequest('CreateChannelConnection', 'MAX', { idempotencyKey: randomUUID(), ifMatch: undefined },
        parseCreateConnection({
          provider: 'MAX',
          externalConnectionId: 'max-live-bot-01',
          environment: 'LIVE',
          reason: 'Create LIVE MAX connection',
        }), false),
    ));
    const connId = created.entityId;

    const env = {
      MAX_BOT_LIVE: JSON.stringify({
        accessToken: 'max_syn_live_token_001',
        activeWebhookSecrets: ['max_syn_live_wh_001'],
      }),
    };
    const secretProvider = createConnectionSecretProvider({ env });
    const material = await secretProvider.resolve({
      connectionId: connId,
      provider: 'MAX',
      environment: 'LIVE',
      secretRef: 'env:max_bot_live',
    });
    const configDigest = computeConfigurationDigest({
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

    await fixture.asRuntime((c) => reviseChannelConnectionConfiguration(
      c,
      { staffId: fixture.staffId },
      connId,
      commandRequest('ReviseChannelConnectionConfiguration', connId, { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
        parseReviseConfiguration({
          credentialKeyVersion: 'k1',
          protocolRef: 'max-bot-v1',
          secretRef: 'env:max_bot_live',
          configurationDigest: configDigest,
          reason: 'Configure MAX LIVE revision 1',
        }), true),
    ));

    // Шаг 2-3: RequestChannelReadinessChecks -> SCHEDULED_CHECKER (`readiness-checker.ts`)
    await fixture.asRuntime((c) => requestChannelReadinessChecks(
      c,
      { staffId: fixture.staffId },
      connId,
      commandRequest('RequestChannelReadinessChecks', connId, { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
        parseCheckRuns({ kinds: [...CHANNEL_CHECK_KINDS] }), true),
    ));

    const targetUrl = buildWebhookTargetUrl('https://bot.example.ru', 'MAX', connId);
    const subs: { url: string; update_types: string[] }[] = [];
    const outboundUrls: string[] = [];
    const maxClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        const parsedUrl = new URL(url);
        if (init.method === 'GET' && parsedUrl.pathname === '/me') {
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"user_id":9007199254740993,"is_bot":true}') });
        }
        if (init.method === 'GET' && parsedUrl.pathname === '/subscriptions') {
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ subscriptions: [...subs] })) });
        }
        if (init.method === 'POST' && parsedUrl.pathname === '/subscriptions') {
          const b = JSON.parse(init.body ?? '{}') as { url: string; update_types: string[] };
          subs.push({ url: b.url, update_types: b.update_types });
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true })) });
        }
        if (init.method === 'POST' && parsedUrl.pathname === '/messages') {
          outboundUrls.push(url);
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: 'max-live-mid-1' } } })) });
        }
        return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('{}') });
      },
    });
    const maxAdapter = new MaxChannelAdapter({ material, client: maxClient });
    const adapterRegistry: AdapterRegistryPort = {
      forConnection: (id) => (id.toLowerCase() === connId.toLowerCase() ? maxAdapter : undefined),
    };
    const rootPem = makeSyntheticRootPem();
    expect(new X509Certificate(rootPem).subject).toContain('Russian Trusted Root CA');
    const legalDocs = await fixture.asRuntime((c) => loadLiveLegalDocumentsForDigest(c));
    const q182 = computeQ182TextsDigest(legalDocs);
    const q183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);

    const checkSummaries = await runPendingReadinessChecks(
      {
        pool: fixture.runtime,
        principal: CHECKER,
        adapterRegistry,
        secretProvider,
        maxClient,
        env: {
          ...env,
          FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
        },
        webPublicOrigin: 'https://bot.example.ru',
        caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
        tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
      },
      { environment: 'LIVE', connectionId: connId },
    );
    expect(checkSummaries.every((s) => s.result === 'PASS')).toBe(true);
    expect(subs[0]?.url).toBe(targetUrl);

    // Шаг 4: D attestation (SERVICE, INTERACTIVE, BINDING VERIFIED -> закрывает AS-MAX-01)
    let bindingEvidenceId = '';
    for (const capability of ['SERVICE', 'INTERACTIVE', 'BINDING'] as const) {
      const capOutcome = await fixture.asRuntime((c) => recordChannelCapabilityEvidence(
        c,
        { staffId: fixture.staffId },
        connId,
        commandRequest('RecordChannelCapabilityEvidence', connId, { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
          parseCapabilityEvidence({
            environment: 'LIVE',
            platform: 'MAX',
            purpose: 'REQUEST_CONFIRMATION',
            capability,
            protocolRef: 'max-bot-v1',
            sourceType: 'PLATFORM_CONFIG',
            sourceRef: `max://platform-attestation/${capability}`,
            sourceChecksum: 'c'.repeat(64),
            status: 'VERIFIED',
            effectiveFrom: new Date(Date.now() - 5_000).toISOString(),
            reason: `Verified MAX ${capability}`,
          }), true),
      ));
      if (capability === 'BINDING') {
        bindingEvidenceId = capOutcome.entityId;
      }
    }

    // Шаг 5-6: StartChannelLiveAcceptance -> RECORDER (`live-acceptance-runner.ts`)
    const startedRun = await fixture.asRuntime((c) => startChannelLiveAcceptance(
      c,
      { staffId: fixture.staffId },
      adminConfig,
      connId,
      commandRequest('StartChannelLiveAcceptance', connId, { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
        parseStartLive({
          capabilityEvidenceId: bindingEvidenceId,
          participantRef: '9007199254740995',
          authorizationRef: 'owner-approval-q21',
        }), true),
    ));

    const reportDir = mkdtempSync(resolve(tmpdir(), 'p07-max-live-db-report-'));
    try {
      const liveSummary = await executeLiveAcceptanceRun(startedRun.entityId, {
        pool: fixture.runtime,
        adapterRegistry,
        reportStore: createLocalReportStore(reportDir),
        env: {
          ...env,
          FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
        },
        probes: {
          caInspection: { getCACertificates: () => [rootPem], now: new Date('2026-12-06T00:00:00Z') },
          tlsConnect: () => Promise.resolve({ authorized: true, protocol: 'TLSv1.3', selfSigned: false }),
          maxL1: () => Promise.resolve({ ok: true, detail: 'NUZ + TLS 1.3 + webhook ok' }),
          maxL2: () => Promise.resolve({ ok: true, detail: 'MAX_BOT_CONTACT + MAX_MINIAPP_CONTACT ok' }),
          maxL3: () => Promise.resolve({ ok: true, detail: 'D19/D24 + D80 ok' }),
          maxL4: () => Promise.resolve({ ok: true, detail: 'JPEG/PNG/WebP ok, PDF REJECTED' }),
        },
      });
      expect(liveSummary.outcome).toBe('PASS');
      expect(liveSummary.reviewerStaffId).toBe(fixture.staffId);
      expect(liveSummary.report.notReadyBoundaries).toEqual(['P09B', 'P11A']);
      expect(liveSummary.report.vkProofAutoEnable).toBe(false);
      expect(outboundUrls.some((u) => u.includes('/messages?user_id=9007199254740995&disable_link_preview=true'))).toBe(true);

      // Шаг 7: CreateChannelOptionDraft -> UpdateChannelOptionDraft -> Validate -> Publish (412 / 409 / PASS)
      const draft = await fixture.asRuntime((c) => createChannelOptionDraft(
        c,
        { staffId: fixture.staffId },
        'MAX',
        commandRequest('CreateChannelOptionDraft', 'MAX', { idempotencyKey: randomUUID(), ifMatch: undefined },
          parseCreateDraft({
            offerEnabled: true,
            connectionId: connId,
            purposeBundle: 'REQUEST_CONFIRMATION',
            displayLabel: 'MAX',
            displayOrder: 1,
            reason: 'Prepare MAX draft',
          }), false),
      ));

      await fixture.asRuntime((c) => updateChannelOptionDraft(
        c,
        { staffId: fixture.staffId },
        'MAX',
        draft.entityId,
        commandRequest('UpdateChannelOptionDraft', `MAX/${draft.entityId}`, { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
          parseUpdateDraft({
            displayLabel: 'Мессенджер MAX',
            reason: 'Update label without purposeBundle',
          }), true),
      ));

      const validation = await fixture.asRuntime((c) => validateChannelPublication(
        c,
        adminConfig,
        parseValidatePublication({ expectedCatalogVersion: 1, draftIds: [draft.entityId] }),
      ));
      expect(validation.valid).toBe(true);

      // Гонка версий -> 412 PRECONDITION_FAILED
      expect(await adminFailureOf(() => fixture.asRuntime((c) => publishChannelCatalog(
        c,
        { staffId: fixture.staffId },
        adminConfig,
        commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v99"' },
          parsePublish({
            draftIds: [draft.entityId],
            expectedDraftVersions: { [draft.entityId]: 2 },
            reason: 'Stale catalog version',
          }), true),
      )))).toEqual({ code: 'PRECONDITION_FAILED', status: 412 });

      // Успешная публикация MAX
      const published = await fixture.asRuntime((c) => publishChannelCatalog(
        c,
        { staffId: fixture.staffId },
        adminConfig,
        commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v1"' },
          parsePublish({
            draftIds: [draft.entityId],
            expectedDraftVersions: { [draft.entityId]: 2 },
            reason: 'Publish MAX after Q21 live acceptance',
          }), true),
      ));
      expect(published.applied).toBe(true);

      const publicChannels = await fixture.asRuntime((c) => readPublicCustomerChannels(c, adminConfig));
      expect(publicChannels.items.map((i) => i.provider)).toEqual(['MAX']);

      // Отзыв C-live -> 409 CHANNEL_EVIDENCE_STALE / CHANNEL_EVIDENCE_MISSING при попытке следующей публикации
      const { rows: [accRow] } = await fixture.runtime.query<{ id: string }>(
        `SELECT id FROM foundation.channel_live_acceptances WHERE run_id = $1 AND status = 'PASS'`,
        [startedRun.entityId],
      );
      if (!accRow) { throw new Error('Expected live acceptance row'); }
      await fixture.asRuntime((c) => revokeLiveAcceptance(
        c,
        { staffId: fixture.staffId },
        accRow.id,
        commandRequest('RevokeLiveAcceptance', accRow.id, { idempotencyKey: randomUUID(), ifMatch: undefined },
          { reason: 'MANUAL' }, false),
      ));

      const afterRevokeChannels = await fixture.asRuntime((c) => readPublicCustomerChannels(c, adminConfig));
      expect(afterRevokeChannels.items).toEqual([]);

      const draft2 = await fixture.asRuntime((c) => createChannelOptionDraft(
        c,
        { staffId: fixture.staffId },
        'MAX',
        commandRequest('CreateChannelOptionDraft', 'MAX', { idempotencyKey: randomUUID(), ifMatch: undefined },
          parseCreateDraft({
            offerEnabled: true,
            connectionId: connId,
            purposeBundle: 'REQUEST_CONFIRMATION',
            displayLabel: 'MAX 2',
            displayOrder: 1,
            reason: 'Try after revoke',
          }), false),
      ));
      const publishAfterRevoke = await adminFailureOf(() => fixture.asRuntime((c) => publishChannelCatalog(
        c,
        { staffId: fixture.staffId },
        adminConfig,
        commandRequest('PublishChannelCatalog', 'catalog', { idempotencyKey: randomUUID(), ifMatch: '"v2"' },
          parsePublish({
            draftIds: [draft2.entityId],
            expectedDraftVersions: { [draft2.entityId]: 1 },
            reason: 'Should fail after revoke',
          }), true),
      )));
      expect(publishAfterRevoke.status).toBe(409);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});
