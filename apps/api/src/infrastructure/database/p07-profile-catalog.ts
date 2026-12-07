/**
 * P07 physical profile (docs/P07-CORE-CONTRACT.md §12, profile `P07`).
 *
 * The P07 migrations extend the P05 chain instead of rewriting it, so the P05
 * profiles `S0`–`S3` keep their historical pins and a new family is measured here.
 * This probe answers exactly one question: is the physical contract of the P07
 * slice present and still enforcing its rules? It is deliberately mechanical — it
 * never claims that business data is correct or that a channel may be published.
 *
 * Two halves, both required together:
 *   1. the P07 objects themselves (tables, columns, constraints, indexes, triggers,
 *      functions, runtime ACL) fingerprinted by one metadata digest;
 *   2. the enforcement graph of the same tables (function bodies and constraint
 *      definitions), so a same-signature no-op replacement moves the digest.
 *
 * The P05 objects the P07 migrations modified (`consent_records`, `request_events`,
 * `reference_entry_versions`) are covered by the P07 family in
 * `legacy-readiness.ts`; here the P07 tables and the guards on them are pinned.
 */
import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { LegacyReadinessProbes } from './legacy-readiness.js';
import { P05_CHAIN_FUNCTIONS, P05_CHAIN_TABLES, S3_CODES } from './p05-profile-catalog.js';

type CatalogClient = Pick<Client, 'query'>;

export const P07_04_HEAD = '20261204000200_p07_client_files';
export const P07_HEAD = '20261210000100_p04_ext_warranty_markup_referral';

/** Tables created by migrations 025–037 (up through `P07_04_HEAD`). */
export const P07_04_TABLES = Object.freeze([
  'channel_connections', 'channel_endpoints', 'phone_identities', 'phone_identity_numbers',
  'endpoint_bindings', 'channel_proofs', 'identity_activity', 'request_channel_origins',
  'request_call_policies',
  // P07-02a (032).
  'identity_continuations', 'number_reissue_events', 'identity_command_results',
  // P07-02b (033).
  'channel_link_confirmations', 'channel_link_proof_presentations', 'identity_number_changes',
  'channel_binding_consent_changes', 'number_action_proof_uses',
  // P07-03a (034): the one-time web link, its single completion, the temporary
  // candidate snapshot and the append-only link journal.
  'channel_link_challenges', 'channel_link_completions', 'channel_link_candidate_payloads',
  'channel_link_operations',
  // P07-03b (035): the self-call draft and its code, the city queue, the phone
  // invitation, the contact attestations and the queue command journal.
  'intake_preliminary_requests', 'intake_preliminary_payloads', 'intake_preliminary_contexts',
  'intake_call_codes', 'intake_call_throttle_buckets', 'intake_preliminary_match_attempts',
  'intake_preliminary_conversions', 'request_phone_link_challenges',
  'request_contact_attestations', 'intake_call_operations', 'intake_preliminary_file_cleanup',
  // P07-04a/b (036): history groups, memberships, invitations, notices, visibility settings,
  // proof consumptions, and revocation/restore reconciliation tables.
  'history_groups', 'history_group_memberships', 'history_group_invitations',
  'history_group_invitation_revocations', 'membership_notices',
  'identity_visibility_settings', 'identity_visibility_setting_events',
  'history_group_command_results', 'channel_proof_consumptions',
  'restore_fence_applied', 'restore_reconciliation_state', 'restore_unresolved_scopes',
  // P07-04c (037): client intake drafts, client files, dual-branch grants and detachments.
  'client_intake_draft', 'client_file_intents', 'client_file_attempts',
  'client_file_quarantine_objects', 'client_file_sanitized', 'client_file_publications',
  'request_client_files', 'request_file_client_detachments', 'client_file_privacy_controls',
  'client_file_delete_items', 'client_file_access_grants', 'client_file_command_results',
]);

/** Tables created by post-04 slices (038–044). */
export const P07_POST_04_TABLES = Object.freeze([
  // P07-05a (038): notifications, reserve settings, number prompts, outbox skips.
  'identity_notification_settings', 'endpoint_number_prompts',
  'notification_attempts', 'notification_outbox_skips',
  // P07-05b (039): request messages, inquiries, callbacks & reply deliveries.
  'request_messages', 'request_message_payloads', 'callback_requests',
  'request_message_tasks', 'inquiry_payloads', 'inquiry_replies',
  // P07-06a (040): connection revisions/controls, customer channel options, the offer
  // catalog and the channel policy with their pointers, admin journal, proof admission.
  'channel_connection_revisions', 'channel_connection_controls',
  'customer_channel_options', 'customer_channel_option_versions',
  'channel_offer_catalog_versions', 'channel_offer_catalog_entries', 'channel_offer_catalog_current',
  'channel_policy_versions', 'channel_policy_current',
  'channel_admin_command_results', 'channel_proof_admission_records',
  // P07-06a (041): D evidence, C-tech runs/results, C-live runs/results.
  'channel_capability_evidence', 'channel_check_runs', 'channel_readiness_checks',
  'channel_live_acceptance_runs', 'channel_live_acceptances',
  // P07-STORE (043): the off-site cloud witness — immutable S3 profile revisions, the
  // append-only generation journal, availability probes, the active singleton and the
  // administrative idempotency journal.
  'cloud_witness_profile_revisions', 'cloud_witness_generations', 'cloud_witness_probes',
  'cloud_witness_state', 'cloud_witness_command_results',
  // P07-ADAPTER-CORE (044): the shared runtime of the client messengers — the durable
  // webhook inbox (with retention/scrub), the reversible permission events and their
  // current projection, the single Living Card, the opaque UI tokens and the A2 state.
  'channel_inbox', 'channel_permission_events', 'channel_endpoint_permissions',
  'channel_living_cards', 'channel_ui_actions', 'channel_intake_builder_states',
  // STAFF-PWA-CORE (045): Web Push subscriptions, optional MAX/VK alert link tokens & links,
  // append-only staff notification deliveries and transactional throttle buckets.
  'staff_push_subscriptions', 'staff_channel_alert_link_tokens', 'staff_channel_alert_links',
  'staff_notification_deliveries', 'staff_notification_throttle_buckets',
]);

/** Tables created by migrations 025–030 and extended by the P07-02…P07-06 slices. */
export const P07_TABLES = Object.freeze([...P07_04_TABLES, ...P07_POST_04_TABLES]);

