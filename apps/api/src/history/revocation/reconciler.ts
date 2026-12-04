/**
 * P07-04a · Three-layer RevocationRuntimeGate & full-journal RevocationReconciler
 * (docs/P07-04-CONTRACT.md §5.2, §11.3).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { deny, type RequestFailureCode } from '../../requests/intake/errors.js';
import { fenceClientFileGrantsForConsent } from '../../files/client-files/access.js';
import type { RevocationJournalEntry, RevocationJournalPort, RevocationScopeKind } from './port.js';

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

export class RevocationReconciler {
  async reconcile(
    pool: Pick<Pool, 'connect'>,
    journal: RevocationJournalPort,
    gate: RevocationRuntimeGate,
    options?: { readonly deferReady?: boolean },
  ): Promise<ReconcileReport> {
    gate.resetInMemory();
    const wm = await journal.confirmedHighWatermark();
    if (!wm.attestedAfterRestore) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    const entries = await journal.readAll(wm.highWatermark);
    // Verify contiguous prepare_lsn 1..highWatermark with no gaps.
    if (entries.length !== wm.highWatermark) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    for (let index = 0; index < entries.length; index += 1) {
      if (entries[index]?.prepareLsn !== index + 1) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
    }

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
      [wm.highWatermark, bootToken, !(options?.deferReady ?? false)]);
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
      return { watermark: wm.highWatermark, bootToken, appliedCount, unresolvedCount, finalizeReady };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
