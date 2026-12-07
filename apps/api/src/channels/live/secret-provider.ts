/**
 * P07-MAX-LIVE · Боевой `ConnectionSecretProviderPort` для строчных `secretRef`
 * (`env:...`, `file:...`), нулевого хранения секретов в БД и расчёта/проверки
 * `configurationDigest` (docs/P07-MAX-LIVE-CONTRACT.md §1.1, §1.3, LIVE-P2-1).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import type { ChannelEnvironment } from '../admin/types.js';
import type { ConnectionSecretMaterial, P07Provider } from '../shared/ports.js';

export const SECRET_REF_PATTERN = /^[a-z0-9][a-z0-9._:/-]{2,159}$/;
const ENV_NAME_SUFFIX = /^[a-z][a-z0-9_]*$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_SECRET_FILE_BYTES = 65_536;

export type ConnectionSecretErrorCode =
  | 'INVALID_SECRET_REF'
  | 'SECRET_REF_UNSUPPORTED'
  | 'SECRET_MISSING'
  | 'SECRET_FILE_UNSAFE'
  | 'SECRET_MALFORMED'
  | 'CONFIGURATION_DIGEST_INVALID';

export class ConnectionSecretError extends Error {
  constructor(readonly code: ConnectionSecretErrorCode) {
    super(`Connection secret error: ${code}`);
    this.name = 'ConnectionSecretError';
  }
}

export function isValidSecretRef(secretRef: string): boolean {
  return SECRET_REF_PATTERN.test(secretRef);
}

export function assertValidSecretRef(secretRef: string): string {
  if (!SECRET_REF_PATTERN.test(secretRef)) {
    throw new ConnectionSecretError('INVALID_SECRET_REF');
  }
  return secretRef;
}

export interface ConnectionSecretResolveInput {
  readonly connectionId: string;
  readonly provider: P07Provider;
  readonly environment: ChannelEnvironment;
  readonly secretRef: string;
}

export interface ConnectionSecretProviderPort {
  resolve(input: ConnectionSecretResolveInput): Promise<ConnectionSecretMaterial>;
  resolveSync?: ((input: ConnectionSecretResolveInput) => ConnectionSecretMaterial) | undefined;
}

export interface ConnectionSecretProviderOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly readSecretFile?: ((filePath: string) => Promise<string>) | undefined;
  readonly readSecretFileSync?: ((filePath: string) => string) | undefined;
  readonly maxFileBytes?: number | undefined;
}

function assertSafeFilePath(rawPath: string): string {
  if (rawPath.length === 0 || rawPath.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(rawPath)) {
    throw new ConnectionSecretError('SECRET_FILE_UNSAFE');
  }
  return rawPath;
}

async function defaultReadSecretFile(filePath: string, maxFileBytes: number): Promise<string> {
  const safePath = assertSafeFilePath(filePath);
  const stat = await lstat(safePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxFileBytes) {
    throw new ConnectionSecretError('SECRET_FILE_UNSAFE');
  }
  return readFile(safePath, 'utf8');
}

function defaultReadSecretFileSync(filePath: string, maxFileBytes: number): string {
  const safePath = assertSafeFilePath(filePath);
  const stat = lstatSync(safePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxFileBytes) {
    throw new ConnectionSecretError('SECRET_FILE_UNSAFE');
  }
  return readFileSync(safePath, 'utf8');
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function extractWebhookSecrets(obj: Record<string, unknown>): readonly string[] {
  const rawList = obj['activeWebhookSecrets'];
  const list: string[] = [];
  if (rawList !== undefined) {
    if (!Array.isArray(rawList)) {
      throw new ConnectionSecretError('SECRET_MALFORMED');
    }
    for (const item of rawList) {
      if (typeof item !== 'string' || item.length === 0) {
        throw new ConnectionSecretError('SECRET_MALFORMED');
      }
      if (!list.includes(item)) {
        list.push(item);
      }
    }
  }
  const single = obj['webhookSecret'];
  if (single !== undefined) {
    if (typeof single !== 'string' || single.length === 0) {
      throw new ConnectionSecretError('SECRET_MALFORMED');
    }
    if (!list.includes(single)) {
      list.push(single);
    }
  }
  if (list.length === 0) {
    throw new ConnectionSecretError('SECRET_MALFORMED');
  }
  return Object.freeze(list);
}

function parseMaterialPayload(rawUtf8: string, input: ConnectionSecretResolveInput): ConnectionSecretMaterial {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawUtf8);
  } catch {
    throw new ConnectionSecretError('SECRET_MALFORMED');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConnectionSecretError('SECRET_MALFORMED');
  }
  const obj = parsed as Record<string, unknown>;
  const activeWebhookSecrets = extractWebhookSecrets(obj);
  const forceLocalOnly = typeof obj['forceLocalOnly'] === 'boolean' ? obj['forceLocalOnly'] : undefined;

  switch (input.provider) {
    case 'MAX': {
      const accessToken = nonEmptyString(obj['accessToken']);
      if (!accessToken) {
        throw new ConnectionSecretError('SECRET_MALFORMED');
      }
      return Object.freeze({
        connectionId: input.connectionId.toLowerCase(),
        provider: input.provider,
        environment: input.environment,
        activeWebhookSecrets,
        accessToken,
        ...(forceLocalOnly !== undefined ? { forceLocalOnly } : {}),
      });
    }
    case 'VK': {
      const groupId = nonEmptyString(obj['groupId']);
      const confirmationToken = nonEmptyString(obj['confirmationToken']);
      const accessToken = nonEmptyString(obj['accessToken']);
      const appSecret = nonEmptyString(obj['appSecret']);
      if (!groupId || !confirmationToken || !accessToken) {
        throw new ConnectionSecretError('SECRET_MALFORMED');
      }
      return Object.freeze({
        connectionId: input.connectionId.toLowerCase(),
        provider: input.provider,
        environment: input.environment,
        activeWebhookSecrets,
        groupId,
        confirmationToken,
        accessToken,
        ...(appSecret !== undefined ? { appSecret } : {}),
        ...(forceLocalOnly !== undefined ? { forceLocalOnly } : {}),
      });
    }
    case 'TG': {
      const botToken = nonEmptyString(obj['botToken']);
      if (!botToken) {
        throw new ConnectionSecretError('SECRET_MALFORMED');
      }
      return Object.freeze({
        connectionId: input.connectionId.toLowerCase(),
        provider: input.provider,
        environment: input.environment,
        activeWebhookSecrets,
        botToken,
        ...(forceLocalOnly !== undefined ? { forceLocalOnly } : {}),
      });
    }
  }
}

function resolveEnvKey(secretRef: string): string {
  const suffix = secretRef.slice(4);
  if (!ENV_NAME_SUFFIX.test(suffix)) {
    throw new ConnectionSecretError('INVALID_SECRET_REF');
  }
  return suffix.toUpperCase();
}

/**
 * Создаёт `ConnectionSecretProviderPort`, читающий материал секретов
 * исключительно из внешнего окружения (`env:...` -> `.toUpperCase()`)
 * или файлов секретов (`file:...`), никогда из БД.
 */
