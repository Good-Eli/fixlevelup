/**
 * P07-04c · `DetachRequestFile` for both `C` (`request_client_files`) and `F`
 * (`request_file_client_detachments`) with 2-phase `RevocationJournalPort` fencing
 * and zero `requests.row_version` bump (docs/P07-04C-CONTRACT.md §8, Q04-15).
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { computeCardCommandETag, openClientHandle } from '../../requests/crypto/client-handle.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { recordAuditInTx } from '../../history/access/audit.js';
import { authorizeClientCommand, peekReaderIdentity } from '../../history/access/authorize.js';
import type { ClientFilesServicePorts } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface DetachClientFileResult {
  readonly replayed: boolean;
  readonly detached: true;
  readonly requestId: string;
  readonly fileId: string;
  readonly sourceKind: 'F' | 'C';
}

export async function detachClientRequestFile(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'journal'> & Partial<Pick<ClientFilesServicePorts, 'ledger'>>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
    readonly ifMatch: string | undefined;
    readonly idempotencyKey: string;
  },
): Promise<DetachClientFileResult> {
  if (!UUID.test(input.idempotencyKey) || !UUID.test(input.fileId)) {
    return deny('INVALID_REQUEST');
  }
  if (input.ifMatch === undefined) {
    return deny('PRECONDITION_REQUIRED');
  }
  if (ports.ledger) {
    const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
    if (!head.attestedAfterRestore) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
  }

  // Pre-tx non-locking handle open so journal.prepare runs BEFORE BEGIN / row locks.
  const correlationId = randomUUID();
  let commitAttempted = false;
  let discard = false;
  let preRequestId: string | null = null;
  {
    const preClient = await pool.connect();
    try {
      const hasControls = await hasChannelConnectionControls(preClient);
      const { rows: [preRow] } = await preClient.query<{
        identity_id: string;
        endpoint_id: string;
        now_ms: number;
      }>(`
        SELECT eb.identity_id, ce.id AS endpoint_id,
               (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms
          FROM foundation.channel_connections cc
          ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
          JOIN foundation.channel_endpoints ce
            ON ce.connection_id = cc.id AND ce.subject = $4 AND ce.state = 'ACTIVE'
          JOIN foundation.endpoint_bindings eb
            ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
         WHERE cc.id = $1::uuid AND cc.provider = $2 AND cc.environment = $3 AND cc.state = 'ACTIVE'
           ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}`,
      [input.context.connectionId, input.context.provider, input.context.environment, input.context.subject]);
      if (preRow) {
        try {
          const preOpened = openClientHandle(
            ports.ring,
            input.requestHandle,
            {
              readerIdentityId: preRow.identity_id,
              readerEndpointId: preRow.endpoint_id,
              purpose: 'CARD_READ',
            },
            preRow.now_ms,
          );
          preRequestId = preOpened.requestId;
        } catch (error) {
          if (error instanceof RequestFailure) { throw error; }
          preRequestId = null;
        }
      }
    } finally {
      preClient.release();
    }
    if (preRequestId === null) {
      return deny('NOT_FOUND');
    }
    try {
      await ports.journal.prepare({
        correlationId,
        scopeKind: 'CLIENT_FILE',
        scopeId: input.fileId,
        auxRequestId: preRequestId,
        fenceKind: 'FILE_DETACHED',
        fenceValue: 'DETACHED',
      });
      // fence prepared before BEGIN
    } catch {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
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

    const auth = await authorizeClientCommand(client, ports.gate, {
      context: input.context,
      requestId: opened.requestId,
      mode: 'COMMAND',
      requestLock: 'UPDATE',
      lockFileRuntimeEpoch: true,
      expectedHandle: {
        readerIdentityId: readerHint.identityId,
        readerEndpointId: readerHint.endpointId,
        ownerIdentityId: opened.ownerIdentityId,
        accessEpoch: opened.accessEpoch,
      },
    });
    if (auth.requestStatus === 'CLOSED' || auth.requestStatus === 'CANCELLED') {
      return deny('NOT_FOUND');
    }

    await ports.gate.assertScopeResolved(client, 'CLIENT_FILE', input.fileId, 'NOT_FOUND', auth.requestId);

    const actorScope = `C:${auth.reader.endpointId}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: 'DETACH_FILE',
      canonicalIntent: `${actorScope}:${input.idempotencyKey}`,
    });
    const fpNamespace = `DETACH_FILE:FP:${actorScope}`;
    const fpPayload = JSON.stringify({
      requestId: auth.requestId,
      fileId: input.fileId,
      ifMatch: input.ifMatch,
    });
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734314::bigint))`,
      [`DETACH_FILE:${actorScope}:${input.idempotencyKey}`],
    );

    const { rows: [existing] } = await client.query<{
      fingerprint_key_id: string;
      fingerprint: Buffer;
      request_id: string;
      file_id: string;
      source_kind: 'F' | 'C';
    }>(`
      SELECT fingerprint_key_id, fingerprint, request_id, file_id, source_kind
        FROM foundation.client_file_command_results
       WHERE operation = 'DETACH_FILE' AND actor_scope = $1 AND key_digest = $2`,
    [actorScope, keyHmac.digest]);

    if (existing) {
      if (!verifyIdempotencyHmac({
        ring: ports.ring,
        keyId: existing.fingerprint_key_id,
        namespace: fpNamespace,
        canonicalIntent: fpPayload,
        digest: existing.fingerprint,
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
      await ports.journal.abort(correlationId).catch(() => undefined);
      return {
        replayed: true,
        detached: true,
        requestId: existing.request_id,
        fileId: existing.file_id,
        sourceKind: existing.source_kind,
      };
    }

    const currentETag = computeCardCommandETag({
      compositionVersion: auth.compositionVersion,
      visibilityVersion: auth.visibilityVersion,
      requestRowVersion: auth.requestRowVersion,
    });
    if (input.ifMatch !== currentETag) {
      return deny('PRECONDITION_FAILED');
    }

    const receiptId = randomUUID();
    let sourceKind: 'F' | 'C';

    // Non-locking branch lookup so Step 9 locks follow canonical order:
    // intents -> privacy_controls -> request_client_files / request_files -> audit_logs + command_results -> detachments -> grants.
    const { rows: [cHint] } = await client.query<{ intent_id: string }>(`
      SELECT intent_id
        FROM foundation.request_client_files
       WHERE request_id = $1::uuid AND file_id = $2::uuid`,
    [auth.requestId, input.fileId]);

    if (cHint) {
      await client.query(`
        SELECT id FROM foundation.client_file_intents WHERE id = $1::uuid FOR UPDATE`,
      [cHint.intent_id]);
      await client.query(`
        SELECT intent_id FROM foundation.client_file_privacy_controls WHERE intent_id = $1::uuid FOR UPDATE`,
      [cHint.intent_id]);
      const { rows: [cRow] } = await client.query<{ intent_id: string; state: string }>(`
        SELECT intent_id, state
          FROM foundation.request_client_files
         WHERE request_id = $1::uuid AND file_id = $2::uuid
         FOR UPDATE`,
      [auth.requestId, input.fileId]);
      if (!cRow || cRow.state !== 'LIVE') {
        return deny('NOT_FOUND');
      }
      await client.query(`
        UPDATE foundation.request_client_files
           SET state = 'DETACHED', detached_at = clock_timestamp()
         WHERE request_id = $1::uuid AND file_id = $2::uuid AND state = 'LIVE'`,
      [auth.requestId, input.fileId]);
      await client.query(`
        UPDATE foundation.client_file_privacy_controls
           SET access_epoch = access_epoch + 1,
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid`,
      [cRow.intent_id]);
      sourceKind = 'C';
    } else {
      const { rows: [fHint] } = await client.query<{ intent_id: string }>(`
        SELECT intent_id
          FROM foundation.request_files
         WHERE request_id = $1::uuid AND file_id = $2::uuid`,
      [auth.requestId, input.fileId]);
      if (!fHint) {
        return deny('NOT_FOUND');
      }
      await client.query(`
        SELECT id FROM foundation.file_upload_intents WHERE id = $1::uuid FOR UPDATE`,
      [fHint.intent_id]);
      await client.query(`
        SELECT intent_id FROM foundation.file_privacy_controls WHERE intent_id = $1::uuid FOR UPDATE`,
      [fHint.intent_id]);
      const { rows: [fRow] } = await client.query<{ file_id: string }>(`
        SELECT rf.file_id
          FROM foundation.request_files rf
         WHERE rf.request_id = $1::uuid AND rf.file_id = $2::uuid
           AND NOT EXISTS (
             SELECT 1 FROM foundation.request_file_client_detachments d
              WHERE d.request_id = rf.request_id AND d.file_id = rf.file_id
           )`,
      [auth.requestId, input.fileId]);
      if (!fRow) {
        return deny('NOT_FOUND');
      }
      sourceKind = 'F';
    }

    const auditId = await recordAuditInTx(client, 'P07_DETACH_CLIENT_FILE', correlationId, {
      requestId: auth.requestId,
      fileId: input.fileId,
      sourceKind,
      actorIdentityId: auth.reader.identityId,
      actorEndpointId: auth.reader.endpointId,
    });

    await client.query(`
      INSERT INTO foundation.client_file_command_results
        (receipt_id, operation, actor_scope, key_digest, fingerprint_key_id, fingerprint,
         request_id, file_id, source_kind, audit_id)
      VALUES ($1::uuid, 'DETACH_FILE', $2, $3, $4, $5, $6::uuid, $7::uuid, $8, $9::uuid)`,
    [receiptId, actorScope, keyHmac.digest, fpHmac.keyId, fpHmac.digest, auth.requestId, input.fileId, sourceKind, auditId]);

    if (sourceKind === 'F') {
      await client.query(`
        INSERT INTO foundation.request_file_client_detachments
          (request_id, file_id, detach_source, detached_by_identity_id, detached_by_endpoint_id, receipt_id)
        VALUES ($1::uuid, $2::uuid, 'CLIENT_COMMAND', $3::uuid, $4::uuid, $5::uuid)`,
      [auth.requestId, input.fileId, auth.reader.identityId, auth.reader.endpointId, receiptId]);
    }

    // Synchronously fence all active read claims for this file on this request.
    await client.query(`
      UPDATE foundation.client_file_access_grants
         SET fenced_at = coalesce(fenced_at, clock_timestamp())
       WHERE request_id = $1::uuid AND file_id = $2::uuid AND settled_at IS NULL`,
    [auth.requestId, input.fileId]);

    await client.query(`
      INSERT INTO foundation.restore_fence_applied
        (correlation_id, scope_kind, scope_id, aux_request_id, fence_kind, fence_value)
      VALUES ($1::uuid, 'CLIENT_FILE', $2::uuid, $3::uuid, 'FILE_DETACHED', 'DETACHED')`,
    [correlationId, input.fileId, auth.requestId]);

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

    return {
      replayed: false,
      detached: true,
      requestId: auth.requestId,
      fileId: input.fileId,
      sourceKind,
    };
  } catch (error) {
    if (!commitAttempted) {
      const rollbackState = { clean: false };
      await client.query('ROLLBACK').then(() => { rollbackState.clean = true; }, () => { discard = true; });
      if (rollbackState.clean) {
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