/** Guard and lock-key functions owned by migrations 025–037 (up through `P07_04_HEAD`). */
export const P07_04_FUNCTIONS = Object.freeze([
  'channel_connections_guard', 'channel_endpoints_guard', 'phone_identity_numbers_guard',
  'endpoint_bindings_guard', 'channel_proofs_guard', 'identity_activity_guard',
  'p07_connection_lock_key', 'p07_number_lock_key', 'reference_entry_versions_system_guard',
  // P07-02a (032): the shared calendar arithmetic Б3/Б3.1 depend on, and the
  // endpoint advisory lock of the global order.
  'p07_add_calendar_months', 'p07_endpoint_lock_key',
  // P07-02b (033): the two guards of the confirmation request and its presentations.
  'channel_link_confirmations_guard', 'channel_link_proof_presentations_guard',
  // P07-03a (034): the link transition guard, the saved-choice guard, the
  // temporary-snapshot guard, the completion guard, the candidate-pair invariant,
  // the reverse origin guard, and the two procedures the runtime may call.
  'channel_link_challenges_guard', 'channel_link_challenges_choice_guard',
  'channel_link_candidate_payloads_guard',
  'channel_link_completions_guard', 'channel_link_candidate_pair_guard',
  'request_channel_origins_chain_guard',
  'channel_link_clear_candidate', 'channel_link_expire',
  // P07-03b (035): the draft, code, invitation and attestation guards, the reciprocal
  // conversion-edge guard, the derived-only storage ban and the narrow purge procedure.
  'intake_preliminary_requests_guard', 'intake_preliminary_payloads_guard',
  'intake_call_codes_guard', 'intake_call_throttle_buckets_guard',
  'request_phone_link_challenges_guard', 'request_contact_attestations_guard',
  'intake_preliminary_conversions_guard', 'intake_preliminary_consumption_guard',
  'request_files_preliminary_guard',
  'request_role_permissions_derived_only_guard', 'intake_preliminary_contexts_guard',
  'intake_preliminary_purge', 'intake_preliminary_maintain',
  // P07-04a/b (036).
  'p07_identity_lock_key', 'number_action_proof_uses_bridge', 'channel_proofs_consumption_guard',
  'history_group_accept_receipt_guard', 'history_group_invitation_accept_guard',
  'history_groups_state_version_guard', 'history_group_invitation_revocations_guard',
  'history_group_invitation_revoke_close', 'history_group_invitations_terminal_guard',
  'history_group_invitations_insert_guard', 'history_group_memberships_terminal_guard',
  'membership_notices_terminal_guard', 'identity_visibility_settings_guard',
  'history_group_memberships_insert_guard', 'history_groups_creation_guard',
  'history_groups_creation_final_guard', 'membership_notices_expire',
  'restore_reconcile_clear_unresolved', 'p07_read_identity_phone_cell',
  // P07-04c (037).
  'client_intake_draft_consume_final_guard', 'client_intake_draft_insert_guard',
  'client_intake_draft_update_guard', 'client_file_intents_guard',
  'client_file_attempts_update_guard', 'client_file_quarantine_update_guard',
  'client_file_sanitized_update_guard', 'client_file_publications_insert_guard',
  'request_client_files_insert_guard',
  'request_file_client_detachments_insert_guard', 'request_client_files_update_guard',
  'client_file_privacy_controls_guard', 'client_file_access_grants_update_guard',
  'p07_037_immutable_row_guard', 'p07_append_only_guard',
]);

/** Guard and helper functions owned by post-04 slices (038–044). */
export const P07_POST_04_FUNCTIONS = Object.freeze([
  // P07-05a (038).
  'notification_attempts_guard', 'identity_notification_settings_guard',
  'endpoint_number_prompts_guard', 'notification_outbox_skips_guard',
  'p07_endpoint_number_current',
  // P07-05b (039).
  'callback_requests_guard', 'request_messages_append_only_guard',
  'request_message_payloads_append_only_guard', 'request_message_tasks_append_only_guard',
  'inquiry_payloads_guard', 'inquiry_replies_guard',
  'request_messages_payload_deferred_guard',
  'callback_requests_inquiry_payload_deferred_guard',
  // P07-06a (042): append-only functions, state/evidence guards, the catalog seal and
  // the admin-only guard of channels.* grants.
  'channel_evidence_immutable', 'channel_evidence_no_truncate',
  'customer_channel_option_versions_guard', 'channel_connection_controls_guard',
  'channel_offer_catalog_current_guard', 'channel_policy_current_guard',
  'channel_offer_catalog_entries_insert_guard',
  'channel_check_runs_guard', 'channel_readiness_checks_guard',
  'channel_capability_evidence_guard', 'channel_live_acceptance_runs_guard',
  'channel_live_acceptances_guard', 'channel_role_permissions_admin_only_guard',
  // P07-STORE (043): the shared append-only pair, the gapless sequence guards of the
  // profile revisions and the generations, the singleton state guard and the
  // admin-only guard of `cloud.witness.*` grants.
  'cloud_witness_immutable', 'cloud_witness_no_truncate',
  'cloud_witness_profile_revisions_seq_guard', 'cloud_witness_generations_seq_guard',
  'cloud_witness_state_guard', 'cloud_witness_role_permissions_admin_only_guard',
  // P07-ADAPTER-CORE (044): the six row guards, the two SECURITY DEFINER procedures
  // (retention purge of the inbox and the A2 scrub-or-delete) and the two shared keys
  // (the Living Card lock and the isolated-lineage predicate of `request_effect_guard`).
  'channel_inbox_guard', 'channel_permission_events_guard',
  'channel_endpoint_permissions_guard', 'channel_living_cards_guard',
  'channel_ui_actions_guard', 'channel_intake_builder_states_guard',
  'channel_inbox_purge_retention', 'channel_intake_builder_scrub_or_delete',
  'p07_living_card_lock_key', 'p07_is_isolated_binding_lineage',
  // STAFF-PWA-CORE (045): row guards for the 5 notification/throttle tables and the D89
  // admin-only guard on staff.credentials.manage.
  'staff_push_subscriptions_guard', 'staff_channel_alert_link_tokens_guard',
  'staff_channel_alert_links_guard', 'staff_notification_deliveries_immutable_guard',
  'staff_notification_throttle_buckets_guard', 'staff_credentials_role_permissions_admin_only_guard',
]);

/**
 * The artifacts migration `043` OWNS (§7.1).
 *
 * Exported so the legacy-readiness fallbacks can prove "`043` is genuinely absent" against the
 * COMPLETE registry rather than a couple of sentinel names: a partially applied `043` that
 * created, say, `cloud_witness_probes` but not `cloud_witness_state` would slip through a
 * sentinel-only predicate.
 */
export const P07_043_TABLES = Object.freeze([
  'cloud_witness_profile_revisions', 'cloud_witness_generations', 'cloud_witness_probes',
  'cloud_witness_state', 'cloud_witness_command_results',
]);

/** The six functions migration `043` owns. */
export const P07_043_FUNCTIONS = Object.freeze([
  'cloud_witness_immutable', 'cloud_witness_no_truncate',
  'cloud_witness_profile_revisions_seq_guard', 'cloud_witness_generations_seq_guard',
  'cloud_witness_state_guard', 'cloud_witness_role_permissions_admin_only_guard',
]);

/**
 * The artifacts migration `044` OWNS (`P07-ADAPTER-CORE` §5.1).
 *
 * Same purpose as the `043` registry: a historical catalog pin (`042`, `043`) may only be
 * admitted on a schema that genuinely predates `044`, and a sentinel-only probe would accept
 * a PARTIALLY applied `044` (six tables, ten functions). The lists are the ones the profile
 * probe measures, so a later migration cannot silently escape the predicate.
 */
export const P07_044_TABLES = Object.freeze([
  'channel_inbox', 'channel_permission_events', 'channel_endpoint_permissions',
  'channel_living_cards', 'channel_ui_actions', 'channel_intake_builder_states',
]);

