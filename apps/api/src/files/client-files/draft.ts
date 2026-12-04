/**
 * P07-04c · Pre-submit intake drafts (`openClientIntakeDraft`, `cancelClientIntakeDraft`,
 * `expireStaleIntakeDrafts`) with atomic `PRESUBMIT_EXPIRED` binding deactivation (Q04c-1, Q04c-7).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { P07ChannelContext, P07ChannelProof, P07IntakeDraftResult } from '@fixlevelup/p03-contracts/p07';
import { idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import { decideContinuation, lockIdentityKeys } from '../../requests/identity/continuation.js';
import {
  lockChannelEndpoint,
  lockConnection,
  recordChannelConsent,
  requireProof,
} from '../../requests/intake/channel.js';
import { deny } from '../../requests/intake/errors.js';
import { recordAuditInTx } from '../../history/access/audit.js';
import { lockReaderContext } from '../../history/access/authorize.js';
import { resolveClientFileLimits, type ClientFilesServicePorts } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function openClientIntakeDraft(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'keySlots' | 'gate' | 'activityPolicy' | 'ownership' | 'limits'>,
  input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly documentVersionId: string;
    readonly evidenceRef: string;
    readonly idempotencyKey: string;
  },
): Promise<P07IntakeDraftResult & { readonly replayed: boolean }> {
  if (!UUID.test(input.idempotencyKey) || !UUID.test(input.documentVersionId) || !UUID.test(input.evidenceRef)) {
    return deny('INVALID_REQUEST');
  }
  const number = requireProof(ports.ring, input.context, input.proof);
  const limits = resolveClientFileLimits(ports.limits);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    // Step 0: file_runtime_epochs FOR SHARE
    await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    // Step 1: connection lock + idempotency advisory lock BEFORE decideContinuation (1 -> 2a -> 2b -> 3 -> 4 -> 5).
    const connection = await lockConnection(client, input.context);
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: 'OPEN_INTAKE_DRAFT',
      canonicalIntent: `${connection.id}:${input.context.subject}:${input.idempotencyKey}`,
    });
    const fpNamespace = `OPEN_INTAKE_DRAFT:FP:${connection.id}:${input.context.subject}`;
    const fpPayload = JSON.stringify({
      documentVersionId: input.documentVersionId,
      numberDigest: number.digest.toString('hex'),
      digestKeyId: number.keyId,
    });
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734312::bigint))`,
      [`OPEN_INTAKE_DRAFT:${connection.id}:${input.context.subject}:${input.idempotencyKey}`],
    );

    const { rows: [existing] } = await client.query<{
      id: string;
      fingerprint_key_id: string;
      fingerprint: Buffer;
      binding_id: string;
      expires_at_utc: string;
      state: string;
    }>(`
      SELECT d.id, d.fingerprint_key_id, d.fingerprint, d.binding_id,
             to_char(d.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc,
             d.state
        FROM foundation.client_intake_draft d
        JOIN foundation.channel_endpoints ce ON ce.id = d.endpoint_id
       WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND d.idempotency_key_digest = $3`,
    [connection.id, input.context.subject, keyHmac.digest]);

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
      const { rows: [bindingRow] } = await client.query<{ binding_version: number }>(`
        SELECT binding_version
          FROM foundation.endpoint_bindings
         WHERE id = $1::uuid AND state = 'ACTIVE'`,
      [existing.binding_id]);
      if (!bindingRow || existing.state !== 'OPEN') {
        return deny('NOT_FOUND');
      }
      await client.query('COMMIT');
      return {
        replayed: true,
        draftId: existing.id,
        expiresAt: existing.expires_at_utc,
        bindingVersion: bindingRow.binding_version,
      };
    }

    // Check if an active binding already exists before decideContinuation so we know `createdBinding`.
    const { rows: [preBinding] } = await client.query<{ id: string }>(`
      SELECT eb.id
        FROM foundation.endpoint_bindings eb
        JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
       WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND eb.state = 'ACTIVE'`,
    [connection.id, input.context.subject]);

    // Call decideContinuation BEFORE lockChannelEndpoint so 1 -> 2a -> 2b -> 3 -> 4 -> 5 is monotonic.
    const decision = await decideContinuation(
      client,
      {
        ring: ports.ring,
        keySlots: ports.keySlots,
        activityPolicy: ports.activityPolicy,
        ...(ports.ownership === undefined ? {} : { ownership: ports.ownership }),
      },
      { claim: { context: input.context, proof: input.proof }, creatingRequest: false },
    );

    const endpoint = await lockChannelEndpoint(client, {
      id: randomUUID(),
      connectionId: connection.id,
      subject: input.context.subject,
    });

    const createdBinding = !preBinding && decision.result.outcome !== 'EXISTING';
    const consent = await recordChannelConsent(client, {
      id: randomUUID(),
      endpointId: endpoint.id,
      documentVersionId: input.documentVersionId,
      evidenceRef: input.evidenceRef,
    });

    const draftId = randomUUID();
    await client.query(`
      INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id)
      VALUES ($1::uuid, 'INTAKE_DRAFT', $2::uuid)`,
    [decision.proofId, draftId]);

    const { rows: [inserted] } = await client.query<{ expires_at_utc: string }>(`
      INSERT INTO foundation.client_intake_draft
        (id, identity_id, endpoint_id, binding_id, consent_id, proof_id,
         idempotency_key_digest, fingerprint_key_id, fingerprint, created_binding,
         state, created_at, expires_at)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
              $7, $8, $9, $10, 'OPEN', clock_timestamp(),
              clock_timestamp() + make_interval(secs => $11))
      RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc`,
    [
      draftId,
      decision.result.identityId,
      endpoint.id,
      decision.bindingId,
      consent.id,
      decision.proofId,
      keyHmac.digest,
      fpHmac.keyId,
      fpHmac.digest,
      createdBinding,
      limits.draftTtlSeconds,
    ]);
    if (!inserted) { return deny('NOT_READY'); }

    await client.query('COMMIT');
    return {
      replayed: false,
      draftId,
      expiresAt: inserted.expires_at_utc,
      bindingVersion: decision.result.bindingVersion,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function cancelClientIntakeDraft(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate'>,
  input: {
    readonly context: P07ChannelContext;
    readonly draftId: string;
    readonly idempotencyKey: string;
  },
): Promise<{ readonly cancelled: true }> {
  if (!UUID.test(input.draftId) || !UUID.test(input.idempotencyKey)) {
    return deny('INVALID_REQUEST');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    const reader = await lockReaderContext(client, ports.gate, input.context);
    await lockIdentityKeys(client, [reader.identityId]);

    const actorScope = `C:${reader.endpointId}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: 'CANCEL_INTAKE_DRAFT',
      canonicalIntent: `${actorScope}:${input.idempotencyKey}`,
    });
    const fpNamespace = `CANCEL_INTAKE_DRAFT:FP:${actorScope}`;
    const fpPayload = JSON.stringify({ draftId: input.draftId });
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734315::bigint))`,
      [`CANCEL_INTAKE_DRAFT:${actorScope}:${input.idempotencyKey}`],
    );

    const keyDigestHex = keyHmac.digest.toString('hex');
    const { rows: [existingCmd] } = await client.query<{
      fp_key_id: string;
      fp_hex: string;
    }>(`
      SELECT details->>'fingerprintKeyId' AS fp_key_id,
             details->>'fingerprintHex' AS fp_hex
        FROM foundation.audit_logs
       WHERE operation = 'P07_CLIENT_INTAKE_DRAFT_CANCELLED'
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
      await client.query('COMMIT');
      return { cancelled: true };
    }

    const { rows: [draft] } = await client.query<{ id: string; endpoint_id: string; state: string }>(`
      SELECT id, endpoint_id, state
        FROM foundation.client_intake_draft
       WHERE id = $1::uuid
       FOR UPDATE`,
    [input.draftId]);
    if (!draft || draft.endpoint_id !== reader.endpointId) {
      return deny('NOT_FOUND');
    }
    if (draft.state === 'CANCELLED') {
      await client.query('COMMIT');
      return { cancelled: true };
    }
    if (draft.state !== 'OPEN') {
      return deny('CONFLICT');
    }

    await client.query(`
      UPDATE foundation.client_intake_draft
         SET state = 'CANCELLED',
             closed_at = clock_timestamp(),
             close_reason = 'CLIENT_CANCELLED'
       WHERE id = $1::uuid AND state = 'OPEN'`,
    [draft.id]);

    await client.query(`
      UPDATE foundation.client_file_intents
         SET state = 'CANCELLED',
             closed_at = clock_timestamp()
       WHERE draft_id = $1::uuid AND state IN ('REGISTERED','QUARANTINED','SANITIZING')`,
    [draft.id]);

    await recordAuditInTx(client, 'P07_CLIENT_INTAKE_DRAFT_CANCELLED', randomUUID(), {
      draftId: draft.id,
      identityId: reader.identityId,
      endpointId: reader.endpointId,
      actorScope,
      keyDigestHex,
      fingerprintKeyId: fpHmac.keyId,
      fingerprintHex: fpHmac.digest.toString('hex'),
    });

    await client.query('COMMIT');
    return { cancelled: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface ExpireDraftsReport {
  readonly expiredDrafts: number;
  readonly deactivatedBindings: number;
}

/**
 * Closes expired `OPEN` drafts (`PRESUBMIT_EXPIRED`), cancels unfinished intents,
 * and atomically deactivates the draft-created binding ONLY when all 6 `NOT EXISTS`
 * predicates and `EXISTS (created_binding = true)` hold under the 10-step lock order
 * (docs/P07-04C-CONTRACT.md §4.1, Q04c-7).
 */
