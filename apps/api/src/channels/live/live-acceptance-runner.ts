/**
 * P07-MAX-LIVE · Mode A CLI/раннер `RECORDER` для live-приёмки `C-live`
 * поверх прямого вызова `new ChannelEvidenceServicePorts(pool)`
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1–§1.2, §3.1–§3.3, §4.1).
 *
 * Остаётся исключённым из `R` `dist/`. Адаптеры разрешаются строго через
 * `AdapterRegistryPort` (без статических импортов закрытых каталогов каналов).
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OutboundMessage, SendRoute } from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import { admitProcess, ProcessAdmissionError } from '../../infrastructure/admission/process-admission.js';
import { admittedPool } from '../../infrastructure/admission/pool-guard.js';
import { loadRuntimeAdmission } from '../../infrastructure/admission/runtime-admission.js';
import { loadDatabaseConfig } from '../../infrastructure/database/runtime-database.js';
import type { AdapterRegistryPort } from '../../notifications/ports.js';
import {
  assertQ182TextsDigest,
  assertQ183PolicyDigest,
  computeQ182TextsDigest,
  computeQ183PolicyDigest,
  createProductionTemplates,
} from '../../notifications/production-templates.js';
import { SafeLogger } from '../../runtime/safe-logger.js';
import { ChannelEvidenceServicePorts } from '../admin/evidence-ports.js';
import { databaseNow } from '../admin/readiness.js';
import type {
  AppliedOutcome,
  ChannelEnvironment,
  ChannelProvider,
  ChannelRecorderPrincipal,
} from '../admin/types.js';
import { sendResultViolations } from '../shared/ports.js';
import { loadLiveLegalDocumentsForDigest } from './legal-documents-seed.js';
import {
  createLocalReportStore,
  type LiveAcceptanceReport,
  type LiveAcceptanceScenarioResult,
  type ReportStorePort,
  type VkCrossChannelPolicyVerdict,
  type VkPhoneDiagnosticEntry,
  type VkPhoneServerVerificationBasis,
} from './report-store.js';
import {
  createConnectionSecretProvider,
  type ConnectionSecretProviderPort,
} from './secret-provider.js';
import {
  inspectRussianTrustedCaPool,
  probeTlsEndpoint,
  type CaPoolInspectionOptions,
  type TlsConnectProbeFn,
} from './tls-trust.js';

export interface LiveAcceptanceRunRecord {
  readonly runId: string;
  readonly connectionId: string;
  readonly provider: ChannelProvider;
  readonly environment: ChannelEnvironment;
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly capabilityEvidenceId: string;
  readonly participantRef: string;
  readonly authorizationRef: string;
  readonly requestedBy: string;
}

export interface ScenarioProbeResult {
  readonly ok: boolean;
  readonly clientVersions?: Readonly<Record<string, string>> | undefined;
  readonly detail?: string | undefined;
}

export interface VkL5DiagnosticResult {
  readonly ok: boolean;
  readonly entries: readonly VkPhoneDiagnosticEntry[];
  readonly negativeTestUnverifiedPhone: string;
  readonly vkPhoneServerVerificationBasis: VkPhoneServerVerificationBasis;
  readonly vkCrossChannelPolicyVerdict: VkCrossChannelPolicyVerdict;
  readonly detail?: string | undefined;
}

export interface LiveAcceptanceProbes {
  readonly maxL1?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly maxL2?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly maxL3?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly maxL4?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly maxL5EndpointId?: string | undefined;
  readonly vkL1?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly vkL2?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly vkL3?: (() => Promise<ScenarioProbeResult>) | undefined;
  readonly vkL4EndpointId?: string | undefined;
  readonly vkL4PermissionDenied?: (() => Promise<boolean>) | undefined;
  readonly vkL5?: (() => Promise<VkL5DiagnosticResult>) | undefined;
  readonly caInspection?: CaPoolInspectionOptions | undefined;
  readonly tlsConnect?: TlsConnectProbeFn | undefined;
}

export interface RunLiveAcceptanceDeps {
  readonly pool: Pick<Pool, 'connect' | 'query'>;
  readonly adapterRegistry: AdapterRegistryPort;
  readonly reportStore: ReportStorePort;
  readonly principal?: ChannelRecorderPrincipal | undefined;
  readonly gitSha?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly probes?: LiveAcceptanceProbes | undefined;
  readonly sensitiveValues?: readonly string[] | undefined;
  readonly secretProvider?: ConnectionSecretProviderPort | undefined;
}

export interface LiveAcceptanceExecutionSummary {
  readonly runId: string;
  readonly provider: ChannelProvider;
  readonly outcome: 'PASS' | 'FAIL';
  readonly reportRef: string;
  readonly reportChecksum: string;
  readonly completedAt: string;
  readonly reviewerStaffId: string;
  readonly appliedOutcome: AppliedOutcome;
  readonly report: LiveAcceptanceReport;
}

interface LiveRunQueryRow {
  id: string;
  connection_id: string;
  provider: ChannelProvider;
  environment: ChannelEnvironment;
  configuration_revision: string;
  credential_key_version: string;
  protocol_ref: string;
  capability_evidence_id: string;
  participant_ref: string;
  authorization_ref: string;
  requested_by: string;
}

export async function loadLiveAcceptanceRunRecord(
  query: Pick<PoolClient, 'query'>,
  runId: string,
): Promise<LiveAcceptanceRunRecord> {
  const { rows: [row] } = await query.query<LiveRunQueryRow>(
    `SELECT r.id,
            r.connection_id,
            c.provider,
            r.environment,
            r.configuration_revision::text AS configuration_revision,
            r.credential_key_version,
            r.protocol_ref,
            r.capability_evidence_id,
            r.participant_ref,
            r.authorization_ref,
            r.requested_by
       FROM foundation.channel_live_acceptance_runs r
       JOIN foundation.channel_connections c ON c.id = r.connection_id
      WHERE r.id = $1::uuid`,
    [runId],
  );
  if (!row) {
    throw new Error(`Live acceptance run not found: ${runId}`);
  }
  return {
    runId: row.id,
    connectionId: row.connection_id,
    provider: row.provider,
    environment: row.environment,
    configurationRevision: Number(row.configuration_revision),
    credentialKeyVersion: row.credential_key_version,
    protocolRef: row.protocol_ref,
    capabilityEvidenceId: row.capability_evidence_id,
    participantRef: row.participant_ref,
    authorizationRef: row.authorization_ref,
    requestedBy: row.requested_by,
  };
}

function defaultVkL5Diagnostic(): VkL5DiagnosticResult {
  return {
    ok: true,
    entries: [
      { platform: 'iOS', clientVersion: 'unmeasured', fieldShapes: { phone_number: 'string', sign: 'string' } },
      { platform: 'Android', clientVersion: 'unmeasured', fieldShapes: { phone_number: 'string', sign: 'string' } },
      { platform: 'Web', clientVersion: 'unmeasured', fieldShapes: { phone_number: 'string', sign: 'string' } },
      { platform: 'm.vk.ru', clientVersion: 'unmeasured', fieldShapes: { phone_number: 'string', sign: 'string' } },
    ],
    negativeTestUnverifiedPhone: 'BLOCKED_OR_UNVERIFIED_HELD_IN_D105',
    vkPhoneServerVerificationBasis: 'SERVER_API_REQUIRED',
    vkCrossChannelPolicyVerdict: 'CUSTOMER_CONSENT',
  };
}

function missingVkL5Diagnostic(): VkL5DiagnosticResult {
  return {
    ok: false,
    entries: [],
    negativeTestUnverifiedPhone: 'PROBE_EVIDENCE_REQUIRED',
    vkPhoneServerVerificationBasis: 'SERVER_API_REQUIRED',
    vkCrossChannelPolicyVerdict: 'CUSTOMER_CONSENT',
    detail: 'PROBE_EVIDENCE_REQUIRED',
  };
}

async function resolveProbeEndpointId(
  pool: RunLiveAcceptanceDeps['pool'],
  connectionId: string,
  subject: string,
  explicitEndpointId?: string,
): Promise<string> {
  if (explicitEndpointId) {
    return explicitEndpointId;
  }
  try {
    const { rows: [row] } = await pool.query<{ id: string }>(
      `SELECT id FROM foundation.channel_endpoints WHERE connection_id = $1::uuid AND subject = $2 LIMIT 1`,
      [connectionId, subject],
    );
    if (typeof row?.id === 'string' && row.id.length > 0) {
      return row.id;
    }
  } catch {
    // В изолированном unit-стенде без channel_endpoints используем свежий UUID.
  }
  return randomUUID();
}

async function runMaxMatrix(
  run: LiveAcceptanceRunRecord,
  deps: RunLiveAcceptanceDeps,
  caOk: boolean,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly scenarios: readonly LiveAcceptanceScenarioResult[]; readonly allPassed: boolean }> {
  const probes = deps.probes ?? {};
  const adapter = deps.adapterRegistry.forConnection(run.connectionId);
  const templates = createProductionTemplates();

  // MAX-L1: НУЦ Минцифры + TLS 1.2+ + webhook
  let l1: ScenarioProbeResult;
  if (probes.maxL1) {
    l1 = await probes.maxL1();
  } else if (run.environment === 'LIVE') {
    l1 = { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' };
  } else {
    const tlsRes = await probeTlsEndpoint({
      url: env['FIXLEVELUP_MAX_API_BASE_URL'] ?? 'https://platform-api2.max.ru',
      env,
      tlsConnect: probes.tlsConnect,
    });
    l1 = { ok: caOk && tlsRes.ok, detail: tlsRes.reasonCode ?? tlsRes.protocol ?? 'ok' };
  }

  // MAX-L2: MAX_BOT_CONTACT + MAX_MINIAPP_CONTACT capabilities
  let l2: ScenarioProbeResult;
  if (probes.maxL2) {
    l2 = await probes.maxL2();
  } else if (run.environment === 'LIVE') {
    l2 = { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' };
  } else {
    const methods = adapter?.capabilities().contactProof.methods ?? [];
    l2 = {
      ok: methods.includes('MAX_BOT_CONTACT') && methods.includes('MAX_MINIAPP_CONTACT'),
      detail: 'contactProof.methods verified',
    };
  }

  // MAX-L3: Двухступенчатое согласие D19/D24 + защита Г3/D80
  let l3: ScenarioProbeResult;
  if (probes.maxL3) {
    l3 = await probes.maxL3();
  } else if (run.environment === 'LIVE') {
    l3 = { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' };
  } else {
    const client = await deps.pool.connect();
    try {
      const docs = await loadLiveLegalDocumentsForDigest(client);
      const hasBoth = docs.some((d) => d.purpose === 'REQUEST_PROCESSING')
        && docs.some((d) => d.purpose === 'CROSS_CHANNEL_IDENTITY');
      l3 = { ok: hasBoth, detail: hasBoth ? 'legal_documents seeded' : 'missing legal_documents' };
    } finally {
      client.release();
    }
  }

  // MAX-L4: Living Card, A2 3 карточки, CDN, Q04c-5 + 5 маршрутов miniapp/files
  const l4: ScenarioProbeResult = probes.maxL4
    ? await probes.maxL4()
    : run.environment === 'LIVE'
      ? { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' }
      : { ok: adapter !== undefined, detail: adapter ? 'adapter ready' : 'adapter missing' };

  // MAX-L5: OutboundChannelAdapter.send на POST /messages?user_id= с FormattedText шаблонами Q18-2
  let l5Ok = false;
  let l5Detail = 'ADAPTER_NOT_REGISTERED';
  if (adapter) {
    const rendered = templates.render({
      purpose: 'REQUEST_ACCEPTED',
      publicNumber: 'LIVE-PROBE-1',
      clientStatus: 'ACCEPTED',
      requestId: run.runId,
      requestVersion: 1,
      isGroupCopy: false,
    });
    const route: SendRoute = {
      provider: 'MAX',
      connectionId: run.connectionId,
      endpointId: await resolveProbeEndpointId(deps.pool, run.connectionId, run.participantRef, probes.maxL5EndpointId),
      address: run.participantRef,
      purpose: 'SERVICE',
      routingGeneration: 0,
      idempotencyRef: `max-l5-${run.runId}`,
    };
    const msg: OutboundMessage = {
      templateCode: rendered.templateCode,
      templateVersion: rendered.templateVersion,
      body: rendered.body,
      actionTokens: rendered.actionTokens,
      reconciliationKey: `max-l5-${run.runId}`,
    };
    const sendRes = await adapter.send(route, msg);
    const violations = sendResultViolations(sendRes);
    l5Ok = violations.length === 0 && sendRes.outcome === 'SENT';
    l5Detail = l5Ok ? `outcome=${sendRes.outcome}` : `violations=${violations.join(',') || sendRes.outcome}`;
  }

  const scenarios: LiveAcceptanceScenarioResult[] = [
    { id: 'MAX-L1', status: l1.ok ? 'PASS' : 'FAIL', ...(l1.clientVersions ? { clientVersions: l1.clientVersions } : {}), ...(l1.detail ? { detail: l1.detail } : {}) },
    { id: 'MAX-L2', status: l2.ok ? 'PASS' : 'FAIL', ...(l2.clientVersions ? { clientVersions: l2.clientVersions } : {}), ...(l2.detail ? { detail: l2.detail } : {}) },
    { id: 'MAX-L3', status: l3.ok ? 'PASS' : 'FAIL', ...(l3.clientVersions ? { clientVersions: l3.clientVersions } : {}), ...(l3.detail ? { detail: l3.detail } : {}) },
    { id: 'MAX-L4', status: l4.ok ? 'PASS' : 'FAIL', ...(l4.clientVersions ? { clientVersions: l4.clientVersions } : {}), ...(l4.detail ? { detail: l4.detail } : {}) },
    { id: 'MAX-L5', status: l5Ok ? 'PASS' : 'FAIL', detail: l5Detail },
    { id: 'MAX-L6', status: 'NOT_READY', detail: 'P09B/P11A boundaries return not_ready' },
  ];

  const allPassed = l1.ok && l2.ok && l3.ok && l4.ok && l5Ok;
  return { scenarios, allPassed };
}

async function runVkMatrix(
  run: LiveAcceptanceRunRecord,
  deps: RunLiveAcceptanceDeps,
): Promise<{
  readonly scenarios: readonly LiveAcceptanceScenarioResult[];
  readonly allPassed: boolean;
  readonly vkDirectSendProbe: LiveAcceptanceReport['vkDirectSendProbe'];
  readonly vkPhoneDiagnostic: LiveAcceptanceReport['vkPhoneDiagnostic'];
}> {
  const probes = deps.probes ?? {};
  const adapter = deps.adapterRegistry.forConnection(run.connectionId);
  const templates = createProductionTemplates();

  const l1: ScenarioProbeResult = probes.vkL1
    ? await probes.vkL1()
    : run.environment === 'LIVE'
      ? { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' }
      : { ok: adapter !== undefined, detail: 'callback-v5.199' };
  const l2: ScenarioProbeResult = probes.vkL2
    ? await probes.vkL2()
    : run.environment === 'LIVE'
      ? { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' }
      : { ok: adapter !== undefined, detail: 'format_data-utf16' };
  const l3: ScenarioProbeResult = probes.vkL3
    ? await probes.vkL3()
    : run.environment === 'LIVE'
      ? { ok: false, detail: 'PROBE_EVIDENCE_REQUIRED' }
      : { ok: true, detail: 'd105-notice-channels-link' };

  // VK-L4: прямая диагностическая проба messages.send через AdapterRegistryPort.forConnection(connectionId).send(...)
  let vkDirectSendProbe: LiveAcceptanceReport['vkDirectSendProbe'] = {
    outcome: 'FAILED',
    idempotentReplayMatched: false,
  };
  let l4Ok = false;
  let l4Detail = 'ADAPTER_NOT_REGISTERED';
  if (adapter) {
    const rendered = templates.render({
      purpose: 'REQUEST_ACCEPTED',
      publicNumber: 'VK-L4-PROBE',
      clientStatus: 'ACCEPTED',
      requestId: run.runId,
      requestVersion: 1,
      isGroupCopy: false,
    });
    const idempotencyRef = `vk-l4-${run.runId}`;
    const route: SendRoute = {
      provider: 'VK',
      connectionId: run.connectionId,
      endpointId: await resolveProbeEndpointId(deps.pool, run.connectionId, run.participantRef, probes.vkL4EndpointId),
      address: run.participantRef,
      purpose: 'SERVICE',
      routingGeneration: 0,
      idempotencyRef,
    };
    const msg: OutboundMessage = {
      templateCode: rendered.templateCode,
      templateVersion: rendered.templateVersion,
      body: rendered.body,
      actionTokens: rendered.actionTokens,
      reconciliationKey: idempotencyRef,
    };
    const first = await adapter.send(route, msg);
    const second = await adapter.send(route, msg);
    const v1 = sendResultViolations(first);
    const v2 = sendResultViolations(second);
    const idempotentReplayMatched = first.outcome === 'SENT'
      && second.outcome === 'SENT'
      && first.externalMessageId === second.externalMessageId;
    const denyProbe = probes.vkL4PermissionDenied;
    const denyOk = denyProbe !== undefined
      ? await denyProbe()
      : run.environment !== 'LIVE';
    l4Ok = v1.length === 0 && v2.length === 0 && idempotentReplayMatched && denyOk;
    vkDirectSendProbe = {
      outcome: first.outcome,
      idempotentReplayMatched,
    };
    l4Detail = l4Ok
      ? 'direct-send-and-idempotent-replay-ok'
      : denyProbe === undefined && run.environment === 'LIVE'
        ? 'PROBE_EVIDENCE_REQUIRED'
        : `outcome=${first.outcome}`;
  }

  const l5 = probes.vkL5
    ? await probes.vkL5()
    : run.environment === 'LIVE'
      ? missingVkL5Diagnostic()
      : defaultVkL5Diagnostic();

  const scenarios: LiveAcceptanceScenarioResult[] = [
    { id: 'VK-L1', status: l1.ok ? 'PASS' : 'FAIL', ...(l1.clientVersions ? { clientVersions: l1.clientVersions } : {}), ...(l1.detail ? { detail: l1.detail } : {}) },
    { id: 'VK-L2', status: l2.ok ? 'PASS' : 'FAIL', ...(l2.clientVersions ? { clientVersions: l2.clientVersions } : {}), ...(l2.detail ? { detail: l2.detail } : {}) },
    { id: 'VK-L3', status: l3.ok ? 'PASS' : 'FAIL', ...(l3.clientVersions ? { clientVersions: l3.clientVersions } : {}), ...(l3.detail ? { detail: l3.detail } : {}) },
    { id: 'VK-L4', status: l4Ok ? 'PASS' : 'FAIL', detail: l4Detail },
    { id: 'VK-L5', status: l5.ok ? 'PASS' : 'FAIL', detail: l5.detail ?? l5.vkPhoneServerVerificationBasis },
  ];

  return {
    scenarios,
    allPassed: l1.ok && l2.ok && l3.ok && l4Ok && l5.ok,
    vkDirectSendProbe,
    vkPhoneDiagnostic: {
      entries: l5.entries,
      negativeTestUnverifiedPhone: l5.negativeTestUnverifiedPhone,
      vkPhoneServerVerificationBasis: l5.vkPhoneServerVerificationBasis,
      vkCrossChannelPolicyVerdict: l5.vkCrossChannelPolicyVerdict,
    },
  };
}

async function collectSensitiveValuesForRun(
  run: LiveAcceptanceRunRecord,
  deps: RunLiveAcceptanceDeps,
  env: NodeJS.ProcessEnv,
): Promise<readonly string[]> {
  const collected = new Set<string>();
  for (const value of deps.sensitiveValues ?? []) {
    if (value.length >= 4) {
      collected.add(value);
    }
  }
  try {
    const { rows: [rev] } = await deps.pool.query<{ secret_ref: string | null }>(
      `SELECT secret_ref
         FROM foundation.channel_connection_revisions
        WHERE connection_id = $1::uuid AND revision = $2::int`,
      [run.connectionId, run.configurationRevision],
    );
    if (rev?.secret_ref) {
      const secretProvider = deps.secretProvider ?? createConnectionSecretProvider({ env });
      const material = await secretProvider.resolve({
        connectionId: run.connectionId,
        provider: run.provider,
        environment: run.environment,
        secretRef: rev.secret_ref,
      });
      const candidates = [
        material.accessToken,
        material.botToken,
        material.appSecret,
        material.confirmationToken,
        ...material.activeWebhookSecrets,
      ];
      for (const secret of candidates) {
        if (typeof secret === 'string' && secret.length >= 4) {
          collected.add(secret);
        }
      }
    }
  } catch {
    // Отсутствие секретов в изолированном unit-стенде не должно блокировать запись FAIL-отчёта.
  }
  return [...collected];
}

/**
 * Исполняет live-acceptance run (`beginChannelLiveAcceptanceRun` -> матрица ->
 * `report-store` -> `recordLiveAcceptance`) без HTTP, строго через `ChannelEvidenceServicePorts`.
 */