/** The ten functions migration `044` owns (the `032` lock key is reused, not recreated). */
export const P07_044_FUNCTIONS = Object.freeze([
  'channel_inbox_guard', 'channel_permission_events_guard',
  'channel_endpoint_permissions_guard', 'channel_living_cards_guard',
  'channel_ui_actions_guard', 'channel_intake_builder_states_guard',
  'channel_inbox_purge_retention', 'channel_intake_builder_scrub_or_delete',
  'p07_living_card_lock_key', 'p07_is_isolated_binding_lineage',
]);

/** The five tables migration `045` (`STAFF-PWA-CORE`) owns. */
export const P07_045_TABLES = Object.freeze([
  'staff_push_subscriptions', 'staff_channel_alert_link_tokens', 'staff_channel_alert_links',
  'staff_notification_deliveries', 'staff_notification_throttle_buckets',
]);

/** The six functions migration `045` (`STAFF-PWA-CORE`) owns. */
export const P07_045_FUNCTIONS = Object.freeze([
  'staff_push_subscriptions_guard', 'staff_channel_alert_link_tokens_guard',
  'staff_channel_alert_links_guard', 'staff_notification_deliveries_immutable_guard',
  'staff_notification_throttle_buckets_guard', 'staff_credentials_role_permissions_admin_only_guard',
]);

/** The three RBAC permission codes migration `045` (`STAFF-PWA-CORE`) adds. */
export const P07_045_CATALOG_CODES = Object.freeze([
  'staff.credentials.manage', 'staff.self.push.manage', 'staff.self.alertchannels.manage',
]);

/** Guard and lock-key functions the P07 slice owns. */
export const P07_FUNCTIONS = Object.freeze([...P07_04_FUNCTIONS, ...P07_POST_04_FUNCTIONS]);

/**
 * The permission catalogue rows the intake path actually consults.
 *
 * The seven historical codes are re-exported from the S3 list rather than re-typed:
 * two hand-kept lists drift, and a drifted list silently weakens the fact. The
 * derived-only code of D71/D72 is appended explicitly, because its row is part of the
 * physical contract too — a deactivated or missing `requests.preliminary.read` row
 * removes the whole queue capability, and a pin that ignored it would not notice.
 * The ten human `channels.*` codes of P07-06a (042, D89) are pinned for the same
 * reason: a deactivated or re-described row silently changes who may administer a
 * customer channel.
 */
export const P07_CHANNEL_CATALOG_CODES = Object.freeze([
  'channels.connections.read', 'channels.connections.manage',
  'channels.options.read', 'channels.options.manage', 'channels.options.publish',
  'channels.maintenance.manage', 'channels.evidence.attest', 'channels.readiness.run',
  'channels.live.acceptance.run', 'channels.settings.manage',
]);
export const P07_04_CATALOG_CODES = Object.freeze([...S3_CODES, 'requests.preliminary.read']);
/**
 * P07-STORE (043, D89/D109): the two `cloud.witness.*` codes of the CRM screen
 * «Настройки → Облачный журнал безопасности». Like `channels.*` they are ordinary,
 * never-protected rows of the exact `cloud_witness` module, stored only on the SYSTEM
 * ADMIN role at GLOBAL and guarded by a trigger on `foundation.role_permissions`.
 */
export const P07_CLOUD_WITNESS_CATALOG_CODES = Object.freeze([
  'cloud.witness.read', 'cloud.witness.manage',
]);
export const P07_CATALOG_CODES = Object.freeze([...P07_04_CATALOG_CODES,
  ...P07_CHANNEL_CATALOG_CODES, ...P07_CLOUD_WITNESS_CATALOG_CODES, ...P07_045_CATALOG_CODES]);

/** The one sequence the intake write path depends on. */
export const P07_SEQUENCES = Object.freeze(['request_public_numbers']);

/** Objects the P07 slice added to the P05 tables it had to modify. */
export const P07_P05_DELTA = Object.freeze({
  tables: ['consent_records', 'request_events', 'reference_entry_versions'] as const,
  /**
   * The request chain the P07 migrations build on. It is not a P07 delta, but the
   * P05 pins cannot answer for it on a P07 schema, so the P07 profile measures the
   * SAME set the P05 profiles measure — imported, not re-typed. A hand-kept subset
   * is how a gap appears silently: measured, a no-op `request_history_payload_guard`
   * or a table-wide read on `customers` would otherwise leave a P07 database
   * "ready" while the S3 probe rejected the identical drift.
   *
   * The delta tables are subtracted because they are already measured above: an
   * overlap would emit the same ACL fact twice, and a duplicate changes the digest
   * for a reason that has nothing to do with the schema.
   */
  coreTables: Object.freeze(P05_CHAIN_TABLES.filter((table) =>
    !(['consent_records', 'request_events', 'reference_entry_versions'] as readonly string[]).includes(table))),
  coreFunctions: P05_CHAIN_FUNCTIONS,
  columns: [
    'consent_records.channel_endpoint_id', 'request_events.actor_channel_endpoint_id',
  ] as const,
  constraints: [
    'consent_records_owner_exactly_one_check', 'consent_records_channel_endpoint_fkey',
    'request_events_actor_exactly_one_check', 'reference_entry_versions_reviewer_check',
    // 026 dropped and re-created these four under their EXISTING names. A rollback
    // to the pre-026 text therefore leaves every name in place, so the only thing
    // that can catch it is the exact definition in the digest — which is why they
    // are listed here and not left to the substring needles of `legacy-readiness`.
    'legal_documents_purpose_check', 'legal_document_versions_purpose_check',
    'consent_records_purpose_check', 'consent_records_source_check',
  ] as const,
  indexes: ['consent_records_channel_evidence_key'] as const,
  // There is deliberately no `triggers` list: EVERY trigger on a delta table is
  // measured, because `DISABLE TRIGGER` is a capability change and a name list would
  // silently stop covering a trigger a later migration adds.
});

/**
 * The relations whose row-security policies are part of the reviewed state: every
 * table the profile measures, so a policy cannot be added invisibly.
 */
export const P07_04_POLICY_TABLES = Object.freeze([...P07_04_TABLES, ...P05_CHAIN_TABLES]);
export const P07_POLICY_TABLES = Object.freeze([...P07_TABLES, ...P05_CHAIN_TABLES]);

/** Every migration in the P07 chain, in order, with its exact name. */
export const P07_MIGRATIONS = Object.freeze([
  '20261201000100_p07_channel_identity',
  '20261201000200_p07_channel_consent',
  '20261201000300_p07_request_origin',
  '20261201000400_p07_actor_channel',
  '20261201000500_p07_channel_sources',
  '20261201000600_p07_acl',
  '20261201000700_p07_request_effect_actor_guard',
  '20261202000100_p07_identity_continuations',
  '20261202000200_p07_link_confirmations_number_change',
  '20261203000100_p07_channel_link',
  '20261203000200_p07_preliminary_phone_intake',
  '20261204000100_p07_history_groups',
  '20261204000200_p07_client_files',
  '20261205000100_p07_notifications',
  '20261205000200_p07_messages_callback',
  '20261206000100_p07_channel_admin_catalog',
  '20261206000200_p07_channel_evidence',
  '20261206000300_p07_channel_admin_acl',
  '20261207000100_p07_cloud_event_witness',
  '20261208000100_p07_channel_adapter_runtime',
  '20261209000100_staff_pwa_core',
  P07_HEAD,
]);
/**
 * How many applied migrations the chain head implies. The P07 chain continues the
 * P05 one, so the count is the reviewed prefix (24) plus this family. Derived, not
 * written twice: adding a migration in one place cannot desynchronize the other.
 */
