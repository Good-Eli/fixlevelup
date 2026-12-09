/**
 * P07-MAX · NestJS-модуль `MaxChannelModule` и сборщик композиции `T` (`createMaxTCompositionModule`)
 * (docs/P07-MAX-CONTRACT.md §1, §6.2, §7.2; `bootstrap/t-main.ts`).
 *
 * Монтирует оба HTTP-контура (`MaxWebhookController` и `MaxMiniAppFilesController`) и
 * подключает реальные доменные порты P07 только в композиции `T` — релизная
 * сборка `R` (`tsconfig.build.json`) исключает весь каталог `src/channels/**`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { Inject, Module, Optional, type DynamicModule, type OnModuleDestroy } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import sharp from 'sharp';
import { createGeneralInquiry, sendClientMessage } from '../../contact-tasks/index.js';
import {
  createClientFileIntent,
  openClientIntakeDraft,
  processAndPublishClientFile,
  uploadClientFileAttempt,
  type ClientFileLedgerPort,
  type ClientFileSanitizedOutput,
  type ClientFileSanitizerPort,
  type ClientFilesServicePorts,
  type ClientFileStoragePort,
} from '../../files/client-files/index.js';
import { createHistoryAudit } from '../../history/access/audit.js';
import { authorizeClientRead } from '../../history/access/authorize.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../../history/access/settings.js';
import { getMyGroup, removeMember } from '../../history/groups/service.js';
import { inviteToGroup, revokeInvitation } from '../../history/invitations/service.js';
import { readClientCard } from '../../history/projection/card.js';
import { readGroupHistory } from '../../history/projection/history.js';
import type { RevocationJournalPort } from '../../history/revocation/port.js';
import type { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import {
  confirmNumberPrompt,
  dismissNumberPrompt,
  readCurrentNumberPrompt,
} from '../../notifications/number-prompts.js';
import { containsAt } from '../../pricing/repository/read-support.js';
import { readStoredContact } from '../../requests/card/contacts.js';
import { sealClientHandle } from '../../requests/crypto/client-handle.js';
import { loadKeyring, type KeyringConfig } from '../../requests/crypto/keyring.js';
import { openPayloadKeyDirectory, type PayloadKeySlots } from '../../requests/crypto/payload-key-directory.js';
import { continueHistory } from '../../requests/identity/continuation.js';
import { numberDigest } from '../../requests/identity/number.js';
import { changeCrossChannelConsent } from '../../requests/identity/number-change.js';
import { applyChannelSubmit } from '../../requests/intake/channel.js';
import {
  channelLinkPermits,
  claimChannelLink,
  resolveChannelLinkIdByToken,
  spendClaimAttempt,
  type ChannelLinkPorts,
} from '../../requests/intake/channel-link.js';
import { channelActivityPolicy, ProofAdmissionService } from '../../requests/intake/channel-policy.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import {
  bindPhoneEndpoint,
  invitationBucketKey,
  isPhoneBindRecorded,
  resolvePhoneLinkByToken,
  spendInvitationQuota,
  type PreliminaryPorts,
} from '../../requests/intake/preliminary.js';
import { writeAddress, writeAppliance, writeContact, writePreference } from '../../requests/intake/store.js';
import {
  registerRouteFamilyPolicy,
  unregisterRouteFamilyPolicy,
  type RouteFamilyPolicy,
} from '../../runtime/route-family.js';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import type { ChannelOfferPorts } from '../admin/ports.js';
import {
  SECRET_REF_PATTERN,
  resolveConnectionSecretMaterialSync,
  type ConnectionSecretProviderPort,
} from '../live/secret-provider.js';
import { createPgEstimatePreviewSource, formatRubMinor } from '../shared/estimate-preview.js';
import { createChannelInlineCipher } from '../shared/inline-cipher.js';
import { createIntakeBuilderStore } from '../shared/intake-wizard.js';
import { createPgLivingCardStateStore, createPgUiActionStore } from '../shared/living-card-runner.js';
import type { ConnectionSecretMaterial, DownloadedAttachment, VerifiedEvent } from '../shared/ports.js';
import { MaxChannelAdapter } from './max.adapter.js';
import type { MaxCdnDownloaderDeps } from './max.cdn-downloader.js';
import { MaxBotApiClient } from './max.client.js';
import {
  MAX_WEBHOOK_HTTP_DEPS,
  MaxWebhookController,
  type MaxEventHandleOptions,
  type MaxResolvedConnection,
  type MaxWebhookHttpDeps,
} from './max.http.js';
import { MaxInboxRepository, withTx } from './max.inbox.js';
import {
  MAX_A2_PROOF_TTL_MS,
  MaxConversationService,
  type MaxConversationServiceDeps,
  type MaxIdentityIntegrationPort,
  type MaxIntakeCatalogOption,
  type MaxWizardCatalogConfig,
} from './max.living-card.js';
import { MAX_MINIAPP_FILES_DEPS, MaxMiniAppFilesController, type MaxMiniAppFilesDeps } from './max.miniapp-files.js';
import { createMaxMiniAppContactVerifier, MaxProofError, verifyMaxMiniAppInitData, type MiniAppVerifyOptions } from './max.proof.js';
import { MAX_PROVIDER, MAX_WEBHOOK_BODY_LIMIT_BYTES, type MaxAdapterConfig, type MaxEnvelopeMetadata } from './max.types.js';

const CACHE_NO_STORE = 'no-store, no-cache, max-age=0, must-revalidate';

function createMaxJsonRoutePolicy(prefix: string, bodyLimit: number, rawBody: boolean): RouteFamilyPolicy {
  return Object.freeze({
    prefix,
    bodyLimit,
    rawBody,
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

const MAX_ROUTE_FAMILY_POLICIES: readonly RouteFamilyPolicy[] = Object.freeze([
  createMaxJsonRoutePolicy('/channels/max/webhook', MAX_WEBHOOK_BODY_LIMIT_BYTES, true),
  createMaxJsonRoutePolicy('/channels/max/miniapp/contact', 65_536, true),
  createMaxJsonRoutePolicy('/api/v1/channels/max/miniapp/contact', 65_536, true),
  // `rawBody: true` обязателен: HMAC `initData` считается по СЫРЫМ байтам, а
  // заранее распарсенный JSON без `rawBody` отклоняется fail-closed
  // (`max.http.ts:165`). Без этой строки маршрут отвечает `400 BAD_REQUEST`.
  createMaxJsonRoutePolicy('/channels/max/miniapp/context', 65_536, true),
  createMaxJsonRoutePolicy('/api/v1/channels/max/miniapp/context', 65_536, true),
  createMaxJsonRoutePolicy('/api/v1/channels/max/miniapp/files', 16_384, false),
]);

export const MAX_CONVERSATION_DRAIN = Symbol('MAX_CONVERSATION_DRAIN');
export const MAX_MODULE_CLOSE = Symbol('MAX_MODULE_CLOSE');
export const MAX_CHANNEL_ADAPTERS = Symbol('MAX_CHANNEL_ADAPTERS');
export const MAX_CHANNEL_ADAPTER = Symbol('MAX_CHANNEL_ADAPTER');

export interface MaxChannelModuleDeps {
  readonly webhook: MaxWebhookHttpDeps;
  readonly miniAppFiles: MaxMiniAppFilesDeps;
  readonly drain?: (() => Promise<void>) | undefined;
  readonly close?: (() => Promise<void> | void) | undefined;
  readonly adapters?: ReadonlyMap<string, MaxChannelAdapter> | undefined;
}

const activeModuleInstances = new Set<MaxChannelModule>();

@Module({})
export class MaxChannelModule implements OnModuleDestroy {
  constructor(
    @Optional() @Inject(MAX_CONVERSATION_DRAIN)
    private readonly drain?: (() => Promise<void>) | undefined,
    @Optional() @Inject(MAX_MODULE_CLOSE)
    private readonly closeResources?: (() => Promise<void> | void) | undefined,
  ) {
    for (const policy of MAX_ROUTE_FAMILY_POLICIES) {
      registerRouteFamilyPolicy(policy);
    }
    activeModuleInstances.add(this);
  }

  static register(deps: MaxChannelModuleDeps): DynamicModule {
    for (const policy of MAX_ROUTE_FAMILY_POLICIES) {
      registerRouteFamilyPolicy(policy);
    }
    const adapters: ReadonlyMap<string, MaxChannelAdapter> = deps.adapters ?? new Map<string, MaxChannelAdapter>();
    const defaultAdapter: MaxChannelAdapter | null = adapters.values().next().value ?? null;
    return {
      module: MaxChannelModule,
      controllers: [MaxWebhookController, MaxMiniAppFilesController],
      providers: [
        { provide: MAX_WEBHOOK_HTTP_DEPS, useValue: deps.webhook },
        { provide: MAX_MINIAPP_FILES_DEPS, useValue: deps.miniAppFiles },
        { provide: MAX_CONVERSATION_DRAIN, useValue: deps.drain ?? (() => Promise.resolve()) },
        { provide: MAX_MODULE_CLOSE, useValue: deps.close ?? (() => undefined) },
        { provide: MAX_CHANNEL_ADAPTERS, useValue: adapters },
        { provide: MAX_CHANNEL_ADAPTER, useValue: defaultAdapter },
      ],
      exports: [
        MAX_CHANNEL_ADAPTERS,
        MAX_CHANNEL_ADAPTER,
        MAX_CONVERSATION_DRAIN,
      ],
    };
  }

  static unregister(): void {
    activeModuleInstances.clear();
    for (const policy of MAX_ROUTE_FAMILY_POLICIES) {
      unregisterRouteFamilyPolicy(policy.prefix);
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.drain?.();
    } finally {
      try {
        await this.closeResources?.();
      } finally {
        activeModuleInstances.delete(this);
        if (activeModuleInstances.size === 0) {
          MaxChannelModule.unregister();
        }
      }
    }
  }
}

export interface MaxConfiguredConnectionSpec {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly accessToken?: string | undefined;
  readonly webhookSecret?: string | undefined;
  readonly activeWebhookSecrets?: readonly string[] | undefined;
  readonly secretRef?: string | undefined;
  readonly forceLocalOnly?: boolean | undefined;
  readonly config?: Partial<MaxAdapterConfig> | undefined;
}

export interface MaxTCompositionInput {
  readonly pool: Pick<Pool, 'connect'>;
  readonly revocationGate: RevocationRuntimeGate;
  readonly revocationJournal: RevocationJournalPort;
  readonly clientFileLedger: ClientFileLedgerPort;
  readonly logger: SafeLogger;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly offerPorts?: ChannelOfferPorts | undefined;
  readonly secretProvider?: ConnectionSecretProviderPort | undefined;
  readonly overrides?: {
    readonly client?: MaxBotApiClient | undefined;
    readonly keyring?: KeyringConfig | undefined;
    readonly keySlots?: PayloadKeySlots | undefined;
    readonly storage?: ClientFileStoragePort | undefined;
    readonly sanitizer?: ClientFileSanitizerPort | undefined;
    readonly fStorageReader?: ((bucket: string, key: string) => Promise<Buffer>) | undefined;
    readonly connections?: readonly MaxConfiguredConnectionSpec[] | undefined;
    readonly cdnDeps?: MaxCdnDownloaderDeps | undefined;
    readonly onStaffAlertLinkCode?: MaxConversationServiceDeps['onStaffAlertLinkCode'] | undefined;
  } | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function toDeterministicUuid(raw: string): string {
  if (UUID_RE.test(raw)) {
    return raw.toLowerCase();
  }
  const digest = createHash('sha256').update(raw, 'utf8').digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseChannelEnvironmentFromEnv(env: NodeJS.ProcessEnv): 'SYNTHETIC' | 'LIVE' | undefined {
  const raw = env['FIXLEVELUP_CHANNEL_ENVIRONMENT'];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const normalized = raw.trim();
  if (normalized !== 'SYNTHETIC' && normalized !== 'LIVE') {
    throw new Error(`Invalid FIXLEVELUP_CHANNEL_ENVIRONMENT: ${normalized}`);
  }
  return normalized;
}

function parseAllowedCdnSuffixesFromEnv(env: NodeJS.ProcessEnv): readonly string[] | undefined {
  const raw = env['FIXLEVELUP_MAX_ALLOWED_CDN_SUFFIXES'];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const suffixes = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (suffixes.length === 0) {
    throw new Error('Invalid FIXLEVELUP_MAX_ALLOWED_CDN_SUFFIXES: empty allowlist');
  }
  return suffixes;
}

function parseConnectionsFromEnv(env: NodeJS.ProcessEnv): readonly MaxConfiguredConnectionSpec[] {
  const raw = env['FIXLEVELUP_MAX_CONNECTIONS_JSON'];
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON: expected array');
  }
  return parsed.map((entry, idx) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]`);
    }
    const obj = entry as Record<string, unknown>;
    const connectionId = obj['connectionId'];
    const environment = obj['environment'];
    const accessToken = obj['accessToken'];
    const webhookSecret = obj['webhookSecret'];
    const rawActiveSecrets = obj['activeWebhookSecrets'];
    const secretRef = obj['secretRef'];
    const forceLocalOnly = obj['forceLocalOnly'];
    const rawAllowedCdn = obj['allowedCdnHostSuffixes'];
    if (
      typeof connectionId !== 'string' || !UUID_RE.test(connectionId)
      || (environment !== 'SYNTHETIC' && environment !== 'LIVE')
    ) {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}] fields`);
    }
    let activeWebhookSecrets: readonly string[] | undefined;
    if (rawActiveSecrets !== undefined) {
      if (!Array.isArray(rawActiveSecrets) || rawActiveSecrets.length < 1
        || rawActiveSecrets.some((s) => typeof s !== 'string' || s.length < 1)) {
        throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}].activeWebhookSecrets`);
      }
      activeWebhookSecrets = rawActiveSecrets as string[];
    }
    if (secretRef !== undefined && (typeof secretRef !== 'string' || !SECRET_REF_PATTERN.test(secretRef.trim()))) {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}].secretRef`);
    }
    const normalizedSecretRef = typeof secretRef === 'string' ? secretRef.trim() : undefined;
    const hasInlineAccess = typeof accessToken === 'string' && accessToken.length >= 1;
    const hasInlineWebhook = (typeof webhookSecret === 'string' && webhookSecret.length >= 1) || activeWebhookSecrets !== undefined;
    if (normalizedSecretRef === undefined && (!hasInlineAccess || !hasInlineWebhook)) {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]: missing secretRef or credentials`);
    }
    let allowedCdnHostSuffixes: readonly string[] | undefined;
    if (rawAllowedCdn !== undefined) {
      if (!Array.isArray(rawAllowedCdn) || rawAllowedCdn.length < 1
        || rawAllowedCdn.some((s) => typeof s !== 'string' || s.trim().length < 2)) {
        throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}].allowedCdnHostSuffixes`);
      }
      allowedCdnHostSuffixes = (rawAllowedCdn as string[]).map((s) => s.trim());
    }
    return {
      connectionId: connectionId.toLowerCase(),
      environment,
      ...(typeof accessToken === 'string' && accessToken.length > 0 ? { accessToken } : {}),
      ...(typeof webhookSecret === 'string' && webhookSecret.length > 0 ? { webhookSecret } : {}),
      ...(activeWebhookSecrets !== undefined ? { activeWebhookSecrets } : {}),
      ...(normalizedSecretRef !== undefined ? { secretRef: normalizedSecretRef } : {}),
      ...(typeof forceLocalOnly === 'boolean' ? { forceLocalOnly } : {}),
      ...(allowedCdnHostSuffixes !== undefined ? { config: { allowedCdnHostSuffixes } } : {}),
    };
  });
}

function parseKeyringFromEnv(env: NodeJS.ProcessEnv): KeyringConfig {
  const raw = env['FIXLEVELUP_MAX_KEYRING_JSON'];
  if (!raw || raw.trim().length === 0) {
    throw new Error('FIXLEVELUP_MAX_KEYRING_JSON is required when MAX connections are configured');
  }
  const spec = JSON.parse(raw) as Parameters<typeof loadKeyring>[0];
  return loadKeyring(spec);
}

function mergeInlineSecrets(spec: MaxConfiguredConnectionSpec): ConnectionSecretMaterial | null {
  if (typeof spec.accessToken !== 'string' || spec.accessToken.length === 0) {
    return null;
  }
  const secrets: string[] = [];
  if (spec.activeWebhookSecrets) {
    for (const s of spec.activeWebhookSecrets) {
      if (s.length > 0 && !secrets.includes(s)) {
        secrets.push(s);
      }
    }
  }
  if (typeof spec.webhookSecret === 'string' && spec.webhookSecret.length > 0 && !secrets.includes(spec.webhookSecret)) {
    secrets.unshift(spec.webhookSecret);
  }
  if (secrets.length === 0) {
    return null;
  }
  return Object.freeze({
    connectionId: spec.connectionId.toLowerCase(),
    provider: MAX_PROVIDER,
    environment: spec.environment,
    activeWebhookSecrets: Object.freeze(secrets),
    accessToken: spec.accessToken,
    ...(spec.forceLocalOnly !== undefined ? { forceLocalOnly: spec.forceLocalOnly } : {}),
  });
}

function resolveSpecMaterialSync(
  spec: MaxConfiguredConnectionSpec,
  env: NodeJS.ProcessEnv,
  secretProvider?: ConnectionSecretProviderPort,
): ConnectionSecretMaterial {
  if (spec.secretRef !== undefined) {
    const resolveInput = {
      connectionId: spec.connectionId,
      provider: MAX_PROVIDER,
      environment: spec.environment,
      secretRef: spec.secretRef,
    } as const;
    let resolved: ConnectionSecretMaterial;
    if (secretProvider !== undefined) {
      if (secretProvider.resolveSync === undefined) {
        throw new Error(
          `Custom secretProvider for MAX connection ${spec.connectionId} must implement resolveSync`,
        );
      }
      resolved = secretProvider.resolveSync(resolveInput);
    } else {
      resolved = resolveConnectionSecretMaterialSync(resolveInput, { env });
    }
    return spec.forceLocalOnly !== undefined
      ? Object.freeze({ ...resolved, forceLocalOnly: spec.forceLocalOnly })
      : resolved;
  }
  const inline = mergeInlineSecrets(spec);
  if (!inline) {
    throw new Error(`MAX connection ${spec.connectionId} is missing secretRef or credentials`);
  }
  return inline;
}

async function resolveSpecMaterialAsync(
  spec: MaxConfiguredConnectionSpec,
  env: NodeJS.ProcessEnv,
  secretProvider?: ConnectionSecretProviderPort,
): Promise<ConnectionSecretMaterial> {
  if (spec.secretRef !== undefined) {
    const resolved = secretProvider !== undefined
      ? await secretProvider.resolve({
          connectionId: spec.connectionId,
          provider: MAX_PROVIDER,
          environment: spec.environment,
          secretRef: spec.secretRef,
        })
      : resolveConnectionSecretMaterialSync(
          {
            connectionId: spec.connectionId,
            provider: MAX_PROVIDER,
            environment: spec.environment,
            secretRef: spec.secretRef,
          },
          { env },
        );
    return spec.forceLocalOnly !== undefined
      ? Object.freeze({ ...resolved, forceLocalOnly: spec.forceLocalOnly })
      : resolved;
  }
  const inline = mergeInlineSecrets(spec);
  if (!inline) {
    throw new Error(`MAX connection ${spec.connectionId} is missing secretRef or credentials`);
  }
  return inline;
}

async function resolveConnectionGateState(
  pool: Pick<Pool, 'connect'>,
  spec: MaxConfiguredConnectionSpec,
  env: NodeJS.ProcessEnv,
  secretProvider?: ConnectionSecretProviderPort,
): Promise<MaxResolvedConnection | null> {
  const material = await resolveSpecMaterialAsync(spec, env, secretProvider);
  return withTx(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))`, [
      spec.connectionId,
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
        WHERE cc.id = $1::uuid AND cc.provider = 'MAX'`,
      [spec.connectionId],
    );
    if (!row || row.environment !== spec.environment) {
      return null;
    }
    if (spec.secretRef !== undefined && row.latest_secret_ref !== null && row.latest_secret_ref !== spec.secretRef) {
      return null;
    }
    if (row.state !== 'ACTIVE' && row.state !== 'SUSPENDED') {
      return null;
    }
    return {
      material,
      state: row.state,
      maintenance: row.maintenance === true,
    };
  });
}

function unavailableStorage(): ClientFileStoragePort {
  return {
    putObject: () => Promise.reject(new Error('MAX client file storage is not configured')),
    getObject: () => Promise.reject(new Error('MAX client file storage is not configured')),
    deleteObject: () => Promise.reject(new Error('MAX client file storage is not configured')),
    objectExists: () => Promise.resolve(false),
  };
}

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_PHOTO_DIMENSION = 8192;

/**
 * Санитайзер изображений для `T` поверх `sharp`: декодирует вход с ограничением
 * пикселей, проверяет формат (`JPEG`/`PNG`/`WebP`) и перекодирует без метаданных.
 */
