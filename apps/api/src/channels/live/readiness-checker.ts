/**
 * P07-MAX-LIVE · Исполняемый воркер `SCHEDULED_CHECKER` (`C-tech`: `CONFIG`, `CREDENTIAL`,
 * `WEBHOOK`, `TLS`, `ADAPTER`) поверх прямого вызова `new ChannelEvidenceServicePorts(pool)`
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1–§1.3, LIVE-01, LIVE-02).
 *
 * Строго запрещены статические импорты закрытых каталогов каналов (`channels/vk`,
 * `channels/telegram`): адаптеры разрешаются только через `AdapterRegistryPort`.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { ChannelAdminFailure } from '../admin/errors.js';
import { ChannelEvidenceServicePorts } from '../admin/evidence-ports.js';
import { databaseNow } from '../admin/readiness.js';
import type {
  AppliedOutcome,
  ChannelCheckerPrincipal,
  ChannelCheckKind,
  ChannelEnvironment,
  ChannelProvider,
  RecordChannelReadinessCheck,
} from '../admin/types.js';
import type { AdapterRegistryPort } from '../../notifications/ports.js';
import {
  Q18GateError,
  assertQ182TextsDigest,
  assertQ183PolicyDigest,
} from '../../notifications/production-templates.js';
import { MaxBotApiClient, MaxBotApiError } from '../max/max.client.js';
import {
  MAX_DEFAULT_API_BASE_URL,
  MAX_SUPPORTED_UPDATE_TYPES,
  type MaxSubscription,
} from '../max/max.types.js';
import { expectedProofMethods, type ConnectionSecretMaterial } from '../shared/ports.js';
import { loadLiveLegalDocumentsForDigest } from './legal-documents-seed.js';
import {
  ConnectionSecretError,
  SECRET_REF_PATTERN,
  computeSecretMaterialFingerprint,
  createConnectionSecretProvider,
  verifyConfigurationDigest,
  type ConnectionSecretProviderPort,
} from './secret-provider.js';
import {
  inspectRussianTrustedCaPool,
  probeTlsEndpoint,
  type CaPoolInspectionOptions,
  type TlsConnectProbeFn,
} from './tls-trust.js';

export const READINESS_ALGORITHM_VERSION = 'p07-max-live-v1';
const REASON_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;

export interface PendingCheckRun {
  readonly runId: string;
  readonly connectionId: string;
  readonly provider: ChannelProvider;
  readonly environment: ChannelEnvironment;
  readonly checkKind: ChannelCheckKind;
  readonly configurationRevision: string;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
}

export interface ProbeOutcome {
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly reasonCode?: string | undefined;
}

export interface VkReadinessProbePort {
  getGroupById(input: {
    readonly groupId: string;
    readonly accessToken: string;
  }): Promise<{ readonly ok: boolean; readonly reasonCode?: string | undefined; readonly indeterminate?: boolean | undefined }>;
  reconcileCallbackServer(input: {
    readonly groupId: string;
    readonly accessToken: string;
    readonly confirmationToken: string;
    readonly targetUrl: string;
    readonly secret: string;
  }): Promise<{ readonly ok: boolean; readonly reasonCode?: string | undefined; readonly indeterminate?: boolean | undefined }>;
}

export interface TgReadinessProbePort {
  getMe(input: { readonly botToken: string }): Promise<{ readonly ok: boolean; readonly reasonCode?: string | undefined }>;
  reconcileWebhook(input: {
    readonly botToken: string;
    readonly targetUrl: string;
    readonly secretToken: string;
  }): Promise<{ readonly ok: boolean; readonly reasonCode?: string | undefined }>;
}

export interface ReadinessCheckerDeps {
  readonly pool: Pick<Pool, 'connect' | 'query'>;
  readonly principal?: ChannelCheckerPrincipal | undefined;
  readonly adapterRegistry: AdapterRegistryPort;
  readonly secretProvider?: ConnectionSecretProviderPort | undefined;
  readonly maxClient?: MaxBotApiClient | undefined;
  readonly vkProbe?: VkReadinessProbePort | undefined;
  readonly tgProbe?: TgReadinessProbePort | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly webPublicOrigin?: string | undefined;
  readonly miniappOrigin?: string | undefined;
  readonly maxApiBaseUrl?: string | undefined;
  readonly forceReconcileWebhook?: boolean | undefined;
  readonly enforceQ18Digests?: boolean | undefined;
  readonly caInspection?: CaPoolInspectionOptions | undefined;
  readonly tlsConnect?: TlsConnectProbeFn | undefined;
  readonly verifyMiniAppRoutes?: ((provider: ChannelProvider) => Promise<boolean> | boolean) | undefined;
}

function normalizeReasonCode(raw: string | undefined, fallback: string): string {
  if (raw !== undefined && REASON_CODE_RE.test(raw)) {
    return raw;
  }
  return REASON_CODE_RE.test(fallback) ? fallback : 'CHECK_FAILED';
}

function assertHttpsOrigin443(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error('INVALID_ORIGIN');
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
    throw new Error('INVALID_ORIGIN');
  }
  return parsed.origin;
}

function providerPlatformApiOrigin(provider: ChannelProvider, maxApiBaseUrl: string): string {
  switch (provider) {
    case 'MAX':
      return maxApiBaseUrl;
    case 'VK':
      return 'https://api.vk.com';
    case 'TG':
      return 'https://api.telegram.org';
  }
}

export function buildWebhookTargetUrl(
  webPublicOrigin: string,
  provider: ChannelProvider,
  connectionId: string,
): string {
  const origin = assertHttpsOrigin443(webPublicOrigin);
  const slug = provider === 'MAX' ? 'max' : provider === 'VK' ? 'vk' : 'telegram';
  const action = provider === 'VK' ? 'callback' : 'webhook';
  return `${origin}/channels/${slug}/${action}/${connectionId.toLowerCase()}`;
}

function hasAllRequiredMaxUpdates(sub: MaxSubscription): boolean {
  if (!Array.isArray(sub.update_types)) {
    return false;
  }
  const set = new Set(sub.update_types);
  return MAX_SUPPORTED_UPDATE_TYPES.every((t) => set.has(t));
}

function validateProviderSecretMaterial(material: ConnectionSecretMaterial): string | null {
  if (material.activeWebhookSecrets.length === 0 || material.activeWebhookSecrets.some((s) => s.length === 0)) {
    return 'WEBHOOK_SECRET_MISSING';
  }
  switch (material.provider) {
    case 'MAX':
      return typeof material.accessToken === 'string' && material.accessToken.length > 0
        ? null
        : 'ACCESS_TOKEN_MISSING';
    case 'VK':
      if (!material.groupId || !material.confirmationToken || !material.accessToken) {
        return 'VK_CREDENTIALS_INCOMPLETE';
      }
      return null;
    case 'TG':
      return typeof material.botToken === 'string' && material.botToken.length > 0
        ? null
        : 'BOT_TOKEN_MISSING';
  }
}

async function runConfigProbe(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
  secretProvider: ConnectionSecretProviderPort,
  env: NodeJS.ProcessEnv,
  webPublicOrigin: string,
  miniappOrigin: string,
  maxApiBaseUrl: string,
): Promise<ProbeOutcome> {
  if (!SECRET_REF_PATTERN.test(run.secretRef)) {
    return { result: 'FAIL', reasonCode: 'INVALID_SECRET_REF' };
  }

  let safeWebOrigin: string;
  try {
    safeWebOrigin = assertHttpsOrigin443(webPublicOrigin);
  } catch {
    return { result: 'FAIL', reasonCode: 'INVALID_WEB_PUBLIC_ORIGIN' };
  }

  let safeMiniappOrigin: string;
  try {
    safeMiniappOrigin = assertHttpsOrigin443(miniappOrigin);
  } catch {
    return { result: 'FAIL', reasonCode: 'INVALID_MINIAPP_ORIGIN' };
  }

  let material: ConnectionSecretMaterial;
  try {
    material = await secretProvider.resolve({
      connectionId: run.connectionId,
      provider: run.provider,
      environment: run.environment,
      secretRef: run.secretRef,
    });
  } catch (error) {
    if (error instanceof ConnectionSecretError) {
      return { result: 'FAIL', reasonCode: normalizeReasonCode(error.code, 'SECRET_RESOLUTION_FAILED') };
    }
    return { result: 'FAIL', reasonCode: 'SECRET_RESOLUTION_FAILED' };
  }

  const secretIssue = validateProviderSecretMaterial(material);
  if (secretIssue !== null) {
    return { result: 'FAIL', reasonCode: secretIssue };
  }

  const secretFingerprint = computeSecretMaterialFingerprint(material);
  const digestOk = verifyConfigurationDigest(run.configurationDigest, {
    connectionId: run.connectionId,
    provider: run.provider,
    environment: run.environment,
    credentialKeyVersion: run.credentialKeyVersion,
    protocolRef: run.protocolRef,
    secretRef: run.secretRef,
    secretFingerprint,
    webPublicOrigin: safeWebOrigin,
    miniappOrigin: safeMiniappOrigin,
    ...(run.provider === 'MAX' ? { apiBaseUrl: maxApiBaseUrl } : {}),
  });
  if (!digestOk) {
    return { result: 'FAIL', reasonCode: 'CONFIGURATION_DIGEST_MISMATCH' };
  }

  const checkQ18 = deps.enforceQ18Digests ?? (run.environment === 'LIVE');
  if (checkQ18) {
    try {
      assertQ183PolicyDigest(env['FIXLEVELUP_Q18_3_POLICY_DIGEST']);
      const client = await deps.pool.connect();
      try {
        const docs = await loadLiveLegalDocumentsForDigest(client);
        assertQ182TextsDigest(env['FIXLEVELUP_Q18_2_TEXTS_DIGEST'], docs);
      } finally {
        client.release();
      }
    } catch (error) {
      if (error instanceof Q18GateError) {
        return { result: 'FAIL', reasonCode: normalizeReasonCode(error.code, 'Q18_GATE_FAILED') };
      }
      return { result: 'FAIL', reasonCode: 'Q18_GATE_FAILED' };
    }
  }

  return { result: 'PASS' };
}

async function runTlsProbe(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
  env: NodeJS.ProcessEnv,
  webPublicOrigin: string,
  maxApiBaseUrl: string,
): Promise<ProbeOutcome> {
  if (env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    return { result: 'FAIL', reasonCode: 'TLS_VERIFICATION_DISABLED' };
  }

  let safeWebOrigin: string;
  try {
    safeWebOrigin = assertHttpsOrigin443(webPublicOrigin);
  } catch {
    return { result: 'FAIL', reasonCode: 'TLS_INVALID_URL' };
  }

  if (run.environment === 'LIVE') {
    const caResult = inspectRussianTrustedCaPool({
      env,
      ...deps.caInspection,
    });
    if (!caResult.ok) {
      return {
        result: 'FAIL',
        reasonCode: normalizeReasonCode(caResult.reasonCode ?? undefined, 'RUSSIAN_TRUSTED_CA_MISSING'),
      };
    }
  }

  const platformApiUrl = providerPlatformApiOrigin(run.provider, maxApiBaseUrl);
  const platformTls = await probeTlsEndpoint({
    url: platformApiUrl,
    env,
    tlsConnect: deps.tlsConnect,
  });
  if (!platformTls.ok) {
    return {
      result: 'FAIL',
      reasonCode: normalizeReasonCode(platformTls.reasonCode ?? undefined, 'TLS_HANDSHAKE_FAILED'),
    };
  }

  const webhookTls = await probeTlsEndpoint({
    url: safeWebOrigin,
    env,
    tlsConnect: deps.tlsConnect,
  });
  if (!webhookTls.ok) {
    return {
      result: 'FAIL',
      reasonCode: normalizeReasonCode(webhookTls.reasonCode ?? undefined, 'WEBHOOK_TLS_FAILED'),
    };
  }

  return { result: 'PASS' };
}

async function runCredentialProbe(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
  secretProvider: ConnectionSecretProviderPort,
  maxClient: MaxBotApiClient,
): Promise<ProbeOutcome> {
  let material: ConnectionSecretMaterial;
  try {
    material = await secretProvider.resolve({
      connectionId: run.connectionId,
      provider: run.provider,
      environment: run.environment,
      secretRef: run.secretRef,
    });
  } catch (error) {
    if (error instanceof ConnectionSecretError) {
      return { result: 'FAIL', reasonCode: normalizeReasonCode(error.code, 'SECRET_RESOLUTION_FAILED') };
    }
    return { result: 'FAIL', reasonCode: 'SECRET_RESOLUTION_FAILED' };
  }

  if (run.provider === 'MAX') {
    if (!material.accessToken) {
      return { result: 'FAIL', reasonCode: 'ACCESS_TOKEN_MISSING' };
    }
    try {
      const me = await maxClient.getMe({
        connectionId: run.connectionId,
        accessToken: material.accessToken,
      });
      if (me.is_bot === false) {
        return { result: 'FAIL', reasonCode: 'MAX_NOT_A_BOT' };
      }
      return { result: 'PASS' };
    } catch (error) {
      if (error instanceof MaxBotApiError) {
        if (error.code === 'UNKNOWN_OUTCOME' || error.code === 'TEMPORARY' || error.code === 'RATE_LIMIT') {
          return { result: 'UNKNOWN', reasonCode: 'CREDENTIAL_PROBE_INDETERMINATE' };
        }
        return { result: 'FAIL', reasonCode: 'CREDENTIAL_INVALID' };
      }
      return { result: 'UNKNOWN', reasonCode: 'CREDENTIAL_PROBE_INDETERMINATE' };
    }
  }

  if (run.provider === 'VK') {
    if (!deps.vkProbe) {
      return { result: 'UNKNOWN', reasonCode: 'VK_PROBE_NOT_CONFIGURED' };
    }
    if (!material.groupId || !material.accessToken) {
      return { result: 'FAIL', reasonCode: 'VK_CREDENTIALS_INCOMPLETE' };
    }
    try {
      const res = await deps.vkProbe.getGroupById({
        groupId: material.groupId,
        accessToken: material.accessToken,
      });
      if (res.indeterminate === true) {
        return {
          result: 'UNKNOWN',
          reasonCode: normalizeReasonCode(res.reasonCode, 'VK_CREDENTIAL_PROBE_INDETERMINATE'),
        };
      }
      return res.ok
        ? { result: 'PASS' }
        : { result: 'FAIL', reasonCode: normalizeReasonCode(res.reasonCode, 'VK_CREDENTIAL_INVALID') };
    } catch {
      return { result: 'UNKNOWN', reasonCode: 'VK_CREDENTIAL_PROBE_INDETERMINATE' };
    }
  }

  // TG заморожен решением D115 до снятия моратория.
  if (!deps.tgProbe) {
    return { result: 'FAIL', reasonCode: 'PROVIDER_FROZEN_D115' };
  }
  if (!material.botToken) {
    return { result: 'FAIL', reasonCode: 'BOT_TOKEN_MISSING' };
  }
  const tgRes = await deps.tgProbe.getMe({ botToken: material.botToken });
  return tgRes.ok
    ? { result: 'PASS' }
    : { result: 'FAIL', reasonCode: normalizeReasonCode(tgRes.reasonCode, 'TG_CREDENTIAL_INVALID') };
}

async function runWebhookProbe(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
  secretProvider: ConnectionSecretProviderPort,
  maxClient: MaxBotApiClient,
  webPublicOrigin: string,
): Promise<ProbeOutcome> {
  let targetUrl: string;
  try {
    targetUrl = buildWebhookTargetUrl(webPublicOrigin, run.provider, run.connectionId);
  } catch {
    return { result: 'FAIL', reasonCode: 'INVALID_WEBHOOK_ORIGIN' };
  }

  let material: ConnectionSecretMaterial;
  try {
    material = await secretProvider.resolve({
      connectionId: run.connectionId,
      provider: run.provider,
      environment: run.environment,
      secretRef: run.secretRef,
    });
  } catch (error) {
    if (error instanceof ConnectionSecretError) {
      return { result: 'FAIL', reasonCode: normalizeReasonCode(error.code, 'SECRET_RESOLUTION_FAILED') };
    }
    return { result: 'FAIL', reasonCode: 'SECRET_RESOLUTION_FAILED' };
  }

  const primarySecret = material.activeWebhookSecrets[0];
  if (!primarySecret) {
    return { result: 'FAIL', reasonCode: 'WEBHOOK_SECRET_MISSING' };
  }

  if (run.provider === 'MAX') {
    if (!material.accessToken) {
      return { result: 'FAIL', reasonCode: 'ACCESS_TOKEN_MISSING' };
    }
    try {
      const existing = await maxClient.getSubscriptions({
        connectionId: run.connectionId,
        accessToken: material.accessToken,
      });
      const targetEntries = existing.filter((sub) => sub.url === targetUrl);
      const firstTarget = targetEntries[0];
      const isInitialRevision = run.configurationRevision.trim() === '1';
      const targetAlreadyValid =
        !deps.forceReconcileWebhook
        && isInitialRevision
        && targetEntries.length === 1
        && firstTarget !== undefined
        && hasAllRequiredMaxUpdates(firstTarget);

      const urlsToDelete = new Set<string>();
      for (const sub of existing) {
        if (targetAlreadyValid && sub.url === targetUrl) {
          continue;
        }
        urlsToDelete.add(sub.url);
      }
      for (const url of urlsToDelete) {
        await maxClient.deleteSubscription({
          connectionId: run.connectionId,
          accessToken: material.accessToken,
          url,
        });
      }
      if (!targetAlreadyValid) {
        await maxClient.createSubscription({
          connectionId: run.connectionId,
          accessToken: material.accessToken,
          url: targetUrl,
          secret: primarySecret,
          updateTypes: MAX_SUPPORTED_UPDATE_TYPES,
        });
      }
      const verified = await maxClient.getSubscriptions({
        connectionId: run.connectionId,
        accessToken: material.accessToken,
      });
      if (verified.length !== 1 || verified[0]?.url !== targetUrl || !hasAllRequiredMaxUpdates(verified[0])) {
        return { result: 'FAIL', reasonCode: 'WEBHOOK_SUBSCRIPTION_MISMATCH' };
      }
      return { result: 'PASS' };
    } catch (error) {
      if (error instanceof MaxBotApiError) {
        if (error.code === 'UNKNOWN_OUTCOME' || error.code === 'TEMPORARY' || error.code === 'RATE_LIMIT') {
          return { result: 'UNKNOWN', reasonCode: 'WEBHOOK_PROBE_INDETERMINATE' };
        }
        return { result: 'FAIL', reasonCode: 'WEBHOOK_RECONCILE_FAILED' };
      }
      return { result: 'UNKNOWN', reasonCode: 'WEBHOOK_PROBE_INDETERMINATE' };
    }
  }

  if (run.provider === 'VK') {
    if (!deps.vkProbe) {
      return { result: 'UNKNOWN', reasonCode: 'VK_PROBE_NOT_CONFIGURED' };
    }
    if (!material.groupId || !material.accessToken || !material.confirmationToken) {
      return { result: 'FAIL', reasonCode: 'VK_CREDENTIALS_INCOMPLETE' };
    }
    try {
      const res = await deps.vkProbe.reconcileCallbackServer({
        groupId: material.groupId,
        accessToken: material.accessToken,
        confirmationToken: material.confirmationToken,
        targetUrl,
        secret: primarySecret,
      });
      if (res.indeterminate === true) {
        return {
          result: 'UNKNOWN',
          reasonCode: normalizeReasonCode(res.reasonCode, 'VK_WEBHOOK_PROBE_INDETERMINATE'),
        };
      }
      return res.ok
        ? { result: 'PASS' }
        : { result: 'FAIL', reasonCode: normalizeReasonCode(res.reasonCode, 'VK_CALLBACK_RECONCILE_FAILED') };
    } catch {
      return { result: 'UNKNOWN', reasonCode: 'VK_WEBHOOK_PROBE_INDETERMINATE' };
    }
  }

  if (!deps.tgProbe) {
    return { result: 'FAIL', reasonCode: 'PROVIDER_FROZEN_D115' };
  }
  if (!material.botToken) {
    return { result: 'FAIL', reasonCode: 'BOT_TOKEN_MISSING' };
  }
  const tgRes = await deps.tgProbe.reconcileWebhook({
    botToken: material.botToken,
    targetUrl,
    secretToken: primarySecret,
  });
  return tgRes.ok
    ? { result: 'PASS' }
    : { result: 'FAIL', reasonCode: normalizeReasonCode(tgRes.reasonCode, 'TG_WEBHOOK_RECONCILE_FAILED') };
}

async function runAdapterProbe(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
): Promise<ProbeOutcome> {
  const adapter = deps.adapterRegistry.forConnection(run.connectionId);
  if (!adapter) {
    return { result: 'FAIL', reasonCode: 'ADAPTER_NOT_REGISTERED' };
  }
  const caps = adapter.capabilities();
  if (caps.provider !== run.provider) {
    return { result: 'FAIL', reasonCode: 'ADAPTER_PROVIDER_MISMATCH' };
  }
  const expectedMethods = expectedProofMethods(run.provider);
  const actualMethods = caps.contactProof.methods;
  if (
    actualMethods.length !== expectedMethods.length
    || expectedMethods.some((m) => !actualMethods.includes(m))
  ) {
    return { result: 'FAIL', reasonCode: 'ADAPTER_CAPABILITIES_MISMATCH' };
  }
  if (deps.verifyMiniAppRoutes !== undefined) {
    const routesReady = await deps.verifyMiniAppRoutes(run.provider);
    if (!routesReady) {
      return { result: 'FAIL', reasonCode: 'MINIAPP_ROUTES_MISSING' };
    }
  }
  return { result: 'PASS' };
}

/** Выполняет одну техническую пробу `C-tech` для заявленного `channel_check_runs`. */
export async function executeReadinessProbe(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
): Promise<ProbeOutcome> {
  const env = deps.env ?? process.env;
  const secretProvider = deps.secretProvider ?? createConnectionSecretProvider({ env });
  const maxApiBaseUrl = deps.maxApiBaseUrl ?? env['FIXLEVELUP_MAX_API_BASE_URL'] ?? MAX_DEFAULT_API_BASE_URL;
  const maxClient = deps.maxClient ?? new MaxBotApiClient({ apiBaseUrl: maxApiBaseUrl });
  const webPublicOrigin = deps.webPublicOrigin ?? env['FIXLEVELUP_WEB_ORIGIN'] ?? 'https://fixlevelup.ru';
  const miniappOrigin = deps.miniappOrigin ?? env['FIXLEVELUP_MINIAPP_ORIGIN'] ?? 'https://app.fixlevelup.ru';

  switch (run.checkKind) {
    case 'CONFIG':
      return runConfigProbe(run, deps, secretProvider, env, webPublicOrigin, miniappOrigin, maxApiBaseUrl);
    case 'TLS':
      return runTlsProbe(run, deps, env, webPublicOrigin, maxApiBaseUrl);
    case 'CREDENTIAL':
      return runCredentialProbe(run, deps, secretProvider, maxClient);
    case 'WEBHOOK':
      return runWebhookProbe(run, deps, secretProvider, maxClient, webPublicOrigin);
    case 'ADAPTER':
      return runAdapterProbe(run, deps);
  }
}

