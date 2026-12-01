import { randomBytes, randomUUID } from 'node:crypto';
import { proveRbacCutover, proveRbacInvariants, proveEighthUpgrade, proveRejectedUpgrade, syntheticVerifier } from './test-rbac-migration.mjs';
import { cityChecks, proveCityUpgrade } from './test-city-migration.mjs';
import { geoAccessChecks, proveGeoAccessUpgrade, proveGeoAccessGrants } from './test-geo-access-migration.mjs';
import { settingsChecks, proveSettingsUpgrade, proveSettingsGrants, proveSettingsRuntimeDenials } from './test-settings-migration.mjs';
import { fileReservationChecks, proveFileReservationsGrants, proveFileReservationsUpgrade, seedFileReservationFixtures } from './test-file-reservations-migration.mjs';
import { fileUploadChecks, proveFileUploadGrants, proveFileUploadUpgrade } from './test-file-upload-migration.mjs';
import { fileProcessingChecks, proveFileProcessingUpgrade } from './test-file-processing-migration.mjs';
import { filePrivacyChecks, proveFilePrivacyRuntime, proveFilePrivacyUpgrade } from './test-file-privacy-migration.mjs';
import { settingsManagementChecks, settingsManagementCodes, proveSettingsManagementUpgrade, proveSettingsManagementCollision,
  proveSettingsManagementRuntime, prepareSettingsManagementFounder } from './test-settings-management-migration.mjs';
import { areaChecks, proveAreaUpgrade } from './test-area-migration.mjs';
import { catalogFixedPriceChecks, proveCatalogMigrationUpgrade, proveCatalogMigrationAcl,
  proveCatalogMigrationRejections } from './test-catalog-fixed-prices-migration.mjs';
import { pricingChecks, provePricingMigrationUpgrade, provePricingFresh } from './test-pricing-rules-ranges-migration.mjs';
import { catalogManagementChecks, catalogManagementCodes, proveCatalogManagementUpgrade, proveCatalogManagementFresh,
  proveCatalogManagementIssuer, proveCatalogManagementCollision } from './test-catalog-management-migration.mjs';
import { requestIntakeChecks, proveRequestIntakeUpgrade } from './test-request-intake-migration.mjs';
import { formSessionChecks, formSessionMigration, proveFormSessionGrants, proveFormSessionUpgrade } from './test-form-session-migration.mjs';
import { requestEffectsChecks, requestEffectsCodes, requestEffectsMigration, proveRequestEffectsUpgrade } from './test-request-effects-migration.mjs';
import { mkdirSync, cpSync } from 'node:fs';
import { resolve } from 'node:path';
import { admin, credentials, connection, prepareDatabase, runPrisma, root,
  assertReviewedProfile, syntheticMode, testDatabaseName } from './migration-local.mjs';

function assert(condition, label) { if (!condition) { throw new Error(label); } }
function command(args, database, expected = 0, shadow, history) {
  const result = runPrisma(args, database, shadow, history);
  if (result.status !== expected) { process.stdout.write(result.output); throw new Error(`Prisma command expected ${String(expected)}, got ${String(result.status)}`); }
  return result.output;
}
async function denied(client, sql) {
  try { await client.query(sql); }
  catch (error) { assert(error.code === '42501', `Expected insufficient_privilege, got ${error.code}`); return; }
  throw new Error('Runtime privilege unexpectedly allowed');
}
let checkDenials = 0;
async function checkViolation(client, sql, values = []) {
  try { await client.query(sql, values); }
  catch (error) { assert(error.code === '23514', `Expected custom CHECK violation, got ${error.code}`); checkDenials += 1; return; }
  throw new Error('Invalid CHECK input accepted');
}
let uniqueViolations = 0;
async function uniqueViolation(client, sql, values = []) {
  try { await client.query(sql, values); }
  catch (error) { assert(error.code === '23505', `Expected unique_violation, got ${error.code}`); uniqueViolations += 1; return; }
  throw new Error('Duplicate row accepted');
}
const p04CatalogMigration = '20261122000500_catalog_fixed_prices';
const p03Migrations = [
  'technical_audit_outbox', 'technical_outbox_attempts', 'technical_outbox_leases', 'staff_identity',
  'web_auth', 'authorization', 'staff_telegram_auth', 'staff_deactivation_grant', 'rbac',
].map((name, index) => `20261120${String(index + 1).padStart(4, '0')}00_${name}`)
  .concat('20261121000100_city_foundation', '20261121000200_service_areas', '20261121000300_geography_access',
    '20261121000400_settings_legal_references', '20261121000500_file_upload_reservations',
    '20261122000100_file_upload_attempts', '20261122000200_file_processing_access',
    '20261122000300_file_privacy_deletion', '20261122000400_settings_management');
const catalogHistoryNames = [...p03Migrations, p04CatalogMigration];
const pricingHistoryNames = [...catalogHistoryNames, '20261122000600_pricing_rules_ranges'];
const catalogManagementNames = [...pricingHistoryNames, '20261122000700_catalog_management'];
// Frozen P05 history through 024. P07 (025+) owns separate migration, restore
// and runtime proofs; later migrations must not alter historical P05 assertions.
const migrations = [...catalogManagementNames, '20261123000100_request_intake_foundation', formSessionMigration,
  requestEffectsMigration];
const expectedChecks = [
  ...cityChecks,
  ...areaChecks, ...geoAccessChecks, ...settingsChecks, ...fileReservationChecks, ...fileUploadChecks, ...fileProcessingChecks, ...filePrivacyChecks,
  ...settingsManagementChecks, ...catalogFixedPriceChecks, ...pricingChecks, ...catalogManagementChecks, ...requestIntakeChecks,
  ...formSessionChecks,
  // P05-03/P05-04 (024) is its own cap: the 30 new CHECKs are listed separately
  // from the historical P05-01/P05-02 numbers above.
  ...requestEffectsChecks,
  'audit_logs_operation_check', 'outbox_events_status_check', 'outbox_events_type_check', 'outbox_events_attempt_count_check',
  'outbox_events_lease_generation_check', 'outbox_events_lease_pair_check', 'outbox_events_lease_pending_check', 'outbox_events_last_error_code_check',
  'staff_role_check', 'staff_employment_state_check', 'staff_auth_version_check', 'staff_profile_version_check', 'staff_display_name_check',
  'permissions_metadata_check', 'permissions_protected_active_check', 'roles_metadata_check', 'roles_identity_check',
  'role_permissions_scope_check', 'staff_role_assignments_period_check', 'staff_role_assignments_actor_check',
  'staff_web_credentials_supported_check', 'staff_web_credentials_login_check', 'staff_web_credentials_password_hash_check', 'staff_bootstrap_marker_singleton_check',
  'user_permissions_capability_check', 'user_permissions_scope_check', 'user_permissions_validity_check', 'user_permissions_revoked_at_check',
  'staff_telegram_links_telegram_user_id_check', 'staff_telegram_links_username_check', 'staff_telegram_links_revoked_at_check',
  'web_sessions_token_hash_check', 'web_sessions_auth_version_check', 'web_sessions_expiry_check', 'web_sessions_revoked_at_check',
  'web_sessions_channel_check', 'web_sessions_initdata_digest_check', 'web_sessions_channel_pair_check', 'web_sessions_initdata_exchanged_at_check',
  'web_auth_throttles_key_hash_check', 'web_auth_attempts_expiry_check', 'web_auth_attempts_completion_check',
];
const client = await admin();
const passwords = credentials();
const suffix = randomBytes(6).toString('hex');
// The legacy SQL proofs require these exact random disposable prefixes. Lab
// isolation is asserted independently (cluster, endpoint, role, run binding).
const fresh = testDatabaseName('fresh', suffix);
const upgrade = testDatabaseName('upgrade', suffix);
const upgradeSecond = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const upgradeThird = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const upgradeFourth = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const upgradeFifth = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const upgradeEighth = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const upgradeSeventeenth = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const collisionSeventeenth = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
// A database capped at exactly 012: the 012 runtime ACL proof must not run on the
// final fresh database once 013 exists, because 013 deliberately extends the
// business_settings_versions read/write surface.
const upgradeTwelfth = testDatabaseName('upgrade', randomBytes(6).toString('hex'));
const shadow = testDatabaseName('shadow', suffix);
const historyRoot = resolve(root, `node_modules/.cache/p017a-${suffix}`);
const firstHistory = resolve(historyRoot, 'first/migrations');
const secondHistory = resolve(historyRoot, 'second/migrations');
const thirdHistory = resolve(historyRoot, 'third/migrations');
const fourthHistory = resolve(historyRoot, 'fourth/migrations');
const eighthHistory = resolve(historyRoot, 'eighth/migrations');
const ninthHistory = resolve(historyRoot, 'ninth/migrations');
const tenthHistory = resolve(historyRoot, 'tenth/migrations');
const eleventhHistory = resolve(historyRoot, 'eleventh/migrations');
const twelfthHistory = resolve(historyRoot, 'twelfth/migrations');
const thirteenthHistory = resolve(historyRoot, 'thirteenth/migrations');
// A database capped at exactly 014: the 014 proof must compare its own capped chain, and
// the live Prisma schema is compared by the final fresh/upgrade proofs below.
const fourteenthHistory = resolve(historyRoot, 'fourteenth/migrations');
const fifteenthHistory = resolve(historyRoot, 'fifteenth/migrations');
const sixteenthHistory = resolve(historyRoot, 'sixteenth/migrations');
const seventeenthHistory = resolve(historyRoot, 'seventeenth/migrations');
const eighteenthHistory = resolve(historyRoot, 'eighteenth/migrations');
const nineteenthHistory = resolve(historyRoot, 'nineteenth/migrations');
const twentiethHistory = resolve(historyRoot, 'twentieth/migrations');
// 021's proof anchor: capped at exactly catalog_management so the 022 slice
// cannot silently enter the P04 comparison.
const twentyFirstHistory = resolve(historyRoot, 'twentyfirst/migrations');
const twentySecondHistory = resolve(historyRoot, 'twentysecond/migrations');
const twentyThirdHistory = resolve(historyRoot, 'twentythird/migrations');
const twentyFourthHistory = resolve(historyRoot, 'twentyfourth/migrations');
const fifthHistory = resolve(historyRoot, 'fifth/migrations');
function deployP05(database) {
  return command(['migrate', 'deploy'], database, 0, undefined, twentyFourthHistory);
}

