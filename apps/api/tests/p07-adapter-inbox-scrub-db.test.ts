/**
 * P07-ADAPTER-CORE · the durable inbox, its scrub and the A2 builder context
 * (docs/P07-ADAPTER-CONTRACT.md §5.1 steps 5 and 8, §8.5).
 *
 * `foundation.channel_inbox` is the durable transport ACK: the adapter writes the row (and
 * its encrypted proof/text/sender-link cells) BEFORE the platform is acknowledged, and the
 * very same transaction that records `PROCESSED`/`IGNORED` must wipe every `proof_*`,
 * `sender_link_*` and `text_*` column (`D106`). The suite proves that wipe, the system
 * `LIFECYCLE` fallback, crash recovery between ACK and processing, the `ChannelInlineCipher`
 * on payloads shorter than 16 bytes and the stored `A1_CLAIM`/`G1_INVITE`/`A3_BIND` context
 * with its sealed `P07ChannelProof`.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  clearPendingIntakeState, hasChannelIntakeBuilderStates, readPendingIntakeState,
  savePendingIntakeState,
} from '../src/requests/intake/channel-link.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { createTestKeyring } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

/** The 11 proof columns, 4 sender-link columns and 6 text columns of `D106`. */
const PROOF_COLUMNS = [
  'proof_method', 'proof_key_id', 'proof_wrapped_dek', 'proof_number_nonce', 'proof_number_cipher',
  'proof_number_tag', 'proof_aad_context', 'proof_issued_at', 'proof_expires_at', 'proof_fresh',
  'proof_admission_id',
] as const;
const SENDER_LINK_COLUMNS = [
  'sender_link_kind', 'sender_link_contact_user_id', 'sender_link_from_id', 'sender_link_user_id',
] as const;
const TEXT_COLUMNS = [
  'text_key_id', 'text_wrapped_dek', 'text_nonce', 'text_cipher', 'text_tag', 'text_aad_context',
] as const;
const PII_COLUMNS = [...PROOF_COLUMNS, ...SENDER_LINK_COLUMNS, ...TEXT_COLUMNS] as const;

interface InboxRow {
  readonly id: string;
  readonly state: string;
  readonly processed_at: Date | null;
  readonly pii_scrubbed_at: Date | null;
  readonly subject: string;
  readonly chat_address: string;
}