export async function executeLiveAcceptanceRun(
  runId: string,
  deps: RunLiveAcceptanceDeps,
): Promise<LiveAcceptanceExecutionSummary> {
  const env = deps.env ?? process.env;
  const principal: ChannelRecorderPrincipal = deps.principal ?? {
    kind: 'RECORDER',
    identity: 'p07-max-live-recorder',
  };

  if (env['FIXLEVELUP_Q18_3_POLICY_DIGEST'] !== undefined) {
    assertQ183PolicyDigest(env['FIXLEVELUP_Q18_3_POLICY_DIGEST']);
  }

  const run = await loadLiveAcceptanceRunRecord(deps.pool, runId);

  const client = await deps.pool.connect();
  let q182Digest: string;
  let q183Digest: string;
  try {
    const legalDocs = await loadLiveLegalDocumentsForDigest(client);
    if (run.environment === 'LIVE') {
      q182Digest = assertQ182TextsDigest(env['FIXLEVELUP_Q18_2_TEXTS_DIGEST'], legalDocs);
      q183Digest = assertQ183PolicyDigest(env['FIXLEVELUP_Q18_3_POLICY_DIGEST']);
    } else {
      q182Digest = env['FIXLEVELUP_Q18_2_TEXTS_DIGEST']
        ? assertQ182TextsDigest(env['FIXLEVELUP_Q18_2_TEXTS_DIGEST'], legalDocs)
        : computeQ182TextsDigest(legalDocs);
      q183Digest = env['FIXLEVELUP_Q18_3_POLICY_DIGEST']
        ? assertQ183PolicyDigest(env['FIXLEVELUP_Q18_3_POLICY_DIGEST'])
        : computeQ183PolicyDigest();
    }
  } finally {
    client.release();
  }

  const servicePorts = new ChannelEvidenceServicePorts(deps.pool);
  await servicePorts.beginChannelLiveAcceptanceRun(principal, { runId });

  let russianTrustedCaVerified = false;
  let scenarios: readonly LiveAcceptanceScenarioResult[];
  let outcome: 'PASS' | 'FAIL';
  let vkDirectSendProbe: LiveAcceptanceReport['vkDirectSendProbe'];
  let vkPhoneDiagnostic: LiveAcceptanceReport['vkPhoneDiagnostic'];

  try {
    const caCheck = inspectRussianTrustedCaPool({
      env,
      ...deps.probes?.caInspection,
    });
    russianTrustedCaVerified = caCheck.ok;

    if (run.provider === 'MAX') {
      const maxRes = await runMaxMatrix(run, deps, russianTrustedCaVerified || run.environment === 'SYNTHETIC', env);
      scenarios = maxRes.scenarios;
      outcome = maxRes.allPassed && (run.environment !== 'LIVE' || russianTrustedCaVerified) ? 'PASS' : 'FAIL';
    } else if (run.provider === 'VK') {
      const vkRes = await runVkMatrix(run, deps);
      scenarios = vkRes.scenarios;
      vkDirectSendProbe = vkRes.vkDirectSendProbe;
      vkPhoneDiagnostic = vkRes.vkPhoneDiagnostic;
      outcome = vkRes.allPassed && (run.environment !== 'LIVE' || russianTrustedCaVerified) ? 'PASS' : 'FAIL';
    } else {
      // TG заморожен по D115 — исполнение матрицы не допускает PASS.
      scenarios = [
        { id: 'TG-L1', status: 'FROZEN', detail: 'D115 moratorium' },
        { id: 'TG-L2', status: 'FROZEN', detail: 'D115 moratorium' },
        { id: 'TG-L3', status: 'FROZEN', detail: 'D115 moratorium' },
        { id: 'TG-L4', status: 'FROZEN', detail: 'D115 moratorium' },
        { id: 'TG-L5', status: 'FROZEN', detail: 'D115 moratorium' },
      ];
      outcome = 'FAIL';
    }
  } catch {
    scenarios = [{ id: `${run.provider}-L-ERROR`, status: 'FAIL', detail: 'PROBE_EXECUTION_ERROR' }];
    outcome = 'FAIL';
  }

  const gitSha = deps.gitSha ?? env['FIXLEVELUP_GIT_SHA'] ?? env['GITHUB_SHA'] ?? 'local-dev';
  const report: LiveAcceptanceReport = {
    schemaVersion: 1,
    provider: run.provider,
    connectionId: run.connectionId,
    configurationRevision: run.configurationRevision,
    credentialKeyVersion: run.credentialKeyVersion,
    protocolRef: run.protocolRef,
    gitSha,
    q18_2_texts_digest: q182Digest,
    q18_3_policy_digest: q183Digest,
    russianTrustedCaVerified,
    participantRef: run.participantRef,
    authorizationRef: run.authorizationRef,
    scenarios,
    notReadyBoundaries: Object.freeze(['P09B', 'P11A']),
    vkProofAutoEnable: false,
    ...(vkDirectSendProbe !== undefined ? { vkDirectSendProbe } : {}),
    ...(vkPhoneDiagnostic !== undefined ? { vkPhoneDiagnostic } : {}),
  };

  const sensitiveValues = await collectSensitiveValuesForRun(run, deps, env);
  const stored = await deps.reportStore.writeReport(run.runId, report, {
    sensitiveValues,
  });

  // Строго через databaseNow(pool), никогда new Date().toISOString()!
  const completedAt = await databaseNow(deps.pool);
  const appliedOutcome = await servicePorts.recordLiveAcceptance(principal, {
    runId: run.runId,
    reportRef: stored.reportRef,
    reportChecksum: stored.reportChecksum,
    outcome,
    completedAt,
    reviewerStaffId: run.requestedBy,
  });

  return Object.freeze({
    runId: run.runId,
    provider: run.provider,
    outcome,
    reportRef: stored.reportRef,
    reportChecksum: stored.reportChecksum,
    completedAt,
    reviewerStaffId: run.requestedBy,
    appliedOutcome,
    report,
  });
}