export const P07_EXPECTED_MIGRATION_COUNT = 24 + P07_MIGRATIONS.length;

/** SHA-256 of the `001..037` (`P07_04_HEAD`) migration name:checksum entries, sorted by name and joined by LF. */
export const P07_04_HISTORY_MANIFEST_DIGEST = 'f087feabb50125ffa39c093aac0090689c775b89cf70fbeddd540ae87b4923f7';

/** SHA-256 of the reviewed migration name:checksum entries, sorted by name and joined by LF. */
export const P07_HISTORY_MANIFEST_DIGEST = 'a4a46b941c92df81357169fa42f939cd292e5a0e02b24648aece988a666ed3f6';

const P07_SQL = `WITH tables AS (
    SELECT * FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($1::text[])
  ), delta_tables AS (
    SELECT * FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($2::text[])
  ), core_tables AS (
    -- The request aggregate itself. It is NOT part of the P07 delta, and the P05
    -- pins cannot answer for it on a P07 schema (the chain legitimately changed
    -- consent_records, request_events and reference_entry_versions), so the P07
    -- The request chain the P07 chain builds on. It is not a P07 delta, but the P05
    -- pins cannot answer for it on a P07 schema, so this section measures the SAME
    -- set the P05 profiles measure (P05_CHAIN_TABLES). Without it a dropped
    -- request_aggregate_complete on foundation.requests — or a no-op
    -- request_history_payload_guard, or a table-wide read on customers — would leave
    -- the profile "ready" while S3 rejected the identical drift.
  SELECT * FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($7::text[])
  ), core_functions AS (
    -- Trigger functions of the core relations PLUS the named guards the P05 profiles
    -- pin: a no-op replacement of a guard that no trigger on a core table uses would
    -- otherwise be invisible.
    SELECT p.* FROM pg_proc p WHERE p.pronamespace='foundation'::regnamespace
      AND (p.proname=ANY($9::text[]) OR p.oid IN (SELECT tgfoid FROM pg_trigger
        WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM core_tables)))
  ), columns AS (
    SELECT t.relname,a.*,p.typname,pg_get_expr(d.adbin,d.adrelid) AS default_expr
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid JOIN pg_type p ON p.oid=a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  ), delta_columns AS (
    SELECT t.relname,a.*,p.typname,pg_get_expr(d.adbin,d.adrelid) AS default_expr
    FROM delta_tables t JOIN pg_attribute a ON a.attrelid=t.oid JOIN pg_type p ON p.oid=a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped AND t.relname||'.'||a.attname=ANY($3::text[])
  ), triggers AS (
    SELECT g.* FROM pg_trigger g WHERE NOT g.tgisinternal AND g.tgrelid IN (SELECT oid FROM tables)
  ), delta_triggers AS (
    -- EVERY trigger on a delta table, not only the named ones. Disabling
    -- request_effect_complete is a real capability change (an incomplete effect chain
    -- would then commit) and the P05 profiles reject it, so a name list cannot be the
    -- selector here.
    SELECT g.* FROM pg_trigger g WHERE NOT g.tgisinternal AND g.tgrelid IN (SELECT oid FROM delta_tables)
  ), delta_indexes AS (
    SELECT i.* FROM pg_index i WHERE i.indrelid IN (SELECT oid FROM delta_tables)
  ), functions AS (
    SELECT p.* FROM pg_proc p WHERE p.pronamespace='foundation'::regnamespace AND p.proname=ANY($6::text[])
  ), metadata(category,name,shape) AS (    SELECT 'table',t.relname,jsonb_build_array(pg_get_userbyid(t.relowner),t.relkind,t.relpersistence,
      t.relrowsecurity,t.relforcerowsecurity)
    FROM tables t
    UNION ALL
    SELECT 'column',a.relname||'.'||a.attname,jsonb_build_array(a.attnum,a.typname,a.atttypmod,a.attnotnull,
      a.attidentity,a.attgenerated,a.default_expr)
    FROM columns a
    UNION ALL
    SELECT 'delta_column',a.relname||'.'||a.attname,jsonb_build_array(a.attnum,a.typname,a.atttypmod,a.attnotnull,
      a.attidentity,a.attgenerated,a.default_expr)
    FROM delta_columns a
    UNION ALL
    SELECT 'constraint',k.conname,jsonb_build_array(k.conrelid::regclass::text,k.contype,k.convalidated,
      k.condeferrable,k.condeferred,pg_get_constraintdef(k.oid))
    FROM pg_constraint k WHERE k.conrelid IN (SELECT oid FROM tables) OR k.conname=ANY($4::text[])
    UNION ALL
    SELECT 'index',c.relname,jsonb_build_array(i.indisvalid,i.indisready,i.indisunique,pg_get_indexdef(c.oid))
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE i.indrelid IN (SELECT oid FROM tables) OR c.relname=ANY($5::text[])
    UNION ALL
    SELECT 'trigger',g.tgname,jsonb_build_array(g.tgrelid::regclass::text,g.tgenabled,pg_get_triggerdef(g.oid))
    FROM triggers g
    UNION ALL
    SELECT 'delta_trigger',g.tgname,jsonb_build_array(g.tgrelid::regclass::text,g.tgenabled,pg_get_triggerdef(g.oid))
    FROM delta_triggers g
    UNION ALL
    SELECT 'delta_index',c.relname,jsonb_build_array(i.indisvalid,i.indisready,i.indisunique,pg_get_indexdef(c.oid))
    FROM delta_indexes i JOIN pg_class c ON c.oid=i.indexrelid
    UNION ALL
    SELECT 'function',p.proname,jsonb_build_array(pg_get_userbyid(p.proowner),p.prosecdef,p.proconfig,p.provolatile,
      p.proisstrict,pg_get_function_identity_arguments(p.oid),
      encode(sha256(convert_to(replace(p.prosrc,chr(13),''),'UTF8')),'hex'))
    FROM functions p
    -- The request aggregate the P07 chain builds on: its shape, its guards and their
    -- bodies are part of "this P07 database is the reviewed one".
    UNION ALL
    SELECT 'core_column',t.relname||'.'||a.attname,jsonb_build_array(a.attnum,ty.typname,a.atttypmod,a.attnotnull,
      a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid))
    FROM core_tables t JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
    JOIN pg_type ty ON ty.oid=a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    UNION ALL
    SELECT 'core_constraint',k.conrelid::regclass::text||'.'||k.conname,
      jsonb_build_array(k.contype,k.convalidated,k.condeferrable,k.condeferred,pg_get_constraintdef(k.oid))
    FROM pg_constraint k WHERE k.conrelid IN (SELECT oid FROM core_tables)
    UNION ALL
    SELECT 'core_index',c.relname,jsonb_build_array(i.indisvalid,i.indisready,i.indisunique,pg_get_indexdef(c.oid))
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid IN (SELECT oid FROM core_tables)
    UNION ALL
    SELECT 'core_trigger',g.tgname,jsonb_build_array(g.tgrelid::regclass::text,g.tgenabled,pg_get_triggerdef(g.oid))
    FROM pg_trigger g WHERE NOT g.tgisinternal AND g.tgrelid IN (SELECT oid FROM core_tables)
    UNION ALL
    SELECT 'core_function',p.proname,jsonb_build_array(pg_get_userbyid(p.proowner),p.prosecdef,p.proconfig,
      p.provolatile,p.proisstrict,pg_get_function_identity_arguments(p.oid),
      encode(sha256(convert_to(replace(p.prosrc,chr(13),''),'UTF8')),'hex'))
    FROM core_functions p
    -- Owner and row security of the core relations. Without these a widened grant or
    -- an enabled RLS policy on foundation.requests would leave the profile "ready":
    -- the S3 probe rejects exactly that, so P07 readiness would be weaker than the
    -- answer it replaces.
    UNION ALL
    SELECT 'core_relation',t.relname,jsonb_build_array(pg_get_userbyid(t.relowner),t.relkind,t.relpersistence,
      t.relrowsecurity,t.relforcerowsecurity,
      -- relhasrules catches a rewrite rule that makes INSERT ... RETURNING fail with
      -- 0A000; relispartition/relam catch an inheritance child or a changed access
      -- method, both of which S1 measures on the same relations.
      t.relhasrules,t.relispartition,t.relam)
    FROM core_tables t
    UNION ALL
    -- Rewrite rules by name and body. A DO INSTEAD NOTHING rule is a capability
    -- change on the write path, and pg_rewrite is where it lives.
    SELECT 'core_rule',c.relname||'.'||r.rulename,jsonb_build_array(r.ev_type,r.is_instead,
      pg_get_ruledef(r.oid))
    FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class
    WHERE c.relnamespace='foundation'::regnamespace AND c.relname=ANY($7::text[])
    UNION ALL
    -- Inheritance children. A child of requests accepts rows into the aggregate
    -- without going through request_aggregate_complete.
    SELECT 'core_inherit',p.relname||'->'||c.relname,jsonb_build_array(c.relhassubclass)
    FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid JOIN pg_class p ON p.oid=i.inhparent
    WHERE p.relnamespace='foundation'::regnamespace AND p.relname=ANY($7::text[])
  ), grants AS (
    SELECT a.relname||'.'||a.attname AS name,jsonb_build_array(
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'SELECT'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'INSERT'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'UPDATE'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')) AS shape
    FROM columns a
  ), core_grants AS (
    -- The same question for the core relations' columns: the runtime's exact surface
    -- there is part of the contract too (it must not gain table-wide read on PII).
    SELECT t.relname||'.'||a.attname AS name,jsonb_build_array(
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'SELECT'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'INSERT'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'UPDATE'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')) AS shape
    FROM core_tables t JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
  ), table_acl AS (
    SELECT t.relname AS name,jsonb_build_array(pg_get_userbyid(t.relowner),
      has_table_privilege('fixlevelup_runtime',t.oid,'SELECT'),
      has_table_privilege('fixlevelup_runtime',t.oid,'INSERT'),
      has_table_privilege('fixlevelup_runtime',t.oid,'UPDATE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'DELETE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'TRUNCATE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'REFERENCES'),
      has_table_privilege('fixlevelup_runtime',t.oid,'TRIGGER'),
      has_table_privilege('fixlevelup_runtime',t.oid,'MAINTAIN'),
      has_table_privilege('fixlevelup_runtime',t.oid,'SELECT WITH GRANT OPTION'),
      has_table_privilege('fixlevelup_runtime',t.oid,'INSERT WITH GRANT OPTION'),
      has_table_privilege('fixlevelup_runtime',t.oid,'UPDATE WITH GRANT OPTION')) AS shape
    FROM tables t
  ), core_table_acl AS (
    SELECT t.relname AS name,jsonb_build_array(pg_get_userbyid(t.relowner),
      has_table_privilege('fixlevelup_runtime',t.oid,'SELECT'),
      has_table_privilege('fixlevelup_runtime',t.oid,'INSERT'),
      has_table_privilege('fixlevelup_runtime',t.oid,'UPDATE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'DELETE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'TRUNCATE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'REFERENCES'),
      has_table_privilege('fixlevelup_runtime',t.oid,'TRIGGER'),
      has_table_privilege('fixlevelup_runtime',t.oid,'MAINTAIN'),
      has_table_privilege('fixlevelup_runtime',t.oid,'SELECT WITH GRANT OPTION'),
      has_table_privilege('fixlevelup_runtime',t.oid,'INSERT WITH GRANT OPTION'),
      has_table_privilege('fixlevelup_runtime',t.oid,'UPDATE WITH GRANT OPTION')) AS shape
    FROM core_tables t
  ), delta_table_acl AS (
    -- The runtime's own surface on the delta tables. public_acl/other_acl cover
    -- third parties; this covers the runtime, so a table-wide DELETE on
    -- request_events is drift even though the table is no longer in the core list.
    SELECT t.relname AS name,jsonb_build_array(pg_get_userbyid(t.relowner),
      has_table_privilege('fixlevelup_runtime',t.oid,'SELECT'),
      has_table_privilege('fixlevelup_runtime',t.oid,'INSERT'),
      has_table_privilege('fixlevelup_runtime',t.oid,'UPDATE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'DELETE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'TRUNCATE'),
      has_table_privilege('fixlevelup_runtime',t.oid,'REFERENCES'),
      has_table_privilege('fixlevelup_runtime',t.oid,'TRIGGER'),
      has_table_privilege('fixlevelup_runtime',t.oid,'MAINTAIN'),
      has_table_privilege('fixlevelup_runtime',t.oid,'SELECT WITH GRANT OPTION'),
      has_table_privilege('fixlevelup_runtime',t.oid,'INSERT WITH GRANT OPTION'),
      has_table_privilege('fixlevelup_runtime',t.oid,'UPDATE WITH GRANT OPTION')) AS shape
    FROM delta_tables t
  ), delta_grants AS (
    -- The same for the delta tables' COLUMNS. Granting UPDATE(details) on
    -- request_events is an append-only violation that no table-level flag shows.
    SELECT t.relname||'.'||a.attname AS name,jsonb_build_array(
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'SELECT'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'INSERT'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'UPDATE'),
      has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')) AS shape
    FROM delta_tables t JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
  ), public_acl AS (
    SELECT c.relname AS name,jsonb_build_array(x.privilege_type) AS shape
    FROM tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x
    WHERE x.grantee=0
    UNION ALL
    SELECT c.relname||'.'||a.attname,jsonb_build_array(y.privilege_type)
    FROM tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN LATERAL aclexplode(a.attacl) y WHERE y.grantee=0
    UNION ALL
    SELECT c.relname,jsonb_build_array(x.privilege_type)
    FROM core_tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x
    WHERE x.grantee=0
    UNION ALL
    SELECT c.relname||'.'||a.attname,jsonb_build_array(y.privilege_type)
    FROM core_tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN LATERAL aclexplode(a.attacl) y WHERE y.grantee=0
    -- The delta tables too. consent_records now carries the channel owner and
    -- reference_entry_versions is the fence the S1 probe measures; a PUBLIC right
    -- on either would be a real leak and is not visible anywhere else.
    UNION ALL
    SELECT c.relname,jsonb_build_array(x.privilege_type)
    FROM delta_tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x
    WHERE x.grantee=0
    UNION ALL
    SELECT c.relname||'.'||a.attname,jsonb_build_array(y.privilege_type)
    FROM delta_tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN LATERAL aclexplode(a.attacl) y WHERE y.grantee=0
  ), other_acl AS (
    SELECT c.relname AS name,jsonb_build_array(pg_get_userbyid(x.grantor),
      CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,x.privilege_type,x.is_grantable) AS shape
    FROM tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x
    WHERE x.grantee NOT IN (0,(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'),c.relowner)
    UNION ALL
    SELECT c.relname,jsonb_build_array(pg_get_userbyid(x.grantor),
      CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,x.privilege_type,x.is_grantable)
    FROM core_tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x
    WHERE x.grantee NOT IN (0,(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'),c.relowner)
    UNION ALL
    SELECT c.relname,jsonb_build_array(pg_get_userbyid(x.grantor),
      CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,x.privilege_type,x.is_grantable)
    FROM delta_tables c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) x
    WHERE x.grantee NOT IN (0,(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'),c.relowner)
    -- A COLUMN grant to a third role is the same leak as a table grant and is
    -- invisible in relacl, so the column ACLs are exploded too (the P05 probe has
    -- the same two branches for the same reason).
    UNION ALL
    SELECT c.relname||'.'||a.attname,jsonb_build_array(pg_get_userbyid(y.grantor),
      CASE WHEN y.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(y.grantee) END,y.privilege_type,y.is_grantable)
    FROM tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN LATERAL aclexplode(a.attacl) y
    WHERE y.grantee NOT IN (0,(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'),c.relowner)
    UNION ALL
    SELECT c.relname||'.'||a.attname,jsonb_build_array(pg_get_userbyid(y.grantor),
      CASE WHEN y.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(y.grantee) END,y.privilege_type,y.is_grantable)
    FROM core_tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN LATERAL aclexplode(a.attacl) y
    WHERE y.grantee NOT IN (0,(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'),c.relowner)
    UNION ALL
    SELECT c.relname||'.'||a.attname,jsonb_build_array(pg_get_userbyid(y.grantor),
      CASE WHEN y.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(y.grantee) END,y.privilege_type,y.is_grantable)
    FROM delta_tables c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN LATERAL aclexplode(a.attacl) y
    WHERE y.grantee NOT IN (0,(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'),c.relowner)
  ), function_acl AS (
    -- EXECUTE on a guard is measured for PARITY with the P05 profiles, which refuse
    -- the same drift: a granted EXECUTE is a capability the reviewed schema does not
    -- contain, even though PostgreSQL refuses to call a trigger function directly
    -- (0A000) and the body is SECURITY INVOKER either way. Only names are hashed,
    -- never OIDs, so the fact is stable across a dump/restore.
    SELECT p.proname AS name,jsonb_build_array(pg_get_userbyid(x.grantor),
      CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,x.privilege_type,x.is_grantable) AS shape
    FROM (SELECT * FROM functions UNION ALL SELECT * FROM core_functions) p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
    WHERE x.grantee <> p.proowner
  ), catalog_codes AS (
    -- The permission catalogue the intake path actually consults. S3 pins the same
    -- rows, and service.ts refuses with the authorization port if requests.create is
    -- gone — so a deactivated code must not read as "ready".
    SELECT 'permission',code,jsonb_build_array(module,description,active,protected)
    FROM foundation.permissions WHERE code=ANY($8::text[])
  ), sequences AS (
    -- The public-number sequence is on the intake WRITE path: losing USAGE on it
    -- makes every request creation fail with 42501 while the schema still looks
    -- intact. S3 pins the same object for exactly that reason.
    SELECT 'sequence',s.relname,jsonb_build_array(pg_get_userbyid(s.relowner),
      has_sequence_privilege('fixlevelup_runtime',s.oid,'USAGE'),
      has_sequence_privilege('fixlevelup_runtime',s.oid,'SELECT,UPDATE'),
      -- The parameters are part of the contract: a CYCLE or a changed increment
      -- silently breaks the public-number series, and S1 measures the same object.
      q.seqtypid::regtype::text,q.seqstart,q.seqincrement,q.seqmax,q.seqmin,q.seqcache,q.seqcycle,
      (SELECT coalesce(jsonb_agg(jsonb_build_array(pg_get_userbyid(a.grantor),
          CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
          a.privilege_type,a.is_grantable)
        ORDER BY (CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END) COLLATE "C",
          a.privilege_type COLLATE "C"),'[]'::jsonb)
        FROM aclexplode(coalesce(s.relacl,acldefault('S',s.relowner))) a)) AS shape
    FROM pg_class s JOIN pg_sequence q ON q.seqrelid=s.oid
    WHERE s.relname=ANY($10::text[])
      AND s.relnamespace='foundation'::regnamespace
  ), policies AS (
    -- A row-security policy is inert until RLS is enabled, but the pair (policy,
    -- enabled) is the reviewed state: S3 rejects a policy on a relation it measures,
    -- so P07 does too. The predicate itself is hashed, not its OID.
    SELECT 'policy',c.relname||'.'||p.polname,jsonb_build_array(p.polcmd,p.polpermissive,
      pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid),
      (SELECT coalesce(jsonb_agg(pg_get_userbyid(r) ORDER BY pg_get_userbyid(r) COLLATE "C"),'[]'::jsonb)
        FROM unnest(p.polroles) r))
    FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
    WHERE c.relnamespace='foundation'::regnamespace
      AND c.relname=ANY($11::text[])
  ), checked AS (
    SELECT * FROM metadata
    UNION ALL SELECT 'grant',name,shape FROM grants
    UNION ALL SELECT 'core_grant',name,shape FROM core_grants
    UNION ALL SELECT 'table_acl',name,shape FROM table_acl
    UNION ALL SELECT 'core_table_acl',name,shape FROM core_table_acl
    UNION ALL SELECT 'delta_table_acl',name,shape FROM delta_table_acl
    UNION ALL SELECT 'delta_grant',name,shape FROM delta_grants
    UNION ALL SELECT 'public_acl',name,shape FROM public_acl
    UNION ALL SELECT 'other_acl',name,shape FROM other_acl
    UNION ALL SELECT 'function_acl',name,shape FROM function_acl
    UNION ALL SELECT * FROM catalog_codes
    UNION ALL SELECT * FROM sequences
    UNION ALL SELECT * FROM policies
  )
  SELECT encode(sha256(convert_to((SELECT jsonb_agg(jsonb_build_array(category,name,shape)
      ORDER BY category COLLATE "C",name COLLATE "C",shape::text COLLATE "C")::text FROM checked),'UTF8')),'hex') AS metadata,
    NOT pg_catalog.pg_is_in_recovery()
    AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname='fixlevelup_runtime'))
    AND NOT has_schema_privilege('fixlevelup_runtime','foundation','CREATE')
    AND NOT has_database_privilege('fixlevelup_runtime',current_database(),'CREATE,TEMP')
    AND NOT has_table_privilege('fixlevelup_runtime','foundation._prisma_migrations',
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    AND NOT has_any_column_privilege('fixlevelup_runtime','foundation._prisma_migrations',
      'SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit
      FROM pg_roles WHERE rolname='fixlevelup_runtime')
    -- The measured sets must be COMPLETE, not merely present: a dropped table or
    -- function would otherwise shrink the digest for the "right" reason and the
    -- profile would compare a smaller fact to a pin it can never match — or worse,
    -- to a pin of the smaller fact. The expected sizes come from the lists passed
    -- to this query, so a slice that adds an object cannot forget to update a
    -- hard-coded count.
    AND (SELECT count(*) FROM tables) = coalesce(array_length($1::text[],1),0)
    AND (SELECT count(*) FROM functions) = coalesce(array_length($6::text[],1),0)
    AND NOT EXISTS(SELECT FROM tables t WHERE has_table_privilege('fixlevelup_runtime',t.oid,
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'))
    -- The core relations are NOT given the same blanket refusal: the P05 contract
    -- legitimately grants table-level rights on some of them (e.g.
    -- service_area_district_coverage), and the reviewed set is pinned exactly by
    -- core_table_acl above. A blanket predicate here would reject the reviewed
    -- schema, which is why the digest — not a heuristic — carries that question.
    AS compatible`;