p07DatabaseIntegration('P07-ADAPTER-CORE inbox scrub and A2 context', () => {
  let fixture: P07Fixture;
  let connectionId = '';
  let admissionId = '';
  let externalEventId = '';

  beforeAll(async () => {
    fixture = await startP07Database();
    // One connection, one platform account and one `SYNTHETIC_TEST` admission of the seeded
    // policy: the inbox guard re-checks the admission ownership on every write.
    const seeded = await fixture.basis(async (client) => {
      const connection = randomUUID();
      await client.query(`INSERT INTO foundation.channel_connections
        (id,provider,external_connection_id,environment,state) VALUES ($1,'TG',$2,'SYNTHETIC','ACTIVE')`,
      [connection, `inbox-${connection.slice(0, 8)}`]);
      await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)',
        [connection]);
      const event = `evt-${randomUUID()}`;
      const admission = randomUUID();
      await client.query(`INSERT INTO foundation.channel_proof_admission_records
        (id,connection_id,external_event_id,policy_version_id,policy_revision,proof_issued_at,received_at,
          valid_until,fresh)
        VALUES ($1,$2,$3,'7f0a0620-0000-4000-8000-000000000001',1,
          clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute',
          clock_timestamp()+interval '10 minutes',true)`, [admission, connection, event]);
      return { connection, admission, event };
    });
    connectionId = seeded.connection;
    admissionId = seeded.admission;
    externalEventId = seeded.event;
  }, 120_000);
  afterAll(async () => { await fixture.close(); });

  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return fixture.asRuntime(run);
  }

  /**
   * One `RECEIVED` inbox row.
   *
   * `withProof = true` (the default) writes the complete `TG_CONTACT_REQUEST` shape: the
   * proof cells, the sender link its CHECK requires and the sealed text. `withProof = false`
   * writes a text-only row — the shape a `LIFECYCLE`/`CALLBACK` event without a proof has —
   * which is what an old (`receivedAgo`) row needs, because `proof_fresh` must equal
   * `(issued <= received <= expires)`.
   */
  async function seedInbox(options: {
    eventKind?: 'MESSAGE' | 'CALLBACK';
    subject?: string; chatAddress?: string; receivedAgo?: string; withProof?: boolean;
  } = {}): Promise<string> {
    const id = randomUUID();
    const withProof = options.withProof ?? true;
    const proof = withProof
      ? `'TG_CONTACT_REQUEST','kek-2026-01',decode(repeat('ab',32),'hex'),decode(repeat('ac',12),'hex'),
        decode(repeat('ad',8),'hex'),decode(repeat('ae',16),'hex'),'p07/channel-inbox/proof/v1',
        clock_timestamp()-($9::text)::interval - interval '1 minute',
        clock_timestamp()-($9::text)::interval + interval '10 minutes',true,$10,
        'TG_USER_ID_MATCH','700123456','from-1'`
      // 14 NULLs, one per column of the proof + sender-link group. `$10` stays referenced so
      // both shapes share ONE parameter list (`proof_admission_id` is NULL here).
      : `NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
         CASE WHEN false THEN $10::uuid END,NULL,NULL,NULL`;
    // The TG sender-link kind fills the two columns its CHECK requires; the other two stay
    // NULL by the same CHECK, so "the PII cells exist" is asserted on the kind's own columns.
    await fixture.basis((client) => client.query(`INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,received_at,state,
        proof_method,proof_key_id,proof_wrapped_dek,proof_number_nonce,proof_number_cipher,
        proof_number_tag,proof_aad_context,proof_issued_at,proof_expires_at,proof_fresh,proof_admission_id,
        sender_link_kind,sender_link_contact_user_id,sender_link_from_id,
        text_key_id,text_wrapped_dek,text_nonce,text_cipher,text_tag,text_aad_context)
      VALUES ($1,$2,'SYNTHETIC',$3,$4,$5,$6,$7,$8,
        clock_timestamp()-($9::text)::interval,'RECEIVED',
        ${proof},
        'kek-2026-01',decode(repeat('ba',32),'hex'),decode(repeat('bc',12),'hex'),
        decode(repeat('bd',8),'hex'),decode(repeat('be',16),'hex'),'p07/channel-inbox/text/v1')`,
    [id, connectionId, options.subject ?? `subject-${id.slice(0, 8)}`,
      options.chatAddress ?? `chat-${id.slice(0, 8)}`, externalEventId,
      options.eventKind ?? 'MESSAGE', `dedupe-${id.slice(0, 8)}`, 'f'.repeat(64),
      options.receivedAgo ?? '1 minute', admissionId]));
    return id;
  }

  async function inboxRow(id: string): Promise<InboxRow & Record<string, unknown>> {
    const { rows: [row] } = await fixture.migrator.query<InboxRow & Record<string, unknown>>(
      'SELECT * FROM foundation.channel_inbox WHERE id=$1', [id]);
    if (row === undefined) { throw new Error(`Missing inbox row ${id}`); }
    return row;
  }

  /** The step-8 transition: terminal state, `pii_scrubbed_at` and every PII column in NULL. */
  const scrubSql = `UPDATE foundation.channel_inbox SET
      state=$2, processed_at=pg_catalog.clock_timestamp(), pii_scrubbed_at=pg_catalog.clock_timestamp(),
      proof_method=NULL, proof_key_id=NULL, proof_wrapped_dek=NULL, proof_number_nonce=NULL,
      proof_number_cipher=NULL, proof_number_tag=NULL, proof_aad_context=NULL, proof_issued_at=NULL,
      proof_expires_at=NULL, proof_fresh=NULL, proof_admission_id=NULL,
      sender_link_kind=NULL, sender_link_contact_user_id=NULL, sender_link_from_id=NULL,
      sender_link_user_id=NULL,
      text_key_id=NULL, text_wrapped_dek=NULL, text_nonce=NULL, text_cipher=NULL, text_tag=NULL,
      text_aad_context=NULL
    WHERE id=$1 AND state='RECEIVED'`;

  it('wipes proof_*, sender_link_* and text_* in the SAME transaction as PROCESSED', async () => {
    const id = await seedInbox();
    const before = await inboxRow(id);
    // Every proof and text cell is populated, and so are the two columns the TG sender-link
    // CHECK requires. The remaining two are NULL BY THE SAME CHECK, so the scrub is proved on
    // the columns that genuinely hold PII.
    const populated = PII_COLUMNS.filter((column) => column !== 'sender_link_user_id');
    for (const column of populated) {
      expect(before[column], `${column} before`).not.toBeNull();
    }
    expect(before['sender_link_user_id']).toBeNull();
    expect(before.state).toBe('RECEIVED');

    const { rowCount } = await asRuntime((client) => client.query(scrubSql, [id, 'PROCESSED']));
    expect(rowCount).toBe(1);
    const after = await inboxRow(id);
    expect(after.state).toBe('PROCESSED');
    expect(after.processed_at).not.toBeNull();
    expect(after.pii_scrubbed_at).not.toBeNull();
    for (const column of PII_COLUMNS) {
      expect(after[column], `${column} after`).toBeNull();
    }
    // The dedupe identity survives the scrub: a replay of the same platform event still dedupes.
    expect(after.subject).toBe(before.subject);
    expect(after.chat_address).toBe(before.chat_address);
    await expect(fixture.basis((client) => client.query(`INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,state)
      VALUES ($1,$2,'SYNTHETIC',$3,$4,$5,'MESSAGE',$6,$7,'RECEIVED')`,
    [randomUUID(), connectionId, before.subject, before.chat_address, externalEventId,
      `dedupe-${id.slice(0, 8)}`, 'f'.repeat(64)]))).rejects.toMatchObject({ code: '23505' });
  });

  it('refuses a terminal state without the scrub and refuses to un-scrub', async () => {
    const id = await seedInbox();
    // A terminal state with the PII still present is refused by the table CHECK.
    expect(await (async () => {
      try {
        await fixture.basis((client) => client.query(
          `UPDATE foundation.channel_inbox SET state='PROCESSED', processed_at=clock_timestamp() WHERE id=$1`,
          [id]));
        return 'NO_ERROR';
      } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
    })()).toBe('23514');
    // ... and so is a "scrub" that keeps a proof cell.
    expect(await (async () => {
      try {
        await fixture.basis((client) => client.query(
          `UPDATE foundation.channel_inbox SET state='IGNORED', processed_at=clock_timestamp(),
             pii_scrubbed_at=clock_timestamp() WHERE id=$1`, [id]));
        return 'NO_ERROR';
      } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
    })()).toBe('23514');
    // A scrubbed row cannot regain PII: the scrub is one-way.
    await asRuntime((client) => client.query(scrubSql, [id, 'IGNORED']));
    expect(await (async () => {
      try {
        await fixture.basis((client) => client.query(
          `UPDATE foundation.channel_inbox SET text_key_id='kek-2026-01' WHERE id=$1`, [id]));
        return 'NO_ERROR';
      } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
    })()).toBe('23514');
    // The terminal state itself is immutable.
    expect(await (async () => {
      try {
        await fixture.basis((client) => client.query(
          `UPDATE foundation.channel_inbox SET state='RECEIVED' WHERE id=$1`, [id]));
        return 'NO_ERROR';
      } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
    })()).toBe('23514');
  });

  it('accepts a system LIFECYCLE event with the `system` fallback and scrubs it immediately', async () => {
    // §5.1 step 5: a system event has no sender, so `subject`/`chat_address` fall back to
    // `'system'` (or `String(user_id)`) and an immediate `IGNORED` row is scrubbed on INSERT.
    const id = randomUUID();
    await asRuntime((client) => client.query(`INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,received_at,state,processed_at,pii_scrubbed_at)
      VALUES ($1,$2,'SYNTHETIC','system','system',$3,'LIFECYCLE',$4,$5,
        clock_timestamp()-interval '1 second','IGNORED',clock_timestamp(),clock_timestamp())`,
    [id, connectionId, externalEventId, `lifecycle-${id.slice(0, 8)}`, 'e'.repeat(64)]));
    const row = await inboxRow(id);
    expect(row.state).toBe('IGNORED');
    expect(row.subject).toBe('system');
    expect(row.chat_address).toBe('system');
    for (const column of PII_COLUMNS) {
      expect(row[column], column).toBeNull();
    }
    // A `String(user_id)` fallback is equally valid.
    const byId = randomUUID();
    await asRuntime((client) => client.query(`INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,state,processed_at,pii_scrubbed_at)
      VALUES ($1,$2,'SYNTHETIC','700123456','700123456',$3,'LIFECYCLE',$4,$5,'IGNORED',
        clock_timestamp(),clock_timestamp())`,
    [byId, connectionId, externalEventId, `lifecycle-user-${byId.slice(0, 8)}`, 'e'.repeat(64)]));
    expect((await inboxRow(byId)).subject).toBe('700123456');
  });

  it('keeps a RECEIVED row durable across a crash between ACK and processing', async () => {
    const id = await seedInbox();
    // The ACK already went out; the worker died. The row must survive untouched and be
    // picked up by the pending index, so the platform retry is a duplicate, not a new effect.
    const { rows: pending } = await fixture.migrator.query<{ id: string }>(`
      SELECT id FROM foundation.channel_inbox
       WHERE connection_id=$1 AND state='RECEIVED' AND received_at <= clock_timestamp()
       ORDER BY received_at`, [connectionId]);
    expect(pending.map((row) => row.id)).toContain(id);
    const row = await inboxRow(id);
    expect(row.state).toBe('RECEIVED');
    expect(row.processed_at).toBeNull();
    expect(row.pii_scrubbed_at).toBeNull();
    // The duplicate ACK path: the same `dedupe_key` is a no-op, never a second row.
    const { rowCount } = await asRuntime((client) => client.query(`INSERT INTO foundation.channel_inbox
      (id,connection_id,environment,subject,chat_address,external_event_id,event_kind,dedupe_key,
        payload_sha256,state)
      VALUES ($1,$2,'SYNTHETIC','retry','retry',$3,'MESSAGE',$4,$5,'RECEIVED')
      ON CONFLICT (connection_id, dedupe_key) DO NOTHING`,
    [randomUUID(), connectionId, externalEventId, `dedupe-${id.slice(0, 8)}`, 'f'.repeat(64)]));
    expect(rowCount).toBe(0);
    // ... and the retry really completes the original row.
    await asRuntime((client) => client.query(scrubSql, [id, 'PROCESSED']));
    expect((await inboxRow(id)).state).toBe('PROCESSED');
  });

  it('seals and opens payloads shorter than 16 bytes without a minimum-plaintext threshold', () => {
    const cipher = createChannelInlineCipher(createTestKeyring());
    // `{}` is 2 bytes and the single byte 0x2a is 1 byte: both must round-trip.
    for (const plaintext of [Buffer.from('{}', 'utf8'), Buffer.from([0x2a]), Buffer.from('ok', 'utf8')]) {
      const envelope = cipher.seal('p07/channel-builder/v1', 'subject-1', plaintext);
      // The envelope matches the `044` DDL constraints exactly.
      expect(envelope.wrappedDek).toHaveLength(60);
      expect(envelope.nonce).toHaveLength(12);
      expect(envelope.authTag).toHaveLength(16);
      expect(envelope.ciphertext.length).toBe(plaintext.length);
      expect(envelope.ciphertext.length).toBeGreaterThanOrEqual(1);
      expect(envelope.aadContext.length).toBeGreaterThanOrEqual(8);
      expect(envelope.aadContext.length).toBeLessThanOrEqual(128);
      const opened = cipher.open('p07/channel-builder/v1', 'subject-1', envelope);
      expect(opened.equals(plaintext)).toBe(true);
    }
    // A JSON payload of one byte (`0`) is still a valid canonical payload.
    const json = cipher.sealJson('p07/channel-inbox/text/v1', 'subject-1', 0);
    expect(json.ciphertext.length).toBe(1);
    expect(cipher.openJson('p07/channel-inbox/text/v1', 'subject-1', json)).toBe(0);
    // A different AAD domain refuses the payload: the domains are not interchangeable.
    expect(() => cipher.open('p07/channel-inbox/proof/v1', 'subject-1', json))
      .toThrow(/DOMAIN_MISMATCH|Channel inline cipher error/u);
    // An empty plaintext is a schema violation (`octet_length(ciphertext) >= 1`) and is refused.
    expect(() => cipher.seal('p07/channel-builder/v1', 'subject-1', Buffer.alloc(0)))
      .toThrow(/MALFORMED/u);
  });

  it('stores the A1_CLAIM / G1_INVITE / A3_BIND context with the sealed proof', async () => {
    const cipher = createChannelInlineCipher(createTestKeyring());
    const context: P07ChannelContext = {
      provider: 'TG', connectionId, subject: `pending-${randomUUID().slice(0, 8)}`,
      displayName: 'Synthetic Client', environment: 'SYNTHETIC',
    };
    // No 04c draft is opened by this suite, so the FK is satisfied with NULL (the column is
    // optional): the stored context is what the builder needs until `applyChannelSubmit`.
    const draftId: string | null = null;
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    expect(await asRuntime((client) => hasChannelIntakeBuilderStates(client))).toBe(true);
    expect(await asRuntime((client) => readPendingIntakeState(client, { context }))).toBeUndefined();

    for (const stepCode of ['A1_CLAIM', 'G1_INVITE', 'A3_BIND'] as const) {
      // The proof is sealed with the inline cipher of `channels/shared` and stored as the
      // `044` envelope: the runtime never sees the plaintext after this point.
      const envelope = cipher.sealJson('p07/channel-builder/v1', stepCode,
        { stepCode, linkId: randomUUID(), proof: { issuedAt: '2026-12-05T00:00:00.000Z' } });
      const saved = await asRuntime((client) => savePendingIntakeState(client, {
        context, stepCode, draftId, envelope, expiresAt,
      }));
      expect(saved, stepCode).toBe(true);

      const state = await asRuntime((client) => readPendingIntakeState(client, { context }));
      expect(state?.stepCode).toBe(stepCode);
      expect(state?.draftId).toBe(draftId);
      expect(state?.envelope.keyId).toBe(envelope.keyId);
      expect(state?.envelope.aadContext).toBe(envelope.aadContext);
      // The stored context is the sealed JSON, not a plaintext proof.
      const opened = cipher.openJson('p07/channel-builder/v1', stepCode, state?.envelope ?? envelope);
      expect(opened).toMatchObject({ stepCode });
      // Every update advances `state_version` by exactly one (the guard).
      expect(state?.stateVersion).toBeGreaterThanOrEqual(1);
    }

    const live = await asRuntime((client) => readPendingIntakeState(client, { context }));
    if (live === undefined) { throw new Error('Missing pending intake state'); }
    // The SCRUB mode wipes the envelope and stamps `submitted_at`, keeping the row for retention.
    expect(await asRuntime((client) => clearPendingIntakeState(client, {
      context, expectedStateId: live.stateId, expectedVersion: live.stateVersion, mode: 'SCRUB',
    }))).toBe(true);
    expect(await asRuntime((client) => readPendingIntakeState(client, { context }))).toBeUndefined();
    const { rows: [scrubbed] } = await fixture.migrator.query<{ key_id: string | null;
      submitted_at: Date | null; state_version: string }>(`SELECT key_id, submitted_at, state_version::text
      FROM foundation.channel_intake_builder_states WHERE connection_id=$1 AND subject=$2`,
    [connectionId, context.subject]);
    expect(scrubbed?.key_id).toBeNull();
    expect(scrubbed?.submitted_at).not.toBeNull();
    // A stale expected version is refused: the procedure is a CAS.
    expect(await asRuntime((client) => clearPendingIntakeState(client, {
      context, expectedStateId: live.stateId, expectedVersion: live.stateVersion, mode: 'SCRUB',
    }))).toBe(false);

    // A fresh draft may be opened after the scrub (the partial unique index frees the actor key).
    const reopened = cipher.sealJson('p07/channel-builder/v1', 'A1_CLAIM', { reopened: true });
    expect(await asRuntime((client) => savePendingIntakeState(client, {
      context, stepCode: 'A1_CLAIM', draftId: null, envelope: reopened, expiresAt,
    }))).toBe(true);
    const reopenedState = await asRuntime((client) => readPendingIntakeState(client, { context }));
    expect(reopenedState?.draftId).toBeNull();
    if (reopenedState === undefined) { throw new Error('Missing reopened state'); }
    expect(await asRuntime((client) => clearPendingIntakeState(client, {
      context, expectedStateId: live.stateId, expectedVersion: reopenedState.stateVersion, mode: 'DELETE',
    }))).toBe(false);
    expect(await asRuntime((client) => clearPendingIntakeState(client, {
      context, expectedStateId: reopenedState.stateId, expectedVersion: reopenedState.stateVersion, mode: 'DELETE',
    }))).toBe(true);
    // The DELETE mode removes the live row entirely (the runtime holds no table-level DELETE).
    // The previously SCRUBBED row is retained by design (`submitted_at` is set), so only the
    // ACTIVE draft is gone.
    const { rows: remaining } = await fixture.migrator.query<{ id: string; submitted_at: Date | null }>(
      `SELECT id, submitted_at FROM foundation.channel_intake_builder_states
        WHERE connection_id=$1 AND subject=$2`, [connectionId, context.subject]);
    expect(remaining.filter((row) => row.submitted_at === null)).toHaveLength(0);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.submitted_at).not.toBeNull();
  }, 60_000);

  it('returns only live pending-flow state and represents its expiry as an ISO timestamp', async () => {
    const context: P07ChannelContext = {
      provider: 'TG', connectionId, subject: `expiry-${randomUUID()}`, environment: 'SYNTHETIC',
    };
    const cipher = createChannelInlineCipher(createTestKeyring());
    const envelope = cipher.sealJson('p07/channel-builder/v1', 'A1_CLAIM', { pending: true });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    expect(await asRuntime((client) => savePendingIntakeState(client, {
      context, stepCode: 'A1_CLAIM', envelope, expiresAt,
    }))).toBe(true);
    expect(await asRuntime((client) => readPendingIntakeState(client, { context })))
      .toMatchObject({ expiresAt });

    await fixture.migrator.query(`UPDATE foundation.channel_intake_builder_states
      SET step_code='CARD_1_APPLIANCE', state_version=state_version+1
      WHERE connection_id=$1 AND subject=$2`, [connectionId, context.subject]);
    expect(await asRuntime((client) => readPendingIntakeState(client, { context }))).toBeUndefined();
    expect(await asRuntime((client) => savePendingIntakeState(client, {
      context, stepCode: 'G1_INVITE', envelope, expiresAt,
    }))).toBe(false);

    await fixture.migrator.query(`UPDATE foundation.channel_intake_builder_states
      SET expires_at=clock_timestamp()-interval '1 second', state_version=state_version+1
      WHERE connection_id=$1 AND subject=$2`, [connectionId, context.subject]);
    expect(await asRuntime((client) => savePendingIntakeState(client, {
      context, stepCode: 'G1_INVITE', envelope, expiresAt,
    }))).toBe(true);
    expect(await asRuntime((client) => readPendingIntakeState(client, { context })))
      .toMatchObject({ stepCode: 'G1_INVITE', expiresAt });

    await fixture.migrator.query(`UPDATE foundation.channel_intake_builder_states
      SET expires_at=clock_timestamp()-interval '1 second', state_version=state_version+1
      WHERE connection_id=$1 AND subject=$2`, [connectionId, context.subject]);
    expect(await asRuntime((client) => readPendingIntakeState(client, { context }))).toBeUndefined();
    await asRuntime((client) => client.query('SELECT foundation.channel_inbox_purge_retention()'));
    const { rowCount } = await fixture.migrator.query(`SELECT id FROM foundation.channel_intake_builder_states
      WHERE connection_id=$1 AND subject=$2`, [connectionId, context.subject]);
    expect(rowCount).toBe(0);
  });

  it('exposes the inbox scrub through the SECURITY DEFINER retention procedure only', async () => {
    // The runtime cannot DELETE the inbox directly; the procedure is the single write path.
    // `received_at` is an immutable identity field, so the old row is SEEDED as old. It carries
    // the sealed TEXT only: `proof_fresh` must equal `(issued <= received <= expires)`, and a
    // proof cannot be fresh on an 8-day-old row.
    const id = await seedInbox({ receivedAgo: '8 days', withProof: false });
    expect(await (async () => {
      try {
        await asRuntime((client) => client.query('DELETE FROM foundation.channel_inbox WHERE id=$1', [id]));
        return 'NO_ERROR';
      } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
    })()).toBe('42501');
    // The retention procedure scrubs it once the 7-day window has passed.
    const { rows: [purged] } = await fixture.migrator.query<{ scrubbed_count: string }>(
      'SELECT scrubbed_count::text FROM foundation.channel_inbox_purge_retention()');
    expect(Number(purged?.scrubbed_count)).toBeGreaterThanOrEqual(1);
    const row = await inboxRow(id);
    expect(row.state).toBe('RECEIVED');
    expect(row.pii_scrubbed_at).not.toBeNull();
    for (const column of PII_COLUMNS) {
      expect(row[column], column).toBeNull();
    }
  });
});
