/**
 * P07-05a · Reserve notification settings & communication-right messenger listing
 * (docs/P07-05-CONTRACT.md §3.4, §3.5, §4.6, §7, §8).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { P07ChannelContext, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { recordAuditInTx, type HistoryAuditPort } from '../history/access/audit.js';
import { peekReaderIdentity } from '../history/access/authorize.js';
import { hasChannelConnectionControls, lockConnectionShared, readConnectionGate } from '../requests/intake/channel-availability.js';
import type { RevocationRuntimeGate } from '../history/revocation/reconciler.js';
import { deny } from '../requests/intake/errors.js';
import { hasChannelEndpointPermissions, permissionFilterSql } from './routing.js';
import {
  assertConnectionLocksCover,
  ConnectionSetExpandedError,
  lockChannelEndpointsShare,
  lockEndpointBindingsAndPeriodsShare,
  lockIdentitiesExclusive,
  withStableConnectionLocks,
} from './locks.js';

export interface NotificationSettings {
  readonly reserveOptIn: boolean;
  readonly available: boolean;
  readonly effective: boolean;
  readonly version: number;
}

export interface MessengerWithCommunicationRight {
  readonly bindingId: string;
  readonly endpointId: string;
  readonly connectionId: string;
  readonly provider: P07Provider;
}

interface SettingRow {
  readonly reserve_opt_in: boolean;
  readonly setting_version: number;
}

/**
 * Lists all active endpoints of `identityId` that currently hold communication right
 * (`ACTIVE` binding with `cross_channel_mode = 'ALLOWED'`, `ACTIVE` endpoint and
 * connection, and `p07_endpoint_number_current(endpoint_id, identity_id) = true`).
 */
export async function listMessengersWithCommunicationRight(
  client: PoolClient,
  identityId: string,
): Promise<readonly MessengerWithCommunicationRight[]> {
  const hasControls = await hasChannelConnectionControls(client);
  // P07-ADAPTER-CORE §5.2 п.3: a DENIED (TG/MAX) or non-ALLOWED (VK) endpoint permission
  // removes the messenger from the communication-right list; pre-`044` keeps every row.
  const hasPermissions = await hasChannelEndpointPermissions(client);
  const { rows } = await client.query<{
    binding_id: string;
    endpoint_id: string;
    connection_id: string;
    provider: P07Provider;
  }>(
    `SELECT eb.id AS binding_id,
            ce.id AS endpoint_id,
            cc.id AS connection_id,
            cc.provider
       FROM foundation.endpoint_bindings eb
       JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
       JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
       ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
      WHERE eb.identity_id = $1::uuid
        AND eb.state = 'ACTIVE'
        AND eb.cross_channel_mode = 'ALLOWED'
        AND ce.state = 'ACTIVE'
        AND cc.state = 'ACTIVE'
        ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false -- P07-06 §4.4 п.6' : ''}
        ${hasPermissions ? `AND ${permissionFilterSql('ce.id')}` : ''}
        AND foundation.p07_endpoint_number_current(ce.id, $1::uuid)
        AND NOT EXISTS (
          SELECT 1
            FROM foundation.restore_unresolved_scopes u
           WHERE u.scope_kind = 'BINDING'
             AND u.scope_id = eb.id
        )
        AND NOT EXISTS (
          SELECT 1
            FROM foundation.phone_identity_numbers pin
            JOIN foundation.restore_unresolved_scopes u
              ON u.scope_kind = 'NUMBER'
             AND u.scope_id = pin.id
           WHERE pin.identity_id = $1::uuid
             AND pin.valid_to IS NULL
        )
        AND (
          eb.cross_channel_basis IS DISTINCT FROM 'CUSTOMER_CONSENT'
          OR (
            eb.cross_channel_consent_id IS NOT NULL
            AND EXISTS (
              SELECT 1
                FROM foundation.consent_records c
               WHERE c.id = eb.cross_channel_consent_id
                 AND c.action = 'GIVEN'
                 AND NOT EXISTS (
                   SELECT 1
                     FROM foundation.consent_records rev
                    WHERE rev.supersedes_id = c.id
                      AND rev.action = 'REVOKED'
                 )
            )
            AND NOT EXISTS (
              SELECT 1
                FROM foundation.restore_unresolved_scopes u
               WHERE u.scope_kind = 'CONSENT'
                 AND u.scope_id = eb.cross_channel_consent_id
            )
          )
        )
      ORDER BY cc.id ASC, ce.id ASC`,
    [identityId],
  );
  return rows.map((row) => ({
    bindingId: row.binding_id,
    endpointId: row.endpoint_id,
    connectionId: row.connection_id,
    provider: row.provider,
  }));
}