export function createConnectionSecretProvider(
  options?: ConnectionSecretProviderOptions,
): ConnectionSecretProviderPort {
  const env = options?.env ?? process.env;
  const maxBytes = options?.maxFileBytes ?? DEFAULT_MAX_SECRET_FILE_BYTES;
  const readSecret = options?.readSecretFile ?? ((filePath: string) => defaultReadSecretFile(filePath, maxBytes));

  return {
    async resolve(input: ConnectionSecretResolveInput): Promise<ConnectionSecretMaterial> {
      const ref = assertValidSecretRef(input.secretRef);
      if (ref.startsWith('env:')) {
        const envKey = resolveEnvKey(ref);
        const raw = env[envKey];
        if (!raw || raw.trim().length === 0) {
          throw new ConnectionSecretError('SECRET_MISSING');
        }
        return parseMaterialPayload(raw, input);
      }
      if (ref.startsWith('file:')) {
        const filePath = assertSafeFilePath(ref.slice(5));
        let raw: string;
        try {
          raw = await readSecret(filePath);
        } catch (error) {
          if (error instanceof ConnectionSecretError) {
            throw error;
          }
          throw new ConnectionSecretError('SECRET_MISSING');
        }
        if (raw.trim().length === 0) {
          throw new ConnectionSecretError('SECRET_MISSING');
        }
        return parseMaterialPayload(raw, input);
      }
      throw new ConnectionSecretError('SECRET_REF_UNSUPPORTED');
    },
    resolveSync: (options?.readSecretFile === undefined || options.readSecretFileSync !== undefined)
      ? (input: ConnectionSecretResolveInput): ConnectionSecretMaterial =>
          resolveConnectionSecretMaterialSync(input, {
            env,
            readSecretFileSync: options?.readSecretFileSync,
            maxFileBytes: maxBytes,
          })
      : undefined,
  };
}

