/**
 * P07-VK · NestJS-модуль `VkChannelModule` (регистрация двух `RouteFamilyPolicy`
 * под `boundedJson`: `/channels/vk/callback` и `/api/v1/channels/vk/miniapp/files`)
 * и сборщик композиции `T` (`createVkTCompositionModule`)
 * (docs/P07-VK-CONTRACT.md §1, §2.1, §8.4; `bootstrap/t-main.ts`).
 */
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Inject, Module, Optional, type DynamicModule, type OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import type { ClientFileLedgerPort, ClientFileStoragePort } from '../../files/client-files/types.js';
import { createHistoryAudit } from '../../history/access/audit.js';
import type { RevocationJournalPort } from '../../history/revocation/port.js';
import { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../../requests/crypto/keyring.js';
import {
  registerRouteFamilyPolicy,
  unregisterRouteFamilyPolicy,
  type RouteFamilyPolicy,
} from '../../runtime/route-family.js';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import {
  SECRET_REF_PATTERN,
  resolveConnectionSecretMaterialSync,
  type ConnectionSecretProviderPort,
} from '../live/secret-provider.js';
import { createChannelInlineCipher } from '../shared/inline-cipher.js';
import { createPgUiActionStore } from '../shared/living-card-runner.js';
import type { ConnectionSecretMaterial, VerifiedEvent } from '../shared/ports.js';
import { VkChannelAdapter } from './vk.adapter.js';
import { VkBotApiClient, type VkFetchLike } from './vk.client.js';
import {
  VK_WEBHOOK_HTTP_DEPS,
  VkWebhookController,
  type VkEventHandleOptions,
  type VkResolvedConnection,
  type VkWebhookHttpDeps,
} from './vk.http.js';
import { VkInboxRepository, withTx } from './vk.inbox.js';
import { VkLivingCardService } from './vk.living-card.js';
import {
  VK_MINIAPP_FILES_DEPS,
  VkMiniAppFilesController,
  type VkMiniAppFilesDeps,
  type VkMiniAppResolvedConnection,
} from './vk.miniapp-files.js';
import {
  VK_API_VERSION,
  VK_PROVIDER,
  VK_WEBHOOK_BODY_LIMIT_BYTES,
  type VkConnectionConfig,
  type VkEnvelopeMetadata,
} from './vk.types.js';

const CACHE_NO_STORE = 'no-store, no-cache, max-age=0, must-revalidate';

function createVkCallbackTextPolicy(prefix: string, bodyLimit: number): RouteFamilyPolicy {
  return Object.freeze({
    prefix,
    bodyLimit,
    rawBody: true,
    decorate(res: { setHeader(name: string, value: string): void }) {
      res.setHeader('Cache-Control', CACHE_NO_STORE);
      res.setHeader('Pragma', 'no-cache');
    },
    problem(
      status: number,
      res: { setHeader(name: string, value: string): void; end(body?: string): void; statusCode: number },
    ) {
      res.setHeader('Cache-Control', CACHE_NO_STORE);
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.statusCode = status;
      res.end(status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST');
    },
  });
}

function createVkMiniAppJsonPolicy(prefix: string, bodyLimit: number): RouteFamilyPolicy {
  return Object.freeze({
    prefix,
    bodyLimit,
    rawBody: false,
    decorate(res: { setHeader(name: string, value: string): void }) {
      res.setHeader('Cache-Control', CACHE_NO_STORE);
      res.setHeader('Pragma', 'no-cache');
    },
    problem(
      status: number,
      res: { setHeader(name: string, value: string): void; end(body?: string): void; statusCode: number },
    ) {
      res.setHeader('Cache-Control', CACHE_NO_STORE);
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.statusCode = status;
      res.end(JSON.stringify({ ok: false, code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST' }));
    },
  });
}

export const VK_ROUTE_FAMILY_POLICIES: readonly RouteFamilyPolicy[] = Object.freeze([
  createVkCallbackTextPolicy('/channels/vk/callback', VK_WEBHOOK_BODY_LIMIT_BYTES),
  createVkMiniAppJsonPolicy('/api/v1/channels/vk/miniapp/files', 16_384),
]);

export const VK_CONVERSATION_DRAIN = Symbol('VK_CONVERSATION_DRAIN');
export const VK_CHANNEL_ADAPTERS = Symbol('VK_CHANNEL_ADAPTERS');
export const VK_CHANNEL_ADAPTER = Symbol('VK_CHANNEL_ADAPTER');

export interface VkChannelModuleDeps {
  readonly webhook: VkWebhookHttpDeps;
  readonly miniAppFiles: VkMiniAppFilesDeps;
  readonly drain?: (() => Promise<void>) | undefined;
  readonly adapters?: ReadonlyMap<string, VkChannelAdapter> | undefined;
}

const activeModuleInstances = new Set<VkChannelModule>();

@Module({})
export class VkChannelModule implements OnModuleDestroy {
  constructor(
    @Optional() @Inject(VK_CONVERSATION_DRAIN)
    private readonly drain?: (() => Promise<void>) | undefined,
  ) {
    activeModuleInstances.add(this);
  }

  static register(deps: VkChannelModuleDeps): DynamicModule {
    for (const policy of VK_ROUTE_FAMILY_POLICIES) {
      registerRouteFamilyPolicy(policy);
    }
    const adapters: ReadonlyMap<string, VkChannelAdapter> = deps.adapters ?? new Map<string, VkChannelAdapter>();
    const defaultAdapter: VkChannelAdapter | null = adapters.values().next().value ?? null;
    return {
      module: VkChannelModule,
      controllers: [VkWebhookController, VkMiniAppFilesController],
      providers: [
        { provide: VK_WEBHOOK_HTTP_DEPS, useValue: deps.webhook },
        { provide: VK_MINIAPP_FILES_DEPS, useValue: deps.miniAppFiles },
        { provide: VK_CONVERSATION_DRAIN, useValue: deps.drain ?? (() => Promise.resolve()) },
        { provide: VK_CHANNEL_ADAPTERS, useValue: adapters },
        { provide: VK_CHANNEL_ADAPTER, useValue: defaultAdapter },
      ],
      exports: [
        VK_CHANNEL_ADAPTERS,
        VK_CHANNEL_ADAPTER,
        VK_WEBHOOK_HTTP_DEPS,
        VK_MINIAPP_FILES_DEPS,
        VK_CONVERSATION_DRAIN,
      ],
    };
  }

  static unregister(): void {
    activeModuleInstances.clear();
    for (const policy of VK_ROUTE_FAMILY_POLICIES) {
      unregisterRouteFamilyPolicy(policy.prefix);
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.drain?.();
    } finally {
      activeModuleInstances.delete(this);
      if (activeModuleInstances.size === 0) {
        VkChannelModule.unregister();
      }
    }
  }
}

export interface VkConfiguredConnectionSpec {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly groupId?: string | undefined;
  readonly webhookSecret?: string | undefined;
  readonly activeWebhookSecrets?: readonly string[] | undefined;
  readonly confirmationToken?: string | undefined;
  readonly accessToken?: string | undefined;
  readonly expectedAppId?: string | undefined;
  readonly appSecret?: string | undefined;
  readonly webPublicOrigin?: string | undefined;
  readonly miniappOrigin?: string | undefined;
  readonly secretRef?: string | undefined;
  readonly vkContactProofEnabled?: boolean | undefined;
  readonly vkPhoneVerifiedField?: 'is_verified' | 'isValid' | undefined;
}

export interface VkOfferPorts {
  readonly revocationGate: RevocationRuntimeGate;
  readonly revocationJournal?: RevocationJournalPort | undefined;
  readonly clientFileLedger: ClientFileLedgerPort;
}

export interface VkTCompositionInput {
  readonly pool: Pick<Pool, 'connect'>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly logger: SafeLogger;
  readonly offerPorts?: VkOfferPorts | undefined;
  readonly secretProvider?: ConnectionSecretProviderPort | undefined;
  readonly transport?: VkFetchLike | undefined;
  readonly overrides?: {
    readonly client?: VkBotApiClient | undefined;
    readonly keyring?: KeyringConfig | undefined;
    readonly storage?: ClientFileStoragePort | undefined;
    readonly fStorageReader?: ((bucket: string, key: string) => Promise<Buffer>) | undefined;
    readonly connections?: readonly VkConfiguredConnectionSpec[] | undefined;
    readonly now?: (() => Date) | undefined;
  } | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DECIMAL_GROUP_ID = /^[1-9][0-9]*$/u;

function parseVkConnectionsFromEnv(env: NodeJS.ProcessEnv): readonly VkConfiguredConnectionSpec[] {
  const raw = env['FIXLEVELUP_VK_CONNECTIONS_JSON'];
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid FIXLEVELUP_VK_CONNECTIONS_JSON: expected array');
  }
  return parsed.map((entry, idx) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}]`);
    }
    const obj = entry as Record<string, unknown>;
    const connectionId = obj['connectionId'];
    const environment = obj['environment'];
    const groupId = obj['groupId'];
    const confirmationToken = obj['confirmationToken'];
    const accessToken = obj['accessToken'];
    const webhookSecret = obj['webhookSecret'];
    const rawActiveSecrets = obj['activeWebhookSecrets'];
    const expectedAppId = obj['expectedAppId'];
    const appSecret = obj['appSecret'];
    const webPublicOrigin = obj['webPublicOrigin'];
    const miniappOrigin = obj['miniappOrigin'];
    const secretRef = obj['secretRef'];
    const vkContactProofEnabled = obj['vkContactProofEnabled'];
    const vkPhoneVerifiedField = obj['vkPhoneVerifiedField'];

    if (
      typeof connectionId !== 'string' || !UUID_RE.test(connectionId)
      || (environment !== 'SYNTHETIC' && environment !== 'LIVE')
    ) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}] fields`);
    }

    if (secretRef !== undefined && (typeof secretRef !== 'string' || !SECRET_REF_PATTERN.test(secretRef.trim()))) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].secretRef`);
    }
    const normalizedSecretRef = typeof secretRef === 'string' ? secretRef.trim() : undefined;

    if (groupId !== undefined && (typeof groupId !== 'string' || !DECIMAL_GROUP_ID.test(groupId))) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].groupId`);
    }
    if (confirmationToken !== undefined && (typeof confirmationToken !== 'string' || confirmationToken.length < 1)) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].confirmationToken`);
    }
    if (accessToken !== undefined && (typeof accessToken !== 'string' || accessToken.length < 1)) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].accessToken`);
    }
    if (webhookSecret !== undefined && (typeof webhookSecret !== 'string' || webhookSecret.length < 1)) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].webhookSecret`);
    }

    const secrets: string[] = [];
    if (typeof webhookSecret === 'string' && webhookSecret.length > 0) {
      secrets.push(webhookSecret);
    }
    if (rawActiveSecrets !== undefined) {
      if (
        !Array.isArray(rawActiveSecrets)
        || rawActiveSecrets.length < 1
        || rawActiveSecrets.some((s) => typeof s !== 'string' || s.length < 1)
      ) {
        throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].activeWebhookSecrets`);
      }
      for (const s of rawActiveSecrets as string[]) {
        if (!secrets.includes(s)) {
          secrets.push(s);
        }
      }
    }

    const hasInlineCredentials = (
      typeof groupId === 'string'
      && typeof confirmationToken === 'string'
      && typeof accessToken === 'string'
      && secrets.length > 0
    );
    if (normalizedSecretRef === undefined && !hasInlineCredentials) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}]: missing secretRef or credentials`);
    }
    if (expectedAppId !== undefined && (typeof expectedAppId !== 'string' || !DECIMAL_GROUP_ID.test(expectedAppId))) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].expectedAppId`);
    }
    if (appSecret !== undefined && (typeof appSecret !== 'string' || appSecret.length < 1)) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].appSecret`);
    }
    if (
      vkPhoneVerifiedField !== undefined
      && vkPhoneVerifiedField !== 'is_verified'
      && vkPhoneVerifiedField !== 'isValid'
    ) {
      throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}].vkPhoneVerifiedField`);
    }

    return {
      connectionId: connectionId.toLowerCase(),
      environment,
      ...(typeof groupId === 'string' ? { groupId } : {}),
      ...(secrets.length > 0 ? { activeWebhookSecrets: secrets } : {}),
      ...(typeof confirmationToken === 'string' ? { confirmationToken } : {}),
      ...(typeof accessToken === 'string' ? { accessToken } : {}),
      ...(typeof expectedAppId === 'string' ? { expectedAppId } : {}),
      ...(typeof appSecret === 'string' ? { appSecret } : {}),
      ...(typeof webPublicOrigin === 'string' && webPublicOrigin.length > 0 ? { webPublicOrigin } : {}),
      ...(typeof miniappOrigin === 'string' && miniappOrigin.length > 0 ? { miniappOrigin } : {}),
      ...(normalizedSecretRef !== undefined ? { secretRef: normalizedSecretRef } : {}),
      ...(typeof vkContactProofEnabled === 'boolean' ? { vkContactProofEnabled } : {}),
      ...(vkPhoneVerifiedField !== undefined ? { vkPhoneVerifiedField } : {}),
    };
  });
}

