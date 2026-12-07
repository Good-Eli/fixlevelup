/**
 * P07-STORE · the composition-T API entry point with the cloud witness mounted (§7.2).
 *
 * `bootstrap/api.ts` is the RELEASE entry point: it compiles and runs in `R`, so it can never
 * import the witness subtree. This file is its T counterpart. It loads the same admission
 * contour, then mounts the four CRM routes by passing the module returned by
 * `cloudWitnessModule(...)` through the GENERIC `extraModules` seam of `createApi`.
 *
 * A T process is started with `node dist-t/bootstrap/t-main.js` (see `tsconfig.t.json`), and the
 * release artifact never contains this file: `tsconfig.build.json` excludes
 * `src/infrastructure/cloud-witness/**`, and this bootstrap file is excluded alongside it.
 *
 * **Credentials are operator-provided environment values.** They are read here, never logged,
 * and never echoed into an error. A missing credential is a startup failure, not a degraded
 * witness: a half-configured cloud journal is worse than none, because it would report PASS on
 * a contour that cannot be recovered.
 */
import 'reflect-metadata';
import { Pool } from 'pg';
import { createApi } from './factories.js';
import { loadConfig } from '../runtime/config.js';
import { SafeLogger } from '../runtime/safe-logger.js';
import { registerShutdown } from '../runtime/lifecycle.js';
import { loadDatabaseConfig } from '../infrastructure/database/runtime-database.js';
import { loadRuntimeAdmission } from '../infrastructure/admission/runtime-admission.js';
import { admitProcess, ProcessAdmissionError } from '../infrastructure/admission/process-admission.js';
import { loadWebAuthConfig } from '../auth/web-auth.config.js';
import { loadTelegramAuthConfig } from '../auth/telegram-auth.config.js';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { createPgFileLedger, createPgFloorStore } from '../files/file-ledger/index.js';
import type { DurableFloorStore, FileLedger, LedgerLimits } from '../files/file-ledger/contract.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../history/revocation/reconciler.js';
import {
  cloudWitnessModule, createCloudWitnessRuntime, createDeferredCloudWitnessAuthorization,
} from '../infrastructure/cloud-witness/t-composition.js';
import { createMaxTCompositionModule } from '../channels/max/index.js';
import { createVkTCompositionModule } from '../channels/vk/index.js';
import { ChannelAdminModule, createDeferredChannelAdminAuthorization } from '../channels/admin/channel-admin.module.js';
import { createChannelOfferPorts } from '../channels/admin/ports.js';
import type { ChannelEnvironment } from '../channels/admin/types.js';
import {
  assertLiveTlsPreflight,
  createConnectionSecretProvider,
  loadLiveLegalDocumentsForDigest,
} from '../channels/live/index.js';
import { assertQ182TextsDigest } from '../notifications/production-templates.js';
import {
  createMaxAlertChannelBindingPort,
  createStaffAlertBridgeTModule,
  loadMaxAlertConnectionsFromEnv,
  tryConsumeStaffAlertLinkFromMax,
} from '../staff-notifications/alert-channels-bridge/max-alert-bridge.js';
import { CloudWitnessOperationError } from '../infrastructure/cloud-witness/errors.js';
import type { WitnessCredential } from '../infrastructure/cloud-witness/composition.js';
import { CLOUD_WITNESS_PROFILE_CODES } from '../infrastructure/cloud-witness/config.js';
import type { DatabaseConfig } from '../infrastructure/database/runtime-database.js';
import { admittedPool } from '../infrastructure/admission/pool-guard.js';
import { AuthorizationResources } from '../authz/authorization.resources.js';


const logger = new SafeLogger('api');
/** Sentinel: the admission stage already logged its own typed event. */
const STAGE_DONE = new Error('admission-stage-logged');

/** An operator environment value, or a closed startup failure. */
function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value.length === 0) { throw new Error(`Missing ${name}`); }
  return value;
}

/**
 * A durable-state DIRECTORY from the operator environment.
 *
 * `FileRevocationStore`, `FileClientFileStore` and `FilePendingLedgerStore` all JOIN their own
 * file name inside the configured directory, so a value ending in `.jsonl` would make the store
 * create a DIRECTORY named like a journal and write nowhere the operator configured. The old
 * file-path form is refused instead of silently accepted; the message names the variable, never
 * its value.
 */
