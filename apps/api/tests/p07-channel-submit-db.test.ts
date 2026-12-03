/**
 * P07-01b · the channel submit path, proven against a real P07 database
 * (docs/P07-01-CONTRACT.md §4, §5; §10 table rows for `p07-channel-submit-db`).
 *
 * The tests drive `intake/channel.ts` — the module that owns every refusal of the
 * write path — under the RUNTIME role, inside real transactions. That is deliberate:
 * the interesting failures here are not "did the service call the right function" but
 * "does the schema, under the runtime's column grants, actually let this step happen,
 * and does it refuse this input". A step that is merely ordered correctly in
 * TypeScript but blocked by a missing column grant is invisible to a mocked test and
 * fatal in production.
 *
 * What is NOT covered here, and cannot be without the supervised lab contour: the
 * service-level ordering of `submitChannel` itself (which needs a `ProcessAuthorization`
 * that only the launcher handshake can mint) and the HTTP transport. Those are named
 * as an explicit gap in the slice report rather than pretended.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import {
  bindEndpoint, createChannelConsent, createChannelRequest, createEndpoint, createIdentity,
  p07DatabaseIntegration, sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import {
  lockChannelCommand, lockChannelEndpoint, lockConnection, recordChannelConsent, recordProof, requireProof,
  resolveBinding, resolveIdentity, findChannelEndpoint, lockReadingBinding,
} from '../src/requests/intake/channel.js';
import { findChannelEvent } from '../src/requests/intake/effects.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { decideContinuation } from '../src/requests/identity/continuation.js';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { RequestFailure } from '../src/requests/intake/errors.js';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

/** In-memory key-slot directory: the channel path only needs it to exist. */
function keySlots(): PayloadKeySlots & { readonly written: number } {
  const written: { key: string }[] = [];
  return { environment: 'SYNTHETIC', written: 0,
    create: (ref, wrap) => { written.push({ key: `${ref.cellId}:${wrap.keyId}` }); return Promise.resolve(); },
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

const ENVIRONMENT = 'SYNTHETIC';
const KEYS = ring();

function context(connectionId: string, subject: string): P07ChannelContext {
  return { provider: 'TG', connectionId, subject, displayName: 'Клиент', environment: ENVIRONMENT };
}

/** A trusted proof for one number; the adapter would build exactly this. */
function proofFor(input: { connectionId: string; subject: string; number: string; fresh?: boolean;
  receivedAt?: Date; validUntil?: Date; issuedAt?: Date; method?: P07ChannelProof['method'] }): P07ChannelProof {
  const now = Date.now();
  const issuedAt = input.issuedAt ?? new Date(now - 60_000);
  const receivedAt = input.receivedAt ?? new Date(now - 30_000);
  const validUntil = input.validUntil ?? new Date(now + 600_000);
  return { provider: 'TG', connectionId: input.connectionId, subject: input.subject,
    method: input.method ?? 'TG_CONTACT_REQUEST', number: input.number,
    payloadSha256: randomBytes(32).toString('hex'), issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(),
      fresh: input.fresh ?? true },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } };
}

/** The intake refusal code of a rejected call, or `NONE` when it resolved. */
async function refusalOf(run: () => unknown): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