function parseVkKeyringFromEnv(env: NodeJS.ProcessEnv): KeyringConfig {
  const raw = env['FIXLEVELUP_VK_KEYRING_JSON'];
  if (!raw || raw.trim().length === 0) {
    throw new Error('FIXLEVELUP_VK_KEYRING_JSON is required when VK connections are configured');
  }
  const spec = JSON.parse(raw) as Parameters<typeof loadKeyring>[0];
  return loadKeyring(spec);
}

function parseChannelEnvironmentEnv(env: NodeJS.ProcessEnv): 'SYNTHETIC' | 'LIVE' | null {
  const raw = env['FIXLEVELUP_CHANNEL_ENVIRONMENT']?.trim();
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  if (raw === 'SYNTHETIC' || raw === 'LIVE') {
    return raw;
  }
  throw new Error('Invalid FIXLEVELUP_CHANNEL_ENVIRONMENT: expected SYNTHETIC or LIVE');
}

function unavailableStorage(): ClientFileStoragePort {
  return {
    putObject: () => Promise.reject(new Error('VK client file storage is not configured')),
    getObject: () => Promise.reject(new Error('VK client file storage is not configured')),
    deleteObject: () => Promise.reject(new Error('VK client file storage is not configured')),
    objectExists: () => Promise.resolve(false),
  };
}

