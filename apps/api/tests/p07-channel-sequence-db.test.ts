/**
 * P07-01b · the channel write path as a SEQUENCE, driven end to end on a real schema.
 *
 * `p07-channel-submit-db` proves each step in isolation. This file proves the thing
 * Astra's first audit found missing: that the steps run in the contract's order and
 * that the whole aggregate is accepted by the deferred guards — which no isolated test
 * can show, because the guards only judge a complete request.
 *
 * It drives `applyChannelSubmit`, the same function the service calls inside its
 * transaction, with the same ports the service supplies. Constructing `RequestIntake`
 * itself is impossible here (it requires a launcher-minted `ProcessAuthorization`), so
 * this is the deepest level at which the real sequence is reachable without the
 * supervised lab contour. The service method is then a thin wrapper: a transaction and
 * the wiring of these ports.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { requestEffectsHistoryComplete } from '../src/infrastructure/database/request-phone-history.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { applyChannelSubmit, channelFingerprintBody } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { decide } from '../src/requests/workflow/registry.js';
import { currentCity } from '../src/requests/intake/basis.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { publishLegalDocumentVersion } from '../src/settings/legal/index.js';
import type { P07ChannelContext, P07ChannelForm, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

const KEYS = ring();
const ENVIRONMENT = 'SYNTHETIC';
const STORAGE_ENVIRONMENT = 'p07-test-storage';
/** The payload-cell configuration the P05 writers expect. */
const snapshots = { ring: KEYS, environment: STORAGE_ENVIRONMENT, keySlots: keySlots() };

