/**
 * P07-MAX-LIVE · Неизменяемое хранилище обезличенных отчётов live-приёмки
 * (`reportRef` + SHA-256 `reportChecksum`) со строгим scrubber-валидатором
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1, §4.1; остаётся исключённым из `R` `dist/`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ChannelProvider } from '../admin/types.js';

export type LiveScenarioStatus = 'PASS' | 'FAIL' | 'NOT_READY' | 'FROZEN';

export interface LiveAcceptanceScenarioResult {
  readonly id: string;
  readonly status: LiveScenarioStatus;
  readonly clientVersions?: Readonly<Record<string, string>> | undefined;
  readonly detail?: string | undefined;
}

export type VkPhoneServerVerificationBasis =
  | 'SIGN_ONLY_FOR_VERIFIED'
  | 'SERVER_API_REQUIRED'
  | 'UNVERIFIED_POSSIBLE_BLOCKED';

export type VkCrossChannelPolicyVerdict = 'PLATFORM_UNRESTRICTED' | 'CUSTOMER_CONSENT';

export interface VkPhoneDiagnosticEntry {
  readonly platform: 'iOS' | 'Android' | 'Web' | 'm.vk.ru';
  readonly clientVersion: string;
  readonly fieldShapes: Readonly<Record<string, string>>;
}

export interface LiveAcceptanceReport {
  readonly schemaVersion: 1;
  readonly provider: ChannelProvider;
  readonly connectionId: string;
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly gitSha: string;
  readonly q18_2_texts_digest: string;
  readonly q18_3_policy_digest: string;
  readonly russianTrustedCaVerified: boolean;
  readonly participantRef: string;
  readonly authorizationRef: string;
  readonly scenarios: readonly LiveAcceptanceScenarioResult[];
  readonly notReadyBoundaries: readonly string[];
  readonly vkProofAutoEnable: false;
  readonly vkDirectSendProbe?: {
    readonly outcome: 'SENT' | 'FAILED' | 'UNKNOWN';
    readonly idempotentReplayMatched: boolean;
  } | undefined;
  readonly vkPhoneDiagnostic?: {
    readonly entries: readonly VkPhoneDiagnosticEntry[];
    readonly negativeTestUnverifiedPhone: string;
    readonly vkPhoneServerVerificationBasis: VkPhoneServerVerificationBasis;
    readonly vkCrossChannelPolicyVerdict: VkCrossChannelPolicyVerdict;
  } | undefined;
}

export type ReportScrubberErrorCode =
  | 'REPORT_CONTAINS_PHONE_E164'
  | 'REPORT_CONTAINS_BOT_TOKEN'
  | 'REPORT_CONTAINS_SIGNED_CDN_URL'
  | 'REPORT_CONTAINS_VCARD_OR_INIT_DATA'
  | 'REPORT_CONTAINS_FORBIDDEN_KEY'
  | 'REPORT_CONTAINS_SENSITIVE_VALUE'
  | 'REPORT_INVALID_RUN_ID';

export class ReportScrubberError extends Error {
  constructor(readonly reasonCode: ReportScrubberErrorCode) {
    super(`Live acceptance report rejected by scrubber: ${reasonCode}`);
    this.name = 'ReportScrubberError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const FORBIDDEN_KEYS = new Set([
  'accesstoken',
  'bottoken',
  'webhooksecret',
  'activewebhooksecrets',
  'appsecret',
  'confirmationtoken',
  'secret',
  'secrettoken',
  'vcfinfo',
  'rawvcfinfo',
  'initdata',
  'phone',
  'phonenumber',
  'e164',
  'rawbody',
  'password',
  'authorization',
  'address',
  'fullname',
]);

const E164_IN_TEXT = /(?:^|[^0-9A-Za-z_])(?:\+[1-9][0-9]{9,14}|tel:\+[1-9][0-9]{9,14})(?:$|[^0-9A-Za-z_])/u;
const RU_MOBILE_11_IN_TEXT = /(?:^|[^0-9A-Za-z_-])[78]9[0-9]{9}(?:$|[^0-9A-Za-z_-])/u;
const FORMATTED_PHONE_IN_TEXT =
  /(?:^|[^0-9A-Za-z_-])(?:\+?7|8)(?:[\s-]+\(?[0-9]{3}\)?|\([0-9]{3}\))[\s-]*[0-9]{3}[\s-]*[0-9]{2}[\s-]*[0-9]{2}(?:$|[^0-9A-Za-z_-])/u;
const TOKEN_PATTERNS: readonly RegExp[] = Object.freeze([
  /\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b/u,
  /\bvk1\.[A-Za-z0-9_-]{20,}/u,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\btma_[A-Za-z0-9_-]{12,}/u,
]);
const SIGNED_CDN_URL_PATTERN = /https?:\/\/[^\s"'`]+(?:[?&](?:X-Amz-Signature|Signature|sig|token|access_token|secret|auth)=)/iu;
const VCARD_OR_INIT_DATA_PATTERN = /BEGIN:VCARD|query_id=.*&auth_date=.*&hash=|(?:^|[?&\s])auth_date=[^&\s]+.*&hash=[0-9a-f]{64}/iu;

const FIELD_SHAPE_TYPE_NAMES = new Set(['string', 'boolean', 'number', 'object', 'undefined', 'null', 'absent']);

function inspectValue(value: unknown, sensitiveValues: readonly string[], parentKey?: string): void {
  if (typeof value === 'string') {
    if (
      E164_IN_TEXT.test(value)
      || RU_MOBILE_11_IN_TEXT.test(value)
      || FORMATTED_PHONE_IN_TEXT.test(value)
    ) {
      throw new ReportScrubberError('REPORT_CONTAINS_PHONE_E164');
    }
    for (const pattern of TOKEN_PATTERNS) {
      if (pattern.test(value)) {
        throw new ReportScrubberError('REPORT_CONTAINS_BOT_TOKEN');
      }
    }
    if (SIGNED_CDN_URL_PATTERN.test(value)) {
      throw new ReportScrubberError('REPORT_CONTAINS_SIGNED_CDN_URL');
    }
    if (VCARD_OR_INIT_DATA_PATTERN.test(value)) {
      throw new ReportScrubberError('REPORT_CONTAINS_VCARD_OR_INIT_DATA');
    }
    for (const secret of sensitiveValues) {
      if (secret.length >= 4 && value.includes(secret)) {
        throw new ReportScrubberError('REPORT_CONTAINS_SENSITIVE_VALUE');
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      inspectValue(item, sensitiveValues, parentKey);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const isAllowedFieldShapeDescriptor =
        parentKey === 'fieldShapes'
        && typeof entry === 'string'
        && FIELD_SHAPE_TYPE_NAMES.has(entry);
      const normalizedKey = key.toLowerCase().replace(/[_-]/gu, '');
      if (!isAllowedFieldShapeDescriptor && FORBIDDEN_KEYS.has(normalizedKey)) {
        throw new ReportScrubberError('REPORT_CONTAINS_FORBIDDEN_KEY');
      }
      inspectValue(entry, sensitiveValues, key);
    }
  }
}

/**
 * Проверяет отчёт до записи на диск/в S3: при любом обнаружении телефона E.164,
 * токена, секрета, подписанного CDN URL, `vcf_info` или запрещённых ПД-ключей
 * отказывает fail-closed до материализации артефакта.
 */
