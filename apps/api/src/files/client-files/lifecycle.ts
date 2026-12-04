/**
 * P07-04c · Client file intent registration, quarantine upload, sanitization/PDF
 * rejection, publication, and post-submit late binding (docs/P07-04C-CONTRACT.md §5, §8.1, §9).
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ClientFileIntentDto, P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { openClientHandle } from '../../requests/crypto/client-handle.js';
import { activeKey, keyById } from '../../requests/crypto/keyring.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import { lockIdentityKeys } from '../../requests/identity/continuation.js';
import { recordChannelConsent } from '../../requests/intake/channel.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import {
  authorizeClientCommand,
  evaluateOwnerGroupBasis,
  loadGroupComposition,
  loadVisibilitySettings,
  lockReaderContext,
  peekReaderIdentity,
} from '../../history/access/authorize.js';
import { resolveClientFileLimits, type ClientFilesServicePorts } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALLOWED_INTENT_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);

function deriveClientFileKey(material: Buffer, domain: string): Buffer {
  return Buffer.from(hkdfSync('sha256', material, Buffer.alloc(0), `p07/client-files/v1:${domain}`, 32));
}

export function sealClientFileBytes(
  ports: Pick<ClientFilesServicePorts, 'ring' | 'environment'>,
  domain: 'RAW' | 'SANITIZED',
  fileOrAttemptId: string,
  plaintext: Buffer,
): { readonly keyId: string; readonly nonce: Buffer; readonly aadContext: string; readonly sealedBytes: Buffer } {
  const kek = activeKey(ports.ring, 'PAYLOAD_KEK');
  const subkey = deriveClientFileKey(kek.material, domain);
  const nonce = randomBytes(12);
  const aadContext = `p07/client-file/${domain}/${ports.environment}/${kek.keyId}/${fileOrAttemptId}`;
  const cipher = createCipheriv('aes-256-gcm', subkey, nonce);
  cipher.setAAD(Buffer.from(aadContext, 'utf8'));
  try {
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      keyId: kek.keyId,
      nonce,
      aadContext,
      sealedBytes: Buffer.concat([encrypted, tag]),
    };
  } finally {
    subkey.fill(0);
  }
}

export function openClientFileBytes(
  ports: Pick<ClientFilesServicePorts, 'ring'>,
  domain: 'RAW' | 'SANITIZED',
  meta: { readonly keyId: string; readonly nonce: Buffer; readonly aadContext: string },
  sealedBytes: Buffer,
): Buffer {
  if (sealedBytes.byteLength < 16) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }
  const kek = keyById(ports.ring, 'PAYLOAD_KEK', meta.keyId);
  const subkey = deriveClientFileKey(kek.material, domain);
  const ciphertext = sealedBytes.subarray(0, sealedBytes.byteLength - 16);
  const tag = sealedBytes.subarray(sealedBytes.byteLength - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', subkey, meta.nonce);
    decipher.setAAD(Buffer.from(meta.aadContext, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return deny('DEPENDENCY_UNAVAILABLE');
  } finally {
    subkey.fill(0);
  }
}

async function verifyChannelProcessingConsent(
  client: PoolClient,
  endpointId: string,
  consentId: string,
): Promise<string> {
  if (!UUID.test(consentId)) { return deny('CONSENT_REQUIRED'); }
  const { rows: [ok] } = await client.query<{ id: string }>(`
    SELECT c.id
      FROM foundation.consent_records c
      JOIN foundation.legal_documents d ON d.id = c.document_id AND d.current_version_id = c.document_version_id
     WHERE c.id = $1::uuid
       AND c.channel_endpoint_id = $2::uuid
       AND c.purpose = 'REQUEST_PROCESSING'
       AND c.source = 'CHANNEL'
       AND c.action = 'GIVEN'
       AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'CONSENT' AND u.scope_id = c.id)`,
  [consentId, endpointId]);
  if (!ok) { return deny('CONSENT_REQUIRED'); }
  return ok.id;
}

export async function createClientFileIntent(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'gate' | 'ledger' | 'limits'>,
  input: {
    readonly context: P07ChannelContext;
    readonly draftId?: string;
    readonly targetRequestHandle?: string;
    readonly declaredMime: string;
    readonly declaredBytes: number;
    readonly consentId?: string;
    readonly documentVersionId?: string;
    readonly evidenceRef?: string;
    readonly idempotencyKey: string;
  },
): Promise<ClientFileIntentDto & { readonly replayed: boolean }> {
  if (!UUID.test(input.idempotencyKey)) { return deny('INVALID_REQUEST'); }
  if ((input.draftId !== undefined) === (input.targetRequestHandle !== undefined)) {
    return deny('INVALID_REQUEST');
  }
  if (!ALLOWED_INTENT_MIMES.has(input.declaredMime)) {
    return deny('UNPROCESSABLE');
  }
  const limits = resolveClientFileLimits(ports.limits);
  if (!Number.isSafeInteger(input.declaredBytes) || input.declaredBytes <= 0 || input.declaredBytes > limits.maxFileBytes) {
    return deny('BODY_TOO_LARGE');
  }

  // Ledger head must be confirmed before accepting new file work.
  const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  if (!head.attestedAfterRestore) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }

  const needsNewConsentRecord =
    input.draftId === undefined
    && input.consentId === undefined
    && input.documentVersionId !== undefined
    && input.evidenceRef !== undefined;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);
    // Step 0: file_runtime_epochs FOR SHARE before draft/command branch.
    await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);

    let reader;
    let draftId: string | null = null;
    let requestId: string | null = null;
    let ownerConsentId: string;

    if (input.draftId !== undefined) {
      if (!UUID.test(input.draftId)) { return deny('INVALID_REQUEST'); }
      reader = await lockReaderContext(client, ports.gate, input.context);
      await lockIdentityKeys(client, [reader.identityId]);
      const { rows: [draft] } = await client.query<{
        id: string; endpoint_id: string; binding_id: string; consent_id: string; state: string; expired: boolean;
      }>(`
        SELECT id, endpoint_id, binding_id, consent_id, state, (expires_at <= clock_timestamp()) AS expired
          FROM foundation.client_intake_draft
         WHERE id = $1::uuid
         FOR UPDATE`,
      [input.draftId]);
      if (!draft || draft.endpoint_id !== reader.endpointId || draft.binding_id !== reader.bindingId
        || draft.state !== 'OPEN' || draft.expired) {
        return deny('NOT_FOUND');
      }
      draftId = draft.id;
      ownerConsentId = input.consentId !== undefined
        ? await verifyChannelProcessingConsent(client, reader.endpointId, input.consentId)
        : await verifyChannelProcessingConsent(client, reader.endpointId, draft.consent_id);
    } else {
      if (!input.targetRequestHandle) {
        return deny('INVALID_REQUEST');
      }
      const readerHint = await peekReaderIdentity(client, input.context);
      const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
        `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
      );
      const dbNowMs = clockRow?.now_ms ?? Date.now();
      let opened;
      try {
        opened = openClientHandle(
          ports.ring,
          input.targetRequestHandle,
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
        requestLock: 'SHARE',
        lockFileRuntimeEpoch: false,
        lockRequestProcessingConsentDoc: needsNewConsentRecord,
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
      reader = auth.reader;
      requestId = auth.requestId;

      if (input.consentId !== undefined) {
        ownerConsentId = await verifyChannelProcessingConsent(client, reader.endpointId, input.consentId);
      } else if (input.documentVersionId !== undefined && input.evidenceRef !== undefined) {
        const consent = await recordChannelConsent(client, {
          id: randomUUID(),
          endpointId: reader.endpointId,
          documentVersionId: input.documentVersionId,
          evidenceRef: input.evidenceRef,
        });
        ownerConsentId = consent.id;
      } else {
        return deny('CONSENT_REQUIRED');
      }
    }

    const contextScope = draftId !== null ? `DRAFT:${draftId}` : `REQ:${String(requestId)}:${reader.endpointId}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: 'CREATE_CLIENT_FILE_INTENT',
      canonicalIntent: `${contextScope}:${input.idempotencyKey}`,
    });
    const fpNamespace = `CREATE_CLIENT_FILE_INTENT:FP:${contextScope}`;
    const fpPayload = JSON.stringify({
      declaredMime: input.declaredMime,
      declaredBytes: input.declaredBytes,
    });
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    const { rows: [existing] } = await client.query<{
      id: string;
      fingerprint_key_id: string;
      fingerprint: Buffer;
      state: ClientFileIntentDto['state'];
      expires_at_utc: string;
      file_id: string | null;
    }>(`
      SELECT i.id, i.fingerprint_key_id, i.fingerprint, i.state,
             to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc,
             p.file_id
        FROM foundation.client_file_intents i
        LEFT JOIN foundation.client_file_publications p ON p.intent_id = i.id
       WHERE i.idempotency_key_digest = $1
         AND (($2::uuid IS NOT NULL AND i.draft_id = $2::uuid)
              OR ($3::uuid IS NOT NULL AND i.request_id = $3::uuid AND i.owner_endpoint_id = $4::uuid))`,
    [keyHmac.digest, draftId, requestId, reader.endpointId]);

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
      await client.query('COMMIT');
      return {
        replayed: true,
        intentId: existing.id,
        state: existing.state,
        expiresAt: existing.expires_at_utc,
        fileId: existing.file_id,
      };
    }

    // Logical owner quota per phone_identity_id (excluding REJECTED/EXPIRED/CANCELLED and CONFIRMED_ABSENT).
    const { rows: [quota] } = await client.query<{ used_files: string; used_bytes: string }>(`
      SELECT count(*)::text AS used_files,
             coalesce(sum(i.declared_bytes), 0)::text AS used_bytes
        FROM foundation.client_file_intents i
        LEFT JOIN foundation.client_file_privacy_controls pc ON pc.intent_id = i.id
       WHERE i.owner_identity_id = $1::uuid
         AND i.state NOT IN ('REJECTED','EXPIRED','CANCELLED')
         AND coalesce(pc.delete_state, 'OPEN') <> 'CONFIRMED_ABSENT'`,
    [reader.identityId]);
    const usedFiles = Number(quota?.used_files ?? '0');
    const usedBytes = Number(quota?.used_bytes ?? '0');
    if (usedFiles + 1 > limits.maxOwnerFiles || usedBytes + input.declaredBytes > limits.maxOwnerBytes) {
      return deny('QUOTA');
    }

    const intentId = randomUUID();
    const { rows: [created] } = await client.query<{ expires_at_utc: string }>(`
      INSERT INTO foundation.client_file_intents
        (id, draft_id, request_id, owner_identity_id, owner_endpoint_id, owner_binding_id,
         owner_consent_id, idempotency_key_digest, fingerprint_key_id, fingerprint,
         declared_mime, declared_bytes, created_at, expires_at)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
              $7::uuid, $8, $9, $10, $11, $12,
              clock_timestamp(), clock_timestamp() + make_interval(secs => $13))
      RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at_utc`,
    [
      intentId,
      draftId,
      requestId,
      reader.identityId,
      reader.endpointId,
      reader.bindingId,
      ownerConsentId,
      keyHmac.digest,
      fpHmac.keyId,
      fpHmac.digest,
      input.declaredMime,
      input.declaredBytes,
      limits.intentTtlSeconds,
    ]);
    if (!created) { return deny('NOT_READY'); }

    await client.query(`
      INSERT INTO foundation.client_file_privacy_controls(intent_id, owner_identity_id)
      VALUES ($1::uuid, $2::uuid)`,
    [intentId, reader.identityId]);

    await client.query('COMMIT');
    return {
      replayed: false,
      intentId,
      state: 'REGISTERED',
      expiresAt: created.expires_at_utc,
      fileId: null,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function uploadClientFileAttempt(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'environment' | 'gate' | 'storage' | 'quarantineBucket'>,
  input: {
    readonly context: P07ChannelContext;
    readonly intentId: string;
    readonly rawBytes: Buffer;
  },
): Promise<{ readonly attemptId: string; readonly quarantineId: string }> {
  if (!UUID.test(input.intentId)) { return deny('INVALID_REQUEST'); }
  const attemptId = randomUUID();
  const quarantineId = randomUUID();
  const rawSha256 = createHash('sha256').update(input.rawBytes).digest();
  const objectKey = `client-quarantine/${input.intentId}/${attemptId}.enc`;
  const sealed = sealClientFileBytes(ports, 'RAW', attemptId, input.rawBytes);

  let readerIdentityId: string;
  let readerEndpointId: string;

  // Tx 1: authenticate, validate intent/bytes, insert 'UPLOADED' attempt, COMMIT before S3 I/O.
  const tx1 = await pool.connect();
  try {
    await tx1.query('BEGIN');
    await tx1.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(tx1);
    await tx1.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    const reader = await lockReaderContext(tx1, ports.gate, input.context);
    await lockIdentityKeys(tx1, [reader.identityId]);
    readerIdentityId = reader.identityId;
    readerEndpointId = reader.endpointId;

    const { rows: [intent] } = await tx1.query<{
      id: string;
      owner_identity_id: string;
      owner_endpoint_id: string;
      declared_bytes: string;
      state: string;
      expired: boolean;
    }>(`
      SELECT id, owner_identity_id, owner_endpoint_id, declared_bytes::text, state,
             (expires_at <= clock_timestamp()) AS expired
        FROM foundation.client_file_intents
       WHERE id = $1::uuid
       FOR UPDATE`,
    [input.intentId]);
    if (!intent || intent.owner_identity_id !== reader.identityId || intent.owner_endpoint_id !== reader.endpointId) {
      return deny('NOT_FOUND');
    }
    if (intent.state !== 'REGISTERED' || intent.expired) {
      return deny('CONFLICT');
    }
    if (Number(intent.declared_bytes) !== input.rawBytes.byteLength) {
      return deny('UNPROCESSABLE');
    }

    const { rows: [maxAttempt] } = await tx1.query<{ next_no: number }>(`
      SELECT coalesce(max(attempt_no), 0) + 1 AS next_no
        FROM foundation.client_file_attempts
       WHERE intent_id = $1::uuid`,
    [intent.id]);
    const attemptNo = maxAttempt?.next_no ?? 1;

    await tx1.query(`
      INSERT INTO foundation.client_file_attempts
        (id, intent_id, attempt_no, owner_identity_id, owner_endpoint_id,
         storage_bucket, object_key, byte_size, sha256, key_id, nonce, aad_context,
         state)
      VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid,
              $6, $7, $8, $9, $10, $11, $12, 'UPLOADED')`,
    [
      attemptId,
      intent.id,
      attemptNo,
      reader.identityId,
      reader.endpointId,
      ports.quarantineBucket,
      objectKey,
      input.rawBytes.byteLength,
      rawSha256,
      sealed.keyId,
      sealed.nonce,
      sealed.aadContext,
    ]);

    await tx1.query('COMMIT');
  } catch (error) {
    await tx1.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    tx1.release();
  }

  const markAttemptFailed = async (): Promise<void> => {
    const fc = await pool.connect();
    try {
      await fc.query('BEGIN');
      await fc.query(
        `UPDATE foundation.client_file_attempts SET state = 'FAILED' WHERE id = $1::uuid AND state = 'UPLOADED'`,
        [attemptId],
      );
      await fc.query('COMMIT');
    } catch {
      await fc.query('ROLLBACK').catch(() => undefined);
    } finally {
      fc.release();
    }
  };

  // S3 putObject outside DB locks.
  try {
    await ports.storage.putObject(ports.quarantineBucket, objectKey, sealed.sealedBytes);
  } catch (error) {
    await markAttemptFailed();
    await ports.storage.deleteObject(ports.quarantineBucket, objectKey).catch(() => undefined);
    throw error;
  }

  // Tx 2: verify intent still REGISTERED & unexpired, mark VERIFIED, insert quarantine row, update intent.
  const tx2 = await pool.connect();
  try {
    await tx2.query('BEGIN');
    await tx2.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(tx2);
    await tx2.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    await lockIdentityKeys(tx2, [readerIdentityId]);

    const { rows: [intent] } = await tx2.query<{
      id: string;
      owner_identity_id: string;
      owner_endpoint_id: string;
      state: string;
      expired: boolean;
    }>(`
      SELECT id, owner_identity_id, owner_endpoint_id, state,
             (expires_at <= clock_timestamp()) AS expired
        FROM foundation.client_file_intents
       WHERE id = $1::uuid
       FOR UPDATE`,
    [input.intentId]);
    if (!intent
      || intent.owner_identity_id !== readerIdentityId
      || intent.owner_endpoint_id !== readerEndpointId
      || intent.state !== 'REGISTERED'
      || intent.expired) {
      await tx2.query(
        `UPDATE foundation.client_file_attempts SET state = 'FAILED' WHERE id = $1::uuid AND state = 'UPLOADED'`,
        [attemptId],
      );
      await tx2.query('COMMIT');
      await ports.storage.deleteObject(ports.quarantineBucket, objectKey).catch(() => undefined);
      return deny('CONFLICT');
    }

    await tx2.query(`
      UPDATE foundation.client_file_attempts
         SET state = 'VERIFIED',
             verified_at = clock_timestamp()
       WHERE id = $1::uuid AND state = 'UPLOADED'`,
    [attemptId]);

    await tx2.query(`
      INSERT INTO foundation.client_file_quarantine_objects
        (id, intent_id, attempt_id, storage_bucket, object_key, byte_size, sha256, state)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, 'STORED')`,
    [quarantineId, intent.id, attemptId, ports.quarantineBucket, objectKey, input.rawBytes.byteLength, rawSha256]);

    await tx2.query(`
      UPDATE foundation.client_file_intents
         SET state = 'QUARANTINED'
       WHERE id = $1::uuid AND state = 'REGISTERED'`,
    [intent.id]);

    await tx2.query('COMMIT');
    return { attemptId, quarantineId };
  } catch (error) {
    await tx2.query('ROLLBACK').catch(() => undefined);
    await markAttemptFailed();
    await ports.storage.deleteObject(ports.quarantineBucket, objectKey).catch(() => undefined);
    throw error;
  } finally {
    tx2.release();
  }
}

export async function processAndPublishClientFile(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'ring' | 'environment' | 'gate' | 'storage' | 'sanitizer' | 'sanitizedBucket'> & Partial<Pick<ClientFilesServicePorts, 'ledger'>>,
  intentId: string,
): Promise<{ readonly state: 'READY' | 'REJECTED' | 'EXPIRED'; readonly fileId: string | null; readonly attachedRequestId: string | null }> {
  if (!UUID.test(intentId)) { return deny('INVALID_REQUEST'); }
  if (ports.ledger) {
    const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
    if (!head.attestedAfterRestore) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
  }

  // 1. Read quarantined intent & attempt non-lockingly to run sanitizer outside DB lock.
  type QuarantinedAttemptRow = {
    id: string;
    quarantine_id: string;
    storage_bucket: string;
    object_key: string;
    key_id: string;
    nonce: Buffer;
    aad_context: string;
    declared_mime: string;
    expired: boolean;
  };
  const pre = await pool.connect();
  let attemptRow: QuarantinedAttemptRow | undefined;
  try {
    const { rows: [row] } = await pre.query<QuarantinedAttemptRow>(`
      SELECT a.id, q.id AS quarantine_id, q.storage_bucket, q.object_key,
             a.key_id, a.nonce, a.aad_context, i.declared_mime,
             (i.expires_at <= clock_timestamp()) AS expired
        FROM foundation.client_file_intents i
        JOIN foundation.client_file_privacy_controls pc ON pc.intent_id = i.id
        JOIN foundation.client_file_quarantine_objects q ON q.intent_id = i.id AND q.state = 'STORED'
        JOIN foundation.client_file_attempts a ON a.id = q.attempt_id AND a.state = 'VERIFIED'
       WHERE i.id = $1::uuid
         AND i.state = 'QUARANTINED'
         AND pc.delete_state = 'OPEN'
       ORDER BY a.attempt_no DESC
       LIMIT 1`,
    [intentId]);
    attemptRow = row;
  } finally {
    pre.release();
  }
  if (!attemptRow) { return deny('NOT_FOUND'); }

  const fileId = randomUUID();
  const sanitizedId = randomUUID();
  let sanitizedResult: Awaited<ReturnType<typeof ports.sanitizer.sanitize>> | null = null;
  let sanitizedKey: string | null = null;
  let sanitizedSealedMeta: ReturnType<typeof sealClientFileBytes> | null = null;
  let sanitizedSha256: Buffer | null = null;
  if (!attemptRow.expired) {
    const rawSealed = await ports.storage.getObject(attemptRow.storage_bucket, attemptRow.object_key);
    const rawPlain = openClientFileBytes(ports, 'RAW', {
      keyId: attemptRow.key_id,
      nonce: attemptRow.nonce,
      aadContext: attemptRow.aad_context,
    }, rawSealed);

    sanitizedResult = await ports.sanitizer.sanitize(attemptRow.declared_mime, rawPlain);

    // If image sanitized, pre-encrypt & upload sanitized object BEFORE final publish tx.
    if (sanitizedResult.kind === 'SANITIZED') {
      sanitizedSha256 = createHash('sha256').update(sanitizedResult.output.bytes).digest();
      sanitizedSealedMeta = sealClientFileBytes(ports, 'SANITIZED', fileId, sanitizedResult.output.bytes);
      sanitizedKey = `client-sanitized/${intentId}/${fileId}.enc`;
      await ports.storage.putObject(ports.sanitizedBucket, sanitizedKey, sanitizedSealedMeta.sealedBytes);
    }
  }

  // 2. Commit publication and late post-submit bind inside strict 0 -> 1 -> 5 -> 6 -> 7 -> 8 -> 9 lock order.
  let publishedSanitizedRow = false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    // Non-blocking pre-read of owner & potential target request context.
    const { rows: [preInfo] } = await client.query<{
      id: string;
      draft_id: string | null;
      request_id: string | null;
      owner_identity_id: string;
      owner_endpoint_id: string;
      owner_connection_id: string;
    }>(`
      SELECT i.id, i.draft_id, i.request_id, i.owner_identity_id, i.owner_endpoint_id,
             ce.connection_id AS owner_connection_id
        FROM foundation.client_file_intents i
        JOIN foundation.channel_endpoints ce ON ce.id = i.owner_endpoint_id
       WHERE i.id = $1::uuid`,
    [intentId]);
    if (!preInfo) { return deny('NOT_FOUND'); }

    let preTargetRequestId: string | null = preInfo.request_id;
    if (preTargetRequestId === null && preInfo.draft_id !== null) {
      const { rows: [preDraft] } = await client.query<{
        state: string;
        consumed_by_request_id: string | null;
        selected: boolean;
      }>(`
        SELECT state, consumed_by_request_id,
               ($2::uuid = ANY(coalesce(selected_intent_ids, ARRAY[]::uuid[]))) AS selected
          FROM foundation.client_intake_draft
         WHERE id = $1::uuid`,
      [preInfo.draft_id, preInfo.id]);
      if (preDraft && preDraft.state === 'CONSUMED' && preDraft.consumed_by_request_id !== null && preDraft.selected) {
        preTargetRequestId = preDraft.consumed_by_request_id;
      }
    }

    const peekOrigin = async (reqId: string | null): Promise<{ connectionId: string; identityId: string } | null> => {
      if (reqId === null) { return null; }
      const { rows: [orig] } = await client.query<{ connection_id: string; identity_id: string }>(`
        SELECT ce.connection_id, o.identity_id
          FROM foundation.request_channel_origins o
          JOIN foundation.channel_endpoints ce ON ce.id = o.endpoint_id
         WHERE o.request_id = $1::uuid`,
      [reqId]);
      return orig ? { connectionId: orig.connection_id, identityId: orig.identity_id } : null;
    };

    let originHint = await peekOrigin(preTargetRequestId);

    type LockedIntentRow = {
      id: string;
      draft_id: string | null;
      request_id: string | null;
      owner_identity_id: string;
      owner_endpoint_id: string;
      owner_binding_id: string;
      owner_consent_id: string;
      state: string;
      expired: boolean;
    };
    let lockedIntent: LockedIntentRow | undefined;
    let actualTargetRequestId: string | null = null;
    let authorityOk = false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await client.query('SAVEPOINT p07_pub_lock');

      // Step 0: file_runtime_epochs FOR SHARE.
      await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);

      // Step 1: shared connection advisory locks in ascending UUID order.
      const connIds = [...new Set([
        preInfo.owner_connection_id,
        ...(originHint ? [originHint.connectionId] : []),
      ])].sort();
      for (const cid of connIds) {
        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))`,
          [cid],
        );
      }

      // Step 5: identity advisory locks in ascending UUID order.
      const identityIds = [
        preInfo.owner_identity_id,
        ...(originHint ? [originHint.identityId] : []),
      ];
      await lockIdentityKeys(client, identityIds);

      // Step 6: legal_documents[CROSS_CHANNEL_IDENTITY] FOR SHARE.
      await client.query(`SELECT id FROM foundation.legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM' FOR SHARE`);

      // Step 7 & 8: if binding to a request, lock (4) requests FOR UPDATE OF r,
      // then (5) channel_connections FOR SHARE, then (6) channel_connection_controls FOR SHARE,
      // then check bindings & group/visibility BEFORE Step 9.
      authorityOk = false;
      if (preTargetRequestId !== null && !attemptRow.expired && sanitizedResult !== null && sanitizedResult.kind === 'SANITIZED') {
        const { rows: [reqRow] } = await client.query<{
          consent_ok: boolean;
          origin_consent_ok: boolean;
          a3_ok: boolean;
          request_status: string | null;
          origin_identity_id: string | null;
          origin_binding_id: string | null;
          origin_endpoint_id: string | null;
          origin_connection_id: string | null;
          intent_binding_id: string;
          intent_consent_id: string;
          intent_identity_id: string;
          owner_connection_id: string;
        }>(`
          SELECT EXISTS (
                   SELECT 1 FROM foundation.consent_records cr
                    WHERE cr.id = cfi.owner_consent_id AND cr.action = 'GIVEN' AND cr.purpose = 'REQUEST_PROCESSING'
                      AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = cr.id)
                      AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'CONSENT' AND u.scope_id = cr.id)
                 ) AS consent_ok,
                 EXISTS (
                   SELECT 1 FROM foundation.consent_records cr
                    WHERE cr.id = o.consent_id AND cr.action = 'GIVEN' AND cr.purpose = 'REQUEST_PROCESSING'
                      AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = cr.id)
                      AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'CONSENT' AND u.scope_id = cr.id)
                 ) AS origin_consent_ok,
                 (
                   o.created_event_id IS NULL
                   OR EXISTS (
                     SELECT 1
                       FROM foundation.request_contact_attestations a
                       JOIN foundation.request_phone_link_challenges c ON c.id = a.invitation_id
                      WHERE a.request_id = r.id
                        AND a.contact_revision_id = r.current_contact_revision_id
                        AND a.state = 'CLIENT_CONFIRMED'
                        AND a.source = 'CHANNEL'
                        AND a.event_id = o.created_event_id
                        AND a.proof_id = o.proof_id
                        AND c.request_id = r.id
                        AND c.contact_revision_id = a.contact_revision_id
                        AND c.state = 'CONSUMED'
                   )
                 ) AS a3_ok,
                 r.status AS request_status,
                 o.identity_id AS origin_identity_id,
                 o.binding_id AS origin_binding_id,
                 o.endpoint_id AS origin_endpoint_id,
                 origin_ce.connection_id AS origin_connection_id,
                 cfi.owner_binding_id AS intent_binding_id,
                 cfi.owner_consent_id AS intent_consent_id,
                 cfi.owner_identity_id AS intent_identity_id,
                 owner_ce.connection_id AS owner_connection_id
            FROM foundation.requests r
            JOIN foundation.request_channel_origins o ON o.request_id = r.id
            JOIN foundation.channel_endpoints origin_ce ON origin_ce.id = o.endpoint_id
            JOIN foundation.client_file_intents cfi ON cfi.id = $2::uuid
            JOIN foundation.channel_endpoints owner_ce ON owner_ce.id = cfi.owner_endpoint_id
           WHERE r.id = $1::uuid
           FOR UPDATE OF r`,
        [preTargetRequestId, intentId]);

        if (reqRow && reqRow.consent_ok && reqRow.origin_consent_ok && reqRow.a3_ok
          && reqRow.request_status !== null && reqRow.request_status !== 'CLOSED' && reqRow.request_status !== 'CANCELLED') {
          const checkConnIds = [...new Set([
            reqRow.owner_connection_id,
            ...(reqRow.origin_connection_id ? [reqRow.origin_connection_id] : []),
          ])].sort();
          const connSet = new Set(connIds);
          const identitySet = new Set(identityIds);
          const missingConnLock = checkConnIds.some((cid) => !connSet.has(cid));
          const missingIdentityLock = reqRow.origin_identity_id !== null && !identitySet.has(reqRow.origin_identity_id);
          if (missingConnLock || missingIdentityLock) {
            if (attempt === 0) {
              await client.query('ROLLBACK TO SAVEPOINT p07_pub_lock');
              originHint = reqRow.origin_connection_id && reqRow.origin_identity_id
                ? { connectionId: reqRow.origin_connection_id, identityId: reqRow.origin_identity_id }
                : originHint;
              continue;
            }
            return deny('CONFLICT');
          }

          const hasControls = await hasChannelConnectionControls(client);
          if (hasControls) {
            // Node (5): channel_connections FOR SHARE in ascending id order.
            await client.query(`
              SELECT id
                FROM foundation.channel_connections
               WHERE id = ANY($1::uuid[])
               ORDER BY id ASC
               FOR SHARE`,
            [checkConnIds]);

            // Node (6): channel_connection_controls FOR SHARE in ascending connection_id order.
            await client.query(`
              SELECT connection_id
                FROM foundation.channel_connection_controls
               WHERE connection_id = ANY($1::uuid[])
               ORDER BY connection_id ASC
               FOR SHARE`,
            [checkConnIds]);
          }

          const { rows: [bindCheck] } = await client.query<{
            binding_ok: boolean;
            uploader_cross_ok: boolean;
          }>(`
            SELECT EXISTS (
                     SELECT 1
                       FROM foundation.endpoint_bindings eb
                       JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id AND ce.state = 'ACTIVE'
                       JOIN foundation.channel_connections cc ON cc.id = ce.connection_id AND cc.state = 'ACTIVE'
                       ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
                      WHERE eb.id = $1::uuid AND eb.state = 'ACTIVE'
                        ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}
                        AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'BINDING' AND u.scope_id = eb.id)
                   ) AS binding_ok,
                   EXISTS (
                     SELECT 1
                       FROM foundation.endpoint_bindings eb
                       JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id AND ce.state = 'ACTIVE'
                       JOIN foundation.channel_connections cc ON cc.id = ce.connection_id AND cc.state = 'ACTIVE'
                       ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
                       LEFT JOIN foundation.consent_records cc_cr
                         ON cc_cr.id = eb.cross_channel_consent_id
                        AND cc_cr.channel_endpoint_id = ce.id
                        AND cc_cr.purpose = 'CROSS_CHANNEL_IDENTITY'
                        AND cc_cr.source = 'CHANNEL'
                        AND cc_cr.action = 'GIVEN'
                      WHERE eb.id = $1::uuid AND eb.state = 'ACTIVE'
                        ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}
                        AND eb.cross_channel_mode = 'ALLOWED'
                        AND (
                          (eb.cross_channel_basis = 'PLATFORM_UNRESTRICTED' AND cc.provider = 'TG')
                          OR (
                            eb.cross_channel_basis = 'CUSTOMER_CONSENT' AND cc.provider = 'MAX'
                            AND cc_cr.id IS NOT NULL
                            AND EXISTS (
                              SELECT 1 FROM foundation.legal_documents d
                               WHERE d.id = cc_cr.document_id
                                 AND d.current_version_id = cc_cr.document_version_id
                                 AND d.purpose = 'CROSS_CHANNEL_IDENTITY'
                                 AND d.kind = 'CONSENT_FORM'
                            )
                            AND NOT EXISTS (SELECT 1 FROM foundation.consent_records r2 WHERE r2.supersedes_id = cc_cr.id)
                            AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'CONSENT' AND u.scope_id = cc_cr.id)
                          )
                        )
                   ) AS uploader_cross_ok`,
          [reqRow.intent_binding_id]);

          if (bindCheck?.binding_ok) {
            if (reqRow.origin_identity_id === reqRow.intent_identity_id) {
              authorityOk = true;
            } else if (bindCheck.uploader_cross_ok && reqRow.origin_identity_id && reqRow.origin_binding_id && reqRow.origin_endpoint_id) {
              // Step 8: history_group_memberships / history_groups / identity_visibility_settings FOR SHARE.
              const readerGroup = await loadGroupComposition(client, reqRow.intent_identity_id);
              const inSameGroup = readerGroup !== null
                && readerGroup.members.some((m) => m.identityId === reqRow.origin_identity_id);
              if (inSameGroup) {
                const ownerBasis = await evaluateOwnerGroupBasis(
                  client,
                  reqRow.origin_binding_id,
                  reqRow.origin_endpoint_id,
                  reqRow.origin_identity_id,
                );
                const { settings } = await loadVisibilitySettings(client, ports.gate, reqRow.origin_identity_id);
                authorityOk = ownerBasis.allowed && settings.manageAllowed;
              }
            }
          }
        }
      }

      // Step 9: lock client_file_intents FOR UPDATE & client_intake_draft FOR SHARE LAST.
      const { rows: [intentRow] } = await client.query<LockedIntentRow>(`
        SELECT id, draft_id, request_id, owner_identity_id, owner_endpoint_id,
               owner_binding_id, owner_consent_id, state,
               (expires_at <= clock_timestamp()) AS expired
          FROM foundation.client_file_intents
         WHERE id = $1::uuid
         FOR UPDATE`,
      [intentId]);
      if (!intentRow || intentRow.state !== 'QUARANTINED') {
        return deny('CONFLICT');
      }
      lockedIntent = intentRow;

      actualTargetRequestId = lockedIntent.request_id;
      if (actualTargetRequestId === null && lockedIntent.draft_id !== null) {
        const { rows: [draft] } = await client.query<{
          state: string;
          consumed_by_request_id: string | null;
          selected: boolean;
        }>(`
          SELECT state, consumed_by_request_id,
                 ($2::uuid = ANY(coalesce(selected_intent_ids, ARRAY[]::uuid[]))) AS selected
            FROM foundation.client_intake_draft
           WHERE id = $1::uuid
           FOR SHARE`,
        [lockedIntent.draft_id, lockedIntent.id]);
        if (draft && draft.state === 'CONSUMED' && draft.consumed_by_request_id !== null && draft.selected) {
          actualTargetRequestId = draft.consumed_by_request_id;
        }
      }

      if (!lockedIntent.expired && sanitizedResult?.kind === 'SANITIZED' && actualTargetRequestId !== preTargetRequestId && attempt === 0) {
        await client.query('ROLLBACK TO SAVEPOINT p07_pub_lock');
        preTargetRequestId = actualTargetRequestId;
        originHint = await peekOrigin(preTargetRequestId);
        continue;
      }

      await client.query('RELEASE SAVEPOINT p07_pub_lock');
      break;
    }

    if (!lockedIntent) {
      return deny('CONFLICT');
    }

    if (lockedIntent.expired) {
      await client.query(`
        UPDATE foundation.client_file_intents
           SET state = 'EXPIRED', closed_at = clock_timestamp()
         WHERE id = $1::uuid`,
      [lockedIntent.id]);
      await client.query('COMMIT');
      return { state: 'EXPIRED', fileId: null, attachedRequestId: null };
    }

    if (!sanitizedResult) {
      return deny('CONFLICT');
    }

    if (sanitizedResult.kind === 'REJECTED') {
      await client.query(`
        UPDATE foundation.client_file_intents
           SET state = 'REJECTED', reject_reason = $2, closed_at = clock_timestamp()
         WHERE id = $1::uuid`,
      [lockedIntent.id, sanitizedResult.reason.slice(0, 64)]);
      await client.query('COMMIT');
      return { state: 'REJECTED', fileId: null, attachedRequestId: null };
    }

    if (!sanitizedSealedMeta) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    // Advance state QUARANTINED -> SANITIZING -> READY.
    await client.query(`UPDATE foundation.client_file_intents SET state = 'SANITIZING' WHERE id = $1::uuid`, [lockedIntent.id]);
    await client.query(`
      INSERT INTO foundation.client_file_sanitized
        (id, intent_id, quarantine_id, attempt_id, storage_bucket, object_key,
         verified_mime, byte_size, sha256, width, height, key_id, nonce, aad_context, state)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
              $7, $8, $9, $10, $11, $12, $13, $14, 'READY')`,
    [
      sanitizedId,
      lockedIntent.id,
      attemptRow.quarantine_id,
      attemptRow.id,
      ports.sanitizedBucket,
      sanitizedKey,
      sanitizedResult.output.mime,
      sanitizedResult.output.bytes.byteLength,
      sanitizedSha256,
      sanitizedResult.output.width,
      sanitizedResult.output.height,
      sanitizedSealedMeta.keyId,
      sanitizedSealedMeta.nonce,
      sanitizedSealedMeta.aadContext,
    ]);
    await client.query(`UPDATE foundation.client_file_quarantine_objects SET state = 'RELEASED' WHERE id = $1::uuid`, [attemptRow.quarantine_id]);
    await client.query(`UPDATE foundation.client_file_intents SET state = 'READY' WHERE id = $1::uuid`, [lockedIntent.id]);
    await client.query(`
      INSERT INTO foundation.client_file_publications
        (file_id, intent_id, sanitized_id, owner_identity_id, owner_consent_id, mime, byte_size, sha256)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, $8)`,
    [
      fileId,
      lockedIntent.id,
      sanitizedId,
      lockedIntent.owner_identity_id,
      lockedIntent.owner_consent_id,
      sanitizedResult.output.mime,
      sanitizedResult.output.bytes.byteLength,
      sanitizedSha256,
    ]);

    let attachedRequestId: string | null = null;
    if (actualTargetRequestId !== null && authorityOk) {
      await client.query(`
        INSERT INTO foundation.request_client_files
          (request_id, file_id, intent_id, attached_by_identity_id, attached_by_endpoint_id, state)
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'LIVE')
        ON CONFLICT DO NOTHING`,
      [actualTargetRequestId, fileId, lockedIntent.id, lockedIntent.owner_identity_id, lockedIntent.owner_endpoint_id]);
      attachedRequestId = actualTargetRequestId;
    }

    await client.query('COMMIT');
    publishedSanitizedRow = true;
    return { state: 'READY', fileId, attachedRequestId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    if (sanitizedKey !== null && !publishedSanitizedRow) {
      await ports.storage.deleteObject(ports.sanitizedBucket, sanitizedKey).catch(() => undefined);
    }
  }
}
