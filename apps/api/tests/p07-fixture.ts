/**
 * P07-01 isolated database fixture.
 *
 * One disposable database per run, built from the WHOLE migration chain including
 * the P07 family (`p07FixtureMigrations`), with the real runtime role and the real
 * reviewed guards. It seeds only the minimum reviewed basis the P07 slice reads:
 * one ACTIVE city with its published settings revision and one current
 * REQUEST_PROCESSING `CONSENT_FORM`. The three `CHANNEL_*` source labels are NOT
 * seeded here — migration 029 provisions them, and the provisioning proof asserts
 * exactly that.
 *
 * Every building block takes an explicit query-capable handle. A test that builds a
 * request aggregate must pass its OWN transaction client, otherwise the rows would
 * be written on another connection, outside the transaction under test — and the
 * deferred guards would then judge a half-visible aggregate.
 *
 * Opt-in only: every suite that uses it is skipped unless
 * `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`, and the fixture refuses any database
 * name that is not a freshly created disposable one (owned lifecycle in
 * `owned-test-database.ts`, which also drops the database when provisioning fails).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { describe } from 'vitest';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { installPinnedMigrationHistory, migrateP07Fixture, migrateP07FixtureRest, migrateP07FixtureUntil,
  p07FixtureMigrations } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase } from './owned-test-database.js';

export const p07DatabaseIntegration = process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] === '1'
  ? describe
  : describe.skip;

const connection = { host: '127.0.0.1' as const, port: 55432 };
/** Unified GEO/CFG writer fence (022): basis writes must hold it on the same backend. */
const GEO_CFG_FENCE = 'SELECT pg_catalog.pg_advisory_xact_lock(734305,1)';

/** Anything that can run one statement: a pool, a client or a transaction handle. */
export type Sql = Pick<PoolClient, 'query'>;

export interface P07Fixture {
  readonly database: string;
  readonly migrator: Pool;
  readonly runtime: Pool;
  /** The bootstrapped administrator, used as reviewer of the seeded basis. */
  readonly staffId: string;
  readonly cityId: string;
  readonly cityVersionId: string;
  readonly consentDocumentId: string;
  readonly consentDocumentVersionId: string;
  /** The immutable `wf-r2-p05-v1` / `p05-intake-r1` package the channel path uses. */
  readonly policyId: string;
  /** Runs `run` in one migrator transaction under the unified basis fence. */
  basis<T>(run: (client: PoolClient) => Promise<T>): Promise<T>;
  /** Runs `run` in one explicit runtime transaction (the production role). */
  asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T>;
  /**
   * Runs `run` in one runtime transaction and ALWAYS rolls it back. Used to ask
   * "may this role write this row?" without committing an aggregate that the
   * deferred guards would (correctly) refuse on its own.
   */
  asRuntimeTrial(run: (client: PoolClient) => Promise<void>): Promise<string>;
  /**
   * Applies the rest of the chain after a `stopBefore` cap and returns the applied
   * migration names (empty for a full-chain fixture). Lets a test write historical
   * rows on the old schema and then let the next migration judge them.
   */
  continueChain(): Promise<readonly string[]>;
  close(): Promise<void>;
}

