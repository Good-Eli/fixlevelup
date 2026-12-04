/**
 * P07-04 · Unified client authorization (`authorizeClientRead` / `authorizeClientCommand`)
 * implementing the 10-step lock order (§3.4) and 7-step access basis (§5.2).
 */
import type { PoolClient } from 'pg';
import type { P07ChannelContext, VisibilitySettings } from '@fixlevelup/p03-contracts/p07';
import {
  computeAccessEpoch,
  computeCardCommandETag,
  computeCompositionVersion,
  computeVisibilityVersion,
} from '../../requests/crypto/client-handle.js';
import { lockIdentityKeys } from '../../requests/identity/continuation.js';
import { lockConsent } from '../../requests/intake/basis.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { deny } from '../../requests/intake/errors.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

export type AccessBasisKind = 'OWN' | 'GROUP' | 'D25_LOCAL' | 'D25_CROSS';

export interface AuthorizedReaderContext {
  readonly connectionId: string;
  readonly provider: 'TG' | 'VK' | 'MAX';
  readonly endpointId: string;
  readonly identityId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly mode: 'ALLOWED' | 'CONSENT_REQUIRED' | 'LOCAL_ONLY';
  readonly crossBasis: string | null;
}

export interface AuthorizedRequestAccess {
  readonly reader: AuthorizedReaderContext;
  readonly requestId: string;
  readonly requestStatus: string;
  readonly ownerIdentityId: string;
  readonly originEndpointId: string;
  readonly originConsentId: string;
  readonly requestRowVersion: number;
  readonly contactRevisionId: string | null;
  readonly accessBasisKind: AccessBasisKind;
  readonly membershipId: string | null;
  readonly membershipVersion: number | null;
  readonly ownerChainBindingId: string | null;
  readonly ownerChainBindingVersion: number | null;
  readonly ownerEffectiveCrossBasis: string | null;
  readonly settings: VisibilitySettings;
  readonly settingsMissing: boolean;
  readonly compositionVersion: string;
  readonly visibilityVersion: string;
  readonly cardETag: string;
  readonly accessEpoch: string;
}

export const ACTIVE_BINDING_CROSS_BASIS_SQL = `
  SELECT binding.id,
         binding.identity_id,
         binding.endpoint_id,
         binding.binding_version,
         binding.cross_channel_mode,
         CASE WHEN binding.cross_channel_mode = 'ALLOWED' THEN CASE
           WHEN binding.cross_channel_basis = 'PLATFORM_UNRESTRICTED' AND connection.provider = 'TG' THEN 'TG'
           WHEN binding.cross_channel_basis = 'CUSTOMER_CONSENT' AND connection.provider = 'MAX'
             AND consent.id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM foundation.legal_documents document
                WHERE document.id = consent.document_id
                  AND document.current_version_id = consent.document_version_id
                  AND document.purpose = 'CROSS_CHANNEL_IDENTITY'
                  AND document.kind = 'CONSENT_FORM'
             )
             AND NOT EXISTS (SELECT 1 FROM foundation.consent_records revoked WHERE revoked.supersedes_id = consent.id)
             AND NOT EXISTS (
               SELECT 1 FROM foundation.restore_unresolved_scopes u
                WHERE u.scope_kind = 'CONSENT' AND u.scope_id = consent.id
             )
             THEN concat('MAX:', consent.id, ':', consent.document_version_id)
         END END AS cross_basis
    FROM foundation.endpoint_bindings binding
    JOIN foundation.channel_endpoints endpoint ON endpoint.id = binding.endpoint_id AND endpoint.state = 'ACTIVE'
    JOIN foundation.channel_connections connection ON connection.id = endpoint.connection_id AND connection.state = 'ACTIVE'
    LEFT JOIN foundation.channel_connection_controls connection_ctl ON connection_ctl.connection_id = connection.id
    LEFT JOIN foundation.consent_records consent
      ON consent.id = binding.cross_channel_consent_id
     AND consent.channel_endpoint_id = endpoint.id
     AND consent.purpose = 'CROSS_CHANNEL_IDENTITY'
     AND consent.source = 'CHANNEL'
     AND consent.action = 'GIVEN'
   WHERE binding.state = 'ACTIVE'
     -- P07-06 §4.4 п.6: a connection in maintenance admits no active binding.
     AND coalesce(connection_ctl.maintenance, false) = false
     AND NOT EXISTS (
       SELECT 1 FROM foundation.restore_unresolved_scopes u
        WHERE u.scope_kind = 'BINDING' AND u.scope_id = binding.id
     )`;