export function createSharpClientFileSanitizer(): ClientFileSanitizerPort {
  const formatByMime: Readonly<Record<string, 'jpeg' | 'png' | 'webp'>> = {
    'image/jpeg': 'jpeg',
    'image/png': 'png',
    'image/webp': 'webp',
  };
  const mimeByFormat: Readonly<Record<'jpeg' | 'png' | 'webp', ClientFileSanitizedOutput['mime']>> = {
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
  };

  return {
    async sanitize(declaredMime: string, rawBytes: Buffer) {
      const targetFormat = formatByMime[declaredMime.toLowerCase()];
      if (!targetFormat) {
        return { kind: 'REJECTED', reason: 'UNSUPPORTED_MIME' };
      }
      if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_PHOTO_BYTES) {
        return { kind: 'REJECTED', reason: 'INVALID_SIZE' };
      }
      try {
        const instance = sharp(rawBytes, { failOn: 'error', limitInputPixels: 25_000_000 });
        const meta = await instance.metadata();
        if (meta.format !== 'jpeg' && meta.format !== 'png' && meta.format !== 'webp') {
          return { kind: 'REJECTED', reason: 'UNSUPPORTED_FORMAT' };
        }
        if ((meta.pages ?? 1) !== 1 || (meta.pageHeight !== undefined && meta.pageHeight !== meta.height)) {
          return { kind: 'REJECTED', reason: 'UNSUPPORTED_ANIMATION' };
        }
        const srcW: unknown = meta.width;
        const srcH: unknown = meta.height;
        if (typeof srcW !== 'number' || typeof srcH !== 'number'
          || srcW <= 0 || srcH <= 0 || srcW > MAX_PHOTO_DIMENSION || srcH > MAX_PHOTO_DIMENSION) {
          return { kind: 'REJECTED', reason: 'INVALID_DIMENSIONS' };
        }
        const pipeline = sharp(rawBytes, { failOn: 'error', limitInputPixels: 25_000_000 }).rotate();
        const result = targetFormat === 'jpeg'
          ? await pipeline.jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true })
          : targetFormat === 'png'
            ? await pipeline.png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true })
            : await pipeline.webp({ quality: 90 }).toBuffer({ resolveWithObject: true });

        if (result.data.byteLength === 0 || result.data.byteLength > MAX_PHOTO_BYTES) {
          return { kind: 'REJECTED', reason: 'OUTPUT_TOO_LARGE' };
        }
        const outW = result.info.width;
        const outH = result.info.height;
        if (outW <= 0 || outH <= 0 || outW > MAX_PHOTO_DIMENSION || outH > MAX_PHOTO_DIMENSION) {
          return { kind: 'REJECTED', reason: 'INVALID_DIMENSIONS' };
        }
        return {
          kind: 'SANITIZED',
          output: {
            mime: mimeByFormat[targetFormat],
            bytes: result.data,
            width: outW,
            height: outH,
          },
        };
      } catch {
        return { kind: 'REJECTED', reason: 'DECODE_FAILED' };
      }
    },
  };
}