export async function expireStaleIntakeDrafts(
  pool: Pick<Pool, 'connect'>,
  options: { readonly limit?: number; readonly everBoundFixed?: boolean } = {},
): Promise<ExpireDraftsReport> {
  if (options.everBoundFixed === false) {
    // §4.2 deployment safety rule: never deactivate bindings if 02 everBound fix is unconfirmed.
    return { expiredDrafts: 0, deactivatedBindings: 0 };
  }
  const batchLimit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const scanClient = await pool.connect();
  let candidateIds: { id: string; connection_id: string; subject: string; endpoint_id: string; binding_id: string; identity_id: string }[];
  try {
    const { rows } = await scanClient.query<{
      id: string;
      connection_id: string;
      subject: string;
      endpoint_id: string;
      binding_id: string;
      identity_id: string;
    }>(`
      SELECT d.id, ce.connection_id, ce.subject, d.endpoint_id, d.binding_id, d.identity_id
        FROM foundation.client_intake_draft d
        JOIN foundation.channel_endpoints ce ON ce.id = d.endpoint_id
        JOIN foundation.endpoint_bindings eb ON eb.id = d.binding_id
       WHERE d.state = 'OPEN' AND (d.expires_at <= clock_timestamp() OR eb.state = 'REVOKED')
       ORDER BY d.expires_at ASC, d.id ASC
       LIMIT $1`,
    [batchLimit]);
    candidateIds = rows;
  } finally {
    scanClient.release();
  }

  let expiredDrafts = 0;
  let deactivatedBindings = 0;

  for (const cand of candidateIds) {
    const client: PoolClient = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit = on');

      // Step 0: file_runtime_epochs FOR SHARE
      await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
      // Step 1: shared connection advisory lock
      await client.query(
        `SELECT pg_catalog.pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))`,
        [cand.connection_id],
      );
      // Step 2b: p07_endpoint_lock_key
      await client.query(
        `SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid, $2::text))`,
        [cand.connection_id, cand.subject],
      );
      // Step 3-4: channel_endpoints & endpoint_bindings FOR UPDATE
      await client.query(`SELECT id FROM foundation.channel_endpoints WHERE id = $1::uuid FOR UPDATE`, [cand.endpoint_id]);
      const { rows: [lockedBinding] } = await client.query<{ state: string }>(`
        SELECT state FROM foundation.endpoint_bindings WHERE id = $1::uuid FOR UPDATE`,
      [cand.binding_id]);
      // Step 5: p07_identity_lock_key
      await lockIdentityKeys(client, [cand.identity_id]);
      // Step 9: lock draft & intents (never lock legal_documents[REQUEST_PROCESSING] after endpoint_bindings)
      const { rows: [draft] } = await client.query<{ id: string; state: string; expired: boolean }>(`
        SELECT id, state, (expires_at <= clock_timestamp()) AS expired
          FROM foundation.client_intake_draft
         WHERE id = $1::uuid
         FOR UPDATE`,
      [cand.id]);
      const bindingRevoked = lockedBinding?.state === 'REVOKED';
      if (!draft || draft.state !== 'OPEN' || (!draft.expired && !bindingRevoked)) {
        await client.query('COMMIT');
        continue;
      }

      if (bindingRevoked) {
        await client.query(`
          UPDATE foundation.client_intake_draft
             SET state = 'REVOKED',
                 closed_at = clock_timestamp(),
                 close_reason = 'BINDING_REVOKED'
           WHERE id = $1::uuid AND state = 'OPEN'`,
        [draft.id]);

        await client.query(`
          UPDATE foundation.client_file_intents
             SET state = 'CANCELLED',
                 closed_at = clock_timestamp()
           WHERE draft_id = $1::uuid AND state IN ('REGISTERED','QUARANTINED','SANITIZING')`,
        [draft.id]);

        await recordAuditInTx(client, 'P07_CLIENT_INTAKE_DRAFT_REVOKED', randomUUID(), {
          draftId: draft.id,
          identityId: cand.identity_id,
          bindingId: cand.binding_id,
          reason: 'BINDING_REVOKED',
        });

        await client.query('COMMIT');
        expiredDrafts += 1;
        continue;
      }

      await client.query(`
        UPDATE foundation.client_intake_draft
           SET state = 'EXPIRED',
               closed_at = clock_timestamp(),
               close_reason = 'PRESUBMIT_EXPIRED'
         WHERE id = $1::uuid AND state = 'OPEN'`,
      [draft.id]);

      await client.query(`
        UPDATE foundation.client_file_intents
           SET state = 'EXPIRED',
               closed_at = clock_timestamp()
         WHERE draft_id = $1::uuid AND state IN ('REGISTERED','QUARANTINED','SANITIZING')`,
      [draft.id]);

      // Atomic single-statement deactivation guarded by all 6 NOT EXISTS + 1 EXISTS(created_binding = true).
      const deactivated = await client.query(`
        UPDATE foundation.endpoint_bindings b
           SET state = 'REVOKED',
               revoked_at = clock_timestamp(),
               revoke_reason = 'PRESUBMIT_EXPIRED'
         WHERE b.id = $1::uuid
           AND b.state = 'ACTIVE'
           AND NOT EXISTS (SELECT 1 FROM foundation.request_channel_origins o WHERE o.binding_id = b.id)
           AND NOT EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                            WHERE d.binding_id = b.id AND d.state = 'OPEN' AND d.expires_at > clock_timestamp())
           AND NOT EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                            WHERE d.binding_id = b.id AND d.consumed_by_request_id IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM foundation.history_group_memberships m
                            WHERE m.identity_id = b.identity_id)
           AND NOT EXISTS (SELECT 1 FROM foundation.history_group_invitations i
                            WHERE i.inviter_identity_id = b.identity_id AND i.state = 'PENDING')
           AND NOT EXISTS (SELECT 1 FROM foundation.channel_link_confirmations c
                            WHERE (c.old_binding_id = b.id OR c.new_binding_id = b.id) AND c.state = 'ISSUED')
           AND EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                        WHERE d.binding_id = b.id AND d.created_binding = true)`,
      [cand.binding_id]);

      const wasDeactivated = (deactivated.rowCount ?? 0) === 1;
      await recordAuditInTx(client, 'P07_CLIENT_INTAKE_DRAFT_EXPIRED', randomUUID(), {
        draftId: draft.id,
        identityId: cand.identity_id,
        bindingId: cand.binding_id,
        reason: 'PRESUBMIT_EXPIRED',
        bindingDeactivated: wasDeactivated,
      });

      await client.query('COMMIT');
      expiredDrafts += 1;
      if (wasDeactivated) {
        deactivatedBindings += 1;
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return { expiredDrafts, deactivatedBindings };
}
