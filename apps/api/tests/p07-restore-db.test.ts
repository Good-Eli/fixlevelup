import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { publishLegalDocumentVersion } from '../src/settings/legal/index.js';
import { p07FixtureMigrations, verifyOperatorMigrationHistory } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase, syntheticLabMode } from './owned-test-database.js';
import { attestDisposableFixture } from './p05-request-fixtures.js';
import {
  bindEndpoint, createChannelConsent, createConnection, createEndpoint, createIdentity,
  createProof, createRequestWithEvent, sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture, Sql } from './p07-fixture.js';

const enabled = syntheticLabMode() && process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] === '1';
const databasePattern = /^fixlevelup_configuration_test_[a-f0-9]{24}$/u;
const connection = { host: '127.0.0.1', port: 55432, user: 'fixlevelup_migrator' };

async function attestOwnedDatabase(client: Sql, database: string): Promise<string> {
  if (!databasePattern.test(database) || await attestDisposableFixture(client) !== database) {
    throw new Error('Invalid P07 archive database');
  }
  const { rows: [fact] } = await client.query<{ oid: string }>(`SELECT oid::text AS oid FROM pg_catalog.pg_database
    WHERE datname=current_database() AND datdba=current_user::regrole`);
  if (!fact) { throw new Error('Missing P07 archive database ownership'); }
  return fact.oid;
}

function pgArchive(tool: 'pg_dump' | 'pg_restore', database: string, args: readonly string[], input?: Buffer): Buffer {
  const runId = process.env['FIXLEVELUP_SESSION_RUN_ID'] ?? '';
  if (!enabled || process.platform !== 'linux' || !databasePattern.test(database) || !/^[a-f0-9]{12}$/u.test(runId)) {
    throw new Error('Invalid P07 archive lab binding');
  }
  const result = spawnSync(`/opt/p05-lab/bin/${tool}`, ['--no-password', `--dbname=${database}`, ...args], {
    env: { LANG: 'C.UTF-8', LD_LIBRARY_PATH: '/opt/p05-lab/lib', PGHOST: connection.host,
      PGPORT: String(connection.port), PGAPPNAME: `fixlevelup-p05s4-${runId}`, PGUSER: connection.user,
      PGPASSWORD: fixtureCredentials().migrator, PGCONNECT_TIMEOUT: '5', PGTZ: 'UTC' },
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 8 * 1024 * 1024, input,
  });
  // An error may contain archive bytes or process details.
  if (result.status !== 0 || result.error !== undefined || !Buffer.isBuffer(result.stdout)) {
    throw new Error(`P07 archive ${tool} failed`);
  }
  return result.stdout;
}

async function revokeConsent(db: Sql, consentId: string): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.consent_records
    (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
    SELECT $1,channel_endpoint_id,document_id,document_version_id,purpose,'REVOKED',legal_basis,'CHANNEL',$2,id
    FROM foundation.consent_records WHERE id=$3`, [id, randomUUID(), consentId]);
  return id;
}

async function populate(fixture: P07Fixture) {
  const requestId = await createRequestWithEvent(fixture);
  return await fixture.basis(async (client) => {
    const channel = await createConnection(client);
    const endpointId = await createEndpoint(client, channel, 'synthetic-restore-endpoint');
    const identity = await createIdentity(client);
    const bindingId = await bindEndpoint(client, { endpointId, identityId: identity.identityId, provider: channel.provider });
    const proofId = await createProof(client, { connection: channel, endpointId, digest: identity.digest });
    await client.query("UPDATE foundation.channel_proofs SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1",
      [proofId, requestId]);

    const givenId = await createChannelConsent(client, fixture, { endpointId });
    const { rows: [document] } = await client.query<{ row_version: number }>(
      'SELECT row_version FROM foundation.legal_documents WHERE id=$1', [fixture.consentDocumentId]);
    if (!document) { throw new Error('Missing consent document for the P07 archive'); }
    const current = await publishLegalDocumentVersion(client, {
      documentId: fixture.consentDocumentId, expectedVersion: document.row_version, reviewedBy: fixture.staffId,
      title: 'Synthetic P07 restore consent v2', body: 'Synthetic P07 restore consent text.',
      legalBasis: 'Synthetic revision 2 basis', sourceRef: 'synthetic:p07-restore',
    });
    const revokedId = await revokeConsent(client, givenId);
    await client.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED', binding_version=binding_version+1, revoke_reason='CUSTOMER' WHERE id=$1`, [bindingId]);
    return { requestId, endpointId, proofId, bindingId, givenId, revokedId, currentVersionId: current.versionId };
  });
}