function unavailableLedger(): ClientFileLedgerPort {
  return {
    currentHead: () => Promise.reject(new Error('VK client file ledger is not configured')),
    appendDeletionEvent: () => Promise.reject(new Error('VK client file ledger is not configured')),
    verifyLineage: () => Promise.reject(new Error('VK client file ledger is not configured')),
    readDeletionEvents: () => Promise.reject(new Error('VK client file ledger is not configured')),
  };
}

function createS3ClientFileStorageFromEnv(
  env: NodeJS.ProcessEnv,
): { readonly storage: ClientFileStoragePort; readonly destroy: () => void } | null {
  const endpoint = env['FIXLEVELUP_VK_S3_ENDPOINT'] ?? env['S3_ENDPOINT'];
  const accessKeyId = env['FIXLEVELUP_VK_S3_ACCESS_KEY_ID'] ?? env['S3_ACCESS_KEY_ID'];
  const secretAccessKey = env['FIXLEVELUP_VK_S3_SECRET_ACCESS_KEY'] ?? env['S3_SECRET_ACCESS_KEY'];
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    return null;
  }
  const region = env['FIXLEVELUP_VK_S3_REGION'] ?? env['S3_REGION'] ?? 'ru-central1';
  const forcePathStyle = (env['FIXLEVELUP_VK_S3_FORCE_PATH_STYLE'] ?? 'true') !== 'false';
  const s3 = new S3Client({
    endpoint,
    region,
    forcePathStyle,
    credentials: { accessKeyId, secretAccessKey },
  });

  const storage: ClientFileStoragePort = {
    async putObject(bucket: string, key: string, bytes: Buffer): Promise<void> {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes }));
    },
    async getObject(bucket: string, key: string): Promise<Buffer> {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!res.Body) {
        throw new Error(`Empty S3 body for ${bucket}/${key}`);
      }
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    },
    async deleteObject(bucket: string, key: string): Promise<void> {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
    async objectExists(bucket: string, key: string): Promise<boolean> {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch {
        return false;
      }
    },
  };
  return {
    storage,
    destroy: () => {
      s3.destroy();
    },
  };
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function mergeVkInlineSecrets(spec: VkConfiguredConnectionSpec): ConnectionSecretMaterial | null {
  if (
    typeof spec.groupId !== 'string' || !DECIMAL_GROUP_ID.test(spec.groupId)
    || typeof spec.confirmationToken !== 'string' || spec.confirmationToken.length < 1
    || typeof spec.accessToken !== 'string' || spec.accessToken.length < 1
  ) {
    return null;
  }
  const secrets: string[] = [];
  if (spec.activeWebhookSecrets !== undefined) {
    for (const s of spec.activeWebhookSecrets) {
      if (s.length > 0 && !secrets.includes(s)) {
        secrets.push(s);
      }
    }
  }
  if (spec.webhookSecret !== undefined && spec.webhookSecret.length > 0 && !secrets.includes(spec.webhookSecret)) {
    secrets.unshift(spec.webhookSecret);
  }
  if (secrets.length === 0) {
    return null;
  }
  return Object.freeze({
    connectionId: spec.connectionId.toLowerCase(),
    provider: VK_PROVIDER,
    environment: spec.environment,
    activeWebhookSecrets: Object.freeze(secrets),
    groupId: spec.groupId,
    confirmationToken: spec.confirmationToken,
    accessToken: spec.accessToken,
    ...(spec.appSecret !== undefined ? { appSecret: spec.appSecret } : {}),
  });
}