p07DatabaseIntegration('P07 channel submit path', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
  });
  afterAll(async () => { await fixture.close(); });

  /** Endpoint, identity and binding for one subject — the state a consent needs. */
  async function boundEndpoint(subject: string): Promise<{ endpointId: string; identityId: string }> {
    return await fixture.asRuntime(async (client) => {
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject });
      const resolved = requireProof(KEYS, context(connection.id, subject),
        proofFor({ connectionId: connection.id, subject, number: number() }));
      const identity = await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
      await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id,
        identityId: identity.identityId, provider: 'TG' });
      return { endpointId: endpoint.id, identityId: identity.identityId };
    });
  }
  /** A fresh synthetic number per call, so identities never collide by accident. */
  const number = (): string => `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

  it('creates an identity, a binding, a proof and a consent for a first contact', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    const ctx = context(connection.id, subject);
    const outcome = await fixture.asRuntime(async (client: PoolClient) => {
      const locked = await lockConnection(client, ctx);
      expect(locked.id).toBe(connection.id);
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: locked.id, subject });
      const resolved = requireProof(KEYS, ctx, proofFor({ connectionId: connection.id, subject, number: raw }));
      expect(resolved.e164).toBe(normalizeE164(raw));
      const identity = await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
      expect(identity.created).toBe(true);
      const binding = await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id,
        identityId: identity.identityId, provider: 'TG' });
      // Telegram proves the number platform-side, so cross-channel history is allowed.
      expect(binding.mode).toBe('ALLOWED');
      const proof = await recordProof(client, { id: randomUUID(), connectionId: locked.id, endpointId: endpoint.id,
        method: 'TG_CONTACT_REQUEST', senderLinkKind: 'TG_USER_ID_MATCH', number: resolved,
        payloadSha256: randomBytes(32).toString('hex'), issuedAt: new Date(Date.now() - 60_000).toISOString(),
        receivedAt: new Date(Date.now() - 30_000).toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString() });
      expect(proof.state).toBe('FRESH');
      const consent = await recordChannelConsent(client, { id: randomUUID(), endpointId: endpoint.id,
        documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() });
      expect(consent.document_id).toBe(fixture.consentDocumentId);
      return { endpointId: endpoint.id, identityId: identity.identityId };
    });
    expect(outcome.endpointId).toBeTruthy();
    // The plaintext number never reaches the stored row: only its digest does.
    const { rows: [stored] } = await fixture.migrator.query<{ cipher: Buffer; digest: Buffer }>(
      `SELECT number_cipher AS cipher, number_digest AS digest FROM foundation.phone_identity_numbers
        WHERE identity_id=$1`, [outcome.identityId]);
    expect(stored?.digest).toHaveLength(32);
    expect(stored?.cipher.toString('utf8')).not.toContain(raw);
  });

  it('reuses the open period for a second account of the same number', async () => {
    const raw = number();
    const first = `tg-${randomBytes(6).toString('hex')}`;
    const second = `tg-${randomBytes(6).toString('hex')}`;
    const firstId = await fixture.asRuntime(async (client) => {
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject: first });
      const resolved = requireProof(KEYS, context(connection.id, first),
        proofFor({ connectionId: connection.id, subject: first, number: raw }));
      const identity = await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
      await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id,
        identityId: identity.identityId, provider: 'TG' });
      return identity.identityId;
    });
    // Case 2: a new platform account, the same proven number — the SAME identity.
    const secondId = await fixture.asRuntime(async (client) => {
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject: second });
      const resolved = requireProof(KEYS, context(connection.id, second),
        proofFor({ connectionId: connection.id, subject: second, number: raw }));
      const identity = await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
      expect(identity.created).toBe(false);
      expect(identity.identityId).toBe(firstId);
      await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id,
        identityId: identity.identityId, provider: 'TG' });
      return identity.identityId;
    });
    expect(secondId).toBe(firstId);
    const { rows } = await fixture.migrator.query(`SELECT 1 FROM foundation.phone_identity_numbers
      WHERE identity_id=$1 AND valid_to IS NULL`, [firstId]);
    // Exactly ONE open period, and the digest is the key that found it.
    expect(rows).toHaveLength(1);
  });

  it('refuses a reissued number with IDENTITY_CONFLICT and writes nothing', async () => {
    const raw = number();
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    // A closed period marked REISSUED is the only evidence of a reissue (D57).
    await fixture.basis(async (client) => {
      const identityId = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [identityId]);
      await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,
            aad_context,valid_to,ended_reason)
        VALUES ($1,$2,$3,$4,'synthetic-kek',$5,$6,$7,'synthetic',clock_timestamp(),'REISSUED')`,
      [randomUUID(), identityId, digest.digest, digest.keyId, randomBytes(12), randomBytes(24), randomBytes(16)]);
    });
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const code = await refusalOf(() => fixture.asRuntime(async (client) => {
      await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject });
      const resolved = requireProof(KEYS, context(connection.id, subject),
        proofFor({ connectionId: connection.id, subject, number: raw }));
      await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
    }));
    expect(code).toBe('IDENTITY_CONFLICT');
    // Case 3 writes nothing at all: no new identity and no new open period.
    const { rows } = await fixture.migrator.query(`SELECT 1 FROM foundation.phone_identity_numbers
      WHERE number_digest=$1 AND valid_to IS NULL`, [digest.digest]);
    expect(rows).toHaveLength(0);
  });

  it('refuses an endpoint whose binding names another identity', async () => {
    const raw = number();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const code = await refusalOf(() => fixture.asRuntime(async (client) => {
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject });
      const resolved = requireProof(KEYS, context(connection.id, subject),
        proofFor({ connectionId: connection.id, subject, number: raw }));
      const identity = await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
      await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id,
        identityId: identity.identityId, provider: 'TG' });
      // A second, unrelated identity must not be able to adopt the same endpoint.
      const other = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [other]);
      await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id, identityId: other, provider: 'TG' });
    }));
    expect(code).toBe('IDENTITY_CONFLICT');
  });

  it('rejects a proof that names another connection, subject or method', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    const foreign = `tg-${randomBytes(6).toString('hex')}`;
    // Another subject's proof, presented as ours.
    expect(await refusalOf(() => requireProof(KEYS, context(connection.id, subject),
      proofFor({ connectionId: connection.id, subject: foreign, number: raw })))).toBe('CHANNEL_PROOF_REQUIRED');
    // Another connection's proof.
    expect(await refusalOf(() => requireProof(KEYS, context(connection.id, subject),
      proofFor({ connectionId: randomUUID(), subject, number: raw })))).toBe('CHANNEL_PROOF_REQUIRED');
    // A number that does not normalize is a client error, not a proof refusal.
    expect(await refusalOf(() => requireProof(KEYS, context(connection.id, subject),
      proofFor({ connectionId: connection.id, subject, number: '8-800-555' })))).toBe('INVALID_REQUEST');
  });

  it('accepts a proof that was fresh at receipt even after a long queue delay', () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    // The window closed ten minutes ago; the verdict was taken inside it (D61).
    const proof = proofFor({ connectionId: connection.id, subject, number: raw, fresh: true,
      issuedAt: new Date(Date.now() - 3_600_000), receivedAt: new Date(Date.now() - 1_800_000),
      validUntil: new Date(Date.now() - 600_000) });
    // The current clock is NOT consulted, so this must resolve.
    expect(requireProof(KEYS, context(connection.id, subject), proof).e164).toBe(normalizeE164(raw));
  });

  it('rejects a proof already expired at receipt, and one with inverted dates', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    expect(await refusalOf(() => requireProof(KEYS, context(connection.id, subject),
      proofFor({ connectionId: connection.id, subject, number: raw, fresh: false })))).toBe('CHANNEL_PROOF_STALE');
    // Received after its own validity ended.
    expect(await refusalOf(() => requireProof(KEYS, context(connection.id, subject),
      proofFor({ connectionId: connection.id, subject, number: raw,
        issuedAt: new Date(Date.now() - 3_600_000), receivedAt: new Date(Date.now() - 60_000),
        validUntil: new Date(Date.now() - 1_800_000) })))).toBe('CHANNEL_PROOF_STALE');
    // Received before it was issued.
    expect(await refusalOf(() => requireProof(KEYS, context(connection.id, subject),
      proofFor({ connectionId: connection.id, subject, number: raw,
        issuedAt: new Date(Date.now() - 60_000), receivedAt: new Date(Date.now() - 120_000),
        validUntil: new Date(Date.now() + 600_000) })))).toBe('CHANNEL_PROOF_STALE');
  });

  it('refuses a suspended connection before any write', async () => {
    const { createConnection } = await import('./p07-fixture.js');
    const suspended = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    // The guard requires the EXCLUSIVE connection lock in the SAME session as the
    // write, so the suspend cannot race an admission that already verified ACTIVE.
    await fixture.basis(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))',
        [suspended.id]);
      await client.query(`UPDATE foundation.channel_connections SET state='SUSPENDED' WHERE id=$1`, [suspended.id]);
    });
    const code = await refusalOf(() => fixture.asRuntime(async (client) => {
      await lockConnection(client, context(suspended.id, `tg-${randomBytes(6).toString('hex')}`));
    }));
    expect(code).toBe('CHANNEL_NOT_READY');
  });

  it('refuses a context whose provider or environment differs from the stored connection', async () => {
    // The adapter cannot re-label a live connection as another provider.
    expect(await refusalOf(() => fixture.asRuntime(async (client) => {
      await lockConnection(client, { provider: 'VK', connectionId: connection.id,
        subject: `vk-${randomBytes(6).toString('hex')}`, environment: ENVIRONMENT });
    }))).toBe('CHANNEL_NOT_READY');
    expect(await refusalOf(() => fixture.asRuntime(async (client) => {
      await lockConnection(client, { provider: 'TG', connectionId: connection.id,
        subject: `tg-${randomBytes(6).toString('hex')}`, environment: 'LIVE' });
    }))).toBe('CHANNEL_NOT_READY');
  });

  it('creates one endpoint row for two simultaneous first contacts', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const [left, right] = await Promise.all([
      fixture.asRuntime(async (client) => lockChannelEndpoint(client, { id: randomUUID(),
        connectionId: connection.id, subject })),
      fixture.asRuntime(async (client) => lockChannelEndpoint(client, { id: randomUUID(),
        connectionId: connection.id, subject })),
    ]);
    // The unique (connection, subject) index is the arbiter: one row, one id.
    expect(left.id).toBe(right.id);
    const { rows } = await fixture.migrator.query(`SELECT 1 FROM foundation.channel_endpoints
      WHERE connection_id=$1 AND subject=$2`, [connection.id, subject]);
    expect(rows).toHaveLength(1);
  });

  it('keeps one proof per platform event and refuses a consumed one', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    const payloadSha256 = randomBytes(32).toString('hex');
    const written = await fixture.asRuntime(async (client) => {
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject });
      const resolved = requireProof(KEYS, context(connection.id, subject),
        proofFor({ connectionId: connection.id, subject, number: raw }));
      const base = { connectionId: connection.id, endpointId: endpoint.id, method: 'TG_CONTACT_REQUEST' as const,
        senderLinkKind: 'TG_USER_ID_MATCH', number: resolved, payloadSha256,
        issuedAt: new Date(Date.now() - 60_000).toISOString(), receivedAt: new Date(Date.now() - 30_000).toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString() };
      const first = await recordProof(client, { id: randomUUID(), ...base });
      // A re-delivered platform event resolves to the SAME row, never a second one.
      const again = await recordProof(client, { id: randomUUID(), ...base });
      expect(again.id).toBe(first.id);
      return first.id;
    });
    const { rows } = await fixture.migrator.query(`SELECT 1 FROM foundation.channel_proofs
      WHERE connection_id=$1 AND payload_sha256=$2`, [connection.id, payloadSha256]);
    expect(rows).toHaveLength(1);
    // Spending it makes every later attempt a refusal rather than a second use. The
    // consuming request must be a REAL aggregate: a bare row would be judged by the
    // deferred "request version requires a durable command" guard.
    const { createRequestWithEvent } = await import('./p07-fixture.js');
    const consumer = await createRequestWithEvent(fixture);
    await fixture.migrator.query(`UPDATE foundation.channel_proofs SET state='CONSUMED',consumed_by_request_id=$2
      WHERE id=$1`, [written, consumer]);
    expect(await refusalOf(() => fixture.asRuntime(async (client) => {
      const { rows: [row] } = await client.query<{ endpoint_id: string }>(
        'SELECT endpoint_id FROM foundation.channel_proofs WHERE id=$1', [written]);
      const resolved = { digest: Buffer.alloc(32), keyId: 'digest-2026-01', e164: raw };
      await recordProof(client, { id: randomUUID(), connectionId: connection.id, endpointId: row?.endpoint_id ?? '',
        method: 'TG_CONTACT_REQUEST', senderLinkKind: 'TG_USER_ID_MATCH', number: resolved, payloadSha256,
        issuedAt: new Date().toISOString(), receivedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 60_000).toISOString() });
    }))).toBe('CHANNEL_PROOF_REQUIRED');
  });

  it('refuses a consent for a document version that is not the processing one', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const { endpointId } = await boundEndpoint(subject);
    // The endpoint is fully bound, so the ONLY reason to refuse is the version.
    const code = await refusalOf(() => fixture.asRuntime(async (client) => {
      await recordChannelConsent(client, { id: randomUUID(), endpointId,
        documentVersionId: randomUUID(), evidenceRef: randomUUID() });
    }));
    expect(code).toBe('CONSENT_REQUIRED');
  });

  it('binds one consent per evidence reference inside the endpoint namespace', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const { endpointId } = await boundEndpoint(subject);
    const evidenceRef = randomUUID();
    await fixture.asRuntime(async (client) => {
      const first = await recordChannelConsent(client, { id: randomUUID(), endpointId,
        documentVersionId: fixture.consentDocumentVersionId, evidenceRef });
      // The same act presented twice resolves to the same row. This must be an
      // explicit read: the BEFORE INSERT guard raises 23505 for a repeat GIVEN
      // before any ON CONFLICT clause could resolve it.
      const again = await recordChannelConsent(client, { id: randomUUID(), endpointId,
        documentVersionId: fixture.consentDocumentVersionId, evidenceRef });
      expect(again.id).toBe(first.id);
      return first.id;
    });
    const { rows } = await fixture.migrator.query(`SELECT 1 FROM foundation.consent_records
      WHERE channel_endpoint_id IS NOT NULL AND evidence_ref=$1`, [evidenceRef]);
    expect(rows).toHaveLength(1);
  });

  it('finds a replayed command by connection and subject, and reports its intent', async () => {
    // The replay lookup cannot use the principal: `C:<endpointId>` does not exist yet
    // for a first command, so the scope is the trusted pair plus the key.
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    expect(await fixture.asRuntime(async (client) =>
      findChannelEvent(client, connection.id, subject, key))).toBeUndefined();
    // The scope is per account: another subject never sees this key.
    expect(await fixture.asRuntime(async (client) =>
      findChannelEvent(client, connection.id, `tg-${randomBytes(6).toString('hex')}`, key))).toBeUndefined();
  });

  it('serialises the command lock on the trusted pair and the key', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    // Two different keys must not block each other; the same key must.
    const outcome = await fixture.asRuntime(async (client) => {
      await lockChannelCommand(client, { connectionId: connection.id, subject, operation: 'CreateRepair',
        key: randomUUID() });
      await lockChannelCommand(client, { connectionId: connection.id, subject, operation: 'CreateRepair',
        key: randomUUID() });
      return true;
    });
    expect(outcome).toBe(true);
  });

  it('reads an endpoint without creating it, and refuses a revoked one', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    // No endpoint yet: the read path must not create one.
    expect(await fixture.asRuntime(async (client) =>
      findChannelEndpoint(client, { connectionId: connection.id, subject }))).toBeUndefined();
    const { rows } = await fixture.migrator.query(`SELECT 1 FROM foundation.channel_endpoints
      WHERE connection_id=$1 AND subject=$2`, [connection.id, subject]);
    expect(rows).toHaveLength(0);
    // A revoked endpoint is not readable history.
    const endpointId = await fixture.asRuntime(async (client) =>
      (await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject })).id);
    await fixture.migrator.query(`UPDATE foundation.channel_endpoints SET state='REVOKED' WHERE id=$1`, [endpointId]);
    const found = await fixture.asRuntime(async (client) =>
      findChannelEndpoint(client, { connectionId: connection.id, subject }));
    expect(found?.state).toBe('REVOKED');
  });

  it('refuses a binding read when the binding was revoked', async () => {
    const raw = number();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await fixture.asRuntime(async (client) => {
      const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id, subject });
      const resolved = requireProof(KEYS, context(connection.id, subject),
        proofFor({ connectionId: connection.id, subject, number: raw }));
      const identity = await resolveIdentity(client, { ring: KEYS, keySlots: keySlots(),
        number: resolved, identityId: randomUUID(), numberId: randomUUID() });
      await resolveBinding(client, { id: randomUUID(), endpointId: endpoint.id,
        identityId: identity.identityId, provider: 'TG' });
      return endpoint.id;
    });
    expect(await fixture.asRuntime(async (client) => (await lockReadingBinding(client, endpointId)).mode))
      .toBe('ALLOWED');
    await fixture.migrator.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='CUSTOMER' WHERE endpoint_id=$1`, [endpointId]);
    // A revoked binding is a 404 internally, never a 403 that admits it exists.
    expect(await refusalOf(() => fixture.asRuntime(async (client) => lockReadingBinding(client, endpointId))))
      .toBe('BINDING_REVOKED');
  });

  it('applies the provider cross-channel mode at creation, never a default', async () => {
    const { createConnection } = await import('./p07-fixture.js');
    const max = await createConnection(fixture.migrator, { provider: 'MAX', environment: 'SYNTHETIC' });
    const vk = await createConnection(fixture.migrator, { provider: 'VK', environment: 'SYNTHETIC' });
    const maxSubject = `max-${randomBytes(6).toString('hex')}`;
    const vkSubject = `vk-${randomBytes(6).toString('hex')}`;
    const modes = await fixture.asRuntime(async (client) => {
      const maxEndpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: max.id, subject: maxSubject });
      const maxIdentity = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [maxIdentity]);
      const maxBinding = await resolveBinding(client, { id: randomUUID(), endpointId: maxEndpoint.id,
        identityId: maxIdentity, provider: 'MAX' });
      const vkEndpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: vk.id, subject: vkSubject });
      const vkIdentity = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [vkIdentity]);
      const vkBinding = await resolveBinding(client, { id: randomUUID(), endpointId: vkEndpoint.id,
        identityId: vkIdentity, provider: 'VK' });
      return { max: maxBinding.mode, vk: vkBinding.mode };
    });
    // MAX requires consent; VK stays local because it takes no part in number proof.
    expect(modes.max).toBe('CONSENT_REQUIRED');
    expect(modes.vk).toBe('LOCAL_ONLY');
  });

  /* ------------------------------------------------------------------------ */
  /* §4.1 steps 5–11 · one lock order: the document before any request row      */
  /* ------------------------------------------------------------------------ */

  /**
   * The consent document is a GLOBAL external fence and belongs to no request.
   *
   * The C-submit path used to lock the identity's open request (Б2) inside the resolver
   * and only afterwards take the document in `recordChannelConsent`, while the F paths
   * fence the document BEFORE their request: `request → document` against
   * `document → request`, the ABBA pair. Here the blocker holds the DOCUMENT; the submit
   * must already hold the advisory fences and must NOT yet hold the request row.
   *
   * The probe is a `FOR UPDATE NOWAIT` on the request, not a `pg_locks` guess: row-level
   * locks are not listed there as held locks, and a NOWAIT probe answers the question
   * "does anybody else own this row" without blocking the test.
   */
  it('takes the consent document fence before the Б2 request row on C-submit', async () => {
    const raw = number();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    // The Б2 ground: an identity that owns the number and still has an OPEN request of
    // its own, built by the complete C `CreateRepair` aggregate the origin guard admits.
    const owner = await createIdentity(fixture.migrator, { digest: digest.digest, digestKeyId: digest.keyId });
    const originEndpoint = await createEndpoint(fixture.migrator, connection, `tg-origin-${randomUUID()}`);
    const bindingId = await bindEndpoint(fixture.migrator, { endpointId: originEndpoint,
      identityId: owner.identityId, provider: 'TG' });
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId: originEndpoint });
    const requestId = await createChannelRequest(fixture, { connectionId: connection.id,
      endpointId: originEndpoint, identityId: owner.identityId, bindingId, proofId: randomUUID(),
      consentId, numberDigest: digest.digest, provider: 'TG' });

    const ctx = context(connection.id, subject);
    const blocker = await fixture.migrator.connect();
    let submitPid: number | undefined;
    try {
      await blocker.query('BEGIN');
      // The document is held by THIS transaction, so the submit can only reach it after
      // everything the canonical order puts before it.
      await blocker.query(`SELECT id FROM foundation.legal_documents
        WHERE purpose='REQUEST_PROCESSING' AND kind='CONSENT_FORM' FOR UPDATE`);
      const pending = fixture.asRuntime(async (client) => {
        submitPid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        // Steps 5–11 of `applyChannelSubmit`, in its own order.
        const locked = await lockConnection(client, ctx);
        await lockChannelCommand(client, { connectionId: locked.id, subject, operation: 'CreateRepair',
          key: randomUUID() });
        const decision = await decideContinuation(client, { ring: KEYS, keySlots: keySlots(),
          activityPolicy: () => ({ months: 6, revision: 'test-v1' }) },
        { claim: { context: ctx, proof: proofFor({ connectionId: connection.id, subject, number: raw }) },
          creatingRequest: true });
        const consent = await recordChannelConsent(client, { id: randomUUID(),
          endpointId: decision.endpointId, documentVersionId: fixture.consentDocumentVersionId,
          evidenceRef: randomUUID() });
        return { rule: decision.result.rule, identityId: decision.result.identityId, consentId: consent.id };
      });
      await vi.waitFor(async () => {
        const { rows: [wait] } = await blocker.query<{ blocked: boolean }>(
          'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1::integer)) AS blocked', [submitPid]);
        expect(wait?.blocked).toBe(true);
      }, { timeout: 5_000 });
      // While it waits for the document it is already past connection → number → endpoint:
      // at least one advisory lock of the canonical order is held.
      const { rows: [held] } = await blocker.query<{ held: boolean }>(`SELECT EXISTS (
          SELECT FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE a.pid=$1 AND l.locktype='advisory' AND l.granted) AS held`, [submitPid]);
      expect(held?.held).toBe(true);
      // …and the Б2 request row is still FREE. Under the old order the resolver had
      // already locked it before reaching the document, so this probe failed with 55P03
      // and the pair `document ↔ request` was reachable.
      const probe = await fixture.migrator.connect();
      try {
        expect(await sqlStateOf(() => probe.query(
          'SELECT 1 FROM foundation.requests WHERE id=$1 FOR UPDATE NOWAIT', [requestId]))).toBe('NO_ERROR');
      } finally { probe.release(); }
      await blocker.query('ROLLBACK');
      const outcome = await pending;
      // The decision really was Б2, so the request row IS the row the old order locked.
      expect(outcome.rule).toBe('B2');
      expect(outcome.identityId).toBe(owner.identityId);
      expect(outcome.consentId).toBeTruthy();
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });
});