const P07_ENFORCEMENT_SQL = `WITH tables AS (
    SELECT * FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($1::text[])
  ), delta_tables AS (
    SELECT * FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($2::text[])
  ), fk_tables AS (
    SELECT oid FROM tables UNION ALL SELECT oid FROM delta_tables
    UNION ALL SELECT oid FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($4::text[])
  ), funcs AS (
    SELECT p.* FROM pg_catalog.pg_proc p WHERE p.pronamespace='foundation'::regnamespace
      AND (p.proname=ANY($3::text[]) OR p.oid IN (
        SELECT tgfoid FROM pg_catalog.pg_trigger WHERE NOT tgisinternal
          AND tgrelid IN (SELECT oid FROM tables UNION ALL SELECT oid FROM delta_tables)))
  ), facts(section,name,value) AS (
    SELECT 'function',n.nspname||'.'||p.proname,jsonb_build_array(pg_get_userbyid(p.proowner),
      replace(pg_get_functiondef(p.oid),chr(13)||chr(10),chr(10)),p.prokind,p.proleakproof,p.proparallel,p.proisstrict,
      pg_get_function_identity_arguments(p.oid))
      FROM funcs p JOIN pg_namespace n ON n.oid=p.pronamespace
    UNION ALL SELECT 'relation',r.relname,jsonb_build_array(r.relkind,r.relpersistence,r.relrowsecurity,r.relforcerowsecurity)
      FROM (SELECT * FROM tables UNION ALL SELECT * FROM delta_tables) r
    UNION ALL SELECT 'column',t.relname||'.'||a.attname,jsonb_build_array(a.attnum,p.typname,a.atttypmod,a.attnotnull,
      a.attidentity,a.attgenerated)
      FROM (SELECT * FROM tables UNION ALL SELECT * FROM delta_tables) t
      JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
      JOIN pg_type p ON p.oid=a.atttypid
    UNION ALL SELECT 'constraint',k.conrelid::regclass::text||'.'||k.conname,
      jsonb_build_array(k.contype,k.convalidated,k.condeferrable,k.condeferred,pg_get_constraintdef(k.oid))
      FROM pg_constraint k WHERE k.conrelid IN (SELECT oid FROM tables UNION ALL SELECT oid FROM delta_tables)
    UNION ALL SELECT 'ri',k.conrelid::regclass::text||'.'||k.conname,
      jsonb_build_array(g.tgrelid::regclass::text,g.tgtype,g.tgenabled,g.tgdeferrable,g.tginitdeferred,
        g.tgisinternal,n.nspname,p.proname)
      FROM pg_constraint k JOIN pg_trigger g ON g.tgconstraint=k.oid JOIN pg_proc p ON p.oid=g.tgfoid
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE k.contype='f'
        AND (k.conrelid IN (SELECT oid FROM fk_tables) OR k.confrelid IN (SELECT oid FROM fk_tables))
    UNION ALL SELECT 'index',i.indexrelid::regclass::text,
      jsonb_build_array(i.indisvalid,i.indisready,i.indislive,i.indisunique,i.indimmediate,pg_get_indexdef(i.indexrelid))
      FROM pg_index i WHERE i.indrelid IN (SELECT oid FROM tables)
    UNION ALL SELECT 'trigger',g.tgname,jsonb_build_array(g.tgrelid::regclass::text,g.tgtype,g.tgenabled,
      g.tgdeferrable,g.tginitdeferred,pg_get_triggerdef(g.oid))
      FROM pg_trigger g WHERE NOT g.tgisinternal AND g.tgrelid IN (SELECT oid FROM tables)
  )
  SELECT encode(sha256(convert_to((SELECT jsonb_agg(jsonb_build_array(section,name,value)
      ORDER BY section COLLATE "C",name COLLATE "C",value::text COLLATE "C")::text FROM facts),'UTF8')),'hex') AS enforcement`;