function validateResolvedVkMaterial(
  spec: VkConfiguredConnectionSpec,
  resolved: ConnectionSecretMaterial,
): ConnectionSecretMaterial {
  if (resolved.groupId === undefined || !DECIMAL_GROUP_ID.test(resolved.groupId)) {
    throw new Error(`Invalid VK groupId for connection ${spec.connectionId}`);
  }
  return resolved;
}

function resolveVkSpecMaterialSync(
  spec: VkConfiguredConnectionSpec,
  env: NodeJS.ProcessEnv,
  secretProvider?: ConnectionSecretProviderPort,
): ConnectionSecretMaterial {
  if (spec.secretRef !== undefined) {
    const resolveInput = {
      connectionId: spec.connectionId.toLowerCase(),
      provider: VK_PROVIDER,
      environment: spec.environment,
      secretRef: spec.secretRef,
    } as const;
    let resolved: ConnectionSecretMaterial;
    if (secretProvider !== undefined) {
      if (secretProvider.resolveSync === undefined) {
        throw new Error(
          `Custom secretProvider for VK connection ${spec.connectionId} must implement resolveSync`,
        );
      }
      resolved = secretProvider.resolveSync(resolveInput);
    } else {
      resolved = resolveConnectionSecretMaterialSync(resolveInput, { env });
    }
    return validateResolvedVkMaterial(spec, resolved);
  }
  const inline = mergeVkInlineSecrets(spec);
  if (!inline) {
    throw new Error(`VK connection ${spec.connectionId} is missing secretRef or credentials`);
  }
  return inline;
}

