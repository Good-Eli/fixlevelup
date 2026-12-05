/**
 * P07-05a/05b · Notification routing, communication-right checks, reserve selection,
 * and group-copy recipient resolution (docs/P07-05-CONTRACT.md §3.1–§3.4, §3.7, §4.5, §5.5).
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07Provider, VisibilitySettings } from '@fixlevelup/p03-contracts/p07';
import { evaluateOwnerGroupBasis } from '../history/access/authorize.js';
import type { NotificationVisibleFields } from './ports.js';
import { clientStatusOf } from '../requests/history/status.js';
import { hasChannelConnectionControls } from '../requests/intake/channel-availability.js';

export { clientStatusOf };

export type AttemptKind = 'PRIMARY' | 'RESERVE';
export type AttemptState = 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
export type NotificationPurpose =
  | 'REQUEST_ACCEPTED'
  | 'STATUS_CHANGED'
  | 'STAFF_MESSAGE'
  | 'INQUIRY_REPLY'
  | 'REMOVED_FROM_GROUP';
export type AttemptFailureCode =
  | 'PERMANENT'
  | 'BLOCKED'
  | 'RETRY_EXHAUSTED'
  | 'NO_ENDPOINT'
  | 'REVOKED'
  | 'CHANNEL_NOT_READY'
  | 'CONSENT_REVOKED'
  | 'QUEUE_EXHAUSTED'
  | 'NOT_DELIVERED'
  | 'NOTICE_EXPIRED';
export type SettledBy = 'SEND' | 'RECONCILE' | 'PRECHECK' | 'RECOVERY' | 'SWEEPER';
export type CrossChannelMode = 'ALLOWED' | 'CONSENT_REQUIRED' | 'LOCAL_ONLY';

export interface DeliveryKey {
  readonly sourceId: string;
  readonly recipientIdentityId: string;
  readonly purpose: NotificationPurpose;
  readonly attemptKind: AttemptKind;
}

export interface RequestOriginAndVRoute {
  readonly requestId: string;
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly endpointId: string;
  readonly identityId: string;
  readonly bindingId: string;
  readonly consentId: string;
  readonly vRoute: number | null;
}

export interface ReceiptStatusTransition {
  readonly eventId: string;
  readonly requestId: string;
  readonly version: number;
  readonly status: string;
  readonly previousStatus: string | null;
}

/**
 * P07-ADAPTER-CORE §5.2 п.3: `foundation.channel_endpoint_permissions.permission_state`.
 * `null` means "no row": for TG/MAX that is the client-initiated dialogue (allowed), for VK
 * it is the absence of an explicit `ALLOWED` (blocked). Before migration `044` the table does
 * not exist and every read applies the pre-`044` behaviour (`ALLOWED`).
 */
export type EndpointPermissionState = 'ALLOWED' | 'DENIED' | null;

export interface SelectedEndpoint {
  readonly endpointId: string;
  readonly connectionId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly bindingState: 'ACTIVE' | 'REVOKED';
  readonly subject: string;
  readonly endpointState: string;
  readonly connectionState: string;
  /** P07-06 §4.4 п.7: `coalesce(ctl.maintenance, false)` of the connection (not filtered in SQL). */
  readonly connectionMaintenance: boolean;
  /** P07-ADAPTER-CORE §5.2 п.3: reversible bot-blocking right of the endpoint. */
  readonly permissionState: EndpointPermissionState;
  readonly provider: P07Provider;
}

export interface MessengerEndpoint extends SelectedEndpoint {
  readonly lastSeenAt: string;
}

export type PrimaryCommunicationRightResult =
  | 'OK'
  | 'CONSENT_REVOKED'
  | 'REVOKED'
  | 'BLOCKED'
  | 'CHANNEL_NOT_READY'
  | 'CHANNEL_MAINTENANCE';

