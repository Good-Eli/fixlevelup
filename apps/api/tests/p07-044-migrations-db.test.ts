/**
 * P07-ADAPTER-CORE · migration `044` physical contract on an isolated database
 * (docs/P07-ADAPTER-CONTRACT.md §5.1, §8.3).
 *
 * The six adapter-runtime tables, their 3VL-safe CHECKs, the row AND TRUNCATE triggers,
 * the `SECURITY DEFINER` retention procedure, the strictly per-column runtime ACL with NO
 * table-level privilege (including `MAINTAIN`), the `channel_binding_consent_changes`
 * `action` delta, the isolated-lineage rewrite of `request_effect_guard()` and the additive
 * `D114` pricing delta. The pre-`044` fallback is proved on the real `S0` (`001..021`) and
 * `S3` (`001..024`) caps, and the upgrade path on a populated `043` schema.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { readManagement } from '../src/catalog-management/reads.js';
import { createPgEstimatePreviewSource } from '../src/channels/shared/estimate-preview.js';
import { LegacyReadinessProbes } from '../src/infrastructure/database/legacy-readiness.js';
import {
  p07HistoryHeadMatches, P07_044_FUNCTIONS, P07_044_TABLES, P07_EXPECTED_MIGRATION_COUNT,
  P07_FUNCTIONS, P07_HEAD, P07_MIGRATIONS, P07_PROFILE_PINS, P07_TABLES, probeP07Catalog,
  readP07Metadata,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { p044Columns } from '../src/pricing/repository/columns.js';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { p07FixtureMigrations } from './auth-db-fixture.js';
import {
  p07DatabaseIntegration, sqlStateOf, startP07Database, startP07Upgrade,
} from './p07-fixture.js';
import type { P07Fixture, P07UpgradeFixture } from './p07-fixture.js';

/** The six tables and the ten functions migration `044` owns. */
const MIGRATION_044 = '20261208000100_p07_channel_adapter_runtime';
const TABLES = [...P07_044_TABLES];
const FUNCTIONS = [...P07_044_FUNCTIONS];

/** The eight table-level privileges the runtime must never hold. */
const TABLE_PRIVILEGES = 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN';

/** The 34 insertable/selectable columns of `channel_inbox`, in `attnum` order. */
const INBOX_COLUMNS = [
  'id', 'connection_id', 'environment', 'subject', 'chat_address', 'external_event_id', 'event_kind',
  'dedupe_key', 'payload_sha256', 'received_at', 'state', 'processed_at', 'pii_scrubbed_at',
  'proof_method', 'proof_key_id', 'proof_wrapped_dek', 'proof_number_nonce', 'proof_number_cipher',
  'proof_number_tag', 'proof_aad_context', 'proof_issued_at', 'proof_expires_at', 'proof_fresh',
  'proof_admission_id', 'sender_link_kind', 'sender_link_contact_user_id', 'sender_link_from_id',
  'sender_link_user_id', 'text_key_id', 'text_wrapped_dek', 'text_nonce', 'text_cipher', 'text_tag',
  'text_aad_context',
] as const;

/** Every named CHECK of `044`, on the six new tables and the two delta tables. */
const CHECKS = [
  ['channel_inbox', 'channel_inbox_environment_check'],
  ['channel_inbox', 'channel_inbox_subject_check'],
  ['channel_inbox', 'channel_inbox_chat_address_check'],
  ['channel_inbox', 'channel_inbox_external_event_check'],
  ['channel_inbox', 'channel_inbox_dedupe_key_check'],
  ['channel_inbox', 'channel_inbox_kind_check'],
  ['channel_inbox', 'channel_inbox_sha_check'],
  ['channel_inbox', 'channel_inbox_state_check'],
  ['channel_inbox', 'channel_inbox_processed_check'],
  ['channel_inbox', 'channel_inbox_proof_method_check'],
  ['channel_inbox', 'channel_inbox_proof_check'],
  ['channel_inbox', 'channel_inbox_sender_link_check'],
  ['channel_inbox', 'channel_inbox_proof_sender_pair_check'],
  ['channel_inbox', 'channel_inbox_text_check'],
  ['channel_inbox', 'channel_inbox_scrub_consistency_check'],
  ['channel_inbox', 'channel_inbox_terminal_scrub_check'],
  ['channel_permission_events', 'channel_perm_events_state_check'],
  ['channel_permission_events', 'channel_perm_events_source_check'],
  ['channel_permission_events', 'channel_perm_events_epoch_check'],
  ['channel_endpoint_permissions', 'channel_ep_perm_state_check'],
  ['channel_endpoint_permissions', 'channel_ep_perm_epoch_check'],
  ['channel_endpoint_permissions', 'channel_ep_perm_version_check'],
  ['channel_living_cards', 'channel_living_cards_chat_check'],
  ['channel_living_cards', 'channel_living_cards_msg_check'],
  ['channel_living_cards', 'channel_living_cards_screen_check'],
  ['channel_living_cards', 'channel_living_cards_version_check'],
  ['channel_ui_actions', 'channel_ui_actions_token_check'],
  ['channel_ui_actions', 'channel_ui_actions_subject_check'],
  ['channel_ui_actions', 'channel_ui_actions_kind_check'],
  ['channel_ui_actions', 'channel_ui_actions_target_check'],
  ['channel_ui_actions', 'channel_ui_actions_expiry_check'],
  ['channel_ui_actions', 'channel_ui_actions_consume_check'],
  ['channel_intake_builder_states', 'channel_builder_subject_check'],
  ['channel_intake_builder_states', 'channel_builder_step_check'],
  ['channel_intake_builder_states', 'channel_builder_crypto_check'],
  ['channel_intake_builder_states', 'channel_builder_scrub_check'],
  ['channel_intake_builder_states', 'channel_builder_version_check'],
  ['channel_binding_consent_changes', 'channel_binding_consent_changes_action_check'],
  ['channel_binding_consent_changes', 'channel_binding_consent_changes_consent_pair_check'],
  ['public_price_estimate_series', 'public_price_estimate_series_fault_kind_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_express_threshold_check'],
] as const;