export function assertNoSensitiveReportData(
  report: unknown,
  sensitiveValues: readonly string[] = [],
): void {
  inspectValue(report, sensitiveValues);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function serializeAndHashReport(
  report: LiveAcceptanceReport,
  sensitiveValues: readonly string[] = [],
): { readonly json: string; readonly reportChecksum: string; readonly byteLength: number } {
  assertNoSensitiveReportData(report, sensitiveValues);
  const json = canonicalJson(report);
  const buf = Buffer.from(json, 'utf8');
  const reportChecksum = createHash('sha256').update(buf).digest('hex');
  return { json, reportChecksum, byteLength: buf.byteLength };
}

export interface StoredLiveAcceptanceReport {
  readonly reportRef: string;
  readonly reportChecksum: string;
  readonly byteLength: number;
}

export interface ReportStorePort {
  writeReport(
    runId: string,
    report: LiveAcceptanceReport,
    options?: { readonly sensitiveValues?: readonly string[] | undefined },
  ): Promise<StoredLiveAcceptanceReport>;
}

/**
 * Локальное неизменяемое хранилище отчётов (`flag: 'wx'` — запрет перезаписи).
 */
export function createLocalReportStore(baseDir: string): ReportStorePort {
  const rootDir = resolve(baseDir);
  return {
    async writeReport(runId, report, options) {
      if (!UUID_RE.test(runId)) {
        throw new ReportScrubberError('REPORT_INVALID_RUN_ID');
      }
      const normalizedRunId = runId.toLowerCase();
      const { json, reportChecksum, byteLength } = serializeAndHashReport(report, options?.sensitiveValues);
      await mkdir(rootDir, { recursive: true });
      const fileName = `${normalizedRunId}.json`;
      const targetPath = resolve(rootDir, fileName);
      const tempPath = resolve(rootDir, `.${normalizedRunId}.${randomUUID()}.tmp`);
      try {
        const handle = await open(tempPath, 'wx', 0o600);
        try {
          await handle.writeFile(json, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await link(tempPath, targetPath);
        } catch (error) {
          const err = error as NodeJS.ErrnoException;
          if (err.code !== 'EEXIST') {
            throw error;
          }
          const existingBytes = await readFile(targetPath);
          const existingChecksum = createHash('sha256').update(existingBytes).digest('hex');
          if (existingChecksum !== reportChecksum) {
            throw error;
          }
        }
      } finally {
        await unlink(tempPath).catch(() => undefined);
      }
      return Object.freeze({
        reportRef: `report/${fileName}`,
        reportChecksum,
        byteLength,
      });
    },
  };
}

export interface ReportS3PutPort {
  putImmutableJson(bucket: string, key: string, jsonUtf8: string): Promise<void>;
}

/**
 * S3-адаптер неизменяемых отчётов (`reportRef <= 200` символов, SHA-256 `reportChecksum`).
 */
export function createS3ReportStore(
  client: ReportS3PutPort,
  bucket: string,
  keyPrefix = 'p07-live-reports',
): ReportStorePort {
  const cleanPrefix = keyPrefix.replace(/^\/+|\/+$/gu, '');
  return {
    async writeReport(runId, report, options) {
      if (!UUID_RE.test(runId)) {
        throw new ReportScrubberError('REPORT_INVALID_RUN_ID');
      }
      const normalizedRunId = runId.toLowerCase();
      const { json, reportChecksum, byteLength } = serializeAndHashReport(report, options?.sensitiveValues);
      const key = cleanPrefix.length > 0 ? `${cleanPrefix}/${normalizedRunId}.json` : `${normalizedRunId}.json`;
      const reportRef = `s3://${bucket}/${key}`;
      if (reportRef.length > 200) {
        throw new Error('reportRef exceeds 200 characters');
      }
      await client.putImmutableJson(bucket, key, json);
      return Object.freeze({
        reportRef,
        reportChecksum,
        byteLength,
      });
    },
  };
}
