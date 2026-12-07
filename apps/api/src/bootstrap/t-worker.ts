/**
 * P07-MAX-LIVE + STAFF-PWA-CORE · Mode A T-only worker entrypoint
 * (`apps/api/src/bootstrap/t-worker.ts`, docs/P07-MAX-LIVE-CONTRACT.md §1.1, §2.2, §4.2).
 *
 * Вызывает `WorkerModule.register(database, admission, preliminaryKeys, notifications)`
 * напрямую без правок в `worker.module.ts`, `bootstrap/factories.ts` или `bootstrap/worker.ts`.
 * Объединяет `createStaffNotificationPort` (включая `MAX_MIRROR`) и `P07-05`
 * `OutboxNotificationPort` через `composeOutboxNotificationPorts(...)`.
 * Остаётся исключённым из `R` (`tsconfig.build.json` / `build-release.mjs`).
 */
import 'reflect-metadata';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NestFactory } from '@nestjs/core';
import type { Pool } from 'pg';
import { loadLiveLegalDocumentsForDigest } from '../channels/live/legal-documents-seed.js';
import {
  SECRET_REF_PATTERN,
  resolveConnectionSecretMaterialSync,
} from '../channels/live/secret-provider.js';
import { assertLiveTlsPreflight } from '../channels/live/tls-trust.js';
import { MaxChannelAdapter } from '../channels/max/max.adapter.js';
import { MaxBotApiClient } from '../channels/max/max.client.js';
import { MAX_DEFAULT_API_BASE_URL, MAX_PROVIDER } from '../channels/max/max.types.js';
import { VkChannelAdapter } from '../channels/vk/vk.adapter.js';
import { VkBotApiClient } from '../channels/vk/vk.client.js';
import { VK_API_VERSION, VK_DEFAULT_API_BASE_URL, VK_PROVIDER } from '../channels/vk/vk.types.js';
import type { ConnectionSecretMaterial } from '../channels/shared/ports.js';
import { createPayloadDecryptor } from '../contact-tasks/envelope.js';
import { RevocationRuntimeGate } from '../history/revocation/reconciler.js';
import { admittedPool } from '../infrastructure/admission/pool-guard.js';
import { admitProcess, ProcessAdmissionError } from '../infrastructure/admission/process-admission.js';
import { loadRuntimeAdmission } from '../infrastructure/admission/runtime-admission.js';
import { loadPreliminaryKeyAvailability } from '../infrastructure/database/preliminary-maintenance.js';
import { loadDatabaseConfig } from '../infrastructure/database/runtime-database.js';
import type { OutboxHandler, OutboxNotificationPort } from '../infrastructure/outbox/outbox-worker.js';
import { createWorkerNotificationPort } from '../notifications/index.js';
import {
  DEFAULT_NOTIFICATION_TIMING,
  type Adapter,
  type AdapterRegistryPort,
  type NotificationTimingConfig,
} from '../notifications/ports.js';
import {
  Q18_3_PRODUCTION_POLICY,
  assertQ182TextsDigest,
  assertQ183PolicyDigest,
  createProductionTemplates,
} from '../notifications/production-templates.js';
import { loadKeyring, type KeyringConfig } from '../requests/crypto/keyring.js';
import { loadConfig } from '../runtime/config.js';
import { registerShutdown } from '../runtime/lifecycle.js';
import { SafeLogger } from '../runtime/safe-logger.js';
import {
  createMaxMirrorSender,
  loadMaxAlertConnectionsFromEnv,
} from '../staff-notifications/alert-channels-bridge/max-alert-bridge.js';
import { createStaffNotificationPort, loadStaffWebPushConfig } from '../staff-notifications/index.js';
import { WorkerModule } from '../worker.module.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/**
 * Безопасно объединяет несколько `OutboxNotificationPort` (например, P07-05 и STAFF-PWA-CORE):
 *   - fail-closed при коллизии `eventType` в `bind(store)`;
 *   - делегирует `sweep(pool)` всем портам последовательно;
 *   - сохраняет неуменьшаемый `leaseMs = Math.max(...)`.
 */