export async function startP07Database(
  options: { readonly stopBefore?: string; readonly runtimePoolMax?: number; readonly migratorPoolMax?: number } = {},
): Promise<P07Fixture> {
  if (process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] !== '1') {
    throw new Error('P07 fixture requires FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1');
  }
  const database = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
  if (!/^fixlevelup_configuration_test_[a-f0-9]{24}$/.test(database)) {
    throw new Error('Refusing non-isolated P07 fixture');
  }
  // A capped chain reproduces the schema as it existed BEFORE a P07 migration, so a
  // test can write a row and then let the next migration judge it — the only honest
  // way to prove an upgrade.
  const stop = options.stopBefore === undefined ? -1 : p07FixtureMigrations.indexOf(options.stopBefore);
  if (options.stopBefore !== undefined && stop < 1) {
    throw new Error(`Unknown P07 chain stop: ${options.stopBefore}`);
  }
  const applied = stop < 0 ? p07FixtureMigrations : p07FixtureMigrations.slice(0, stop);
  const { migrator: migratorPassword, runtime: runtimePassword } = fixtureCredentials();
  const owned = await OwnedTestDatabase.create({
    name: database,
    pattern: /^fixlevelup_configuration_test_[a-f0-9]{24}$/,
    prepare: async (maintenance: Client) => {
      await maintenance.query(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
      await maintenance.query(`GRANT CONNECT ON DATABASE "${database}" TO fixlevelup_migrator, fixlevelup_runtime`);
    },
  });
  let migrator: Pool | undefined;
  let runtime: Pool | undefined;
  const closeOwnResources = async (): Promise<void> => {
    const pools = [runtime, migrator].filter((pool): pool is Pool => pool !== undefined);
    if (pools.length > 0) { await Promise.all(pools.map((pool) => pool.end())); }
  };
  try {
    const operator = new Client({ ...connection, database, user: 'fixlevelup_migrator', password: migratorPassword });
    try {
      await operator.connect();
      if (stop < 0) {
        await migrateP07Fixture(operator, database);
      } else {
        await migrateP07FixtureUntil(operator, database, options.stopBefore ?? '');
      }
      await installPinnedMigrationHistory(operator, applied);
    } finally {
      await operator.end().catch(() => undefined);
    }
    const migratorPool = new Pool({
      ...connection,
      database,
      user: 'fixlevelup_migrator',
      password: migratorPassword,
      max: options.migratorPoolMax ?? 4,
    });
    migrator = migratorPool;
    const runtimePool = new Pool({
      ...connection,
      database,
      user: 'fixlevelup_runtime',
      password: runtimePassword,
      max: options.runtimePoolMax ?? 4,
    });
    runtime = runtimePool;
    const staffId = (await bootstrapFirstAdmin(migratorPool, {
      login: `p07-${randomBytes(12).toString('hex')}`,
      password: `Synthetic-P07-${randomBytes(12).toString('hex')}!`,
    })).staffId;

    const cityId = randomUUID();
    const cityVersionId = randomUUID();
    const consentDocumentId = randomUUID();
    const consentDocumentVersionId = randomUUID();
    const policyId = randomUUID();
    const basis = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
      const client = await migratorPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(GEO_CFG_FENCE);
        const result = await run(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    await basis(async (client) => {
      const officeHours = JSON.stringify(Array.from({ length: 7 }, () => [[540, 1080]]));
      await client.query('INSERT INTO foundation.service_cities (id,code) VALUES ($1,$2)',
        [cityId, `p07-city-${cityId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.service_city_versions
        (id,city_id,version,display_name,timezone,public_contact,office_hours,reviewed_by)
        VALUES ($1,$2,1,'Synthetic P07 city','Europe/Moscow','+70000000000',$3::jsonb,$4)`,
      [cityVersionId, cityId, officeHours, staffId]);
      await client.query("UPDATE foundation.service_cities SET current_version_id=$2,lifecycle='ACTIVE' WHERE id=$1",
        [cityId, cityVersionId]);
      await client.query(`INSERT INTO foundation.business_settings_versions
        (id,version,launch_mode,primary_city_id,reviewed_by)
        SELECT $1,COALESCE(max(version),0)+1,'SINGLE_CITY',$2,$3 FROM foundation.business_settings_versions`,
      [randomUUID(), cityId, staffId]);
      const body = 'Synthetic REQUEST_PROCESSING consent text for the P07 slice.';
      await client.query("INSERT INTO foundation.legal_documents (id,purpose,kind) VALUES ($1,'REQUEST_PROCESSING','CONSENT_FORM')",
        [consentDocumentId]);
      await client.query(`INSERT INTO foundation.legal_document_versions
        (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_PROCESSING','CONSENT_FORM',1,'Synthetic P07 consent',$3,
          encode(sha256(convert_to($3,'UTF8')),'hex'),'synthetic basis','synthetic:p07',$4)`,
      [consentDocumentVersionId, consentDocumentId, body, staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1',
        [consentDocumentId, consentDocumentVersionId]);
      // The immutable workflow package the channel path resolves. Its metadata hash
      // is computed by PostgreSQL over the exact stored `jsonb::text`, the same
      // expression `RequestIntake.rules` re-checks at runtime.
      await client.query(`INSERT INTO foundation.request_policy_packages
        (id,workflow_version,policy_revision,metadata_sha256,metadata)
        VALUES ($1,'wf-r2-p05-v1','p05-intake-r1',
          encode(sha256(convert_to($2::jsonb::text,'UTF8')),'hex'),$2::jsonb)`,
      [policyId, JSON.stringify({ purpose: 'REQUEST_CONFIRMATION', source: 'synthetic-p07', revision: 1 })]);
    });

    const asRuntime = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
      const client = await runtimePool.connect();
      try {
        await client.query('BEGIN');
        const result = await run(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    return {
      database, migrator: migratorPool, runtime: runtimePool, staffId, cityId, cityVersionId,
      consentDocumentId, consentDocumentVersionId, policyId, basis, asRuntime,
      async asRuntimeTrial(run: (client: PoolClient) => Promise<void>): Promise<string> {
        const client = await runtimePool.connect();
        try {
          await client.query('BEGIN');
          try {
            await run(client);
            return 'ALLOWED';
          } catch (error) {
            return (error as { code?: string }).code ?? 'UNKNOWN';
          } finally {
            await client.query('ROLLBACK').catch(() => undefined);
          }
        } finally { client.release(); }
      },
      async continueChain(): Promise<readonly string[]> {
        const rest = p07FixtureMigrations.slice(applied.length);
        if (rest.length === 0) { return rest; }
        const client = await migratorPool.connect();
        try {
          await migrateP07FixtureRest(client, rest);
          await installPinnedMigrationHistory(client, p07FixtureMigrations);
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally { client.release(); }
        return rest;
      },
      close: async () => { await owned.dispose(closeOwnResources); },
    };
  } catch (error) {
    throw await owned.failure(error, closeOwnResources);
  }
}

/**
 * An upgrade fixture: the chain is applied up to (exclusive) `stopBefore`, the test
 * writes rows on THAT schema, and `continueChain()` applies the remainder. This is
 * the only way to prove that a new constraint accepts or refuses real historical
 * data — asserting on an empty fresh database proves nothing about an upgrade.
 */
export interface P07UpgradeFixture {
  readonly database: string;
  readonly migrator: Pool;
  /** Applies the rest of the chain and returns the migrations it applied. */
  continueChain(): Promise<readonly string[]>;
  close(): Promise<void>;
}

export async function startP07Upgrade(stopBefore: string): Promise<P07UpgradeFixture> {
  if (process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] !== '1') {
    throw new Error('P07 upgrade fixture requires FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1');
  }
  const database = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
  const { migrator: migratorPassword } = fixtureCredentials();
  const owned = await OwnedTestDatabase.create({
    name: database,
    pattern: /^fixlevelup_configuration_test_[a-f0-9]{24}$/,
    prepare: async (maintenance: Client) => {
      await maintenance.query(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
      await maintenance.query(`GRANT CONNECT ON DATABASE "${database}" TO fixlevelup_migrator, fixlevelup_runtime`);
    },
  });
  let migrator: Pool | undefined;
  const closeOwnResources = async (): Promise<void> => { await migrator?.end(); };
  try {
    const operator = new Client({ ...connection, database, user: 'fixlevelup_migrator', password: migratorPassword });
    let rest: readonly string[];
    try {
      await operator.connect();
      rest = await migrateP07FixtureUntil(operator, database, stopBefore);
    } finally {
      await operator.end().catch(() => undefined);
    }
    const pool = new Pool({ ...connection, database, user: 'fixlevelup_migrator', password: migratorPassword, max: 2 });
    migrator = pool;
    return {
      database,
      migrator: pool,
      async continueChain(): Promise<readonly string[]> {
        const client = await pool.connect();
        try {
          await migrateP07FixtureRest(client, rest);
          return rest;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally { client.release(); }
      },
      async close(): Promise<void> { await owned.dispose(closeOwnResources); },
    };
  } catch (error) {
    throw await owned.failure(error, closeOwnResources);
  }
}

// ---------------------------------------------------------------------------
// P07 building blocks. Every helper writes the minimum a real path would write,
// so a test can prove one invariant without fabricating a whole request. Each one
// takes the caller's handle: passing the transaction client keeps the rows inside
// the transaction whose deferred guards are being proved.
// ---------------------------------------------------------------------------

export interface ConnectionRow {
  readonly id: string;
  readonly provider: 'TG' | 'VK' | 'MAX';
  readonly environment: 'SYNTHETIC' | 'LIVE';
}

/** One configured connection, written by the migration owner (reviewed setup). */
export async function createConnection(db: Sql,
  options: { provider?: 'TG' | 'VK' | 'MAX'; environment?: 'SYNTHETIC' | 'LIVE' } = {}): Promise<ConnectionRow> {
  const provider = options.provider ?? 'TG';
  const environment = options.environment ?? 'SYNTHETIC';
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.channel_connections
    (id,provider,external_connection_id,environment,state) VALUES ($1,$2,$3,$4,'ACTIVE')`,
  [id, provider, `synthetic-${provider.toLowerCase()}-${id.slice(0, 8)}`, environment]);
  await seedConnectionControls(db, id);
  return { id, provider, environment };
}

/**
 * P07-06a (040): every connection carries a managed control row. Seeded only when the
 * table exists, so `stopBefore` upgrade fixtures capped before 040 keep working.
 */
export async function seedConnectionControls(db: Sql, connectionId: string): Promise<void> {
  const { rows: [probe] } = await db.query<{ present: boolean }>(
    "SELECT to_regclass('foundation.channel_connection_controls') IS NOT NULL AS present");
  if (probe?.present !== true) { return; }
  await db.query(`INSERT INTO foundation.channel_connection_controls (connection_id)
    VALUES ($1) ON CONFLICT (connection_id) DO NOTHING`, [connectionId]);
}

/** One platform account of a connection. */
export async function createEndpoint(db: Sql, connection: ConnectionRow, subject: string): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
    VALUES ($1,$2,$3,'ACTIVE')`, [id, connection.id, subject]);
  return id;
}

/** One phone identity with one OPEN ownership period. */
export async function createIdentity(db: Sql,
  options: { digest?: Buffer; digestKeyId?: string } = {}): Promise<{ identityId: string; numberId: string; digest: Buffer }> {
  const identityId = randomUUID();
  const numberId = randomUUID();
  const digest = options.digest ?? randomBytes(32);
  await db.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [identityId]);
  await db.query(`INSERT INTO foundation.phone_identity_numbers
    (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
    VALUES ($1,$2,$3,$4,'synthetic-kek',$5,$6,$7,'synthetic')`,
  [numberId, identityId, digest, options.digestKeyId ?? 'num-2026-01', randomBytes(12), randomBytes(24), randomBytes(16)]);
  return { identityId, numberId, digest };
}

/** One ACTIVE binding. The cross-channel mode is explicit, never defaulted. */
export async function bindEndpoint(db: Sql,
  options: { endpointId: string; identityId: string; provider: ConnectionRow['provider'] }): Promise<string> {
  const id = randomUUID();
  const mode = options.provider === 'TG' ? 'ALLOWED' : options.provider === 'MAX' ? 'CONSENT_REQUIRED' : 'LOCAL_ONLY';
  const basis = options.provider === 'TG' ? 'PLATFORM_UNRESTRICTED' : null;
  await db.query(`INSERT INTO foundation.endpoint_bindings
    (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
    VALUES ($1,$2,$3,1,'ACTIVE',$4,$5,NULL)`, [id, options.endpointId, options.identityId, mode, basis]);
  return id;
}

/** One FRESH proof, written by the trusted port stand-in. */
export async function createProof(db: Sql, options: {
  connection: ConnectionRow; endpointId: string; digest: Buffer;
  method?: 'TG_CONTACT_REQUEST' | 'SYNTHETIC_TEST' | 'MAX_BOT_CONTACT';
  issuedAt?: Date; receivedAt?: Date; validUntil?: Date; payloadSha256?: string;
}): Promise<string> {
  const id = randomUUID();
  const method = options.method ?? 'SYNTHETIC_TEST';
  const issuedAt = options.issuedAt ?? new Date(Date.now() - 60_000);
  const receivedAt = options.receivedAt ?? new Date(Date.now() - 30_000);
  const validUntil = options.validUntil ?? new Date(Date.now() + 600_000);
  const senderLink = method === 'TG_CONTACT_REQUEST' ? 'TG_USER_ID_MATCH'
    : method === 'MAX_BOT_CONTACT' ? 'MAX_BOT_HMAC' : 'SYNTHETIC';
  await db.query(`INSERT INTO foundation.channel_proofs
    (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,valid_until,state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'FRESH')`,
  [id, options.connection.id, options.endpointId, method, options.digest,
    options.payloadSha256 ?? randomBytes(32).toString('hex'), senderLink, issuedAt, receivedAt, validUntil]);
  return id;
}

/** A channel `GIVEN` consent of the current document version. */
export async function createChannelConsent(db: Sql, fixture: Pick<P07Fixture, 'consentDocumentId' | 'consentDocumentVersionId'>,
  options: { endpointId: string; evidenceRef?: string; documentVersionId?: string }): Promise<string> {
  const id = randomUUID();
  const versionId = options.documentVersionId ?? fixture.consentDocumentVersionId;
  const basis = (await db.query<{ legal_basis: string }>(
    'SELECT legal_basis FROM foundation.legal_document_versions WHERE id=$1', [versionId])).rows[0]?.legal_basis;
  if (basis === undefined) { throw new Error('Missing consent document version'); }
  await db.query(`INSERT INTO foundation.consent_records
    (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
    VALUES ($1,NULL,$2,$3,$4,'REQUEST_PROCESSING','GIVEN',$5,'CHANNEL',$6)`,
  [id, options.endpointId, fixture.consentDocumentId, versionId, basis, options.evidenceRef ?? randomUUID()]);
  return id;
}

/**
 * A request row with ONE complete staff event (event + audit + outbox + receipt).
 * The aggregate guard requires an event at the request's current version, and the
 * effect guard requires that event's whole evidence chain, so the two rows are
 * always written together — as the real service does.
 */
export async function createRequestWithEvent(
  fixture: Pick<P07Fixture, 'basis' | 'cityId' | 'cityVersionId' | 'policyId' | 'staffId'>,
): Promise<string> {
  const customerId = randomUUID();
  const requestId = randomUUID();
  const eventId = randomUUID();
  const correlationId = randomUUID();
  const auditId = randomUUID();
  const outboxId = randomUUID();
  const details = JSON.stringify({ requestId, status: 'NEW', version: 1 });
  await fixture.basis(async (client) => {
    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    await client.query(`INSERT INTO foundation.requests
      (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status)
      VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW')`,
    [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId]);
    await client.query(`INSERT INTO foundation.request_events
      (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_staff_id,
        resulting_version,correlation_id,details)
      VALUES ($1,$2,'ChangeDetails',$3,'ChangeDetails',$4,'STAFF',$5,1,$6,$7::jsonb)`,
    [eventId, requestId, `STAFF:${fixture.staffId}`, randomUUID(), fixture.staffId, correlationId, details]);
    await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
      VALUES ($1,'ChangeDetails',$2,$3::jsonb)`, [auditId, correlationId, details]);
    await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
      VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
    [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
    await client.query(`INSERT INTO foundation.request_command_receipts
      (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id)
      VALUES ($1,$2,1,$3,'ChangeDetails','hmac-2026-01',$4,'NEW',$5,$6)`,
    [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
  });
  return requestId;
}

/** A bare request row (no revisions, no event) for FK targets in narrow tests. */
export async function createBareRequest(fixture: Pick<P07Fixture, 'basis' | 'cityId' | 'cityVersionId' | 'policyId'>): Promise<string> {
  const customerId = randomUUID();
  const requestId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    await client.query(`INSERT INTO foundation.requests
      (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status)
      VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW')`,
    [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId]);
  });
  return requestId;
}

/** The three source labels provisioned by migration 029. */
export async function channelSources(db: Sql): Promise<{ code: string; entryId: string; versionId: string }[]> {
  return (await db.query<{ code: string; entryId: string; versionId: string }>(`SELECT e.code,
      e.id AS "entryId", e.current_version_id AS "versionId"
    FROM foundation.reference_entries e
    WHERE e.type='REQUEST_SOURCE' AND e.scope='COMPANY' AND e.code IN ('CHANNEL_TG','CHANNEL_VK','CHANNEL_MAX')
    ORDER BY e.code`)).rows;
}

/**
 * One published CATEGORY and one published FAULT of that category.
 *
 * A channel request names both, and `writeAppliance` refuses a fault of another
 * category, so a test that builds a real aggregate needs a real catalog. The rows are
 * written by the reviewer, which is what the catalog guard requires.
 */
export async function createCatalog(fixture: Pick<P07Fixture, 'staffId' | 'basis'>): Promise<{
  readonly categoryId: string; readonly faultId: string;
}> {
  const categoryId = randomUUID();
  const faultId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
      VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-category-${categoryId.slice(0, 8)}`]);
    const categoryVersionId = randomUUID();
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
      VALUES ($1,$2,1,'Синтетическая категория',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code,category_id)
      VALUES ($1,'FAULT',$2,$3)`, [faultId, `p07-fault-${faultId.slice(0, 8)}`, categoryId]);
    const faultVersionId = randomUUID();
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
      VALUES ($1,$2,1,'Синтетическая неисправность',$3)`, [faultVersionId, faultId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [faultId, faultVersionId]);
  });
  return { categoryId, faultId };
}

/** Whether a promise rejects with the given SQLSTATE. */
export async function sqlStateOf(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
  return 'NO_ERROR';
}

/* -------------------------------------------------------------------------- */
/* P07-03a: a submitted web request that waits for its messenger               */
/* -------------------------------------------------------------------------- */

export interface WaitingRequestSeed {
  readonly requestId: string;
  readonly sessionId: string;
  readonly eventId: string;
  readonly catalogVersionId: string;
  readonly optionVersionId: string;
  /** The strong validator of the request the form would hold. */
  readonly version: number;
}

/**
 * One COMPLETE F-messenger intake aggregate: the request in
 * `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK`, its four revisions with their
 * payload cells, the provenance row, the submit edge, the saved channel choice and
 * the one `CreateRepair` effect (event + audit + outbox + receipt).
 *
 * It is written exactly as the P05 form path writes it, because the deferred
 * `request_effect_guard` re-checks the whole chain on commit: a shortcut would be
 * refused by the very invariant the slice must not weaken.
 */
/**
 * A request created the way a real C `CreateRepair` submit creates one.
 *
 * The origin guard admits exactly three chains, so a fixture that needs a visible
 * channel request has to produce a REAL one: the C effect naming the endpoint, its
 * receipt/audit/outbox, the revisions the intake guard demands and the origin that
 * names that same chain. Seeding an origin on its own is precisely what the removed
 * "this request never had a challenge" fallback used to allow.
 */
export async function createChannelRequest(
  fixture: Pick<P07Fixture, 'basis' | 'cityId' | 'cityVersionId' | 'policyId' | 'staffId'>,
  links: { readonly connectionId: string; readonly endpointId: string; readonly identityId: string;
    readonly bindingId: string; readonly proofId: string; readonly consentId: string;
    readonly numberDigest: Buffer; readonly provider?: 'TG' | 'VK' | 'MAX' },
): Promise<string> {
  const provider = links.provider ?? 'TG';
  const requestId = randomUUID();
  const customerId = randomUUID();
  const eventId = randomUUID();
  const correlationId = randomUUID();
  const auditId = randomUUID();
  const outboxId = randomUUID();
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const sourceEntryId = randomUUID();
  const sourceVersionId = randomUUID();
  const contactRevisionId = randomUUID();
  const preferenceRevisionId = randomUUID();
  const addressRevisionId = randomUUID();
  const applianceRevisionId = randomUUID();
  const details = JSON.stringify({ requestId, status: 'NEW', version: 1 });
  await fixture.basis(async (client) => {
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
      VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-channel-category-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
      VALUES ($1,$2,1,'Синтетическая категория',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
      VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`, [sourceEntryId, `CHANNEL_${sourceEntryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by)
      VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Синтетический канал',clock_timestamp(),'system:p07-fixture',NULL)`,
    [sourceVersionId, sourceEntryId]);
    await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1',
      [sourceEntryId, sourceVersionId]);

    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    await client.query(`INSERT INTO foundation.requests
        (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status,
          current_contact_revision_id,current_address_revision_id,current_appliance_revision_id,
          current_preference_revision_id)
      VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW',$6,$7,$8,$9)`,
    [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId,
      contactRevisionId, addressRevisionId, applianceRevisionId, preferenceRevisionId]);
    for (const [id, kind] of [[contactRevisionId, 'CONTACT'], [addressRevisionId, 'ADDRESS'],
      [applianceRevisionId, 'DETAILS']] as const) {
      await client.query(`INSERT INTO foundation.request_payload_cells
          (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
        VALUES ($1,$2,$3,1,'payload-2026-01',$4,$5,$6,$7,$8)`,
      [id, requestId, kind, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16),
        'p05/payload/v1/synthetic']);
    }
    // MESSENGER contact mode: the channel request is reachable through the platform
    // account, so the PHONE branch of the intake guard (and its permission event) does
    // not apply.
    await client.query(`INSERT INTO foundation.request_contact_revisions
        (id,request_id,revision,mode,payload_cell_id) VALUES ($1,$2,1,'MESSENGER',$1)`,
    [contactRevisionId, requestId]);
    await client.query(`INSERT INTO foundation.request_address_revisions
        (id,request_id,revision,payload_cell_id) VALUES ($1,$2,1,$1)`, [addressRevisionId, requestId]);
    await client.query(`INSERT INTO foundation.request_appliance_revisions
        (id,request_id,revision,category_id,category_version_id,payload_cell_id)
      VALUES ($1,$2,1,$3,$4,$1)`, [applianceRevisionId, requestId, categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.request_preference_revisions
        (id,request_id,revision,preferred_windows,contact_mode) VALUES ($1,$2,1,'[]'::jsonb,'MESSENGER')`,
    [preferenceRevisionId, requestId]);
    await client.query(`INSERT INTO foundation.request_intake_provenance
        (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`,
    [requestId, sourceEntryId, sourceVersionId]);
    // The C effect: the endpoint is the actor, and the origin below names it back.
    await client.query(`INSERT INTO foundation.request_events
        (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_channel_endpoint_id,
          resulting_version,correlation_id,details)
      VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'C',$5,1,$6,$7::jsonb)`,
    [eventId, requestId, `C:${links.endpointId}`, randomUUID(), links.endpointId, correlationId, details]);
    await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
      VALUES ($1,'CreateRepair',$2,$3::jsonb)`, [auditId, correlationId, details]);
    await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
      VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
    [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
    await client.query(`INSERT INTO foundation.request_command_receipts
        (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id)
      VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,'NEW',$5,$6)`,
    [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
    // The C intake guard demands a CLOSED origin loop: the proof is CONSUMED by this
    // very request, and its digest is the one of an OPEN period of the identity. A
    // fixture that skipped either would be seeding an origin the guard must refuse.
    // One OPEN period per identity is a schema invariant, so a second request of the
    // same number reuses the period instead of opening a rival one.
    const open = await client.query<{ number_digest: Buffer }>(`SELECT number_digest
      FROM foundation.phone_identity_numbers WHERE identity_id=$1 AND valid_to IS NULL`, [links.identityId]);
    if (open.rows.length === 0) {
      await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
        VALUES ($1,$2,$3,'digest-2026-01','number-2026-01',$4,$5,$6,'p07/number/v1')`,
      [randomUUID(), links.identityId, links.numberDigest, randomBytes(12), randomBytes(32), randomBytes(16)]);
    }
    const digest = open.rows[0]?.number_digest ?? links.numberDigest;
    await client.query(`INSERT INTO foundation.channel_proofs
        (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,
          valid_until,state)
      VALUES ($1,$2,$3,'TG_CONTACT_REQUEST',$4,$5,'TG_USER_ID_MATCH',clock_timestamp()-interval '60 seconds',
        clock_timestamp()-interval '30 seconds',clock_timestamp()+interval '10 minutes','FRESH')`,
    [links.proofId, links.connectionId, links.endpointId, digest,
      randomBytes(32).toString('hex')]);
    // A proof is born FRESH and only a transition may consume it, so the fixture takes
    // the same transition the real C submit takes rather than inserting the end state.
    await client.query(`UPDATE foundation.channel_proofs
      SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`,
    [links.proofId, requestId]);
    await client.query(`INSERT INTO foundation.request_channel_origins
        (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [requestId, provider, links.connectionId, links.endpointId, links.identityId, links.proofId,
      links.consentId, links.bindingId]);
    // The intake guard of a customer repair also demands EXACTLY ONE call policy and no
    // `request_channel_choices` row: a channel request is answered in the channel, so
    // the "call me back" choice of the web form must not be present.
    await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
      VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [requestId, eventId]);
  });
  return requestId;
}

export async function seedWaitingRequest(
  fixture: Pick<P07Fixture, 'basis' | 'cityId' | 'cityVersionId' | 'policyId' | 'staffId'
  | 'consentDocumentId' | 'consentDocumentVersionId'>,
  options: { readonly provider?: 'TG' | 'VK' | 'MAX' } = {},
): Promise<WaitingRequestSeed> {
  const provider = options.provider ?? 'TG';
  const status = provider === 'TG' ? 'WAITING_TELEGRAM_LINK' : 'WAITING_CHANNEL_LINK';
  const requestId = randomUUID();
  const sessionId = randomUUID();
  const eventId = randomUUID();
  const customerId = randomUUID();
  const correlationId = randomUUID();
  const auditId = randomUUID();
  const outboxId = randomUUID();
  const catalogVersionId = randomUUID();
  const optionVersionId = randomUUID();
  const contactRevisionId = randomUUID();
  const preferenceRevisionId = randomUUID();
  const addressRevisionId = randomUUID();
  const applianceRevisionId = randomUUID();
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const sourceEntryId = randomUUID();
  const sourceVersionId = randomUUID();
  const formConsentId = randomUUID();
  const details = JSON.stringify({ requestId, status, version: 1 });
  await fixture.basis(async (client) => {
    // A published CATEGORY the appliance revision can name.
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
      VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-category-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
      VALUES ($1,$2,1,'Синтетическая категория',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [categoryId, categoryVersionId]);
    // A published REQUEST_SOURCE label for the provenance row.
    await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
      VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`, [sourceEntryId, `FORM_${sourceEntryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by)
      VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Синтетический источник',clock_timestamp(),'system:p07-03-fixture',NULL)`,
    [sourceVersionId, sourceEntryId]);
    await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1',
      [sourceEntryId, sourceVersionId]);

    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    await client.query(`INSERT INTO foundation.requests
        (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status,
          current_contact_revision_id,current_address_revision_id,current_appliance_revision_id,
          current_preference_revision_id)
      VALUES ($1,$2,$3,$4,$5,$5,'REPAIR',$6,$7,$8,$9,$10)`,
    [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId, status,
      contactRevisionId, addressRevisionId, applianceRevisionId, preferenceRevisionId]);
    for (const [id, kind] of [[contactRevisionId, 'CONTACT'], [addressRevisionId, 'ADDRESS'],
      [applianceRevisionId, 'DETAILS']] as const) {
      await client.query(`INSERT INTO foundation.request_payload_cells
          (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
        VALUES ($1,$2,$3,1,'payload-2026-01',$4,$5,$6,$7,$8)`,
      [id, requestId, kind, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16),
        'p05/payload/v1/synthetic']);
    }
    await client.query(`INSERT INTO foundation.request_contact_revisions
        (id,request_id,revision,mode,payload_cell_id)
      VALUES ($1,$2,1,'MESSENGER',$1)`, [contactRevisionId, requestId]);
    await client.query(`INSERT INTO foundation.request_address_revisions
        (id,request_id,revision,payload_cell_id) VALUES ($1,$2,1,$1)`, [addressRevisionId, requestId]);
    await client.query(`INSERT INTO foundation.request_appliance_revisions
        (id,request_id,revision,category_id,category_version_id,payload_cell_id)
      VALUES ($1,$2,1,$3,$4,$1)`, [applianceRevisionId, requestId, categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.request_preference_revisions
        (id,request_id,revision,preferred_windows,contact_mode)
      VALUES ($1,$2,1,'[]'::jsonb,'MESSENGER')`, [preferenceRevisionId, requestId]);
    await client.query(`INSERT INTO foundation.request_intake_provenance
        (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`,
    [requestId, sourceEntryId, sourceVersionId]);
    await client.query(`INSERT INTO foundation.request_channel_choices
        (request_id,provider,catalog_version_id,option_version_id,readiness_basis_id)
      VALUES ($1,$2,$3,$4,$5)`, [requestId, provider, catalogVersionId, optionVersionId, randomUUID()]);
    // The form anchor and its consent act come BEFORE the event: the event names
    // the session as its actor, and the submit edge is checked against both.
    await client.query(`INSERT INTO foundation.request_sessions
        (id,secret_hash,intake_city_id,intake_city_version_id,expires_at)
      VALUES ($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`,
    [sessionId, createHash('sha256').update(sessionId, 'utf8').digest('hex'),
      fixture.cityId, fixture.cityVersionId]);
    await client.query(`INSERT INTO foundation.consent_records
        (id,session_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
      SELECT $1,$2,v.document_id,v.id,'REQUEST_PROCESSING','GIVEN',v.legal_basis,'FORM',$3
      FROM foundation.legal_document_versions v
      WHERE v.id=$4 AND v.document_id=$5`,
    [formConsentId, sessionId, randomUUID(), fixture.consentDocumentVersionId, fixture.consentDocumentId]);
    await client.query(`INSERT INTO foundation.request_events
        (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_session_id,
          resulting_version,correlation_id,details)
      VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'F',$5,1,$6,$7::jsonb)`,
    [eventId, requestId, `F:${sessionId}`, randomUUID(), sessionId, correlationId, details]);
    await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
      VALUES ($1,'CreateRepair',$2,$3::jsonb)`, [auditId, correlationId, details]);
    await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
      VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
    [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
    await client.query(`INSERT INTO foundation.request_command_receipts
        (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id)
      VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,$5,$6,$7)`,
    [eventId, requestId, correlationId, randomBytes(32), status, auditId, outboxId]);
    await client.query(`INSERT INTO foundation.request_session_submits
        (session_id,request_id,customer_id,intake_city_id,intake_city_version_id,consent_id,document_id,
          document_version_id,event_id,submit_command)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'CreateRepair')`,
    [sessionId, requestId, customerId, fixture.cityId, fixture.cityVersionId, formConsentId,
      fixture.consentDocumentId, fixture.consentDocumentVersionId, eventId]);
  });
  return { requestId, sessionId, eventId, catalogVersionId, optionVersionId, version: 1 };
}