export type ReserveCandidateResult =
  | { readonly ok: true; readonly candidate: MessengerEndpoint }
  | { readonly ok: false; readonly reason: 'CONSENT_REVOKED' | 'RESERVE_DISABLED' | 'NO_RESERVE_CANDIDATE' | 'CHANNEL_MAINTENANCE' };

export interface GroupCopyRecipient {
  readonly recipientIdentityId: string;
  readonly endpoint: MessengerEndpoint;
}

export interface GroupCopySelection {
  readonly groupId: string | null;
  readonly ownerSettings: VisibilitySettings;
  readonly visibleFields: NotificationVisibleFields;
  readonly recipients: readonly GroupCopyRecipient[];
}

const DEFAULT_VISIBILITY_SETTINGS: VisibilitySettings = Object.freeze({
  addressVisible: false,
  contactsVisible: false,
  filesVisible: false,
  messagesVisible: false,
  manageAllowed: true,
  notifyOthers: false,
  version: 0,
});

/**
 * Deterministic reconciliation key derived from the full `DeliveryKey` (§4.2, §6.1).
 * Output is 64 lowercase hex characters.
 */
export function reconciliationKey(key: DeliveryKey): string {
  const seed = `p07-reconcile-v3|${key.sourceId}|${key.recipientIdentityId}|${key.purpose}|${key.attemptKind}`;
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

export async function hasUnresolvedScope(
  client: PoolClient,
  scopeKind: 'BINDING' | 'SETTINGS' | 'MEMBERSHIP' | 'CONSENT',
  scopeId: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1
       FROM foundation.restore_unresolved_scopes u
      WHERE u.scope_kind = $1
        AND u.scope_id = $2::uuid
      LIMIT 1`,
    [scopeKind, scopeId],
  );
  return (rowCount ?? 0) > 0;
}

export async function hasUnresolvedNumberScope(client: PoolClient, identityId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1
       FROM foundation.phone_identity_numbers pin
       JOIN foundation.restore_unresolved_scopes u
         ON u.scope_kind = 'NUMBER'
        AND u.scope_id = pin.id
      WHERE pin.identity_id = $1::uuid
        AND pin.valid_to IS NULL
      LIMIT 1`,
    [identityId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Loads the immutable `request_channel_origins` route and the route-establishing
 * version `v_route` from DB facts (§3.2: A3 -> A1 -> A2). Returns `null` if no origin exists.
 */
export async function loadRequestOriginAndVRoute(
  client: PoolClient,
  requestId: string,
): Promise<RequestOriginAndVRoute | null> {
  const { rows: [row] } = await client.query<{
    request_id: string;
    provider: P07Provider;
    connection_id: string;
    endpoint_id: string;
    identity_id: string;
    binding_id: string;
    consent_id: string;
    v_route: number | string | null;
  }>(`
    SELECT o.request_id, o.provider, o.connection_id, o.endpoint_id, o.identity_id, o.binding_id, o.consent_id,
           coalesce(
             (SELECT r.version FROM foundation.request_command_receipts r WHERE r.event_id = o.created_event_id),
             (SELECT r.version FROM foundation.channel_link_completions l
                JOIN foundation.request_command_receipts r ON r.event_id = l.event_id
               WHERE l.request_id = o.request_id),
             (SELECT min(r.version) FROM foundation.request_command_receipts r WHERE r.request_id = o.request_id)
           ) AS v_route
      FROM foundation.request_channel_origins o
      JOIN foundation.requests req ON req.id = o.request_id
     WHERE o.request_id = $1::uuid
       AND (
         o.created_event_id IS NULL
         OR EXISTS (
           SELECT 1
             FROM foundation.request_contact_attestations a
             JOIN foundation.request_phone_link_challenges c ON c.id = a.invitation_id
            WHERE a.request_id = o.request_id
              AND a.contact_revision_id = req.current_contact_revision_id
              AND a.state = 'CLIENT_CONFIRMED'
              AND a.source = 'CHANNEL'
              AND a.event_id = o.created_event_id
              AND a.proof_id = o.proof_id
              AND c.request_id = o.request_id
              AND c.contact_revision_id = a.contact_revision_id
              AND c.state = 'CONSUMED'
              AND c.consumed_event_id = o.created_event_id
              AND c.consumed_proof_id = o.proof_id
              AND c.consumed_endpoint_id = o.endpoint_id
         )
       )`,
  [requestId]);

  if (!row) {
    return null;
  }

  return {
    requestId: row.request_id,
    provider: row.provider,
    connectionId: row.connection_id,
    endpointId: row.endpoint_id,
    identityId: row.identity_id,
    bindingId: row.binding_id,
    consentId: row.consent_id,
    vRoute: row.v_route === null ? null : Number(row.v_route),
  };
}

/**
 * Loads the receipt status transition for an outbox event (§3.7).
 * Never reads `requests.status`.
 */
export async function loadReceiptStatusTransition(
  client: PoolClient,
  eventId: string,
  outboxId: string,
): Promise<ReceiptStatusTransition | null> {
  const { rows: [row] } = await client.query<{
    event_id: string;
    request_id: string;
    version: number;
    status: string;
    previous_status: string | null;
  }>(`
    SELECT cur.event_id, cur.request_id, cur.version, cur.resulting_status AS status,
           (SELECT p.resulting_status
              FROM foundation.request_command_receipts p
             WHERE p.request_id = cur.request_id AND p.version < cur.version
             ORDER BY p.version DESC LIMIT 1) AS previous_status
      FROM foundation.request_command_receipts cur
     WHERE cur.event_id = $1::uuid
       AND cur.outbox_id = $2::uuid`,
  [eventId, outboxId]);

  if (!row) {
    return null;
  }

  return {
    eventId: row.event_id,
    requestId: row.request_id,
    version: row.version,
    status: row.status,
    previousStatus: row.previous_status,
  };
}

/**
 * Checks that the exact origin `consent_id` is `GIVEN` and not superseded by `REVOKED` (§3.4).
 * Legal document version rotation does not stop notifications.
 */
export async function hasLiveOriginConsent(
  client: PoolClient,
  consentId: string,
): Promise<boolean> {
  const result = await client.query(`
    SELECT 1
      FROM foundation.consent_records c
     WHERE c.id = $1::uuid
       AND c.action = 'GIVEN'
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.consent_records rev
          WHERE rev.supersedes_id = c.id
            AND rev.action = 'REVOKED'
       )
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'CONSENT'
            AND u.scope_id = c.id
       )`,
  [consentId]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Reads the current `cross_channel_mode` from the latest `binding_version`
 * for `(endpointId, identityId)` (§3.4).
 */
export async function currentBindingMode(
  client: PoolClient,
  endpointId: string,
  identityId: string,
): Promise<CrossChannelMode | null> {
  const { rows: [row] } = await client.query<{
    id: string;
    cross_channel_mode: CrossChannelMode;
    cross_channel_basis: string | null;
    cross_channel_consent_id: string | null;
  }>(`
    SELECT id, cross_channel_mode, cross_channel_basis, cross_channel_consent_id
      FROM foundation.endpoint_bindings
     WHERE endpoint_id = $1::uuid
       AND identity_id = $2::uuid
     ORDER BY binding_version DESC
     LIMIT 1`,
  [endpointId, identityId]);

  if (!row) {
    return null;
  }
  if (await hasUnresolvedScope(client, 'BINDING', row.id)) {
    return null;
  }
  if (
    row.cross_channel_basis === 'CUSTOMER_CONSENT' &&
    (!row.cross_channel_consent_id || !(await hasLiveOriginConsent(client, row.cross_channel_consent_id)))
  ) {
    return null;
  }

  return row.cross_channel_mode;
}

interface EndpointRow {
  readonly endpoint_id: string;
  readonly connection_id: string;
  readonly binding_id: string;
  readonly binding_version: number;
  readonly binding_state: 'ACTIVE' | 'REVOKED';
  readonly subject: string;
  readonly endpoint_state: string;
  readonly connection_state: string;
  readonly connection_maintenance: boolean;
  readonly permission_state: EndpointPermissionState;
  readonly provider: P07Provider;
}

const permissionsPresentCache = new WeakMap<object, true>();

/**
 * P07-ADAPTER-CORE §5.2 п.1: whether `foundation.channel_endpoint_permissions` (migration `044`)
 * exists in the database backing `client`. Only `true` is cached per client, so a client created
 * before `044` is applied re-checks until the table appears — pre-`044` tests
 * (`stopBefore: 037 / 040`) keep the old behaviour (right `'ALLOWED'`).
 */
export async function hasChannelEndpointPermissions(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  if (permissionsPresentCache.has(client)) { return true; }
  const { rows: [row] } = await client.query<{ present: boolean }>(
    `SELECT pg_catalog.to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL AS present`,
  );
  if (row?.present === true) {
    permissionsPresentCache.set(client, true);
    return true;
  }
  return false;
}

/**
 * P07-ADAPTER-CORE §5.2 п.3: `true` when the endpoint permission forbids the delivery.
 * TG/MAX block only on an explicit `DENIED` (a missing row means the client started the
 * dialogue); VK allows only an explicit `ALLOWED`. A missing table yields `'ALLOWED'`.
 */
export function endpointPermissionBlocks(provider: P07Provider,
  permissionState: EndpointPermissionState): boolean {
  return provider === 'VK' ? permissionState !== 'ALLOWED' : permissionState === 'DENIED';
}

/** SQL predicate of §5.2 п.3 for one endpoint id, per the row's own channel (`cc`). */
export function permissionFilterSql(endpointIdSql: string): string {
  return `((cc.provider = 'VK' AND EXISTS (
             SELECT 1 FROM foundation.channel_endpoint_permissions cep
              WHERE cep.endpoint_id = ${endpointIdSql} AND cep.permission_state = 'ALLOWED'))
          OR (cc.provider <> 'VK' AND NOT EXISTS (
             SELECT 1 FROM foundation.channel_endpoint_permissions cep
              WHERE cep.endpoint_id = ${endpointIdSql} AND cep.permission_state = 'DENIED')))`;
}

function mapEndpointRow(row: EndpointRow): SelectedEndpoint {
  return {
    endpointId: row.endpoint_id,
    connectionId: row.connection_id,
    bindingId: row.binding_id,
    bindingVersion: row.binding_version,
    bindingState: row.binding_state,
    subject: row.subject,
    endpointState: row.endpoint_state,
    connectionState: row.connection_state,
    connectionMaintenance: row.connection_maintenance,
    permissionState: row.permission_state,
    provider: row.provider,
  };
}

/**
 * Selects the primary delivery endpoint for a request origin (D77, §3.3):
 * 1. `origin.endpointId` if it has an `ACTIVE` binding to `origin.identityId`.
 * 2. Else an `ACTIVE` endpoint of `origin.connectionId` with `ACTIVE` binding to
 *    `origin.identityId` and `cross_channel_mode = 'ALLOWED'`, ordered by `last_seen_at DESC, id ASC`.
 * 3. Else `null` (`NO_ENDPOINT`).
 */
export async function selectPrimaryEndpoint(
  client: PoolClient,
  origin: { readonly connectionId: string; readonly endpointId: string; readonly identityId: string },
): Promise<SelectedEndpoint | null> {
  const hasControls = await hasChannelConnectionControls(client);
  // P07-ADAPTER-CORE §5.2 п.1: pre-`044` databases have no permission table.
  const hasPermissions = await hasChannelEndpointPermissions(client);
  const { rows: [direct] } = await client.query<EndpointRow>(`
    SELECT ce.id AS endpoint_id,
           ce.connection_id,
           eb.id AS binding_id,
           eb.binding_version,
           eb.state AS binding_state,
           ce.subject,
           ce.state AS endpoint_state,
           cc.state AS connection_state,
           ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance,
           ${hasPermissions ? 'cep.permission_state' : `'ALLOWED'::text`} AS permission_state,
           cc.provider
      FROM foundation.endpoint_bindings eb
      JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
      JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
      ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
      ${hasPermissions ? 'LEFT JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id' : ''}
     WHERE eb.endpoint_id = $1::uuid
       AND eb.identity_id = $2::uuid
       AND eb.state = 'ACTIVE'
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'BINDING'
            AND u.scope_id = eb.id
       )
     LIMIT 1`,
  [origin.endpointId, origin.identityId]);

  if (direct) {
    return mapEndpointRow(direct);
  }

  const { rows: [fallback] } = await client.query<EndpointRow>(`
    SELECT ce.id AS endpoint_id,
           ce.connection_id,
           eb.id AS binding_id,
           eb.binding_version,
           eb.state AS binding_state,
           ce.subject,
           ce.state AS endpoint_state,
           cc.state AS connection_state,
           ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance,
           'ALLOWED'::text AS permission_state,
           cc.provider
      FROM foundation.channel_endpoints ce
      JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
      ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
      JOIN foundation.endpoint_bindings eb ON eb.endpoint_id = ce.id
     WHERE ce.connection_id = $1::uuid
       AND ce.state = 'ACTIVE'
       AND eb.identity_id = $2::uuid
       AND eb.state = 'ACTIVE'
       AND eb.cross_channel_mode = 'ALLOWED'
       ${hasPermissions ? `AND ${permissionFilterSql('ce.id')}` : ''}
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'BINDING'
            AND u.scope_id = eb.id
       )
       AND (
         eb.cross_channel_basis IS DISTINCT FROM 'CUSTOMER_CONSENT'
         OR (
           eb.cross_channel_consent_id IS NOT NULL
           AND EXISTS (
             SELECT 1
               FROM foundation.consent_records cr
              WHERE cr.id = eb.cross_channel_consent_id
                AND cr.action = 'GIVEN'
                AND NOT EXISTS (
                  SELECT 1
                    FROM foundation.consent_records rev
                   WHERE rev.supersedes_id = cr.id
                     AND rev.action = 'REVOKED'
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM foundation.restore_unresolved_scopes u
                   WHERE u.scope_kind = 'CONSENT'
                     AND u.scope_id = cr.id
                )
           )
         )
       )
     ORDER BY ce.last_seen_at DESC, ce.id ASC
     LIMIT 1`,
  [origin.connectionId, origin.identityId]);

  return fallback ? mapEndpointRow(fallback) : null;
}

/**
 * Verifies communication right for a primary attempt (§3.4).
 */
export async function checkPrimaryCommunicationRight(
  client: PoolClient,
  selected: Pick<SelectedEndpoint, 'bindingState' | 'endpointState' | 'connectionState' | 'provider' | 'permissionState'>
    & Partial<Pick<SelectedEndpoint, 'connectionMaintenance'>>,
  originConsentId: string | null,
): Promise<PrimaryCommunicationRightResult> {
  if (originConsentId !== null && !(await hasLiveOriginConsent(client, originConsentId))) {
    return 'CONSENT_REVOKED';
  }
  if (selected.bindingState !== 'ACTIVE') {
    return 'REVOKED';
  }
  // P07-ADAPTER-CORE §5.2 п.3: a DENIED endpoint permission (VK: no explicit `ALLOWED`) blocks
  // the delivery without touching `channel_endpoints.state`; it is terminal and wins over the
  // non-terminal maintenance pause. Pre-`044` databases keep the `ALLOWED` behaviour.
  if (await hasChannelEndpointPermissions(client)
    && endpointPermissionBlocks(selected.provider, selected.permissionState)) {
    return 'BLOCKED';
  }
  // P07-06 §4.4 п.7: an ACTIVE connection in maintenance is a NON-terminal pause (DEFER);
  // a SUSPENDED connection stays terminal (P07-05).
  if (selected.endpointState === 'ACTIVE' && selected.connectionState === 'ACTIVE'
    && selected.connectionMaintenance === true) {
    return 'CHANNEL_MAINTENANCE';
  }
  if (selected.endpointState !== 'ACTIVE' || selected.connectionState !== 'ACTIVE') {
    return 'CHANNEL_NOT_READY';
  }
  return 'OK';
}

/**
 * Lists all messenger endpoints for `identityId` that satisfy the §3.4
 * "messenger with communication right" predicate, ordered by `last_seen_at DESC, id ASC`.
 */
export async function listMessengersWithCommunicationRight(
  client: PoolClient,
  identityId: string,
): Promise<MessengerEndpoint[]> {
  const hasControls = await hasChannelConnectionControls(client);
  // P07-ADAPTER-CORE §5.2 п.3: TG/MAX need no `DENIED`; VK needs an explicit `ALLOWED`.
  const hasPermissions = await hasChannelEndpointPermissions(client);
  const { rows } = await client.query<EndpointRow & { readonly last_seen_at_utc: string }>(`
    SELECT ce.id AS endpoint_id,
           ce.connection_id,
           eb.id AS binding_id,
           eb.binding_version,
           eb.state AS binding_state,
           ce.subject,
           ce.state AS endpoint_state,
           cc.state AS connection_state,
           ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance,
           ${hasPermissions ? 'cep.permission_state' : `'ALLOWED'::text`} AS permission_state,
           cc.provider,
           to_char(ce.last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_seen_at_utc
      FROM foundation.endpoint_bindings eb
      JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
      JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
      ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
      ${hasPermissions ? 'LEFT JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id' : ''}
     WHERE eb.identity_id = $1::uuid
       AND eb.state = 'ACTIVE'
       AND eb.cross_channel_mode = 'ALLOWED'
       AND ce.state = 'ACTIVE'
       AND cc.state = 'ACTIVE'
       ${hasPermissions ? `AND ${permissionFilterSql('ce.id')}` : ''}
       AND foundation.p07_endpoint_number_current(ce.id, $1::uuid) = true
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
               FROM foundation.consent_records cr
              WHERE cr.id = eb.cross_channel_consent_id
                AND cr.action = 'GIVEN'
                AND NOT EXISTS (
                  SELECT 1
                    FROM foundation.consent_records rev
                   WHERE rev.supersedes_id = cr.id
                     AND rev.action = 'REVOKED'
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM foundation.restore_unresolved_scopes u
                   WHERE u.scope_kind = 'CONSENT'
                     AND u.scope_id = cr.id
                )
           )
         )
       )
     ORDER BY ce.last_seen_at DESC, ce.id ASC`,
  [identityId]);

  return rows.map((row) => ({
    ...mapEndpointRow(row),
    lastSeenAt: row.last_seen_at_utc,
  }));
}

/**
 * Selects a reserve-channel candidate in phase A of `P07_NOTIFICATION_RESERVE` (§4.5, D98).
 */
export async function selectReserveCandidate(
  client: PoolClient,
  input: {
    readonly recipientIdentityId: string;
    readonly primaryOrOriginEndpointId: string;
    readonly excludedProvider: P07Provider;
    readonly originConsentId: string | null;
  },
): Promise<ReserveCandidateResult> {
  if (input.originConsentId !== null && !(await hasLiveOriginConsent(client, input.originConsentId))) {
    return { ok: false, reason: 'CONSENT_REVOKED' };
  }

  if (
    (await hasUnresolvedScope(client, 'SETTINGS', input.recipientIdentityId)) ||
    (await hasUnresolvedNumberScope(client, input.recipientIdentityId))
  ) {
    return { ok: false, reason: 'RESERVE_DISABLED' };
  }

  const { rows: [settings] } = await client.query<{ reserve_opt_in: boolean }>(`
    SELECT reserve_opt_in
      FROM foundation.identity_notification_settings
     WHERE identity_id = $1::uuid`,
  [input.recipientIdentityId]);

  if (!settings?.reserve_opt_in) {
    return { ok: false, reason: 'RESERVE_DISABLED' };
  }

  const mode = await currentBindingMode(client, input.primaryOrOriginEndpointId, input.recipientIdentityId);
  if (mode !== 'ALLOWED') {
    return { ok: false, reason: 'NO_RESERVE_CANDIDATE' };
  }

  // P07-ADAPTER-CORE §5.2 п.3: `listMessengersWithCommunicationRight` already drops endpoints
  // whose `channel_endpoint_permissions` denies the channel (TG/MAX `DENIED`, VK non-`ALLOWED`),
  // so a reserve candidate can never be a blocked endpoint.
  const messengers = await listMessengersWithCommunicationRight(client, input.recipientIdentityId);
  const eligible = messengers.filter((ep) => ep.provider !== input.excludedProvider);
  // P07-06 §4.4 п.7: skip reserves in maintenance; if every eligible reserve is paused the
  // delivery is deferred (non-terminal), never silently completed or failed.
  const candidate = eligible.find((ep) => !ep.connectionMaintenance);
  if (!candidate) {
    return eligible.length > 0
      ? { ok: false, reason: 'CHANNEL_MAINTENANCE' }
      : { ok: false, reason: 'NO_RESERVE_CANDIDATE' };
  }

  return { ok: true, candidate };
}

async function loadIdentityVisibilitySettings(
  client: PoolClient,
  identityId: string,
): Promise<VisibilitySettings> {
  const { rows: [row] } = await client.query<{
    address_visible: boolean;
    contacts_visible: boolean;
    files_visible: boolean;
    messages_visible: boolean;
    manage_allowed: boolean;
    notify_others: boolean;
    version: number;
  }>(`
    SELECT address_visible, contacts_visible, files_visible, messages_visible,
           manage_allowed, notify_others, version
      FROM foundation.identity_visibility_settings
     WHERE identity_id = $1::uuid`,
  [identityId]);

  if (await hasUnresolvedScope(client, 'SETTINGS', identityId)) {
    return {
      addressVisible: false,
      contactsVisible: false,
      filesVisible: false,
      messagesVisible: false,
      manageAllowed: false,
      notifyOthers: false,
      version: row?.version ?? 0,
    };
  }

  if (!row) {
    return DEFAULT_VISIBILITY_SETTINGS;
  }

  return {
    addressVisible: row.address_visible,
    contactsVisible: row.contacts_visible,
    filesVisible: row.files_visible,
    messagesVisible: row.messages_visible,
    manageAllowed: row.manage_allowed,
    notifyOthers: row.notify_others,
    version: row.version,
  };
}

/**
 * Loads non-secret visible fields permitted for group-copy notifications (§5.5, P07-04 §5.2).
 * Never exposes address or contacts when `ownerSettings` disallows them.
 */
export async function loadRequestVisibleFieldsForCopy(
  client: PoolClient,
  requestId: string,
  ownerIdentityId: string,
  ownerSettings: VisibilitySettings,
): Promise<NotificationVisibleFields> {
  if (!ownerSettings.addressVisible && !ownerSettings.contactsVisible) {
    return { address: null, contacts: null };
  }

  const { rows: [row] } = await client.query<{ district_name: string | null }>(`
    SELECT d.name AS district_name
      FROM foundation.requests r
      JOIN foundation.request_channel_origins o
        ON o.request_id = r.id AND o.identity_id = $2::uuid
      LEFT JOIN foundation.request_address_revisions ar
        ON ar.request_id = r.id AND ar.id = r.current_address_revision_id
      LEFT JOIN foundation.administrative_districts d
        ON d.id = ar.district_id AND d.city_id = r.city_id
     WHERE r.id = $1::uuid`,
  [requestId, ownerIdentityId]);

  return {
    address: ownerSettings.addressVisible ? (row?.district_name ?? null) : null,
    contacts: null,
  };
}

/**
 * Selects eligible group-copy recipients for a request notification (§5.5, D42, D96).
 */
export async function selectGroupCopyRecipients(
  client: PoolClient,
  input: {
    readonly requestId: string;
    readonly ownerIdentityId: string;
    readonly purpose: 'REQUEST_ACCEPTED' | 'STATUS_CHANGED' | 'STAFF_MESSAGE';
    readonly origin?: { readonly bindingId: string; readonly endpointId: string; readonly identityId: string } | undefined;
  },
): Promise<GroupCopySelection> {
  const ownerSettings = await loadIdentityVisibilitySettings(client, input.ownerIdentityId);
  const visibleFields = await loadRequestVisibleFieldsForCopy(
    client,
    input.requestId,
    input.ownerIdentityId,
    ownerSettings,
  );

  let originInfo = input.origin;
  if (!originInfo) {
    const loaded = await loadRequestOriginAndVRoute(client, input.requestId);
    if (
      !loaded ||
      loaded.vRoute === null ||
      loaded.identityId !== input.ownerIdentityId ||
      !(await hasLiveOriginConsent(client, loaded.consentId))
    ) {
      return {
        groupId: null,
        ownerSettings,
        visibleFields: { address: null, contacts: null },
        recipients: [],
      };
    }
    originInfo = {
      bindingId: loaded.bindingId,
      endpointId: loaded.endpointId,
      identityId: loaded.identityId,
    };
  }

  const ownerBasis = await evaluateOwnerGroupBasis(
    client,
    originInfo.bindingId,
    originInfo.endpointId,
    originInfo.identityId,
    { ignoreMaintenance: true },
  );
  if (
    !ownerBasis.allowed ||
    (await hasUnresolvedScope(client, 'SETTINGS', originInfo.identityId)) ||
    (await hasUnresolvedNumberScope(client, originInfo.identityId))
  ) {
    return {
      groupId: null,
      ownerSettings,
      visibleFields: { address: null, contacts: null },
      recipients: [],
    };
  }

  const { rows: [membership] } = await client.query<{ group_id: string }>(`
    SELECT m.group_id
      FROM foundation.history_group_memberships m
     WHERE m.identity_id = $1::uuid
       AND m.left_at IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'MEMBERSHIP'
            AND u.scope_id = m.id
       )
     LIMIT 1`,
  [input.ownerIdentityId]);

  if (!membership) {
    return { groupId: null, ownerSettings, visibleFields, recipients: [] };
  }

  if (input.purpose === 'STAFF_MESSAGE' && !ownerSettings.messagesVisible) {
    return { groupId: membership.group_id, ownerSettings, visibleFields, recipients: [] };
  }

  const { rows: coMembers } = await client.query<{ identity_id: string }>(`
    SELECT m.identity_id
      FROM foundation.history_group_memberships m
      JOIN foundation.identity_visibility_settings vs
        ON vs.identity_id = m.identity_id
     WHERE m.group_id = $1::uuid
       AND m.left_at IS NULL
       AND m.identity_id <> $2::uuid
       AND vs.notify_others = true
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'MEMBERSHIP'
            AND u.scope_id = m.id
       )
       AND NOT EXISTS (
         SELECT 1
           FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'SETTINGS'
            AND u.scope_id = m.identity_id
       )
     ORDER BY m.identity_id ASC`,
  [membership.group_id, input.ownerIdentityId]);

  const recipients: GroupCopyRecipient[] = [];
  for (const coMember of coMembers) {
    // P07-ADAPTER-CORE §5.2 п.3: the per-channel `channel_endpoint_permissions` filter is
    // applied inside `listMessengersWithCommunicationRight`.
    const messengers = await listMessengersWithCommunicationRight(client, coMember.identity_id);
    const best = messengers.find((ep) => !ep.connectionMaintenance) ?? messengers[0];
    if (best) {
      recipients.push({ recipientIdentityId: coMember.identity_id, endpoint: best });
    }
  }

  return {
    groupId: membership.group_id,
    ownerSettings,
    visibleFields,
    recipients,
  };
}