async function resolveVkSpecMaterialAsync(
  spec: VkConfiguredConnectionSpec,
  env: NodeJS.ProcessEnv,
  secretProvider?: ConnectionSecretProviderPort,
): Promise<ConnectionSecretMaterial> {
  if (spec.secretRef !== undefined) {
    const resolved = secretProvider !== undefined
      ? await secretProvider.resolve({
          connectionId: spec.connectionId.toLowerCase(),
          provider: VK_PROVIDER,
          environment: spec.environment,
          secretRef: spec.secretRef,
        })
      : resolveConnectionSecretMaterialSync(
          {
            connectionId: spec.connectionId.toLowerCase(),
            provider: VK_PROVIDER,
            environment: spec.environment,
            secretRef: spec.secretRef,
          },
          { env },
        );
    return validateResolvedVkMaterial(spec, resolved);
  }
  const inline = mergeVkInlineSecrets(spec);
  if (!inline) {
    throw new Error(`VK connection ${spec.connectionId} is missing secretRef or credentials`);
  }
  return inline;
}

function buildVkConnectionConfig(
  spec: VkConfiguredConnectionSpec,
  material: ConnectionSecretMaterial,
  env: NodeJS.ProcessEnv,
): VkConnectionConfig {
  return {
    connectionId: material.connectionId.toLowerCase(),
    environment: spec.environment,
    groupId: material.groupId ?? spec.groupId,
    activeWebhookSecrets: material.activeWebhookSecrets,
    confirmationToken: material.confirmationToken ?? spec.confirmationToken ?? '',
    apiVersion: VK_API_VERSION,
    accessToken: material.accessToken ?? spec.accessToken ?? '',
    webPublicOrigin: nonEmptyTrimmed(spec.webPublicOrigin)
      ?? nonEmptyTrimmed(env['FIXLEVELUP_WEB_ORIGIN'])
      ?? 'https://fixlevelup.ru',
    miniappOrigin: nonEmptyTrimmed(spec.miniappOrigin)
      ?? nonEmptyTrimmed(env['FIXLEVELUP_MINIAPP_ORIGIN'])
      ?? 'https://app.fixlevelup.ru',
    expectedAppId: spec.expectedAppId,
    appSecret: material.appSecret ?? spec.appSecret,
    vkContactProofEnabled: spec.vkContactProofEnabled === true,
    vkPhoneVerifiedField: spec.vkPhoneVerifiedField,
  };
}