function countDistinctProviders(messengers: readonly MessengerWithCommunicationRight[]): number {
  return new Set(messengers.map((m) => m.provider)).size;
}

/**
 * Reads the current reserve notification profile for the authenticated endpoint's identity (§3.5).
 */
export async function getNotificationSettings(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  context: P07ChannelContext,
): Promise<NotificationSettings> {
  await gate.assertRuntimeReady(client);
  // P07-06 §4.4 п.6: (2) SHARED serialises this read with SetChannelMaintenance / Suspend.
  await lockConnectionShared(client, context.connectionId);
  const reader = await peekReaderIdentity(client, context);
  await gate.assertScopeResolved(client, 'BINDING', reader.bindingId, 'NOT_FOUND');

  const { rows: [row] } = await client.query<SettingRow>(
    `SELECT reserve_opt_in, setting_version
       FROM foundation.identity_notification_settings
      WHERE identity_id = $1::uuid`,
    [reader.identityId],
  );

  if (await gate.hasUnresolvedScope(client, 'SETTINGS', reader.identityId)) {
    return {
      reserveOptIn: false,
      available: false,
      effective: false,
      version: row?.setting_version ?? 0,
    };
  }

  const messengers = await listMessengersWithCommunicationRight(client, reader.identityId);
  const available = countDistinctProviders(messengers) >= 2;

  if (!row) {
    return { reserveOptIn: false, available, effective: false, version: 0 };
  }
  return {
    reserveOptIn: row.reserve_opt_in,
    available,
    effective: row.reserve_opt_in && available,
    version: row.setting_version,
  };
}

/**
 * Updates `reserve_opt_in` for the authenticated endpoint's identity under §4.6 lock order (§3.5).
 */