export function composeOutboxNotificationPorts(
  ports: readonly (OutboxNotificationPort | undefined)[],
): OutboxNotificationPort | undefined {
  const active = ports.filter((port): port is OutboxNotificationPort => port !== undefined);
  if (active.length === 0) {
    return undefined;
  }

  const explicitLeases = active
    .map((p) => p.leaseMs)
    .filter((v): v is number => typeof v === 'number');
  const leaseMs = explicitLeases.length === 0
    ? undefined
    : active.reduce(
        (max, p) => Math.max(max, p.leaseMs ?? DEFAULT_NOTIFICATION_TIMING.leaseMs),
        0,
      );

  return {
    ...(leaseMs !== undefined ? { leaseMs } : {}),
    bind(store) {
      const merged = new Map<string, OutboxHandler>();
      for (const port of active) {
        const entries = port.bind(store);
        for (const [eventType, handler] of entries) {
          if (merged.has(eventType)) {
            throw new Error(`Duplicate outbox notification handler for eventType: ${eventType}`);
          }
          merged.set(eventType, handler);
        }
      }
      return merged;
    },
    async sweep(pool) {
      for (const port of active) {
        await port.sweep(pool);
      }
    },
  };
}

export function parseWorkerChannelEnvironment(env: NodeJS.ProcessEnv): 'SYNTHETIC' | 'LIVE' {
  const raw = env['FIXLEVELUP_CHANNEL_ENVIRONMENT']?.trim();
  if (raw !== 'SYNTHETIC' && raw !== 'LIVE') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT must be SYNTHETIC or LIVE');
  }
  return raw;
}

export function parseNotificationsSince(env: NodeJS.ProcessEnv): string {
  const raw = env['FIXLEVELUP_NOTIFICATIONS_SINCE']?.trim();
  if (!raw) {
    throw new Error('FIXLEVELUP_NOTIFICATIONS_SINCE is required for T worker');
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error('Invalid FIXLEVELUP_NOTIFICATIONS_SINCE: expected ISO timestamp');
  }
  return new Date(parsed).toISOString();
}

function loadWorkerKeyring(env: NodeJS.ProcessEnv): KeyringConfig {
  const raw = env['FIXLEVELUP_CHANNEL_KEYRING_JSON'] ?? env['FIXLEVELUP_MAX_KEYRING_JSON'];
  if (!raw || raw.trim().length === 0) {
    throw new Error('FIXLEVELUP_CHANNEL_KEYRING_JSON or FIXLEVELUP_MAX_KEYRING_JSON is required');
  }
  const spec = JSON.parse(raw) as Parameters<typeof loadKeyring>[0];
  return loadKeyring(spec);
}

function collectWebhookSecrets(obj: Record<string, unknown>): string[] {
  const rawActive = obj['activeWebhookSecrets'];
  const webhookSecret = obj['webhookSecret'];
  const secrets: string[] = [];
  if (Array.isArray(rawActive)) {
    for (const s of rawActive) {
      if (typeof s === 'string' && s.length > 0 && !secrets.includes(s)) {
        secrets.push(s);
      }
    }
  }
  if (typeof webhookSecret === 'string' && webhookSecret.length > 0 && !secrets.includes(webhookSecret)) {
    secrets.unshift(webhookSecret);
  }
  return secrets;
}