async function resolveVkConnectionGateState(
  pool: Pick<Pool, 'connect'>,
  spec: VkConfiguredConnectionSpec,
  env: NodeJS.ProcessEnv,
  secretProvider?: ConnectionSecretProviderPort,
): Promise<VkResolvedConnection | null> {
  const material = await resolveVkSpecMaterialAsync(spec, env, secretProvider);
  const config = buildVkConnectionConfig(spec, material, env);
  return withTx(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))`, [
      config.connectionId,
    ]);
    const { rows: [row] } = await client.query<{
      state: string;
      environment: string;
      maintenance: boolean | null;
      latest_secret_ref: string | null;
    }>(
      `SELECT cc.state,
              cc.environment,
              coalesce(ctl.maintenance, false) AS maintenance,
              (SELECT ccr.secret_ref
                 FROM foundation.channel_connection_revisions ccr
                WHERE ccr.connection_id = cc.id
                ORDER BY ccr.revision DESC
                LIMIT 1) AS latest_secret_ref
         FROM foundation.channel_connections cc
         LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
        WHERE cc.id = $1::uuid AND cc.provider = 'VK'`,
      [config.connectionId],
    );
    if (!row || row.environment !== config.environment) {
      return null;
    }
    if (spec.secretRef !== undefined && row.latest_secret_ref !== null && row.latest_secret_ref !== spec.secretRef) {
      return null;
    }
    if (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED') {
      return null;
    }
    return {
      config,
      state: row.state,
      maintenance: row.maintenance === true,
    };
  });
}

function toMiniAppResolvedConnection(resolved: VkResolvedConnection): VkMiniAppResolvedConnection {
  const material: ConnectionSecretMaterial = {
    connectionId: resolved.config.connectionId,
    provider: VK_PROVIDER,
    environment: resolved.config.environment,
    activeWebhookSecrets: resolved.config.activeWebhookSecrets,
    ...(resolved.config.groupId !== undefined ? { groupId: resolved.config.groupId } : {}),
    confirmationToken: resolved.config.confirmationToken,
    accessToken: resolved.config.accessToken,
    ...(resolved.config.appSecret !== undefined ? { appSecret: resolved.config.appSecret } : {}),
  };
  return {
    material,
    expectedAppId: resolved.config.expectedAppId,
    state: resolved.state,
    maintenance: resolved.maintenance === true,
  };
}

/**
 * Собирает `VkChannelModule` для композиции `T` (`bootstrap/t-main.ts`).
 * При `specMap.size === 0` монтирует маршруты в fail-closed режиме (`404`/`CHANNEL_NOT_READY`),
 * чтобы `t-main.ts` стартовал чисто без секретов VK.
 */
export function createVkTCompositionModule(input: VkTCompositionInput): DynamicModule {
  const env = input.env ?? process.env;
  const configuredChannelEnv = parseChannelEnvironmentEnv(env);
  if (configuredChannelEnv === null && env['NODE_ENV'] === 'production') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT is required when NODE_ENV=production');
  }
  const specs = input.overrides?.connections ?? parseVkConnectionsFromEnv(env);
  const specMap = new Map(specs.map((s) => [s.connectionId.toLowerCase(), s]));

  if (specMap.size === 0) {
    const expectedEnv: 'SYNTHETIC' | 'LIVE' = configuredChannelEnv ?? 'SYNTHETIC';
    if (expectedEnv === 'LIVE' && input.offerPorts === undefined) {
      throw new Error('offerPorts (revocationGate and clientFileLedger) are required for VK in LIVE environment');
    }
    return VkChannelModule.register({
      webhook: {
        resolveConnection: () => null,
        handleEvent: () => Promise.resolve({ httpStatus: 500, body: 'INTERNAL_ERROR', accepted: false }),
        expectedEnvironment: expectedEnv,
        logger: input.logger,
      },
      miniAppFiles: {
        pool: input.pool,
        expectedEnvironment: expectedEnv,
        resolveConnection: () => Promise.resolve(null),
        audit: createHistoryAudit(input.pool),
        gate: input.offerPorts?.revocationGate ?? new RevocationRuntimeGate(),
        ledger: input.offerPorts?.clientFileLedger ?? unavailableLedger(),
        ring: loadKeyring({
          kek: [{ keyId: 'unconfigured-kek', secretHex: '0'.repeat(64) }],
          hmac: [{ keyId: 'unconfigured-hmac', secretHex: '1'.repeat(64) }],
          activeKekId: 'unconfigured-kek',
          activeHmacKeyId: 'unconfigured-hmac',
        }),
        storage: unavailableStorage(),
        runtimeEpoch: () => 1,
        fStorageReader: () => Promise.reject(new Error('VK client files not configured')),
      },
    });
  }

  const hasLive = specs.some((s) => s.environment === 'LIVE');
  const hasSynthetic = specs.some((s) => s.environment === 'SYNTHETIC');
  if (hasLive && hasSynthetic) {
    throw new Error('Invalid FIXLEVELUP_VK_CONNECTIONS_JSON: mixing LIVE and SYNTHETIC environments is forbidden');
  }
  const specEnv: 'SYNTHETIC' | 'LIVE' = hasLive ? 'LIVE' : 'SYNTHETIC';
  if (configuredChannelEnv === null && specEnv === 'LIVE') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT=LIVE is required for LIVE VK connections');
  }
  if (configuredChannelEnv !== null && configuredChannelEnv !== specEnv) {
    throw new Error(
      `FIXLEVELUP_CHANNEL_ENVIRONMENT (${configuredChannelEnv}) mismatches configured VK connections (${specEnv})`,
    );
  }
  const expectedEnv: 'SYNTHETIC' | 'LIVE' = configuredChannelEnv ?? specEnv;

  if (expectedEnv === 'LIVE' && input.offerPorts === undefined) {
    throw new Error('offerPorts (revocationGate and clientFileLedger) are required for VK in LIVE environment');
  }

  const ring = input.overrides?.keyring ?? parseVkKeyringFromEnv(env);
  const cipher = createChannelInlineCipher(ring);
  const inboxRepo = new VkInboxRepository(cipher);
  const uiActions = createPgUiActionStore(input.pool);

  let syntheticSeq = 0;
  const apiClient = input.overrides?.client ?? (
    input.transport !== undefined
      ? new VkBotApiClient({
          fetchImpl: input.transport,
          ...(env['FIXLEVELUP_VK_API_BASE_URL'] ? { apiBaseUrl: env['FIXLEVELUP_VK_API_BASE_URL'] } : {}),
        })
      : (expectedEnv === 'SYNTHETIC' && !env['FIXLEVELUP_VK_API_BASE_URL']
          ? new VkBotApiClient({
              fetchImpl: (url, init) => {
                syntheticSeq += 1;
                if (url.endsWith('/messages.send')) {
                  const params = new URLSearchParams(init.body);
                  const peerId = Number(params.get('peer_ids') ?? '1');
                  return Promise.resolve({
                    ok: true,
                    status: 200,
                    headers: { get: () => 'application/json' },
                    text: () => Promise.resolve(JSON.stringify({
                      response: [{
                        peer_id: Number.isFinite(peerId) ? peerId : 1,
                        message_id: 1000 + syntheticSeq,
                        conversation_message_id: syntheticSeq,
                      }],
                    })),
                  });
                }
                return Promise.resolve({
                  ok: true,
                  status: 200,
                  headers: { get: () => 'application/json' },
                  text: () => Promise.resolve(JSON.stringify({ response: 1 })),
                });
              },
            })
          : new VkBotApiClient({
              ...(env['FIXLEVELUP_VK_API_BASE_URL'] ? { apiBaseUrl: env['FIXLEVELUP_VK_API_BASE_URL'] } : {}),
            }))
  );

  const ownedS3 = input.overrides?.storage === undefined ? createS3ClientFileStorageFromEnv(env) : null;
  const storage = input.overrides?.storage ?? ownedS3?.storage ?? unavailableStorage();
  const audit = createHistoryAudit(input.pool);
  const gate = input.offerPorts?.revocationGate ?? new RevocationRuntimeGate();
  const ledger = input.offerPorts?.clientFileLedger ?? unavailableLedger();

  const serviceByConnectionId = new Map<string, VkLivingCardService>();
  const adapterByConnectionId = new Map<string, VkChannelAdapter>();

  for (const spec of specs) {
    const material = resolveVkSpecMaterialSync(spec, env, input.secretProvider);
    const config = buildVkConnectionConfig(spec, material, env);
    const normalizedId = config.connectionId.toLowerCase();
    adapterByConnectionId.set(
      normalizedId,
      new VkChannelAdapter({
        config,
        client: apiClient,
        pool: input.pool,
        logger: input.logger,
      }),
    );
    serviceByConnectionId.set(
      normalizedId,
      new VkLivingCardService({
        pool: input.pool,
        config,
        client: apiClient,
        uiActions,
        inboxRepo,
        logger: input.logger,
        now: input.overrides?.now,
      }),
    );
  }

  const resolveConnection = async (connectionId: string): Promise<VkResolvedConnection | null> => {
    const spec = specMap.get(connectionId.toLowerCase());
    if (!spec) {
      return null;
    }
    return resolveVkConnectionGateState(input.pool, spec, env, input.secretProvider);
  };

  return VkChannelModule.register({
    adapters: adapterByConnectionId,
    drain: async () => {
      try {
        await Promise.all([...serviceByConnectionId.values()].map((s) => s.whenIdle()));
      } finally {
        ownedS3?.destroy();
      }
    },
    webhook: {
      resolveConnection,
      handleEvent: async (
        event: VerifiedEvent,
        metadata: VkEnvelopeMetadata,
        options?: VkEventHandleOptions,
      ) => {
        const svc = serviceByConnectionId.get(event.connectionId.toLowerCase());
        if (!svc) {
          throw new Error(`No VkLivingCardService for connection ${event.connectionId}`);
        }
        return svc.handleVerifiedEvent(event, metadata, options);
      },
      expectedEnvironment: expectedEnv,
      logger: input.logger,
      now: input.overrides?.now,
    },
    miniAppFiles: {
      pool: input.pool,
      expectedEnvironment: expectedEnv,
      resolveConnection: async (id: string) => {
        const resolved = await resolveConnection(id);
        return resolved === null ? null : toMiniAppResolvedConnection(resolved);
      },
      audit,
      gate,
      ledger,
      ring,
      storage,
      runtimeEpoch: () => 1,
      fStorageReader: input.overrides?.fStorageReader ?? ((bucket, key) => storage.getObject(bucket, key)),
      now: input.overrides?.now,
    },
  });
}