export async function setReserveNotifications(
  pool: Pick<Pool, 'connect'>,
  ports: { readonly gate: RevocationRuntimeGate; readonly audit: HistoryAuditPort },
  input: {
    readonly context: P07ChannelContext;
    readonly enabled: boolean;
    readonly expectedVersion: number;
    readonly invalidBody?: boolean;
  },
): Promise<NotificationSettings> {
  const { gate } = ports;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await gate.assertRuntimeReady(client);

    const result = await withStableConnectionLocks(
      client,
      [input.context.connectionId],
      async (lockedConnectionIds) => {
        // P07-06 §4.4 п.6: under (2) SHARED; maintenance rejects even `enabled: false`.
        const connHint = await readConnectionGate(client, input.context.connectionId);
        if (
          !connHint ||
          connHint.state !== 'ACTIVE' ||
          connHint.maintenance ||
          connHint.provider !== input.context.provider ||
          connHint.environment !== input.context.environment
        ) {
          return deny('NOT_FOUND');
        }

        const { rows: [endpointHint] } = await client.query<{ id: string; state: string }>(
          `SELECT id, state
             FROM foundation.channel_endpoints
            WHERE connection_id = $1::uuid AND subject = $2`,
          [connHint.id, input.context.subject],
        );
        if (!endpointHint || endpointHint.state !== 'ACTIVE') {
          return deny('NOT_FOUND');
        }

        const { rows: [bindingHint] } = await client.query<{ id: string; identity_id: string }>(
          `SELECT id, identity_id
             FROM foundation.endpoint_bindings
            WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
          [endpointHint.id],
        );
        if (!bindingHint) {
          return deny('NOT_FOUND');
        }

        const { rows: peerRowsHint } = await client.query<{ connection_id: string; endpoint_id: string }>(
          `SELECT DISTINCT ce.connection_id, ce.id AS endpoint_id
             FROM foundation.endpoint_bindings eb
             JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
            WHERE eb.identity_id = $1::uuid AND eb.state = 'ACTIVE'`,
          [bindingHint.identity_id],
        );
        const allConnIds = [connHint.id, ...peerRowsHint.map((r) => r.connection_id)];
        assertConnectionLocksCover(lockedConnectionIds, allConnIds);

        const allEndpointIds = [endpointHint.id, ...peerRowsHint.map((r) => r.endpoint_id)];
        await lockChannelEndpointsShare(client, allEndpointIds);
        await lockEndpointBindingsAndPeriodsShare(client, [bindingHint.identity_id], allEndpointIds);
        await lockIdentitiesExclusive(client, [bindingHint.identity_id]);

        // P07-06 §4.4 п.6: under (2) SHARED; maintenance rejects even `enabled: false`.
        const conn = await readConnectionGate(client, input.context.connectionId);
        if (
          !conn ||
          conn.state !== 'ACTIVE' ||
          conn.maintenance ||
          conn.provider !== input.context.provider ||
          conn.environment !== input.context.environment
        ) {
          return deny('NOT_FOUND');
        }

        const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(
          `SELECT id, state
             FROM foundation.channel_endpoints
            WHERE connection_id = $1::uuid AND subject = $2`,
          [conn.id, input.context.subject],
        );
        if (!endpoint || endpoint.state !== 'ACTIVE') {
          return deny('NOT_FOUND');
        }

        const { rows: [binding] } = await client.query<{ id: string; identity_id: string }>(
          `SELECT id, identity_id
             FROM foundation.endpoint_bindings
            WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
          [endpoint.id],
        );
        if (!binding) {
          return deny('NOT_FOUND');
        }

        const { rows: peerRows } = await client.query<{ connection_id: string; endpoint_id: string }>(
          `SELECT DISTINCT ce.connection_id, ce.id AS endpoint_id
             FROM foundation.endpoint_bindings eb
             JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
            WHERE eb.identity_id = $1::uuid AND eb.state = 'ACTIVE'`,
          [binding.identity_id],
        );

        const lockedConnSet = new Set(allConnIds);
        const lockedEndpointSet = new Set(allEndpointIds);
        const hasNewConn = peerRows.some((r) => !lockedConnSet.has(r.connection_id));
        const hasNewEndpoint = !lockedEndpointSet.has(endpoint.id) || peerRows.some((r) => !lockedEndpointSet.has(r.endpoint_id));
        if (binding.identity_id !== bindingHint.identity_id || hasNewConn || hasNewEndpoint) {
          throw new ConnectionSetExpandedError([...allConnIds, ...peerRows.map((r) => r.connection_id)]);
        }

        await gate.assertScopeResolved(client, 'BINDING', binding.id, 'NOT_FOUND');
        await gate.assertScopeResolved(client, 'SETTINGS', binding.identity_id, 'NOT_READY');
        const { rows: unresolvedNumbers } = await client.query(
          `SELECT 1
             FROM foundation.phone_identity_numbers pin
             JOIN foundation.restore_unresolved_scopes u
               ON u.scope_kind = 'NUMBER'
              AND u.scope_id = pin.id
            WHERE pin.identity_id = $1::uuid
              AND pin.valid_to IS NULL
            LIMIT 1`,
          [binding.identity_id],
        );
        if (unresolvedNumbers.length > 0) {
          return deny('NOT_READY');
        }

        const { rows: [settingRow] } = await client.query<SettingRow>(
          `SELECT reserve_opt_in, setting_version
             FROM foundation.identity_notification_settings
            WHERE identity_id = $1::uuid
            FOR UPDATE`,
          [binding.identity_id],
        );

        const currentVersion = settingRow?.setting_version ?? 0;
        const currentOptIn = settingRow?.reserve_opt_in ?? false;
        if (
          Number.isSafeInteger(input.expectedVersion)
          && input.expectedVersion >= 0
          && input.expectedVersion !== currentVersion
        ) {
          return deny('PRECONDITION_FAILED');
        }

        if (
          input.invalidBody
          || typeof input.enabled !== 'boolean'
          || !Number.isSafeInteger(input.expectedVersion)
          || input.expectedVersion < 0
        ) {
          return deny('INVALID_REQUEST');
        }

        const messengers = await listMessengersWithCommunicationRight(client, binding.identity_id);
        const available = countDistinctProviders(messengers) >= 2;

        if (input.enabled === currentOptIn) {
          return {
            reserveOptIn: currentOptIn,
            available,
            effective: currentOptIn && available,
            version: currentVersion,
          };
        }

        if (input.enabled && !available) {
          return deny('RESERVE_UNAVAILABLE');
        }

        const nextVersion = currentVersion + 1;
        const auditId = await recordAuditInTx(client, 'P07_SET_RESERVE_NOTIFICATIONS', randomUUID(), {
          identityId: binding.identity_id,
          endpointId: endpoint.id,
          enabled: input.enabled,
          previousVersion: currentVersion,
          newVersion: nextVersion,
        });

        if (!settingRow) {
          await client.query(
            `INSERT INTO foundation.identity_notification_settings
               (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id)
             VALUES ($1::uuid, $2::boolean, 1, $3::uuid, $4::uuid)`,
            [binding.identity_id, input.enabled, endpoint.id, auditId],
          );
        } else {
          await client.query(
            `UPDATE foundation.identity_notification_settings
                SET reserve_opt_in = $2::boolean,
                    setting_version = $3::integer,
                    changed_by_endpoint_id = $4::uuid,
                    audit_id = $5::uuid
              WHERE identity_id = $1::uuid`,
            [binding.identity_id, input.enabled, nextVersion, endpoint.id, auditId],
          );
        }

        return {
          reserveOptIn: input.enabled,
          available,
          effective: input.enabled && available,
          version: nextVersion,
        };
      },
      { savepointName: 'p07_set_reserve_notif' },
    );

    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
