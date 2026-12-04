import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelForm, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { readClientCard } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit, type ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { createCatalog, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  DEFAULT_ACTIVITY_POLICY,
  seedChannelConnection,
} from './p07-04-test-helpers.js';

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function makeRing(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

function makeProof(context: P07ChannelContext, phoneE164: string): P07ChannelProof {
  const issuedAt = new Date();
  const receivedAt = new Date(issuedAt.getTime() + 100);
  const validUntil = new Date(issuedAt.getTime() + 600_000);
  const payloadSha256 = createHash('sha256')
    .update(`${context.connectionId}:${context.subject}:${phoneE164}:${issuedAt.toISOString()}:${randomUUID()}`)
    .digest('hex');
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: 'TG_CONTACT_REQUEST',
    number: phoneE164,
    payloadSha256,
    issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(), fresh: true },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject },
  };
}

async function seedAccount(fixture: P07Fixture, ring: KeyringConfig, keySlots: PayloadKeySlots, phone: string) {
  const connectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
  const subject = `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = { provider: 'TG', connectionId, subject, displayName: 'Test Client', environment: 'SYNTHETIC' };
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ring, plaintext);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(
      `INSERT INTO foundation.phone_identity_numbers (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext],
    );
    await client.query(`INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`, [endpointId, connectionId, subject]);
    await client.query(
      `INSERT INTO foundation.endpoint_bindings (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
      [bindingId, endpointId, identityId],
    );
    await client.query(
      `INSERT INTO foundation.consent_records (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
       SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
         FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [randomUUID(), endpointId, fixture.consentDocumentVersionId, randomUUID()],
    );
  });
  return { context, identityId, endpointId, bindingId };
}