/**
 * S3-адаптер для `ClientFileStoragePort` в композиции `T`.
 * Возвращает `null`, если S3-переменные окружения не настроены (fail-closed в вызывающем коде).
 */
export type ClosableClientFileStoragePort = ClientFileStoragePort & {
  readonly destroy?: () => void;
};

export function createS3ClientFileStorageFromEnv(env: NodeJS.ProcessEnv): ClosableClientFileStoragePort | null {
  const endpoint = env['FIXLEVELUP_MAX_S3_ENDPOINT'] ?? env['S3_ENDPOINT'];
  const accessKeyId = env['FIXLEVELUP_MAX_S3_ACCESS_KEY_ID'] ?? env['S3_ACCESS_KEY_ID'];
  const secretAccessKey = env['FIXLEVELUP_MAX_S3_SECRET_ACCESS_KEY'] ?? env['S3_SECRET_ACCESS_KEY'];
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    return null;
  }
  const region = env['FIXLEVELUP_MAX_S3_REGION'] ?? env['S3_REGION'] ?? 'ru-central1';
  const forcePathStyle = (env['FIXLEVELUP_MAX_S3_FORCE_PATH_STYLE'] ?? 'true') !== 'false';
  const s3 = new S3Client({
    endpoint,
    region,
    forcePathStyle,
    credentials: { accessKeyId, secretAccessKey },
  });

  return {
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
      } catch (error: unknown) {
        if (typeof error === 'object' && error !== null) {
          const s3Err = error as { readonly name?: unknown; readonly $metadata?: { readonly httpStatusCode?: unknown } };
          if (
            s3Err.$metadata?.httpStatusCode === 404
            || s3Err.name === 'NotFound'
            || s3Err.name === 'NoSuchKey'
          ) {
            return false;
          }
        }
        throw error;
      }
    },
    destroy(): void {
      s3.destroy();
    },
  };
}

async function readLegalConsentVersionId(
  client: PoolClient,
  purpose: 'REQUEST_PROCESSING' | 'CROSS_CHANNEL_IDENTITY',
): Promise<string> {
  const { rows: [row] } = await client.query<{ current_version_id: string }>(
    `SELECT current_version_id
       FROM foundation.legal_documents
      WHERE purpose = $1::varchar
        AND kind = 'CONSENT_FORM'
        AND current_version_id IS NOT NULL
      LIMIT 1`,
    [purpose],
  );
  if (!row) { return deny('NOT_READY'); }
  return row.current_version_id;
}

async function loadWizardCatalogOptionsFromDb(pool: Pick<Pool, 'connect'>): Promise<MaxWizardCatalogConfig> {
  return withTx(pool, async (client) => {
    const { rows: [city] } = await client.query<{ city_id: string; timezone: string }>(
      `SELECT c.id AS city_id, v.timezone
         FROM foundation.service_cities c
         JOIN foundation.service_city_versions v ON v.id = c.current_version_id
        WHERE c.lifecycle = 'ACTIVE' AND c.current_version_id IS NOT NULL
        ORDER BY c.id ASC
        LIMIT 1`,
    );
    const { rows } = await client.query<{
      id: string;
      kind: 'CATEGORY' | 'BRAND' | 'FAULT';
      category_id: string | null;
      title: string;
    }>(
      `SELECT e.id, e.kind, e.category_id, v.title
         FROM foundation.catalog_directory_entries e
         JOIN foundation.catalog_directory_versions v
           ON v.entry_id = e.id AND v.id = e.current_version_id
        WHERE e.archived_at IS NULL
          AND e.current_version_id IS NOT NULL
          AND e.kind IN ('CATEGORY', 'BRAND', 'FAULT')
        ORDER BY v.title ASC, e.id ASC`,
    );
    const categories: MaxIntakeCatalogOption[] = [];
    const brands: MaxIntakeCatalogOption[] = [];
    const faults: MaxIntakeCatalogOption[] = [];
    for (const row of rows) {
      const opt: MaxIntakeCatalogOption = {
        id: row.id,
        label: row.title,
        ...(row.category_id !== null ? { categoryId: row.category_id } : {}),
      };
      if (row.kind === 'CATEGORY') { categories.push(opt); }
      else if (row.kind === 'BRAND') { brands.push(opt); }
      else { faults.push(opt); }
    }

    const slotSurcharges: Partial<Record<'EXPRESS' | 'EVENING' | 'NIGHT', string>> = {};
    if (city) {
      const { rows: ruleRows } = await client.query<{
        kind: 'EXPRESS' | 'EVENING' | 'NIGHT';
        method: string;
        fixed_minor: string | null;
        rate_bps: number | null;
      }>(
        `SELECT r.kind, r.method, r.fixed_minor::text AS fixed_minor, r.rate_bps
           FROM foundation.price_rule_periods p
           JOIN foundation.price_rule_versions r
             ON (r.id, r.series_id, r.city_id) = (p.version_id, p.series_id, p.city_id)
           JOIN foundation.price_rules d ON d.id = r.rule_id AND d.archived_at IS NULL
          WHERE p.city_id = $1::uuid AND r.kind IN ('EXPRESS', 'EVENING', 'NIGHT')
            AND ${containsAt('p', 'clock_timestamp()')}`,
        [city.city_id],
      );
      for (const rule of ruleRows) {
        if (rule.method === 'FIXED' && rule.fixed_minor !== null) {
          slotSurcharges[rule.kind] = `+${formatRubMinor(rule.fixed_minor)}`;
        } else if (rule.method === 'RATE' && rule.rate_bps !== null) {
          slotSurcharges[rule.kind] = `+${String(Math.round(rule.rate_bps / 100))}%`;
        }
      }
    }

    return {
      ...(city ? { cityId: city.city_id, timezone: city.timezone } : {}),
      categories,
      brands,
      faults,
      ...(Object.keys(slotSurcharges).length > 0 ? { slotSurcharges } : {}),
    };
  });
}