/**
 * Pins measured on a clean PostgreSQL 18.7 chain through `P07_04_HEAD` (`001..037`),
 * on a disposable database with the reviewed database ACL.
 */
export const P07_04_PINS = Object.freeze({
  metadata: '4d14e26a5a939d7d2167bdfbdc68c6cf58af60b851ab78e7cfdc1da4bff26f92',
  enforcement: 'd5f7ad30c302020a464d1a28fa42556b77a86b825ab507691a9b284537b6b1ea',
});

/**
 * Pins measured on a clean PostgreSQL 18.7 chain through `P07_HEAD`, on a
 * disposable database with the reviewed database ACL (PUBLIC revoked, CONNECT
 * granted to the two roles). An empty pin is a refusal, not a pass.
 */
const P07_PINS = Object.freeze({
  metadata: 'e53ea5a495bc95b5aae3230a92e4ec41c65e2fd3456e1e32129e477fd7c9dd43',
  enforcement: '6d21195d9252803e4b6018a6270355fcf31394f0eeda798f4f87f3377c9d0181',
});

export const P07_PHYSICAL_CONTRACT_DIGEST = createHash('sha256')
  .update(`p07/physical-contract/v1\n${P07_PINS.metadata}\n${P07_PINS.enforcement}`, 'utf8')
  .digest('hex');