export interface ExecutedCheckSummary {
  readonly runId: string;
  readonly checkKind: ChannelCheckKind;
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly reasonCode: string | null;
  readonly evidenceRef: string;
  readonly outcome: AppliedOutcome;
}

/**
 * Исполняет один `channel_check_runs`: `claimChannelCheckRun` -> проба ->
 * `recordChannelReadinessCheck` через `new ChannelEvidenceServicePorts(pool)` (без HTTP).
 */
export async function processReadinessCheckRun(
  run: PendingCheckRun,
  deps: ReadinessCheckerDeps,
): Promise<ExecutedCheckSummary> {
  const principal: ChannelCheckerPrincipal = deps.principal ?? {
    kind: 'SCHEDULED_CHECKER',
    identity: 'p07-max-live-checker',
  };
  const servicePorts = new ChannelEvidenceServicePorts(deps.pool);
  await servicePorts.claimChannelCheckRun(principal, { runId: run.runId });

  let probe: ProbeOutcome;
  try {
    probe = await executeReadinessProbe(run, deps);
  } catch {
    probe = { result: 'UNKNOWN', reasonCode: 'PROBE_EXECUTION_ERROR' };
  }
  const checkedAt = await databaseNow(deps.pool);
  const evidenceRef = randomUUID();
  const reasonCode = probe.result === 'PASS'
    ? undefined
    : normalizeReasonCode(probe.reasonCode, 'CHECK_FAILED');

  const input: RecordChannelReadinessCheck = {
    runId: run.runId,
    kind: run.checkKind,
    result: probe.result,
    checkedAt,
    evidenceRef,
    algorithmVersion: READINESS_ALGORITHM_VERSION,
    ...(reasonCode !== undefined ? { reasonCode } : {}),
  };

  const outcome = await servicePorts.recordChannelReadinessCheck(principal, input);
  return Object.freeze({
    runId: run.runId,
    checkKind: run.checkKind,
    result: probe.result,
    reasonCode: reasonCode ?? null,
    evidenceRef,
    outcome,
  });
}