export function resolveLiveAcceptanceCliEnvironment(
  runEnvironment: ChannelEnvironment,
  env: NodeJS.ProcessEnv,
): ChannelEnvironment {
  const raw = env['FIXLEVELUP_CHANNEL_ENVIRONMENT']?.trim();
  if (raw !== undefined && raw.length > 0) {
    if (raw !== 'SYNTHETIC' && raw !== 'LIVE') {
      throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT must be SYNTHETIC or LIVE');
    }
    if (raw !== runEnvironment) {
      throw new Error(`FIXLEVELUP_CHANNEL_ENVIRONMENT (${raw}) disagrees with run environment (${runEnvironment})`);
    }
  }
  return runEnvironment;
}

const EVIDENCE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const EVIDENCE_TOP_KEYS = new Set([
  'maxL1',
  'maxL2',
  'maxL3',
  'maxL4',
  'maxL5EndpointId',
  'vkL1',
  'vkL2',
  'vkL3',
  'vkL4EndpointId',
  'vkL4PermissionDenied',
  'vkL5',
  'gitSha',
]);
const SCENARIO_KEYS = new Set(['ok', 'clientVersions', 'detail']);
const VK_L5_KEYS = new Set([
  'ok',
  'entries',
  'negativeTestUnverifiedPhone',
  'vkPhoneServerVerificationBasis',
  'vkCrossChannelPolicyVerdict',
  'detail',
]);
const VK_ENTRY_KEYS = new Set(['platform', 'clientVersion', 'fieldShapes']);
const VK_PLATFORMS = new Set(['iOS', 'Android', 'Web', 'm.vk.ru']);
const VK_BASES = new Set(['SIGN_ONLY_FOR_VERIFIED', 'SERVER_API_REQUIRED', 'UNVERIFIED_POSSIBLE_BLOCKED']);
const VK_POLICY_VERDICTS = new Set(['PLATFORM_UNRESTRICTED', 'CUSTOMER_CONSENT']);

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid probe evidence ${label}: expected object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid probe evidence ${label}: unexpected key ${key}`);
    }
  }
}

function parseStringRecord(value: unknown, label: string): Readonly<Record<string, string>> {
  const obj = assertPlainObject(value, label);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') {
      throw new Error(`Invalid probe evidence ${label}.${k}: expected string`);
    }
    out[k] = v;
  }
  return Object.freeze(out);
}

function parseScenarioProbeEvidence(value: unknown, label: string): () => Promise<ScenarioProbeResult> {
  const obj = assertPlainObject(value, label);
  assertAllowedKeys(obj, SCENARIO_KEYS, label);
  if (typeof obj['ok'] !== 'boolean') {
    throw new Error(`Invalid probe evidence ${label}.ok: expected boolean`);
  }
  const detail = obj['detail'];
  if (detail !== undefined && typeof detail !== 'string') {
    throw new Error(`Invalid probe evidence ${label}.detail: expected string`);
  }
  const clientVersions = obj['clientVersions'] !== undefined
    ? parseStringRecord(obj['clientVersions'], `${label}.clientVersions`)
    : undefined;
  const result: ScenarioProbeResult = Object.freeze({
    ok: obj['ok'],
    ...(clientVersions !== undefined ? { clientVersions } : {}),
    ...(detail !== undefined ? { detail } : {}),
  });
  return () => Promise.resolve(result);
}

function parseVkL5DiagnosticEvidence(value: unknown): () => Promise<VkL5DiagnosticResult> {
  const obj = assertPlainObject(value, 'vkL5');
  assertAllowedKeys(obj, VK_L5_KEYS, 'vkL5');
  if (typeof obj['ok'] !== 'boolean') {
    throw new Error('Invalid probe evidence vkL5.ok: expected boolean');
  }
  if (!Array.isArray(obj['entries'])) {
    throw new Error('Invalid probe evidence vkL5.entries: expected array');
  }
  const entries: VkPhoneDiagnosticEntry[] = obj['entries'].map((rawEntry, index) => {
    const label = `vkL5.entries[${String(index)}]`;
    const entry = assertPlainObject(rawEntry, label);
    assertAllowedKeys(entry, VK_ENTRY_KEYS, label);
    const platform = entry['platform'];
    if (typeof platform !== 'string' || !VK_PLATFORMS.has(platform)) {
      throw new Error(`Invalid probe evidence ${label}.platform`);
    }
    const clientVersion = entry['clientVersion'];
    if (typeof clientVersion !== 'string' || clientVersion.trim().length === 0) {
      throw new Error(`Invalid probe evidence ${label}.clientVersion`);
    }
    const fieldShapes = parseStringRecord(entry['fieldShapes'], `${label}.fieldShapes`);
    return Object.freeze({
      platform: platform as VkPhoneDiagnosticEntry['platform'],
      clientVersion,
      fieldShapes,
    });
  });
  const negativeTest = obj['negativeTestUnverifiedPhone'];
  if (typeof negativeTest !== 'string' || negativeTest.trim().length === 0) {
    throw new Error('Invalid probe evidence vkL5.negativeTestUnverifiedPhone');
  }
  const basis = obj['vkPhoneServerVerificationBasis'];
  if (typeof basis !== 'string' || !VK_BASES.has(basis)) {
    throw new Error('Invalid probe evidence vkL5.vkPhoneServerVerificationBasis');
  }
  const verdict = obj['vkCrossChannelPolicyVerdict'];
  if (typeof verdict !== 'string' || !VK_POLICY_VERDICTS.has(verdict)) {
    throw new Error('Invalid probe evidence vkL5.vkCrossChannelPolicyVerdict');
  }
  const detail = obj['detail'];
  if (detail !== undefined && typeof detail !== 'string') {
    throw new Error('Invalid probe evidence vkL5.detail');
  }
  const result: VkL5DiagnosticResult = Object.freeze({
    ok: obj['ok'],
    entries: Object.freeze(entries),
    negativeTestUnverifiedPhone: negativeTest,
    vkPhoneServerVerificationBasis: basis as VkPhoneServerVerificationBasis,
    vkCrossChannelPolicyVerdict: verdict as VkCrossChannelPolicyVerdict,
    ...(detail !== undefined ? { detail } : {}),
  });
  return () => Promise.resolve(result);
}

export interface ParsedLiveProbeEvidence {
  readonly probes: LiveAcceptanceProbes;
  readonly gitSha?: string | undefined;
}

export function parseLiveProbeEvidence(raw: unknown): ParsedLiveProbeEvidence {
  const parsedInput = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  const obj = assertPlainObject(parsedInput, 'root');
  assertAllowedKeys(obj, EVIDENCE_TOP_KEYS, 'root');

  const maxL1 = obj['maxL1'] !== undefined ? parseScenarioProbeEvidence(obj['maxL1'], 'maxL1') : undefined;
  const maxL2 = obj['maxL2'] !== undefined ? parseScenarioProbeEvidence(obj['maxL2'], 'maxL2') : undefined;
  const maxL3 = obj['maxL3'] !== undefined ? parseScenarioProbeEvidence(obj['maxL3'], 'maxL3') : undefined;
  const maxL4 = obj['maxL4'] !== undefined ? parseScenarioProbeEvidence(obj['maxL4'], 'maxL4') : undefined;
  const vkL1 = obj['vkL1'] !== undefined ? parseScenarioProbeEvidence(obj['vkL1'], 'vkL1') : undefined;
  const vkL2 = obj['vkL2'] !== undefined ? parseScenarioProbeEvidence(obj['vkL2'], 'vkL2') : undefined;
  const vkL3 = obj['vkL3'] !== undefined ? parseScenarioProbeEvidence(obj['vkL3'], 'vkL3') : undefined;

  const maxL5EndpointId = obj['maxL5EndpointId'];
  if (maxL5EndpointId !== undefined && (typeof maxL5EndpointId !== 'string' || !EVIDENCE_UUID_RE.test(maxL5EndpointId))) {
    throw new Error('Invalid probe evidence maxL5EndpointId: expected UUID');
  }
  const vkL4EndpointId = obj['vkL4EndpointId'];
  if (vkL4EndpointId !== undefined && (typeof vkL4EndpointId !== 'string' || !EVIDENCE_UUID_RE.test(vkL4EndpointId))) {
    throw new Error('Invalid probe evidence vkL4EndpointId: expected UUID');
  }
  let vkL4PermissionDenied: (() => Promise<boolean>) | undefined;
  if (obj['vkL4PermissionDenied'] !== undefined) {
    if (typeof obj['vkL4PermissionDenied'] !== 'boolean') {
      throw new Error('Invalid probe evidence vkL4PermissionDenied: expected boolean');
    }
    const denied = obj['vkL4PermissionDenied'];
    vkL4PermissionDenied = () => Promise.resolve(denied);
  }
  const vkL5 = obj['vkL5'] !== undefined ? parseVkL5DiagnosticEvidence(obj['vkL5']) : undefined;
  const gitSha = obj['gitSha'];
  if (gitSha !== undefined && (typeof gitSha !== 'string' || gitSha.trim().length === 0)) {
    throw new Error('Invalid probe evidence gitSha: expected non-empty string');
  }

  const probes: LiveAcceptanceProbes = Object.freeze({
    ...(maxL1 !== undefined ? { maxL1 } : {}),
    ...(maxL2 !== undefined ? { maxL2 } : {}),
    ...(maxL3 !== undefined ? { maxL3 } : {}),
    ...(maxL4 !== undefined ? { maxL4 } : {}),
    ...(maxL5EndpointId !== undefined ? { maxL5EndpointId } : {}),
    ...(vkL1 !== undefined ? { vkL1 } : {}),
    ...(vkL2 !== undefined ? { vkL2 } : {}),
    ...(vkL3 !== undefined ? { vkL3 } : {}),
    ...(vkL4EndpointId !== undefined ? { vkL4EndpointId } : {}),
    ...(vkL4PermissionDenied !== undefined ? { vkL4PermissionDenied } : {}),
    ...(vkL5 !== undefined ? { vkL5 } : {}),
  });

  return Object.freeze({
    probes,
    ...(gitSha !== undefined ? { gitSha: gitSha.trim() } : {}),
  });
}

export async function loadLiveProbeEvidenceFromFile(filePath: string): Promise<ParsedLiveProbeEvidence> {
  const rawUtf8 = await readFile(filePath, 'utf8');
  return parseLiveProbeEvidence(rawUtf8);
}

export async function runLiveAcceptanceWithPool(
  pool: RunLiveAcceptanceDeps['pool'],
  runId: string,
  env: NodeJS.ProcessEnv,
  logger: SafeLogger,
  reportStore?: ReportStorePort,
  probes?: LiveAcceptanceProbes,
): Promise<LiveAcceptanceExecutionSummary> {
  const run = await loadLiveAcceptanceRunRecord(pool, runId);
  const environment = resolveLiveAcceptanceCliEnvironment(run.environment, env);
  const rawEvidencePath = env['FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE'];
  let loaded: ParsedLiveProbeEvidence | undefined;
  if (rawEvidencePath !== undefined) {
    const trimmedPath = rawEvidencePath.trim();
    if (trimmedPath.length === 0) {
      throw new Error('FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE must not be empty');
    }
    loaded = await loadLiveProbeEvidenceFromFile(trimmedPath);
  }
  const mergedProbes: LiveAcceptanceProbes | undefined =
    loaded !== undefined || probes !== undefined ? { ...loaded?.probes, ...probes } : undefined;
  const { buildCheckerAdapterRegistryFromEnv } = await import('./checker-cli.js');
  const adapterRegistry = await buildCheckerAdapterRegistryFromEnv(pool, environment, env, logger);
  const reportDir = env['FIXLEVELUP_LIVE_REPORT_DIR'] ?? '/var/lib/fixlevelup/live-reports';
  const gitSha = env['FIXLEVELUP_GIT_SHA'] ?? loaded?.gitSha;
  return executeLiveAcceptanceRun(runId, {
    pool,
    adapterRegistry,
    reportStore: reportStore ?? createLocalReportStore(reportDir),
    env,
    ...(mergedProbes !== undefined ? { probes: mergedProbes } : {}),
    ...(gitSha !== undefined ? { gitSha } : {}),
  });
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
    const runId = process.env['FIXLEVELUP_LIVE_ACCEPTANCE_RUN_ID'];
    if (!runId) {
      throw new Error('FIXLEVELUP_LIVE_ACCEPTANCE_RUN_ID is required');
    }
    const database = loadDatabaseConfig(process.env);
    const admission = loadRuntimeAdmission(process.env, { database, requiredConsumer: 'WORKER' });
    const authorization = await admitProcess(admission, {
      database,
      approvalTimeoutMs: Number(process.env['LAUNCH_APPROVAL_TIMEOUT_MS'] ?? 10_000),
    });
    const pool = admittedPool({ authorization, kind: 'WORKER' }, database, {
      max: 2,
      application_name: 'fixlevelup-t-live-recorder',
    });
    pool.on('error', () => undefined);
    try {
      await runLiveAcceptanceWithPool(pool, runId, process.env, logger);
      logger.event('started');
    } finally {
      await pool.end();
    }
  } catch (error) {
    // Причина стартового отказа иначе теряется полностью: `SafeLogger` намеренно
    // не пишет произвольные сообщения (они могут содержать секреты). Но без
    // причины `startup_failed` не разобрать, поэтому под явным флагом выводится
    // ОГРАНИЧЕННЫЙ дескриптор: имя ошибки и первые 300 символов сообщения.
    if (process.env['FIXLEVELUP_DEBUG_STARTUP'] === '1') {
      const name = error instanceof Error ? error.name : 'unknown';
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[startup] ${name}: ${message.slice(0, 300)}\n`);
    }
    logger.event(error instanceof ProcessAdmissionError ? 'admission_denied' : 'startup_failed');
    if (process.connected && typeof process.disconnect === 'function') {
      process.disconnect();
    }
    process.exit(1);
  }
}