p07DatabaseIntegration('P07-ADAPTER-CORE migration 044', () => {
  let fixture: P07Fixture;
  /** The `CROSS_CHANNEL_IDENTITY` consent document of the 044 deltas (026/033 shape). */
  let crossChannelDocumentId = '';
  let crossChannelVersionId = '';

  beforeAll(async () => {
    fixture = await startP07Database();
    crossChannelDocumentId = randomUUID();
    crossChannelVersionId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.legal_documents (id,purpose,kind)
        VALUES ($1,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM')`, [crossChannelDocumentId]);
      await client.query(`INSERT INTO foundation.legal_document_versions
        (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
        VALUES ($1,$2,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM',1,'Synthetic cross-channel consent',$3,
          encode(sha256(convert_to($3,'UTF8')),'hex'),'synthetic cross-channel basis','synthetic:p07-044',$4)`,
      [crossChannelVersionId, crossChannelDocumentId,
        'Synthetic CROSS_CHANNEL_IDENTITY consent text for the 044 slice.', fixture.staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1',
        [crossChannelDocumentId, crossChannelVersionId]);
    });
  }, 120_000);
  afterAll(async () => { await fixture.close(); });

  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return fixture.asRuntime(run);
  }

  /** One connection plus its managed control row and one platform account. */
  async function seedConnectionAndEndpoint(provider: 'TG' | 'VK' | 'MAX'): Promise<{
    connectionId: string; endpointId: string;
  }> {
    return fixture.basis(async (client) => {
      const connectionId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_connections
        (id,provider,external_connection_id,environment,state) VALUES ($1,$2,$3,'SYNTHETIC','ACTIVE')`,
      [connectionId, provider, `synthetic-044-${connectionId.slice(0, 8)}`]);
      await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)',
        [connectionId]);
      const endpointId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
        VALUES ($1,$2,$3,'ACTIVE')`, [endpointId, connectionId, `subj-${endpointId.slice(0, 8)}`]);
      return { connectionId, endpointId };
    });
  }

  /** One `SYNTHETIC_TEST` proof admission of the seeded policy, matching the inbox guard. */
  async function seedAdmission(connectionId: string, externalEventId: string): Promise<string> {
    const id = randomUUID();
    await fixture.basis((client) => client.query(`INSERT INTO foundation.channel_proof_admission_records
      (id,connection_id,external_event_id,policy_version_id,policy_revision,proof_issued_at,received_at,
        valid_until,fresh)
      VALUES ($1,$2,$3,'7f0a0620-0000-4000-8000-000000000001',1,
        clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute',
        clock_timestamp()+interval '10 minutes',true)`, [id, connectionId, externalEventId]));
    return id;
  }

  it('creates the six tables and ten functions, and pins 044 inside the P07 chain', async () => {
    expect(P07_MIGRATIONS).toContain(MIGRATION_044);
    expect(P07_HEAD).toBe('20261210000100_p04_ext_warranty_markup_referral');
    expect(P07_MIGRATIONS.at(-1)).toBe(P07_HEAD);
    expect(p07FixtureMigrations).toHaveLength(P07_EXPECTED_MIGRATION_COUNT);
    expect(p07FixtureMigrations.at(-1)).toBe(P07_HEAD);
    expect(await p07HistoryHeadMatches(fixture.migrator)).toBe(true);

    const { rows: [objects] } = await fixture.migrator.query<{ tables: number; functions: number }>(`SELECT
      (SELECT count(*)::int FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($1::text[])) AS tables,
      (SELECT count(*)::int FROM pg_proc WHERE pronamespace='foundation'::regnamespace AND proname=ANY($2::text[])) AS functions`,
    [TABLES, FUNCTIONS]);
    expect(objects).toEqual({ tables: 6, functions: 10 });
    for (const table of TABLES) {
      expect(P07_TABLES, table).toContain(table);
      const { rows: [present] } = await fixture.migrator.query<{ reg: string | null }>(
        'SELECT to_regclass($1)::text AS reg', [`foundation.${table}`]);
      expect(present?.reg, table).not.toBeNull();
    }
    for (const fn of FUNCTIONS) {
      expect(P07_FUNCTIONS, fn).toContain(fn);
      // Parameters with defaults make `to_regprocedure('fn()')` NULL, so existence is asked of
      // `pg_proc` by name — the same selector the profile catalogue measures.
      const { rows: [present] } = await fixture.migrator.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_proc
          WHERE pronamespace='foundation'::regnamespace AND proname=$1`, [fn]);
      expect(present?.count, fn).toBe(1);
    }
    // The 032 lock key is REUSED, not recreated, so 044 owns ten functions and not eleven.
    expect(FUNCTIONS).not.toContain('p07_endpoint_lock_key');

    expect(await asRuntime((client) => probeP07Catalog(client))).toBe(true);
    const measured = await asRuntime((client) => readP07Metadata(client));
    expect(measured).toEqual({ compatible: true, ...P07_PROFILE_PINS });
    expect(P07_PROFILE_PINS.metadata).toMatch(/^[0-9a-f]{64}$/);
    expect(P07_PROFILE_PINS.enforcement).toMatch(/^[0-9a-f]{64}$/);
  });

  it('pins the P04 catalog metadata of the 044 schema and keeps the historical 043 pin admissible', async () => {
    const measure = (client: PoolClient): Promise<{ metadata: string; compatible: boolean } | undefined> =>
      new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07')
        .measureCatalogManagement();
    const current = await asRuntime(measure);
    expect(current?.compatible).toBe(true);
    expect(current?.metadata).toMatch(/^[0-9a-f]{64}$/);
    expect(await asRuntime((client) => new LegacyReadinessProbes(client, fixture.database, true,
      'fixlevelup_runtime', 'P07').catalogManagementReady())).toBe(true);

    // The historical 043 snapshot is a DIFFERENT measurement, and it is still admitted — but
    // only while every 044 artifact is absent: the predicate is proved on a real 043 database.
    const preAdapter = await startP07Database({ stopBefore: MIGRATION_044 });
    try {
      const before = await preAdapter.asRuntime((client) => new LegacyReadinessProbes(
        client, preAdapter.database, true, 'fixlevelup_runtime', 'P07').measureCatalogManagement());
      expect(before?.compatible).toBe(true);
      expect(before?.metadata).not.toBe(current?.metadata);
      expect(await preAdapter.asRuntime((client) => new LegacyReadinessProbes(
        client, preAdapter.database, true, 'fixlevelup_runtime', 'P07').catalogManagementReady())).toBe(true);
    } finally { await preAdapter.close(); }
  }, 60_000);

  it('creates every named CHECK and refuses a violating row for each guarded shape', async () => {
    const { rows } = await fixture.migrator.query<{ rel: string; name: string }>(`
      SELECT conrelid::regclass::text AS rel, conname AS name FROM pg_constraint
       WHERE contype='c' AND conrelid::regclass::text = ANY($1::text[])`,
    [[...new Set(CHECKS.map(([table]) => `foundation.${table}`))]]);
    const present = new Set(rows.map((row) => `${row.rel}.${row.name}`));
    for (const [table, name] of CHECKS) {
      expect(present, `${table}.${name}`).toContain(`foundation.${table}.${name}`);
    }

    const { connectionId, endpointId } = await seedConnectionAndEndpoint('TG');
    const externalEventId = `evt-${randomUUID()}`;
    const admissionId = await seedAdmission(connectionId, externalEventId);

    const inbox = async (): Promise<string> => {
      const id = randomUUID();
      await fixture.basis((client) => client.query(`INSERT INTO foundation.channel_inbox
        (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
          payload_sha256,received_at,state,proof_method,proof_key_id,proof_wrapped_dek,proof_number_nonce,
          proof_number_cipher,proof_number_tag,proof_aad_context,proof_issued_at,proof_expires_at,
          proof_fresh,proof_admission_id,sender_link_kind)
        VALUES ($1,$2,'SYNTHETIC','subject-1','chat-1',$3,'MESSAGE',$4,$5,
          clock_timestamp()-interval '1 minute','RECEIVED','SYNTHETIC_TEST','kek-2026-01',
          decode(repeat('ab',32),'hex'),decode(repeat('ac',12),'hex'),decode(repeat('ad',8),'hex'),
          decode(repeat('ae',16),'hex'),'p07/channel-inbox/proof/v1',
          clock_timestamp()-interval '2 minutes',clock_timestamp()+interval '10 minutes',true,$6,'SYNTHETIC')`,
      [id, connectionId, externalEventId, `dedupe-${id.slice(0, 8)}`, 'b'.repeat(64), admissionId]));
      return id;
    };
    // The baseline row is accepted; each case below breaks exactly one CHECK.
    const accepted = await inbox();

    const rejects = async (label: string, sql: string, params: readonly unknown[] = [],
      code = '23514'): Promise<void> => {
      const run = async (): Promise<unknown> => fixture.basis((client) => client.query(sql, [...params]));
      expect(await sqlStateOf(run), label).toBe(code);
    };
    await rejects('channel_inbox_state_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,state) VALUES ($1,$2,'SYNTHETIC','s','c',$3,'MESSAGE',$4,$5,'BOGUS')`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);
    // A terminal state without `processed_at` is refused by the 3VL-safe pair of the CHECK.
    await rejects('channel_inbox_processed_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,state) VALUES ($1,$2,'SYNTHETIC','s','c',$3,'MESSAGE',$4,$5,'PROCESSED')`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);
    await rejects('channel_inbox_kind_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,payload_sha256)
      VALUES ($1,$2,'SYNTHETIC','s','c',$3,'BOGUS',$4,$5)`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);
    await rejects('channel_inbox_sha_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,payload_sha256)
      VALUES ($1,$2,'SYNTHETIC','s','c',$3,'MESSAGE',$4,'XYZ')`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`]);
    await rejects('channel_inbox_subject_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,payload_sha256)
      VALUES ($1,$2,'SYNTHETIC','   ','c',$3,'MESSAGE',$4,$5)`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);
    await rejects('channel_inbox_environment_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,payload_sha256)
      VALUES ($1,$2,'PROD','s','c',$3,'MESSAGE',$4,$5)`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);
    // D106: a terminal row without the scrub is refused by the table itself.
    await rejects('channel_inbox_terminal_scrub_check', `UPDATE foundation.channel_inbox
      SET state='PROCESSED', processed_at=clock_timestamp() WHERE id=$1`, [accepted]);
    // A partially sealed proof (the exact 3VL trap of the CHECK) is refused.
    await rejects('channel_inbox_proof_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,proof_method) VALUES ($1,$2,'SYNTHETIC','s','c',$3,'MESSAGE',$4,$5,'SYNTHETIC_TEST')`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);
    await rejects('channel_inbox_proof_method_check', `INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,proof_method) VALUES ($1,$2,'SYNTHETIC','s','c',$3,'MESSAGE',$4,$5,'BOGUS')`,
    [randomUUID(), connectionId, `e-${randomUUID()}`, `d-${randomUUID()}`, 'c'.repeat(64)]);

    await rejects('channel_perm_events_state_check', `INSERT INTO foundation.channel_permission_events
      (id,connection_id,endpoint_id,permission_state,source_kind,source_epoch,occurred_at)
      VALUES ($1,$2,$3,'MAYBE','WEBHOOK_ALLOW',1,clock_timestamp())`,
    [randomUUID(), connectionId, endpointId]);
    await rejects('channel_perm_events_source_check', `INSERT INTO foundation.channel_permission_events
      (id,connection_id,endpoint_id,permission_state,source_kind,source_epoch,occurred_at)
      VALUES ($1,$2,$3,'ALLOWED','BOGUS',1,clock_timestamp())`,
    [randomUUID(), connectionId, endpointId]);
    await rejects('channel_perm_events_epoch_check', `INSERT INTO foundation.channel_permission_events
      (id,connection_id,endpoint_id,permission_state,source_kind,source_epoch,occurred_at)
      VALUES ($1,$2,$3,'ALLOWED','WEBHOOK_ALLOW',-1,clock_timestamp())`,
    [randomUUID(), connectionId, endpointId]);
    // The endpoint/connection mismatch is a guard refusal, not a CHECK.
    await rejects('channel_permission_events_guard', `INSERT INTO foundation.channel_permission_events
      (id,connection_id,endpoint_id,permission_state,source_kind,source_epoch,occurred_at)
      VALUES ($1,$2,$3,'ALLOWED','WEBHOOK_ALLOW',1,clock_timestamp())`,
    [randomUUID(), randomUUID(), endpointId]);

    await rejects('channel_living_cards_screen_check', `INSERT INTO foundation.channel_living_cards
      (id,connection_id,chat_address,platform_msg_id,screen_kind) VALUES ($1,$2,'chat-1','msg-1','BOGUS')`,
    [randomUUID(), connectionId]);
    await rejects('channel_living_cards_version_check', `INSERT INTO foundation.channel_living_cards
      (id,connection_id,chat_address,platform_msg_id,screen_kind,state_version)
      VALUES ($1,$2,'chat-2','msg-1','MAIN_MENU',0)`, [randomUUID(), connectionId]);

    await rejects('channel_ui_actions_token_check', `INSERT INTO foundation.channel_ui_actions
      (token,connection_id,subject,action_kind,target_ref,expires_at)
      VALUES ('short',$1,'subject-1','OPEN_FILES_SHEET','target-1',clock_timestamp()+interval '1 hour')`,
    [connectionId]);
    await rejects('channel_ui_actions_expiry_check', `INSERT INTO foundation.channel_ui_actions
      (token,connection_id,subject,action_kind,target_ref,expires_at)
      VALUES ($1,$2,'subject-1','OPEN_FILES_SHEET','target-1',clock_timestamp()-interval '1 hour')`,
    ['A'.repeat(24), connectionId]);
    await rejects('channel_ui_actions_consume_check', `INSERT INTO foundation.channel_ui_actions
      (token,connection_id,subject,action_kind,target_ref,single_use,expires_at,consumed_at)
      VALUES ($1,$2,'subject-1','OPEN_FILES_SHEET','target-1',false,
        clock_timestamp()+interval '1 hour',clock_timestamp())`, ['B'.repeat(24), connectionId]);

    await rejects('channel_builder_crypto_check', `INSERT INTO foundation.channel_intake_builder_states
      (id,connection_id,subject,step_code,key_id,expires_at)
      VALUES ($1,$2,'subject-1','A1_CLAIM','kek-2026-01',clock_timestamp()+interval '1 hour')`,
    [randomUUID(), connectionId]);
    await rejects('channel_builder_version_check', `INSERT INTO foundation.channel_intake_builder_states
      (id,connection_id,subject,step_code,state_version,expires_at)
      VALUES ($1,$2,'subject-1','A1_CLAIM',0,clock_timestamp()+interval '1 hour')`,
    [randomUUID(), connectionId]);
    await rejects('channel_builder_step_check', `INSERT INTO foundation.channel_intake_builder_states
      (id,connection_id,subject,step_code,expires_at)
      VALUES ($1,$2,'subject-1','   ',clock_timestamp()+interval '1 hour')`, [randomUUID(), connectionId]);

    // The D114 delta CHECKs are enforced by the tables themselves.
    const categoryId = await fixture.basis(async (client) => {
      const id = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
        VALUES ($1,'CATEGORY',$2)`, [id, `p044-cat-${id.slice(0, 8)}`]);
      const versionId = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
        VALUES ($1,$2,1,'Synthetic 044 category',$3)`, [versionId, id, fixture.staffId]);
      await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
        [id, versionId]);
      return id;
    });
    await rejects('public_price_estimate_series_fault_kind_check', `INSERT INTO foundation.public_price_estimate_series
      (id,city_id,category_id,code,fault_kind) VALUES ($1,$2,$3,$4,'BOGUS')`,
    [randomUUID(), fixture.cityId, categoryId, `p044-series-${randomUUID().slice(0, 8)}`]);
    await rejects('pricing_policy_versions_express_threshold_check', `INSERT INTO foundation.pricing_policy_versions
      (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,currency,tax_display,
        rounding_mode,units,max_manual_delta_minor,priority_count,compatibility_count,express_threshold_minutes)
      VALUES ($1,$2,$3,$4,1,'review://synthetic/044',$5,date_trunc('milliseconds',clock_timestamp()),
        'RUB','Synthetic tax','HALF_UP','{"piece":2}'::jsonb,0,0,0,14)`,
    [randomUUID(), randomUUID(), fixture.cityId, fixture.cityVersionId, fixture.staffId]);
  }, 120_000);

  it('creates row and TRUNCATE triggers on all six tables and refuses every rewrite', async () => {
    const { rows } = await fixture.migrator.query<{
      table: string; trigger: string; tgtype: number; function: string;
    }>(`SELECT c.relname AS "table", t.tgname AS trigger, t.tgtype::int AS tgtype, p.proname AS function
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE NOT t.tgisinternal AND c.relnamespace='foundation'::regnamespace
          AND c.relname = ANY($1::text[]) ORDER BY c.relname, t.tgname`, [TABLES]);
    // Six row guards (BEFORE, FOR EACH ROW) and six statement TRUNCATE triggers.
    expect(rows).toHaveLength(12);
    for (const table of TABLES) {
      const own = rows.filter((row) => row.table === table);
      const guard = own.find((row) => row.trigger === `${table}_guard`);
      const truncate = own.find((row) => row.trigger !== `${table}_guard`);
      expect(guard, `${table} guard`).toBeDefined();
      expect(truncate, `${table} truncate`).toBeDefined();
      // tgtype: 1 = ROW, 2 = BEFORE, 32 = TRUNCATE.
      expect((guard?.tgtype ?? 0) & 1, `${table} row level`).toBe(1);
      expect((guard?.tgtype ?? 0) & 2, `${table} before`).toBe(2);
      expect((truncate?.tgtype ?? 0) & 32, `${table} truncate level`).toBe(32);
      expect((truncate?.tgtype ?? 0) & 1, `${table} statement level`).toBe(0);
    }
    for (const table of TABLES) {
      expect(await sqlStateOf(() => fixture.migrator.query(`TRUNCATE foundation.${table} CASCADE`)),
        `TRUNCATE ${table}`).toBe('23514');
    }

    const { connectionId, endpointId } = await seedConnectionAndEndpoint('TG');
    const eventId = await fixture.basis(async (client) => {
      const id = randomUUID();
      await client.query(`INSERT INTO foundation.channel_permission_events
        (id,connection_id,endpoint_id,permission_state,source_kind,source_epoch,occurred_at)
        VALUES ($1,$2,$3,'ALLOWED','WEBHOOK_ALLOW',1,clock_timestamp())`, [id, connectionId, endpointId]);
      return id;
    });
    // Append-only histories: the row guard covers UPDATE and DELETE too.
    expect(await sqlStateOf(() => fixture.migrator.query(
      `UPDATE foundation.channel_permission_events SET source_epoch=2 WHERE id=$1`, [eventId]))).toBe('23514');
    expect(await sqlStateOf(() => fixture.migrator.query(
      'DELETE FROM foundation.channel_permission_events WHERE id=$1', [eventId]))).toBe('23514');

    const cardId = await fixture.basis(async (client) => {
      const id = randomUUID();
      await client.query(`INSERT INTO foundation.channel_living_cards
        (id,connection_id,chat_address,platform_msg_id,screen_kind) VALUES ($1,$2,'chat-1','msg-1','MAIN_MENU')`,
      [id, connectionId]);
      return id;
    });
    // state_version must advance by exactly one.
    expect(await sqlStateOf(() => fixture.migrator.query(
      `UPDATE foundation.channel_living_cards SET state_version=state_version+2 WHERE id=$1`, [cardId]))).toBe('23514');
    await expect(fixture.migrator.query(
      `UPDATE foundation.channel_living_cards SET state_version=state_version+1 WHERE id=$1`, [cardId]))
      .resolves.toBeDefined();
    expect(await sqlStateOf(() => fixture.migrator.query(
      'DELETE FROM foundation.channel_living_cards WHERE id=$1', [cardId]))).toBe('23514');

    // The builder guard refuses an identity change and a version jump.
    const builderId = await fixture.basis(async (client) => {
      const id = randomUUID();
      // The scrub CHECK ties `submitted_at` to `key_id`, so an ACTIVE draft must carry a
      // complete sealed envelope (exactly the shape the A2 builder writes).
      await client.query(`INSERT INTO foundation.channel_intake_builder_states
        (id,connection_id,subject,step_code,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,expires_at)
        VALUES ($1,$2,'builder-subject','A1_CLAIM','kek-2026-01',decode(repeat('ab',32),'hex'),
          decode(repeat('ac',12),'hex'),decode(repeat('ad',8),'hex'),decode(repeat('ae',16),'hex'),
          'p07/channel-builder/v1',clock_timestamp()+interval '1 hour')`, [id, connectionId]);
      return id;
    });
    expect(await sqlStateOf(() => fixture.migrator.query(
      `UPDATE foundation.channel_intake_builder_states SET subject='other' WHERE id=$1`, [builderId]))).toBe('23514');
    expect(await sqlStateOf(() => fixture.migrator.query(
      `UPDATE foundation.channel_intake_builder_states SET state_version=state_version+2 WHERE id=$1`, [builderId])))
      .toBe('23514');
  }, 60_000);

  it('grants INSERT per column without any table-level privilege and without an extra column SELECT', async () => {
    const { rows: tableAcl } = await fixture.migrator.query<{ table: string; elevated: boolean }>(`SELECT t AS "table",
      has_table_privilege('fixlevelup_runtime','foundation.'||t,$2) AS elevated
      FROM unnest($1::text[]) AS t`, [TABLES, TABLE_PRIVILEGES]);
    expect(tableAcl).toHaveLength(6);
    for (const row of tableAcl) {
      expect(row.elevated, `${row.table} runtime table-level privilege`).toBe(false);
    }
    const { rows: publicAcl } = await fixture.migrator.query<{ table: string; elevated: boolean }>(`SELECT t AS "table",
      has_table_privilege('public','foundation.'||t,$2) AS elevated
      FROM unnest($1::text[]) AS t`, [TABLES, TABLE_PRIVILEGES]);
    for (const row of publicAcl) {
      expect(row.elevated, `${row.table} PUBLIC privilege`).toBe(false);
    }

    // Every channel_inbox column is insertable/selectable, while UPDATE is limited to the
    // mutable lifecycle and the scrub columns: the identity of an inbox row cannot be re-pointed.
    // (DELETE is not a column privilege in PostgreSQL, so the table-level refusal above is the
    // only place it can be measured — and it is measured there.)
    const { rows: inbox } = await fixture.migrator.query<{
      name: string; can_insert: boolean; can_update: boolean;
    }>(`SELECT a.attname AS name,
        has_column_privilege('fixlevelup_runtime','foundation.channel_inbox',a.attnum,'INSERT') AS can_insert,
        has_column_privilege('fixlevelup_runtime','foundation.channel_inbox',a.attnum,'UPDATE') AS can_update
      FROM pg_attribute a WHERE a.attrelid='foundation.channel_inbox'::regclass AND a.attnum>0
        AND NOT a.attisdropped ORDER BY a.attnum`);
    expect(inbox.map((row) => row.name)).toEqual([...INBOX_COLUMNS]);
    for (const row of inbox) {
      expect(row.can_insert, `${row.name} INSERT`).toBe(true);
      const mutable = ['state', 'processed_at', 'pii_scrubbed_at'].includes(row.name)
        || row.name.startsWith('proof_') || row.name.startsWith('sender_link_') || row.name.startsWith('text_');
      expect(row.can_update, `${row.name} UPDATE`).toBe(mutable);
    }
    // `channel_ui_actions` may only be consumed; `channel_permission_events` is append-only.
    const { rows: [ui] } = await fixture.migrator.query<{ token: boolean; consumed: boolean }>(`SELECT
      has_column_privilege('fixlevelup_runtime','foundation.channel_ui_actions','token','UPDATE') AS token,
      has_column_privilege('fixlevelup_runtime','foundation.channel_ui_actions','consumed_at','UPDATE') AS consumed`);
    expect(ui).toEqual({ token: false, consumed: true });
    const { rows: [permission] } = await fixture.migrator.query<{ any_update: boolean }>(`SELECT
      has_any_column_privilege('fixlevelup_runtime','foundation.channel_permission_events','UPDATE') AS any_update`);
    expect(permission).toEqual({ any_update: false });

    // The 033 table gained exactly `SELECT(action)` and `INSERT(action)`, and `consent_id` is nullable.
    const { rows: [consent] } = await fixture.migrator.query<{
      select_action: boolean; insert_action: boolean; update_action: boolean; consent_nullable: boolean;
    }>(`SELECT
      has_column_privilege('fixlevelup_runtime','foundation.channel_binding_consent_changes','action','SELECT') AS select_action,
      has_column_privilege('fixlevelup_runtime','foundation.channel_binding_consent_changes','action','INSERT') AS insert_action,
      has_column_privilege('fixlevelup_runtime','foundation.channel_binding_consent_changes','action','UPDATE') AS update_action,
      (SELECT NOT attnotnull FROM pg_attribute
        WHERE attrelid='foundation.channel_binding_consent_changes'::regclass AND attname='consent_id'
          AND NOT attisdropped) AS consent_nullable`);
    expect(consent).toEqual({ select_action: true, insert_action: true, update_action: false,
      consent_nullable: true });

    // D114: the two delta columns are INSERT-able per column, and 044 adds NO column SELECT
    // (the table-level SELECT of migration 020 already covers the read path).
    for (const [table, column] of [
      ['public_price_estimate_series', 'fault_id'],
      ['pricing_policy_versions', 'express_threshold_minutes'],
    ] as const) {
      const { rows: [grant] } = await fixture.migrator.query<{ can_insert: boolean; column_select: number }>(`SELECT
        has_column_privilege('fixlevelup_runtime',$1,$2,'INSERT') AS can_insert,
        (SELECT count(*)::int FROM aclexplode(a.attacl) x
          WHERE x.grantee=(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime')
            AND x.privilege_type='SELECT') AS column_select
        FROM pg_attribute a WHERE a.attrelid=$1::regclass AND a.attname=$2 AND NOT a.attisdropped`,
      [`foundation.${table}`, column]);
      expect(grant?.can_insert, `${table}.${column} INSERT`).toBe(true);
      expect(grant?.column_select, `${table}.${column} column-level SELECT`).toBe(0);
    }
  });

  it('applies the D114 delta to the estimate catalog and the policy threshold', async () => {
    const catalog = await fixture.basis(async (client) => {
      const insertPublished = async (kind: 'CATEGORY' | 'FAULT', code: string,
        categoryId: string | null): Promise<string> => {
        const id = randomUUID();
        await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code,category_id)
          VALUES ($1,$2,$3,$4)`, [id, kind, code, categoryId]);
        const versionId = randomUUID();
        await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
          VALUES ($1,$2,1,$3,$4)`, [versionId, id, `Synthetic ${kind}`, fixture.staffId]);
        await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
          [id, versionId]);
        return id;
      };
      const categoryId = await insertPublished('CATEGORY', `d114-cat-${randomUUID().slice(0, 8)}`, null);
      const faultId = await insertPublished('FAULT', `d114-fault-${randomUUID().slice(0, 8)}`, categoryId);
      const otherCategoryId = await insertPublished('CATEGORY', `d114-other-${randomUUID().slice(0, 8)}`, null);
      const otherFaultId = await insertPublished('FAULT', `d114-other-fault-${randomUUID().slice(0, 8)}`,
        otherCategoryId);
      return { categoryId, faultId, otherCategoryId, otherFaultId };
    });

    const insertSeries = async (faultId: string | null, code: string): Promise<string> => {
      const id = randomUUID();
      await fixture.basis((client) => client.query(`INSERT INTO foundation.public_price_estimate_series
        (id,city_id,category_id,code,fault_id) VALUES ($1,$2,$3,$4,$5)`,
      [id, fixture.cityId, catalog.categoryId, code, faultId]));
      return id;
    };
    const seriesId = await insertSeries(catalog.faultId, `d114-series-${randomUUID().slice(0, 8)}`);
    const { rows: [series] } = await fixture.migrator.query<{ fault_id: string; fault_kind: string }>(
      'SELECT fault_id, fault_kind FROM foundation.public_price_estimate_series WHERE id=$1', [seriesId]);
    expect(series).toEqual({ fault_id: catalog.faultId, fault_kind: 'FAULT' });
    // A series without a fault keeps the documented `NULL` fault and the `FAULT` kind default.
    const plainSeries = await insertSeries(null, `d114-plain-${randomUUID().slice(0, 8)}`);
    const { rows: [plain] } = await fixture.migrator.query<{ fault_id: string | null; fault_kind: string }>(
      'SELECT fault_id, fault_kind FROM foundation.public_price_estimate_series WHERE id=$1', [plainSeries]);
    expect(plain).toEqual({ fault_id: null, fault_kind: 'FAULT' });

    // The fault of ANOTHER category is refused by the composite FK (23503), not silently stored.
    expect(await sqlStateOf(() => insertSeries(catalog.otherFaultId, `d114-cross-${randomUUID().slice(0, 8)}`)))
      .toBe('23503');
    // One ACTIVE series per (city, fault); an archived series frees the slot.
    expect(await sqlStateOf(() => insertSeries(catalog.faultId, `d114-dup-${randomUUID().slice(0, 8)}`)))
      .toBe('23505');
    await fixture.basis((client) => client.query(
      'UPDATE foundation.public_price_estimate_series SET archived_at=clock_timestamp() WHERE id=$1', [seriesId]));
    const reissued = await insertSeries(catalog.faultId, `d114-after-archive-${randomUUID().slice(0, 8)}`);
    expect(reissued).toBeTruthy();
    // The fault of a series is immutable (the identity guard compares the whole tuple).
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      'UPDATE foundation.public_price_estimate_series SET fault_id=$2 WHERE id=$1',
      [seriesId, catalog.otherFaultId])))).toBe('23514');

    // An ARCHIVED fault may not publish an estimate (the D114 branch of pricing_guard_publish_basis).
    await fixture.basis((client) => client.query(
      'UPDATE foundation.catalog_directory_entries SET archived_at=clock_timestamp() WHERE id=$1', [catalog.faultId]));
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(`INSERT INTO foundation.public_price_estimates
      (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,title,currency,
        min_minor,max_minor,disclaimer)
      VALUES ($1,$2,$3,$4,1,'review://synthetic/044',$5,date_trunc('milliseconds',clock_timestamp()),
        'D114 estimate','RUB',1000,2000,'Synthetic disclaimer')`,
    [randomUUID(), reissued, fixture.cityId, fixture.cityVersionId, fixture.staffId])))).toBe('23514');

    // The policy threshold defaults to 120 and its CHECK is 15..1440. A version row is
    // immutable after INSERT, so the range is proved by INSERTs and the default by reading it.
    // A city has exactly ONE policy series and its periods must not overlap, so every case gets
    // its own reviewed city: the CHECK under test is the express threshold, not the timeline.
    const newCity = async (): Promise<string> => {
      const cityId = randomUUID();
      const cityVersionId = randomUUID();
      await fixture.basis(async (client) => {
        await client.query('INSERT INTO foundation.service_cities (id,code) VALUES ($1,$2)',
          [cityId, `d114-city-${cityId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.service_city_versions
          (id,city_id,version,display_name,timezone,public_contact,office_hours,reviewed_by)
          VALUES ($1,$2,1,'D114 city','Europe/Moscow','+70000000000',$3::jsonb,$4)`,
        [cityVersionId, cityId, JSON.stringify(Array.from({ length: 7 }, () => [])), fixture.staffId]);
        await client.query(
          "UPDATE foundation.service_cities SET current_version_id=$2,lifecycle='ACTIVE' WHERE id=$1",
          [cityId, cityVersionId]);
      });
      return cityId;
    };
    const insertPolicy = async (express: number | null): Promise<string> => {
      const id = randomUUID();
      const cityId = await newCity();
      const seriesId = randomUUID();
      // A policy version is published together with its period (the `_period_fkey` is deferred
      // but NOT absent) and its boundary must still be in the future at commit.
      const validFrom = new Date(Math.ceil((Date.now() + 3_600_000) / 1000) * 1000).toISOString();
      const cityVersion = (await fixture.migrator.query<{ id: string }>(
        'SELECT current_version_id AS id FROM foundation.service_cities WHERE id=$1', [cityId])).rows[0]?.id;
      if (cityVersion === undefined) { throw new Error('Missing D114 city version'); }
      await fixture.basis(async (client) => {
        await client.query('INSERT INTO foundation.pricing_policy_series (id,city_id) VALUES ($1,$2)',
          [seriesId, cityId]);
        await client.query(`INSERT INTO foundation.pricing_policy_versions
          (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,currency,tax_display,
            rounding_mode,units,max_manual_delta_minor,priority_count,compatibility_count,express_threshold_minutes)
          VALUES ($1,$2,$3,$4,1,'review://synthetic/044',$5,$6,
            'RUB','Synthetic tax','HALF_UP','{"piece":2}'::jsonb,0,0,0,coalesce($7::integer,120))`,
        [id, seriesId, cityId, cityVersion, fixture.staffId, validFrom, express]);
        await client.query(`INSERT INTO foundation.pricing_policy_periods
          (version_id,series_id,city_id,valid_from) VALUES ($1,$2,$3,$4)`,
        [id, seriesId, cityId, validFrom]);
      });
      return id;
    };
    const defaulted = await insertPolicy(null);
    const { rows: [policy] } = await fixture.migrator.query<{ express_threshold_minutes: number }>(
      'SELECT express_threshold_minutes FROM foundation.pricing_policy_versions WHERE id=$1', [defaulted]);
    expect(policy?.express_threshold_minutes).toBe(120);
    expect(await insertPolicy(15)).toBeTruthy();
    expect(await insertPolicy(1440)).toBeTruthy();
    for (const outOfRange of [14, 1441]) {
      expect(await sqlStateOf(() => insertPolicy(outOfRange)), `express ${String(outOfRange)}`).toBe('23514');
    }
  }, 120_000);

  it('implements p07_is_isolated_binding_lineage and rewrites request_effect_guard to use it', async () => {
    const { rows: [guard] } = await fixture.migrator.query<{ body: string; secdef: boolean }>(`SELECT
      pg_get_functiondef('foundation.request_effect_guard()'::regprocedure) AS body, prosecdef AS secdef
      FROM pg_proc WHERE oid='foundation.request_effect_guard()'::regprocedure`);
    if (guard === undefined) { throw new Error('Missing request_effect_guard'); }
    expect(guard.secdef).toBe(false);
    // The three ISOLATED branches of 035 now delegate to the lineage predicate.
    expect((guard.body.match(/foundation\.p07_is_isolated_binding_lineage\(/gu) ?? [])).toHaveLength(3);
    expect(guard.body).not.toMatch(/\b(?:decision|d)\.isolated_binding_id\s*=\s*o\.binding_id/u);

    const { rows: [lineage] } = await fixture.migrator.query<{ volatility: string; strict: boolean; secdef: boolean }>(
      `SELECT provolatile AS volatility, proisstrict AS strict, prosecdef AS secdef
         FROM pg_proc WHERE oid='foundation.p07_is_isolated_binding_lineage(uuid,uuid,uuid,uuid)'::regprocedure`);
    expect(lineage).toEqual({ volatility: 's', strict: false, secdef: false });

    // A real B1 -> B2 chain of one endpoint/identity: the root is reachable from the current
    // binding, an unrelated binding is not.
    const chain = await fixture.basis(async (client) => {
      const { connectionId, endpointId } = await (async () => {
        const connectionId = randomUUID();
        await client.query(`INSERT INTO foundation.channel_connections
          (id,provider,external_connection_id,environment,state) VALUES ($1,'MAX',$2,'SYNTHETIC','ACTIVE')`,
        [connectionId, `lineage-${connectionId.slice(0, 8)}`]);
        await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)',
          [connectionId]);
        const endpointId = randomUUID();
        await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
          VALUES ($1,$2,'lineage-subject','ACTIVE')`, [endpointId, connectionId]);
        return { connectionId, endpointId };
      })();
      const identityId = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [identityId]);
      const rootBinding = randomUUID();
      const currentBinding = randomUUID();
      // One ACTIVE binding per endpoint: the predecessor is revoked BEFORE its successor exists,
      // exactly as the 033 consent-change path does.
      await client.query(`INSERT INTO foundation.endpoint_bindings
        (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
          cross_channel_consent_id)
        VALUES ($1,$2,$3,1,'ACTIVE','CONSENT_REQUIRED',NULL,NULL)`, [rootBinding, endpointId, identityId]);
      await client.query(`UPDATE foundation.endpoint_bindings
        SET state='REVOKED', revoke_reason='CONSENT_CHANGED' WHERE id=$1`, [rootBinding]);
      await client.query(`INSERT INTO foundation.endpoint_bindings
        (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
          cross_channel_consent_id)
        VALUES ($1,$2,$3,2,'ACTIVE','LOCAL_ONLY',NULL,NULL)`, [currentBinding, endpointId, identityId]);
      const consentId = randomUUID();
      await client.query(`INSERT INTO foundation.consent_records
        (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        SELECT $1,$2,v.document_id,v.id,'CROSS_CHANNEL_IDENTITY','GIVEN',v.legal_basis,'CHANNEL',$3
          FROM foundation.legal_document_versions v WHERE v.id=$4`,
      [consentId, endpointId, randomUUID(), crossChannelVersionId]);
      await client.query(`INSERT INTO foundation.channel_binding_consent_changes
        (id,identity_id,endpoint_id,old_binding_id,new_binding_id,consent_id,action)
        VALUES ($1,$2,$3,$4,$5,$6,'GIVEN')`,
      [randomUUID(), identityId, endpointId, rootBinding, currentBinding, consentId]);
      // A second, unrelated endpoint/identity pair must never be reachable.
      const otherEndpointId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
        VALUES ($1,$2,'lineage-other','ACTIVE')`, [otherEndpointId, connectionId]);
      const otherIdentityId = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [otherIdentityId]);
      const otherBindingId = randomUUID();
      await client.query(`INSERT INTO foundation.endpoint_bindings
        (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
          cross_channel_consent_id)
        VALUES ($1,$2,$3,1,'ACTIVE','LOCAL_ONLY',NULL,NULL)`,
      [otherBindingId, otherEndpointId, otherIdentityId]);
      return { endpointId, identityId, rootBinding, currentBinding, otherBindingId };
    });

    const lineageOf = async (root: string, current: string): Promise<boolean> => {
      const { rows: [row] } = await fixture.migrator.query<{ isolated: boolean }>(
        'SELECT foundation.p07_is_isolated_binding_lineage($1,$2,$3,$4) AS isolated',
        [root, current, chain.endpointId, chain.identityId]);
      return row?.isolated === true;
    };
    expect(await lineageOf(chain.rootBinding, chain.currentBinding)).toBe(true);
    expect(await lineageOf(chain.rootBinding, chain.rootBinding)).toBe(true);
    expect(await lineageOf(chain.rootBinding, chain.otherBindingId)).toBe(false);
    // A predecessor revoked for ANOTHER reason is not a consent-changed link, so the chain ends
    // there. A second, otherwise identical chain proves exactly that one difference.
    const foreignChain = await fixture.basis(async (client) => {
      const { endpointId } = await (async () => {
        const connectionId = randomUUID();
        await client.query(`INSERT INTO foundation.channel_connections
          (id,provider,external_connection_id,environment,state) VALUES ($1,'MAX',$2,'SYNTHETIC','ACTIVE')`,
        [connectionId, `lineage-foreign-${connectionId.slice(0, 8)}`]);
        await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)',
          [connectionId]);
        const endpointId = randomUUID();
        await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
          VALUES ($1,$2,'lineage-foreign-subject','ACTIVE')`, [endpointId, connectionId]);
        return { endpointId, connectionId };
      })();
      const identityId = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [identityId]);
      const rootBinding = randomUUID();
      const currentBinding = randomUUID();
      await client.query(`INSERT INTO foundation.endpoint_bindings
        (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
          cross_channel_consent_id)
        VALUES ($1,$2,$3,1,'ACTIVE','CONSENT_REQUIRED',NULL,NULL)`, [rootBinding, endpointId, identityId]);
      await client.query(`UPDATE foundation.endpoint_bindings
        SET state='REVOKED', revoke_reason='LINK_CONFIRMED' WHERE id=$1`, [rootBinding]);
      await client.query(`INSERT INTO foundation.endpoint_bindings
        (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
          cross_channel_consent_id)
        VALUES ($1,$2,$3,2,'ACTIVE','LOCAL_ONLY',NULL,NULL)`, [currentBinding, endpointId, identityId]);
      const consentId = randomUUID();
      await client.query(`INSERT INTO foundation.consent_records
        (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        SELECT $1,$2,v.document_id,v.id,'CROSS_CHANNEL_IDENTITY','GIVEN',v.legal_basis,'CHANNEL',$3
          FROM foundation.legal_document_versions v WHERE v.id=$4`,
      [consentId, endpointId, randomUUID(), crossChannelVersionId]);
      await client.query(`INSERT INTO foundation.channel_binding_consent_changes
        (id,identity_id,endpoint_id,old_binding_id,new_binding_id,consent_id,action)
        VALUES ($1,$2,$3,$4,$5,$6,'GIVEN')`,
      [randomUUID(), identityId, endpointId, rootBinding, currentBinding, consentId]);
      return { endpointId, identityId, rootBinding, currentBinding };
    });
    const foreignLineage = async (root: string, current: string): Promise<boolean> => {
      const { rows: [row] } = await fixture.migrator.query<{ isolated: boolean }>(
        'SELECT foundation.p07_is_isolated_binding_lineage($1,$2,$3,$4) AS isolated',
        [root, current, foreignChain.endpointId, foreignChain.identityId]);
      return row?.isolated === true;
    };
    expect(await foreignLineage(foreignChain.rootBinding, foreignChain.currentBinding)).toBe(false);
  }, 60_000);

  it('purges channel_inbox with the 7/30 day retention contract', async () => {
    const { connectionId } = await seedConnectionAndEndpoint('TG');
    const seed = async (receivedAgo: string): Promise<string> => {
      const id = randomUUID();
      await fixture.basis((client) => client.query(`INSERT INTO foundation.channel_inbox
        (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
          payload_sha256,received_at,state,text_key_id,text_wrapped_dek,text_nonce,text_cipher,text_tag,
          text_aad_context)
        VALUES ($1,$2,'SYNTHETIC','subject-ret','chat-ret',$3,'MESSAGE',$4,$5,
          clock_timestamp()-interval '${receivedAgo}','RECEIVED','kek-2026-01',
          decode(repeat('ab',32),'hex'),decode(repeat('ac',12),'hex'),decode(repeat('ad',8),'hex'),
          decode(repeat('ae',16),'hex'),'p07/channel-inbox/text/v1')`,
      [id, connectionId, `ret-${id.slice(0, 8)}`, `dedupe-ret-${id.slice(0, 8)}`, 'd'.repeat(64)]));
      return id;
    };
    const fresh = await seed('1 hour');
    const stalePii = await seed('8 days');
    const staleMetadata = await seed('31 days');
    // The metadata row is scrubbed first so the 30-day delete may reach it.
    await fixture.basis((client) => client.query(`UPDATE foundation.channel_inbox
      SET text_key_id=NULL,text_wrapped_dek=NULL,text_nonce=NULL,text_cipher=NULL,text_tag=NULL,
          text_aad_context=NULL,pii_scrubbed_at=clock_timestamp()-interval '31 days' WHERE id=$1`,
    [staleMetadata]));

    // Parameter validation: the PII TTL floor is 7 days and the dedupe TTL floor is 30 days.
    for (const [args, label] of [
      ["p_pii_ttl => interval '6 days'", 'pii 6 days'],
      ["p_dedupe_ttl => interval '29 days'", 'dedupe 29 days'],
      ["p_pii_ttl => interval '31 days'", 'pii 31 days'],
    ] as const) {
      expect(await sqlStateOf(() => fixture.migrator.query(
        `SELECT * FROM foundation.channel_inbox_purge_retention(${args})`)), label).toBe('22023');
    }

    const { rows: [purged] } = await fixture.migrator.query<{ scrubbed_count: string; deleted_count: string }>(
      'SELECT scrubbed_count::text, deleted_count::text FROM foundation.channel_inbox_purge_retention()');
    expect(Number(purged?.scrubbed_count)).toBeGreaterThanOrEqual(1);
    expect(Number(purged?.deleted_count)).toBeGreaterThanOrEqual(1);

    const { rows: kept } = await fixture.migrator.query<{
      id: string; state: string; text_key_id: string | null; pii_scrubbed_at: Date | null;
    }>('SELECT id,state,text_key_id,pii_scrubbed_at FROM foundation.channel_inbox WHERE id=ANY($1::uuid[])',
    [[fresh, stalePii, staleMetadata]]);
    const byId = new Map(kept.map((row) => [row.id, row]));
    // A fresh row is untouched: retention is not a licence to scrub the live window.
    expect(byId.get(fresh)).toMatchObject({ state: 'RECEIVED', text_key_id: 'kek-2026-01' });
    // An 8-day-old stuck row loses its PII but keeps its metadata and its state.
    expect(byId.get(stalePii)).toMatchObject({ state: 'RECEIVED', text_key_id: null });
    expect(byId.get(stalePii)?.pii_scrubbed_at).not.toBeNull();
    // A 31-day-old scrubbed row is deleted.
    expect(byId.has(staleMetadata)).toBe(false);
    // The runtime may call the SECURITY DEFINER procedure but holds no DELETE on the table.
    expect(await asRuntime((client) => client.query(
      'SELECT scrubbed_count FROM foundation.channel_inbox_purge_retention()'))).toBeDefined();
    expect(await sqlStateOf(() => asRuntime((client) => client.query(
      'DELETE FROM foundation.channel_inbox WHERE id=$1', [fresh])))).toBe('42501');
  }, 60_000);

  it('skips a builder being renewed while removing other expired builders', async () => {
    const { connectionId } = await seedConnectionAndEndpoint('TG');
    const renewingId = randomUUID();
    const expiredId = randomUUID();
    await fixture.basis((client) => client.query(`INSERT INTO foundation.channel_intake_builder_states
      (id,connection_id,subject,step_code,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,expires_at)
      SELECT id,$3,subject,'CARD_1_APPLIANCE','kek-2026-01',decode(repeat('ab',32),'hex'),
             decode(repeat('ac',12),'hex'),decode(repeat('ad',8),'hex'),decode(repeat('ae',16),'hex'),
             'p07/channel-builder/v1',clock_timestamp()-interval '1 hour'
        FROM (VALUES ($1::uuid,'renewing'),($2::uuid,'expired')) AS states(id,subject)`,
    [renewingId, expiredId, connectionId]));

    await asRuntime(async (writer) => {
      await writer.query(`UPDATE foundation.channel_intake_builder_states
        SET expires_at=clock_timestamp()+interval '1 hour',state_version=state_version+1
        WHERE id=$1`, [renewingId]);
      await asRuntime(async (retention) => {
        await retention.query("SET LOCAL statement_timeout = '2s'");
        await retention.query('SELECT * FROM foundation.channel_inbox_purge_retention()');
      });
    });

    const { rows } = await fixture.migrator.query<{ id: string }>(
      'SELECT id FROM foundation.channel_intake_builder_states WHERE connection_id=$1', [connectionId],
    );
    expect(rows).toEqual([{ id: renewingId }]);
  });

  it('answers the city fault catalogue used by GET /api/v1/pricing/cities/{cityId}/faults', async () => {
    const catalog = await fixture.basis(async (client) => {
      const categoryId = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
        VALUES ($1,'CATEGORY',$2)`, [categoryId, `route-cat-${categoryId.slice(0, 8)}`]);
      const categoryVersionId = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
        VALUES ($1,$2,1,'Route category',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
      await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
        [categoryId, categoryVersionId]);
      const faultId = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code,category_id)
        VALUES ($1,'FAULT',$2,$3)`, [faultId, `route-fault-${faultId.slice(0, 8)}`, categoryId]);
      const faultVersionId = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
        VALUES ($1,$2,1,'Route fault',$3)`, [faultVersionId, faultId, fixture.staffId]);
      await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
        [faultId, faultVersionId]);
      return { categoryId, faultId };
    });
    const result = await asRuntime((client) =>
      readManagement(client, 'cityFaults', { cityId: fixture.cityId }, '', null));
    const items = (result as { items?: readonly { id: string; code: string; name: string; categoryId: string }[] })
      .items ?? [];
    const found = items.find((item) => item.id === catalog.faultId);
    expect(found).toEqual({
      id: catalog.faultId,
      code: `route-fault-${catalog.faultId.slice(0, 8)}`,
      name: 'Route fault',
      categoryId: catalog.categoryId,
    });
    // The DTO is the documented `{ id, code, name, categoryId }` shape, nothing more.
    expect(Object.keys(found ?? {}).sort()).toEqual(['categoryId', 'code', 'id', 'name']);
  });

  it('upgrades a populated 043 schema: backfills action, defaults the D114 columns, keeps rows', async () => {
    const upgrade: P07UpgradeFixture = await startP07Upgrade(MIGRATION_044);
    try {
      const { rows: [before] } = await upgrade.migrator.query<{
        action: number; fault_id: number; express: number; inbox: string | null;
      }>(`SELECT
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema='foundation' AND table_name='channel_binding_consent_changes' AND column_name='action') AS action,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema='foundation' AND table_name='public_price_estimate_series' AND column_name='fault_id') AS fault_id,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema='foundation' AND table_name='pricing_policy_versions'
            AND column_name='express_threshold_minutes') AS express,
        to_regclass('foundation.channel_inbox')::text AS inbox`);
      expect(before).toEqual({ action: 0, fault_id: 0, express: 0, inbox: null });
      expect(await p044Columns(upgrade.migrator)).toEqual({
        estimateFaultId: false, policyExpressThresholdMinutes: false,
      });

      // Rows written on the 043 schema: a 033 consent-change link and one policy version.
      const staffId = (await bootstrapFirstAdmin(upgrade.migrator, {
        login: `p07-044-upgrade-${randomUUID().slice(0, 8)}`,
        password: `Synthetic-P07-044-${randomUUID().slice(0, 8)}!`,
      })).staffId;
      const seeded = await (async () => {
        const client = await upgrade.migrator.connect();
        try {
          await client.query('BEGIN');
          // GEO/CFG writes require the unified writer fence on the SAME backend (022).
          await client.query('SELECT pg_advisory_xact_lock(734305,1)');
          const cityId = randomUUID();
          const cityVersionId = randomUUID();
          await client.query('INSERT INTO foundation.service_cities (id,code) VALUES ($1,$2)',
            [cityId, `p044-city-${cityId.slice(0, 8)}`]);
          await client.query(`INSERT INTO foundation.service_city_versions
            (id,city_id,version,display_name,timezone,public_contact,office_hours,reviewed_by)
            VALUES ($1,$2,1,'Synthetic 044 upgrade city','Europe/Moscow','+70000000000',$3::jsonb,$4)`,
          [cityVersionId, cityId, JSON.stringify(Array.from({ length: 7 }, () => [])), staffId]);
          await client.query(
            "UPDATE foundation.service_cities SET current_version_id=$2,lifecycle='ACTIVE' WHERE id=$1",
            [cityId, cityVersionId]);

          const connectionId = randomUUID();
          await client.query(`INSERT INTO foundation.channel_connections
            (id,provider,external_connection_id,environment,state) VALUES ($1,'MAX',$2,'SYNTHETIC','ACTIVE')`,
          [connectionId, `upgrade-044-${connectionId.slice(0, 8)}`]);
          await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)',
            [connectionId]);
          const endpointId = randomUUID();
          await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
            VALUES ($1,$2,'upgrade-subject','ACTIVE')`, [endpointId, connectionId]);
          const identityId = randomUUID();
          await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [identityId]);
          const oldBinding = randomUUID();
          const newBinding = randomUUID();
          // One ACTIVE binding per endpoint: the predecessor is revoked before its successor.
          await client.query(`INSERT INTO foundation.endpoint_bindings
            (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
              cross_channel_consent_id)
            VALUES ($1,$2,$3,1,'ACTIVE','CONSENT_REQUIRED',NULL,NULL)`, [oldBinding, endpointId, identityId]);
          await client.query(`UPDATE foundation.endpoint_bindings
            SET state='REVOKED', revoke_reason='CONSENT_CHANGED' WHERE id=$1`, [oldBinding]);
          await client.query(`INSERT INTO foundation.endpoint_bindings
            (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,
              cross_channel_consent_id)
            VALUES ($1,$2,$3,2,'ACTIVE','LOCAL_ONLY',NULL,NULL)`, [newBinding, endpointId, identityId]);
          const documentId = randomUUID();
          const documentVersionId = randomUUID();
          await client.query(`INSERT INTO foundation.legal_documents (id,purpose,kind)
            VALUES ($1,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM')`, [documentId]);
          await client.query(`INSERT INTO foundation.legal_document_versions
            (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
            VALUES ($1,$2,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM',1,'Upgrade consent',$3,
              encode(sha256(convert_to($3,'UTF8')),'hex'),'upgrade basis','synthetic:p07-044-upgrade',$4)`,
          [documentVersionId, documentId, 'Synthetic upgrade consent text.', staffId]);
          await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1',
            [documentId, documentVersionId]);
          const consentId = randomUUID();
          await client.query(`INSERT INTO foundation.consent_records
            (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
            SELECT $1,$2,v.document_id,v.id,'CROSS_CHANNEL_IDENTITY','GIVEN',v.legal_basis,'CHANNEL',$3
              FROM foundation.legal_document_versions v WHERE v.id=$4`,
          [consentId, endpointId, randomUUID(), documentVersionId]);
          const changeId = randomUUID();
          await client.query(`INSERT INTO foundation.channel_binding_consent_changes
            (id,identity_id,endpoint_id,old_binding_id,new_binding_id,consent_id)
            VALUES ($1,$2,$3,$4,$5,$6)`, [changeId, identityId, endpointId, oldBinding, newBinding, consentId]);
          const policySeriesId = randomUUID();
          await client.query('INSERT INTO foundation.pricing_policy_series (id,city_id) VALUES ($1,$2)',
            [policySeriesId, cityId]);
          const policyVersionId = randomUUID();
          const policyValidFrom = new Date(Math.ceil((Date.now() + 3_600_000) / 1000) * 1000).toISOString();
          await client.query(`INSERT INTO foundation.pricing_policy_versions
            (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,currency,tax_display,
              rounding_mode,units,max_manual_delta_minor,priority_count,compatibility_count)
            VALUES ($1,$2,$3,$4,1,'review://synthetic/044-upgrade',$5,$6,'RUB','Synthetic tax','HALF_UP',
              '{"piece":2}'::jsonb,0,0,0)`,
          [policyVersionId, policySeriesId, cityId, cityVersionId, staffId, policyValidFrom]);
          await client.query(`INSERT INTO foundation.pricing_policy_periods
            (version_id,series_id,city_id,valid_from) VALUES ($1,$2,$3,$4)`,
          [policyVersionId, policySeriesId, cityId, policyValidFrom]);
          await client.query('COMMIT');
          return { changeId };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally { client.release(); }
      })();

      const applied = await upgrade.continueChain();
      expect(applied).toEqual([
        MIGRATION_044,
        '20261209000100_staff_pwa_core',
        P07_HEAD,
      ]);
      expect(await p044Columns(upgrade.migrator)).toEqual({
        estimateFaultId: true, policyExpressThresholdMinutes: true,
      });

      // The 033 row was backfilled from its `consent_records.action`.
      const { rows: [after] } = await upgrade.migrator.query<{ action: string }>(
        'SELECT action FROM foundation.channel_binding_consent_changes WHERE id=$1', [seeded.changeId]);
      expect(after?.action).toBe('GIVEN');
      // The D114 defaults are applied to the rows that already existed on the upgraded schema.
      const { rows: [defaulted] } = await upgrade.migrator.query<{ express: number; kind_default: string | null }>(`SELECT
        (SELECT express_threshold_minutes FROM foundation.pricing_policy_versions LIMIT 1) AS express,
        (SELECT pg_get_expr(d.adbin,d.adrelid) FROM pg_attrdef d
           JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
          WHERE a.attrelid='foundation.public_price_estimate_series'::regclass AND a.attname='fault_kind') AS kind_default`);
      expect(defaulted?.express).toBe(120);
      expect(defaulted?.kind_default).toContain('FAULT');
      expect(await sqlStateOf(() => upgrade.migrator.query(
        'UPDATE foundation.pricing_policy_versions SET express_threshold_minutes=5'))).toBe('23514');

      // The isolated-lineage rewrite really happened on the upgraded schema.
      const { rows: [guard] } = await upgrade.migrator.query<{ body: string }>(
        "SELECT pg_get_functiondef('foundation.request_effect_guard()'::regprocedure) AS body");
      expect((guard?.body.match(/foundation\.p07_is_isolated_binding_lineage\(/gu) ?? [])).toHaveLength(3);
    } finally { await upgrade.close(); }
  }, 240_000);

  it('keeps the pre-044 fallback honest on S0 (001..021) and S3 (001..024)', async () => {
    // S0 (001..021) predates even the P05 intake tables, so it is provisioned as a capped chain
    // without the P07 basis: the question here is only whether 044 is genuinely absent.
    const s0 = await startP07Upgrade('20261123000100_request_intake_foundation');
    try {
      const { rows: [probe] } = await s0.migrator.query<{
        tables: number; functions: number; action: number; fault_id: number; express: number;
      }>(`SELECT
        (SELECT count(*)::int FROM pg_class WHERE relnamespace='foundation'::regnamespace
          AND relname=ANY($1::text[])) AS tables,
        (SELECT count(*)::int FROM pg_proc WHERE pronamespace='foundation'::regnamespace
          AND proname=ANY($2::text[])) AS functions,
        (SELECT count(*)::int FROM pg_attribute
          WHERE attrelid=to_regclass('foundation.channel_binding_consent_changes')
            AND attname='action' AND NOT attisdropped) AS action,
        (SELECT count(*)::int FROM pg_attribute
          WHERE attrelid=to_regclass('foundation.public_price_estimate_series')
            AND attname='fault_id' AND NOT attisdropped) AS fault_id,
        (SELECT count(*)::int FROM pg_attribute
          WHERE attrelid=to_regclass('foundation.pricing_policy_versions')
            AND attname='express_threshold_minutes' AND NOT attisdropped) AS express`,
      [TABLES, FUNCTIONS]);
      expect(probe).toEqual({ tables: 0, functions: 0, action: 0, fault_id: 0, express: 0 });
      expect(await p044Columns(s0.migrator)).toEqual({
        estimateFaultId: false, policyExpressThresholdMinutes: false });
    } finally { await s0.close(); }

    // S3 (001..024) is the reviewed P05 snapshot: P04 tables exist, the 044 columns do not, and
    // the documented fallbacks (`faultId = NULL`, `expressThresholdMinutes = 120`) are the DTOs
    // the runtime actually serves through the catalog-management reads.
    const s3 = await startP07Database({ stopBefore: '20261201000100_p07_channel_identity' });
    try {
      expect(await s3.asRuntime((client) => p044Columns(client))).toEqual({
        estimateFaultId: false, policyExpressThresholdMinutes: false });
      const seeded = await seedS3Pricing(s3);
      const estimate = await s3.asRuntime((client) => readManagement(client, 'estimateGet',
        { cityId: s3.cityId, estimateId: seeded.seriesId }, '', null)) as Record<string, unknown>;
      expect(estimate['faultId']).toBeNull();
      expect(estimate['faultLabel']).toBeNull();
      const policy = await s3.asRuntime((client) => readManagement(client, 'policyGet',
        { cityId: s3.cityId, versionId: seeded.policyVersionId }, '', null)) as Record<string, unknown>;
      expect(policy['expressThresholdMinutes']).toBe(120);
      const source = createPgEstimatePreviewSource(s3.runtime);
      const active = await source.load({ cityId: s3.cityId, categoryId: seeded.categoryId, now: seeded.start });
      expect(active.estimates).toHaveLength(1);
      expect(active.estimates[0]?.faultId).toBeNull();
      expect(active.policy?.expressThresholdMinutes).toBeNull();
      expect(active.rules.map((rule) => rule.kind)).toEqual(['EXPRESS']);
      const closed = await source.load({ cityId: s3.cityId, categoryId: seeded.categoryId, now: seeded.close });
      expect(closed.estimates).toEqual([]);
      expect(closed.policy).toBeNull();
      expect(closed.rules).toEqual([]);
    } finally { await s3.close(); }
  }, 120_000);
});

