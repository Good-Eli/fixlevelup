import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { loadKeyring } from '../src/requests/crypto/keyring.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { openManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadCiphertext } from '../src/requests/crypto/payload-cipher.js';
import { openPayloadKeyDirectory } from '../src/requests/crypto/payload-key-directory.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { capturePayloadKeyBackup, restorePayloadKeyBackup } from '../src/requests/crypto/payload-key-recovery.js';
import { digestMatches, numberDigest } from '../src/requests/identity/number.js';
import { lockNumber, resolveIdentity } from '../src/requests/intake/channel.js';
import { publishLegalDocumentVersion } from '../src/settings/legal/index.js';
import { p07FixtureMigrations, verifyOperatorMigrationHistory } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase, syntheticLabMode } from './owned-test-database.js';
import { createSyntheticKeySlots } from './p05-key-slot-fixture.js';
import { attestDisposableFixture } from './p05-request-fixtures.js';
import {
  bindEndpoint, createChannelConsent, createConnection, createEndpoint,
  createProof, createRequestWithEvent, sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture, Sql } from './p07-fixture.js';

/**
 * The archive proof needs the lab's `pg_dump`/`pg_restore` at `/opt/p05-lab/bin`, which
 * exist only in the Linux lab image. The platform is part of the gate ON PURPOSE: with
 * only the env flags, a Windows synthetic lab would enter `describe` and then throw
 * "Invalid P07 archive lab binding" from `pgArchive` — a FAILURE dressed as an
 * environment problem. Skipping here is honest, and the CI gate (`--skipped 0`) is what
 * makes the skip unacceptable there.
 */
const linuxLab = process.platform === 'linux';
const enabled = linuxLab && syntheticLabMode()
  && process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] === '1';
const databasePattern = /^fixlevelup_configuration_test_[a-f0-9]{24}$/u;
const connection = { host: '127.0.0.1', port: 55432, user: 'fixlevelup_migrator' };
const environment = 'SYNTHETIC';
const syntheticNumber = '+12025550123';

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

async function populate(fixture: P07Fixture, ring: KeyringConfig, keySlots: PayloadKeySlots) {
  const identityId = randomUUID();
  const numberId = randomUUID();
  const number = { ...numberDigest(ring, environment, syntheticNumber), e164: syntheticNumber };
  await fixture.asRuntime(async (client) => {
    await lockNumber(client, number);
    expect(await resolveIdentity(client, { ring, keySlots, number, identityId, numberId }))
      .toEqual({ identityId, created: true });
  });
  const requestId = await createRequestWithEvent(fixture);
  return await fixture.basis(async (client) => {
    const channel = await createConnection(client);
    const endpointId = await createEndpoint(client, channel, 'synthetic-restore-endpoint');
    const bindingId = await bindEndpoint(client, { endpointId, identityId, provider: channel.provider });
    const proofId = await createProof(client, { connection: channel, endpointId, digest: number.digest });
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
    return { requestId, endpointId, proofId, bindingId, givenId, revokedId, numberId, identityId,
      currentVersionId: current.versionId };
  });
}

interface IdentityNumber extends PayloadCiphertext {
  id: string;
  identity_id: string;
  number_key_id: string;
  number_digest: Buffer;
  digest_key_id: string;
}

async function readIdentityNumber(db: Sql, numberId: string): Promise<IdentityNumber> {
  const { rows: [row] } = await db.query<IdentityNumber>(`SELECT id, identity_id, number_key_id,
    number_digest, digest_key_id, number_nonce AS nonce, number_cipher AS ciphertext,
    number_tag AS "authTag", aad_context AS "aadContext"
    FROM foundation.phone_identity_numbers WHERE id=$1`, [numberId]);
  if (!row) { throw new Error('Missing P07 archive identity number'); }
  return row;
}

function identitySlot(row: IdentityNumber) {
  return { environment, cellId: row.id, requestId: row.identity_id, kind: 'IDENTITY_PHONE' as const, revision: 1 };
}

