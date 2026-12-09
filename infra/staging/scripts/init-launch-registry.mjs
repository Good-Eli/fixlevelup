/**
 * P07 staging — one-time provisioning of the launcher control contour.
 *
 * The launch registry is NOT part of the application schema: `launch_control`
 * lives in its own control database with an operator owner and a narrow
 * launcher role (docs/P05-PLAN.md §7; apps/api/src/infrastructure/admission/
 * registry.ts). This script creates exactly that:
 *
 *   1. role `fixlevelup_launcher` — LOGIN, no privileges beyond the registry;
 *   2. control database owned by `fixlevelup_migrator`;
 *   3. the `launch_control` schema/table/guard via the reviewed
 *      `ensureLaunchRegistry()`;
 *   4. narrow grants: schema USAGE, SELECT, INSERT, UPDATE(state),
 *      UPDATE(consumed_at) — never DELETE/TRUNCATE/DDL;
 *   5. a positive privilege assertion, so a widened grant fails the step.
 *
 * Idempotent. It never prints a credential. The launcher password is only set
 * when the role is created, or on an explicit `--rotate-password`.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apiRequire = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Client } = apiRequire('pg');

const LAUNCHER_ROLE = 'fixlevelup_launcher';
const OWNER_ROLE = 'fixlevelup_migrator';
const CONTROL_SCHEMA = 'launch_control';
const CONTROL_TABLE = `${CONTROL_SCHEMA}.launch_proofs`;

function fail(message) {
  process.stderr.write(`[init-launch-registry] ${message}\n`);
  process.exit(1);
}

function required(name) {
  const value = process.env[name] ?? '';
  if (value.length === 0) { fail(`missing ${name}`); }
  return value;
}

async function connect(config, label) {
  const client = new Client({ ...config, connectionTimeoutMillis: 5000, statement_timeout: 30_000,
    query_timeout: 30_000, application_name: `fixlevelup-staging-${label}` });
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

async function main() {
  const host = required('DB_HOST');
  const port = Number(required('DB_PORT'));
  const appDatabase = required('DB_NAME');
  if (host !== '127.0.0.1' || port !== 55432) { fail('the staging database must be 127.0.0.1:55432'); }

  const controlDatabase = required('LAUNCH_CONTROL_DATABASE');
  const launcherPassword = required('LAUNCH_CONTROL_PASSWORD');
  if (launcherPassword.length < 16 || launcherPassword.length > 256 || /[\r\n\0]/u.test(launcherPassword)) {
    fail('LAUNCH_CONTROL_PASSWORD must be 16..256 characters without control characters');
  }
  if (!/^[a-z][a-z0-9_]{2,62}$/u.test(controlDatabase)) { fail('LAUNCH_CONTROL_DATABASE must be a plain identifier'); }
  if (controlDatabase === appDatabase) { fail('the control database must be separate from the application database'); }
  const rotate = process.argv.includes('--rotate-password');

  const admin = await connect({ host, port, database: appDatabase, user: 'fixlevelup_dev',
    password: required('POSTGRES_PASSWORD') }, 'registry-admin');
  try {
    // 1. the narrow launcher role
    const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [LAUNCHER_ROLE]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE ROLE "${LAUNCHER_ROLE}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
        NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '${launcherPassword}'`);
      process.stdout.write(`[init-launch-registry] role ${LAUNCHER_ROLE} created\n`);
    } else if (rotate) {
      await admin.query(`ALTER ROLE "${LAUNCHER_ROLE}" PASSWORD '${launcherPassword}'`);
      process.stdout.write(`[init-launch-registry] role ${LAUNCHER_ROLE} password rotated\n`);
    } else {
      process.stdout.write(`[init-launch-registry] role ${LAUNCHER_ROLE} already present (password untouched)\n`);
    }

    // 2. the control database, owned by the migration owner
    const control = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [controlDatabase]);
    if (control.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${controlDatabase}" OWNER "${OWNER_ROLE}"`);
      process.stdout.write(`[init-launch-registry] database ${controlDatabase} created\n`);
    } else {
      const owner = await admin.query(`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1`,
        [controlDatabase]);
      if (owner.rows[0]?.owner !== OWNER_ROLE) {
        fail(`${controlDatabase} exists but is not owned by ${OWNER_ROLE}`);
      }
      process.stdout.write(`[init-launch-registry] database ${controlDatabase} already present\n`);
    }
  } finally {
    await admin.end().catch(() => undefined);
  }

  // 3. the reviewed registry DDL, as its owner
  const owner = await connect({ host, port, database: controlDatabase, user: OWNER_ROLE,
    password: required('FIXLEVELUP_MIGRATOR_PASSWORD') }, 'registry-owner');
  try {
    const registry = await import(pathToFileURL(resolve(root,
      'apps/api/dist-t/infrastructure/admission/registry.js')).href);
    await registry.ensureLaunchRegistry(owner);
    process.stdout.write('[init-launch-registry] launch_control schema ensured\n');

    // 4. narrow grants only
    await owner.query(`GRANT USAGE ON SCHEMA ${CONTROL_SCHEMA} TO "${LAUNCHER_ROLE}"`);
    await owner.query(`GRANT SELECT, INSERT ON ${CONTROL_TABLE} TO "${LAUNCHER_ROLE}"`);
    await owner.query(`GRANT UPDATE (state, consumed_at) ON ${CONTROL_TABLE} TO "${LAUNCHER_ROLE}"`);
    process.stdout.write('[init-launch-registry] narrow grants applied\n');
  } finally {
    await owner.end().catch(() => undefined);
  }

  // 5. positive assertion: the launcher can reach the registry and nothing more
  const launcher = await connect({ host, port, database: controlDatabase, user: LAUNCHER_ROLE,
    password: launcherPassword }, 'registry-launcher-check');
  try {
    const { rows: [identity] } = await launcher.query(`SELECT
      current_database() = $1 AS database,
      current_user = $2 AS role,
      has_table_privilege(current_user, $3, 'DELETE') AS deletes,
      has_table_privilege(current_user, $3, 'TRUNCATE') AS truncates,
      has_table_privilege(current_user, $3, 'UPDATE') AS updates_table,
      has_column_privilege(current_user, $3, 'consumed_at', 'UPDATE') AS updates_consumed,
      has_column_privilege(current_user, $3, 'state', 'UPDATE') AS updates_state,
      has_schema_privilege(current_user, $4, 'CREATE') AS creates_schema`,
    [controlDatabase, LAUNCHER_ROLE, CONTROL_TABLE, CONTROL_SCHEMA]);
    const problems = [];
    if (identity?.database !== true) { problems.push('database'); }
    if (identity?.role !== true) { problems.push('role'); }
    if (identity?.deletes !== false) { problems.push('DELETE must be refused'); }
    if (identity?.truncates !== false) { problems.push('TRUNCATE must be refused'); }
    if (identity?.updates_table !== false) { problems.push('table-wide UPDATE must be refused'); }
    if (identity?.updates_consumed !== true) { problems.push('UPDATE(consumed_at) is required'); }
    if (identity?.updates_state !== true) { problems.push('UPDATE(state) is required'); }
    if (identity?.creates_schema !== false) { problems.push('schema CREATE must be refused'); }
    if (problems.length > 0) { fail(`launcher privilege assertion failed: ${problems.join('; ')}`); }
    process.stdout.write('[init-launch-registry] launcher privileges verified\n');
  } finally {
    await launcher.end().catch(() => undefined);
  }

  process.stdout.write('[init-launch-registry] done\n');
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : 'unexpected registry provisioning failure');
});