export interface P07Measurement {
  readonly metadata: string | undefined;
  readonly enforcement: string | undefined;
  readonly compatible: boolean;
}

async function readP07SliceMetadata(
  client: CatalogClient,
  tables: readonly string[],
  functions: readonly string[],
  catalogCodes: readonly string[],
  policyTables: readonly string[],
): Promise<P07Measurement> {
  const { rows: [facts] } = await client.query<{ metadata: string; compatible: boolean }>(P07_SQL, [
    tables, P07_P05_DELTA.tables, P07_P05_DELTA.columns,
    P07_P05_DELTA.constraints, P07_P05_DELTA.indexes, functions,
    P07_P05_DELTA.coreTables, catalogCodes, P07_P05_DELTA.coreFunctions,
    P07_SEQUENCES, policyTables,
  ]);
  const { rows: [enforcement] } = await client.query<{ enforcement: string }>(P07_ENFORCEMENT_SQL,
    [tables, P07_P05_DELTA.tables, functions, P07_P05_DELTA.coreTables]);
  return { metadata: facts?.metadata, enforcement: enforcement?.enforcement, compatible: facts?.compatible === true };
}

export async function readP07Metadata(client: CatalogClient): Promise<P07Measurement> {
  return readP07SliceMetadata(client, P07_TABLES, P07_FUNCTIONS, P07_CATALOG_CODES, P07_POLICY_TABLES);
}