async function openIdentityNumber(row: IdentityNumber, ring: KeyringConfig, slots: PayloadKeySlots) {
  const ref = identitySlot(row);
  const plaintext = openManagedPayload(ref, ring, row, await slots.read(ref));
  try {
    const payload: unknown = JSON.parse(plaintext.toString('utf8'));
    if (typeof payload !== 'object' || payload === null || !('number' in payload) || typeof payload.number !== 'string') {
      throw new Error('Invalid P07 archive identity payload');
    }
    return payload.number;
  } finally { plaintext.fill(0); }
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
  it('restores a managed identity number, consumed proof, consent versions and revocations', async () => {
    const hmac = [{ keyId: 'restore-hmac', secretHex: randomBytes(32).toString('hex') }];
    const digest = [{ keyId: 'restore-number-digest', secretHex: randomBytes(32).toString('hex') }];
    const ring = (keyId: string) => loadKeyring({
      activeKekId: keyId, kek: [{ keyId, secretHex: randomBytes(32).toString('hex') }],
      activeHmacKeyId: 'restore-hmac', hmac, activeNumberDigestKeyId: 'restore-number-digest', numberDigest: digest,
    });
    const previous = ring('restore-kek-old');
    const next = ring('restore-kek-new');
    const source = await startP07Database();
    let sourceSlots: Awaited<ReturnType<typeof createSyntheticKeySlots>> | undefined;
    let targetSlots: Awaited<ReturnType<typeof createSyntheticKeySlots>> | undefined;
    try {
      const original = sourceSlots = await createSyntheticKeySlots(environment);
      const recovered = targetSlots = await createSyntheticKeySlots(environment);
      const targetName = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
      const target = await OwnedTestDatabase.create({
        name: targetName, pattern: databasePattern,
        prepare: async (client) => {
          await client.query(`REVOKE ALL ON DATABASE "${targetName}" FROM PUBLIC, fixlevelup_runtime`);
        },
      });
      const restored = new Pool({ ...connection, database: target.name, password: fixtureCredentials().migrator, max: 1 });
      try {
        const facts = await populate(source, previous, original.slots);
        const sourceOid = await attestOwnedDatabase(source.migrator, source.database);
        const targetOid = await attestOwnedDatabase(restored, target.name);
        expect(targetOid).not.toBe(sourceOid);
        expect((await restored.query("SELECT to_regnamespace('foundation') AS schema")).rows).toEqual([{ schema: null }]);
        const sourceClient = await source.migrator.connect();
        const { dump, before, numberBefore, backup } = await (async () => {
          try {
            await sourceClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            const { rows: [exported] } = await sourceClient.query<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot');
            if (!exported || !/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/u.test(exported.snapshot)) {
              throw new Error('Missing P07 export snapshot');
            }
            const before = await snapshot(sourceClient, facts, source.consentDocumentId);
            const numberBefore = await readIdentityNumber(sourceClient, facts.numberId);
            const backup = await capturePayloadKeyBackup([identitySlot(numberBefore)], original.slots);
            const dump = pgArchive('pg_dump', source.database, ['--format=custom', `--snapshot=${exported.snapshot}`]);
            return { dump, before, numberBefore, backup };
          } finally {
            await sourceClient.query('ROLLBACK').finally(() => { sourceClient.release(); });
          }
        })();

        expect(before).toMatchObject({
          proof: { id: facts.proofId, endpoint_id: facts.endpointId, state: 'CONSUMED', consumed_by_request_id: facts.requestId },
          binding: { id: facts.bindingId, identity_id: facts.identityId, state: 'REVOKED',
            binding_version: 2, revoke_reason: 'CUSTOMER' },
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
        const restoredNumber = await readIdentityNumber(restored, facts.numberId);
        expect(restoredNumber).toEqual(numberBefore);
        expect(restoredNumber.identity_id).toBe(facts.identityId);
        await expect(openIdentityNumber(restoredNumber, next, recovered.slots))
          .rejects.toThrow('Payload key slot unavailable');
        const ref = identitySlot(restoredNumber);
        await restorePayloadKeyBackup({ ...backup, refs: [ref], destination: recovered.slots, previous, next });
        const reopened = await openPayloadKeyDirectory(recovered.directory, environment);
        expect((await reopened.read(ref)).keyId).toBe(next.activeKeyId);
        const number = await openIdentityNumber(restoredNumber, next, reopened);
        expect(number).toBe(syntheticNumber);
        expect(digestMatches(next, restoredNumber.digest_key_id, environment, number, restoredNumber.number_digest)).toBe(true);
        expect(await sqlStateOf(() => restored.query(`UPDATE foundation.channel_proofs
          SET state='EXPIRED', consumed_by_request_id=NULL WHERE id=$1`, [facts.proofId]))).toBe('23514');
        expect(await sqlStateOf(() => restored.query('DELETE FROM foundation.consent_records WHERE id=$1',
          [facts.revokedId]))).toBe('23514');
      } finally { await target.dispose(async () => { await restored.end(); }); }
    } finally { await Promise.all([source.close(), sourceSlots?.close(), targetSlots?.close()]); }
  }, 120_000);
});
