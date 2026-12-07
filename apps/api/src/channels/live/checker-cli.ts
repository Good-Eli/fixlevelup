/**
 * P07-MAX-LIVE · Mode A CLI entrypoint для воркера `SCHEDULED_CHECKER`
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1, §4.2).
 *
 * Запускается отдельно от `WorkerModule` (`tsconfig.build.json` сохраняет `src/channels`
 * исключённым в Режиме А), использует допуск `WORKER` через `admittedPool` и вызывает
 * `runPendingReadinessChecks` поверх `new ChannelEvidenceServicePorts(pool)`.
 */
import 'reflect-metadata';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { admitProcess, ProcessAdmissionError } from '../../infrastructure/admission/process-admission.js';
import { admittedPool } from '../../infrastructure/admission/pool-guard.js';
import { loadRuntimeAdmission } from '../../infrastructure/admission/runtime-admission.js';
import { loadDatabaseConfig } from '../../infrastructure/database/runtime-database.js';
import type { Adapter, AdapterRegistryPort } from '../../notifications/ports.js';
import { SafeLogger } from '../../runtime/safe-logger.js';
import type { ChannelEnvironment, ChannelProvider } from '../admin/types.js';
import { MaxChannelAdapter } from '../max/max.adapter.js';
import { MaxBotApiClient } from '../max/max.client.js';
import { MAX_DEFAULT_API_BASE_URL } from '../max/max.types.js';
import {
  runPendingReadinessChecks,
  type ExecutedCheckSummary,
} from './readiness-checker.js';
import { createConnectionSecretProvider } from './secret-provider.js';
import { assertLiveTlsPreflight } from './tls-trust.js';

export function parseCheckerEnvironment(env: NodeJS.ProcessEnv): ChannelEnvironment {
  const raw = env['FIXLEVELUP_CHANNEL_ENVIRONMENT']?.trim();
  if (raw !== 'SYNTHETIC' && raw !== 'LIVE') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT must be SYNTHETIC or LIVE');
  }
  return raw;
}

export async function buildCheckerAdapterRegistryFromEnv(
  pool: Parameters<typeof runPendingReadinessChecks>[0]['pool'],
  environment: ChannelEnvironment,
  env: NodeJS.ProcessEnv,
  logger: SafeLogger,
): Promise<AdapterRegistryPort> {
  const secretProvider = createConnectionSecretProvider({ env });
  const maxApiBaseUrl = env['FIXLEVELUP_MAX_API_BASE_URL'] ?? MAX_DEFAULT_API_BASE_URL;
  const maxClient = new MaxBotApiClient({ apiBaseUrl: maxApiBaseUrl });

  const { rows } = await pool.query<{
    id: string;
    provider: 'TG' | 'VK' | 'MAX';
    secret_ref: string;
  }>(
    `SELECT cc.id, cc.provider, rev.secret_ref
       FROM foundation.channel_connections cc
       JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
       JOIN foundation.channel_connection_revisions rev
         ON rev.connection_id = cc.id AND rev.revision = ctl.current_revision
      WHERE cc.environment = $1::varchar AND cc.state = 'ACTIVE'`,
    [environment],
  );

  let vkRuntime:
    | {
        readonly VkChannelAdapter: typeof import('../vk/vk.adapter.js').VkChannelAdapter;
        readonly vkClient: import('../vk/vk.client.js').VkBotApiClient;
        readonly apiVersion: typeof import('../vk/vk.types.js').VK_API_VERSION;
      }
    | undefined;

  const adapters = new Map<string, Adapter>();
  for (const row of rows) {
    if (row.provider !== 'MAX' && row.provider !== 'VK') {
      continue;
    }
    try {
      const material = await secretProvider.resolve({
        connectionId: row.id,
        provider: row.provider,
        environment,
        secretRef: row.secret_ref,
      });
      if (row.provider === 'MAX') {
        adapters.set(
          row.id.toLowerCase(),
          new MaxChannelAdapter({
            material,
            client: maxClient,
            pool,
            logger,
          }),
        );
        continue;
      }
      if (!vkRuntime) {
        const [{ VkChannelAdapter }, { VkBotApiClient }, { VK_API_VERSION, VK_DEFAULT_API_BASE_URL }] = await Promise.all([
          import('../vk/vk.adapter.js'),
          import('../vk/vk.client.js'),
          import('../vk/vk.types.js'),
        ]);
        vkRuntime = {
          VkChannelAdapter,
          vkClient: new VkBotApiClient({
            apiBaseUrl: env['FIXLEVELUP_VK_API_BASE_URL'] ?? VK_DEFAULT_API_BASE_URL,
          }),
          apiVersion: VK_API_VERSION,
        };
      }
      const webPublicOrigin = env['FIXLEVELUP_WEB_ORIGIN'] ?? 'https://fixlevelup.ru';
      const miniappOrigin = env['FIXLEVELUP_MINIAPP_ORIGIN'] ?? 'https://app.fixlevelup.ru';
      adapters.set(
        row.id.toLowerCase(),
        new vkRuntime.VkChannelAdapter({
          config: {
            connectionId: material.connectionId,
            environment: material.environment,
            groupId: material.groupId,
            activeWebhookSecrets: material.activeWebhookSecrets,
            confirmationToken: material.confirmationToken ?? '',
            apiVersion: vkRuntime.apiVersion,
            accessToken: material.accessToken ?? '',
            webPublicOrigin,
            miniappOrigin,
            ...(material.appSecret !== undefined ? { appSecret: material.appSecret } : {}),
          },
          client: vkRuntime.vkClient,
          pool,
          logger,
        }),
      );
    } catch {
      // Отсутствующий секрет зафиксируется в пробе CONFIG/CREDENTIAL.
    }
  }

  return {
    forConnection(connectionId: string): Adapter | undefined {
      return adapters.get(connectionId.toLowerCase());
    },
  };
}