/**
 * The D114 fallback basis on the S3 (`001..024`) snapshot: one published category, one
 * estimate series with a single published version and its period, and one policy version.
 * The rows are written by the migration owner exactly as the reviewed P04 path writes them,
 * so the read under test is the real one and not a stub.
 */
async function seedS3Pricing(fixture: P07Fixture): Promise<{
  readonly seriesId: string; readonly policyVersionId: string; readonly categoryId: string;
  readonly start: Date; readonly close: Date;
}> {
  const seeded = await fixture.basis(async (client) => {
    const categoryId = randomUUID();
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
      VALUES ($1,'CATEGORY',$2)`, [categoryId, `s3-cat-${categoryId.slice(0, 8)}`]);
    const categoryVersionId = randomUUID();
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
      VALUES ($1,$2,1,'S3 fallback category',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [categoryId, categoryVersionId]);

    const { rows } = await client.query<{ start: Date }>(
      "SELECT date_trunc('milliseconds',clock_timestamp()) + interval '3 seconds' AS start",
    );
    const start = rows[0]?.start;
    if (start === undefined) { throw new Error('Missing publishing boundary'); }
    const close = new Date(start.getTime() + 3_600_000);
    const validFrom = start.toISOString();
    const seriesId = randomUUID();
    await client.query(`INSERT INTO foundation.public_price_estimate_series (id,city_id,category_id,code)
      VALUES ($1,$2,$3,$4)`, [seriesId, fixture.cityId, categoryId, `s3-series-${seriesId.slice(0, 8)}`]);
    const estimateId = randomUUID();
    await client.query(`INSERT INTO foundation.public_price_estimates
      (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,title,currency,
        min_minor,max_minor,disclaimer)
      VALUES ($1,$2,$3,$4,1,'review://synthetic/s3-fallback',$5,$6,'S3 fallback estimate','RUB',
        1000,2000,'Synthetic disclaimer')`,
    [estimateId, seriesId, fixture.cityId, fixture.cityVersionId, fixture.staffId, validFrom]);
    await client.query(`INSERT INTO foundation.public_price_estimate_periods
      (version_id,series_id,city_id,valid_from) VALUES ($1,$2,$3,$4)`,
    [estimateId, seriesId, fixture.cityId, validFrom]);

    const policySeriesId = randomUUID();
    await client.query('INSERT INTO foundation.pricing_policy_series (id,city_id) VALUES ($1,$2)',
      [policySeriesId, fixture.cityId]);
    const policyVersionId = randomUUID();
    await client.query(`INSERT INTO foundation.pricing_policy_versions
      (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,currency,tax_display,
        rounding_mode,units,max_manual_delta_minor,priority_count,compatibility_count)
      VALUES ($1,$2,$3,$4,1,'review://synthetic/s3-fallback',$5,$6,'RUB','Synthetic tax','HALF_UP',
        '{"piece":2}'::jsonb,0,0,0)`,
    [policyVersionId, policySeriesId, fixture.cityId, fixture.cityVersionId, fixture.staffId, validFrom]);
    await client.query(`INSERT INTO foundation.pricing_policy_periods
      (version_id,series_id,city_id,valid_from) VALUES ($1,$2,$3,$4)`,
    [policyVersionId, policySeriesId, fixture.cityId, validFrom]);
    const ruleId = randomUUID();
    const ruleSeriesId = randomUUID();
    const ruleVersionId = randomUUID();
    await client.query("INSERT INTO foundation.price_rules (id,code,kind) VALUES ($1,$2,'EXPRESS')",
      [ruleId, `s3-express-${ruleId.slice(0, 8)}`]);
    await client.query('INSERT INTO foundation.price_rule_series (id,city_id,rule_id) VALUES ($1,$2,$3)',
      [ruleSeriesId, fixture.cityId, ruleId]);
    await client.query(`INSERT INTO foundation.price_rule_versions
      (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,rule_id,kind,title,
        method,base,currency,fixed_minor,scope_count)
      VALUES ($1,$2,$3,$4,1,'review://synthetic/s3-fallback',$5,$6,$7,'EXPRESS','Express fixture',
        'FIXED','ORDER_BASE','RUB',100,0)`,
    [ruleVersionId, ruleSeriesId, fixture.cityId, fixture.cityVersionId, fixture.staffId, validFrom, ruleId]);
    await client.query(`INSERT INTO foundation.price_rule_periods
      (version_id,series_id,city_id,valid_from) VALUES ($1,$2,$3,$4)`,
    [ruleVersionId, ruleSeriesId, fixture.cityId, validFrom]);

    return { seriesId, estimateId, policyVersionId, ruleVersionId, categoryId, start, close };
  });
  // P04 permits closure only once the published window is effective. Wait
  // against the same database clock that enforces the publishing boundary.
  await fixture.migrator.query(
    'SELECT pg_sleep(greatest(0,extract(epoch FROM ($1::timestamptz - clock_timestamp()))))', [seeded.start],
  );
  await fixture.basis(async (client) => {
    await client.query('UPDATE foundation.public_price_estimate_periods SET closed_effective_until=$2 WHERE version_id=$1',
      [seeded.estimateId, seeded.close]);
    await client.query('UPDATE foundation.pricing_policy_periods SET closed_effective_until=$2 WHERE version_id=$1',
      [seeded.policyVersionId, seeded.close]);
    await client.query('UPDATE foundation.price_rule_periods SET closed_effective_until=$2 WHERE version_id=$1',
      [seeded.ruleVersionId, seeded.close]);
  });
  return seeded;
}