p07DatabaseIntegration('P07-04a · readGroupHistory & readClientCard advance identity_activity monotonically without mutating requests', () => {
  let fixture: P07Fixture;
  const ring = makeRing();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const journal = new LocalDurableRevocationJournal();
  let catalog: { readonly categoryId: string; readonly faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
    catalog = await createCatalog(fixture);
  });
  afterAll(async () => { await fixture.close(); });

  it('advances identity_activity.last_qualified_at monotonically on readGroupHistory and readClientCard without touching row_version or request_events', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const phone = '+79997050001';
    const owner = await seedAccount(fixture, ring, keySlots, phone);

    const submitPorts: ChannelSubmitPorts = {
      ring,
      keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      target: () => 'NEW',
      aggregate: async (tx, input) => {
        const cfg = { ring, keySlots, environment: keySlots.environment };
        const contactId = input.row.current_contact_revision_id;
        const prefId = input.row.current_preference_revision_id;
        const addrId = input.row.current_address_revision_id;
        const appId = input.row.current_appliance_revision_id;
        if (!contactId || !prefId || !addrId || !appId) { throw new Error('missing revision ids'); }
        await writeContact(tx, cfg, input.row.id, contactId, 1, 'MESSENGER', input.contact);
        await writeChannelPreference(tx, input.row.id, prefId, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
        await writeAddress(tx, cfg, input.row, addrId, 1, input.form.address);
        await writeAppliance(tx, cfg, input.row.id, appId, 1, input.form.appliance, input.form.fault);
      },
    };
    const form: P07ChannelForm = {
      appliance: { categoryId: catalog.categoryId, modelText: 'Monotonic Washer' },
      fault: { faultIds: [catalog.faultId], description: 'Not spinning' },
      address: { street: 'ул. Гагарина', building: '5', apartment: '12', accessNotes: 'Staff note' },
      preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
      noCall: false,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
    };
    const submitOut = await fixture.asRuntime((tx) =>
      applyChannelSubmit(tx, submitPorts, { channel: owner.context, proof: makeProof(owner.context, phone), idempotencyKey: randomUUID(), form }),
    );
    const publicNumber = submitOut.receipt.publicNumber;

    const { rows: [reqBefore] } = await fixture.migrator.query<{ id: string; row_version: number }>(
      `SELECT id, row_version FROM foundation.requests WHERE public_number = $1::bigint`,
      [publicNumber],
    );
    if (!reqBefore) { throw new Error('expected request row'); }
    const { rows: [evBefore] } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.request_events WHERE request_id = $1::uuid`,
      [reqBefore.id],
    );
    const { rows: [actBefore] } = await fixture.migrator.query<{ last_qualified_at: string }>(
      `SELECT to_char(last_qualified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_qualified_at
         FROM foundation.identity_activity WHERE identity_id = $1::uuid`,
      [owner.identityId],
    );
    if (!actBefore) { throw new Error('expected activity row'); }

    const page = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: owner.context, cursor: null }),
    );
    expect(page.items).toHaveLength(1);
    const firstItem = page.items[0];
    if (!firstItem) { throw new Error('expected history item'); }
    const handle = firstItem.requestHandle;

    const { rows: [actAfterHistory] } = await fixture.migrator.query<{ last_qualified_at: string }>(
      `SELECT to_char(last_qualified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_qualified_at
         FROM foundation.identity_activity WHERE identity_id = $1::uuid`,
      [owner.identityId],
    );
    if (!actAfterHistory) { throw new Error('expected activity row after history'); }
    expect(actAfterHistory.last_qualified_at > actBefore.last_qualified_at).toBe(true);

    const card = await fixture.asRuntime((tx) =>
      readClientCard(tx, { ring, keySlots, environment: keySlots.environment, gate, audit }, {
        context: owner.context,
        requestHandle: handle,
      }),
    );
    expect(card.projection.publicNumber).toBe(publicNumber);

    const { rows: [actAfterCard] } = await fixture.migrator.query<{ last_qualified_at: string }>(
      `SELECT to_char(last_qualified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_qualified_at
         FROM foundation.identity_activity WHERE identity_id = $1::uuid`,
      [owner.identityId],
    );
    if (!actAfterCard) { throw new Error('expected activity row after card'); }
    expect(actAfterCard.last_qualified_at > actAfterHistory.last_qualified_at).toBe(true);

    const { rows: [reqAfter] } = await fixture.migrator.query<{ row_version: number }>(
      `SELECT row_version FROM foundation.requests WHERE id = $1::uuid`,
      [reqBefore.id],
    );
    const { rows: [evAfter] } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.request_events WHERE request_id = $1::uuid`,
      [reqBefore.id],
    );
    expect(reqAfter?.row_version).toBe(reqBefore.row_version);
    expect(evAfter?.count).toBe(evBefore?.count);
  });

  it('rejects with NOT_READY on unknown C-event in request_events and checks baseline gate readiness', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const ownerPhone = '+79996030002';
    const owner = await seedAccount(fixture, ring, keySlots, ownerPhone);

    const submitPorts: ChannelSubmitPorts = {
      ring,
      keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      target: () => 'NEW',
      aggregate: async (tx, input) => {
        const cfg = { ring, keySlots, environment: keySlots.environment };
        const contactId = input.row.current_contact_revision_id;
        const prefId = input.row.current_preference_revision_id;
        const addrId = input.row.current_address_revision_id;
        const appId = input.row.current_appliance_revision_id;
        if (!contactId || !prefId || !addrId || !appId) { throw new Error('missing revision ids'); }
        await writeContact(tx, cfg, input.row.id, contactId, 1, 'MESSENGER', input.contact);
        await writeChannelPreference(tx, input.row.id, prefId, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
        await writeAddress(tx, cfg, input.row, addrId, 1, input.form.address);
        await writeAppliance(tx, cfg, input.row.id, appId, 1, input.form.appliance, input.form.fault);
      },
    };
    const form: P07ChannelForm = {
      appliance: { categoryId: catalog.categoryId, modelText: 'Unknown Event Washer' },
      fault: { faultIds: [catalog.faultId], description: 'Not draining' },
      address: { street: 'ул. Мира', building: '10', apartment: '3', accessNotes: 'Note' },
      preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
      noCall: false,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
    };
    const submitOut = await fixture.asRuntime((tx) =>
      applyChannelSubmit(tx, submitPorts, { channel: owner.context, proof: makeProof(owner.context, ownerPhone), idempotencyKey: randomUUID(), form }),
    );
    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
      [submitOut.receipt.publicNumber],
    );
    if (!reqRow) { throw new Error('expected request row'); }

    const page = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: owner.context, cursor: null }),
    );
    const firstItem = page.items[0];
    if (!firstItem) { throw new Error('expected history item'); }

    // Baseline readiness gate check: unready gate fails closed with NOT_FOUND.
    const unreadyGate = new RevocationRuntimeGate();
    await expect(fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate: unreadyGate }, { context: owner.context, cursor: null }),
    )).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Unknown C-visible event type in request_events fails closed with NOT_READY on readClientCard.
    await fixture.migrator.query('ALTER TABLE foundation.request_events DISABLE TRIGGER request_effect_complete');
    await fixture.migrator.query('ALTER TABLE foundation.requests DISABLE TRIGGER request_aggregate_complete');
    try {
      await fixture.migrator.query(
        `UPDATE foundation.requests SET row_version = 2 WHERE id = $1::uuid`,
        [reqRow.id],
      );
      await fixture.migrator.query(
        `INSERT INTO foundation.request_events
           (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_channel_endpoint_id, resulting_version, correlation_id, details)
         VALUES ($1, $2, 'UNKNOWN_FUTURE_C_CMD', $3, 'UNKNOWN_OP', $4, 'C', $5, $6, $7, '{}'::jsonb)`,
        [randomUUID(), reqRow.id, `C:${owner.endpointId}`, randomUUID(), owner.endpointId, 2, randomUUID()],
      );
    } finally {
      await fixture.migrator.query('ALTER TABLE foundation.request_events ENABLE TRIGGER request_effect_complete');
      await fixture.migrator.query('ALTER TABLE foundation.requests ENABLE TRIGGER request_aggregate_complete');
    }
    await expect(fixture.asRuntime((tx) =>
      readClientCard(tx, { ring, keySlots, environment: keySlots.environment, gate, audit }, {
        context: owner.context,
        requestHandle: firstItem.requestHandle,
      }),
    )).rejects.toMatchObject({ code: 'NOT_READY' });
  });
});