interface PendingRunQueryRow {
  run_id: string;
  connection_id: string;
  provider: ChannelProvider;
  environment: ChannelEnvironment;
  check_kind: ChannelCheckKind;
  configuration_revision: string;
  credential_key_version: string;
  protocol_ref: string;
  secret_ref: string;
  configuration_digest: string;
}

/** Выбирает `PENDING` проверки `C-tech` из БД без обхода `ChannelEvidenceServicePorts`. */
export async function listPendingCheckRuns(
  query: Pick<PoolClient, 'query'>,
  filter?: {
    readonly environment?: ChannelEnvironment | undefined;
    readonly connectionId?: string | undefined;
    readonly limit?: number | undefined;
  },
): Promise<readonly PendingCheckRun[]> {
  const limit = filter?.limit ?? 50;
  const { rows } = await query.query<PendingRunQueryRow>(
    `SELECT r.id AS run_id,
            r.connection_id,
            c.provider,
            r.environment,
            r.check_kind,
            r.configuration_revision::text AS configuration_revision,
            r.credential_key_version,
            r.protocol_ref,
            rev.secret_ref,
            rev.configuration_digest
       FROM foundation.channel_check_runs r
       JOIN foundation.channel_connections c ON c.id = r.connection_id
       JOIN foundation.channel_connection_revisions rev
         ON rev.connection_id = r.connection_id
        AND rev.revision = r.configuration_revision
      WHERE r.state = 'PENDING'
        AND r.due_at <= clock_timestamp()
        AND ($1::varchar IS NULL OR r.environment = $1::varchar)
        AND ($2::uuid IS NULL OR r.connection_id = $2::uuid)
      ORDER BY r.due_at ASC, r.created_at ASC, r.id ASC
      LIMIT $3`,
    [filter?.environment ?? null, filter?.connectionId ?? null, limit],
  );
  return rows.map((row) => ({
    runId: row.run_id,
    connectionId: row.connection_id,
    provider: row.provider,
    environment: row.environment,
    checkKind: row.check_kind,
    configurationRevision: row.configuration_revision,
    credentialKeyVersion: row.credential_key_version,
    protocolRef: row.protocol_ref,
    secretRef: row.secret_ref,
    configurationDigest: row.configuration_digest,
  }));
}

/** Исполняет пакет ожидающих проверок `C-tech` для `SCHEDULED_CHECKER` / CLI. */
export async function runPendingReadinessChecks(
  deps: ReadinessCheckerDeps,
  filter?: {
    readonly environment?: ChannelEnvironment | undefined;
    readonly connectionId?: string | undefined;
    readonly limit?: number | undefined;
  },
): Promise<readonly ExecutedCheckSummary[]> {
  const runs = await listPendingCheckRuns(deps.pool, filter);
  const summaries: ExecutedCheckSummary[] = [];
  for (const run of runs) {
    try {
      summaries.push(await processReadinessCheckRun(run, deps));
    } catch (error) {
      if (
        error instanceof ChannelAdminFailure
        && (error.code === 'CHANNEL_EVIDENCE_STALE' || error.code === 'CHANNEL_EVIDENCE_CONFLICT')
      ) {
        continue;
      }
      throw error;
    }
  }
  return Object.freeze(summaries);
}
