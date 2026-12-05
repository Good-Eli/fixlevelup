/**
 * P07-04a · Three-layer RevocationRuntimeGate & full-journal RevocationReconciler
 * (docs/P07-04-CONTRACT.md §5.2, §11.3).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { deny, type RequestFailureCode } from '../../requests/intake/errors.js';
import { fenceClientFileGrantsForConsent } from '../../files/client-files/access.js';
import type { RevocationJournalEntry, RevocationJournalPort, RevocationScopeKind,
  RevocationWatermark } from './port.js';

export class RevocationRuntimeGate {
  private inMemoryBootToken: string | null = null;
  private lastCommittedFenceId: string | null = null;

  get bootToken(): string | null {
    return this.inMemoryBootToken;
  }

  markReady(bootToken: string): void {
    this.inMemoryBootToken = bootToken;
  }

  resetInMemory(): void {
    this.inMemoryBootToken = null;
    this.lastCommittedFenceId = null;
  }

  recordCommittedFence(correlationId: string): void {
    this.lastCommittedFenceId = correlationId;
  }

  /**
   * Fail-closed check: verifies inMemoryBootToken matches DB `restore_reconciliation_state`
   * (`runtime_ready = true`, `reconciled_db_oid`, `reconciled_postmaster_start`) and that
   * `lastCommittedFenceId` (if any) is still present in `restore_fence_applied`.
   */
  async assertRuntimeReady(client: PoolClient): Promise<void> {
    if (this.inMemoryBootToken === null) {
      return deny('NOT_FOUND');
    }
    const { rows: [state] } = await client.query<{
      runtime_ready: boolean;
      boot_token: string | null;
      db_matches: boolean;
      fence_ok: boolean;
    }>(`
      SELECT r.runtime_ready,
             r.boot_token::text AS boot_token,
             (r.reconciled_db_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
              AND r.reconciled_postmaster_start = pg_catalog.pg_postmaster_start_time()) AS db_matches,
             ($2::uuid IS NULL OR EXISTS (
               SELECT 1 FROM foundation.restore_fence_applied f WHERE f.correlation_id = $2::uuid
             )) AS fence_ok
        FROM foundation.restore_reconciliation_state r
       WHERE r.singleton = true
         AND r.boot_token = $1::uuid`,
    [this.inMemoryBootToken, this.lastCommittedFenceId]);
    if (!state || !state.runtime_ready || state.boot_token !== this.inMemoryBootToken || !state.db_matches || !state.fence_ok) {
      return deny('NOT_FOUND');
    }
  }

  async hasUnresolvedScope(
    client: PoolClient,
    scopeKind: RevocationScopeKind,
    scopeId: string,
    auxRequestId?: string,
  ): Promise<boolean> {
    const { rows } = await client.query(
      `SELECT 1 FROM foundation.restore_unresolved_scopes
        WHERE scope_kind = $1 AND scope_id = $2::uuid
          AND ($3::uuid IS NULL OR aux_request_id = $3::uuid)
        LIMIT 1`,
      [scopeKind, scopeId, auxRequestId ?? null],
    );
    return rows.length > 0;
  }

  async assertScopeResolved(
    client: PoolClient,
    scopeKind: RevocationScopeKind,
    scopeId: string,
    refusal: RequestFailureCode = 'NOT_FOUND',
    auxRequestId?: string,
  ): Promise<void> {
    if (await this.hasUnresolvedScope(client, scopeKind, scopeId, auxRequestId)) {
      return deny(refusal);
    }
  }
}

/**
 * Reset `restore_reconciliation_state` during DB restore before runtime connections open
 * (Layer 1 of RevocationRuntimeGate, §11.3).
 */
export async function resetRestoreReconciliationState(migratorClient: PoolClient): Promise<void> {
  await migratorClient.query(
    `UPDATE foundation.restore_reconciliation_state
        SET runtime_ready = false, boot_token = NULL
      WHERE singleton = true`,
  );
}