/**
 * Синхронное разрешение `secretRef` (`env:...` / `file:...`) при старте NestJS-модуля
 * (`createMaxTCompositionModule`), без сохранения секретов в БД или логах.
 */
export function resolveConnectionSecretMaterialSync(
  input: ConnectionSecretResolveInput,
  options?: Pick<ConnectionSecretProviderOptions, 'env' | 'readSecretFileSync' | 'maxFileBytes'>,
): ConnectionSecretMaterial {
  const env = options?.env ?? process.env;
  const maxBytes = options?.maxFileBytes ?? DEFAULT_MAX_SECRET_FILE_BYTES;
  const readSecret = options?.readSecretFileSync ?? ((filePath: string) => defaultReadSecretFileSync(filePath, maxBytes));
  const ref = assertValidSecretRef(input.secretRef);

  if (ref.startsWith('env:')) {
    const envKey = resolveEnvKey(ref);
    const raw = env[envKey];
    if (!raw || raw.trim().length === 0) {
      throw new ConnectionSecretError('SECRET_MISSING');
    }
    return parseMaterialPayload(raw, input);
  }
  if (ref.startsWith('file:')) {
    const filePath = assertSafeFilePath(ref.slice(5));
    let raw: string;
    try {
      raw = readSecret(filePath);
    } catch (error) {
      if (error instanceof ConnectionSecretError) {
        throw error;
      }
      throw new ConnectionSecretError('SECRET_MISSING');
    }
    if (raw.trim().length === 0) {
      throw new ConnectionSecretError('SECRET_MISSING');
    }
    return parseMaterialPayload(raw, input);
  }
  throw new ConnectionSecretError('SECRET_REF_UNSUPPORTED');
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

/**
 * Необратимый SHA-256 отпечаток материала секретов: изменение токена или
 * webhook-секрета за тем же `secretRef` изменяет `configurationDigest`.
 */
export function computeSecretMaterialFingerprint(material: ConnectionSecretMaterial): string {
  const hashField = (name: string, val: string | undefined): string | null =>
    val === undefined ? null : createHash('sha256').update(`p07/secret/${name}:`, 'utf8').update(val, 'utf8').digest('hex');

  const payload = {
    schemaVersion: 1,
    provider: material.provider,
    environment: material.environment,
    webhookSecretDigests: material.activeWebhookSecrets.map((s) =>
      createHash('sha256').update('p07/secret/webhook:', 'utf8').update(s, 'utf8').digest('hex'),
    ),
    accessTokenDigest: hashField('accessToken', material.accessToken),
    botTokenDigest: hashField('botToken', material.botToken),
    groupIdDigest: hashField('groupId', material.groupId),
    confirmationTokenDigest: hashField('confirmationToken', material.confirmationToken),
    appSecretDigest: hashField('appSecret', material.appSecret),
    forceLocalOnly: material.forceLocalOnly === true,
  };
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

export interface ChannelConfigurationDigestInput {
  readonly connectionId: string;
  readonly provider: P07Provider;
  readonly environment: ChannelEnvironment;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly secretRef: string;
  readonly secretFingerprint: string;
  readonly webPublicOrigin?: string | undefined;
  readonly miniappOrigin?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
}

/**
 * Вычисляет 64-символьный hex SHA-256 `configurationDigest` по каноническому
 * описанию конфигурации подключения и отпечатку материала секретов.
 */
export function computeConfigurationDigest(input: ChannelConfigurationDigestInput): string {
  assertValidSecretRef(input.secretRef);
  if (!HEX64.test(input.secretFingerprint)) {
    throw new ConnectionSecretError('CONFIGURATION_DIGEST_INVALID');
  }
  const canonical = canonicalJson({
    schemaVersion: 1,
    connectionId: input.connectionId.toLowerCase(),
    provider: input.provider,
    environment: input.environment,
    credentialKeyVersion: input.credentialKeyVersion,
    protocolRef: input.protocolRef,
    secretRef: input.secretRef,
    secretFingerprint: input.secretFingerprint,
    webPublicOrigin: input.webPublicOrigin ?? null,
    miniappOrigin: input.miniappOrigin ?? null,
    apiBaseUrl: input.apiBaseUrl ?? null,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Постоянная по времени сверка `configurationDigest`. */
export function verifyConfigurationDigest(
  expectedDigest: string,
  input: ChannelConfigurationDigestInput,
): boolean {
  if (!HEX64.test(expectedDigest)) {
    return false;
  }
  const actual = computeConfigurationDigest(input);
  return timingSafeEqual(Buffer.from(expectedDigest, 'hex'), Buffer.from(actual, 'hex'));
}