async function snapshot(db: Sql, facts: Awaited<ReturnType<typeof populate>>, documentId: string) {
  const { rows: [data] } = await db.query<Record<string, unknown>>(`SELECT
    (SELECT to_jsonb(p) FROM foundation.channel_proofs p WHERE p.id=$1) AS proof,
    (SELECT to_jsonb(b) FROM foundation.endpoint_bindings b WHERE b.id=$2) AS binding,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.action)
      FROM foundation.consent_records c WHERE c.channel_endpoint_id=$3) AS consents,
    (SELECT to_jsonb(d) FROM foundation.legal_documents d WHERE d.id=$4) AS document,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version)
      FROM foundation.legal_document_versions v WHERE v.document_id=$4) AS versions`,
  [facts.proofId, facts.bindingId, facts.endpointId, documentId]);
  return data;
}

describe.runIf(enabled)('P07 isolated PostgreSQL archive restore', () => {
  it('preserves consumed proof, consent versions and revocations from a populated database', async () => {
    const source = await startP07Database();
    try {
      const targetName = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
      const target = await OwnedTestDatabase.create({
        name: targetName, pattern: databasePattern,
        prepare: async (client) => {
          await client.query(`REVOKE ALL ON DATABASE "${targetName}" FROM PUBLIC, fixlevelup_runtime`);
        },
      });
      const restored = new Pool({ ...connection, database: target.name, password: fixtureCredentials().migrator, max: 1 });
      try {
        const facts = await populate(source);
        const sourceOid = await attestOwnedDatabase(source.migrator, source.database);
        const targetOid = await attestOwnedDatabase(restored, target.name);
        expect(targetOid).not.toBe(sourceOid);
        expect((await restored.query("SELECT to_regnamespace('foundation') AS schema")).rows).toEqual([{ schema: null }]);
        const sourceClient = await source.migrator.connect();
        const { dump, before } = await (async () => {
          try {
            await sourceClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            const { rows: [exported] } = await sourceClient.query<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot');
            if (!exported || !/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/u.test(exported.snapshot)) {
              throw new Error('Missing P07 export snapshot');
            }
            const before = await snapshot(sourceClient, facts, source.consentDocumentId);
            const dump = pgArchive('pg_dump', source.database, ['--format=custom', `--snapshot=${exported.snapshot}`]);
            return { dump, before };
          } finally {
            await sourceClient.query('ROLLBACK').finally(() => { sourceClient.release(); });
          }
        })();

        expect(before).toMatchObject({
          proof: { id: facts.proofId, endpoint_id: facts.endpointId, state: 'CONSUMED', consumed_by_request_id: facts.requestId },
          binding: { id: facts.bindingId, state: 'REVOKED', binding_version: 2, revoke_reason: 'CUSTOMER' },
          document: { current_version_id: facts.currentVersionId },
          versions: [{ id: source.consentDocumentVersionId, version: 1 }, { id: facts.currentVersionId, version: 2 }],
          consents: [
            { id: facts.givenId, document_version_id: source.consentDocumentVersionId, action: 'GIVEN' },
            { id: facts.revokedId, document_version_id: source.consentDocumentVersionId, action: 'REVOKED',
              supersedes_id: facts.givenId },
          ],
        });
        expect(dump.subarray(0, 5).toString('ascii')).toBe('PGDMP');
        pgArchive('pg_restore', target.name, ['--single-transaction', '--exit-on-error', '--no-owner'], dump);
        expect(await attestOwnedDatabase(restored, target.name)).toBe(targetOid);
        expect((await verifyOperatorMigrationHistory(restored, p07FixtureMigrations)).ok).toBe(true);
        expect(await snapshot(restored, facts, source.consentDocumentId)).toEqual(before);
        expect(await sqlStateOf(() => restored.query(`UPDATE foundation.channel_proofs
          SET state='EXPIRED', consumed_by_request_id=NULL WHERE id=$1`, [facts.proofId]))).toBe('23514');
        expect(await sqlStateOf(() => restored.query('DELETE FROM foundation.consent_records WHERE id=$1',
          [facts.revokedId]))).toBe('23514');
      } finally { await target.dispose(async () => { await restored.end(); }); }
    } finally { await source.close(); }
  }, 120_000);
});