export async function readP07_04Metadata(client: CatalogClient): Promise<P07Measurement> {
  return readP07SliceMetadata(client, P07_04_TABLES, P07_04_FUNCTIONS, P07_04_CATALOG_CODES, P07_04_POLICY_TABLES);
}

/**
 * The P07 profile is admitted only when the physical contract matches the pins and
 * the runtime holds no table-level privilege on any P07 table. A drift in either
 * half fails closed.
 *
 * When zero post-04 objects (`038..042`) exist, the database is measured against the
 * `001..037` (`P07_04_HEAD`) pins; if any post-04 object is present, it is measured
 * against the full `001..042` (`P07_HEAD`) pins.
 *
 * The launcher proves migration history over its operator connection. Runtime
 * readiness and pool guards use this physical check without reading the journal.
 */
export async function probeP07Catalog(client: CatalogClient): Promise<boolean> {
  try {
    const { rows: [postCheck] } = await client.query<{ has_post_04: boolean }>(`SELECT (
        EXISTS (SELECT 1 FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname=ANY($1::text[]))
        OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='foundation'::regnamespace AND proname=ANY($2::text[]))
        OR EXISTS (SELECT 1 FROM foundation.permissions WHERE code=ANY($3::text[]))
      ) AS has_post_04`,
    [P07_POST_04_TABLES, P07_POST_04_FUNCTIONS,
      [...P07_CHANNEL_CATALOG_CODES, ...P07_CLOUD_WITNESS_CATALOG_CODES, ...P07_045_CATALOG_CODES]]);
    const hasPost04 = postCheck?.has_post_04 === true;
    const measured = hasPost04 ? await readP07Metadata(client) : await readP07_04Metadata(client);
    const pins = hasPost04 ? P07_PINS : P07_04_PINS;
    const tables = hasPost04 ? P07_TABLES : P07_04_TABLES;
    if (!measured.compatible) { return false; }
    if (measured.metadata !== pins.metadata || measured.enforcement !== pins.enforcement) { return false; }
    // Column-level grants are pinned by the digest; table-level rights are checked
    // explicitly on the P07 tables so the reason for a refusal is never ambiguous.
    // The CORE relations are deliberately not swept here: the P05 contract grants
    // table-level rights on some of them (service_area_district_coverage), and the
    // reviewed set — including which of them may be swept — is pinned exactly by
    // `core_table_acl` in the digest.
    const broad = await client.query<{ elevated: boolean }>(`SELECT EXISTS (SELECT FROM pg_class c
      WHERE c.relnamespace='foundation'::regnamespace AND c.relname=ANY($1::text[])
        AND has_table_privilege('fixlevelup_runtime',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')) AS elevated`,
    [tables]);
    return broad.rows[0]?.elevated === false;
  } catch { return false; }
}

/** Review every journal row over the trusted operator connection. */
export async function p07HistoryHeadMatches(client: CatalogClient): Promise<boolean> {
  try {
    const { rows: [history] } = await client.query<{ count: number; complete: boolean | null; digest: string | null }>(`SELECT
        count(*)::int AS count,
        bool_and(finished_at IS NOT NULL AND isfinite(finished_at)
          AND rolled_back_at IS NULL AND applied_steps_count=1 AND logs IS NULL) AS complete,
        encode(sha256(convert_to(string_agg(migration_name||':'||checksum,chr(10)
          ORDER BY migration_name COLLATE "C"),'UTF8')),'hex') AS digest
      FROM foundation._prisma_migrations`);
    return history?.count === P07_EXPECTED_MIGRATION_COUNT && history.complete === true
      && history.digest === P07_HISTORY_MANIFEST_DIGEST;
  } catch { return false; }
}

/** Verify migrations 001..037 up to `P07_04_HEAD` are cleanly applied. */
export async function p07_04HistoryAtLeast(client: CatalogClient): Promise<boolean> {
  try {
    const idx = P07_MIGRATIONS.indexOf(P07_04_HEAD);
    if (idx < 0) { return false; }
    const expectedCount = 24 + idx + 1;
    const { rows: [history] } = await client.query<{ count: number; complete: boolean | null; has_head: boolean; digest: string | null }>(`SELECT
        count(*)::int AS count,
        bool_and(finished_at IS NOT NULL AND isfinite(finished_at)
          AND rolled_back_at IS NULL AND applied_steps_count = 1 AND logs IS NULL) AS complete,
        bool_or(migration_name = $1) AS has_head,
        encode(sha256(convert_to(string_agg(migration_name||':'||checksum,chr(10)
          ORDER BY migration_name COLLATE "C"),'UTF8')),'hex') AS digest
      FROM foundation._prisma_migrations
      WHERE migration_name <= $1`, [P07_04_HEAD]);
    return history?.count === expectedCount && history.complete === true
      && history.has_head && history.digest === P07_04_HISTORY_MANIFEST_DIGEST;
  } catch { return false; }
}

/**
 * The complete P07 physical question, and the single composition every caller
 * must use: the P05 slice measured as the P07 family left it
 * (`LegacyReadinessProbes` with `'P07'`), the P03 catalog slice, and the P07 delta
 * itself.
 *
 * Composing only `probeP07Catalog` is a real defect, not a shortcut: that probe
 * measures the P07 tables and the declared delta objects and nothing else, so
 * a drift in a P05 object the P07 migrations never touched would stop blocking
 * readiness. The verifier (`verifyPhysicalProfile`) and the runtime readiness
 * probes both go through this function so they cannot answer differently.
 */
export async function probeP07Family(client: CatalogClient, database: string,
  inspector: 'fixlevelup_runtime' | 'fixlevelup_migrator' = 'fixlevelup_runtime'): Promise<boolean> {
  try {
    const probes = new LegacyReadinessProbes(client, database, true, inspector, 'P07');
    if (!await probes.ready() || !await probes.catalogManagementReady()) { return false; }
    return await probeP07Catalog(client);
  } catch { return false; }
}

/** The pins a reviewed P07 schema must match; exported for the test oracle. */
export const P07_PROFILE_PINS = P07_PINS;
