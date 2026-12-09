/**
 * P07 staging — operator launcher for the T composition (docs/P05-PLAN.md §7).
 *
 * WHY THIS FILE EXISTS
 * `t-main.ts` and `t-worker.ts` cannot start on their own: each requires a
 * signed one-time proof, a live IPC channel to a private launcher and a
 * launcher-held witness advisory lock (infrastructure/admission/*). The
 * repository already ships that operator contour for the P03-05/P04-04 browser
 * proofs — `infra/p0305-browser-smoke/launch.mjs` — but it is pinned to the S0
 * profile (21-migration cap, disposable control DB). This staging launcher
 * performs the SAME sequence with the P07 profile against the full migration
 * chain, and it reuses the reviewed modules instead of reimplementing them:
 *
 *   loadRuntimeAdmission · witnessKeyForInstance · signProof · proofDigestOf ·
 *   issueProof · holdWitness/releaseWitness · verifyP07OperatorProfile ·
 *   superviseLaunch (production decideLaunch inside)
 *
 * The modules are imported from `apps/api/dist-t` — the T build already
 * contains them (they are excluded only from the R build). No ephemeral
 * scratch compile is needed and nothing is written into `dist` or `dist-t`.
 *
 * NOT part of the release surface: this file lives under `infra/`, is never
 * imported by `apps/api`, and does not change `R` in any way.
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apiRequire = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Client } = apiRequire('pg');

const DIST_T = resolve(root, 'apps/api/dist-t');
/**
 * Entries that may be launched. `checker-cli` (SCHEDULED_CHECKER) and
 * `live-acceptance-runner` (RECORDER) are NOT optional here: both call
 * `loadRuntimeAdmission` + `admitProcess` with consumer `WORKER` themselves
 * (checker-cli.ts:240-244, live-acceptance-runner.ts:893-894), so a plain
 * `node dist-t/channels/live/checker-cli.js` fails closed with
 * `admission_denied` exactly like the long-running processes.
 */
const ENTRY_ALLOWLIST = Object.freeze([
  'bootstrap/t-main.js',
  'bootstrap/t-worker.js',
  'channels/live/checker-cli.js',
  'channels/live/live-acceptance-runner.js',
]);

/** The P07 physical-profile modules: digests and the operator preflight. */
const catalogUrl = pathToFileURL(resolve(DIST_T, 'infrastructure/database/p07-profile-catalog.js')).href;
const admissionUrl = (name) => pathToFileURL(resolve(DIST_T, `infrastructure/admission/${name}.js`)).href;

function fail(message) {
  process.stderr.write(`[launch-staging] ${message}\n`);
  process.exit(1);
}

function required(name) {
  const value = process.env[name] ?? '';
  if (value.length === 0) { fail(`missing ${name}`); }
  return value;
}

/** SHA-256 over the exact compiled T tree (relative path + bytes), as the harness does. */
function artifactDigestOf(dist, entries) {
  if (!lstatSync(dist).isDirectory()) { fail('apps/api/dist-t is missing; run the `build` profile first'); }
  const files = [];
  const collect = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = resolve(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) { fail(`linked artifact entry: ${path}`); }
      if (stat.isDirectory()) { collect(path); } else if (stat.isFile() && /\.(?:js|mjs|cjs|json)$/u.test(name)) {
        files.push(relative(dist, path));
      }
    }
  };
  collect(dist);
  for (const entry of entries) {
    if (!files.includes(entry)) { fail(`launch entry is not in the compiled tree: ${entry}`); }
  }
  const digest = createHash('sha256').update('fixlevelup/api-dist-t/v1\0');
  for (const entry of files.sort()) {
    const name = Buffer.from(entry.split(sep).join('/'), 'utf8');
    const bytes = readFileSync(resolve(dist, entry));
    digest.update(`${String(name.byteLength)}:${String(bytes.byteLength)}:`).update(name).update(bytes);
  }
  return digest.digest('hex');
}

function parseArgs(argv) {
  const args = { consumer: '', entry: '', childArgs: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--consumer') { args.consumer = argv[index + 1] ?? ''; index += 1; }
    else if (flag === '--entry') { args.entry = argv[index + 1] ?? ''; index += 1; }
    // Everything after `--` is handed to the child untouched (CLI flags of
    // checker-cli / live-acceptance-runner), never interpreted here.
    else if (flag === '--') { args.childArgs = argv.slice(index + 1); break; }
    else { fail(`unknown argument: ${flag}`); }
  }
  if (args.consumer !== 'API' && args.consumer !== 'WORKER') { fail('--consumer must be API or WORKER'); }
  const entry = relative(DIST_T, resolve(DIST_T, args.entry)).split(sep).join('/');
  if (!ENTRY_ALLOWLIST.includes(entry)) { fail(`--entry must be one of ${ENTRY_ALLOWLIST.join(', ')}`); }
  return { consumer: args.consumer, entry, childArgs: args.childArgs };
}

