/**
 * P07 staging — non-interactive first `SYSTEM ADMIN` bootstrap.
 *
 * WHY THIS FILE EXISTS
 * `apps/api/src/bootstrap/staff-bootstrap.ts` is the production CLI, and it
 * deliberately refuses to run without a TTY (`process.stdin.isTTY`): its raw-mode
 * reader exists so the password is never echoed and never lands in shell history.
 * On a staging host driven over SSH that gate turns a one-line step into an
 * interactive session, so this wrapper calls the SAME reviewed function —
 * `bootstrapFirstAdmin` from `apps/api/src/staff/bootstrap.ts` — with the same
 * validation and the same transaction, and solves the "no password in the chat"
 * problem differently:
 *
 *   * the password is generated INSIDE this process and never printed;
 *   * it is written to a root-only file next to the other staging secrets;
 *   * stdout carries only the login and the new staff UUID.
 *
 * The P02-02 gate ("ручная проверка bootstrap/recovery в интерактивной консоли")
 * is NOT bypassed by this script: it still has to be exercised interactively once
 * by a human before the real working environment uses these CLIs. Here the goal
 * is a staging administrator to reach the CRM at all.
 *
 * Usage (as root, on the host):
 *   node infra/staging/scripts/bootstrap-admin.mjs --login admin
 *   node infra/staging/scripts/bootstrap-admin.mjs --login admin --print-password
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apiRequire = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = apiRequire('pg');

const PASSWORD_FILE = '/etc/fixlevelup/secrets/staff-admin.password';

function fail(message) {
  process.stderr.write(`[bootstrap-admin] ${message}\n`);
  process.exit(1);
}

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

const login = argValue('--login') ?? 'admin';
const printPassword = process.argv.includes('--print-password');
if (!/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,254}$/u.test(login)) { fail('invalid --login'); }

const database = {
  host: process.env['DB_HOST'] ?? '127.0.0.1',
  port: Number(process.env['DB_PORT'] ?? 55432),
  database: process.env['DB_NAME'] ?? 'fixlevelup_dev',
  user: 'fixlevelup_migrator',
  password: process.env['FIXLEVELUP_MIGRATOR_PASSWORD'] ?? '',
};
if (database.host !== '127.0.0.1' || database.port !== 55432) { fail('staging database must be 127.0.0.1:55432'); }
if (database.password.length < 32) { fail('FIXLEVELUP_MIGRATOR_PASSWORD is missing'); }

// 24 random bytes → 32 base64url characters: well above the 16-byte minimum,
// no control characters, and nothing the CLI validator would reject.
const password = randomBytes(24).toString('base64url');

const bootstrap = await import(pathToFileURL(resolve(root,
  'apps/api/dist-t/staff/bootstrap.js')).href);

const pool = new Pool({ ...database, ssl: false, max: 1, application_name: 'fixlevelup-staging-bootstrap-admin' });
pool.on('error', () => undefined);

try {
  const result = await bootstrap.bootstrapFirstAdmin(pool, { login, password });
  // 0600, root-only: the password must outlive this process, because the human
  // has to read it to sign in. It never appears in stdout unless explicitly asked.
  writeFileSync(PASSWORD_FILE, `${password}\n`, { mode: 0o600, flag: 'w' });
  process.stdout.write(`[bootstrap-admin] created SYSTEM ADMIN\n`);
  process.stdout.write(`  login:      ${login}\n`);
  process.stdout.write(`  staffId:    ${String(result.staffId ?? result.staff_id ?? '')}\n`);
  process.stdout.write(`  password in ${PASSWORD_FILE} (0600, root only)\n`);
  process.stdout.write(`  read it:    cat ${PASSWORD_FILE}\n`);
  if (printPassword) { process.stdout.write(`  password:   ${password}\n`); }
} catch (error) {
  // `ALREADY_INITIALIZED` is the expected answer on a second run; everything
  // else is reported by CODE only, never with values.
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'ERROR';
  fail(`${error instanceof Error ? error.message : 'bootstrap failed'} (${code})`);
} finally {
  await pool.end().catch(() => undefined);
}

if (existsSync(PASSWORD_FILE)) { /* written above */ }