try {
  for (const database of [fresh, upgrade, upgradeSecond, upgradeThird, upgradeFourth, upgradeFifth, upgradeEighth, upgradeTwelfth, upgradeSeventeenth, collisionSeventeenth, shadow]) { await prepareDatabase(client, database, true); }
  console.log(`Isolated test databases: ${fresh}, ${upgrade}, ${upgradeSecond}, ${upgradeThird}, ${upgradeFourth}, ${upgradeFifth}, ${upgradeEighth}, ${upgradeTwelfth}, ${upgradeSeventeenth}, ${collisionSeventeenth}, ${shadow}`);
  for (const [history, names] of [[firstHistory, migrations.slice(0, 1)], [secondHistory, migrations.slice(0, 2)], [thirdHistory, migrations.slice(0, 3)], [fourthHistory, migrations.slice(0, 4)], [fifthHistory, migrations.slice(0, 5)], [eighthHistory, migrations.slice(0,8)], [ninthHistory, migrations.slice(0,9)], [tenthHistory, migrations.slice(0,10)], [eleventhHistory, migrations.slice(0,11)],
    [twelfthHistory, migrations.slice(0,12)], [thirteenthHistory, migrations.slice(0,13)], [fourteenthHistory, migrations.slice(0,14)],
    [fifteenthHistory, migrations.slice(0,15)], [sixteenthHistory, migrations.slice(0,16)], [seventeenthHistory, migrations.slice(0,17)],
    [eighteenthHistory, p03Migrations], [nineteenthHistory, catalogHistoryNames], [twentiethHistory, pricingHistoryNames],
    [twentyFirstHistory, catalogManagementNames], [twentySecondHistory, migrations.slice(0,22)],
  [twentyThirdHistory, migrations.slice(0,23)], [twentyFourthHistory, migrations]]) {
    mkdirSync(history, { recursive: true });
    cpSync(resolve(root, 'prisma/migrations/migration_lock.toml'), resolve(history, 'migration_lock.toml'));
    for (const name of names) { cpSync(resolve(root, 'prisma/migrations', name), resolve(history, name), { recursive: true }); }
  }
  command(['migrate','deploy'], upgradeEighth, 0, undefined, eighthHistory);
  const eighthReader = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgradeEighth);
  await eighthReader.connect();
  try {
    await proveRejectedUpgrade(eighthReader);
    await proveEighthUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, ninthHistory));
    // The city proof must run on exactly 010 (including its replay) before 011 exists,
    // so its same-city FK, immutable history and replay evidence stay untouched by P03-02.
    await proveCityUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, tenthHistory));
    // 011 likewise deploys and replays through its own capped history, so a later
    // migration 012 cannot silently enter the P03-02 proof.
    await proveAreaUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, eleventhHistory));
    await proveGeoAccessUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, twelfthHistory));
    // 013 must also deploy and replay through its own capped history, so the P03-03 proof
    // is anchored at exactly 012 and can never silently absorb a later migration.
    // 013 is proven on a database capped at exactly 013: its drift check must compare the
    // capped 013 migration directory, never the live repo migrations/schema, because a
    // later migration would otherwise look like 013 drift.
    await proveSettingsUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, thirteenthHistory),
      (expected) => {
        command(['migrate', 'diff', '--from-migrations', thirteenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow);
      });
    // 014 deploys and replays through its own capped history as well, so its proof is
    // anchored at exactly 014 and its drift check can never absorb a later migration.
    await proveFileReservationsUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, fourteenthHistory),
      (expected) => {
        command(['migrate', 'diff', '--from-migrations', fourteenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow);
      });
    // Historical proofs use their own SQL caps; only the final proof compares live Prisma.
    await proveFileUploadUpgrade(eighthReader, () => command(['migrate','deploy'], upgradeEighth, 0, undefined, fifteenthHistory),
      (expected) => command(['migrate', 'diff', '--from-migrations', fifteenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow),
      () => {});
    const eighthRuntime = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, upgradeEighth);
    await eighthRuntime.connect();
    try {
      await proveFileProcessingUpgrade(eighthReader, eighthRuntime,
        () => command(['migrate', 'deploy'], upgradeEighth, 0, undefined, sixteenthHistory),
        (expected) => command(['migrate', 'diff', '--from-migrations', sixteenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow),
        () => {});
    } finally { await eighthRuntime.end(); }
    await proveFilePrivacyUpgrade(eighthReader,
      () => command(['migrate', 'deploy'], upgradeEighth, 0, undefined, seventeenthHistory),
      (expected) => command(['migrate', 'diff', '--from-migrations', seventeenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow),
      () => {}); // The live Prisma schema now describes 018, never the capped 017 fixture.
    await proveSettingsManagementUpgrade(eighthReader,
      () => command(['migrate', 'deploy'], upgradeEighth, 0, undefined, eighteenthHistory),
      (expected) => command(['migrate', 'diff', '--from-migrations', eighteenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow),
      undefined, p03Migrations, undefined, true);
    // Prove 019 on its capped chain, then use its real runtime catalog writes as populated 020 upgrade data.
    await proveCatalogMigrationUpgrade(eighthReader, p04CatalogMigration, p03Migrations.length,
      () => command(['migrate', 'deploy'], upgradeEighth, 0, undefined, nineteenthHistory));
    command(['migrate', 'diff', '--from-migrations', nineteenthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, 0, shadow);
    const catalogRuntime = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, upgradeEighth);
    await catalogRuntime.connect();
    try {
      const reviewer = await eighthReader.query('SELECT id FROM foundation.staff ORDER BY id LIMIT 1');
      assert(reviewer.rowCount === 1, 'Missing populated 019 reviewer');
      await proveCatalogMigrationAcl(catalogRuntime, 'upgrade');
      const fixtures = await proveCatalogMigrationRejections(eighthReader, catalogRuntime, reviewer.rows[0].id, 'upgrade');
      await provePricingMigrationUpgrade(eighthReader, pricingHistoryNames,
        () => command(['migrate', 'deploy'], upgradeEighth, 0, undefined, twentiethHistory),
        expected => command(['migrate', 'diff', '--from-migrations', twentiethHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow));
      await provePricingFresh(eighthReader, catalogRuntime, reviewer.rows[0].id, fixtures, 'upgrade');
      await proveCatalogManagementCollision(eighthReader);
      await proveCatalogManagementUpgrade(eighthReader, catalogManagementNames,
        () => command(['migrate', 'deploy'], upgradeEighth, 0, undefined, twentyFirstHistory), expected => {
          command(['migrate', 'diff', '--from-migrations', twentyFirstHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, expected, shadow);
        });
      // Stop at 022 before installing 023: S2 alone cannot prove S1 was launchable.
      command(['migrate', 'deploy'], upgradeEighth, 0, undefined, twentySecondHistory);
      const atS1 = await eighthReader.query('SELECT migration_name FROM foundation._prisma_migrations ORDER BY migration_name');
      assert(JSON.stringify(atS1.rows.map(r => r.migration_name)) === JSON.stringify(migrations.slice(0,22)), 'S1 history mismatch');
      if (syntheticMode()) {
        await assertReviewedProfile(upgradeEighth, 'S1');
        console.log('022 populated S1 shared physical profile: PASS');
      }
      command(['migrate', 'deploy'], upgradeEighth, 0, undefined, twentySecondHistory);
      command(['migrate', 'diff', '--from-migrations', twentySecondHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, 0, shadow);
      // P05-01 (022) proof at its EXACT cap. It asserts 022's runtime column ACL
      // and the effective row guards of that surface; 024 later widens the
      // `requests` UPDATE grant and adds `request_preference_revisions.contact_mode`,
      // so running this proof after the full chain would compare a 022 expectation
      // against a 024 reality. Its committed rows then carry into 023 and 024,
      // which is what makes the later deploys real populated upgrades.
      await proveRequestIntakeUpgrade(eighthReader, catalogRuntime,
        () => connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgradeEighth));
      console.log('022 request intake foundation: populated upgrade guards and exact ACL: PASS');
      // Stop at 023 before installing 024: S3 must be proven as a filled upgrade of
      // the real S2 chain, not only as part of one fresh deploy.
      command(['migrate', 'deploy'], upgradeEighth, 0, undefined, twentyThirdHistory);
      {
        const atS2 = await eighthReader.query('SELECT migration_name FROM foundation._prisma_migrations ORDER BY migration_name');
        assert(JSON.stringify(atS2.rows.map((r) => r.migration_name)) === JSON.stringify(migrations.slice(0, 23)),
          'S2 (023) history mismatch');
      }
      command(['migrate', 'diff', '--from-migrations', twentyThirdHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, 0, shadow);
      // The cumulative profile probe is asserted at the exact cap that defines the
      // profile: S2 here, on the 023 chain, before 024 changes the S1 base.
      if (syntheticMode()) {
        await assertReviewedProfile(upgradeEighth, 'S2');
        console.log('023 populated S2 shared physical profile: PASS');
      }
      // P05-02 (023) proof also runs at its exact cap, for the same reason: it
      // asserts the S2 guard surface, which 024 does not own and must not restate.
      await proveFormSessionUpgrade(eighthReader, catalogRuntime);
      console.log('023 form session foundation: populated upgrade guards: PASS');
      deployP05(upgradeEighth);
      {
        const history = await eighthReader.query('SELECT migration_name,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
        assert(history.rowCount === migrations.length
          && JSON.stringify(history.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations)
          && history.rows.every((entry) => entry.finished_at instanceof Date), '022+023+024 populated history mismatch');
      }
      deployP05(upgradeEighth);
      command(['migrate', 'diff', '--from-migrations', twentyFourthHistory, '--to-config-datasource', '--exit-code'], upgradeEighth, 0, shadow);
      command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], upgradeEighth, 0);
      // P05-03/P05-04 (024): its own cap on the now fully populated chain — inert
      // S3 start, exact column ACL, history triggers, closed CHECKs and runtime
      // denials. Only 024 validators run after the full deploy.
      const requestEffects = await proveRequestEffectsUpgrade(eighthReader, catalogRuntime);
      console.log(`024 request intake effects: populated upgrade, ${String(requestEffects.tables)} tables, `
        + `${String(requestEffects.checks)} new CHECKs, exact ACL and immutability: PASS`);
    } finally { await catalogRuntime.end(); }
  } finally { await eighthReader.end(); }
  for (const database of [collisionSeventeenth, upgradeSeventeenth]) {
    command(['migrate', 'deploy'], database, 0, undefined, seventeenthHistory);
    const owner = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, database);
    await owner.connect();
    try {
      if (database === collisionSeventeenth) { await proveSettingsManagementCollision(owner); continue; }
      const founder = await prepareSettingsManagementFounder(owner);
      await proveSettingsManagementUpgrade(owner, () => command(['migrate', 'deploy'], database, 0, undefined, eighteenthHistory),
        undefined, undefined, p03Migrations, founder);
      await proveSettingsManagementRuntime(owner, passwords.fixlevelup_runtime, founder);
    } finally { await owner.end(); }
  }
  // The 012 ACL proof runs on a database capped at exactly 012, not on the final fresh
  // database: 013 deliberately widens the business_settings_versions read/write surface.
  command(['migrate', 'deploy'], upgradeTwelfth, 0, undefined, twelfthHistory);
  const twelfthRuntime = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, upgradeTwelfth);
  await twelfthRuntime.connect();
  try { await proveGeoAccessGrants(twelfthRuntime); } finally { await twelfthRuntime.end(); }
  deployP05(fresh);
  command(['migrate', 'deploy'], upgrade, 0, undefined, firstHistory);
  const upgraded = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, upgrade);
  await upgraded.connect();
  const upgradeId = randomUUID();
  try {
    await upgraded.query('INSERT INTO foundation.outbox_events(id,event_id,event_type) VALUES($1,$2,$3)', [upgradeId, randomUUID(), 'TECHNICAL_UPGRADE']);
  } finally { await upgraded.end(); }
  deployP05(upgrade);
  const reader = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgrade);
  await reader.connect();
  try {
    const row = await reader.query('SELECT event_type,status,attempt_count,lease_owner,lease_generation,lease_expires_at,next_attempt_at,last_error_code FROM foundation.outbox_events WHERE id=$1', [upgradeId]);
    const event = row.rows[0];
    assert(event?.event_type === 'TECHNICAL_UPGRADE' && event.status === 'PENDING' && event.attempt_count === 0
      && event.lease_owner === null && event.lease_generation === '0' && event.lease_expires_at === null
      && event.next_attempt_at instanceof Date && event.last_error_code === null, 'First-to-latest upgrade lost data/defaults');
    const before = await reader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    deployP05(upgrade);
    const after = await reader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(JSON.stringify(before.rows) === JSON.stringify(after.rows) && after.rowCount === migrations.length
      && JSON.stringify(after.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations), 'Replay changed migration history');
  } finally { await reader.end(); }

  // Explicit second-to-latest upgrade preserves existing statuses, attempts and payloads.
  command(['migrate', 'deploy'], upgradeSecond, 0, undefined, secondHistory);
  const secondWriter = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, upgradeSecond);
  await secondWriter.connect();
  const priorEvents = ['PENDING', 'EXPANDED', 'FAILED'].map((status, index) => ({
    id: randomUUID(), eventId: randomUUID(), status, attempts: index + 2, payload: { technical: true, index },
  }));
  let beforeRows;
  try {
    for (const event of priorEvents) {
      await secondWriter.query('INSERT INTO foundation.outbox_events(id,event_id,event_type,status,attempt_count,payload) VALUES($1,$2,$3,$4,$5,$6)',
        [event.id, event.eventId, 'TECHNICAL_SECOND_UPGRADE', event.status, event.attempts, event.payload]);
    }
    beforeRows = (await secondWriter.query('SELECT id,event_id,event_type,created_at,status,attempt_count,payload FROM foundation.outbox_events ORDER BY id')).rows;
  } finally { await secondWriter.end(); }
  deployP05(upgradeSecond);
  const secondReader = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgradeSecond);
  await secondReader.connect();
  try {
    const preserved = await secondReader.query('SELECT id,event_id,event_type,created_at,status,attempt_count,payload FROM foundation.outbox_events ORDER BY id');
    assert(JSON.stringify(preserved.rows) === JSON.stringify(beforeRows), 'Second-to-latest upgrade changed existing data');
    const defaults = await secondReader.query('SELECT lease_owner,lease_generation,lease_expires_at,next_attempt_at,last_error_code FROM foundation.outbox_events');
    assert(defaults.rowCount === priorEvents.length && defaults.rows.every((event) => event.lease_owner === null && event.lease_generation === '0'
      && event.lease_expires_at === null && event.next_attempt_at instanceof Date && event.last_error_code === null), 'Second-to-latest lease defaults missing');
    const applied = await secondReader.query('SELECT migration_name FROM foundation._prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name');
    assert(applied.rowCount === migrations.length && JSON.stringify(applied.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations), 'Second-to-latest history mismatch');
  } finally { await secondReader.end(); }
  // Upgrade the third history with populated audit and leased outbox data.
  command(['migrate', 'deploy'], upgradeThird, 0, undefined, thirdHistory);
  const thirdWriter = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, upgradeThird);
  await thirdWriter.connect();
  const thirdId = randomUUID(), thirdEventId = randomUUID(), thirdOwner = randomUUID();
  let thirdAuditBefore, thirdOutboxBefore;
  try {
    await thirdWriter.query('INSERT INTO foundation.audit_logs(id,operation,correlation_id) VALUES($1,$2,$3)', [thirdId, 'TECHNICAL_THIRD_UPGRADE', randomUUID()]);
    await thirdWriter.query("INSERT INTO foundation.outbox_events(id,event_id,event_type,status,attempt_count,payload,lease_owner,lease_generation,lease_expires_at,next_attempt_at,last_error_code) VALUES($1,$2,$3,'PENDING',4,$4,$5,2147483648,CURRENT_TIMESTAMP+INTERVAL '1 hour',CURRENT_TIMESTAMP+INTERVAL '30 minutes','HANDLER_FAILED')",
      [thirdId, thirdEventId, 'TECHNICAL_THIRD_UPGRADE', { technical: true }, thirdOwner]);
    thirdAuditBefore = (await thirdWriter.query('SELECT * FROM foundation.audit_logs ORDER BY id')).rows;
    thirdOutboxBefore = (await thirdWriter.query('SELECT * FROM foundation.outbox_events ORDER BY id')).rows;
  } finally { await thirdWriter.end(); }
  deployP05(upgradeThird);
  const thirdReader = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgradeThird);
  await thirdReader.connect();
  try {
    const auditAfter = (await thirdReader.query('SELECT * FROM foundation.audit_logs ORDER BY id')).rows;
    const outboxAfter = (await thirdReader.query('SELECT * FROM foundation.outbox_events ORDER BY id')).rows;
    assert(JSON.stringify(auditAfter) === JSON.stringify(thirdAuditBefore) && JSON.stringify(outboxAfter) === JSON.stringify(thirdOutboxBefore), 'Third-to-latest upgrade changed existing synthetic data');
    const beforeReplay = await thirdReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(beforeReplay.rowCount === migrations.length && JSON.stringify(beforeReplay.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations)
      && beforeReplay.rows.every((entry) => entry.finished_at !== null), 'Third-to-latest history mismatch');
    deployP05(upgradeThird);
    const afterReplay = await thirdReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(JSON.stringify(afterReplay.rows) === JSON.stringify(beforeReplay.rows), 'Third-to-latest replay changed history');
    command(['migrate', 'diff', '--from-migrations', twentyFourthHistory, '--to-config-datasource', '--exit-code'], upgradeThird, 0, shadow);
    command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], upgradeThird);
  } finally { await thirdReader.end(); }
  // Preserve synthetic staff, credentials, marker, audit and outbox across web auth migration.
  command(['migrate', 'deploy'], upgradeFourth, 0, undefined, fourthHistory);
  const fourthReader = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgradeFourth);
  await fourthReader.connect();
  try {
    const staffId = randomUUID(), eventId = randomUUID();
    await fourthReader.query("INSERT INTO foundation.staff(id,role,employment_state,auth_version) VALUES($1,'ADMIN','ACTIVE',7)", [staffId]);
    await fourthReader.query("INSERT INTO foundation.staff_web_credentials(staff_id,login,password_hash) VALUES($1,'synthetic-login',$2)", [staffId,await syntheticVerifier()]);
    await fourthReader.query('INSERT INTO foundation.staff_bootstrap_marker(id,staff_id) VALUES(1,$1)', [staffId]);
    await fourthReader.query("INSERT INTO foundation.audit_logs(id,operation,correlation_id) VALUES($1,'TECHNICAL_FOURTH_UPGRADE',$2)", [eventId, randomUUID()]);
    await fourthReader.query("INSERT INTO foundation.outbox_events(id,event_id,event_type,payload) VALUES($1,$2,'TECHNICAL_FOURTH_UPGRADE',$3)", [eventId, randomUUID(), { synthetic: true }]);
    const tables = ['staff_web_credentials', 'staff_bootstrap_marker', 'outbox_events'];
    const oldAudit = await fourthReader.query('SELECT * FROM foundation.audit_logs WHERE id=$1', [eventId]);
    const before = [];
    for (const table of tables) { before.push((await fourthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows); }
    deployP05(upgradeFourth);
    for (const [index, table] of tables.entries()) {
      const after = (await fourthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows;
      assert(JSON.stringify(after) === JSON.stringify(before[index]), `Fourth-to-latest upgrade changed ${table} data`);
    }
    const latestAudit = await fourthReader.query('SELECT * FROM foundation.audit_logs WHERE id=$1', [eventId]);
    assert(JSON.stringify(latestAudit.rows) === JSON.stringify(oldAudit.rows), 'Fourth-to-latest changed existing audit');
    const changed = await fourthReader.query(`SELECT s.auth_version,r.code FROM foundation.staff s JOIN foundation.staff_role_assignments a ON a.staff_id=s.id
      JOIN foundation.roles r ON r.id=a.role_id WHERE s.id=$1`, [staffId]);
    assert(changed.rows[0]?.auth_version === 8 && changed.rows[0]?.code === 'ADMIN', 'Fourth-to-latest root cutover mismatch');
    const history = await fourthReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(history.rowCount === migrations.length && JSON.stringify(history.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations)
      && history.rows.every((entry) => entry.finished_at !== null), 'Fourth-to-latest history mismatch');
    deployP05(upgradeFourth);
    const replay = await fourthReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(JSON.stringify(replay.rows) === JSON.stringify(history.rows), 'Fourth-to-latest replay changed history');
    command(['migrate', 'diff', '--from-migrations', twentyFourthHistory, '--to-config-datasource', '--exit-code'], upgradeFourth, 0, shadow);
    command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], upgradeFourth);
  } finally { await fourthReader.end(); }
  // Preserve synthetic staff, credentials, web sessions and user permissions across the authorization migration.
  command(['migrate', 'deploy'], upgradeFifth, 0, undefined, fifthHistory);
  const fifthReader = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, upgradeFifth);
  await fifthReader.connect();
  try {
    const fifthStaffId = randomUUID(), fifthAdminId = randomUUID();
    await fifthReader.query("INSERT INTO foundation.staff(id,role,employment_state) VALUES($1,'ADMIN','ACTIVE')", [fifthAdminId]);
    await fifthReader.query("INSERT INTO foundation.staff_web_credentials(staff_id,login,password_hash) VALUES($1,'fifth-root',$2)", [fifthAdminId,await syntheticVerifier()]);
    await fifthReader.query('INSERT INTO foundation.staff_bootstrap_marker(id,staff_id) VALUES(1,$1)', [fifthAdminId]);
    await fifthReader.query("INSERT INTO foundation.staff(id,role,employment_state,auth_version) VALUES($1,'TECHNICIAN','ACTIVE',2)", [fifthStaffId]);
    await fifthReader.query("INSERT INTO foundation.staff_web_credentials(staff_id,login,password_hash) VALUES($1,'fifth-synthetic-login',$2)", [fifthStaffId,await syntheticVerifier()]);
    await fifthReader.query("INSERT INTO foundation.web_sessions(id,staff_id,token_hash,auth_version,idle_expires_at,absolute_expires_at) VALUES($1,$2,$3,2,CURRENT_TIMESTAMP+INTERVAL '1 hour',CURRENT_TIMESTAMP+INTERVAL '30 days')", [randomUUID(), fifthStaffId, '1'.repeat(64)]);
    // The fifth-to-latest upgrade now applies migrations 006 and 007 together; both add
    // columns to web_sessions, so compare a stable projection instead of SELECT *.
    const existingTablesStableEarly = ['staff_web_credentials'];
    const earlyWebSession = await fifthReader.query('SELECT id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, revoked_at FROM foundation.web_sessions ORDER BY 1');
    const earlyBefore = [];
    for (const table of existingTablesStableEarly) { earlyBefore.push((await fifthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows); }
    deployP05(upgradeFifth);
    const earlyWebSessionAfter = await fifthReader.query('SELECT id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, revoked_at FROM foundation.web_sessions ORDER BY 1');
    assert(JSON.stringify(earlyWebSessionAfter.rows) === JSON.stringify(earlyWebSession.rows), 'Fifth-to-latest upgrade changed web_sessions data');
    for (const [index, table] of existingTablesStableEarly.entries()) {
      const after = (await fifthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows;
      assert(JSON.stringify(after) === JSON.stringify(earlyBefore[index]), `Fifth-to-latest upgrade changed ${table} data`);
    }
    await fifthReader.query("INSERT INTO foundation.user_permissions(id,staff_id,capability,scope,valid_until,granted_by) VALUES($1,$2,'FIFTH_SYNTHETIC','GLOBAL',CURRENT_TIMESTAMP+INTERVAL '7 days',$2)", [randomUUID(), fifthStaffId]);
    // After the first deploy the database is at migration 007 (fifthHistory contained
    // only migrations 001-005, so the single deploy above already applied 006+007).
    // Replay and drift checks run against the full history; no further data mutations here.
    const fullHistoryRows = await fifthReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(fullHistoryRows.rowCount === migrations.length
      && JSON.stringify(fullHistoryRows.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations)
      && fullHistoryRows.rows.every((entry) => entry.finished_at !== null), 'Sixth history mismatch');
    deployP05(upgradeFifth);
    const fullHistoryReplay = await fifthReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(JSON.stringify(fullHistoryReplay.rows) === JSON.stringify(fullHistoryRows.rows), 'Sixth-to-latest replay changed history');
    const replayWebSession = await fifthReader.query('SELECT id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, revoked_at FROM foundation.web_sessions ORDER BY 1');
    assert(JSON.stringify(replayWebSession.rows) === JSON.stringify(earlyWebSessionAfter.rows), 'Sixth-to-latest replay changed web_sessions data');
    const fifthTables = ['staff', 'staff_web_credentials', 'user_permissions'];
    const fifthBefore = [];
    for (const table of fifthTables) { fifthBefore.push((await fifthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows); }
    deployP05(upgradeFifth);
    const eighthReplay = await fifthReader.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(JSON.stringify(eighthReplay.rows) === JSON.stringify(fullHistoryRows.rows), 'Fifth-to-latest replay changed history');
    const fifthWebSessionAfterReplay = await fifthReader.query('SELECT id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, revoked_at FROM foundation.web_sessions ORDER BY 1');
    assert(JSON.stringify(fifthWebSessionAfterReplay.rows) === JSON.stringify(replayWebSession.rows), 'Fifth-to-latest replay changed web_sessions data');
    for (const [index, table] of fifthTables.entries()) {
      const after = (await fifthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows;
      assert(JSON.stringify(after) === JSON.stringify(fifthBefore[index]), `Fifth-to-latest replay changed ${table} data`);
    }
    for (const [index, table] of fifthTables.entries()) {
      const after = (await fifthReader.query(`SELECT * FROM foundation.${table} ORDER BY 1`)).rows;
      assert(JSON.stringify(after) === JSON.stringify(fifthBefore[index]), `Fifth-to-latest replay changed ${table} data`);
    }
    command(['migrate', 'diff', '--from-migrations', twentyFourthHistory, '--to-config-datasource', '--exit-code'], upgradeFifth, 0, shadow);
    command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], upgradeFifth);
  } finally { await fifthReader.end(); }
  console.log(`Fresh/first-to-latest/second-to-latest/third-to-latest/fourth-to-latest/fifth-to-latest/eighth-to-latest/data preservation/replay (${migrations.length} migrations): PASS`);
  command(['migrate', 'diff', '--from-migrations', twentyFourthHistory, '--to-config-datasource', '--exit-code'], fresh, 0, shadow);
  command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], fresh);
  const runtimeStaffId = randomUUID();
  let reservationFixtures;
  const migration = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, fresh);
  await migration.connect();
  try {
    const freshBefore = await migration.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(freshBefore.rowCount === migrations.length && JSON.stringify(freshBefore.rows.map((entry) => entry.migration_name)) === JSON.stringify(migrations)
      && freshBefore.rows.every((entry) => entry.finished_at !== null), 'Fresh migration history mismatch');
    deployP05(fresh);
    const freshAfter = await migration.query('SELECT migration_name,checksum,finished_at FROM foundation._prisma_migrations ORDER BY migration_name');
    assert(JSON.stringify(freshAfter.rows) === JSON.stringify(freshBefore.rows), 'Fresh replay changed migration history');
    await migration.query('BEGIN');
    await migration.query("INSERT INTO foundation.staff(id,role,employment_state,auth_version) VALUES($1,'ADMIN','ACTIVE',1)", [runtimeStaffId]);
    await migration.query("INSERT INTO foundation.staff_web_credentials(staff_id,login,password_hash) VALUES($1,'runtime-synthetic',$2)", [runtimeStaffId,await syntheticVerifier()]);
    await migration.query("INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id) SELECT gen_random_uuid(),$1,id FROM foundation.roles WHERE code='ADMIN'", [runtimeStaffId]);
    await migration.query('COMMIT');
    const owner = await migration.query("SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname='foundation'");
    assert(owner.rows[0]?.owner === 'fixlevelup_migrator', 'Schema owner mismatch');
    const checks = await migration.query("SELECT conname,convalidated FROM pg_constraint WHERE connamespace='foundation'::regnamespace AND contype='c' ORDER BY conname");
    assert(checks.rowCount === expectedChecks.length && checks.rows.every((check) => check.convalidated)
      && JSON.stringify(checks.rows.map((check) => check.conname)) === JSON.stringify([...expectedChecks].sort()), 'Custom CHECK constraints mismatch');
    const functions = await migration.query("SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig, has_function_privilege('fixlevelup_runtime',p.oid,'EXECUTE') AS runtime_execute, EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') AS public_execute FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='foundation' AND p.proname = ANY($1::text[]) ORDER BY p.proname", [['cleanup_web_auth_attempts', 'cleanup_web_auth_throttles', 'cleanup_web_sessions']]);
    assert(functions.rowCount === 3 && functions.rows.every((fn) => fn.owner === 'fixlevelup_migrator' && fn.prosecdef
      && fn.proconfig?.includes('search_path=pg_catalog') && fn.runtime_execute && !fn.public_execute), 'Cleanup function security mismatch');
    const dueIndex = await migration.query("SELECT pg_get_indexdef(indexrelid) AS definition,indisvalid FROM pg_index WHERE indexrelid='foundation.outbox_events_due_idx'::regclass");
    assert(dueIndex.rows[0]?.indisvalid && dueIndex.rows[0].definition === 'CREATE INDEX outbox_events_due_idx ON foundation.outbox_events USING btree (status, next_attempt_at, created_at, id)', 'Due index mismatch');
    await migration.query('ALTER TABLE foundation.audit_logs ADD COLUMN p017a_drift_probe integer');
    command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], fresh, 2);
    await migration.query('ALTER TABLE foundation.audit_logs DROP COLUMN p017a_drift_probe');
    command(['migrate', 'diff', '--from-schema', 'snapshots/p05-024-schema.prisma', '--to-config-datasource', '--exit-code'], fresh);
    await proveRbacCutover(migration, ['geography.read','geography.manage','geography.publish','staff.geography.read','staff.geography.manage',
      ...settingsManagementCodes, ...catalogManagementCodes, ...requestEffectsCodes]);
    await proveRbacInvariants(migration);
    await checkViolation(migration, "UPDATE foundation.permissions SET protected=false WHERE code='roles.create'");
    await checkViolation(migration, "UPDATE foundation.staff_web_credentials SET login='bad login'");
    // 014 runtime ACL proof parents: one synthetic reviewed city and consent form, written
    // by the migration owner so the runtime under test cannot authorize itself.
    reservationFixtures = await seedFileReservationFixtures(migration, runtimeStaffId);
  } finally { await migration.end(); }
  // P05 S4 regression (lab opt-in only): the freshly migrated database must satisfy
  // the SAME shared physical-profile probe that runtime readiness and the §5.3
  // restore gate use. The full chain ends at 024, i.e. profile S3, so S3 is the
  // profile asserted here. The historical S1 (at the 022 cap) and S2 (at the 023
  // cap) profiles are asserted at their own exact caps above — the cumulative
  // profile probe must never be compared against a chain that already moved on.
  // It runs through a real runtime-role client and returns a plain boolean — no
  // hash parsing, no override, no skip mode. Outside the lab opt-in nothing runs
  // here, so dev behaviour and its dependency set are unchanged.
  if (syntheticMode()) {
    await assertReviewedProfile(fresh, 'S3');
    console.log('S3 shared physical profile (probeP05Catalog via runtime role): PASS');
  }
  console.log(`Migration-history diff/schema drift detection/restoration/catalog checks (${expectedChecks.length} CHECKs): PASS`);
  const runtime = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, fresh);
  await runtime.connect();
  try {
    // 012's exact ACL was proven on the database capped at exactly 012 (upgradeTwelfth).
    // Here the final fresh database must carry the full 013 ACL delta plus every previous grant;
    // the full chain also installs the P05-01 GEO/CFG fence triggers on the reference basis.
    await proveSettingsGrants(runtime, { expectFenceTriggers: true });
    // 014's exact ACL on the same final fresh database, plus the proof that 013's ACL
    // (including consent_records) is unchanged by the additive consent-basis index.
    await proveFileReservationsGrants(runtime, reservationFixtures, { expectFenceTriggers: true });
    await proveFileUploadGrants(runtime, reservationFixtures);
    // 023 exact ACL on the final fresh database (the full chain carries the
    // single REVOKE/GRANT cycle of the S2 tables).
    await proveFormSessionGrants(runtime);
    await proveFilePrivacyRuntime(runtime, passwords.fixlevelup_migrator, fresh);
    const role = await runtime.query("SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit FROM pg_roles WHERE rolname IN ('fixlevelup_runtime','fixlevelup_migrator')");
    assert(role.rowCount === 2 && role.rows.every((row) => Object.values(row).every((value) => value === false)), 'Unsafe technical role flags');
    const memberships = await runtime.query("SELECT 1 FROM pg_auth_members WHERE member IN (SELECT oid FROM pg_roles WHERE rolname IN ('fixlevelup_runtime','fixlevelup_migrator'))");
    assert(memberships.rowCount === 0, 'Technical role membership');
    const workerColumns = ['status', 'attempt_count', 'lease_owner', 'lease_generation', 'lease_expires_at', 'next_attempt_at', 'last_error_code'];
    const grants = await runtime.query("SELECT a.attname,has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AS writable FROM pg_attribute a WHERE a.attrelid='foundation.outbox_events'::regclass AND a.attnum>0 AND NOT a.attisdropped");
    assert(grants.rows.filter((column) => column.writable).length === workerColumns.length
      && grants.rows.every((column) => column.writable === workerColumns.includes(column.attname)), 'Runtime outbox column grants mismatch');
    const tableGrant = await runtime.query("SELECT has_table_privilege(current_user,'foundation.outbox_events','UPDATE') AS writable, has_any_column_privilege(current_user,'foundation.audit_logs','UPDATE') AS audit_writable");
    assert(!tableGrant.rows[0].writable && !tableGrant.rows[0].audit_writable, 'Runtime broad UPDATE/audit UPDATE unexpectedly allowed');
    for (const [table, updatable, insertable] of [['staff', ['auth_version', 'employment_state', 'role', 'display_name', 'profile_version'], ['id', 'role', 'employment_state', 'auth_version', 'display_name']], ['staff_web_credentials', ['password_hash'], []]]) {
      const columns = await runtime.query("SELECT a.attname,has_column_privilege(current_user,a.attrelid,a.attnum,'INSERT') AS insertable,has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AS writable FROM pg_attribute a WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped", [`foundation.${table}`]);
      assert(columns.rows.filter((column) => column.writable).length === updatable.length
        && columns.rows.every((column) => column.writable === updatable.includes(column.attname)
          && column.insertable === insertable.includes(column.attname)), `Runtime ${table} column grants mismatch`);
      const broad = await runtime.query("SELECT has_table_privilege(current_user,$1,'UPDATE') AS writable", [`foundation.${table}`]);
      assert(!broad.rows[0].writable, `Runtime ${table} broad UPDATE unexpectedly allowed`);
    }
    await runtime.query('UPDATE foundation.staff SET auth_version=auth_version+1 WHERE id=$1', [runtimeStaffId]);
    const updatedVerifier = await syntheticVerifier();
    await checkViolation(runtime, "UPDATE foundation.staff_web_credentials SET password_hash='invalid' WHERE staff_id=$1", [runtimeStaffId]);
    await runtime.query('UPDATE foundation.staff_web_credentials SET password_hash=$2 WHERE staff_id=$1', [runtimeStaffId,updatedVerifier]);
    const staff = await runtime.query('SELECT s.id,s.role,s.employment_state,s.auth_version,c.login,c.password_hash FROM foundation.staff s JOIN foundation.staff_web_credentials c ON c.staff_id=s.id WHERE s.id=$1', [runtimeStaffId]);
    assert(staff.rows[0]?.auth_version === 2 && staff.rows[0].role === 'ADMIN' && staff.rows[0].employment_state === 'ACTIVE'
      && staff.rows[0].login === 'runtime-synthetic' && staff.rows[0].password_hash === updatedVerifier, 'Runtime scoped staff reads/writes failed');
    // Staff cannot exist without an explicit current assignment, even for one statement in autocommit.
    const guardStaffId = randomUUID();
    await checkViolation(runtime, "INSERT INTO foundation.staff(id,role,employment_state) VALUES($1,'TECHNICIAN','ACTIVE')", [guardStaffId]);
    await runtime.query('BEGIN');
    await runtime.query("INSERT INTO foundation.staff(id,role,employment_state,auth_version) VALUES($1,'TECHNICIAN','ACTIVE',1)", [guardStaffId]);
    await runtime.query("INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id,assigned_by) SELECT gen_random_uuid(),$1,id,$2 FROM foundation.roles WHERE code='TECHNICIAN'", [guardStaffId,runtimeStaffId]);
    await runtime.query('COMMIT');
    const guardStaff = await runtime.query('SELECT id,role,employment_state,auth_version FROM foundation.staff WHERE id=$1', [guardStaffId]);
    assert(guardStaff.rows[0]?.id === guardStaffId && guardStaff.rows[0].role === 'TECHNICIAN'
      && guardStaff.rows[0].employment_state === 'ACTIVE' && guardStaff.rows[0].auth_version === 1, 'Runtime scoped staff INSERT failed');
    await uniqueViolation(runtime, "INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id) SELECT gen_random_uuid(),$1,id FROM foundation.roles WHERE code='MANAGER'", [guardStaffId]);
    await checkViolation(runtime, "UPDATE foundation.staff SET employment_state='INACTIVE' WHERE id=$1", [runtimeStaffId]);
    await checkViolation(runtime, "UPDATE foundation.role_permissions SET enabled=false WHERE permission_code='staff.role.assign'");
    await checkViolation(runtime, "UPDATE foundation.roles SET name='Renamed' WHERE code='MANAGER'");
    await checkViolation(runtime, "UPDATE foundation.roles SET status='ARCHIVED' WHERE code='TECHNICIAN'");
    const custom = randomUUID();
    await runtime.query("INSERT INTO foundation.roles(id,code,name) VALUES($1,'CUSTOM_PROOF','Synthetic')", [custom]);
    await checkViolation(runtime, "INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type) VALUES($1,'roles.create','GLOBAL')", [custom]);
    await checkViolation(runtime, "INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type) VALUES($1,'staff.read','CITY')", [custom]);
    await checkViolation(runtime, "INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type) VALUES($1,'staff.self.read','GLOBAL')", [custom]);
    await runtime.query("INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type) VALUES($1,'staff.read','GLOBAL')", [custom]);
    await runtime.query("UPDATE foundation.role_permissions SET enabled=false WHERE role_id=$1 AND permission_code='staff.read'", [custom]);
    const webGrants = [
      ['web_sessions', ['id', 'staff_id', 'token_hash', 'auth_version', 'channel', 'initdata_digest', 'initdata_exchanged_at', 'telegram_link_id', 'created_at', 'idle_expires_at', 'absolute_expires_at', 'revoked_at'], ['id', 'staff_id', 'token_hash', 'auth_version', 'channel', 'initdata_digest', 'initdata_exchanged_at', 'telegram_link_id', 'created_at', 'idle_expires_at', 'absolute_expires_at', 'revoked_at'], ['token_hash', 'auth_version', 'idle_expires_at', 'revoked_at']],
      ['web_auth_throttles', ['key_hash'], ['key_hash'], ['key_hash']],
      ['web_auth_attempts', ['id', 'key_hash', 'reserved_at', 'expires_at', 'failed_at', 'completed_at'], ['id', 'key_hash', 'reserved_at', 'expires_at', 'failed_at', 'completed_at'], ['expires_at', 'failed_at', 'completed_at']],
      ['permissions', ['code','module','description','protected','active'], [], []],
      ['roles', ['id','code','name','description','role_type','status','version','created_by','updated_by','created_at','updated_at'], ['id','code','name','description','created_by','updated_by'], ['name','description','status','version','updated_by','updated_at']],
      ['role_permissions', ['role_id','permission_code','scope_type','enabled'], ['role_id','permission_code','scope_type','enabled'], ['enabled','scope_type']],
      ['staff_role_assignments', ['id','staff_id','role_id','assigned_by','assigned_at','revoked_by','revoked_at'], ['id','staff_id','role_id','assigned_by'], ['revoked_at','revoked_by']],
    ];
    for (const [table, readable, insertable, writable] of webGrants) {
      const columns = await runtime.query("SELECT a.attname,has_column_privilege(current_user,a.attrelid,a.attnum,'SELECT') AS readable,has_column_privilege(current_user,a.attrelid,a.attnum,'INSERT') AS insertable,has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AS writable FROM pg_attribute a WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped", [`foundation.${table}`]);
      assert(columns.rows.length === readable.length && columns.rows.every((column) => column.readable === readable.includes(column.attname)
        && column.insertable === insertable.includes(column.attname) && column.writable === writable.includes(column.attname)), `Runtime ${table} column grants mismatch`);
      const broad = await runtime.query("SELECT has_table_privilege(current_user,$1,'UPDATE') AS writable,has_table_privilege(current_user,$1,'DELETE') AS deletable", [`foundation.${table}`]);
      assert(!broad.rows[0].writable && !broad.rows[0].deletable, `Runtime ${table} broad grants unexpectedly allowed`);
    }
    const expiredKey = 'a'.repeat(64), activeKey = 'b'.repeat(64), orphanKey = 'c'.repeat(64);
    await runtime.query('INSERT INTO foundation.web_auth_throttles(key_hash) VALUES($1),($2),($3)', [expiredKey, activeKey, orphanKey]);
    await runtime.query("INSERT INTO foundation.web_auth_attempts(id,key_hash,reserved_at,expires_at) SELECT gen_random_uuid(),$1,CURRENT_TIMESTAMP-INTERVAL '2 hours',CURRENT_TIMESTAMP-INTERVAL '1 hour' FROM generate_series(1,101)", [expiredKey]);
    await runtime.query("INSERT INTO foundation.web_auth_attempts(id,key_hash,reserved_at,expires_at) VALUES(gen_random_uuid(),$1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP+INTERVAL '1 hour')", [activeKey]);
    let cleaned = await runtime.query('SELECT foundation.cleanup_web_auth_throttles() AS count');
    assert(cleaned.rows[0].count === 1, 'Throttle cleanup failed to preserve referenced keys');
    cleaned = await runtime.query('SELECT foundation.cleanup_web_auth_attempts() AS count');
    assert(cleaned.rows[0].count === 100, 'Attempt cleanup batch limit mismatch');
    cleaned = await runtime.query('SELECT foundation.cleanup_web_auth_attempts() AS count');
    assert(cleaned.rows[0].count === 1, 'Attempt cleanup remainder mismatch');
    cleaned = await runtime.query('SELECT foundation.cleanup_web_auth_throttles() AS count');
    assert(cleaned.rows[0].count === 1, 'Throttle cleanup did not remove unreferenced key');
    const remainingAttempts = await runtime.query('SELECT key_hash FROM foundation.web_auth_attempts');
    const remainingKeys = await runtime.query('SELECT key_hash FROM foundation.web_auth_throttles');
    assert(remainingAttempts.rowCount === 1 && remainingAttempts.rows[0].key_hash === activeKey
      && remainingKeys.rowCount === 1 && remainingKeys.rows[0].key_hash === activeKey, 'Cleanup removed live authentication data');
    await runtime.query("INSERT INTO foundation.web_sessions(id,staff_id,token_hash,auth_version,created_at,idle_expires_at,absolute_expires_at) SELECT gen_random_uuid(),$1,lpad(to_hex(n),64,'0'),1,CURRENT_TIMESTAMP-INTERVAL '60 days',CURRENT_TIMESTAMP-INTERVAL '40 days',CURRENT_TIMESTAMP-INTERVAL '31 days' FROM generate_series(1,101) n", [runtimeStaffId]);
    await runtime.query("INSERT INTO foundation.web_sessions(id,staff_id,token_hash,auth_version,created_at,idle_expires_at,absolute_expires_at) VALUES(gen_random_uuid(),$1,$2,1,CURRENT_TIMESTAMP-INTERVAL '10 days',CURRENT_TIMESTAMP-INTERVAL '5 days',CURRENT_TIMESTAMP-INTERVAL '1 day')", [runtimeStaffId, 'f'.repeat(64)]);
    cleaned = await runtime.query('SELECT foundation.cleanup_web_sessions() AS count');
    assert(cleaned.rows[0].count === 100, 'Session cleanup batch limit mismatch');
    cleaned = await runtime.query('SELECT foundation.cleanup_web_sessions() AS count');
    assert(cleaned.rows[0].count === 1, 'Session cleanup remainder mismatch');
    const remainingSessions = await runtime.query('SELECT token_hash FROM foundation.web_sessions');
    assert(remainingSessions.rowCount === 1 && remainingSessions.rows[0].token_hash === 'f'.repeat(64), 'Session cleanup removed retained session');
    const event = randomUUID(), correlation = randomUUID();
    await runtime.query('BEGIN');
    await runtime.query('INSERT INTO foundation.audit_logs(id,operation,correlation_id) VALUES($1,$2,$3)', [event, 'TECHNICAL_COMMIT', correlation]);
    await runtime.query('INSERT INTO foundation.outbox_events(id,event_id,event_type) VALUES($1,$2,$3)', [event, event, 'TECHNICAL_COMMIT']);
    await runtime.query('COMMIT');
    const committed = await runtime.query('SELECT (SELECT count(*)::int FROM foundation.audit_logs WHERE id=$1) AS audit, (SELECT count(*)::int FROM foundation.outbox_events WHERE id=$1) AS outbox', [event]);
    assert(committed.rows[0].audit === 1 && committed.rows[0].outbox === 1, 'Committed pair missing');
    await runtime.query("UPDATE foundation.outbox_events SET status='EXPANDED',attempt_count=1 WHERE id=$1", [event]);
    const rolledBack = randomUUID();
    await runtime.query('BEGIN');
    await runtime.query('INSERT INTO foundation.audit_logs(id,operation,correlation_id) VALUES($1,$2,$3)', [rolledBack, 'TECHNICAL_ROLLBACK', correlation]);
    await runtime.query('INSERT INTO foundation.outbox_events(id,event_id,event_type) VALUES($1,$2,$3)', [rolledBack, rolledBack, 'TECHNICAL_ROLLBACK']);
    await runtime.query('ROLLBACK');
    const counts = await runtime.query('SELECT (SELECT count(*)::int FROM foundation.audit_logs WHERE id=$1) AS audit, (SELECT count(*)::int FROM foundation.outbox_events WHERE id=$1) AS outbox', [rolledBack]);
    assert(counts.rows[0].audit === 0 && counts.rows[0].outbox === 0, 'Rollback not atomic');
    const failed = randomUUID();
    await runtime.query('BEGIN');
    await runtime.query('INSERT INTO foundation.audit_logs(id,operation,correlation_id) VALUES($1,$2,$3)', [failed, 'TECHNICAL_FAILURE', correlation]);
    await checkViolation(runtime, "INSERT INTO foundation.outbox_events(id,event_id,event_type,status) VALUES($1,$2,'TECHNICAL_FAILURE','INVALID')", [failed, failed]);
    await runtime.query('ROLLBACK');
    assert((await runtime.query('SELECT 1 FROM foundation.audit_logs WHERE id=$1', [failed])).rowCount === 0, 'Error rollback retained audit');
    const invalidChecks = [
      "UPDATE foundation.outbox_events SET attempt_count=-1", "UPDATE foundation.outbox_events SET status='INVALID'",
      "INSERT INTO foundation.audit_logs(id,operation,correlation_id) VALUES(gen_random_uuid(),'',gen_random_uuid())",
      "INSERT INTO foundation.outbox_events(id,event_id,event_type) VALUES(gen_random_uuid(),gen_random_uuid(),'')",
      'UPDATE foundation.outbox_events SET lease_generation=-1',
      'UPDATE foundation.outbox_events SET lease_owner=gen_random_uuid(),lease_expires_at=NULL',
      'UPDATE foundation.outbox_events SET lease_owner=NULL,lease_expires_at=CURRENT_TIMESTAMP',
      "UPDATE foundation.outbox_events SET lease_owner=gen_random_uuid(),lease_expires_at=CURRENT_TIMESTAMP,status='EXPANDED'",
      "UPDATE foundation.outbox_events SET lease_owner=gen_random_uuid(),lease_expires_at=CURRENT_TIMESTAMP,status='FAILED'",
      "UPDATE foundation.outbox_events SET last_error_code='UNSAFE_DRIVER_ERROR'",
    ];
    for (const sql of invalidChecks) { await checkViolation(runtime, sql); }

    const leased = randomUUID(), leaseOwner = randomUUID();
    await runtime.query('INSERT INTO foundation.outbox_events(id,event_id,event_type) VALUES($1,$1,$2)', [leased, 'TECHNICAL_LEASE']);
    // The repository owns maxAttempts=3. The database only requires nonnegative independent counters.
    await runtime.query('UPDATE foundation.outbox_events SET attempt_count=4,lease_generation=0 WHERE id=$1', [leased]);
    await runtime.query("UPDATE foundation.outbox_events SET lease_owner=$2,lease_generation=2147483648,lease_expires_at=CURRENT_TIMESTAMP+INTERVAL '30 seconds',next_attempt_at=CURRENT_TIMESTAMP+INTERVAL '1 minute',last_error_code='HANDLER_FAILED' WHERE id=$1", [leased, leaseOwner]);
    const lease = (await runtime.query('SELECT lease_owner,lease_generation,lease_expires_at,next_attempt_at,last_error_code,attempt_count FROM foundation.outbox_events WHERE id=$1', [leased])).rows[0];
    assert(lease.lease_owner === leaseOwner && lease.lease_generation === '2147483648' && lease.lease_expires_at instanceof Date
      && lease.next_attempt_at instanceof Date && lease.last_error_code === 'HANDLER_FAILED' && lease.attempt_count === 4, 'Runtime lease writes/BIGINT failed');
    for (const status of ['EXPANDED', 'FAILED']) {
      await checkViolation(runtime, 'UPDATE foundation.outbox_events SET status=$2 WHERE id=$1', [leased, status]);
      await runtime.query('UPDATE foundation.outbox_events SET status=$2,lease_owner=NULL,lease_expires_at=NULL,last_error_code=$3 WHERE id=$1', [leased, status, status === 'FAILED' ? 'ATTEMPTS_EXHAUSTED' : null]);
      const terminal = (await runtime.query('SELECT status,lease_owner,lease_expires_at,last_error_code FROM foundation.outbox_events WHERE id=$1', [leased])).rows[0];
      assert(terminal.status === status && terminal.lease_owner === null && terminal.lease_expires_at === null
        && terminal.last_error_code === (status === 'FAILED' ? 'ATTEMPTS_EXHAUSTED' : null), 'Terminal lease/error cleanup failed');
      if (status === 'EXPANDED') {
        await runtime.query("UPDATE foundation.outbox_events SET status='PENDING',lease_owner=$2,lease_expires_at=CURRENT_TIMESTAMP+INTERVAL '30 seconds' WHERE id=$1", [leased, leaseOwner]);
      }
    }
    const privilegeDenials = [
      "UPDATE foundation.audit_logs SET operation='FORBIDDEN'", 'DELETE FROM foundation.audit_logs',
      'TRUNCATE foundation.audit_logs', 'ALTER TABLE foundation.audit_logs ADD COLUMN forbidden integer',
      'DROP TABLE foundation.audit_logs', 'SELECT * FROM foundation._prisma_migrations',
      'CREATE TABLE foundation.forbidden(id integer)', 'CREATE SCHEMA forbidden', 'CREATE TEMP TABLE forbidden(id integer)',
      'SET ROLE fixlevelup_migrator', "UPDATE foundation.outbox_events SET payload='{}'", 'DELETE FROM foundation.outbox_events',
      "UPDATE foundation.outbox_events SET event_id='00000000-0000-0000-0000-000000000000'", 'CREATE TABLE public.forbidden(id integer)',
      'SELECT * FROM foundation.user_permissions', 'UPDATE foundation.user_permissions SET revoked_at=now()',
      'UPDATE foundation.permissions SET protected=false', 'UPDATE foundation.roles SET role_type=role_type',
      'UPDATE foundation.role_permissions SET role_id=role_id', 'UPDATE foundation.staff_role_assignments SET role_id=role_id',
      ...['roles','permissions','role_permissions','staff_role_assignments'].flatMap((table) => [`DELETE FROM foundation.${table}`, `TRUNCATE foundation.${table}`]),
      // Lifecycle/profile grants remain column-only; identity id/login are never editable.
      'UPDATE foundation.staff_web_credentials SET login=\'forbidden\'', 'UPDATE foundation.staff SET id=id',
      'UPDATE foundation.staff_web_credentials SET staff_id=staff_id',
      ...['staff_web_credentials', 'staff_bootstrap_marker'].flatMap((table) => [
        `INSERT INTO foundation.${table} DEFAULT VALUES`, `DELETE FROM foundation.${table}`,
      ]),
      'DELETE FROM foundation.staff',
      'SELECT * FROM foundation.staff_bootstrap_marker', 'UPDATE foundation.staff_bootstrap_marker SET id=id',
      ...['web_sessions', 'web_auth_throttles', 'web_auth_attempts'].map((table) => `DELETE FROM foundation.${table}`),
      'UPDATE foundation.web_sessions SET staff_id=staff_id', 'UPDATE foundation.web_sessions SET absolute_expires_at=absolute_expires_at',
      'UPDATE foundation.web_auth_attempts SET key_hash=key_hash', 'UPDATE foundation.web_auth_attempts SET reserved_at=reserved_at',
      'DELETE FROM foundation.user_permissions',
      'UPDATE foundation.user_permissions SET id=id', 'UPDATE foundation.user_permissions SET staff_id=staff_id',
      'UPDATE foundation.user_permissions SET capability=capability', 'UPDATE foundation.user_permissions SET scope=scope',
      `INSERT INTO foundation.user_permissions(id,staff_id,capability,scope,revoked_at) VALUES(gen_random_uuid(),'${runtimeStaffId}','RUNTIME_REVOKED','GLOBAL',CURRENT_TIMESTAMP)`,
    ];
    for (const sql of privilegeDenials) { await denied(runtime, sql); }
    // 013-specific runtime denials: history tables stay SELECT/INSERT only, no DELETE/
    // TRUNCATE/UPDATE of an immutable row, no PUBLIC and no callable guard/trigger function.
    await proveSettingsRuntimeDenials(runtime);
    console.log(`Runtime committed writes/rollback/leases, ${checkDenials} CHECK denials, ${uniqueViolations} unique violations and ${privilegeDenials.length} privilege denials: PASS`);
  } finally { await runtime.end(); }
  // Preserve the legacy last-admin fixture until all 001–017 runtime assertions finish.
  const freshManagementOwner = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, fresh);
  await freshManagementOwner.connect();
  try { await proveSettingsManagementRuntime(freshManagementOwner, passwords.fixlevelup_runtime); }
  finally { await freshManagementOwner.end(); }
  const catalogOwner = connection('fixlevelup_migrator', passwords.fixlevelup_migrator, fresh);
  const catalogRuntime = connection('fixlevelup_runtime', passwords.fixlevelup_runtime, fresh);
  try {
    await catalogOwner.connect();
    await catalogRuntime.connect();
    await proveCatalogMigrationAcl(catalogRuntime);
    const pricingFixtures = await proveCatalogMigrationRejections(catalogOwner, catalogRuntime, runtimeStaffId);
    await provePricingFresh(catalogOwner, catalogRuntime, runtimeStaffId, pricingFixtures);
    await proveCatalogManagementFresh(catalogOwner, catalogRuntime, runtimeStaffId, pricingFixtures);
  } finally { await Promise.all([catalogOwner.end(), catalogRuntime.end()]); }
  await proveCatalogManagementIssuer(client, passwords, migrations);
  console.log('P01-01.9A migration integration proofs: PASS. Test databases retained; no dev data reset.');
} catch (error) {
  console.error(`Migration proof failed: ${error.message}`);
  process.exitCode = 1;
} finally { await client.end(); }