async function main() {
  const { consumer, entry, childArgs } = parseArgs(process.argv.slice(2));

  const app = Object.freeze({
    host: required('DB_HOST'),
    port: Number(required('DB_PORT')),
    database: required('DB_NAME'),
    user: 'fixlevelup_migrator',
    password: required('FIXLEVELUP_MIGRATOR_PASSWORD'),
  });
  const control = Object.freeze({
    host: required('LAUNCH_CONTROL_HOST'),
    port: Number(required('LAUNCH_CONTROL_PORT')),
    database: required('LAUNCH_CONTROL_DATABASE'),
    user: required('LAUNCH_CONTROL_USER'),
    password: required('LAUNCH_CONTROL_PASSWORD'),
  });
  if (app.host !== '127.0.0.1' || app.port !== 55432) { fail('the staging database must be 127.0.0.1:55432'); }

  const catalog = await import(catalogUrl);
  const proofModule = await import(admissionUrl('proof'));
  const registry = await import(admissionUrl('registry'));
  const witness = await import(admissionUrl('witness'));
  const runtimeAdmission = await import(admissionUrl('runtime-admission'));
  const { verifyP07OperatorProfile } = await import(admissionUrl('physical-profile'));
  const { superviseLaunch } = await import(admissionUrl('launcher'));

  const artifactDigest = artifactDigestOf(DIST_T, [entry]);
  const historyManifestDigest = catalog.P07_HISTORY_MANIFEST_DIGEST;
  const physicalContractDigest = catalog.P07_PHYSICAL_CONTRACT_DIGEST;

  // 1. Operator preflight on the connection that will hold the witness. The
  //    reviewed verifier checks the migrator identity, the exact P07 migration
  //    head and the full physical profile — the same predicate the supervisor
  //    re-runs before and after the CAS.
  const witnessClient = new Client({ ...app, connectionTimeoutMillis: 5000, statement_timeout: 30_000,
    query_timeout: 30_000, application_name: `fixlevelup-staging-launcher-${consumer.toLowerCase()}` });
  await witnessClient.connect();
  let stopped = false;
  /** Assigned once the per-instance witness key is derived, below. */
  let witnessKey;
  const stopWitness = async () => {
    if (stopped) { return; }
    stopped = true;
    if (witnessKey !== undefined) {
      await witness.releaseWitness(witnessClient, witnessKey).catch(() => undefined);
    }
    await witnessClient.end().catch(() => undefined);
  };

  const identity = (await witnessClient.query(`SELECT (SELECT oid FROM pg_catalog.pg_database
    WHERE datname = current_database()) AS oid`)).rows[0];
  const databaseOid = identity?.oid;
  if (!Number.isSafeInteger(databaseOid) || databaseOid <= 0) { fail('cannot resolve the database OID'); }

  const instanceId = randomUUID();
  const launchNonce = randomUUID();
  const channelId = randomUUID();
  const issuerGeneration = 1;
  const witnessKeyForInstance = runtimeAdmission.witnessKeyForInstance(instanceId);
  witnessKey = witnessKeyForInstance;
  await witness.holdWitness(witnessClient, witnessKeyForInstance);
  const witnessPid = (await witnessClient.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
  if (!Number.isSafeInteger(witnessPid) || witnessPid <= 0) { fail('launcher witness pid is missing'); }

  if (!await verifyP07OperatorProfile(witnessClient, { database: app.database, databaseOid })) {
    await stopWitness();
    fail('operator preflight failed: P07 migration head or physical profile does not match');
  }

  // 2. Sign the one-time proof for exactly these facts.
  const keyPair = generateKeyPairSync('ed25519');
  const publicKeyPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const expiresInMs = Number(process.env['LAUNCH_PROOF_TTL_MS'] ?? 300_000);
  const payload = Object.freeze({
    issuerGeneration,
    launchNonce,
    consumerKind: consumer,
    instanceId,
    channelId,
    artifactDigest,
    endpoint: `${app.host}:${String(app.port)}`,
    targetIdentity: Object.freeze({ database: app.database, databaseOid, runtimeRole: 'fixlevelup_runtime', schema: 'public' }),
    profile: 'P07',
    historyManifestDigest,
    physicalContractDigest,
    witness: Object.freeze({ classId: witnessKey.classId, objectId: witnessKey.objectId, mode: 'SESSION' }),
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  });
  const proofToken = proofModule.signProof(payload,
    keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const proofDigest = proofModule.proofDigestOf(payload);

  // 3. Register the proof as ISSUED, then hand the child ONLY its own facts.
  const controlClient = new Client({ ...control, connectionTimeoutMillis: 5000, statement_timeout: 10_000,
    query_timeout: 10_000, application_name: 'fixlevelup-staging-launcher-control' });
  await controlClient.connect();
  await registry.issueProof(controlClient, {
    issuerGeneration, launchNonce, proofDigest, consumerKind: consumer, instanceId, channelId,
    expiresAt: new Date(payload.expiresAt),
  });

  const childEnv = {
    ...process.env,
    LAUNCH_DATABASE: app.database,
    LAUNCH_DATABASE_OID: String(databaseOid),
    LAUNCH_ROLE: 'fixlevelup_runtime',
    LAUNCH_SCHEMA: 'public',
    LAUNCH_PROFILE: 'P07',
    LAUNCH_ENDPOINT: payload.endpoint,
    LAUNCH_ISSUER_GENERATION: String(issuerGeneration),
    LAUNCH_NONCE: launchNonce,
    LAUNCH_CONSUMER_KIND: consumer,
    LAUNCH_INSTANCE_ID: instanceId,
    LAUNCH_CHANNEL_ID: channelId,
    LAUNCH_ARTIFACT_DIGEST: artifactDigest,
    LAUNCH_HISTORY_MANIFEST_DIGEST: historyManifestDigest,
    LAUNCH_PHYSICAL_CONTRACT_DIGEST: physicalContractDigest,
    LAUNCH_PROOF_TOKEN: proofToken,
    LAUNCHER_WITNESS_PID: String(witnessPid),
    LAUNCHER_PUBLIC_KEY_PEM: publicKeyPem.replaceAll('\n', '\\n'),
    LAUNCH_APPROVAL_TIMEOUT_MS: String(Number(process.env['LAUNCH_APPROVAL_TIMEOUT_MS'] ?? 10_000)),
  };
  // The control credential never reaches the child.
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('LAUNCH_CONTROL_')) { delete childEnv[key]; }
  }

  // PEM material cannot survive an `env_file` line (multiline), so the launcher
  // exports it from the secrets directory into the CHILD's environment only.
  // The child requires the file-ledger key pair; the witness manifest key pair
  // is optional and its absence never weakens verification.
  const secretsDir = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';
  const pemSecrets = [
    ['FILE_LEDGER_SIGNING_PRIVATE_KEY_PEM', 'file-ledger.key'],
    ['FILE_LEDGER_SIGNING_PUBLIC_KEY_PEM', 'file-ledger.pub'],
    ['CLOUD_WITNESS_MANIFEST_PRIVATE_KEY', 'cloud-witness-manifest.key'],
    ['CLOUD_WITNESS_MANIFEST_PUBLIC_KEY', 'cloud-witness-manifest.pub'],
  ];
  for (const [envName, fileName] of pemSecrets) {
    if (typeof childEnv[envName] === 'string' && childEnv[envName].length > 0) { continue; }
    try { childEnv[envName] = readFileSync(resolve(secretsDir, fileName), 'utf8'); }
    catch { /* absent: the child reports the exact missing variable */ }
  }

  const child = spawn(process.execPath, [resolve(DIST_T, entry), ...childArgs], {
    cwd: root, env: childEnv, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });

  const supervisor = superviseLaunch(
    { app, control, ackTimeoutMs: 5_000, witnessKeyOf: (id) => runtimeAdmission.witnessKeyForInstance(id) },
    { consumerKind: consumer, instanceId, launchNonce, channelId, issuerGeneration, proofDigest,
      witnessHolderPid: witnessPid, database: app.database, databaseOid, role: 'fixlevelup_runtime', profile: 'P07' },
    child,
    { startupTimeoutMs: Number(process.env['LAUNCH_STARTUP_TIMEOUT_MS'] ?? 60_000), drainTimeoutMs: 5_000 },
  );

  const shutdown = async (reason) => {
    process.stdout.write(`[launch-staging] stopping (${reason})\n`);
    await supervisor.stop().catch(() => undefined);
    await controlClient.end().catch(() => undefined);
    await stopWitness();
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.once('SIGINT', () => { void shutdown('SIGINT'); });

  const decision = await supervisor.activation;
  if (decision.approved !== true) {
    await controlClient.end().catch(() => undefined);
    await stopWitness();
    fail(`guarded launch refused: ${decision.reason}`);
  }
  process.stdout.write(`[launch-staging] ${consumer} admitted (instance ${instanceId})\n`);
  // The witness must outlive the child: keep this process alive until the child
  // exits, otherwise every runtime connection loses the admission witness.
  await supervisor.closed;
  process.stdout.write('[launch-staging] child closed\n');
  await controlClient.end().catch(() => undefined);
  await stopWitness();
  process.exit(child.exitCode ?? 0);
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : 'unexpected launcher failure');
});
