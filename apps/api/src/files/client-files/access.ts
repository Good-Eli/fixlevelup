/**
 * P07-04c · Dual-branch (`F` + `C`) client file read projection, metadata,
 * durable claim (`Q04-16` concurrency quota), chunk admission (`STALE_CLAIM` vs
 * `NOT_FOUND`), release/drain, and consent fencing (docs/P07-04C-CONTRACT.md §7, §10).
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  ClientFileMetadataDto,
  ClientFileReadClaimDto,
  P07ChannelContext,
} from '@fixlevelup/p03-contracts/p07';
import { openClientHandle } from '../../requests/crypto/client-handle.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import { lockIdentityKeys } from '../../requests/identity/continuation.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { recordAuditInTx } from '../../history/access/audit.js';
import {
  authorizeClientRead,
  lockReaderContext,
  peekReaderIdentity,
} from '../../history/access/authorize.js';
import { openClientFileBytes } from './lifecycle.js';
import { resolveClientFileLimits, type ClientFilesServicePorts } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DEFAULT_CLAIM_TTL_SECONDS = 300;

interface VisibleFileRow {
  readonly id: string;
  readonly intent_id: string;
  readonly mime: string;
  readonly bytes: string;
  readonly source_kind: 'F' | 'C';
  readonly publication_id: string;
  readonly file_consent_id: string;
  readonly access_epoch: string;
  readonly storage_bucket: string;
  readonly object_key: string;
  readonly key_id: string | null;
  readonly nonce: Buffer | null;
  readonly aad_context: string | null;
}

const LIVE_CONSENT_SQL = `
  EXISTS (
    SELECT 1 FROM foundation.consent_records cr
     WHERE cr.id = $CONSENT_COL
       AND cr.purpose = 'REQUEST_PROCESSING'
       AND cr.action = 'GIVEN'
       AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = cr.id)
       AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'CONSENT' AND u.scope_id = cr.id)
  )`;

async function queryVisibleFiles(
  client: PoolClient,
  requestId: string,
  originConsentId: string | null,
  fileId?: string,
): Promise<readonly VisibleFileRow[]> {
  // First verify request origin consent if request has a channel origin.
  if (originConsentId !== null) {
    const { rows: [originOk] } = await client.query<{ ok: boolean }>(
      `SELECT ${LIVE_CONSENT_SQL.replace('$CONSENT_COL', '$1::uuid')} AS ok`,
      [originConsentId],
    );
    if (!originOk?.ok) {
      return [];
    }
  }

  const { rows } = await client.query<VisibleFileRow>(`
    SELECT * FROM (
      -- Branch C: client_file_publications attached via request_client_files
      SELECT rcf.file_id AS id,
             rcf.intent_id,
             p.mime,
             p.byte_size::text AS bytes,
             'C'::text AS source_kind,
             p.file_id AS publication_id,
             cfi.owner_consent_id AS file_consent_id,
             pc.access_epoch::text AS access_epoch,
             s.storage_bucket,
             s.object_key,
             s.key_id,
             s.nonce,
             s.aad_context
        FROM foundation.request_client_files rcf
        JOIN foundation.client_file_intents cfi ON cfi.id = rcf.intent_id
        JOIN foundation.client_file_publications p ON p.file_id = rcf.file_id AND p.intent_id = rcf.intent_id
        JOIN foundation.client_file_sanitized s ON s.id = p.sanitized_id
        JOIN foundation.client_file_privacy_controls pc ON pc.intent_id = rcf.intent_id
       WHERE rcf.request_id = $1::uuid
         AND rcf.state = 'LIVE'
         AND pc.delete_state = 'OPEN'
         AND pc.access_epoch = 1
         AND NOT EXISTS (
           SELECT 1 FROM foundation.restore_unresolved_scopes u
            WHERE u.scope_kind = 'CLIENT_FILE' AND u.scope_id = rcf.file_id AND u.aux_request_id = $1::uuid
         )
         AND (${LIVE_CONSENT_SQL.replace('$CONSENT_COL', 'cfi.owner_consent_id')})

      UNION ALL

      -- Branch F: legacy web request_files not detached by client
      SELECT rf.file_id AS id,
             rf.intent_id,
             fp.mime,
             fp.served_bytes::text AS bytes,
             'F'::text AS source_kind,
             fp.id AS publication_id,
             fui.consent_record_id AS file_consent_id,
             fpc.access_epoch::text AS access_epoch,
             fsa.storage_bucket,
             fsa.object_key,
             NULL::varchar AS key_id,
             NULL::bytea AS nonce,
             NULL::varchar AS aad_context
        FROM foundation.request_files rf
        JOIN foundation.file_upload_intents fui ON fui.id = rf.intent_id
        JOIN foundation.file_publications fp ON fp.id = rf.file_id AND fp.intent_id = rf.intent_id
        JOIN foundation.file_sanitized_attempts fsa ON fsa.id = fp.sanitized_attempt_id
        JOIN foundation.file_privacy_controls fpc ON fpc.intent_id = rf.intent_id
       WHERE rf.request_id = $1::uuid
         AND fpc.delete_state = 'OPEN'
         AND fpc.access_epoch = 1
         AND NOT EXISTS (
           SELECT 1 FROM foundation.request_file_client_detachments d
            WHERE d.request_id = rf.request_id AND d.file_id = rf.file_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM foundation.restore_unresolved_scopes u
            WHERE u.scope_kind = 'CLIENT_FILE' AND u.scope_id = rf.file_id AND u.aux_request_id = $1::uuid
         )
         AND (${LIVE_CONSENT_SQL.replace('$CONSENT_COL', 'fui.consent_record_id')})
    ) combined
    WHERE ($2::uuid IS NULL OR combined.id = $2::uuid)
    ORDER BY combined.id ASC`,
  [requestId, fileId ?? null]);

  return rows;
}

export async function listVisibleClientFilesForCard(
  client: PoolClient,
  input: { readonly requestId: string; readonly originConsentId: string | null },
): Promise<readonly { readonly id: string; readonly mime: string; readonly bytes: number }[]> {
  const rows = await queryVisibleFiles(client, input.requestId, input.originConsentId);
  return rows.map((row) => ({
    id: row.id,
    mime: row.mime,
    bytes: Number(row.bytes),
  }));
}

async function resolveAuthorizedFileTarget(
  client: PoolClient,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'ledger'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
  },
) {
  if (!UUID.test(input.fileId)) { return deny('NOT_FOUND'); }
  const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  if (!head.attestedAfterRestore) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }

  await ports.gate.assertRuntimeReady(client);
  const readerHint = await peekReaderIdentity(client, input.context);
  const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
    `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
  );
  const dbNowMs = clockRow?.now_ms ?? Date.now();

  let opened;
  try {
    opened = openClientHandle(
      ports.ring,
      input.requestHandle,
      {
        readerIdentityId: readerHint.identityId,
        readerEndpointId: readerHint.endpointId,
        purpose: 'CARD_READ',
      },
      dbNowMs,
    );
  } catch (error) {
    if (error instanceof RequestFailure) { throw error; }
    return deny('NOT_FOUND');
  }

  const auth = await authorizeClientRead(client, ports.gate, {
    context: input.context,
    requestId: opened.requestId,
    mode: 'READ',
    requestLock: 'SHARE',
    lockFileRuntimeEpoch: true,
    requireFilesVisible: true,
    expectedHandle: {
      readerIdentityId: readerHint.identityId,
      readerEndpointId: readerHint.endpointId,
      ownerIdentityId: opened.ownerIdentityId,
      accessEpoch: opened.accessEpoch,
    },
  });
  if (
    auth.reader.endpointId !== readerHint.endpointId
    || auth.reader.identityId !== readerHint.identityId
    || auth.ownerIdentityId !== opened.ownerIdentityId
    || auth.accessEpoch !== opened.accessEpoch
  ) {
    return deny('NOT_FOUND');
  }

  await ports.gate.assertScopeResolved(client, 'CLIENT_FILE', input.fileId, 'NOT_FOUND', auth.requestId);

  const filesVisible = auth.accessBasisKind === 'OWN' || auth.settings.filesVisible;
  if (!filesVisible) {
    return deny('NOT_FOUND');
  }

  const [fileRow] = await queryVisibleFiles(client, auth.requestId, auth.originConsentId, input.fileId);
  if (!fileRow) {
    return deny('NOT_FOUND');
  }
  return { auth, fileRow, head };
}

export async function authorizeClientFileMetadata(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'ledger' | 'audit'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
  },
): Promise<ClientFileMetadataDto> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');

    const { auth, fileRow } = await resolveAuthorizedFileTarget(client, ports, input);

    // Synchronous separate-connection disclosure audit BEFORE returning metadata (§7).
    await ports.audit.record('P07_READ_CLIENT_FILE', randomUUID(), {
      requestId: auth.requestId,
      fileId: fileRow.id,
      sourceKind: fileRow.source_kind,
      readerIdentityId: auth.reader.identityId,
      readerEndpointId: auth.reader.endpointId,
      stage: 'METADATA',
    });

    await client.query('COMMIT');
    return {
      id: fileRow.id,
      mime: fileRow.mime,
      bytes: Number(fileRow.bytes),
      sourceKind: fileRow.source_kind,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function claimClientFileRead(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'ledger' | 'audit' | 'limits' | 'runtimeEpoch'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
  },
): Promise<ClientFileReadClaimDto & { readonly claimSecret: string }> {
  const limits = resolveClientFileLimits(ports.limits);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');

    const { auth, fileRow, head } = await resolveAuthorizedFileTarget(client, ports, input);

    // Step 9: lock *_privacy_controls FOR UPDATE after Steps 0..8.
    if (fileRow.source_kind === 'C') {
      const { rows: [pc] } = await client.query<{ delete_state: string; access_epoch: string }>(`
        SELECT delete_state, access_epoch::text
          FROM foundation.client_file_privacy_controls
         WHERE intent_id = $1::uuid
         FOR UPDATE`,
      [fileRow.intent_id]);
      if (!pc || pc.delete_state !== 'OPEN' || Number(pc.access_epoch) !== Number(fileRow.access_epoch)) {
        return deny('NOT_FOUND');
      }
    } else {
      const { rows: [fpc] } = await client.query<{ delete_state: string; access_epoch: string }>(`
        SELECT delete_state, access_epoch::text
          FROM foundation.file_privacy_controls
         WHERE intent_id = $1::uuid
         FOR UPDATE`,
      [fileRow.intent_id]);
      if (!fpc || fpc.delete_state !== 'OPEN' || Number(fpc.access_epoch) !== Number(fileRow.access_epoch)) {
        return deny('NOT_FOUND');
      }
    }

    const { rows: [epochRow] } = await client.query<{ epoch: string }>(
      `SELECT epoch::text AS epoch FROM foundation.file_runtime_epochs ORDER BY epoch DESC LIMIT 1`,
    );
    const runtimeEpoch = ports.runtimeEpoch ? await ports.runtimeEpoch() : Number(epochRow?.epoch ?? '1');

    // Serialize quota checks on reader identity & publication.
    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734313::bigint))`,
      [`CLAIM_PUB:${fileRow.publication_id}`],
    );

    // Sweep expired unsettled grants before counting/inserting.
    await client.query(`
      UPDATE foundation.client_file_access_grants
         SET settled_at = clock_timestamp(),
             settle_reason = CASE WHEN fenced_at IS NOT NULL THEN 'FENCED_ACK' ELSE 'CLOSED' END
       WHERE (publication_id = $1::uuid OR reader_identity_id = $2::uuid)
         AND settled_at IS NULL
         AND expires_at <= clock_timestamp()`,
    [fileRow.publication_id, auth.reader.identityId]);

    const { rows: [counts] } = await client.query<{
      reader_pub_exists: boolean;
      reader_count: string;
      pub_count: string;
    }>(`
      SELECT EXISTS (
               SELECT 1 FROM foundation.client_file_access_grants
                WHERE publication_id = $1::uuid AND reader_identity_id = $2::uuid AND settled_at IS NULL
             ) AS reader_pub_exists,
             (SELECT count(*)::text FROM foundation.client_file_access_grants
               WHERE reader_identity_id = $2::uuid AND settled_at IS NULL AND expires_at > clock_timestamp()) AS reader_count,
             (SELECT count(*)::text FROM foundation.client_file_access_grants
               WHERE publication_id = $1::uuid AND settled_at IS NULL AND expires_at > clock_timestamp()) AS pub_count`,
    [fileRow.publication_id, auth.reader.identityId]);

    if (counts?.reader_pub_exists
      || Number(counts?.reader_count ?? '0') >= limits.maxIdentityConcurrentStreams
      || Number(counts?.pub_count ?? '0') >= limits.maxPublicationConcurrentStreams) {
      return deny('ACCESS_LIMIT');
    }

    // Synchronous separate-connection disclosure audit BEFORE creating claim (§7).
    await ports.audit.record('P07_READ_CLIENT_FILE', randomUUID(), {
      requestId: auth.requestId,
      fileId: fileRow.id,
      sourceKind: fileRow.source_kind,
      readerIdentityId: auth.reader.identityId,
      readerEndpointId: auth.reader.endpointId,
      stage: 'CLAIM',
    });

    const claimId = randomUUID();
    const claimSecret = randomBytes(32).toString('base64url');
    const claimSecretSha256 = createHash('sha256').update(claimSecret, 'utf8').digest();

    const { rows: [inserted] } = await client.query<{ expires_at_utc: string }>(`
      INSERT INTO foundation.client_file_access_grants
        (claim_id, request_id, source_kind, file_id, publication_id,
         reader_identity_id, reader_endpoint_id, access_basis_kind,
         membership_id, membership_version, binding_id, binding_version,
         reader_cross_basis, owner_cross_basis, settings_version,
         access_epoch, runtime_epoch, origin_consent_id, file_consent_id,
         purpose, issue_generation, claim_secret_sha256, created_at, expires_at)
      VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid,
              $6::uuid, $7::uuid, $8,
              $9::uuid, $10, $11::uuid, $12,
              $13, $14, $15,
              $16, $17, $18::uuid, $19::uuid,
              'FILE_READ', $20, $21, clock_timestamp(),
              clock_timestamp() + make_interval(secs => $22))
      RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc`,
    [
      claimId,
      auth.requestId,
      fileRow.source_kind,
      fileRow.id,
      fileRow.publication_id,
      auth.reader.identityId,
      auth.reader.endpointId,
      auth.accessBasisKind,
      auth.membershipId,
      auth.membershipVersion,
      auth.reader.bindingId,
      auth.reader.bindingVersion,
      auth.reader.crossBasis,
      auth.ownerEffectiveCrossBasis,
      auth.settingsMissing ? null : auth.settings.version,
      Number(fileRow.access_epoch),
      runtimeEpoch,
      auth.originConsentId,
      fileRow.file_consent_id,
      head.confirmedGeneration,
      claimSecretSha256,
      DEFAULT_CLAIM_TTL_SECONDS,
    ]);
    if (!inserted) { return deny('NOT_READY'); }

    await client.query('COMMIT');
    return {
      claimId,
      claimSecret,
      issueGeneration: head.confirmedGeneration,
      expiresAt: inserted.expires_at_utc,
      mime: fileRow.mime,
      bytes: Number(fileRow.bytes),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function admitClientFileRead(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'ledger' | 'storage' | 'runtimeEpoch' | 'fStorageReader'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
    readonly claimId: string;
    readonly claimSecret: string;
  },
): Promise<{ readonly mime: string; readonly bytes: Buffer; readonly issueGeneration: number }> {
  if (!UUID.test(input.claimId) || !UUID.test(input.fileId) || input.claimSecret.length < 16) {
    return deny('NOT_FOUND');
  }
  const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  if (!head.attestedAfterRestore) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }

  const client = await pool.connect();
  let fileRow: VisibleFileRow;
  let issueGeneration: number;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    // Step 0: file_runtime_epochs FOR SHARE before authorization/savepoint.
    await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);

    // Non-blocking peek + openClientHandle to resolve requestId before Steps 1..8.
    const readerPeek = await peekReaderIdentity(client, input.context);
    const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
      `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
    );
    const dbNowMs = clockRow?.now_ms ?? Date.now();
    let opened;
    try {
      opened = openClientHandle(
        ports.ring,
        input.requestHandle,
        {
          readerIdentityId: readerPeek.identityId,
          readerEndpointId: readerPeek.endpointId,
          purpose: 'CARD_READ',
        },
        dbNowMs,
      );
    } catch (error) {
      if (error instanceof RequestFailure) { throw error; }
      return deny('NOT_FOUND');
    }

    await client.query('SAVEPOINT p07_admit_auth');
    let auth: Awaited<ReturnType<typeof authorizeClientRead>> | null = null;
    try {
      auth = await authorizeClientRead(client, ports.gate, {
        context: input.context,
        requestId: opened.requestId,
        mode: 'READ',
        requestLock: 'SHARE',
        lockFileRuntimeEpoch: false,
        expectedHandle: {
          readerIdentityId: readerPeek.identityId,
          readerEndpointId: readerPeek.endpointId,
          ownerIdentityId: opened.ownerIdentityId,
          accessEpoch: opened.accessEpoch,
        },
      });
      await client.query('RELEASE SAVEPOINT p07_admit_auth');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT p07_admit_auth');
      if (
        error instanceof RequestFailure
        && (error.code === 'NOT_FOUND'
          || error.code === 'FORBIDDEN'
          || error.code === 'BINDING_REVOKED'
          || error.code === 'HISTORY_NOT_AVAILABLE')
      ) {
        auth = null;
      } else {
        throw error;
      }
    }

    type GrantRow = {
      claim_id: string;
      request_id: string;
      source_kind: 'F' | 'C';
      file_id: string;
      publication_id: string;
      reader_identity_id: string;
      reader_endpoint_id: string;
      access_basis_kind: string;
      membership_id: string | null;
      membership_version: number | null;
      binding_id: string;
      binding_version: number;
      reader_cross_basis: string | null;
      owner_cross_basis: string | null;
      settings_version: number | null;
      access_epoch: string;
      runtime_epoch: string;
      origin_consent_id: string;
      file_consent_id: string;
      issue_generation: string;
      claim_secret_sha256: Buffer;
      expired: boolean;
      fenced_at: string | null;
      settled_at: string | null;
    };

    // Non-locking grant lookup + secret check before Step 9 canonical lock order.
    const { rows: [grant] } = await client.query<GrantRow>(`
      SELECT claim_id, request_id, source_kind, file_id, publication_id,
             reader_identity_id, reader_endpoint_id, access_basis_kind,
             membership_id, membership_version, binding_id, binding_version,
             reader_cross_basis, owner_cross_basis, settings_version,
             access_epoch::text, runtime_epoch::text, origin_consent_id, file_consent_id,
             issue_generation::text, claim_secret_sha256,
             (expires_at <= clock_timestamp()) AS expired,
             fenced_at::text, settled_at::text
        FROM foundation.client_file_access_grants
       WHERE claim_id = $1::uuid`,
    [input.claimId]);

    if (!grant
      || grant.reader_identity_id !== readerPeek.identityId
      || grant.reader_endpoint_id !== readerPeek.endpointId
      || grant.file_id !== input.fileId
      || grant.request_id !== opened.requestId) {
      return deny('NOT_FOUND');
    }
    const presentedDigest = createHash('sha256').update(input.claimSecret, 'utf8').digest();
    if (presentedDigest.length !== grant.claim_secret_sha256.length
      || !timingSafeEqual(presentedDigest, grant.claim_secret_sha256)) {
      return deny('NOT_FOUND');
    }

    // Step 9 canonical lock order: intents -> privacy_controls -> client_file_access_grants FOR UPDATE.
    if (grant.source_kind === 'C') {
      await client.query(`
        SELECT cfi.id
          FROM foundation.client_file_intents cfi
          JOIN foundation.client_file_publications p ON p.intent_id = cfi.id
         WHERE p.file_id = $1::uuid
         FOR UPDATE OF cfi`,
      [grant.file_id]);
      await client.query(`
        SELECT pc.intent_id
          FROM foundation.client_file_privacy_controls pc
          JOIN foundation.client_file_publications p ON p.intent_id = pc.intent_id
         WHERE p.file_id = $1::uuid
         FOR UPDATE OF pc`,
      [grant.file_id]);
    } else {
      await client.query(`
        SELECT fui.id
          FROM foundation.file_upload_intents fui
          JOIN foundation.file_publications fp ON fp.intent_id = fui.id
         WHERE fp.id = $1::uuid
         FOR UPDATE OF fui`,
      [grant.file_id]);
      await client.query(`
        SELECT fpc.intent_id
          FROM foundation.file_privacy_controls fpc
          JOIN foundation.file_publications fp ON fp.intent_id = fpc.intent_id
         WHERE fp.id = $1::uuid
         FOR UPDATE OF fpc`,
      [grant.file_id]);
    }

    const { rows: [lockedGrant] } = await client.query<GrantRow>(`
      SELECT claim_id, request_id, source_kind, file_id, publication_id,
             reader_identity_id, reader_endpoint_id, access_basis_kind,
             membership_id, membership_version, binding_id, binding_version,
             reader_cross_basis, owner_cross_basis, settings_version,
             access_epoch::text, runtime_epoch::text, origin_consent_id, file_consent_id,
             issue_generation::text, claim_secret_sha256,
             (expires_at <= clock_timestamp()) AS expired,
             fenced_at::text, settled_at::text
        FROM foundation.client_file_access_grants
       WHERE claim_id = $1::uuid
       FOR UPDATE`,
    [input.claimId]);
    if (!lockedGrant) {
      return deny('NOT_FOUND');
    }

    const settleAndDenyStale = async (reason: 'FENCED_ACK' | 'CLOSED'): Promise<never> => {
      await client.query(`
        UPDATE foundation.client_file_access_grants
           SET settled_at = COALESCE(settled_at, clock_timestamp()),
               settle_reason = COALESCE(settle_reason, $2)
         WHERE claim_id = $1::uuid AND settled_at IS NULL`,
      [lockedGrant.claim_id, reason]);
      await client.query('COMMIT');
      return deny('STALE_CLAIM');
    };

    if (lockedGrant.fenced_at !== null) {
      return await settleAndDenyStale('FENCED_ACK');
    }
    if (lockedGrant.expired) {
      return await settleAndDenyStale('CLOSED');
    }
    if (lockedGrant.settled_at !== null) {
      return deny('STALE_CLAIM');
    }

    // Authentic claim for this reader: if authorization failed, settle & deny STALE_CLAIM.
    if (!auth) {
      return await settleAndDenyStale('FENCED_ACK');
    }

    if (await ports.gate.hasUnresolvedScope(client, 'CLIENT_FILE', input.fileId, lockedGrant.request_id)) {
      return await settleAndDenyStale('FENCED_ACK');
    }

    if (Number(lockedGrant.issue_generation) > head.confirmedGeneration
      || lockedGrant.binding_id !== auth.reader.bindingId
      || lockedGrant.binding_version !== auth.reader.bindingVersion) {
      return await settleAndDenyStale('FENCED_ACK');
    }

    const { rows: [epochRow] } = await client.query<{ epoch: string }>(
      `SELECT epoch::text AS epoch FROM foundation.file_runtime_epochs ORDER BY epoch DESC LIMIT 1`,
    );
    const currentRuntimeEpoch = ports.runtimeEpoch ? await ports.runtimeEpoch() : Number(epochRow?.epoch ?? '1');
    if (Number(lockedGrant.runtime_epoch) !== currentRuntimeEpoch) {
      return await settleAndDenyStale('FENCED_ACK');
    }

    const filesVisible = auth.accessBasisKind === 'OWN' || auth.settings.filesVisible;
    const currentSettingsVersion = auth.settingsMissing ? null : auth.settings.version;
    if (!filesVisible
      || auth.accessBasisKind !== lockedGrant.access_basis_kind
      || auth.membershipId !== lockedGrant.membership_id
      || auth.membershipVersion !== lockedGrant.membership_version
      || auth.originConsentId !== lockedGrant.origin_consent_id
      || auth.reader.crossBasis !== lockedGrant.reader_cross_basis
      || auth.ownerEffectiveCrossBasis !== lockedGrant.owner_cross_basis
      || currentSettingsVersion !== lockedGrant.settings_version) {
      return await settleAndDenyStale('FENCED_ACK');
    }

    const [visible] = await queryVisibleFiles(client, lockedGrant.request_id, lockedGrant.origin_consent_id, lockedGrant.file_id);
    if (!visible
      || visible.source_kind !== lockedGrant.source_kind
      || visible.publication_id !== lockedGrant.publication_id
      || visible.file_consent_id !== lockedGrant.file_consent_id
      || Number(visible.access_epoch) !== Number(lockedGrant.access_epoch)) {
      return await settleAndDenyStale('FENCED_ACK');
    }

    fileRow = visible;
    issueGeneration = Number(lockedGrant.issue_generation);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (fileRow.source_kind === 'C') {
    if (fileRow.key_id === null || fileRow.nonce === null || fileRow.aad_context === null) {
      return deny('NOT_FOUND');
    }
    const sealed = await ports.storage.getObject(fileRow.storage_bucket, fileRow.object_key);
    const bytes = openClientFileBytes(ports, 'SANITIZED', {
      keyId: fileRow.key_id,
      nonce: fileRow.nonce,
      aadContext: fileRow.aad_context,
    }, sealed);
    return { mime: fileRow.mime, bytes, issueGeneration };
  }

  if (!ports.fStorageReader) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }
  const fBytes = await ports.fStorageReader(fileRow.storage_bucket, fileRow.object_key);
  return { mime: fileRow.mime, bytes: fBytes, issueGeneration };
}

export async function releaseClientFileReadClaim(
  pool: Pick<Pool, 'connect'>,
  input: {
    readonly claimId: string;
    readonly issueGeneration: number;
    readonly reason: 'CLOSED' | 'FENCED_ACK';
  },
): Promise<{ readonly released: boolean }> {
  if (!UUID.test(input.claimId)) { return deny('INVALID_REQUEST'); }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    const res = await client.query(`
      UPDATE foundation.client_file_access_grants
         SET settled_at = clock_timestamp(),
             settle_reason = $3
       WHERE claim_id = $1::uuid
         AND issue_generation = $2
         AND settled_at IS NULL`,
    [input.claimId, input.issueGeneration, input.reason]);
    let released = (res.rowCount ?? 0) === 1;
    if (!released) {
      const { rows } = await client.query(
        `SELECT 1 FROM foundation.client_file_access_grants WHERE claim_id = $1::uuid AND issue_generation = $2 LIMIT 1`,
        [input.claimId, input.issueGeneration],
      );
      released = rows.length > 0;
    }
    await client.query('COMMIT');
    return { released };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function releaseClientFileReadClaimForClient(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
    readonly claimId: string;
    readonly claimSecret: string;
    readonly issueGeneration: number;
    readonly reason: 'CLOSED' | 'FENCED_ACK';
  },
): Promise<{ readonly released: boolean }> {
  if (!UUID.test(input.claimId) || !UUID.test(input.fileId) || input.claimSecret.length < 16) {
    return deny('NOT_FOUND');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    // Step 0: file_runtime_epochs FOR SHARE before lockReaderContext.
    await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    const reader = await lockReaderContext(client, ports.gate, input.context);

    const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
      `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
    );
    const dbNowMs = clockRow?.now_ms ?? Date.now();
    let opened;
    try {
      opened = openClientHandle(
        ports.ring,
        input.requestHandle,
        {
          readerIdentityId: reader.identityId,
          readerEndpointId: reader.endpointId,
          purpose: 'CARD_READ',
        },
        dbNowMs,
      );
    } catch (error) {
      if (error instanceof RequestFailure) { throw error; }
      return deny('NOT_FOUND');
    }

    const { rows: [grant] } = await client.query<{
      request_id: string;
      file_id: string;
      reader_identity_id: string;
      reader_endpoint_id: string;
      claim_secret_sha256: Buffer;
      issue_generation: string;
      settled_at: string | null;
    }>(`
      SELECT request_id, file_id, reader_identity_id, reader_endpoint_id,
             claim_secret_sha256, issue_generation::text, settled_at::text
        FROM foundation.client_file_access_grants
       WHERE claim_id = $1::uuid
       FOR UPDATE`,
    [input.claimId]);

    if (!grant
      || grant.request_id !== opened.requestId
      || grant.file_id !== input.fileId
      || grant.reader_identity_id !== reader.identityId
      || grant.reader_endpoint_id !== reader.endpointId) {
      return deny('NOT_FOUND');
    }

    const presentedDigest = createHash('sha256').update(input.claimSecret, 'utf8').digest();
    if (presentedDigest.length !== grant.claim_secret_sha256.length
      || !timingSafeEqual(presentedDigest, grant.claim_secret_sha256)) {
      return deny('NOT_FOUND');
    }

    if (Number(grant.issue_generation) !== input.issueGeneration) {
      await client.query('COMMIT');
      return { released: false };
    }

    if (grant.settled_at === null) {
      await client.query(`
        UPDATE foundation.client_file_access_grants
           SET settled_at = clock_timestamp(),
               settle_reason = $2
         WHERE claim_id = $1::uuid
           AND settled_at IS NULL`,
      [input.claimId, input.reason]);
    }

    await client.query('COMMIT');
    return { released: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function drainPriorEpochClientGrants(
  client: PoolClient,
  currentRuntimeEpoch: number,
): Promise<number> {
  const res = await client.query(`
    UPDATE foundation.client_file_access_grants
       SET settled_at = clock_timestamp(),
           settle_reason = 'EPOCH_DRAINED'
     WHERE runtime_epoch < $1
       AND settled_at IS NULL`,
  [currentRuntimeEpoch]);
  return res.rowCount ?? 0;
}

export async function fenceClientFileGrantsForConsent(
  client: PoolClient,
  consentId: string,
): Promise<number> {
  const res = await client.query(`
    UPDATE foundation.client_file_access_grants
       SET fenced_at = coalesce(fenced_at, clock_timestamp())
     WHERE (origin_consent_id = $1::uuid OR file_consent_id = $1::uuid)
       AND settled_at IS NULL`,
  [consentId]);
  return res.rowCount ?? 0;
}

export async function revokeClientProcessingConsent(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'audit' | 'journal'>,
  input: {
    readonly context: P07ChannelContext;
    readonly consentId: string;
    readonly idempotencyKey: string;
  },
): Promise<{ readonly revoked: true; readonly consentId: string; readonly replayed: boolean }> {
  if (!UUID.test(input.consentId) || !UUID.test(input.idempotencyKey)) {
    return deny('INVALID_REQUEST');
  }

  const correlationId = randomUUID();
  let commitAttempted = false;
  let discard = false;
  let journalPrepared = false;

  {
    const preClient = await pool.connect();
    let ownsConsent: boolean;
    let hasReplay: boolean;
    try {
      const hasControls = await hasChannelConnectionControls(preClient);
      const { rows: [preRow] } = await preClient.query<{
        endpoint_id: string;
        identity_id: string;
      }>(`
        SELECT ce.id AS endpoint_id, eb.identity_id
          FROM foundation.channel_connections cc
          ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
          JOIN foundation.channel_endpoints ce
            ON ce.connection_id = cc.id AND ce.subject = $4 AND ce.state = 'ACTIVE'
          JOIN foundation.endpoint_bindings eb
            ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
         WHERE cc.id = $1::uuid AND cc.provider = $2 AND cc.environment = $3 AND cc.state = 'ACTIVE'
           ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}`,
      [input.context.connectionId, input.context.provider, input.context.environment, input.context.subject]);
      if (!preRow) {
        return deny('NOT_FOUND');
      }
      const actorScope = `C:${preRow.endpoint_id}`;
      const preKeyDigestHex = idempotencyHmac({
        ring: ports.ring,
        namespace: 'REVOKE_CLIENT_CONSENT',
        canonicalIntent: `${actorScope}:${input.idempotencyKey}`,
      }).digest.toString('hex');
      const { rows: [preCheck] } = await preClient.query<{
        owns_consent: boolean;
        has_replay: boolean;
      }>(`
        SELECT EXISTS (
                 SELECT 1 FROM foundation.consent_records
                  WHERE id = $1::uuid
                    AND channel_endpoint_id = $2::uuid
                    AND purpose = 'REQUEST_PROCESSING'
                    AND action = 'GIVEN'
               ) AS owns_consent,
               EXISTS (
                 SELECT 1 FROM foundation.audit_logs
                  WHERE operation = 'P07_REVOKE_CLIENT_CONSENT'
                    AND details->>'actorScope' = $3
                    AND details->>'keyDigestHex' = $4
               ) AS has_replay`,
      [input.consentId, preRow.endpoint_id, actorScope, preKeyDigestHex]);
      ownsConsent = Boolean(preCheck?.owns_consent);
      hasReplay = Boolean(preCheck?.has_replay);
    } finally {
      preClient.release();
    }

    if (!ownsConsent && !hasReplay) {
      return deny('NOT_FOUND');
    }

    if (!(!ownsConsent && hasReplay)) {
      try {
        await ports.journal.prepare({
          correlationId,
          scopeKind: 'CONSENT',
          scopeId: input.consentId,
          auxRequestId: null,
          fenceKind: 'CONSENT_WITHDRAWN',
          fenceValue: 'CONSENT_WITHDRAWN',
        });
        journalPrepared = true;
      } catch {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    // Step 0: file_runtime_epochs FOR SHARE before lockReaderContext.
    await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    const reader = await lockReaderContext(client, ports.gate, input.context);
    await lockIdentityKeys(client, [reader.identityId]);

    const actorScope = `C:${reader.endpointId}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: 'REVOKE_CLIENT_CONSENT',
      canonicalIntent: `${actorScope}:${input.idempotencyKey}`,
    });
    const fpNamespace = `REVOKE_CLIENT_CONSENT:FP:${actorScope}`;
    const fpPayload = JSON.stringify({ consentId: input.consentId });
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734316::bigint))`,
      [`REVOKE_CLIENT_CONSENT:${actorScope}:${input.idempotencyKey}`],
    );

    const keyDigestHex = keyHmac.digest.toString('hex');
    const { rows: [existingCmd] } = await client.query<{
      fp_key_id: string;
      fp_hex: string;
    }>(`
      SELECT details->>'fingerprintKeyId' AS fp_key_id,
             details->>'fingerprintHex' AS fp_hex
        FROM foundation.audit_logs
       WHERE operation = 'P07_REVOKE_CLIENT_CONSENT'
         AND details->>'actorScope' = $1
         AND details->>'keyDigestHex' = $2
       ORDER BY id DESC
       LIMIT 1`,
    [actorScope, keyDigestHex]);
    if (existingCmd?.fp_key_id && existingCmd.fp_hex) {
      if (!verifyIdempotencyHmac({
        ring: ports.ring,
        keyId: existingCmd.fp_key_id,
        namespace: fpNamespace,
        canonicalIntent: fpPayload,
        digest: Buffer.from(existingCmd.fp_hex, 'hex'),
      })) {
        return deny('IDEMPOTENCY_KEY_REUSED');
      }
      commitAttempted = true;
      const replayCommit = await client.query('COMMIT').catch(() => {
        discard = true;
        return deny('DEPENDENCY_UNAVAILABLE');
      });
      if (replayCommit.command !== 'COMMIT') {
        discard = true;
        return deny('DEPENDENCY_UNAVAILABLE');
      }
      if (journalPrepared) {
        await ports.journal.abort(correlationId).catch(() => undefined);
      }
      return { revoked: true, consentId: input.consentId, replayed: true };
    }

    const { rows: [consent] } = await client.query<{
      id: string;
      session_id: string | null;
      channel_endpoint_id: string;
      document_id: string;
      document_version_id: string;
      purpose: string;
      legal_basis: string;
      source: string;
    }>(`
      SELECT id, session_id, channel_endpoint_id, document_id, document_version_id,
             purpose, legal_basis, source
        FROM foundation.consent_records
       WHERE id = $1::uuid
         AND channel_endpoint_id = $2::uuid
         AND purpose = 'REQUEST_PROCESSING'
         AND action = 'GIVEN'
       FOR UPDATE`,
    [input.consentId, reader.endpointId]);
    if (!consent) {
      return deny('NOT_FOUND');
    }

    const { rows: [alreadyRevoked] } = await client.query<{ id: string }>(`
      SELECT id FROM foundation.consent_records WHERE supersedes_id = $1::uuid LIMIT 1`,
    [consent.id]);
    if (!alreadyRevoked) {
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, session_id, channel_endpoint_id, document_id, document_version_id, purpose,
           action, legal_basis, source, evidence_ref, supersedes_id)
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6,
                'REVOKED', $7, $8, $9::uuid, $10::uuid)`,
      [
        randomUUID(),
        consent.session_id,
        consent.channel_endpoint_id,
        consent.document_id,
        consent.document_version_id,
        consent.purpose,
        consent.legal_basis,
        consent.source,
        correlationId,
        consent.id,
      ]);
    }

    await fenceClientFileGrantsForConsent(client, input.consentId);

    const { rows: openDrafts } = await client.query<{ id: string }>(`
      SELECT id
        FROM foundation.client_intake_draft
       WHERE consent_id = $1::uuid
         AND state = 'OPEN'
       ORDER BY id ASC
       FOR UPDATE`,
    [input.consentId]);
    const revokedDraftIds = openDrafts.map((d) => d.id);
    if (revokedDraftIds.length > 0) {
      await client.query(`
        UPDATE foundation.client_intake_draft
           SET state = 'REVOKED',
               closed_at = clock_timestamp(),
               close_reason = 'CONSENT_WITHDRAWN'
         WHERE id = ANY($1::uuid[])
           AND state = 'OPEN'`,
      [revokedDraftIds]);
      for (const draftId of revokedDraftIds) {
        await recordAuditInTx(client, 'P07_CLIENT_INTAKE_DRAFT_REVOKED', correlationId, {
          draftId,
          consentId: input.consentId,
          endpointId: reader.endpointId,
          identityId: reader.identityId,
        });
      }
    }

    const { rows: unfinishedIntents } = await client.query<{ id: string }>(`
      SELECT id
        FROM foundation.client_file_intents
       WHERE (owner_consent_id = $1::uuid OR draft_id = ANY($2::uuid[]))
         AND state IN ('REGISTERED', 'QUARANTINED', 'SANITIZING')
       ORDER BY id ASC
       FOR UPDATE`,
    [input.consentId, revokedDraftIds]);
    if (unfinishedIntents.length > 0) {
      await client.query(`
        UPDATE foundation.client_file_intents
           SET state = 'CANCELLED',
               closed_at = clock_timestamp()
         WHERE id = ANY($1::uuid[])
           AND state IN ('REGISTERED', 'QUARANTINED', 'SANITIZING')`,
      [unfinishedIntents.map((i) => i.id)]);
    }

    await recordAuditInTx(client, 'P07_REVOKE_CLIENT_CONSENT', correlationId, {
      consentId: input.consentId,
      endpointId: reader.endpointId,
      identityId: reader.identityId,
      actorScope,
      keyDigestHex,
      fingerprintKeyId: fpHmac.keyId,
      fingerprintHex: fpHmac.digest.toString('hex'),
    });

    await client.query(`
      INSERT INTO foundation.restore_fence_applied
        (correlation_id, scope_kind, scope_id, aux_request_id, fence_kind, fence_value)
      VALUES ($1::uuid, 'CONSENT', $2::uuid, NULL, 'CONSENT_WITHDRAWN', 'CONSENT_WITHDRAWN')`,
    [correlationId, input.consentId]);

    const { rows: [txRow] } = await client.query<{ txid: string }>(
      `SELECT pg_catalog.txid_current()::text AS txid`,
    );
    commitAttempted = true;
    const commitRes = await client.query('COMMIT').catch(() => {
      discard = true;
      return deny('DEPENDENCY_UNAVAILABLE');
    });
    if (commitRes.command !== 'COMMIT') {
      discard = true;
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    ports.gate.recordCommittedFence(correlationId);
    try {
      await ports.journal.commit(correlationId, txRow?.txid ?? correlationId);
    } catch (error) {
      if (error instanceof RequestFailure) { throw error; }
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    return { revoked: true, consentId: input.consentId, replayed: false };
  } catch (error) {
    if (!commitAttempted) {
      const rollbackState = { clean: false };
      await client.query('ROLLBACK').then(() => { rollbackState.clean = true; }, () => { discard = true; });
      if (rollbackState.clean && journalPrepared) {
        await ports.journal.abort(correlationId).catch(() => undefined);
      }
    } else {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