function stateDirectoryEnv(name: string, fallback: string): string {
  const value = env(name, fallback);
  if (/\.jsonl$/iu.test(value)) { throw new Error(`Invalid ${name}: expected a directory`); }
  return value;
}

/**
 * The OPERATOR pool of this process.
 *
 * `file_ledger.fence_writer` is an operator function: the runtime role may append events but
 * may not change the writer epoch, so `createPgFileLedger` requires a separate pool with the
 * migration-owner role (`pg-ledger.ts` `operatorPool`). Reusing the runtime pool here would
 * make every `fenceLedgerWriter` call refuse, which is exactly the silent gap §2.3(3) forbids.
 *
 * The credential is an operator value: read from the environment, never logged, never echoed.
 */
function loadOperatorPool(database: DatabaseConfig): Pool {
  const password = env('FIXLEVELUP_MIGRATOR_PASSWORD');
  if (password.length < 32 || password.length > 256 || /[\r\n\0]/.test(password)) {
    throw new Error('Invalid FIXLEVELUP_MIGRATOR_PASSWORD');
  }
  const operatorPool = new Pool({ host: database.host, port: database.port, database: database.database,
    user: 'fixlevelup_migrator', password, max: 2, application_name: 'fixlevelup-t-witness-operator' });
  // Never log driver errors or credentials.
  operatorPool.on('error', () => undefined);
  return operatorPool;
}

/**
 * The file ledger and floor the witness wraps, loaded from the OPERATOR environment.
 *
 * The file ledger is a separate trust domain from the witness: its Ed25519 signer authenticates
 * ledger heads, while the witness key signs manifests. This loader therefore checks that the
 * configured private and public keys are actually a PAIR — a mismatched pair would make every
 * proof fail with `LEDGER_DENIED` and look exactly like a tampered ledger.
 *
 * `operatorPool` is passed through because the writer fence is an operator operation
 * (`pg-ledger.ts` `fenceLedgerWriter`): without it the fence refuses unconditionally.
 */
function loadFileLedger(pool: Pool, operatorPool: Pool): {
  readonly ledger: FileLedger;
  readonly floor: DurableFloorStore;
  readonly signerPublicKey: KeyObject;
  readonly limits: LedgerLimits;
} {
  const privateKey = createPrivateKey(env('FILE_LEDGER_SIGNING_PRIVATE_KEY_PEM'));
  const signerPublicKey = createPublicKey(env('FILE_LEDGER_SIGNING_PUBLIC_KEY_PEM'));
  const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const declared = signerPublicKey.export({ type: 'spki', format: 'der' });
  if (!derived.equals(declared)) { throw new Error('File ledger key pair does not match'); }
  const limits: LedgerLimits = Object.freeze({
    maxItems: Number(env('FILE_LEDGER_MAX_ITEMS', '64')),
    maxProofEvents: Number(env('FILE_LEDGER_MAX_PROOF_EVENTS', '4096')),
  });
  const ledger = createPgFileLedger(pool, { mode: 'local-synthetic', signerPool: pool, operatorPool,
    privateKey, limits });
  return { ledger, floor: createPgFloorStore(pool), signerPublicKey, limits };
}

/**
 * Reads the transport credentials of every configured profile.
 *
 * The values are read from the operator environment and handed straight to the composition;
 * they are never logged, and a missing pair is a startup failure. The `secretRef` in the
 * database is an EXTERNAL REFERENCE, so the actual key material lives only in this process.
 */
function loadCredentials(env: NodeJS.ProcessEnv): readonly WitnessCredential[] {
  const credentials: WitnessCredential[] = [];
  for (const profileCode of CLOUD_WITNESS_PROFILE_CODES) {
    const accessKeyId = env[`CLOUD_WITNESS_${profileCode}_ACCESS_KEY_ID`];
    const secretAccessKey = env[`CLOUD_WITNESS_${profileCode}_SECRET_ACCESS_KEY`];
    if (accessKeyId === undefined || secretAccessKey === undefined) { continue; }
    if (accessKeyId.length === 0 || secretAccessKey.length === 0) { continue; }
    credentials.push(Object.freeze({ profileCode,
      accessKeyId, secretAccessKey }));
  }
  if (credentials.length === 0) {
    throw new Error('Cloud witness requires at least one profile credential');
  }
  return Object.freeze(credentials);
}