export type MiniAppRouteFetchLike = (
  url: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly body?: string | undefined;
    readonly redirect: 'error';
    readonly signal: AbortSignal;
  },
) => Promise<{ readonly status: number }>;

const PROBE_ZERO_UUID = '00000000-0000-4000-8000-000000000000';

const MINIAPP_FILE_ROUTE_PROBES: readonly {
  readonly method: 'GET' | 'POST';
  readonly pathSuffix: string;
}[] = Object.freeze([
  { method: 'POST', pathSuffix: '/bootstrap' },
  { method: 'GET', pathSuffix: `/${PROBE_ZERO_UUID}/metadata` },
  { method: 'POST', pathSuffix: `/${PROBE_ZERO_UUID}/claims` },
  { method: 'GET', pathSuffix: `/${PROBE_ZERO_UUID}/claims/${PROBE_ZERO_UUID}/content` },
  { method: 'POST', pathSuffix: `/${PROBE_ZERO_UUID}/claims/${PROBE_ZERO_UUID}/release` },
]);

function parseStrictHttpsOrigin443(rawOrigin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return null;
  }
  const portOk = parsed.port === '' || parsed.port === '443';
  if (
    parsed.protocol !== 'https:'
    || !portOk
    || parsed.username.length > 0
    || parsed.password.length > 0
    || parsed.pathname !== '/'
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    return null;
  }
  return parsed.origin;
}

export function buildVerifyMiniAppRoutes(
  env: NodeJS.ProcessEnv,
  environment: ChannelEnvironment = 'SYNTHETIC',
  fetchImpl: MiniAppRouteFetchLike = (url, init) => fetch(url, {
    method: init.method,
    redirect: init.redirect,
    signal: init.signal,
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
  }),
): ((provider: ChannelProvider) => Promise<boolean>) | undefined {
  const apiOrigin = env['FIXLEVELUP_API_PUBLIC_ORIGIN']?.trim();
  if (!apiOrigin) {
    return environment === 'LIVE' ? () => Promise.resolve(false) : undefined;
  }
  const cleanOrigin = parseStrictHttpsOrigin443(apiOrigin);
  if (cleanOrigin === null) {
    return () => Promise.resolve(false);
  }
  return async (provider: ChannelProvider): Promise<boolean> => {
    if (provider === 'TG') {
      return false;
    }
    const slug = provider === 'MAX' ? 'max' : 'vk';
    const base = `${cleanOrigin}/api/v1/channels/${slug}/miniapp/files`;
    try {
      for (const route of MINIAPP_FILE_ROUTE_PROBES) {
        const res = await fetchImpl(`${base}${route.pathSuffix}`, {
          method: route.method,
          ...(route.method === 'POST'
            ? { headers: { 'Content-Type': 'application/json' }, body: '{}' }
            : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(3_000),
        });
        if (res.status === 404 || res.status >= 500) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  };
}

export async function runCheckerCliOnce(env: NodeJS.ProcessEnv = process.env): Promise<readonly ExecutedCheckSummary[]> {
  const logger = new SafeLogger('worker');
  const environment = parseCheckerEnvironment(env);
  if (environment === 'LIVE') {
    assertLiveTlsPreflight({ env });
  }
  const database = loadDatabaseConfig(env);
  const admission = loadRuntimeAdmission(env, { database, requiredConsumer: 'WORKER' });
  const authorization = await admitProcess(admission, {
    database,
    approvalTimeoutMs: Number(env['LAUNCH_APPROVAL_TIMEOUT_MS'] ?? 10_000),
  });
  const pool = admittedPool({ authorization, kind: 'WORKER' }, database, {
    max: 2,
    application_name: 'fixlevelup-t-readiness-checker',
  });
  pool.on('error', () => undefined);
  try {
    const adapterRegistry = await buildCheckerAdapterRegistryFromEnv(pool, environment, env, logger);
    const verifyMiniAppRoutes = buildVerifyMiniAppRoutes(env, environment);
    const { createVkReadinessProbe, VkBotApiClient } = await import('../vk/vk.client.js');
    const vkProbe = createVkReadinessProbe(
      env['FIXLEVELUP_VK_API_BASE_URL']
        ? new VkBotApiClient({ apiBaseUrl: env['FIXLEVELUP_VK_API_BASE_URL'] })
        : undefined,
    );
    return await runPendingReadinessChecks(
      {
        pool,
        adapterRegistry,
        env,
        enforceQ18Digests: environment === 'LIVE',
        forceReconcileWebhook: env['FIXLEVELUP_FORCE_RECONCILE_WEBHOOK'] === '1',
        vkProbe,
        ...(verifyMiniAppRoutes !== undefined ? { verifyMiniAppRoutes } : {}),
      },
      {
        environment,
        ...(env['FIXLEVELUP_CHECKER_CONNECTION_ID'] ? { connectionId: env['FIXLEVELUP_CHECKER_CONNECTION_ID'] } : {}),
      },
    );
  } finally {
    await pool.end();
  }
}

function isDirectCliInvocation(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1 || process.env['VITEST'] === 'true') {
    return false;
  }
  return pathToFileURL(resolve(argv1)).href === metaUrl;
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  const logger = new SafeLogger('worker');
  try {
    await runCheckerCliOnce(process.env);
    logger.event('started');
  } catch (error) {
    logger.event(error instanceof ProcessAdmissionError ? 'admission_denied' : 'startup_failed');
    if (process.connected && typeof process.disconnect === 'function') {
      process.disconnect();
    }
    process.exit(1);
  }
}