function keySlots(): PayloadKeySlots {
  return { environment: STORAGE_ENVIRONMENT,
    create: (ref) => {
      expect(ref.environment).toBe(STORAGE_ENVIRONMENT);
      return Promise.resolve();
    },
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

async function refusalOf(run: () => unknown): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

p07DatabaseIntegration('P07 channel submit sequence', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ChannelSubmitPorts;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    // One published category with one published fault, so `writeAppliance` can bind.
    const { createCatalog } = await import('./p07-fixture.js');
    catalog = await createCatalog(fixture);
    ports = {
      ring: KEYS,
      keySlots: keySlots(),
      policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
          type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance,
          input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone,
          input.form.preferredWindows ?? []);
      },
    };
  });
  afterAll(async () => { await fixture.close(); });

  const number = (): string => `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

  function context(subject: string): P07ChannelContext {
    return { provider: 'TG', connectionId: connection.id, subject, displayName: 'Иван', environment: ENVIRONMENT };
  }

  function proofFor(input: { subject: string; number: string; method?: P07ChannelProof['method'];
    fresh?: boolean }): P07ChannelProof {
    const now = Date.now();
    return { provider: 'TG', connectionId: connection.id, subject: input.subject,
      method: input.method ?? 'TG_CONTACT_REQUEST', number: input.number,
      payloadSha256: randomBytes(32).toString('hex'),
      issuedAt: new Date(now - 60_000).toISOString(),
      admission: { receivedAt: new Date(now - 30_000).toISOString(),
        validUntil: new Date(now + 600_000).toISOString(), fresh: input.fresh ?? true },
      senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } };
  }

  function formFor(evidenceRef = randomUUID()): P07ChannelForm {
    return {
      appliance: { categoryId: catalog.categoryId, modelText: 'Стиральная машина' },
      fault: { faultIds: [catalog.faultId], description: 'Не сливает воду' },
      address: { street: 'Ленина', building: '1' },
      preferredWindows: [{ from: '2026-12-02T09:00:00.000Z', to: '2026-12-02T12:00:00.000Z' },
        { from: '2026-12-03T09:00:00.000Z', to: '2026-12-03T12:00:00.000Z' }],
      noCall: true,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef },
    };
  }

  /** Runs the whole sequence in one runtime transaction, committing on success. */
  async function submit(subject: string, input: { key: string; form: P07ChannelForm;
    proof?: P07ChannelProof; raw?: string }) {
    return await fixture.asRuntime(async (client: PoolClient) => {
      const raw = input.raw ?? number();
      const outcome = await applyChannelSubmit(client, ports, { channel: context(subject),
        proof: input.proof ?? proofFor({ subject, number: raw }), idempotencyKey: input.key, form: input.form });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return { ...outcome, raw };
    });
  }

  it('creates a complete aggregate the deferred guards accept', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const outcome = await submit(subject, { key: randomUUID(), form: formFor() });
    expect(outcome.replayed).toBe(false);
    expect(outcome.receipt.publicNumber).toMatch(/^[0-9]+$/);
    // The client sees the coarse vocabulary, never the internal status name.
    expect(outcome.receipt.status).toBe('NEW');
    // Every link of the closed loop exists and points at this request.
    const { rows: [chain] } = await fixture.migrator.query<{ proof: number; consent: number; binding: number }>(
      `SELECT (SELECT count(*) FROM foundation.channel_proofs p WHERE p.consumed_by_request_id=$1)::int AS proof,
              (SELECT count(*) FROM foundation.request_channel_origins o JOIN foundation.consent_records c
                 ON c.id=o.consent_id WHERE o.request_id=$1 AND c.source='CHANNEL')::int AS consent,
              (SELECT count(*) FROM foundation.request_channel_origins o JOIN foundation.endpoint_bindings b
                 ON b.id=o.binding_id WHERE o.request_id=$1 AND b.state='ACTIVE')::int AS binding`,
    [outcome.receipt.requestId]);
    expect(chain).toEqual({ proof: 1, consent: 1, binding: 1 });
    // The call policy is written AFTER the event it names, and names this request.
    const { rows: [policy] } = await fixture.migrator.query<{ mode: string; event_ok: boolean }>(
      `SELECT p.mode, (p.event_id=e.id AND e.request_id=p.request_id) AS event_ok
        FROM foundation.request_call_policies p JOIN foundation.request_events e ON e.id=p.event_id
        WHERE p.request_id=$1`, [outcome.receipt.requestId]);
    // `noCall: true` in the form; absence of the row would NOT be a permission (D2).
    expect(policy).toEqual({ mode: 'DO_NOT_CALL', event_ok: true });
    expect(await fixture.asRuntime(client => requestEffectsHistoryComplete(client, true))).toBe(true);
  });

  it('stores every visit window, not only the first', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const form = formFor();
    const outcome = await submit(subject, { key: randomUUID(), form });
    const { rows: [preference] } = await fixture.migrator.query<{ windows: unknown[] }>(
      `SELECT pr.preferred_windows AS windows FROM foundation.request_preference_revisions pr
        WHERE pr.request_id=$1`, [outcome.receipt.requestId]);
    // A window the customer typed is part of the request, so nothing is dropped.
    expect(preference?.windows).toHaveLength(2);
  });

  it('keeps form content out of the audit and event while storing its receipt fingerprint', async () => {
    const form = formFor();
    const { receipt } = await submit(randomUUID(), { key: randomUUID(), form });
    const { rows: [stored] } = await fixture.migrator.query<{ event: string; audit: string; fingerprint: number }>(`
      SELECT e.details::text AS event, a.details::text AS audit, octet_length(r.fingerprint) AS fingerprint
      FROM foundation.request_events e JOIN foundation.request_command_receipts r ON r.event_id=e.id
      JOIN foundation.audit_logs a ON a.id=r.audit_id WHERE e.id=$1`, [receipt.eventId]);
    expect(stored?.fingerprint).toBe(32);
    for (const details of [stored?.event, stored?.audit]) {
      expect(details).not.toContain('canonicalIntent');
      expect(details).not.toContain(form.address.street);
      expect(details).not.toContain(form.fault.description);
    }
  });

  it('replays the original result for the same key and the same content', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    const raw = number();
    const form = formFor();
    const first = await submit(subject, { key, form, raw });
    const again = await submit(subject, { key, form, raw });
    expect(again.replayed).toBe(true);
    expect(again.receipt.requestId).toBe(first.receipt.requestId);
    // One request, one event, one proof row: a replay must not write anything.
    const { rows: [counts] } = await fixture.migrator.query<{ requests: number; events: number }>(
      `SELECT (SELECT count(*) FROM foundation.request_channel_origins o WHERE o.endpoint_id=
          (SELECT endpoint_id FROM foundation.request_channel_origins WHERE request_id=$1))::int AS requests,
          (SELECT count(*) FROM foundation.request_events e WHERE e.request_id=$1)::int AS events`,
    [first.receipt.requestId]);
    expect(counts?.events).toBe(1);
  });

  it('accepts a retry that re-confirms consent with a new evidence reference', async () => {
    // The exact case §4.4 excludes `evidenceRef` for: a customer who taps "agree"
    // again on the retry produces a NEW act id for the SAME content.
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    const raw = number();
    const first = await submit(subject, { key, form: formFor(), raw });
    const retry = await submit(subject, { key, form: formFor(randomUUID()), raw });
    // The intent is the same, so this is a replay — not IDEMPOTENCY_KEY_REUSED.
    expect(retry.replayed).toBe(true);
    expect(retry.receipt.requestId).toBe(first.receipt.requestId);
  });

  it('refuses the same key with different content', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    const raw = number();
    await submit(subject, { key, form: formFor(), raw });
    const changed = { ...formFor(), noCall: false };
    expect(await refusalOf(() => submit(subject, { key, form: changed, raw }))).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('does not replay to an account whose binding was revoked after the fact', async () => {
    // §4.3 step 6: a key promises the original result, but not to a revoked account.
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    const raw = number();
    const form = formFor();
    const first = await submit(subject, { key, form, raw });
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',revoked_at=clock_timestamp(),
        revoke_reason='CUSTOMER' WHERE endpoint_id=(SELECT endpoint_id FROM foundation.request_channel_origins
          WHERE request_id=$1)`, [first.receipt.requestId]);
    });
    expect(await refusalOf(() => submit(subject, { key, form, raw }))).toBe('NOT_FOUND');
  });

  it('binds the intent to the content, and never to the consent act', () => {
    const left = formFor('11111111-1111-4111-8111-111111111111');
    const right = formFor('22222222-2222-4222-8222-222222222222');
    // Only `evidenceRef` differs: the intent must be identical.
    expect(channelFingerprintBody(left)).toEqual(channelFingerprintBody(right));
    expect(channelFingerprintBody(left)['consent']).toEqual({ documentVersionId: left.consent.documentVersionId });
    // A new edition of the legal text IS a different basis, so it must change.
    const other = { ...left, consent: { documentVersionId: randomUUID(), evidenceRef: left.consent.evidenceRef } };
    expect(channelFingerprintBody(other)).not.toEqual(channelFingerprintBody(left));
    // Content changes change the intent.
    expect(channelFingerprintBody({ ...left, noCall: false })).not.toEqual(channelFingerprintBody(left));
  });

  it('refuses a proof whose method the provider does not admit', async () => {
    // The database only checks that method and sender_link_kind agree with each other,
    // so a MAX method on a TG connection would pass every SQL constraint.
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const proof = { ...proofFor({ subject, number: number(), method: 'MAX_BOT_CONTACT' }),
      senderLink: { kind: 'MAX_BOT_HMAC' as const, hmacVerified: true as const } };
    expect(await refusalOf(() => submit(subject, { key: randomUUID(), form: formFor(), proof })))
      .toBe('CHANNEL_PROOF_REQUIRED');
  });

  it('refuses a synthetic proof outside a synthetic connection', async () => {
    const { createConnection } = await import('./p07-fixture.js');
    const live = await createConnection(fixture.migrator, { provider: 'TG', environment: 'LIVE' });
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const proof: P07ChannelProof = { provider: 'TG', connectionId: live.id, subject,
      method: 'SYNTHETIC_TEST', number: number(), payloadSha256: randomBytes(32).toString('hex'),
      issuedAt: new Date(Date.now() - 60_000).toISOString(),
      admission: { receivedAt: new Date(Date.now() - 30_000).toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      senderLink: { kind: 'SYNTHETIC', synthetic: true } };
    const code = await refusalOf(() => fixture.asRuntime(async (client) => {
      await applyChannelSubmit(client, ports, { channel: { provider: 'TG', connectionId: live.id, subject,
        environment: 'LIVE' }, proof, idempotencyKey: randomUUID(), form: formFor() });
    }));
    expect(code).toBe('CHANNEL_PROOF_REQUIRED');
  });

  it('refuses a number whose proof is stale at receipt', async () => {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const proof = { ...proofFor({ subject, number: number(), fresh: false }) };
    expect(await refusalOf(() => submit(subject, { key: randomUUID(), form: formFor(), proof })))
      .toBe('CHANNEL_PROOF_STALE');
  });

  it('writes nothing when the aggregate is refused', async () => {
    // A category from another published fault family makes `writeAppliance` refuse.
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const form = { ...formFor(), fault: { faultIds: [randomUUID()] } };
    expect(await refusalOf(() => submit(subject, { key: randomUUID(), form }))).toBe('CONFLICT');
    // No request, no origin, and the proof was never consumed by a request.
    const { rows: [counts] } = await fixture.migrator.query<{ requests: number; origins: number }>(
      `SELECT (SELECT count(*) FROM foundation.requests r JOIN foundation.request_channel_origins o
          ON o.request_id=r.id JOIN foundation.channel_endpoints e ON e.id=o.endpoint_id
          WHERE e.subject=$1)::int AS requests,
              (SELECT count(*) FROM foundation.request_channel_origins o JOIN foundation.channel_endpoints e
          ON e.id=o.endpoint_id WHERE e.subject=$1)::int AS origins`, [subject]);
    expect(counts).toEqual({ requests: 0, origins: 0 });
  });

  it('creates a new request with the current consent edition after legal publication', async () => {    const subject = randomUUID();
    const raw = number();
    const oldForm = formFor();
    await submit(subject,{ key:randomUUID(), form:oldForm, raw });
    const published = await fixture.basis(async (client) => {
      const { rows:[document] } = await client.query<{ row_version:number }>(
        'SELECT row_version FROM foundation.legal_documents WHERE id=$1',[fixture.consentDocumentId]);
      if (!document) { throw new Error('Missing fixture consent document'); }
      return await publishLegalDocumentVersion(client,{
        documentId:fixture.consentDocumentId, expectedVersion:document.row_version, reviewedBy:fixture.staffId,
        title:'Synthetic revised consent', body:'Synthetic revised processing consent.',
        legalBasis:'Synthetic revised basis', sourceRef:'synthetic:p07-consent-edition',
      });
    });
    const revised = { ...oldForm, consent:{ documentVersionId:published.versionId, evidenceRef:randomUUID() } };
    expect(await refusalOf(() => submit(subject,{ key:randomUUID(), raw,
      form:{ ...revised, consent:{ ...revised.consent, evidenceRef:oldForm.consent.evidenceRef } } }))).toBe('CONSENT_REQUIRED');
    const { receipt } = await submit(subject,{ key:randomUUID(), form:revised, raw });
    const { rows } = await fixture.migrator.query<{ document_version_id:string }>(`SELECT c.document_version_id
      FROM foundation.request_channel_origins o JOIN foundation.consent_records c ON c.id=o.consent_id
      WHERE o.request_id=$1`,[receipt.requestId]);
    expect(rows).toEqual([{ document_version_id:published.versionId }]);
    expect(await refusalOf(() => submit(subject,{ key:randomUUID(), form:oldForm, raw }))).toBe('CONSENT_REQUIRED');
  });
});
