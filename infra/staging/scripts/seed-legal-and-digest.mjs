/**
 * P07 staging — seed the Q18-2 legal documents and print the resulting digest.
 *
 * `FIXLEVELUP_Q18_2_TEXTS_DIGEST` is NOT a hand-written constant: it is the
 * SHA-256 of the canonical JSON built from
 *   (a) the five rendered production templates, and
 *   (b) the ACTIVE `legal_document_versions` checksums of
 *       `REQUEST_PROCESSING` and `CROSS_CHANNEL_IDENTITY`
 * (apps/api/src/notifications/production-templates.ts:249-269). So the digest can
 * only be computed AFTER the documents exist in the database — which is why this
 * script seeds them first and reads the digests back through the same reviewed
 * `loadLiveLegalDocumentsForDigest` the LIVE startup check uses.
 *
 * The seed is idempotent: a second run finds the current version, compares the
 * checksum and only creates a new version when the text actually changed.
 *
 * Usage (as root, on the host):
 *   node infra/staging/scripts/seed-legal-and-digest.mjs
 *   node infra/staging/scripts/seed-legal-and-digest.mjs --dry-run   # compute only
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const apiRequire = createRequire(new URL('../../../apps/api/package.json', import.meta.url));
const { Pool } = apiRequire('pg');

const DIST = resolve(root, 'apps/api/dist-t');

function fail(message) {
  process.stderr.write(`[seed-legal] ${message}\n`);
  process.exit(1);
}

const dryRun = process.argv.includes('--dry-run');

const database = {
  host: process.env['DB_HOST'] ?? '127.0.0.1',
  port: Number(process.env['DB_PORT'] ?? 55432),
  database: process.env['DB_NAME'] ?? 'fixlevelup_dev',
  user: 'fixlevelup_migrator',
  password: process.env['FIXLEVELUP_MIGRATOR_PASSWORD'] ?? '',
};
if (database.host !== '127.0.0.1' || database.port !== 55432) { fail('staging database must be 127.0.0.1:55432'); }
if (database.password.length < 32) { fail('FIXLEVELUP_MIGRATOR_PASSWORD is missing'); }

const seed = await import(pathToFileURL(resolve(DIST, 'channels/live/legal-documents-seed.js')).href);
const templates = await import(pathToFileURL(resolve(DIST, 'notifications/production-templates.js')).href);

const pool = new Pool({ ...database, ssl: false, max: 2, application_name: 'fixlevelup-staging-legal-seed' });
pool.on('error', () => undefined);

try {
  if (!dryRun) {
    const seeded = await seed.seedLiveLegalDocuments(pool);
    for (const entry of seeded) {
      process.stdout.write(`[seed-legal] ${entry.purpose}/${entry.kind} v${String(entry.sequence)} ${entry.checksum}\n`);
    }
  }

  // Read back through the SAME function the LIVE startup gate uses, so the digest
  // printed here is the digest the process will compute at boot.
  const client = await pool.connect();
  let docs;
  try {
    docs = await seed.loadLiveLegalDocumentsForDigest(client);
  } finally {
    client.release();
  }
  if (docs.length !== 2) { fail(`expected 2 active legal documents, found ${String(docs.length)}`); }

  const digest = templates.computeQ182TextsDigest(docs);
  process.stdout.write(`\nFIXLEVELUP_Q18_2_TEXTS_DIGEST=${digest}\n`);
  process.stdout.write(`FIXLEVELUP_Q18_3_POLICY_DIGEST=${templates.computeQ183PolicyDigest()}\n`);

  // Self-check: the very assertion the API performs at LIVE startup.
  templates.assertQ182TextsDigest(digest, docs);
  templates.assertQ183PolicyDigest(templates.computeQ183PolicyDigest());
  process.stdout.write('\nboth digests verify against the reviewed code\n');
} catch (error) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  fail(`${error instanceof Error ? error.message : 'seed failed'}${code.length > 0 ? ` (${code})` : ''}`);
} finally {
  await pool.end().catch(() => undefined);
}