try {
  const config = loadConfig(process.env);
  const database = loadDatabaseConfig(process.env);
  let admission;
  try {
    admission = loadRuntimeAdmission(process.env, { database, requiredConsumer: 'API' });
  } catch {
    logger.event('admission_missing');
    throw STAGE_DONE;
  }
  let processAuthorization;
  try {
    processAuthorization = await admitProcess(admission, {
      database,
      approvalTimeoutMs: Number(process.env['LAUNCH_APPROVAL_TIMEOUT_MS'] ?? 10_000),
    });
  } catch (error) {
    logger.event(error instanceof ProcessAdmissionError ? 'admission_denied' : 'startup_failed');
    throw STAGE_DONE;
  }
  const webAuth = loadWebAuthConfig(process.env);
  if (webAuth === undefined) { throw new Error('Cloud witness requires web authentication'); }
  const telegramAuth = loadTelegramAuthConfig(process.env);
  // The witness pool is separate from the authorization pool: the routes open SHORT
  // transactions on it, so a saturated witness query can never starve staff authentication.
  //
  // P05-01 §7: it is a RUNTIME DB consumer, so it goes through `admittedPool` — every checkout
  // re-verifies the launch admission and the exact physical profile (`verifyConnection` +
  // `verifyPhysicalProfile`) instead of opening an unguarded `new Pool(...)` that could serve
  // business SQL on a drifted or rolled-back database.
  const pool = admittedPool({ authorization: processAuthorization, kind: 'API' }, database,
    { max: 4, application_name: 'fixlevelup-t-witness' });
  // Never log driver errors or credentials.
  pool.on('error', () => undefined);
  // The OPERATOR pool: the writer fence is an operator operation, so the file ledger needs a
  // second, privileged connection rather than the runtime role (§2.3(3)). It is NOT a runtime
  // consumer (the admission pins the runtime role, so `admittedPool` would refuse it by design);
  // it stays an operator-owned connection with the migration-owner role.
  const operatorPool = loadOperatorPool(database);
  // The durable local state DIRECTORIES (one per store). Without a writable one the contour
  // cannot run: an in-memory store would forget every unconfirmed publication on restart
  // (§2.2(1)). The stores join their own file name inside the directory, so a `.jsonl` value
  // here would create a directory named like a file.
  const stateDirectory = {
    revocation: stateDirectoryEnv('CLOUD_WITNESS_STATE_REVOCATION', '/var/lib/fixlevelup/cloud-witness/revocation'),
    clientFiles: stateDirectoryEnv('CLOUD_WITNESS_STATE_CLIENT_FILES', '/var/lib/fixlevelup/cloud-witness/client-files'),
    pending: stateDirectoryEnv('CLOUD_WITNESS_STATE_PENDING', '/var/lib/fixlevelup/cloud-witness/pending'),
    floor: stateDirectoryEnv('CLOUD_WITNESS_STATE_FLOOR', '/var/lib/fixlevelup/cloud-witness/floor'),
  };
  // The file-ledger signer and floor belong to the FILE LEDGER owner; the witness only wraps
  // them. A witness runtime that constructed them would blur two separate trust domains.
  const fileLedger = loadFileLedger(pool, operatorPool);
  // The four CRM routes must run on the REAL container `AuthorizationService`: the module is
  // built before the Nest container exists, so a deferred proxy is bound immediately after
  // `createApi(...)` returns (before any request can be served in practice; an unbound call is a
  // closed 503, never an unauthenticated pass). Passing the process admission here used to make
  // every route fail with `this.authz.withCloudWitness is not a function`.
  const witnessAuthorization = createDeferredCloudWitnessAuthorization();
  const runtime = createCloudWitnessRuntime(process.env, {
    pool,
    credentials: loadCredentials(process.env),
    authorization: { authorizationService: witnessAuthorization, webAuthConfig: webAuth },
    stateDirectory,
    fileLedger,
    logger: { event: (event) => { logger.event(event); } },
  });
  // §5(2)/§5(3): the live-writer verdict is read BEFORE the process reports itself started, so
  // an inconsistent manifest/database pair is a startup failure instead of a first-request
  // surprise. The ONE admitted blocked reason is the seed placeholder: it is the initial
  // provisioning state, and every live writer refuses on its own until Register + Probe +
  // Switch have completed, so a seed database can still be bootstrapped without admitting a
  // single live write.
  if (typeof runtime.composition.manifest.repairMirrors === 'function') {
    try {
      await runtime.composition.manifest.serialize(() =>
        runtime.generationLock(async () => { await runtime.composition.manifest.repairMirrors?.(); }));
    } catch (error) {
      if (error instanceof CloudWitnessOperationError && error.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION') {
        logger.event('cloud_witness_integrity_violation');
        throw new Error('Cloud witness parity check failed', { cause: error });
      }
    }
  }
  const verdict = await runtime.gate.verdict();
  if (verdict.blocked && verdict.reason !== 'SEED_PLACEHOLDER') {
    logger.event(verdict.reason === 'SIGNATURE_INVALID' || verdict.reason === 'PARITY_MISMATCH'
      ? 'cloud_witness_integrity_violation' : 'cloud_witness_unavailable');
    throw new Error('Cloud witness parity check failed');
  }
  // The local durable client-file ledger is the other half of the same contour: a broken chain
  // is a startup failure, and an unattested head keeps every deletion operation fail-closed
  // until the adapter's local-ahead catch-up republishes it (§2.4(2)).
  const clientFileHead = await runtime.clientFileLedger.currentHead();
  const clientFileLineage = await runtime.clientFileLedger.verifyLineage();
  if (!clientFileLineage.continuous || clientFileLineage.headSeq !== clientFileHead.headSeq
    || clientFileLineage.headHash !== clientFileHead.headHash) {
    throw new Error('Cloud witness client-file ledger is not continuous');
  }
  if (!clientFileHead.attestedAfterRestore) {
    // Not a silent PASS: the head stays unattested, so every consumer of this contour refuses,
    // and the next `appendDeletionEvent` performs the idempotent catch-up that repairs it.
    logger.event('cloud_witness_unavailable');
  }
  const revocationGate = new RevocationRuntimeGate();
  if (!verdict.blocked) {
    const mergedHistory = await runtime.restore.mergedHistory();
    const witnessed = mergedHistory.clientFileHistory;
    const local = await runtime.clientFileLedger.readDeletionEvents(witnessed.headSeq);
    if (!witnessed.attestedAfterRestore || local.length !== witnessed.events.length
      || (clientFileHead.attestedAfterRestore && clientFileHead.headSeq !== witnessed.headSeq)
      || witnessed.events.some((event, index) => {
        const counterpart = local[index];
        return counterpart === undefined || counterpart.seq !== event.seq || counterpart.hash !== event.hash
          || counterpart.eventId !== event.eventId || counterpart.intentId !== event.intentId;
      })) {
      throw new Error('Cloud witness client-file history disagrees with durable state');
    }
    // Validate the deletion ledger before reconciliation marks runtime ready. A local-ahead
    // publication remains retryable, while a missing or divergent local prefix requires restore.
    await new RevocationReconciler().reconcile(pool, runtime.revocationJournal,
      revocationGate, {
        witness: {
          chain: () => runtime.restore.chain(),
          journal: () => Promise.resolve(mergedHistory.revocationJournal),
        },
      });
  }
  const witness = cloudWitnessModule(runtime, {
    authorizationService: witnessAuthorization, webAuthConfig: webAuth,
  });
  const rawChannelEnv = process.env['FIXLEVELUP_CHANNEL_ENVIRONMENT']?.trim();
  let channelEnvironment: ChannelEnvironment = 'SYNTHETIC';
  if (rawChannelEnv !== undefined && rawChannelEnv.length > 0) {
    if (rawChannelEnv !== 'SYNTHETIC' && rawChannelEnv !== 'LIVE') {
      throw new Error('Invalid FIXLEVELUP_CHANNEL_ENVIRONMENT: expected SYNTHETIC or LIVE');
    }
    channelEnvironment = rawChannelEnv;
  } else if (process.env['NODE_ENV'] === 'production') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT is required when NODE_ENV=production');
  }
  if (channelEnvironment === 'LIVE') {
    assertLiveTlsPreflight({ env: process.env });
    const legalClient = await pool.connect();
    try {
      const legalDocs = await loadLiveLegalDocumentsForDigest(legalClient);
      assertQ182TextsDigest(process.env['FIXLEVELUP_Q18_2_TEXTS_DIGEST'], legalDocs);
    } finally {
      legalClient.release();
    }
  }
  const channelOfferPorts = createChannelOfferPorts({ environment: channelEnvironment });
  const channelSecretProvider = createConnectionSecretProvider({ env: process.env });
  const channelAdminAuthorization = createDeferredChannelAdminAuthorization();
  const channelAdmin = ChannelAdminModule.register({
    authorizationService: channelAdminAuthorization,
    webAuthConfig: webAuth,
    pool,
    env: process.env,
    config: { environment: channelEnvironment, composition: 'T' },
  });
  const maxAlertConnections = loadMaxAlertConnectionsFromEnv(process.env);
  const staffAlertBridge = createStaffAlertBridgeTModule(createMaxAlertChannelBindingPort(maxAlertConnections));
  const maxChannel = createMaxTCompositionModule({
    pool,
    revocationGate,
    revocationJournal: runtime.revocationJournal,
    clientFileLedger: runtime.clientFileLedger,
    logger,
    env: process.env,
    offerPorts: channelOfferPorts,
    secretProvider: channelSecretProvider,
    overrides: {
      onStaffAlertLinkCode: (req) => tryConsumeStaffAlertLinkFromMax(pool, {
        connectionId: req.connectionId,
        externalSubject: req.subject,
        text: req.text,
        sendReply: req.sendReply,
      }),
    },
  });
  const vkChannel = createVkTCompositionModule({
    pool,
    env: process.env,
    logger,
    offerPorts: {
      revocationGate,
      revocationJournal: runtime.revocationJournal,
      clientFileLedger: runtime.clientFileLedger,
    },
    secretProvider: channelSecretProvider,
  });
  const app = await createApi(
    config,
    logger,
    database,
    webAuth,
    telegramAuth,
    processAuthorization,
    [witness, maxChannel, vkChannel, channelAdmin, staffAlertBridge],
  );
  // Bind the REAL container authority the rest of the CRM uses (§4.3:244). `AuthorizationResources`
  // is the root-module provider that owns it; resolving the provider (not a fresh instance) keeps
  // ONE authorization pool and ONE `withCloudWitness` / `withChannelAdmin` policy for the whole process.
  witnessAuthorization.bind(app.get(AuthorizationResources).service);
  channelAdminAuthorization.bind(app.get(AuthorizationResources).service);
  // The pools this process OWNS are released on shutdown AFTER `app.close()` drains HTTP:
  // neither the witness runtime nor the Nest container created them, so their lifetime is this
  // bootstrap's.
  let closedOwned = false;
  const closeOwned = async (): Promise<void> => {
    if (closedOwned) { return; }
    closedOwned = true;
    await Promise.allSettled([runtime.close(), pool.end(), operatorPool.end()]);
  };
  let notifyAppClosed = (): void => undefined;
  const appClosed = new Promise<void>((resolve) => { notifyAppClosed = resolve; });
  const rawAppClose = app.close.bind(app);
  app.close = async (): Promise<void> => {
    try {
      await rawAppClose();
    } finally {
      notifyAppClosed();
      await closeOwned();
    }
  };
  registerShutdown(app, config, logger);
  process.once('SIGINT', () => { void appClosed.then(closeOwned); });
  process.once('SIGTERM', () => { void appClosed.then(closeOwned); });
  logger.event('started');
} catch (error) {
  if (error !== STAGE_DONE) { logger.event('startup_failed'); }
  if (process.connected && typeof process.disconnect === 'function') { process.disconnect(); }
  process.exit(1);
}