const ACTIVE_BINDING_CROSS_BASIS_IGNORE_MAINTENANCE_SQL = `
  SELECT binding.id,
         binding.identity_id,
         binding.endpoint_id,
         binding.binding_version,
         binding.cross_channel_mode,
         CASE WHEN binding.cross_channel_mode = 'ALLOWED' THEN CASE
           WHEN binding.cross_channel_basis = 'PLATFORM_UNRESTRICTED' AND connection.provider = 'TG' THEN 'TG'
           WHEN binding.cross_channel_basis = 'CUSTOMER_CONSENT' AND connection.provider = 'MAX'
             AND consent.id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM foundation.legal_documents document
                WHERE document.id = consent.document_id
                  AND document.current_version_id = consent.document_version_id
                  AND document.purpose = 'CROSS_CHANNEL_IDENTITY'
                  AND document.kind = 'CONSENT_FORM'
             )
             AND NOT EXISTS (SELECT 1 FROM foundation.consent_records revoked WHERE revoked.supersedes_id = consent.id)
             AND NOT EXISTS (
               SELECT 1 FROM foundation.restore_unresolved_scopes u
                WHERE u.scope_kind = 'CONSENT' AND u.scope_id = consent.id
             )
             THEN concat('MAX:', consent.id, ':', consent.document_version_id)
         END END AS cross_basis
    FROM foundation.endpoint_bindings binding
    JOIN foundation.channel_endpoints endpoint ON endpoint.id = binding.endpoint_id AND endpoint.state = 'ACTIVE'
    JOIN foundation.channel_connections connection ON connection.id = endpoint.connection_id AND connection.state = 'ACTIVE'
    LEFT JOIN foundation.consent_records consent
      ON consent.id = binding.cross_channel_consent_id
     AND consent.channel_endpoint_id = endpoint.id
     AND consent.purpose = 'CROSS_CHANNEL_IDENTITY'
     AND consent.source = 'CHANNEL'
     AND consent.action = 'GIVEN'
   WHERE binding.state = 'ACTIVE'
     AND NOT EXISTS (
       SELECT 1 FROM foundation.restore_unresolved_scopes u
        WHERE u.scope_kind = 'BINDING' AND u.scope_id = binding.id
     )`;

export async function activeBindingCrossBasisSql(
  client: Pick<PoolClient, 'query'>,
  options?: { readonly ignoreMaintenance?: boolean },
): Promise<string> {
  if (options?.ignoreMaintenance || !(await hasChannelConnectionControls(client))) {
    return ACTIVE_BINDING_CROSS_BASIS_IGNORE_MAINTENANCE_SQL;
  }
  return ACTIVE_BINDING_CROSS_BASIS_SQL;
}

export async function peekReaderIdentity(
  client: PoolClient,
  context: P07ChannelContext,
): Promise<{ readonly endpointId: string; readonly bindingId: string; readonly identityId: string }> {
  const hasControls = await hasChannelConnectionControls(client);
  const { rows: [row] } = await client.query<{
    endpoint_id: string;
    binding_id: string;
    identity_id: string;
  }>(`
    SELECT e.id AS endpoint_id, b.id AS binding_id, b.identity_id
      FROM foundation.channel_connections cc
      ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
      JOIN foundation.channel_endpoints e ON e.connection_id = cc.id AND e.subject = $2
      JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
     WHERE cc.id = $1::uuid AND cc.provider = $3 AND cc.environment = $4
       AND cc.state = 'ACTIVE' AND e.state = 'ACTIVE'
       ${hasControls ? '-- P07-06 §4.4 п.6: neutral 404 in maintenance (no 409 STALE_CLAIM leak downstream).\n       AND coalesce(ctl.maintenance, false) = false' : ''}`,
  [context.connectionId, context.subject, context.provider, context.environment]);
  if (!row) { return deny('NOT_FOUND'); }
  return { endpointId: row.endpoint_id, bindingId: row.binding_id, identityId: row.identity_id };
}