async function applyCommittedFence(client: PoolClient, entry: RevocationJournalEntry): Promise<void> {
  const inserted = await client.query(
    `INSERT INTO foundation.restore_fence_applied(correlation_id, scope_kind, scope_id, aux_request_id, fence_kind, fence_value)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (correlation_id) DO NOTHING`,
    [entry.correlationId, entry.scopeKind, entry.scopeId, entry.auxRequestId, entry.fenceKind, entry.fenceValue],
  );
  if (inserted.rowCount !== 1) { return; }

  switch (entry.scopeKind) {
    case 'MEMBERSHIP': {
      const { rows: [closed] } = await client.query<{ group_id: string }>(`
        UPDATE foundation.history_group_memberships
           SET left_at = GREATEST(clock_timestamp(), joined_at + interval '1 microsecond')
         WHERE id = $1::uuid AND left_at IS NULL
        RETURNING group_id`, [entry.scopeId]);
      if (closed) {
        await client.query(
          `UPDATE foundation.history_groups SET state_version = state_version + 1 WHERE id = $1::uuid`,
          [closed.group_id],
        );
        await client.query(`
          UPDATE foundation.history_group_invitations i
             SET state = 'SUPERSEDED', closed_at = clock_timestamp(), close_reason = 'COMPOSITION_CHANGED'
            FROM foundation.history_groups g
           WHERE i.group_id = g.id
             AND i.group_id = $1::uuid
             AND i.state = 'PENDING'
             AND i.destination_version <> g.state_version`,
        [closed.group_id]);
      }
      break;
    }
    case 'BINDING': {
      const fenceMap: Record<string, string> = {
        NUMBER_REISSUED: 'NUMBER_REISSUED',
        CONSENT_WITHDRAWN: 'CONSENT_CHANGED',
        CONSENT_CHANGED: 'CONSENT_CHANGED',
        NUMBER_REPLACED: 'NUMBER_CHANGED',
        NUMBER_CHANGED: 'NUMBER_CHANGED',
        CONTINUATION: 'CONTINUATION',
        PRESUBMIT_EXPIRED: 'PRESUBMIT_EXPIRED',
      };
      const mappedReason = fenceMap[entry.fenceValue] ?? 'FENCE_RESTORED';
      await client.query(`
        UPDATE foundation.endpoint_bindings
           SET state = 'REVOKED',
               revoked_at = COALESCE(revoked_at, clock_timestamp()),
               revoke_reason = COALESCE(revoke_reason, $2)
         WHERE id = $1::uuid AND state = 'ACTIVE'`,
      [entry.scopeId, mappedReason]);
      break;
    }
    case 'SETTINGS': {
      await client.query(`
        INSERT INTO foundation.identity_visibility_settings
          (identity_id, address_visible, contacts_visible, files_visible, messages_visible,
           manage_allowed, notify_others, version, updated_at)
        VALUES ($1::uuid, false, false, false, false, false, false, 1, clock_timestamp())
        ON CONFLICT (identity_id) DO UPDATE
           SET address_visible = false,
               contacts_visible = false,
               files_visible = false,
               messages_visible = false,
               manage_allowed = false,
               notify_others = false,
               version = foundation.identity_visibility_settings.version + 1`,
      [entry.scopeId]);
      break;
    }
    case 'CONSENT': {
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, session_id, channel_endpoint_id, document_id, document_version_id, purpose,
           action, legal_basis, source, evidence_ref, supersedes_id)
        SELECT pg_catalog.gen_random_uuid(), c.session_id, c.channel_endpoint_id, c.document_id,
               c.document_version_id, c.purpose, 'REVOKED', c.legal_basis, c.source,
               $2::uuid, c.id
          FROM foundation.consent_records c
         WHERE c.id = $1::uuid
           AND c.action = 'GIVEN'
           AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = c.id)
        ON CONFLICT DO NOTHING`,
      [entry.scopeId, entry.correlationId]);
      const { rows: [hasGrants] } = await client.query<{ exists: boolean }>(`
        SELECT to_regclass('foundation.client_file_access_grants') IS NOT NULL AS exists`);
      if (hasGrants?.exists) {
        await fenceClientFileGrantsForConsent(client, entry.scopeId);
      }
      const { rows: [hasDrafts] } = await client.query<{ exists: boolean }>(`
        SELECT to_regclass('foundation.client_intake_draft') IS NOT NULL AS exists`);
      if (hasDrafts?.exists) {
        const { rows: revokedDrafts } = await client.query<{ id: string }>(`
          UPDATE foundation.client_intake_draft
             SET state = 'REVOKED',
                 closed_at = COALESCE(closed_at, clock_timestamp()),
                 close_reason = COALESCE(close_reason, 'CONSENT_WITHDRAWN')
           WHERE consent_id = $1::uuid
             AND state = 'OPEN'
          RETURNING id`,
        [entry.scopeId]);
        await client.query(`
          UPDATE foundation.client_file_intents
             SET state = 'CANCELLED',
                 closed_at = COALESCE(closed_at, clock_timestamp())
           WHERE (owner_consent_id = $1::uuid OR draft_id = ANY($2::uuid[]))
             AND state IN ('REGISTERED', 'QUARANTINED', 'SANITIZING')`,
        [entry.scopeId, revokedDrafts.map((d) => d.id)]);
      }
      break;
    }
    case 'NUMBER': {
      const reason = entry.fenceKind === 'NUMBER_REISSUED' ? 'REISSUED' : 'SUPERSEDED';
      await client.query(`
        UPDATE foundation.phone_identity_numbers
           SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 microsecond'),
               ended_reason = $2
         WHERE id = $1::uuid AND valid_to IS NULL`,
      [entry.scopeId, reason]);
      break;
    }
    case 'INVITATION': {
      await client.query(`
        UPDATE foundation.history_group_invitations
           SET state = 'SUPERSEDED',
               closed_at = clock_timestamp(),
               close_reason = 'FENCE_RESTORED'
         WHERE id = $1::uuid AND state = 'PENDING'`,
      [entry.scopeId]);
      break;
    }
    case 'CLIENT_FILE': {
      if (entry.auxRequestId === null) { break; }
      const { rows: [has037] } = await client.query<{ exists: boolean }>(`
        SELECT to_regclass('foundation.request_client_files') IS NOT NULL AS exists`);
      if (!has037?.exists) { break; }
      const { rows: [detachedC] } = await client.query<{ intent_id: string }>(`
        UPDATE foundation.request_client_files
           SET state = 'DETACHED',
               detached_at = COALESCE(detached_at, clock_timestamp())
         WHERE request_id = $1::uuid AND file_id = $2::uuid AND state = 'LIVE'
        RETURNING intent_id`,
      [entry.auxRequestId, entry.scopeId]);
      if (detachedC) {
        await client.query(`
          UPDATE foundation.client_file_privacy_controls
             SET access_epoch = access_epoch + 1
           WHERE intent_id = $1::uuid`,
        [detachedC.intent_id]);
      } else {
        await client.query(`
          INSERT INTO foundation.request_file_client_detachments
            (request_id, file_id, detach_source)
          SELECT rf.request_id, rf.file_id, 'FENCE_RESTORED'
            FROM foundation.request_files rf
           WHERE rf.request_id = $1::uuid AND rf.file_id = $2::uuid
          ON CONFLICT (request_id, file_id) DO NOTHING`,
        [entry.auxRequestId, entry.scopeId]);
      }
      await client.query(`
        UPDATE foundation.client_file_access_grants
           SET fenced_at = COALESCE(fenced_at, clock_timestamp())
         WHERE request_id = $1::uuid AND file_id = $2::uuid AND settled_at IS NULL`,
      [entry.auxRequestId, entry.scopeId]);
      break;
    }
  }
}

export interface ReconcileReport {
  readonly watermark: number;
  readonly bootToken: string;
  readonly appliedCount: number;
  readonly unresolvedCount: number;
  readonly finalizeReady: () => Promise<void>;
}

/** How far a journal entry has progressed; a terminal decision outranks a prepared one. */
const STATE_RANK: Readonly<Record<RevocationJournalEntry['state'], number>> = Object.freeze({
  PREPARED: 0, ABORTED: 1, COMMITTED: 2,
});

/**
 * Merges the local journal with the VERIFIED merged cloud journal (§5(3)).
 *
 * The cloud history is the authority for the fences committed while the database was rolled
 * back; the local journal is the durable source of truth of this process. Neither alone is the
 * full history, so the replay applies their UNION — and any disagreement is a closed refusal,
 * because an ambiguous replay order can silently drop a revocation:
 *  - two different `correlationId`s claiming one `prepareLsn` (a forked chain);
 *  - one `correlationId` on two `prepareLsn`s (a moved entry);
 *  - `COMMITTED` on one side and `ABORTED` on the other (two terminal decisions for one fence);
 *  - a gap in `1..max` (a missing entry the replay would skip).
 */
function mergeJournals(local: readonly RevocationJournalEntry[],
  cloud: readonly RevocationJournalEntry[]): readonly RevocationJournalEntry[] {
  const byLsn = new Map<number, RevocationJournalEntry>();
  const byCorrelation = new Map<string, number>();
  const take = (entry: RevocationJournalEntry): void => {
    if (!Number.isSafeInteger(entry.prepareLsn) || entry.prepareLsn < 1) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    const knownLsn = byCorrelation.get(entry.correlationId);
    if (knownLsn !== undefined && knownLsn !== entry.prepareLsn) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    const existing = byLsn.get(entry.prepareLsn);
    if (existing === undefined) {
      byLsn.set(entry.prepareLsn, entry);
      byCorrelation.set(entry.correlationId, entry.prepareLsn);
      return;
    }
    if (existing.correlationId !== entry.correlationId) { return deny('DEPENDENCY_UNAVAILABLE'); }
    // The FENCE ITSELF must be identical on both sides: a journal that names the same slot but
    // a different scope or fence is a rewrite, and replaying either one would hide the other.
    if (existing.scopeKind !== entry.scopeKind || existing.scopeId !== entry.scopeId
      || existing.auxRequestId !== entry.auxRequestId || existing.fenceKind !== entry.fenceKind
      || existing.fenceValue !== entry.fenceValue) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    if (existing.state !== entry.state && existing.state !== 'PREPARED' && entry.state !== 'PREPARED') {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    const state = STATE_RANK[existing.state] >= STATE_RANK[entry.state] ? existing.state : entry.state;
    byLsn.set(entry.prepareLsn, {
      ...existing, state, localTxid: existing.localTxid ?? entry.localTxid,
    });
  };
  for (const entry of local) { take(entry); }
  for (const entry of cloud) { take(entry); }
  const merged = [...byLsn.values()].sort((left, right) => left.prepareLsn - right.prepareLsn);
  for (let index = 0; index < merged.length; index += 1) {
    if (merged[index]?.prepareLsn !== index + 1) { return deny('DEPENDENCY_UNAVAILABLE'); }
  }
  return Object.freeze(merged);
}

export class RevocationReconciler {
  async reconcile(
    pool: Pick<Pool, 'connect'>,
    journal: RevocationJournalPort,
    gate: RevocationRuntimeGate,
    options?: {
      readonly deferReady?: boolean;
      /**
       * P07-STORE (§5(3)): the merged cloud history `1..MAX(G_db, G_manifest)`.
       *
       * `chain()` is validated BEFORE the local journal is consulted, so an unreachable or
       * unverifiable manifest aborts the reconcile instead of silently applying zero
       * post-snapshot revocations. `journal()` supplies the VERIFIED merged cloud journal,
       * whose events are replayed together with the local ones — validating the chain alone
       * would prove only that the history is readable, not that it was applied.
       */
      readonly witness?: {
        chain(): Promise<unknown>;
        journal?(): Promise<RevocationJournalPort>;
      };
    },
  ): Promise<ReconcileReport> {
    gate.resetInMemory();
    const witness = options?.witness;
    if (witness !== undefined) {
      // A chain failure is a closed refusal: the manifest is the authority for the
      // post-snapshot revocations, so an unreadable history is never an empty one.
      await witness.chain();
    }
    const wm = await journal.confirmedHighWatermark();
    if (!wm.attestedAfterRestore) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    const localEntries = await journal.readAll(wm.highWatermark);
    // Verify contiguous prepare_lsn 1..highWatermark with no gaps.
    if (localEntries.length !== wm.highWatermark) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    for (let index = 0; index < localEntries.length; index += 1) {
      if (localEntries[index]?.prepareLsn !== index + 1) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
    }
    // The verified cloud journal is READ (not merely validated): its post-snapshot fences are
    // part of the history this replay must apply.
    let cloudEntries: readonly RevocationJournalEntry[] = [];
    if (witness?.journal !== undefined) {
      let cloudJournal: RevocationJournalPort;
      try { cloudJournal = await witness.journal(); } catch { return deny('DEPENDENCY_UNAVAILABLE'); }
      let cloudWm: RevocationWatermark;
      try { cloudWm = await cloudJournal.confirmedHighWatermark(); } catch { return deny('DEPENDENCY_UNAVAILABLE'); }
      if (!cloudWm.attestedAfterRestore) { return deny('DEPENDENCY_UNAVAILABLE'); }
      try { cloudEntries = await cloudJournal.readAll(cloudWm.highWatermark); } catch { return deny('DEPENDENCY_UNAVAILABLE'); }
      if (cloudEntries.length !== cloudWm.highWatermark) { return deny('DEPENDENCY_UNAVAILABLE'); }
    }
    const entries = mergeJournals(localEntries, cloudEntries);
    // The replayed watermark is the MAXIMUM confirmed floor of both sources: the merged chain
    // is gapless `1..entries.length`, so its length IS that floor.
    const watermark = entries.length;

    const client = await pool.connect();
    let appliedCount = 0;
    let unresolvedCount = 0;
    const bootToken = randomUUID();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit = on');
      for (const entry of entries) {
        if (entry.state === 'COMMITTED') {
          await applyCommittedFence(client, entry);
          await client.query('SELECT foundation.restore_reconcile_clear_unresolved($1::uuid)', [entry.correlationId]);
          appliedCount += 1;
        } else if (entry.state === 'PREPARED') {
          await client.query(`
            INSERT INTO foundation.restore_unresolved_scopes(scope_kind, scope_id, aux_request_id, correlation_id)
            VALUES ($1,$2::uuid,$3::uuid,$4::uuid)
            ON CONFLICT (scope_kind, scope_id, correlation_id) DO NOTHING`,
          [entry.scopeKind, entry.scopeId, entry.auxRequestId, entry.correlationId]);
          unresolvedCount += 1;
        } else {
          await client.query('SELECT foundation.restore_reconcile_clear_unresolved($1::uuid)', [entry.correlationId]);
        }
      }
      await client.query(`
        UPDATE foundation.restore_reconciliation_state
           SET reconciled_watermark = $1,
               reconciled_at = clock_timestamp(),
               reconciled_db_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()),
               reconciled_postmaster_start = pg_catalog.pg_postmaster_start_time(),
               boot_token = $2::uuid,
               runtime_ready = $3
         WHERE singleton = true`,
      [watermark, bootToken, !(options?.deferReady ?? false)]);
      await client.query('COMMIT');
      if (!(options?.deferReady ?? false)) {
        gate.markReady(bootToken);
      }
      const finalizeReady = async (): Promise<void> => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query('SET LOCAL synchronous_commit = on');
          await c.query(`
            UPDATE foundation.restore_reconciliation_state
               SET runtime_ready = true
             WHERE singleton = true AND boot_token = $1::uuid`,
          [bootToken]);
          await c.query('COMMIT');
          gate.markReady(bootToken);
        } catch (err) {
          gate.resetInMemory();
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          c.release();
        }
      };
      return { watermark, bootToken, appliedCount, unresolvedCount, finalizeReady };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