function buildDomainIdentityPort(params: {
  readonly pool: Pick<Pool, 'connect'>;
  readonly ring: KeyringConfig;
  readonly gate: RevocationRuntimeGate;
  readonly journal: RevocationJournalPort;
  readonly keySlots: PayloadKeySlots;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly configuredPolicyId?: string | undefined;
  readonly offerPorts?: ChannelOfferPorts | undefined;
}): MaxIdentityIntegrationPort {
  const { pool, ring, gate, journal, keySlots, environment, configuredPolicyId, offerPorts } = params;
  const audit = createHistoryAudit(pool);
  let cachedPolicyId: string | undefined = configuredPolicyId;

  const resolvePolicyId = async (client: PoolClient): Promise<string> => {
    if (cachedPolicyId) { return cachedPolicyId; }
    const { rows: [row] } = await client.query<{ id: string }>(
      `SELECT id
         FROM foundation.request_policy_packages
        ORDER BY (workflow_version = 'wf-r2-p05-v1') DESC, id DESC
        LIMIT 1`,
    );
    if (!row) { return deny('NOT_READY'); }
    cachedPolicyId = row.id;
    return row.id;
  };

  const readWorkflow = async (client: PoolClient, id: string): Promise<string> => {
    const { rows: [row] } = await client.query<{ workflow_version: string; digest_ok: boolean }>(
      `SELECT workflow_version,
              metadata_sha256 = encode(sha256(convert_to(metadata::text, 'UTF8')), 'hex') AS digest_ok
         FROM foundation.request_policy_packages
        WHERE id = $1::uuid`,
      [id],
    );
    if (!row || !row.digest_ok) { return deny('NOT_READY'); }
    return row.workflow_version;
  };

  const resolveSingleCity = async (
    client: PoolClient,
  ): Promise<{ readonly cityId: string; readonly cityVersionId: string; readonly timezone: string }> => {
    const { rows: [row] } = await client.query<{ city_id: string; current_version_id: string; timezone: string }>(
      `SELECT c.id AS city_id, c.current_version_id, v.timezone
         FROM foundation.service_cities c
         JOIN foundation.service_city_versions v ON v.id = c.current_version_id
        WHERE c.current_version_id IS NOT NULL
          AND c.lifecycle = 'ACTIVE'
        ORDER BY c.id ASC
        LIMIT 1`,
    );
    if (!row) { return deny('NOT_READY'); }
    return { cityId: row.city_id, cityVersionId: row.current_version_id, timezone: row.timezone };
  };

  const resolveConsentDocVersion = (client: PoolClient): Promise<string> =>
    readLegalConsentVersionId(client, 'REQUEST_PROCESSING');

  const buildLinkPorts = (policyId: string): ChannelLinkPorts => ({
    ring,
    environment,
    channelEnvironment: environment,
    keySlots,
    revocationGate: gate,
    activityPolicy: channelActivityPolicy,
    policyId,
    workflow: readWorkflow,
    linkTtlMs: 900_000,
    claimAttempts: 5,
    permits: channelLinkPermits,
    readiness: offerPorts
      ? offerPorts.readiness
      : async (client, input) => {
          if (environment === 'LIVE') {
            return deny('NOT_READY');
          }
          const { rows: [row] } = await client.query<{ id: string }>(
            `SELECT cc.id
               FROM foundation.channel_connections cc
               LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
              WHERE cc.provider = $1::varchar
                AND cc.environment = $2::varchar
                AND cc.state = 'ACTIVE'
                AND coalesce(ctl.maintenance, false) = false
              ORDER BY cc.created_at ASC
              LIMIT 1
              FOR SHARE OF cc`,
            [input.provider, environment],
          );
          return row ? { connectionId: row.id } : undefined;
        },
    ...(offerPorts ? { peekChoiceConnection: offerPorts.peekChoiceConnection } : {}),
    consentDocumentVersion: resolveConsentDocVersion,
  });

  const buildPreliminaryPorts = (policyId: string): PreliminaryPorts => ({
    ring,
    environment,
    channelEnvironment: environment,
    keySlots,
    revocationGate: gate,
    activityPolicy: channelActivityPolicy,
    policyId,
    workflow: readWorkflow,
    quotaBoundary: 'COMPOSITION',
    codeTtlMs: 900_000,
    invitationTtlMs: 900_000,
    draftTtlMs: 86_400_000,
    serviceNumber: () => Promise.resolve('+70000000000'),
    limits: {
      issueSource: 20,
      issueGlobal: 100,
      matchStaff: 20,
      matchCity: 100,
      invitationIssue: 20,
      invitationRedeem: 20,
    },
    consentDocumentVersion: resolveConsentDocVersion,
    contactNumberDigest: async (client, contactInput) => {
      const contact = await readStoredContact(
        client,
        { id: contactInput.requestId, current_contact_revision_id: contactInput.contactRevisionId },
        { ring, keySlots, environment },
      );
      return numberDigest(ring, environment, contact.phone).digest;
    },
  });

  const claimLinkWithPool = async (input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly linkId: string;
    readonly token: string;
    readonly idempotencyKey?: string | undefined;
  }): Promise<void> => {
    const key = input.idempotencyKey !== undefined ? toDeterministicUuid(input.idempotencyKey) : randomUUID();
    const consentEvidenceRef = randomUUID();
    const { policyId, consentDocumentVersionId, attempt } = await withTx(pool, async (client) => {
      const resolvedPolicyId = await resolvePolicyId(client);
      const linkPorts = buildLinkPorts(resolvedPolicyId);
      const docVersionId = await resolveConsentDocVersion(client);
      const reserved = await spendClaimAttempt(client, linkPorts, {
        linkId: input.linkId,
        token: input.token,
        channel: input.context,
        proof: input.proof,
        key,
        acceptedTerms: true,
        consentDocumentVersionId: docVersionId,
        consentEvidenceRef,
      });
      return { policyId: resolvedPolicyId, consentDocumentVersionId: docVersionId, attempt: reserved };
    });
    await withTx(pool, async (client) => {
      const linkPorts = buildLinkPorts(policyId);
      await claimChannelLink(client, linkPorts, {
        linkId: input.linkId,
        token: input.token,
        channel: input.context,
        proof: input.proof,
        key,
        acceptedTerms: true,
        consentDocumentVersionId,
        consentEvidenceRef,
        attempt,
      });
    });
  };

  const bindPhoneLinkWithPool = async (input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly invitationId: string;
    readonly token: string;
    readonly ifMatch: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly publicNumber: string }> => {
    const key = toDeterministicUuid(input.idempotencyKey);
    // TX1: проверяем идемпотентность и списываем квоту ДО открытия командной транзакции
    // (preliminary.ts:169-176), чтобы исключить вложенный checkout пула (deadlock при max=4).
    const { policyId } = await withTx(pool, async (quotaClient) => {
      const resolvedPolicyId = await resolvePolicyId(quotaClient);
      const preliminaryPorts = buildPreliminaryPorts(resolvedPolicyId);
      const alreadyRecorded = await isPhoneBindRecorded(quotaClient, preliminaryPorts, {
        invitationId: input.invitationId,
        token: input.token,
        channel: input.context,
        key,
      });
      if (!alreadyRecorded) {
        const bucketKey = invitationBucketKey(preliminaryPorts, input.context);
        if (bucketKey === undefined) {
          return deny('NOT_READY');
        }
        const allowed = await spendInvitationQuota(quotaClient, preliminaryPorts, {
          type: 'INVITE_REDEEM',
          key: bucketKey,
          limit: preliminaryPorts.limits.invitationRedeem,
        });
        if (!allowed) {
          return deny('QUOTA');
        }
      }
      return { policyId: resolvedPolicyId };
    });
    // TX2: основная транзакция привязки телефона.
    return withTx(pool, async (client) => {
      const preliminaryPorts = buildPreliminaryPorts(policyId);
      const consentDocumentVersionId = await resolveConsentDocVersion(client);
      const bound = await bindPhoneEndpoint(client, preliminaryPorts, {
        invitationId: input.invitationId,
        token: input.token,
        channel: input.context,
        proof: input.proof,
        key,
        acceptedTerms: true,
        consentDocumentVersionId,
        consentEvidenceRef: randomUUID(),
        ifMatch: input.ifMatch,
      });
      return { publicNumber: bound.publicNumber };
    });
  };

  const identityPort = {
    resolveLinkByToken: async (client: PoolClient, token: string) => {
      try {
        const resolved = await resolveChannelLinkIdByToken(client, ring, token);
        return { linkId: resolved.linkId, token };
      } catch (error) {
        if (error instanceof RequestFailure && error.code === 'NOT_FOUND') {
          return null;
        }
        throw error;
      }
    },
    resolvePhoneLinkByToken: async (client: PoolClient, token: string) => {
      try {
        const resolved = await resolvePhoneLinkByToken(client, ring, token);
        return { invitationId: resolved.invitationId, ifMatch: resolved.ifMatch, token };
      } catch (error) {
        if (error instanceof RequestFailure && error.code === 'NOT_FOUND') {
          return null;
        }
        throw error;
      }
    },
    claimLinkWithPool,
    claimLink: () => Promise.reject(new Error('Use claimLinkWithPool outside an active DB transaction')),
    bindPhoneLinkWithPool,
    bindPhoneLink: async (client, input) => {
      const key = toDeterministicUuid(input.idempotencyKey);
      const policyId = await resolvePolicyId(client);
      const preliminaryPorts = buildPreliminaryPorts(policyId);
      const alreadyRecorded = await isPhoneBindRecorded(client, preliminaryPorts, {
        invitationId: input.invitationId,
        token: input.token,
        channel: input.context,
        key,
      });
      if (!alreadyRecorded) {
        const bucketKey = invitationBucketKey(preliminaryPorts, input.context);
        if (bucketKey === undefined) {
          return deny('NOT_READY');
        }
        // Используем текущий client без вложенного withTx(pool), чтобы не блокировать пул.
        const allowed = await spendInvitationQuota(client, preliminaryPorts, {
          type: 'INVITE_REDEEM',
          key: bucketKey,
          limit: preliminaryPorts.limits.invitationRedeem,
        });
        if (!allowed) {
          return deny('QUOTA');
        }
      }
      const consentDocumentVersionId = await resolveConsentDocVersion(client);
      const bound = await bindPhoneEndpoint(client, preliminaryPorts, {
        invitationId: input.invitationId,
        token: input.token,
        channel: input.context,
        proof: input.proof,
        key,
        acceptedTerms: true,
        consentDocumentVersionId,
        consentEvidenceRef: randomUUID(),
        ifMatch: input.ifMatch,
      });
      return { publicNumber: bound.publicNumber };
    },
    continueHistory: async (client, input) => {
      if (input.proof !== undefined) {
        const res = await continueHistory(
          client,
          { ring, keySlots, revocationGate: gate, activityPolicy: channelActivityPolicy },
          { claim: { context: input.context, proof: input.proof }, key: randomUUID() },
        );
        const { rows: [row] } = await client.query<{
          endpoint_id: string;
          binding_version: number;
          cross_channel_mode: 'CONSENT_REQUIRED' | 'ALLOWED' | 'LOCAL_ONLY';
        }>(
          `SELECT endpoint_id, binding_version, cross_channel_mode
             FROM foundation.endpoint_bindings
            WHERE id = $1::uuid`,
          [res.bindingId],
        );
        return {
          endpointId: res.endpointId || row?.endpoint_id || '',
          bindingId: res.bindingId,
          bindingVersion: row?.binding_version ?? res.result.bindingVersion,
          crossChannelMode: row?.cross_channel_mode ?? null,
        };
      }

      const { rows: [existing] } = await client.query<{
        endpoint_id: string;
        binding_id: string | null;
        binding_version: number | null;
        cross_channel_mode: 'CONSENT_REQUIRED' | 'ALLOWED' | 'LOCAL_ONLY' | null;
      }>(
        `SELECT ce.id AS endpoint_id,
                eb.id AS binding_id,
                eb.binding_version,
                eb.cross_channel_mode
           FROM foundation.channel_endpoints ce
           LEFT JOIN foundation.endpoint_bindings eb
             ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
          WHERE ce.connection_id = $1::uuid
            AND ce.subject = $2::varchar
            AND ce.state = 'ACTIVE'
          LIMIT 1`,
        [input.context.connectionId, input.context.subject],
      );
      return {
        endpointId: existing?.endpoint_id ?? null,
        bindingId: existing?.binding_id ?? null,
        bindingVersion: existing?.binding_version ?? null,
        crossChannelMode: existing?.cross_channel_mode ?? null,
      };
    },
    changeCrossChannelConsent: async (client, input) => {
      const key = toDeterministicUuid(input.idempotencyKey);
      if (input.action === 'GIVEN') {
        if (input.proof === undefined) {
          return deny('CHANNEL_PROOF_REQUIRED');
        }
        const documentVersionId = await readLegalConsentVersionId(client, 'CROSS_CHANNEL_IDENTITY');
        await changeCrossChannelConsent(
          client,
          { ring, revocationJournal: journal, revocationGate: gate },
          {
            action: 'GIVEN',
            claim: { context: input.context, proof: input.proof },
            documentVersionId,
            expectedBindingVersion: input.expectedBindingVersion,
            evidenceRef: randomUUID(),
            key,
          },
        );
        return;
      }
      await changeCrossChannelConsent(
        client,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'DECLINED',
          context: input.context,
          expectedBindingVersion: input.expectedBindingVersion,
          evidenceRef: randomUUID(),
          key,
        },
      );
    },
    evaluateNumberPrompt: async (client, context) => {
      try {
        const res = await readCurrentNumberPrompt(client, { ring, keySlots, environment, gate }, context);
        return res.prompt ? { promptId: res.prompt.promptId, maskedNumber: res.prompt.maskedNumber } : null;
      } catch (error) {
        if (error instanceof RequestFailure && error.code === 'NOT_FOUND') {
          return null;
        }
        throw error;
      }
    },
    confirmNumberPrompt: async (targetPool, input) => {
      const res = await confirmNumberPrompt(
        targetPool,
        { ring, keySlots, environment, gate, revocationJournal: journal },
        { ...input, idempotencyKey: toDeterministicUuid(input.idempotencyKey) },
      );
      return {
        promptId: res.promptId,
        state: res.state,
        replaced: 'replaced' in res ? res.replaced : false,
        replayed: res.replayed,
        maxNewProfileHint: 'maxNewProfileHint' in res ? res.maxNewProfileHint : undefined,
      };
    },
    dismissNumberPrompt: async (targetPool, input) => {
      await dismissNumberPrompt(targetPool, { gate }, input);
    },
    submitRequest: async (client, input) => {
      const policyId = await resolvePolicyId(client);
      const out = await applyChannelSubmit(
        client,
        {
          ring,
          keySlots,
          policyId,
          activityPolicy: channelActivityPolicy,
          revocationGate: gate,
          city: resolveSingleCity,
          workflow: readWorkflow,
          target: () => 'NEW',
          aggregate: async (c, inp) => {
            const cfg = { ring, keySlots, environment };
            if (
              !inp.row.current_contact_revision_id
              || !inp.row.current_preference_revision_id
              || !inp.row.current_address_revision_id
              || !inp.row.current_appliance_revision_id
            ) {
              throw new Error('Missing revision ids');
            }
            await writeContact(c, cfg, inp.row.id, inp.row.current_contact_revision_id, 1, 'MESSENGER', inp.contact);
            await writePreference(c, inp.row.id, inp.row.current_preference_revision_id, 1, 'MESSENGER', inp.timezone, undefined, undefined, inp.form.preferredWindows);
            await writeAddress(c, cfg, inp.row, inp.row.current_address_revision_id, 1, inp.form.address);
            await writeAppliance(c, cfg, inp.row.id, inp.row.current_appliance_revision_id, 1, inp.form.appliance, inp.form.fault);
          },
        },
        {
          channel: input.context,
          proof: input.proof,
          ...(input.draftId !== null ? { draftId: input.draftId } : {}),
          ...(input.attachmentIntentIds && input.attachmentIntentIds.length > 0
            ? { attachmentIntentIds: input.attachmentIntentIds }
            : {}),
          idempotencyKey: toDeterministicUuid(input.idempotencyKey),
          form: input.form,
        },
      );
      return { publicNumber: out.receipt.publicNumber, requestId: out.receipt.requestId };
    },
    listRequests: async (client, input) => {
      let cursor: string | null = null;
      let currentPage: Awaited<ReturnType<typeof readGroupHistory>> = { items: [], nextCursor: null };
      try {
        for (let p = 1; p <= input.page; p += 1) {
          currentPage = await readGroupHistory(
            client,
            { ring, gate },
            { context: input.context, cursor, limit: input.pageSize },
          );
          if (p < input.page) {
            if (currentPage.nextCursor === null) {
              return { items: [], totalPages: Math.max(1, p) };
            }
            cursor = currentPage.nextCursor;
          }
        }
      } catch (error) {
        if (error instanceof RequestFailure && error.code === 'NOT_FOUND') {
          return { items: [], totalPages: 1 };
        }
        throw error;
      }
      const slice = currentPage.items.slice(0, input.pageSize);
      const publicNumbers = slice
        .map((item) => item.publicNumber)
        .filter((num) => /^\d+$/u.test(num));
      const { rows } = publicNumbers.length > 0
        ? await client.query<{ id: string; public_number: string }>(
            `SELECT id, public_number::text AS public_number
               FROM foundation.requests
              WHERE public_number = ANY($1::bigint[])`,
            [publicNumbers],
          )
        : { rows: [] };
      const idByNum = new Map(rows.map((r) => [r.public_number, r.id]));
      return {
        items: slice
          .map((item) => {
            const requestId = idByNum.get(item.publicNumber);
            if (!requestId) { return null; }
            return {
              requestId,
              publicNumber: item.publicNumber,
              applianceLabel: 'Заявка на ремонт',
              statusLabel: item.clientStatus,
              isWaitingClient: item.clientStatus === 'UNDER_REVIEW',
            };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
        totalPages: currentPage.nextCursor !== null ? input.page + 1 : Math.max(1, input.page),
      };
    },
    readRequestDetail: async (client, input) => {
      let access: Awaited<ReturnType<typeof authorizeClientRead>>;
      try {
        access = await authorizeClientRead(client, gate, {
          context: input.context,
          requestId: input.requestId,
          mode: 'READ',
        });
      } catch (error) {
        if (error instanceof RequestFailure && error.code === 'NOT_FOUND') {
          return null;
        }
        throw error;
      }
      const requestHandle = sealClientHandle(ring, access, {
        purpose: 'CARD_READ',
        readerIdentityId: access.reader.identityId,
        readerEndpointId: access.reader.endpointId,
      });
      const card = await readClientCard(client, { ring, keySlots, environment, gate, audit }, {
        context: input.context,
        requestHandle,
      });
      const vis = await getVisibilitySettings(client, gate, input.context);
      const group = await getMyGroup(client, { ring, keySlots, gate, audit, journal }, input.context);
      const members = group.members
        .filter((member) => member.targetIdentityId !== access.reader.identityId)
        .map((member) => ({
          membershipId: member.targetIdentityId,
          label: member.maskedNumber,
        }));
      const pendingInvitations = group.pendingInvitations
        .filter((inv) => inv.isInitiator)
        .map((inv) => ({
          invitationId: inv.invitationId,
          label: inv.targetNumberMasked,
        }));
      return {
        projection: card.projection,
        visibility: vis.settings,
        members,
        pendingInvitations,
        canLeaveGroup: group.groupId !== null && group.members.length > 1,
      };
    },
    toggleVisibility: async (targetPool, input) => {
      const current = await withTx(targetPool, (client) => getVisibilitySettings(client, gate, input.context));
      const {
        addressVisible,
        contactsVisible,
        filesVisible,
        messagesVisible,
        manageAllowed,
        notifyOthers,
      } = current.settings;
      const updated = await updateVisibilitySettings(targetPool, audit, ring, gate, journal, {
        context: input.context,
        ifMatch: current.settingsETag,
        patch: {
          addressVisible,
          contactsVisible,
          filesVisible,
          messagesVisible,
          manageAllowed,
          notifyOthers,
          [input.field]: !current.settings[input.field],
        },
        idempotencyKey: randomUUID(),
      });
      return updated.settings;
    },
    issueGroupInvite: async (targetPool, input) => {
      if (!input.targetNumber) {
        return deny('INVALID_REQUEST');
      }
      const group = await withTx(targetPool, (client) =>
        getMyGroup(client, { ring, keySlots, gate, audit, journal }, input.context),
      );
      const issued = await inviteToGroup(
        targetPool,
        { ring, keySlots, gate, audit, journal, activityPolicy: channelActivityPolicy },
        {
          context: input.context,
          destinationKind: group.groupId ? 'EXISTING_GROUP' : 'NEW_GROUP',
          ...(group.groupId ? { groupId: group.groupId, ifMatch: group.compositionVersion } : {}),
          targetNumber: input.targetNumber,
          idempotencyKey: toDeterministicUuid(input.idempotencyKey),
        },
      );
      if (!issued.linkToken) {
        return deny('CONFLICT');
      }
      return { inviteCode: issued.linkToken };
    },
    revokeGroupInvite: async (targetPool, input) => {
      if (!UUID_RE.test(input.invitationId)) {
        return deny('INVALID_REQUEST');
      }
      // Сначала аутентифицируем читателя и проверяем gate.assertRuntimeReady через getMyGroup,
      // чтобы не допускать неаутентифицированного чтения history_group_invitations.
      const destinationVersion = await withTx(targetPool, async (client) => {
        const group = await getMyGroup(client, { ring, keySlots, gate, audit, journal }, input.context);
        const { rows: [row] } = await client.query<{ destination_version: number }>(
          `SELECT inv.destination_version
             FROM foundation.history_group_invitations inv
             LEFT JOIN foundation.channel_endpoints ce
               ON ce.connection_id = $2::uuid AND ce.subject = $3::varchar AND ce.state = 'ACTIVE'
             LEFT JOIN foundation.endpoint_bindings eb
               ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
            WHERE inv.id = $1::uuid
              AND (
                (inv.destination_kind = 'EXISTING_GROUP' AND inv.group_id = $4::uuid)
                OR (inv.destination_kind = 'NEW_GROUP' AND inv.inviter_identity_id = eb.identity_id)
              )`,
          [input.invitationId, input.context.connectionId, input.context.subject, group.groupId ?? null],
        );
        if (!row) {
          return deny('NOT_FOUND');
        }
        return row.destination_version;
      });
      await revokeInvitation(
        targetPool,
        { ring, keySlots, gate, audit, journal, activityPolicy: channelActivityPolicy },
        {
          context: input.context,
          invitationId: input.invitationId,
          idempotencyKey: toDeterministicUuid(input.idempotencyKey),
          ifMatch: String(destinationVersion),
        },
      );
    },
    removeGroupMember: async (targetPool, input) => {
      const group = await withTx(targetPool, (client) =>
        getMyGroup(client, { ring, keySlots, gate, audit, journal }, input.context),
      );
      if (!group.groupId) {
        return deny('NOT_FOUND');
      }
      await removeMember(
        targetPool,
        { ring, keySlots, gate, audit, journal },
        {
          context: input.context,
          targetIdentityId: input.memberId,
          idempotencyKey: toDeterministicUuid(input.idempotencyKey),
          confirm: true,
          ifMatch: group.compositionVersion,
        },
      );
    },
    leaveGroup: async (targetPool, input) => {
      const group = await withTx(targetPool, (client) =>
        getMyGroup(client, { ring, keySlots, gate, audit, journal }, input.context),
      );
      if (!group.groupId) {
        return deny('NOT_FOUND');
      }
      await removeMember(
        targetPool,
        { ring, keySlots, gate, audit, journal },
        {
          context: input.context,
          idempotencyKey: toDeterministicUuid(input.idempotencyKey),
          confirm: true,
          ifMatch: group.compositionVersion,
        },
      );
    },
    sendInquiryMessage: async (targetPool, input) => {
      const idempotencyKey = toDeterministicUuid(input.idempotencyKey);
      if (input.requestId === null) {
        await createGeneralInquiry(targetPool, { ring, environment, gate }, {
          context: input.context,
          text: input.text,
          idempotencyKey,
        });
        return;
      }
      const reqId = input.requestId;
      const prepared = await withTx(targetPool, async (client) => {
        const access = await authorizeClientRead(client, gate, {
          context: input.context,
          requestId: reqId,
          mode: 'READ',
        });
        const requestHandle = sealClientHandle(ring, access, {
          purpose: 'CARD_READ',
          readerIdentityId: access.reader.identityId,
          readerEndpointId: access.reader.endpointId,
        });
        return { requestHandle, cardETag: access.cardETag };
      });
      await sendClientMessage(targetPool, { ring, environment, gate, audit }, {
        context: input.context,
        requestHandle: prepared.requestHandle,
        ifMatch: prepared.cardETag,
        text: input.text,
        idempotencyKey,
      });
    },
  } satisfies MaxIdentityIntegrationPort & { readonly claimLinkWithPool: typeof claimLinkWithPool };

  return identityPort;
}