export async function lockReaderContext(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  context: P07ChannelContext,
  options?: {
    readonly extraConnectionIds?: readonly string[];
    readonly extraIdentityIds?: readonly string[];
    readonly endpointForUpdate?: boolean;
    readonly bindingForUpdate?: boolean;
    readonly lockRequestProcessingConsentDoc?: boolean;
  },
): Promise<AuthorizedReaderContext> {
  await gate.assertRuntimeReady(client);

  let expectedIdentityId = (await peekReaderIdentity(client, context)).identityId;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await client.query('SAVEPOINT p07_reader_lock');
    try {
      // Step 1: shared connection advisory locks in ascending order.
      const connIds = [...new Set([context.connectionId, ...(options?.extraConnectionIds ?? [])])].sort();
      for (const cid of connIds) {
        await client.query(
          'SELECT pg_catalog.pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))',
          [cid],
        );
      }

      const hasControls = await hasChannelConnectionControls(client);
      const { rows: [conn] } = await client.query<{ id: string; provider: 'TG' | 'VK' | 'MAX'; state: string; maintenance: boolean }>(`
        SELECT cc.id, cc.provider, cc.state, ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS maintenance
          FROM foundation.channel_connections cc
          ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
         WHERE cc.id = $1::uuid AND cc.provider = $2 AND cc.environment = $3`,
      [context.connectionId, context.provider, context.environment]);
      // P07-06 §4.4 п.6: under (2) SHARED; maintenance is the same neutral 404 as SUSPENDED.
      if (!conn || conn.state !== 'ACTIVE' || conn.maintenance) { return deny('NOT_FOUND'); }

      // Step 3: channel_endpoints FOR SHARE / FOR UPDATE.
      const epLock = options?.endpointForUpdate ? 'FOR UPDATE' : 'FOR SHARE';
      const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(`
        SELECT id, state
          FROM foundation.channel_endpoints
         WHERE connection_id = $1::uuid AND subject = $2
         ${epLock}`,
      [conn.id, context.subject]);
      if (!endpoint || endpoint.state !== 'ACTIVE') { return deny('NOT_FOUND'); }

      if (options?.lockRequestProcessingConsentDoc) {
        await lockConsent(client);
      }

      // Step 4: endpoint_bindings FOR SHARE / FOR UPDATE.
      const bLock = options?.bindingForUpdate ? 'FOR UPDATE' : 'FOR SHARE';
      const { rows: [binding] } = await client.query<{
        id: string; identity_id: string; binding_version: number; cross_channel_mode: string;
      }>(`
        SELECT id, identity_id, binding_version, cross_channel_mode
          FROM foundation.endpoint_bindings
         WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'
         ${bLock}`,
      [endpoint.id]);
      if (!binding) { return deny('NOT_FOUND'); }
      await gate.assertScopeResolved(client, 'BINDING', binding.id, 'NOT_FOUND');

      if (binding.identity_id !== expectedIdentityId) {
        expectedIdentityId = binding.identity_id;
        await client.query('ROLLBACK TO SAVEPOINT p07_reader_lock');
        continue;
      }

      // Step 5: identity advisory locks in ascending UUID order.
      await lockIdentityKeys(client, [binding.identity_id, ...(options?.extraIdentityIds ?? [])]);

      // Step 6: legal_documents[CROSS_CHANNEL_IDENTITY] FOR SHARE.
      await client.query(`
        SELECT id FROM foundation.legal_documents
         WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'
         FOR SHARE`);

      // Re-read effective cross-basis under all locks.
      const { rows: [effective] } = await client.query<{
        id: string; identity_id: string; binding_version: number; cross_channel_mode: string; cross_basis: string | null;
      }>(`
        WITH active_bindings AS (${await activeBindingCrossBasisSql(client)})
        SELECT id, identity_id, binding_version, cross_channel_mode, cross_basis
          FROM active_bindings
         WHERE id = $1::uuid`,
      [binding.id]);
      if (!effective) { return deny('NOT_FOUND'); }

      await client.query('RELEASE SAVEPOINT p07_reader_lock');
      return {
        connectionId: conn.id,
        provider: conn.provider,
        endpointId: endpoint.id,
        identityId: effective.identity_id,
        bindingId: effective.id,
        bindingVersion: effective.binding_version,
        mode: effective.cross_channel_mode as AuthorizedReaderContext['mode'],
        crossBasis: effective.cross_basis,
      };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT p07_reader_lock').catch(() => undefined);
      throw error;
    }
  }
  return deny('NOT_FOUND');
}