export function buildTWorkerAdapterRegistry(
  env: NodeJS.ProcessEnv,
  expectedEnv: 'SYNTHETIC' | 'LIVE',
  logger: SafeLogger,
  extraAdapters?: ReadonlyMap<string, Adapter>,
  pool?: Pick<Pool, 'connect'>,
): AdapterRegistryPort {
  const adapters = new Map<string, Adapter>();
  if (extraAdapters) {
    for (const [id, adapter] of extraAdapters) {
      adapters.set(id.toLowerCase(), adapter);
    }
  }

  const rawMax = env['FIXLEVELUP_MAX_CONNECTIONS_JSON'];
  if (rawMax && rawMax.trim().length > 0) {
    const parsed = JSON.parse(rawMax) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON: expected array');
    }
    const maxClient = new MaxBotApiClient({
      apiBaseUrl: env['FIXLEVELUP_MAX_API_BASE_URL'] ?? MAX_DEFAULT_API_BASE_URL,
    });
    for (const [idx, entry] of parsed.entries()) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]`);
      }
      const obj = entry as Record<string, unknown>;
      const connectionId = obj['connectionId'];
      const environment = obj['environment'];
      if (typeof connectionId !== 'string' || !UUID_RE.test(connectionId) || (environment !== 'SYNTHETIC' && environment !== 'LIVE')) {
        throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]`);
      }
      if (environment !== expectedEnv) {
        throw new Error(`MAX connection ${connectionId} environment (${environment}) disagrees with ${expectedEnv}`);
      }
      const normalizedId = connectionId.toLowerCase();
      const secretRef = obj['secretRef'];
      let material: ConnectionSecretMaterial;
      if (typeof secretRef === 'string' && secretRef.trim().length > 0) {
        const trimmedRef = secretRef.trim();
        if (!SECRET_REF_PATTERN.test(trimmedRef)) {
          throw new Error(`Invalid secretRef in FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]`);
        }
        material = resolveConnectionSecretMaterialSync(
          { connectionId: normalizedId, provider: MAX_PROVIDER, environment, secretRef: trimmedRef },
          { env },
        );
      } else {
        const accessToken = obj['accessToken'];
        const secrets = collectWebhookSecrets(obj);
        if (typeof accessToken !== 'string' || accessToken.length === 0 || secrets.length === 0) {
          throw new Error(`Missing credentials in FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]`);
        }
        material = Object.freeze({
          connectionId: normalizedId,
          provider: MAX_PROVIDER,
          environment,
          activeWebhookSecrets: Object.freeze(secrets),
          accessToken,
        });
      }
      adapters.set(
        normalizedId,
        new MaxChannelAdapter({
          material,
          client: maxClient,
          pool,
          logger,
        }),
      );
    }
  }

  const rawVk = env['FIXLEVELUP_VK_CONNECTIONS_JSON'];
  if (rawVk && rawVk.trim().length > 0) {
    const parsed = JSON.parse(rawVk) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('Invalid FIXLEVELUP_VK_CONNECTIONS_JSON: expected array');
    }
    const vkClient = new VkBotApiClient({
      apiBaseUrl: env['FIXLEVELUP_VK_API_BASE_URL'] ?? VK_DEFAULT_API_BASE_URL,
    });
    const defaultWebOrigin = env['FIXLEVELUP_WEB_ORIGIN'] ?? 'https://fixlevelup.ru';
    const defaultMiniappOrigin = env['FIXLEVELUP_MINIAPP_ORIGIN'] ?? 'https://app.fixlevelup.ru';
    for (const [idx, entry] of parsed.entries()) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}]`);
      }
      const obj = entry as Record<string, unknown>;
      const connectionId = obj['connectionId'];
      const environment = obj['environment'];
      if (typeof connectionId !== 'string' || !UUID_RE.test(connectionId) || (environment !== 'SYNTHETIC' && environment !== 'LIVE')) {
        throw new Error(`Invalid FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}]`);
      }
      if (environment !== expectedEnv) {
        throw new Error(`VK connection ${connectionId} environment (${environment}) disagrees with ${expectedEnv}`);
      }
      const normalizedId = connectionId.toLowerCase();
      const secretRef = obj['secretRef'];
      let material: ConnectionSecretMaterial;
      if (typeof secretRef === 'string' && secretRef.trim().length > 0) {
        const trimmedRef = secretRef.trim();
        if (!SECRET_REF_PATTERN.test(trimmedRef)) {
          throw new Error(`Invalid secretRef in FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}]`);
        }
        material = resolveConnectionSecretMaterialSync(
          { connectionId: normalizedId, provider: VK_PROVIDER, environment, secretRef: trimmedRef },
          { env },
        );
      } else {
        const groupId = obj['groupId'];
        const confirmationToken = obj['confirmationToken'];
        const accessToken = obj['accessToken'];
        const appSecret = obj['appSecret'];
        const secrets = collectWebhookSecrets(obj);
        if (
          typeof groupId !== 'string' || groupId.length === 0
          || typeof confirmationToken !== 'string' || confirmationToken.length === 0
          || typeof accessToken !== 'string' || accessToken.length === 0
          || secrets.length === 0
        ) {
          throw new Error(`Missing credentials in FIXLEVELUP_VK_CONNECTIONS_JSON[${String(idx)}]`);
        }
        material = Object.freeze({
          connectionId: normalizedId,
          provider: VK_PROVIDER,
          environment,
          activeWebhookSecrets: Object.freeze(secrets),
          groupId,
          confirmationToken,
          accessToken,
          ...(typeof appSecret === 'string' && appSecret.length > 0 ? { appSecret } : {}),
        });
      }
      const webPublicOrigin = typeof obj['webPublicOrigin'] === 'string' && obj['webPublicOrigin'].length > 0
        ? obj['webPublicOrigin']
        : defaultWebOrigin;
      const miniappOrigin = typeof obj['miniappOrigin'] === 'string' && obj['miniappOrigin'].length > 0
        ? obj['miniappOrigin']
        : defaultMiniappOrigin;
      const expectedAppId = typeof obj['expectedAppId'] === 'string' && obj['expectedAppId'].length > 0
        ? obj['expectedAppId']
        : undefined;
      const vkContactProofEnabled = obj['vkContactProofEnabled'] === true;
      const vkPhoneVerifiedField = obj['vkPhoneVerifiedField'] === 'is_verified' || obj['vkPhoneVerifiedField'] === 'isValid'
        ? obj['vkPhoneVerifiedField']
        : undefined;

      adapters.set(
        normalizedId,
        new VkChannelAdapter({
          config: {
            connectionId: material.connectionId,
            environment: material.environment,
            groupId: material.groupId,
            activeWebhookSecrets: material.activeWebhookSecrets,
            confirmationToken: material.confirmationToken ?? '',
            apiVersion: VK_API_VERSION,
            accessToken: material.accessToken ?? '',
            webPublicOrigin,
            miniappOrigin,
            ...(expectedAppId !== undefined ? { expectedAppId } : {}),
            ...(material.appSecret !== undefined ? { appSecret: material.appSecret } : {}),
            ...(vkContactProofEnabled ? { vkContactProofEnabled: true } : {}),
            ...(vkPhoneVerifiedField !== undefined ? { vkPhoneVerifiedField } : {}),
          },
          client: vkClient,
          pool,
          logger,
        }),
      );
    }
  }

  return {
    forConnection(connectionId: string): Adapter | undefined {
      return adapters.get(connectionId.toLowerCase());
    },
  };
}

export async function attachWorkerRevocationGate(
  pool: Pick<Pool, 'query'>,
  gate: RevocationRuntimeGate,
): Promise<string> {
  const { rows: [state] } = await pool.query<{
    runtime_ready: boolean;
    boot_token: string | null;
    reconciled_db_oid: string | null;
    reconciled_postmaster_start: string | null;
    db_oid: string | null;
    postmaster_start: string | null;
    db_matches?: boolean | undefined;
  }>(
    `SELECT r.runtime_ready,
            r.boot_token::text AS boot_token,
            r.reconciled_db_oid::text AS reconciled_db_oid,
            r.reconciled_postmaster_start::text AS reconciled_postmaster_start,
            (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()) AS db_oid,
            pg_catalog.pg_postmaster_start_time()::text AS postmaster_start,
            (r.reconciled_db_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
             AND r.reconciled_postmaster_start = pg_catalog.pg_postmaster_start_time()) AS db_matches
       FROM foundation.restore_reconciliation_state r
      WHERE r.singleton = true`,
  );
  if (
    !state
    || !state.runtime_ready
    || state.boot_token === null
    || state.boot_token.length === 0
    || state.reconciled_db_oid === null
    || state.reconciled_postmaster_start === null
    || state.db_oid === null
    || state.postmaster_start === null
    || state.reconciled_db_oid !== state.db_oid
    || state.reconciled_postmaster_start !== state.postmaster_start
    || state.db_matches === false
  ) {
    throw new Error('RevocationRuntimeGate is not ready for t-worker');
  }
  gate.markReady(state.boot_token);
  return state.boot_token;
}

export interface BuildTWorkerNotificationPortOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly pool: Pick<Pool, 'connect'>;
  readonly gate: RevocationRuntimeGate;
  readonly logger: SafeLogger;
  readonly adapters?: AdapterRegistryPort | undefined;
  readonly keyring?: KeyringConfig | undefined;
  readonly timing?: Partial<NotificationTimingConfig> | undefined;
  readonly additionalPorts?: readonly (OutboxNotificationPort | undefined)[] | undefined;
}

/**
 * Проверяет ворота `TLS` / `Q18-2` / `Q18-3` и собирает боевой `OutboxNotificationPort`
 * с `createProductionTemplates()`, `gate: RevocationRuntimeGate`,
 * `payloadDecryptor: createPayloadDecryptor(ring, environment)` и `notificationsSince`.
 */
export async function buildTWorkerNotificationPort(
  options: BuildTWorkerNotificationPortOptions,
): Promise<OutboxNotificationPort> {
  const { env, pool, gate, logger } = options;
  const environment = parseWorkerChannelEnvironment(env);
  const notificationsSince = parseNotificationsSince(env);

  if (environment === 'LIVE') {
    assertLiveTlsPreflight({ env });
    assertQ183PolicyDigest(env['FIXLEVELUP_Q18_3_POLICY_DIGEST'], Q18_3_PRODUCTION_POLICY);
    const client = await pool.connect();
    try {
      const legalDocs = await loadLiveLegalDocumentsForDigest(client);
      assertQ182TextsDigest(env['FIXLEVELUP_Q18_2_TEXTS_DIGEST'], legalDocs);
    } finally {
      client.release();
    }
  } else {
    if (env['FIXLEVELUP_Q18_3_POLICY_DIGEST']) {
      assertQ183PolicyDigest(env['FIXLEVELUP_Q18_3_POLICY_DIGEST'], Q18_3_PRODUCTION_POLICY);
    }
    if (env['FIXLEVELUP_Q18_2_TEXTS_DIGEST']) {
      const client = await pool.connect();
      try {
        const legalDocs = await loadLiveLegalDocumentsForDigest(client);
        assertQ182TextsDigest(env['FIXLEVELUP_Q18_2_TEXTS_DIGEST'], legalDocs);
      } finally {
        client.release();
      }
    }
  }

  const ring = options.keyring ?? loadWorkerKeyring(env);
  const payloadDecryptor = createPayloadDecryptor(ring, environment);
  const adapters = options.adapters ?? buildTWorkerAdapterRegistry(env, environment, logger, undefined, pool);
  const templates = createProductionTemplates();

  const p07Port = createWorkerNotificationPort({
    adapters,
    templates,
    gate,
    payloadDecryptor,
    notificationsSince,
    timing: options.timing ?? Q18_3_PRODUCTION_POLICY.timing,
  });
  if (!p07Port) {
    throw new Error('createWorkerNotificationPort returned undefined despite notificationsSince');
  }

  const composed = composeOutboxNotificationPorts([p07Port, ...(options.additionalPorts ?? [])]);
  if (!composed) {
    throw new Error('Failed to compose worker notification port');
  }
  return composed;
}

function isDirectCliInvocation(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1 || process.env['VITEST'] === 'true') {
    return false;
  }
  return pathToFileURL(resolve(argv1)).href === metaUrl;
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  const logger = new SafeLogger('worker');
  const STAGE_DONE = new Error('admission-stage-logged');
  try {
    const config = loadConfig(process.env);
    const database = loadDatabaseConfig(process.env);
    let admission;
    try {
      admission = loadRuntimeAdmission(process.env, { database, requiredConsumer: 'WORKER' });
    } catch {
      logger.event('admission_missing');
      throw STAGE_DONE;
    }
    let authorization;
    try {
      authorization = await admitProcess(admission, {
        database,
        approvalTimeoutMs: Number(process.env['LAUNCH_APPROVAL_TIMEOUT_MS'] ?? 10_000),
      });
    } catch (error) {
      logger.event(error instanceof ProcessAdmissionError ? 'admission_denied' : 'startup_failed');
      throw STAGE_DONE;
    }

    const pushConfig = loadStaffWebPushConfig(process.env);
    const maxConnections = loadMaxAlertConnectionsFromEnv(process.env);
    const mirrorSender = maxConnections.length > 0
      ? createMaxMirrorSender(maxConnections, {
          ...(process.env['FIXLEVELUP_MAX_API_BASE_URL']
            ? { apiBaseUrl: process.env['FIXLEVELUP_MAX_API_BASE_URL'] }
            : {}),
        })
      : undefined;
    const allowTestLoopback = process.env['NODE_ENV'] === 'test' && process.env['STAFF_WEB_PUSH_TEST_LOOPBACK'] === '1';
    const staffPort = createStaffNotificationPort({ pushConfig, mirrorSender, allowTestLoopback });

    const pool = admittedPool({ authorization, kind: 'WORKER' }, database, {
      max: 4,
      application_name: 'fixlevelup-t-worker-bootstrap',
    });
    pool.on('error', () => undefined);
    let shutdownRegistered = false;
    try {
      const gate = new RevocationRuntimeGate();
      await attachWorkerRevocationGate(pool, gate);
      const notifications = await buildTWorkerNotificationPort({
        env: process.env,
        pool,
        gate,
        logger,
        additionalPorts: [staffPort],
      });

      const preliminaryKeys = authorization.admission.binding.profile === 'P07'
        ? loadPreliminaryKeyAvailability(process.env)
        : undefined;
      const app = await NestFactory.createApplicationContext(
        WorkerModule.register(database, authorization, preliminaryKeys, notifications),
        // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
        { logger, abortOnError: false },
      );
      const originalClose = app.close.bind(app);
      app.close = async (): Promise<void> => {
        try {
          await originalClose();
        } finally {
          await pool.end();
        }
      };
      registerShutdown(app, config, logger);
      shutdownRegistered = true;
      logger.event('started');
    } catch (startupError) {
      if (!shutdownRegistered) {
        await pool.end().catch(() => undefined);
      }
      throw startupError;
    }
  } catch (error) {
    if (error !== STAGE_DONE) {
      logger.event('startup_failed');
    }
    if (process.connected && typeof process.disconnect === 'function') {
      process.disconnect();
    }
    process.exit(1);
  }
}