/**
 * Собирает `MaxChannelModule` для композиции `T` (`bootstrap/t-main.ts`).
 * При отсутствии `FIXLEVELUP_MAX_CONNECTIONS_JSON` маршруты всё равно монтируются в fail-closed
 * режиме (`404`/`CHANNEL_NOT_READY` на любой `connectionId`), сохраняя совместимость со стартом
 * T-процесса без секретов MAX.
 */
export function createMaxTCompositionModule(input: MaxTCompositionInput): DynamicModule {
  const env = input.env ?? process.env;
  const configuredChannelEnv = parseChannelEnvironmentFromEnv(env);
  if (configuredChannelEnv === undefined && env['NODE_ENV'] === 'production') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT is required when NODE_ENV=production');
  }
  const envAllowedCdnSuffixes = parseAllowedCdnSuffixesFromEnv(env);
  const specs = input.overrides?.connections ?? parseConnectionsFromEnv(env);
  const specMap = new Map(specs.map((s) => [s.connectionId.toLowerCase(), s]));
  const liveMaterialByConnectionId = new Map<string, ConnectionSecretMaterial>();

  const resolveConnection = async (connectionId: string): Promise<MaxResolvedConnection | null> => {
    const normalizedId = connectionId.toLowerCase();
    const spec = specMap.get(normalizedId);
    if (!spec) { return null; }
    const resolved = await resolveConnectionGateState(input.pool, spec, env, input.secretProvider);
    if (resolved !== null) {
      liveMaterialByConnectionId.set(normalizedId, resolved.material);
    }
    return resolved;
  };

  if (specMap.size === 0) {
    // Fail-closed: окружение определяется строго из FIXLEVELUP_CHANNEL_ENVIRONMENT (не из NODE_ENV).
    const expectedEnv: 'SYNTHETIC' | 'LIVE' = configuredChannelEnv ?? 'SYNTHETIC';
    if (expectedEnv === 'LIVE' && !input.offerPorts) {
      throw new Error('offerPorts is required in LIVE environment');
    }
    return MaxChannelModule.register({
      webhook: {
        resolveConnection: () => null,
        handleEvent: () => Promise.resolve({ accepted: false, screenKind: 'MAIN_MENU' }),
        miniAppContactVerifier: createMaxMiniAppContactVerifier(),
        expectedEnvironment: expectedEnv,
        logger: input.logger,
      },
      miniAppFiles: {
        pool: input.pool,
        expectedEnvironment: expectedEnv,
        resolveConnection: () => Promise.resolve(null),
        audit: createHistoryAudit(input.pool),
        gate: input.revocationGate,
        ledger: input.clientFileLedger,
        ring: loadKeyring({
          kek: [{ keyId: 'unconfigured-kek', secretHex: '0'.repeat(64) }],
          hmac: [{ keyId: 'unconfigured-hmac', secretHex: '1'.repeat(64) }],
          activeKekId: 'unconfigured-kek',
          activeHmacKeyId: 'unconfigured-hmac',
        }),
        storage: unavailableStorage(),
        fStorageReader: () => Promise.reject(new Error('MAX client files not configured')),
      },
    });
  }

  const ring = input.overrides?.keyring ?? parseKeyringFromEnv(env);
  const hasLive = specs.some((s) => s.environment === 'LIVE');
  const hasSynthetic = specs.some((s) => s.environment === 'SYNTHETIC');
  if (hasLive && hasSynthetic) {
    throw new Error('Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON: mixing LIVE and SYNTHETIC environments is forbidden');
  }
  const specEnv: 'SYNTHETIC' | 'LIVE' = hasLive ? 'LIVE' : 'SYNTHETIC';
  if (configuredChannelEnv === undefined && specEnv === 'LIVE') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT=LIVE is required for LIVE MAX connections');
  }
  if (configuredChannelEnv !== undefined && configuredChannelEnv !== specEnv) {
    throw new Error(
      `Invalid FIXLEVELUP_CHANNEL_ENVIRONMENT (${configuredChannelEnv}): conflicts with MAX connections (${specEnv})`,
    );
  }
  const expectedEnv: 'SYNTHETIC' | 'LIVE' = configuredChannelEnv ?? specEnv;
  if (expectedEnv === 'LIVE' && !input.offerPorts) {
    throw new Error('offerPorts is required in LIVE environment');
  }
  let cachedKeySlots: Promise<PayloadKeySlots> | undefined = input.overrides?.keySlots
    ? Promise.resolve(input.overrides.keySlots)
    : undefined;
  const getKeySlots = (): Promise<PayloadKeySlots> => {
    if (cachedKeySlots) { return cachedKeySlots; }
    const dir = env['FIXLEVELUP_MAX_KEY_SLOTS_DIR'];
    if (!dir) { return Promise.reject(new Error('FIXLEVELUP_MAX_KEY_SLOTS_DIR is required')); }
    cachedKeySlots = openPayloadKeyDirectory(dir, expectedEnv);
    return cachedKeySlots;
  };
  const keySlotsProxy: PayloadKeySlots = {
    environment: expectedEnv,
    create: async (ref, wrap) => (await getKeySlots()).create(ref, wrap),
    read: async (ref) => (await getKeySlots()).read(ref),
  };

  const cipher = createChannelInlineCipher(ring);
  const inboxRepo = new MaxInboxRepository(cipher);
  const builderStore = createIntakeBuilderStore(input.pool, cipher, { ttlMs: MAX_A2_PROOF_TTL_MS });
  const cardStore = createPgLivingCardStateStore(input.pool);
  const uiActions = createPgUiActionStore(input.pool);
  let syntheticMsgSeq = 0;
  const apiClient = input.overrides?.client ?? (
    expectedEnv === 'SYNTHETIC' && !env['FIXLEVELUP_MAX_API_BASE_URL']
      ? new MaxBotApiClient({
          fetchImpl: () => {
            syntheticMsgSeq += 1;
            const mid = `syn-msg-${String(syntheticMsgSeq)}`;
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: { get: () => 'application/json' },
              text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid } } })),
            });
          },
        })
      : new MaxBotApiClient({
          ...(env['FIXLEVELUP_MAX_API_BASE_URL'] ? { apiBaseUrl: env['FIXLEVELUP_MAX_API_BASE_URL'] } : {}),
        })
  );
  const audit = createHistoryAudit(input.pool);
  const ownedS3Storage = input.overrides?.storage ? null : createS3ClientFileStorageFromEnv(env);
  const storage = input.overrides?.storage ?? ownedS3Storage ?? unavailableStorage();
  const sanitizer = input.overrides?.sanitizer ?? createSharpClientFileSanitizer();
  const quarantineBucket = env['FIXLEVELUP_MAX_QUARANTINE_BUCKET'] ?? 'client-files-quarantine';
  const sanitizedBucket = env['FIXLEVELUP_MAX_SANITIZED_BUCKET'] ?? 'client-files-sanitized';
  const configuredPolicyId = env['FIXLEVELUP_MAX_POLICY_ID'];
  const filesPorts: ClientFilesServicePorts = {
    ring,
    keySlots: keySlotsProxy,
    environment: expectedEnv,
    gate: input.revocationGate,
    audit,
    journal: input.revocationJournal,
    activityPolicy: channelActivityPolicy,
    storage,
    ledger: input.clientFileLedger,
    sanitizer,
    quarantineBucket,
    sanitizedBucket,
    fStorageReader: input.overrides?.fStorageReader ?? ((bucket, key) => storage.getObject(bucket, key)),
  };

  const identity = buildDomainIdentityPort({
    pool: input.pool,
    ring,
    gate: input.revocationGate,
    journal: input.revocationJournal,
    keySlots: keySlotsProxy,
    environment: expectedEnv,
    configuredPolicyId,
    offerPorts: input.offerPorts,
  });

  const estimatePreviewSource = createPgEstimatePreviewSource(input.pool);
  const loadWizardOptions = (): Promise<MaxWizardCatalogConfig> => loadWizardCatalogOptionsFromDb(input.pool);

  const openDraftWithPool = async (req: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly idempotencyKey: string;
  }): Promise<{ readonly draftId: string }> => {
    const consentDocVersionId = await withTx(input.pool, (c2) => readLegalConsentVersionId(c2, 'REQUEST_PROCESSING'));
    const opened = await openClientIntakeDraft(input.pool, filesPorts, {
      context: req.context,
      proof: req.proof,
      documentVersionId: consentDocVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: req.idempotencyKey,
    });
    return { draftId: opened.draftId };
  };

  const uploadPhotoWithPool = async (req: {
    readonly context: P07ChannelContext;
    readonly draftId: string;
    readonly attachment: DownloadedAttachment;
    readonly idempotencyKey: string;
  }): Promise<{ readonly intentId: string; readonly published: boolean; readonly rejected: boolean }> => {
    const intent = await createClientFileIntent(input.pool, filesPorts, {
      context: req.context,
      draftId: req.draftId,
      declaredMime: req.attachment.declaredMime ?? 'image/jpeg',
      declaredBytes: req.attachment.byteSize,
      idempotencyKey: req.idempotencyKey,
    });
    await uploadClientFileAttempt(input.pool, filesPorts, {
      context: req.context,
      intentId: intent.intentId,
      rawBytes: req.attachment.bytes,
    });
    const pub = await processAndPublishClientFile(input.pool, filesPorts, intent.intentId);
    return {
      intentId: intent.intentId,
      published: pub.state === 'READY',
      rejected: pub.state === 'REJECTED',
    };
  };

  const attachments = {
    openDraft: () => Promise.reject(new Error('Use openDraftWithPool outside an active DB transaction')),
    uploadPhoto: () => Promise.reject(new Error('Use uploadPhotoWithPool outside an active DB transaction')),
    openDraftWithPool,
    uploadPhotoWithPool,
    listReadyIntentIds: async (client: PoolClient, draftId: string) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM foundation.client_file_intents
          WHERE draft_id = $1::uuid AND state = 'READY'
          ORDER BY created_at ASC, id ASC`,
        [draftId],
      );
      return rows.map((r) => r.id);
    },
  };

  const webPublicOrigin = env['FIXLEVELUP_WEB_ORIGIN'] ?? 'https://fixlevelup.ru';
  const miniappOrigin = env['FIXLEVELUP_MINIAPP_ORIGIN'] ?? 'https://app.fixlevelup.ru';
  /**
   * Username бота для кнопок `open_app` (`Q21`). Живая проверка MAX Bot API
   * 08.12.2026: `web_app` принимает только имя бота, URL шторки отвергается с
   * `404 not.found`, поэтому без этой переменной кнопки «открыть шторку» в
   * `LIVE` нерабочие. Значение совпадает с `external_connection_id` подключения.
   */
  const maxBotUsername = (() => {
    const raw = env['FIXLEVELUP_MAX_BOT_USERNAME'];
    if (raw === undefined) { return undefined; }
    const trimmed = raw.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_]{2,63}$/u.test(trimmed)) {
      throw new Error('Invalid FIXLEVELUP_MAX_BOT_USERNAME: expected bot username');
    }
    return trimmed;
  })();
  const serviceByConnectionId = new Map<string, MaxConversationService>();
  const adapterByConnectionId = new Map<string, MaxChannelAdapter>();
  const miniAppVerifyOptionsByConnectionId = new Map<string, MiniAppVerifyOptions>();
  for (const spec of specs) {
    const normalizedConnectionId = spec.connectionId.toLowerCase();
    const material = resolveSpecMaterialSync(spec, env, input.secretProvider);
    liveMaterialByConnectionId.set(normalizedConnectionId, material);
    const resolveMaterial = (): ConnectionSecretMaterial =>
      liveMaterialByConnectionId.get(normalizedConnectionId) ?? material;
    const mergedAdapterConfig: Partial<MaxAdapterConfig> = {
      webPublicOrigin,
      miniappOrigin,
      ...(maxBotUsername !== undefined ? { botUsername: maxBotUsername } : {}),
      ...(envAllowedCdnSuffixes !== undefined ? { allowedCdnHostSuffixes: envAllowedCdnSuffixes } : {}),
      ...spec.config,
    };
    const perConnectionVerifyOptions: MiniAppVerifyOptions = {
      ...(mergedAdapterConfig.miniAppAuthMaxAgeSec !== undefined
        ? { maxAgeSec: mergedAdapterConfig.miniAppAuthMaxAgeSec }
        : {}),
      ...(mergedAdapterConfig.miniAppAuthFutureSkewSec !== undefined
        ? { futureSkewSec: mergedAdapterConfig.miniAppAuthFutureSkewSec }
        : {}),
    };
    if (perConnectionVerifyOptions.maxAgeSec !== undefined || perConnectionVerifyOptions.futureSkewSec !== undefined) {
      miniAppVerifyOptionsByConnectionId.set(normalizedConnectionId, perConnectionVerifyOptions);
    }
    adapterByConnectionId.set(
      normalizedConnectionId,
      new MaxChannelAdapter({
        material,
        resolveMaterial,
        client: apiClient,
        config: mergedAdapterConfig,
        pool: input.pool,
        logger: input.logger,
        cdnDeps: input.overrides?.cdnDeps,
      }),
    );
    serviceByConnectionId.set(
      normalizedConnectionId,
      new MaxConversationService({
        pool: input.pool,
        material,
        resolveMaterial,
        config: {
          ...mergedAdapterConfig,
          forceLocalOnly: spec.forceLocalOnly === true,
        },
        client: apiClient,
        cardStore,
        uiActions,
        inboxRepo,
        builderStore,
        logger: input.logger,
        loadWizardOptions,
        estimatePreviewSource,
        consentProvider: async () => {
          const versionId = await withTx(input.pool, (client) => readLegalConsentVersionId(client, 'REQUEST_PROCESSING'));
          return { documentVersionId: versionId, evidenceRef: randomUUID() };
        },
        admitProof: async (client: PoolClient, req) => {
          const adm = await ProofAdmissionService.admitForEvent(client, {
            connectionId: req.connectionId,
            externalEventId: req.externalEventId,
            issuedAt: req.issuedAt,
            receivedAt: req.receivedAt,
          });
          return { admission: adm.admission, admissionRecordId: adm.admissionRecordId ?? randomUUID() };
        },
        identity,
        attachments,
        ...(input.overrides?.onStaffAlertLinkCode
          ? { onStaffAlertLinkCode: input.overrides.onStaffAlertLinkCode }
          : {}),
      }),
    );
  }

  const defaultMiniAppContactVerifier = createMaxMiniAppContactVerifier();
  const miniAppContactVerifierByConnectionId = new Map(
    [...miniAppVerifyOptionsByConnectionId.entries()].map(([connId, opts]) => [
      connId,
      createMaxMiniAppContactVerifier(opts),
    ]),
  );

  return MaxChannelModule.register({
    adapters: adapterByConnectionId,
    drain: async () => {
      await Promise.all([...serviceByConnectionId.values()].map((s) => s.whenIdle()));
    },
    close: () => {
      ownedS3Storage?.destroy?.();
    },
    webhook: {
      resolveConnection,
      handleEvent: async (event: VerifiedEvent, metadata: MaxEnvelopeMetadata, options?: MaxEventHandleOptions) => {
        const svc = serviceByConnectionId.get(event.connectionId.toLowerCase());
        if (!svc) {
          throw new Error(`No MaxConversationService for connection ${event.connectionId}`);
        }
        return svc.handleVerifiedEvent(event, metadata, options);
      },
      acceptAndDispatch: async (event: VerifiedEvent, metadata: MaxEnvelopeMetadata, options?: MaxEventHandleOptions) => {
        const svc = serviceByConnectionId.get(event.connectionId.toLowerCase());
        if (!svc) {
          throw new Error(`No MaxConversationService for connection ${event.connectionId}`);
        }
        return svc.acceptAndDispatch(event, metadata, options);
      },
      miniAppContactVerifier: {
        verifyAndNormalizeContact(material, payload) {
          const verifier = miniAppContactVerifierByConnectionId.get(material.connectionId.toLowerCase())
            ?? defaultMiniAppContactVerifier;
          return verifier.verifyAndNormalizeContact(material, payload);
        },
      },
      /**
       * Определение подключения по подписанному `initData`.
       *
       * Зачем: у бота MAX есть собственная кнопка запуска мини-приложения, она
       * открывает URL напрямую — без `?startapp=`. Тогда `connectionId` в ссылке
       * отсутствует, и шторка не знает, к какому подключению обращаться
       * (живая проверка 09.12.2026).
       *
       * Доверять клиенту нельзя, поэтому подключение определяется перебором
       * настроенных ботов: HMAC `initData` сходится ровно с одним токеном.
       * Побочный эффект — `EXPIRED` отсекается отдельно от `INVALID`: если
       * подпись сошлась, но окно времени истекло, клиент получит `401` с кодом
       * `MINIAPP_INIT_DATA_EXPIRED`, а не «неизвестное подключение».
       */
      resolveConnectionByInitData: async (initData: string) => {
        let sawExpired = false;
        for (const spec of specs) {
          const normalizedId = spec.connectionId.toLowerCase();
          let resolved: MaxResolvedConnection | null;
          try {
            resolved = await resolveConnection(normalizedId);
          } catch {
            continue;
          }
          if (resolved === null || resolved.state !== 'ACTIVE' || resolved.maintenance === true) {
            continue;
          }
          const accessToken = resolved.material.accessToken;
          if (typeof accessToken !== 'string' || accessToken.length === 0) { continue; }
          try {
            const verified = verifyMaxMiniAppInitData(accessToken, initData);
            // Личная карточка не должна уходить в групповой чат (`MAX_MINIAPP_CONTACT`):
            // `chatAddress` берётся только для диалога.
            const isPrivateChat = verified.chatType === null || verified.chatType === 'dialog';
            const chatAddress = isPrivateChat && typeof verified.chatId === 'string' && verified.chatId.length > 0
              ? verified.chatId
              : undefined;
            return {
              connectionId: normalizedId,
              subject: verified.userId,
              ...(chatAddress !== undefined ? { chatAddress } : {}),
            };
          } catch (error) {
            // `verifyMaxMiniAppInitData` проверяет HMAC ДО окна времени, поэтому
            // `EXPIRED` означает «это наш бот, но данные просрочены».
            if (error instanceof MaxProofError && error.code === 'MINIAPP_INIT_DATA_EXPIRED') {
              sawExpired = true;
            }
            continue;
          }
        }
        if (sawExpired) { throw new MaxProofError('MINIAPP_INIT_DATA_EXPIRED'); }
        return null;
      },
      resolveChatAddress: async (connectionId: string, subject: string) => {
        return withTx(input.pool, async (client) => {
          const { rows: [cardRow] } = await client.query<{ chat_address: string }>(
            `SELECT lc.chat_address
               FROM foundation.channel_living_cards lc
               JOIN foundation.channel_endpoints ce ON ce.id = lc.endpoint_id
              WHERE lc.connection_id = $1::uuid
                AND ce.connection_id = $1::uuid
                AND ce.subject = $2::varchar
                AND lc.chat_address NOT LIKE 'user:%'
              ORDER BY lc.state_version DESC
              LIMIT 1`,
            [connectionId, subject],
          );
          if (cardRow?.chat_address) {
            return cardRow.chat_address;
          }
          const { rows: [inboxRow] } = await client.query<{ chat_address: string }>(
            `SELECT chat_address
               FROM foundation.channel_inbox
              WHERE connection_id = $1::uuid
                AND subject = $2::varchar
                AND state = 'PROCESSED'
                AND chat_address NOT LIKE 'user:%'
              ORDER BY received_at DESC
              LIMIT 1`,
            [connectionId, subject],
          );
          return inboxRow?.chat_address ?? null;
        });
      },
      expectedEnvironment: expectedEnv,
      logger: input.logger,
    },
    miniAppFiles: {
      pool: input.pool,
      expectedEnvironment: expectedEnv,
      resolveConnection: async (id) => {
        const resolved = await resolveConnection(id);
        if (!resolved) { return null; }
        return {
          material: resolved.material,
          state: resolved.state,
          maintenance: resolved.maintenance === true,
          verifyOptions: miniAppVerifyOptionsByConnectionId.get(id.toLowerCase()),
        };
      },
      ...filesPorts,
    },
  });
}