export async function loadVisibilitySettings(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  identityId: string,
): Promise<{ readonly settings: VisibilitySettings; readonly missing: boolean; readonly unresolved: boolean }> {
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
     WHERE identity_id = $1::uuid
     FOR SHARE`,
  [identityId]);
  const unresolved = await gate.hasUnresolvedScope(client, 'SETTINGS', identityId);
  if (unresolved) {
    return {
      settings: {
        addressVisible: false,
        contactsVisible: false,
        filesVisible: false,
        messagesVisible: false,
        manageAllowed: false,
        notifyOthers: false,
        version: row?.version ?? 0,
      },
      missing: row === undefined,
      unresolved: true,
    };
  }
  if (!row) {
    return {
      settings: {
        addressVisible: false,
        contactsVisible: false,
        filesVisible: false,
        messagesVisible: false,
        manageAllowed: true,
        notifyOthers: false,
        version: 0,
      },
      missing: true,
      unresolved: false,
    };
  }
  return {
    settings: {
      addressVisible: row.address_visible,
      contactsVisible: row.contacts_visible,
      filesVisible: row.files_visible,
      messagesVisible: row.messages_visible,
      manageAllowed: row.manage_allowed,
      notifyOthers: row.notify_others,
      version: row.version,
    },
    missing: false,
    unresolved: false,
  };
}

export async function loadGroupComposition(
  client: PoolClient,
  identityId: string,
): Promise<{
  readonly groupId: string;
  readonly stateVersion: number;
  readonly members: readonly { readonly membershipId: string; readonly identityId: string; readonly joinedAtUtc: string }[];
  readonly compositionVersion: string;
} | null> {
  const { rows: [myMem] } = await client.query<{ id: string; group_id: string }>(`
    SELECT m.id, m.group_id
      FROM foundation.history_group_memberships m
     WHERE m.identity_id = $1::uuid
       AND m.left_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
       )`,
  [identityId]);
  if (!myMem) { return null; }

  const { rows: [grp] } = await client.query<{ id: string; state_version: number }>(`
    SELECT id, state_version
      FROM foundation.history_groups
     WHERE id = $1::uuid
     FOR SHARE`,
  [myMem.group_id]);
  if (!grp) { return null; }

  const { rows: members } = await client.query<{
    membership_id: string; identity_id: string; joined_at_utc: string;
  }>(`
    SELECT m.id AS membership_id,
           m.identity_id,
           to_char(m.joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS joined_at_utc
      FROM foundation.history_group_memberships m
     WHERE m.group_id = $1::uuid
       AND m.left_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
       )
     ORDER BY m.identity_id ASC
     FOR SHARE`,
  [grp.id]);
  if (!members.some((m) => m.identity_id === identityId)) { return null; }

  const mapped = members.map((m) => ({
    membershipId: m.membership_id,
    identityId: m.identity_id,
    joinedAtUtc: m.joined_at_utc,
  }));
  return {
    groupId: grp.id,
    stateVersion: grp.state_version,
    members: mapped,
    compositionVersion: computeCompositionVersion({
      groupId: grp.id,
      stateVersion: grp.state_version,
      members: mapped,
    }),
  };
}

/**
 * Evaluates owner binding chain cross-channel eligibility for GROUP access (04 §5.2, Q04-12).
 * Returns `{ allowed: true, chainBindingId, chainBindingVersion, effectiveCrossBasis }` or `{ allowed: false }`.
 */
export async function evaluateOwnerGroupBasis(
  client: PoolClient,
  originBindingId: string,
  originEndpointId: string,
  ownerIdentityId: string,
  options?: { readonly ignoreMaintenance?: boolean },
): Promise<
  | {
    readonly allowed: true;
    readonly chainBindingId: string;
    readonly chainBindingVersion: number;
    readonly effectiveCrossBasis: string;
  }
  | { readonly allowed: false }
> {
  const hasControls = await hasChannelConnectionControls(client);
  const { rows: [chain] } = await client.query<{
    binding_id: string;
    binding_version: number;
    state: string;
    revoke_reason: string | null;
    endpoint_state: string;
    connection_state: string;
    connection_maintenance: boolean;
    cross_channel_mode: string;
    cross_channel_basis: string | null;
    cross_channel_consent_id: string | null;
    consent_document_version_id: string | null;
    active_cross_basis: string | null;
    has_other_active_cross: boolean;
    revoked_consent_valid: boolean;
    binding_unresolved: boolean;
  }>(`
    WITH RECURSIVE chain(binding_id, depth) AS (
      SELECT $1::uuid, 0
      UNION
      SELECT succ.next_id, c.depth + 1
        FROM chain c
        JOIN LATERAL (
          SELECT n.new_binding_id AS next_id
            FROM foundation.identity_number_changes n
           WHERE n.old_binding_id = c.binding_id AND n.endpoint_id = $2::uuid AND n.identity_id = $3::uuid
          UNION ALL
          SELECT cc.new_binding_id AS next_id
            FROM foundation.channel_binding_consent_changes cc
           WHERE cc.old_binding_id = c.binding_id AND cc.endpoint_id = $2::uuid AND cc.identity_id = $3::uuid
          UNION ALL
          SELECT lc.result_binding_id AS next_id
            FROM foundation.channel_link_confirmations lc
            JOIN foundation.endpoint_bindings cb ON cb.id = lc.result_binding_id
           WHERE lc.new_binding_id = c.binding_id AND lc.state = 'CONSUMED'
             AND lc.result_binding_id IS NOT NULL AND cb.identity_id = $3::uuid
          UNION ALL
          SELECT nb.id AS next_id
            FROM foundation.endpoint_bindings ob
            JOIN foundation.endpoint_bindings nb
              ON nb.endpoint_id = ob.endpoint_id
             AND nb.identity_id = ob.identity_id
             AND nb.binding_version > ob.binding_version
            JOIN foundation.number_reissue_events nre
              ON nre.new_identity_id = ob.identity_id
           WHERE ob.id = c.binding_id
             AND ob.endpoint_id = $2::uuid
             AND ob.identity_id = $3::uuid
             AND ob.state = 'REVOKED'
             AND ob.revoke_reason = 'NUMBER_REISSUED'
        ) succ ON true
       WHERE c.depth < 32
    ),
    latest AS (
      SELECT b.id AS binding_id, b.binding_version, b.state, b.revoke_reason,
             b.cross_channel_mode, b.cross_channel_basis, b.cross_channel_consent_id,
             e.connection_id, e.id AS endpoint_id, e.state AS endpoint_state, cc.state AS connection_state,
             ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance
        FROM chain ch
        JOIN foundation.endpoint_bindings b ON b.id = ch.binding_id AND b.identity_id = $3::uuid
        JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id
        JOIN foundation.channel_connections cc ON cc.id = e.connection_id
        ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
       ORDER BY ch.depth DESC, b.binding_version DESC
       LIMIT 1
    ),
    active_bindings AS (${await activeBindingCrossBasisSql(client, options)})
    SELECT l.binding_id,
           l.binding_version,
           l.state,
           l.revoke_reason,
           l.endpoint_state,
           l.connection_state,
           l.connection_maintenance,
           l.cross_channel_mode,
           l.cross_channel_basis,
           l.cross_channel_consent_id,
           (SELECT cr.document_version_id FROM foundation.consent_records cr WHERE cr.id = l.cross_channel_consent_id)
             AS consent_document_version_id,
           ab.cross_basis AS active_cross_basis,
           EXISTS (SELECT 1 FROM active_bindings other WHERE other.identity_id = $3::uuid AND other.cross_basis IS NOT NULL)
             AS has_other_active_cross,
           EXISTS (
             SELECT 1 FROM foundation.restore_unresolved_scopes u
              WHERE u.scope_kind = 'BINDING'
                AND (u.scope_id = l.binding_id OR u.scope_id = $1::uuid OR u.scope_id IN (SELECT ch.binding_id FROM chain ch))
           ) AS binding_unresolved,
           (
             l.cross_channel_mode = 'ALLOWED' AND (
               (l.cross_channel_basis = 'PLATFORM_UNRESTRICTED'
                AND EXISTS (SELECT 1 FROM foundation.channel_connections cc WHERE cc.id = l.connection_id AND cc.provider = 'TG'))
               OR (
                 l.cross_channel_basis = 'CUSTOMER_CONSENT'
                 AND l.cross_channel_consent_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM foundation.consent_records cr
                    JOIN foundation.legal_documents ld ON ld.id = cr.document_id
                   WHERE cr.id = l.cross_channel_consent_id
                     AND cr.channel_endpoint_id = l.endpoint_id
                     AND cr.purpose = 'CROSS_CHANNEL_IDENTITY'
                     AND cr.source = 'CHANNEL'
                     AND cr.action = 'GIVEN'
                     AND ld.purpose = 'CROSS_CHANNEL_IDENTITY'
                     AND ld.kind = 'CONSENT_FORM'
                     AND ld.current_version_id = cr.document_version_id
                     AND NOT EXISTS (SELECT 1 FROM foundation.consent_records rev WHERE rev.supersedes_id = cr.id)
                     AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'CONSENT' AND u.scope_id = cr.id)
                 )
               )
             )
           ) AS revoked_consent_valid
      FROM latest l
      LEFT JOIN active_bindings ab ON ab.id = l.binding_id`,
  [originBindingId, originEndpointId, ownerIdentityId]);

  if (!chain || chain.binding_unresolved) { return { allowed: false }; }

  // 3(a): direct active successor chain with non-null cross_basis
  if (chain.state === 'ACTIVE' && chain.active_cross_basis !== null) {
    return {
      allowed: true,
      chainBindingId: chain.binding_id,
      chainBindingVersion: chain.binding_version,
      effectiveCrossBasis: chain.active_cross_basis,
    };
  }

  // 3(b) Q04-12: old bot detached/revoked (not CONSENT_CHANGED, not NUMBER_REISSUED, not FENCE_RESTORED),
  // or endpoint/connection deactivated while binding remained ACTIVE,
  // prior binding had valid cross-channel basis, and owner has >= 1 active binding with cross_basis.
  if (
    ((chain.state === 'REVOKED'
      && chain.revoke_reason !== 'CONSENT_CHANGED'
      && chain.revoke_reason !== 'NUMBER_REISSUED'
      && chain.revoke_reason !== 'FENCE_RESTORED')
      || (chain.state === 'ACTIVE' && (chain.endpoint_state !== 'ACTIVE' || chain.connection_state !== 'ACTIVE' || (!options?.ignoreMaintenance && chain.connection_maintenance))))
    && chain.revoked_consent_valid
    && chain.has_other_active_cross
  ) {
    const basisLabel = chain.cross_channel_basis === 'PLATFORM_UNRESTRICTED'
      ? 'TG'
      : `MAX:${chain.cross_channel_consent_id ?? ''}:${chain.consent_document_version_id ?? ''}`;
    return {
      allowed: true,
      chainBindingId: chain.binding_id,
      chainBindingVersion: chain.binding_version,
      effectiveCrossBasis: basisLabel,
    };
  }

  return { allowed: false };
}

export async function authorizeClientAccess(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
    readonly mode: 'READ' | 'COMMAND';
    readonly requestLock?: 'SHARE' | 'UPDATE';
    readonly lockFileRuntimeEpoch?: boolean;
    readonly lockRequestProcessingConsentDoc?: boolean;
    readonly requireFilesVisible?: boolean;
    readonly expectedHandle?: {
      readonly readerIdentityId: string;
      readonly readerEndpointId: string;
      readonly ownerIdentityId: string;
      readonly accessEpoch: string;
    };
    readonly prelocked?: { readonly reader: AuthorizedReaderContext };
  },
): Promise<AuthorizedRequestAccess> {
  await gate.assertRuntimeReady(client);

  let reader: AuthorizedReaderContext;
  let expectedOwnerIdentityId: string | null = null;
  if (input.prelocked) {
    reader = input.prelocked.reader;
  } else {
    if (input.lockFileRuntimeEpoch) {
      // Step 0 (04c): file_runtime_epochs FOR SHARE before connection/identity/request locks.
      await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    }

    // Hints for Step 1 connection lock and Step 5 identity lock before taking locks.
    const { rows: [hint] } = await client.query<{
      owner_identity_id: string;
      origin_connection_id: string;
    }>(`
      SELECT o.identity_id AS owner_identity_id, o.connection_id AS origin_connection_id
        FROM foundation.request_channel_origins o
       WHERE o.request_id = $1::uuid`,
    [input.requestId]);
    if (!hint) { return deny('NOT_FOUND'); }
    expectedOwnerIdentityId = hint.owner_identity_id;

    reader = await lockReaderContext(client, gate, input.context, {
      extraConnectionIds: [hint.origin_connection_id],
      extraIdentityIds: [hint.owner_identity_id],
      ...(input.lockRequestProcessingConsentDoc !== undefined
        ? { lockRequestProcessingConsentDoc: input.lockRequestProcessingConsentDoc }
        : {}),
    });
  }

  // Step 7: foundation.requests (FOR SHARE / FOR UPDATE, or plain SELECT when prelocked).
  const lockSuffix = input.prelocked
    ? ''
    : input.requestLock === 'UPDATE'
      ? 'FOR UPDATE OF r'
      : 'FOR SHARE OF r';
  const { rows: [reqRow] } = await client.query<{
    row_version: number;
    status: string;
    current_contact_revision_id: string | null;
    origin_identity_id: string;
    origin_endpoint_id: string;
    origin_binding_id: string;
    origin_consent_id: string;
    origin_proof_id: string;
    origin_created_event_id: string | null;
  }>(`
    SELECT r.row_version, r.status, r.current_contact_revision_id,
           o.identity_id AS origin_identity_id, o.endpoint_id AS origin_endpoint_id,
           o.binding_id AS origin_binding_id, o.consent_id AS origin_consent_id,
           o.proof_id AS origin_proof_id, o.created_event_id AS origin_created_event_id
      FROM foundation.requests r
      JOIN foundation.request_channel_origins o ON o.request_id = r.id
     WHERE r.id = $1::uuid
     ${lockSuffix}`,
  [input.requestId]);
  if (!reqRow) { return deny('NOT_FOUND'); }
  if (expectedOwnerIdentityId !== null && reqRow.origin_identity_id !== expectedOwnerIdentityId) { return deny('NOT_FOUND'); }

  // Legal basis: origin.consent_id (REQUEST_PROCESSING, GIVEN, not superseded, not UNRESOLVED).
  await gate.assertScopeResolved(client, 'CONSENT', reqRow.origin_consent_id, 'NOT_FOUND');
  const { rows: [consentOk] } = await client.query<{ ok: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM foundation.consent_records c
       WHERE c.id = $1::uuid
         AND c.purpose = 'REQUEST_PROCESSING'
         AND c.action = 'GIVEN'
         AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = c.id)
    ) AS ok`,
  [reqRow.origin_consent_id]);
  if (!consentOk?.ok) { return deny('NOT_FOUND'); }

  // A3 contact attestation check (Q04-11).
  if (reqRow.origin_created_event_id !== null) {
    const { rows: [a3Ok] } = await client.query<{ ok: boolean }>(`
      SELECT EXISTS (
        SELECT 1
          FROM foundation.request_contact_attestations a
          JOIN foundation.request_phone_link_challenges c ON c.id = a.invitation_id
         WHERE a.request_id = $1::uuid
           AND a.contact_revision_id = $2::uuid
           AND a.state = 'CLIENT_CONFIRMED'
           AND a.source = 'CHANNEL'
           AND a.event_id = $3::uuid
           AND a.proof_id = $4::uuid
           AND c.request_id = $1::uuid
           AND c.contact_revision_id = a.contact_revision_id
           AND c.state = 'CONSUMED'
           AND c.consumed_event_id = $3::uuid
           AND c.consumed_proof_id = $4::uuid
           AND c.consumed_endpoint_id = $5::uuid
      ) AS ok`,
    [
      input.requestId,
      reqRow.current_contact_revision_id,
      reqRow.origin_created_event_id,
      reqRow.origin_proof_id,
      reqRow.origin_endpoint_id,
    ]);
    if (!a3Ok?.ok) { return deny('NOT_FOUND'); }
  }

  // Determine access basis (OWN -> D25_LOCAL -> D25_CROSS -> GROUP).
  let accessBasisKind: AccessBasisKind;
  let membershipId: string | null = null;
  let membershipVersion: number | null = null;
  let membershipOrEdgeId = 'S';
  let ownerChainBindingId: string | null = null;
  let ownerChainBindingVersion: number | null = null;
  let ownerEffectiveCrossBasis: string | null;

  if (reader.identityId === reqRow.origin_identity_id) {
    if (reader.endpointId === reqRow.origin_endpoint_id) {
      accessBasisKind = 'OWN';
      ownerChainBindingId = reader.bindingId;
      ownerChainBindingVersion = reader.bindingVersion;
      ownerEffectiveCrossBasis = reader.crossBasis;
    } else {
      if (reader.crossBasis === null) { return deny('NOT_FOUND'); }
      const ownerBasis = await evaluateOwnerGroupBasis(
        client,
        reqRow.origin_binding_id,
        reqRow.origin_endpoint_id,
        reqRow.origin_identity_id,
      );
      if (!ownerBasis.allowed) { return deny('NOT_FOUND'); }
      accessBasisKind = 'OWN';
      ownerChainBindingId = ownerBasis.chainBindingId;
      ownerChainBindingVersion = ownerBasis.chainBindingVersion;
      ownerEffectiveCrossBasis = ownerBasis.effectiveCrossBasis;
    }
  } else {
    // Check D25 local / cross walk (following binding successors and checking depth >= 33 -> NOT_READY).
    const { rows: d25Rows } = await client.query<{
      edge_id: string;
      kind: 'D25_LOCAL' | 'D25_CROSS';
      cross_basis: string | null;
      edge_binding_id: string | null;
      edge_binding_version: number | null;
      depth: number;
    }>(`
      WITH RECURSIVE active_bindings AS (${await activeBindingCrossBasisSql(client)}),
      reachable_continuations(edge_id, identity_id, prior_identity_id, continuation_binding_id, endpoint_id, depth) AS (
        SELECT d.id, d.identity_id, d.prior_identity_id, d.continuation_binding_id, c.new_endpoint_id, 1
          FROM foundation.identity_continuations d
          JOIN foundation.channel_link_confirmations c
            ON c.result_binding_id = d.continuation_binding_id AND c.state = 'CONSUMED'
         WHERE d.identity_id = $1::uuid AND d.rule = 'B31' AND d.prior_identity_id IS NOT NULL
        UNION
        SELECT d.id, d.identity_id, d.prior_identity_id, d.continuation_binding_id, c.new_endpoint_id, rc.depth + 1
          FROM reachable_continuations rc
          JOIN foundation.identity_continuations d
            ON d.identity_id = rc.prior_identity_id AND d.rule = 'B31' AND d.prior_identity_id IS NOT NULL
          JOIN foundation.channel_link_confirmations c
            ON c.result_binding_id = d.continuation_binding_id AND c.state = 'CONSUMED'
         WHERE rc.depth < 34
      ),
      binding_succ(start_binding_id, binding_id, depth) AS (
        SELECT DISTINCT rc.continuation_binding_id, rc.continuation_binding_id, 0
          FROM reachable_continuations rc
        UNION
        SELECT bs.start_binding_id, succ.next_id, bs.depth + 1
          FROM binding_succ bs
          JOIN LATERAL (
            SELECT n.new_binding_id AS next_id
              FROM foundation.identity_number_changes n
             WHERE n.old_binding_id = bs.binding_id
            UNION ALL
            SELECT cc.new_binding_id AS next_id
              FROM foundation.channel_binding_consent_changes cc
             WHERE cc.old_binding_id = bs.binding_id
          ) succ ON true
         WHERE bs.depth < 32
      ),
      binding_chain AS (
        SELECT rc.edge_id, rc.identity_id, rc.prior_identity_id, rc.endpoint_id,
               bs.binding_id
          FROM reachable_continuations rc
          JOIN binding_succ bs ON bs.start_binding_id = rc.continuation_binding_id
      ),
      edges AS (
        SELECT ch.edge_id, ch.identity_id, ch.prior_identity_id, ch.endpoint_id,
               ab.id AS binding_id, ab.binding_version, ab.cross_basis
          FROM binding_chain ch
          JOIN active_bindings ab ON ab.id = ch.binding_id
      ),
      local_walk(identity_id, edge_id, depth) AS (
        SELECT $1::uuid, NULL::uuid, 0
        UNION
        SELECT e.prior_identity_id, e.edge_id, lw.depth + 1
          FROM local_walk lw
          JOIN edges e ON e.identity_id = lw.identity_id AND e.endpoint_id = $2::uuid AND e.binding_id = $3::uuid
         WHERE lw.depth < 34
      ),
      cross_walk(identity_id, edge_id, cross_basis, edge_binding_id, edge_binding_version, depth) AS (
        SELECT $1::uuid, NULL::uuid, NULL::text, NULL::uuid, NULL::integer, 0 WHERE $5::text IS NOT NULL
        UNION
        SELECT e.prior_identity_id, e.edge_id, e.cross_basis, e.binding_id, e.binding_version, cw.depth + 1
          FROM cross_walk cw
          JOIN edges e ON e.identity_id = cw.identity_id AND e.cross_basis IS NOT NULL
         WHERE cw.depth < 34
      )
      SELECT edge_id, 'D25_LOCAL'::text AS kind, NULL::text AS cross_basis,
             NULL::uuid AS edge_binding_id, NULL::integer AS edge_binding_version, depth
        FROM local_walk
       WHERE identity_id = $4::uuid AND $6::uuid = $2::uuid AND edge_id IS NOT NULL
      UNION ALL
      SELECT edge_id, 'D25_CROSS'::text AS kind, cross_basis,
             edge_binding_id, edge_binding_version, depth
        FROM cross_walk
       WHERE identity_id = $4::uuid AND edge_id IS NOT NULL
      ORDER BY depth ASC
      LIMIT 2`,
    [
      reader.identityId,
      reader.endpointId,
      reader.bindingId,
      reqRow.origin_identity_id,
      reader.crossBasis,
      reqRow.origin_endpoint_id,
    ]);
    const tooDeep = d25Rows.some((r) => r.depth >= 33);
    if (tooDeep) { return deny('NOT_READY'); }
    const d25 = d25Rows[0];

    if (d25) {
      accessBasisKind = d25.kind;
      membershipOrEdgeId = `C:${d25.edge_id}`;
      ownerEffectiveCrossBasis = d25.cross_basis;
      if (d25.kind === 'D25_CROSS') {
        ownerChainBindingId = d25.edge_binding_id;
        ownerChainBindingVersion = d25.edge_binding_version;
      }
    } else {
      // Group access check (steps 2, 3, 4 of §5.2).
      if (reader.crossBasis === null) { return deny('NOT_FOUND'); }
      const { rows: [pair] } = await client.query<{
        reader_membership_id: string;
        reader_membership_version: number;
      }>(`
        SELECT rm.id AS reader_membership_id, rm.membership_version AS reader_membership_version
          FROM foundation.history_group_memberships rm
          JOIN foundation.history_group_memberships om ON om.group_id = rm.group_id
         WHERE rm.identity_id = $1::uuid AND rm.left_at IS NULL
           AND om.identity_id = $2::uuid AND om.left_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = rm.id)
           AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = om.id)
         LIMIT 1`,
      [reader.identityId, reqRow.origin_identity_id]);
      if (!pair) { return deny('NOT_FOUND'); }

      const ownerBasis = await evaluateOwnerGroupBasis(
        client,
        reqRow.origin_binding_id,
        reqRow.origin_endpoint_id,
        reqRow.origin_identity_id,
      );
      if (!ownerBasis.allowed) { return deny('NOT_FOUND'); }

      accessBasisKind = 'GROUP';
      membershipId = pair.reader_membership_id;
      membershipVersion = pair.reader_membership_version;
      membershipOrEdgeId = pair.reader_membership_id;
      ownerChainBindingId = ownerBasis.chainBindingId;
      ownerChainBindingVersion = ownerBasis.chainBindingVersion;
      ownerEffectiveCrossBasis = ownerBasis.effectiveCrossBasis;
    }
  }

  // Step 8: owner visibility settings & group composition.
  const { settings, missing: settingsMissing, unresolved: settingsUnresolved } = await loadVisibilitySettings(
    client,
    gate,
    reqRow.origin_identity_id,
  );
  const group = await loadGroupComposition(client, reqRow.origin_identity_id);
  const compositionVersion = computeCompositionVersion(group);

  // Compute owner's visibilityVersion & card ETag & accessEpoch.
  const { rows: ownerBindings } = await client.query<{
    id: string; binding_version: number; cross_basis: string | null;
  }>(`
    WITH active_bindings AS (${await activeBindingCrossBasisSql(client)})
    SELECT id, binding_version, cross_basis
      FROM active_bindings
     WHERE identity_id = $1::uuid
     ORDER BY id ASC`,
  [reqRow.origin_identity_id]);

  const ownerConsentBasis = ownerBindings
    .map((b) => `${b.id}:${b.cross_basis ?? 'LOCAL_ONLY'}`)
    .join('|') || 'NO_ACTIVE_BINDING';

  const visibilityVersion = computeVisibilityVersion({
    ownerIdentityId: reqRow.origin_identity_id,
    settingsVersion: settingsMissing ? null : settings.version,
    settingsUnresolved,
    bindings: ownerBindings.map((b) => ({ bindingId: b.id, bindingVersion: b.binding_version })),
    consentBasis: ownerConsentBasis,
  });

  const cardETag = computeCardCommandETag({
    compositionVersion,
    visibilityVersion,
    requestRowVersion: reqRow.row_version,
  });

  const accessEpoch = computeAccessEpoch({
    readerBindingId: reader.bindingId,
    readerBindingVersion: reader.bindingVersion,
    readerCrossBasis: reader.crossBasis,
    ownerAccessKind: accessBasisKind,
    membershipOrEdgeId,
    membershipVersion: membershipVersion ?? 0,
    ownerChainBindingId,
    ownerChainBindingVersion,
    ownerEffectiveCrossBasis,
    originConsentId: reqRow.origin_consent_id,
    contactRevisionId: reqRow.origin_created_event_id !== null ? reqRow.current_contact_revision_id : null,
    settingsVersion: settingsMissing ? null : settings.version,
    settingsUnresolved,
    compositionVersion,
  });

  if (input.expectedHandle) {
    if (
      reader.identityId !== input.expectedHandle.readerIdentityId
      || reader.endpointId !== input.expectedHandle.readerEndpointId
      || reqRow.origin_identity_id !== input.expectedHandle.ownerIdentityId
      || accessEpoch !== input.expectedHandle.accessEpoch
    ) {
      return deny('NOT_FOUND');
    }
  }

  if (input.requireFilesVisible && accessBasisKind !== 'OWN' && !settings.filesVisible) {
    return deny('NOT_FOUND');
  }

  // Command permission check (step 6 of §5.2).
  if (input.mode === 'COMMAND' && accessBasisKind !== 'OWN') {
    if (accessBasisKind !== 'GROUP' || !settings.manageAllowed) {
      return deny('FORBIDDEN');
    }
  }

  return {
    reader,
    requestId: input.requestId,
    requestStatus: reqRow.status,
    ownerIdentityId: reqRow.origin_identity_id,
    originEndpointId: reqRow.origin_endpoint_id,
    originConsentId: reqRow.origin_consent_id,
    requestRowVersion: reqRow.row_version,
    contactRevisionId: reqRow.current_contact_revision_id,
    accessBasisKind,
    membershipId,
    membershipVersion,
    ownerChainBindingId,
    ownerChainBindingVersion,
    ownerEffectiveCrossBasis,
    settings,
    settingsMissing,
    compositionVersion,
    visibilityVersion,
    cardETag,
    accessEpoch,
  };
}

export const authorizeClientRead = authorizeClientAccess;
export const authorizeClientCommand = authorizeClientAccess;
