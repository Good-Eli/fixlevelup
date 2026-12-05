/**
 * P07-04a · Visibility settings read & update (`GetVisibilitySettings` / `UpdateVisibilitySettings`)
 * (docs/P07-04-CONTRACT.md §5.1, §5.4).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { P07ChannelContext, VisibilitySettings } from '@fixlevelup/p03-contracts/p07';
import { computeSettingsETag } from '../../requests/crypto/client-handle.js';
import { ringKeys, type KeyringConfig } from '../../requests/crypto/keyring.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { loadVisibilitySettings, lockReaderContext } from './authorize.js';
import type { HistoryAuditPort } from './audit.js';
import type { RevocationJournalPort } from '../revocation/port.js';
import { prepareRevocationFence } from '../revocation/port.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

export interface VisibilitySettingsResult {
  readonly settings: VisibilitySettings;
  readonly settingsETag: string;
}

export interface UpdateVisibilitySettingsInput {
  readonly context: P07ChannelContext;
  readonly idempotencyKey: string;
  readonly ifMatch: string | undefined;
  readonly targetIdentityId?: string;
  readonly patch: Omit<VisibilitySettings, 'version'>;
}

export interface UpdateVisibilitySettingsResult {
  readonly replayed: boolean;
  readonly settings: VisibilitySettings;
  readonly settingsETag: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const DEFAULT_VISIBILITY_FLAGS: Omit<VisibilitySettings, 'version'> = {
  addressVisible: false,
  contactsVisible: false,
  filesVisible: false,
  messagesVisible: false,
  manageAllowed: true,
  notifyOthers: false,
};

function hidesAnySetting(
  current: Omit<VisibilitySettings, 'version'>,
  patch: Omit<VisibilitySettings, 'version'>,
): boolean {
  return (current.addressVisible && !patch.addressVisible)
    || (current.contactsVisible && !patch.contactsVisible)
    || (current.filesVisible && !patch.filesVisible)
    || (current.messagesVisible && !patch.messagesVisible)
    || (current.manageAllowed && !patch.manageAllowed)
    || (current.notifyOthers && !patch.notifyOthers);
}

function allIdempotencyDigests(ring: KeyringConfig, namespace: string, canonicalIntent: string): Buffer[] {
  return ringKeys(ring, 'IDEMPOTENCY_HMAC').map((k) =>
    idempotencyHmac({
      ring: { ...ring, activeHmacKeyId: k.keyId },
      namespace,
      canonicalIntent,
    }).digest,
  );
}

export async function getVisibilitySettings(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  context: P07ChannelContext,
): Promise<VisibilitySettingsResult> {
  const reader = await lockReaderContext(client, gate, context);
  const { settings, missing } = await loadVisibilitySettings(client, gate, reader.identityId);
  return {
    settings,
    settingsETag: computeSettingsETag(reader.identityId, missing ? null : settings.version),
  };
}

export async function updateVisibilitySettings(
  pool: Pick<Pool, 'connect'>,
  audit: HistoryAuditPort,
  ring: KeyringConfig,
  gate: RevocationRuntimeGate,
  journal: RevocationJournalPort | undefined,
  input: UpdateVisibilitySettingsInput,
): Promise<UpdateVisibilitySettingsResult> {
  if (!UUID.test(input.idempotencyKey)) { return deny('INVALID_REQUEST'); }
  if (input.ifMatch === undefined) { return deny('PRECONDITION_REQUIRED'); }
  if (!/^"p07s-[A-Za-z0-9_-]+"$/.test(input.ifMatch)) { return deny('PRECONDITION_FAILED'); }

  let retryHint: {
    identityId: string;
    current: Omit<VisibilitySettings, 'version'>;
    nextVersion: number;
  } | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const correlationId = randomUUID();
    let preparedFence = false;
    let plannedScopeId: string | null = null;

    // Pre-tx non-locking lookup so journal.prepare runs BEFORE BEGIN / row locks (§11.3).
    if (journal) {
      let preIdentityId: string | null = retryHint?.identityId ?? null;
      let preCurrent: Omit<VisibilitySettings, 'version'> = retryHint?.current ?? DEFAULT_VISIBILITY_FLAGS;
      let nextVersion = retryHint?.nextVersion ?? 1;

      if (retryHint === null) {
        const preClient = await pool.connect();
        try {
          const hasControls = await hasChannelConnectionControls(preClient);
          const { rows: [preRow] } = await preClient.query<{
            identity_id: string;
            version: number | null;
            address_visible: boolean | null;
            contacts_visible: boolean | null;
            files_visible: boolean | null;
            messages_visible: boolean | null;
            manage_allowed: boolean | null;
            notify_others: boolean | null;
          }>(`
            SELECT eb.identity_id, vs.version,
                   vs.address_visible, vs.contacts_visible, vs.files_visible,
                   vs.messages_visible, vs.manage_allowed, vs.notify_others
              FROM foundation.channel_connections cc
              ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
              JOIN foundation.channel_endpoints ce
                ON ce.connection_id = cc.id AND ce.subject = $4 AND ce.state = 'ACTIVE'
              JOIN foundation.endpoint_bindings eb
                ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
              LEFT JOIN foundation.identity_visibility_settings vs
                ON vs.identity_id = eb.identity_id
             WHERE cc.id = $1::uuid AND cc.provider = $2 AND cc.environment = $3 AND cc.state = 'ACTIVE'
               ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}`,
          [input.context.connectionId, input.context.provider, input.context.environment, input.context.subject]);
          if (preRow) {
            preIdentityId = preRow.identity_id;
            nextVersion = (preRow.version ?? 0) + 1;
            if (preRow.version !== null) {
              preCurrent = {
                addressVisible: preRow.address_visible ?? false,
                contactsVisible: preRow.contacts_visible ?? false,
                filesVisible: preRow.files_visible ?? false,
                messagesVisible: preRow.messages_visible ?? false,
                manageAllowed: preRow.manage_allowed ?? true,
                notifyOthers: preRow.notify_others ?? false,
              };
            }
          }
        } finally {
          preClient.release();
        }
      }

      if (preIdentityId !== null && hidesAnySetting(preCurrent, input.patch)) {
        await prepareRevocationFence(journal, {
          correlationId,
          scopeKind: 'SETTINGS',
          scopeId: preIdentityId,
          fenceKind: 'SETTINGS_HIDDEN',
          fenceValue: String(nextVersion),
        });
        preparedFence = true;
        plannedScopeId = preIdentityId;
      }
    }

    const client = await pool.connect();
    let discard = false;
    let shouldRetry = false;
    let localTxid = '';
    let txOutcome:
      | { readonly kind: 'replayed'; readonly result: UpdateVisibilitySettingsResult }
      | { readonly kind: 'updated'; readonly result: UpdateVisibilitySettingsResult; readonly actuallyHides: boolean }
      | undefined;

    try {
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL synchronous_commit = on');

        const reader = await lockReaderContext(client, gate, input.context);
        if (input.targetIdentityId !== undefined && input.targetIdentityId !== reader.identityId) {
          return deny('FORBIDDEN');
        }
        await gate.assertScopeResolved(client, 'SETTINGS', reader.identityId, 'FORBIDDEN');

        const actorScope = `C:${reader.endpointId}`;
        const keyNamespace = 'UPDATE_VISIBILITY_SETTINGS';
        const keyIntent = `${actorScope}:${input.idempotencyKey}`;
        const keyHmac = idempotencyHmac({
          ring,
          namespace: keyNamespace,
          canonicalIntent: keyIntent,
        });
        const allKeyDigests = allIdempotencyDigests(ring, keyNamespace, keyIntent);
        const fingerprintObj = {
          identityId: reader.identityId,
          patch: input.patch,
        };
        const fpNamespace = `UPDATE_VISIBILITY_SETTINGS:FP:${actorScope}`;
        const fpIntent = JSON.stringify(fingerprintObj);
        const fpHmac = idempotencyHmac({
          ring,
          namespace: fpNamespace,
          canonicalIntent: fpIntent,
        });

        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
          [`UPDATE_VISIBILITY_SETTINGS:${actorScope}:${input.idempotencyKey}`],
        );

        const { rows: [existing] } = await client.query<{
          fingerprint_key_id: string;
          fingerprint: Buffer;
          result_setting_event_id: string | null;
        }>(`
          SELECT fingerprint_key_id, fingerprint, result_setting_event_id
            FROM foundation.history_group_command_results
           WHERE operation = 'UPDATE_VISIBILITY_SETTINGS'
             AND actor_scope = $1
             AND key_digest = ANY($2::bytea[])`,
        [actorScope, allKeyDigests]);

        if (existing) {
          if (!verifyIdempotencyHmac({
            ring,
            keyId: existing.fingerprint_key_id,
            namespace: fpNamespace,
            canonicalIntent: fpIntent,
            digest: existing.fingerprint,
          })) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          if (!existing.result_setting_event_id) {
            return deny('NOT_FOUND');
          }
          const { rows: [ev] } = await client.query<{
            version: number;
            address_visible: boolean;
            contacts_visible: boolean;
            files_visible: boolean;
            messages_visible: boolean;
            manage_allowed: boolean;
            notify_others: boolean;
          }>(`
            SELECT version, address_visible, contacts_visible, files_visible,
                   messages_visible, manage_allowed, notify_others
              FROM foundation.identity_visibility_setting_events
             WHERE id = $1::uuid AND identity_id = $2::uuid`,
          [existing.result_setting_event_id, reader.identityId]);
          if (!ev) { return deny('NOT_FOUND'); }
          const { rows: [txRow] } = await client.query<{ txid: string }>(
            'SELECT pg_catalog.txid_current()::text AS txid',
          );
          if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
          localTxid = txRow.txid;
          const replayedSettings: VisibilitySettings = {
            addressVisible: ev.address_visible,
            contactsVisible: ev.contacts_visible,
            filesVisible: ev.files_visible,
            messagesVisible: ev.messages_visible,
            manageAllowed: ev.manage_allowed,
            notifyOthers: ev.notify_others,
            version: ev.version,
          };
          txOutcome = {
            kind: 'replayed',
            result: {
              replayed: true,
              settings: replayedSettings,
              settingsETag: computeSettingsETag(reader.identityId, replayedSettings.version),
            },
          };
        } else {
          const { settings: current, missing } = await loadVisibilitySettings(client, gate, reader.identityId);
          const currentETag = computeSettingsETag(reader.identityId, missing ? null : current.version);
          if (input.ifMatch !== currentETag) {
            return deny('PRECONDITION_FAILED');
          }

          const actuallyHides = hidesAnySetting(current, input.patch);
          if (actuallyHides && journal && (!preparedFence || plannedScopeId !== reader.identityId)) {
            let rolledBack = false;
            try {
              await client.query('ROLLBACK');
              rolledBack = true;
            } catch {
              discard = true;
            }
            if (rolledBack && preparedFence) {
              await journal.abort(correlationId).catch(() => undefined);
            }
            if (attempt === 0) {
              retryHint = {
                identityId: reader.identityId,
                current,
                nextVersion: (missing ? 0 : current.version) + 1,
              };
              shouldRetry = true;
            } else {
              return deny('PRECONDITION_FAILED');
            }
          } else {
            // Separate-connection synchronous_commit=on audit before writing visibility mutation (§5.4).
            const auditId = await audit.record('P07_UPDATE_VISIBILITY_SETTINGS', correlationId, {
              identityId: reader.identityId,
              endpointId: reader.endpointId,
              previousVersion: missing ? 0 : current.version,
              patch: input.patch,
            });

            const { rows: [updated] } = await client.query<{
              version: number;
              address_visible: boolean;
              contacts_visible: boolean;
              files_visible: boolean;
              messages_visible: boolean;
              manage_allowed: boolean;
              notify_others: boolean;
            }>(`
              INSERT INTO foundation.identity_visibility_settings
                (identity_id, address_visible, contacts_visible, files_visible, messages_visible,
                 manage_allowed, notify_others, version, updated_at)
              VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, 1, clock_timestamp())
              ON CONFLICT (identity_id) DO UPDATE
                 SET address_visible = EXCLUDED.address_visible,
                     contacts_visible = EXCLUDED.contacts_visible,
                     files_visible = EXCLUDED.files_visible,
                     messages_visible = EXCLUDED.messages_visible,
                     manage_allowed = EXCLUDED.manage_allowed,
                     notify_others = EXCLUDED.notify_others,
                     version = foundation.identity_visibility_settings.version + 1
              RETURNING version, address_visible, contacts_visible, files_visible,
                        messages_visible, manage_allowed, notify_others`,
            [
              reader.identityId,
              input.patch.addressVisible,
              input.patch.contactsVisible,
              input.patch.filesVisible,
              input.patch.messagesVisible,
              input.patch.manageAllowed,
              input.patch.notifyOthers,
            ]);
            if (!updated) { return deny('NOT_READY'); }

            const eventId = randomUUID();
            await client.query(`
              INSERT INTO foundation.identity_visibility_setting_events
                (id, identity_id, version, address_visible, contacts_visible, files_visible, messages_visible,
                 manage_allowed, notify_others, actor_identity_id, actor_endpoint_id, audit_id)
              VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $2::uuid, $10::uuid, $11::uuid)`,
            [
              eventId,
              reader.identityId,
              updated.version,
              updated.address_visible,
              updated.contacts_visible,
              updated.files_visible,
              updated.messages_visible,
              updated.manage_allowed,
              updated.notify_others,
              reader.endpointId,
              auditId,
            ]);

            await client.query(`
              INSERT INTO foundation.history_group_command_results
                (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
                 result_setting_event_id, audit_id)
              VALUES ('UPDATE_VISIBILITY_SETTINGS', $1, $2, $3, $4, 'SETTINGS_UPDATED', $5::uuid, $6::uuid)`,
            [actorScope, keyHmac.digest, fpHmac.keyId, fpHmac.digest, eventId, auditId]);

            if (preparedFence && actuallyHides) {
              await client.query(`
                INSERT INTO foundation.restore_fence_applied
                  (correlation_id, scope_kind, scope_id, fence_kind, fence_value)
                VALUES ($1::uuid, 'SETTINGS', $2::uuid, 'SETTINGS_HIDDEN', $3)`,
              [correlationId, reader.identityId, String(updated.version)]);
            }

            const { rows: [txRow] } = await client.query<{ txid: string }>(
              'SELECT pg_catalog.txid_current()::text AS txid',
            );
            if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
            localTxid = txRow.txid;

            const resultSettings: VisibilitySettings = {
              addressVisible: updated.address_visible,
              contactsVisible: updated.contacts_visible,
              filesVisible: updated.files_visible,
              messagesVisible: updated.messages_visible,
              manageAllowed: updated.manage_allowed,
              notifyOthers: updated.notify_others,
              version: updated.version,
            };
            txOutcome = {
              kind: 'updated',
              actuallyHides,
              result: {
                replayed: false,
                settings: resultSettings,
                settingsETag: computeSettingsETag(reader.identityId, updated.version),
              },
            };
          }
        }
      } catch (error) {
        let rolledBack = false;
        try {
          await client.query('ROLLBACK');
          rolledBack = true;
        } catch {
          discard = true;
        }
        if (journal && preparedFence && rolledBack) {
          await journal.abort(correlationId).catch(() => undefined);
        }
        throw error;
      }

      if (shouldRetry) {
        continue;
      }
      if (!txOutcome) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }

      try {
        const commitRes = await client.query('COMMIT');
        if (commitRes.command !== 'COMMIT') {
          discard = true;
          return deny('DEPENDENCY_UNAVAILABLE');
        }
      } catch {
        discard = true;
        return deny('DEPENDENCY_UNAVAILABLE');
      }

      if (journal && preparedFence) {
        if (txOutcome.kind === 'updated' && txOutcome.actuallyHides) {
          gate.recordCommittedFence(correlationId);
          try {
            await journal.commit(correlationId, localTxid);
          } catch (err) {
            if (err instanceof RequestFailure) { throw err; }
            return deny('DEPENDENCY_UNAVAILABLE');
          }
        } else {
          await journal.abort(correlationId).catch(() => undefined);
        }
      }

      return txOutcome.result;
    } finally {
      client.release(discard);
    }
  }
  return deny('PRECONDITION_FAILED');
}
