import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { authorizeClientRead } from '../src/history/access/authorize.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  initReadyGate,
  seedChannelConnection,
} from './p07-04-test-helpers.js';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) { throw new Error(`Missing ${label}`); }
  return value;
}

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function createKeyring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04b-mode-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04b-mode-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04b-mode-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04b-mode-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04b-mode-handle') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

function makeChannelProof(context: P07ChannelContext, phone: string): P07ChannelProof {
  const issuedAt = new Date(Date.now() - 60_000);
  const receivedAt = new Date(Date.now() - 30_000);
  const validUntil = new Date(Date.now() + 600_000);
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
    number: phone,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: true,
    },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : { kind: 'MAX_BOT_HMAC', hmacVerified: true },
  };
}

async function seedCrossDoc(fixture: P07Fixture): Promise<{ documentId: string; versionId: string }> {
  const docId = randomUUID();
  const verId = randomUUID();
  const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for access mode tests.';
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.legal_documents (id, purpose, kind) VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
      [docId],
    );
    await client.query(`
      INSERT INTO foundation.legal_document_versions
        (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
      VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-Channel Consent', $3,
        encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:p07-04b-mode', $4)`,
    [verId, docId, body, fixture.staffId]);
    await client.query(
      `UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`,
      [docId, verId],
    );
  });
  return { documentId: docId, versionId: verId };
}

async function seedIdentity(fixture: P07Fixture, ring: KeyringConfig, keySlots: PayloadKeySlots, phone: string): Promise<string> {
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const sealed = sealManagedPayload(ref, ring, plaintext);
    plaintext.fill(0);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(`
      INSERT INTO foundation.phone_identity_numbers
        (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
  });
  return identityId;
}

async function addEndpointToIdentity(
  fixture: P07Fixture,
  options: {
    readonly identityId: string;
    readonly provider: 'TG' | 'MAX';
    readonly crossMode: 'ALLOWED' | 'LOCAL_ONLY' | 'CONSENT_REQUIRED';
    readonly crossDocVersionId?: string;
    readonly connectionId?: string;
  },
): Promise<{
  readonly context: P07ChannelContext;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly rpConsentId: string;
  readonly crossConsentId: string | null;
}> {
  const connectionId = options.connectionId ?? await seedChannelConnection(fixture, options.provider, 'SYNTHETIC');
  const subject = `${options.provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider: options.provider,
    connectionId,
    subject,
    displayName: 'Access Mode Client',
    environment: 'SYNTHETIC',
  };
  const endpointId = randomUUID();
  let bindingId = randomUUID();
  const rpConsentId = randomUUID();
  let crossConsentId: string | null = null;

  await fixture.asRuntime(async (client) => {
    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );
    const initialMode = options.provider === 'TG' ? 'ALLOWED' : options.crossMode === 'LOCAL_ONLY' ? 'LOCAL_ONLY' : 'CONSENT_REQUIRED';
    const initialBasis = options.provider === 'TG' && initialMode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null;
    await client.query(`
      INSERT INTO foundation.endpoint_bindings
        (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
      VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5, NULL)`,
    [bindingId, endpointId, options.identityId, initialMode, initialBasis]);

    await client.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
      SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
        FROM foundation.legal_document_versions v WHERE v.id = $3`,
    [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()]);

    if (options.provider === 'MAX' && options.crossMode === 'ALLOWED' && options.crossDocVersionId) {
      crossConsentId = randomUUID();
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
        SELECT $1, $2, v.document_id, v.id, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', v.legal_basis, 'CHANNEL', $4
          FROM foundation.legal_document_versions v WHERE v.id = $3`,
      [crossConsentId, endpointId, options.crossDocVersionId, randomUUID()]);
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'CONSENT_CHANGED' WHERE id = $1`,
        [bindingId],
      );
      bindingId = randomUUID();
      await client.query(`
        INSERT INTO foundation.endpoint_bindings
          (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
        VALUES ($1, $2, $3, 2, 'ACTIVE', 'ALLOWED', 'CUSTOMER_CONSENT', $4)`,
      [bindingId, endpointId, options.identityId, crossConsentId]);
    }
  });

  return { context, endpointId, bindingId, rpConsentId, crossConsentId };
}

async function seedBasics(fixture: P07Fixture) {
  const districtId = randomUUID();
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const faultId = randomUUID();
  const faultVersionId = randomUUID();

  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'Центральный', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
      [categoryId, `cat-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Холодильник', $3)`,
      [categoryVersionId, categoryId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
      [faultId, `flt-${faultId.slice(0, 8)}`, categoryId]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Не морозит', $3)`,
      [faultVersionId, faultId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [faultId, faultVersionId]);
  });
  return { districtId, categoryId, faultId };
}

async function submitRequest(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  basics: Awaited<ReturnType<typeof seedBasics>>,
  context: P07ChannelContext,
  phone: string,
): Promise<{ requestId: string; publicNumber: string }> {
  const out = await fixture.asRuntime((client) =>
    applyChannelSubmit(
      client,
      {
        ring,
        keySlots,
        policyId: fixture.policyId,
        activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
        city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
        workflow: () => Promise.resolve('wf-r2-p05-v1'),
        target: () => 'NEW',
        aggregate: async (tx, input) => {
          const cfg = { ring, keySlots, environment: keySlots.environment };
          await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contactRev'), 1, 'MESSENGER', input.contact);
          await writeChannelPreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'prefRev'), 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
          await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addrRev'), 1, input.form.address);
          await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'appRev'), 1, input.form.appliance, input.form.fault);
        },
      },
      {
        channel: context,
        proof: makeChannelProof(context, phone),
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: basics.categoryId },
          fault: { faultIds: [basics.faultId] },
          address: { districtId: basics.districtId, street: 'ул. Садовая', building: '7' },
          preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      },
    ),
  );
  const { rows: [row] } = await fixture.migrator.query<{ id: string }>(
    `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
    [out.receipt.publicNumber],
  );
  return { requestId: must(row, 'reqRow').id, publicNumber: out.receipt.publicNumber };
}

p07DatabaseIntegration('P07-04b · Client access mode, Q04-12 detached bot & Q04-11 consent withdrawal', () => {
  let fixture: P07Fixture;
  const ring = createKeyring();
  const keySlots = createMemoryKeySlots();
  let gate: RevocationRuntimeGate;
  let basics: Awaited<ReturnType<typeof seedBasics>>;
  let crossDocVersionId: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    gate = await initReadyGate(fixture);
    basics = await seedBasics(fixture);
    crossDocVersionId = (await seedCrossDoc(fixture)).versionId;
  });
  afterAll(async () => { await fixture.close(); });

  it('isolates LOCAL_ONLY MAX across channels even on the SAME phone_identity while sharing ALLOWED TG & consented MAX across channels and group', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const ownerPhone = '+79995100001';
    const ownerIdentityId = await seedIdentity(fixture, ring, keySlots, ownerPhone);
    const maxLocal = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'MAX', crossMode: 'LOCAL_ONLY' });
    const tgOwn = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const maxConsented = await addEndpointToIdentity(fixture, {
      identityId: ownerIdentityId,
      provider: 'MAX',
      crossMode: 'ALLOWED',
      crossDocVersionId,
    });

    const peerPhone = '+79995100002';
    const peerIdentityId = await seedIdentity(fixture, ring, keySlots, peerPhone);
    const peerTg = await addEndpointToIdentity(fixture, { identityId: peerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: tgOwn.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: peerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: peerTg.context, proof: makeChannelProof(peerTg.context, peerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const reqMaxLocal = await submitRequest(fixture, ring, keySlots, basics, maxLocal.context, ownerPhone);
    const reqTg = await submitRequest(fixture, ring, keySlots, basics, tgOwn.context, ownerPhone);
    const reqMaxConsented = await submitRequest(fixture, ring, keySlots, basics, maxConsented.context, ownerPhone);

    // D19/D24: LOCAL_ONLY MAX request is visible ONLY on maxLocal, invisible to tgOwn (same identity!) and peerTg (group).
    const maxLocalAuth = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxLocal.context, requestId: reqMaxLocal.requestId, mode: 'READ' }));
    expect(maxLocalAuth.accessBasisKind).toBe('OWN');
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgOwn.context, requestId: reqMaxLocal.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxConsented.context, requestId: reqMaxLocal.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqMaxLocal.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // maxLocal cannot read reqTg or reqMaxConsented because maxLocal binding is LOCAL_ONLY.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxLocal.context, requestId: reqTg.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxLocal.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const maxLocalHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: maxLocal.context, cursor: null }));
    expect(maxLocalHist.items.map((i) => i.publicNumber)).toEqual([reqMaxLocal.publicNumber]);

    // ALLOWED TG & consented MAX ARE visible across channels (OWN) and to group member (GROUP).
    const tgReadsMaxConsented = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgOwn.context, requestId: reqMaxConsented.requestId, mode: 'READ' }));
    expect(tgReadsMaxConsented.accessBasisKind).toBe('OWN');
    const maxConsentedReadsTg = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxConsented.context, requestId: reqTg.requestId, mode: 'READ' }));
    expect(maxConsentedReadsTg.accessBasisKind).toBe('OWN');
    const peerReadsTg = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqTg.requestId, mode: 'READ' }));
    expect(peerReadsTg.accessBasisKind).toBe('GROUP');
    const peerReadsMaxConsented = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqMaxConsented.requestId, mode: 'READ' }));
    expect(peerReadsMaxConsented.accessBasisKind).toBe('GROUP');

    const peerHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: peerTg.context, cursor: null }));
    expect(peerHist.items.map((i) => i.publicNumber)).toContain(reqTg.publicNumber);
    expect(peerHist.items.map((i) => i.publicNumber)).toContain(reqMaxConsented.publicNumber);
    expect(peerHist.items.map((i) => i.publicNumber)).not.toContain(reqMaxLocal.publicNumber);
  });

  it('Q04-12: keeps detached old bot request visible when another active cross-channel binding exists, vs blocks CONSENT_CHANGED and NUMBER_REISSUED', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const ownerPhone = '+79995200001';
    const ownerIdentityId = await seedIdentity(fixture, ring, keySlots, ownerPhone);
    const tgDetached = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const tgConsentRevoked = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const tgReissued = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const tgActive = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });

    const reqDetached = await submitRequest(fixture, ring, keySlots, basics, tgDetached.context, ownerPhone);
    const reqConsentRevoked = await submitRequest(fixture, ring, keySlots, basics, tgConsentRevoked.context, ownerPhone);
    const reqReissued = await submitRequest(fixture, ring, keySlots, basics, tgReissued.context, ownerPhone);

    const peerPhone = '+79995200002';
    const peerIdentityId = await seedIdentity(fixture, ring, keySlots, peerPhone);
    const peerTg = await addEndpointToIdentity(fixture, { identityId: peerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: tgActive.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: peerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: peerTg.context, proof: makeChannelProof(peerTg.context, peerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // Revoke the three old bots with different reasons while tgActive remains ACTIVE.
    await fixture.asRuntime(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'BOT_DETACHED' WHERE id = $1`, [tgDetached.bindingId]);
      await client.query(`UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'CONSENT_CHANGED' WHERE id = $1`, [tgConsentRevoked.bindingId]);
      await client.query(`UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'NUMBER_REISSUED' WHERE id = $1`, [tgReissued.bindingId]);
    });

    // Detached old bot with active cross-channel binding (tgActive) remains visible to group & tgActive.
    const groupRead = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqDetached.requestId, mode: 'READ' }));
    expect(groupRead.accessBasisKind).toBe('GROUP');
    const ownActiveRead = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgActive.context, requestId: reqDetached.requestId, mode: 'READ' }));
    expect(ownActiveRead.accessBasisKind).toBe('OWN');

    // CONSENT_CHANGED & NUMBER_REISSUED are blocked for both group & other active binding.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqConsentRevoked.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqReissued.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgActive.context, requestId: reqConsentRevoked.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgActive.context, requestId: reqReissued.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const peerHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: peerTg.context, cursor: null }));
    expect(peerHist.items.map((i) => i.publicNumber)).toContain(reqDetached.publicNumber);
    expect(peerHist.items.map((i) => i.publicNumber)).not.toContain(reqConsentRevoked.publicNumber);
    expect(peerHist.items.map((i) => i.publicNumber)).not.toContain(reqReissued.publicNumber);
  });

  it('Q04-11: origin.consent_id withdrawal immediately blocks both OWN and GROUP reads', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const ownerPhone = '+79995300001';
    const ownerIdentityId = await seedIdentity(fixture, ring, keySlots, ownerPhone);
    const ownerTg = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const req = await submitRequest(fixture, ring, keySlots, basics, ownerTg.context, ownerPhone);

    const peerPhone = '+79995300002';
    const peerIdentityId = await seedIdentity(fixture, ring, keySlots, peerPhone);
    const peerTg = await addEndpointToIdentity(fixture, { identityId: peerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: ownerTg.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: peerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: peerTg.context, proof: makeChannelProof(peerTg.context, peerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // Both OWN and GROUP succeed before withdrawal.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: ownerTg.context, requestId: req.requestId, mode: 'READ' }))).resolves.toMatchObject({ accessBasisKind: 'OWN' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: req.requestId, mode: 'READ' }))).resolves.toMatchObject({ accessBasisKind: 'GROUP' });

    // Withdraw origin.consent_id.
    const { rows: [origin] } = await fixture.migrator.query<{ consent_id: string }>(
      `SELECT consent_id FROM foundation.request_channel_origins WHERE request_id = $1`,
      [req.requestId],
    );
    await fixture.asRuntime(async (client) => {
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, session_id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
        SELECT $1, c.session_id, c.channel_endpoint_id, c.document_id, c.document_version_id, c.purpose,
               'REVOKED', c.legal_basis, c.source, $3, c.id
          FROM foundation.consent_records c WHERE c.id = $2`,
      [randomUUID(), must(origin, 'origin').consent_id, randomUUID()]);
    });

    // Immediately blocked for BOTH OWN and GROUP.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: ownerTg.context, requestId: req.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: req.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const ownerHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: ownerTg.context, cursor: null }));
    const peerHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: peerTg.context, cursor: null }));
    expect(ownerHist.items.map((i) => i.publicNumber)).not.toContain(req.publicNumber);
    expect(peerHist.items.map((i) => i.publicNumber)).not.toContain(req.publicNumber);
  });

  it('CONSENT_REQUIRED isolates MAX like LOCAL_ONLY and revoking CROSS_CHANNEL_IDENTITY consent blocks cross-channel & group reads', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const ownerPhone = '+79995400001';
    const ownerIdentityId = await seedIdentity(fixture, ring, keySlots, ownerPhone);
    const maxConsentReq = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'MAX', crossMode: 'CONSENT_REQUIRED' });
    const maxConsented = await addEndpointToIdentity(fixture, {
      identityId: ownerIdentityId,
      provider: 'MAX',
      crossMode: 'ALLOWED',
      crossDocVersionId,
    });
    const tgOwn = await addEndpointToIdentity(fixture, { identityId: ownerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });

    const peerPhone = '+79995400002';
    const peerIdentityId = await seedIdentity(fixture, ring, keySlots, peerPhone);
    const peerTg = await addEndpointToIdentity(fixture, { identityId: peerIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: tgOwn.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: peerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: peerTg.context, proof: makeChannelProof(peerTg.context, peerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const reqConsentRequired = await submitRequest(fixture, ring, keySlots, basics, maxConsentReq.context, ownerPhone);
    const reqMaxConsented = await submitRequest(fixture, ring, keySlots, basics, maxConsented.context, ownerPhone);

    // CONSENT_REQUIRED is isolated: visible only on its own endpoint.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxConsentReq.context, requestId: reqConsentRequired.requestId, mode: 'READ' }))).resolves.toMatchObject({ accessBasisKind: 'OWN' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgOwn.context, requestId: reqConsentRequired.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqConsentRequired.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxConsentReq.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Before revoking CROSS_CHANNEL_IDENTITY consent, tgOwn and peerTg can read reqMaxConsented.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgOwn.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).resolves.toMatchObject({ accessBasisKind: 'OWN' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).resolves.toMatchObject({ accessBasisKind: 'GROUP' });

    // Revoke CROSS_CHANNEL_IDENTITY consent on maxConsented.
    await fixture.asRuntime(async (client) => {
      await client.query(`
        INSERT INTO foundation.consent_records
          (id, session_id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
        SELECT $1, c.session_id, c.channel_endpoint_id, c.document_id, c.document_version_id, c.purpose,
               'REVOKED', c.legal_basis, c.source, $3, c.id
          FROM foundation.consent_records c WHERE c.id = $2`,
      [randomUUID(), must(maxConsented.crossConsentId, 'crossConsentId'), randomUUID()]);
    });

    // Cross-channel & group reads are immediately blocked, while origin endpoint OWN still works.
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: tgOwn.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: peerTg.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: maxConsented.context, requestId: reqMaxConsented.requestId, mode: 'READ' }))).resolves.toMatchObject({ accessBasisKind: 'OWN' });
  });

  it('D25_LOCAL (same endpoint only) and D25_CROSS (cross-channel after B31 continuation)', async () => {
    const priorPhone = '+79995500001';
    const newPhone = '+79995500002';
    const priorIdentityId = await seedIdentity(fixture, ring, keySlots, priorPhone);
    const newIdentityId = await seedIdentity(fixture, ring, keySlots, newPhone);

    // 1. D25_LOCAL: epLocal created request under priorIdentityId, then B31-continued to newIdentityId with LOCAL_ONLY binding.
    const epLocal = await addEndpointToIdentity(fixture, { identityId: priorIdentityId, provider: 'MAX', crossMode: 'LOCAL_ONLY' });
    const reqLocal = await submitRequest(fixture, ring, keySlots, basics, epLocal.context, priorPhone);
    const epNewOther = await addEndpointToIdentity(fixture, { identityId: newIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const epOldAnchor = await addEndpointToIdentity(fixture, { identityId: newIdentityId, provider: 'TG', crossMode: 'ALLOWED' });

    await fixture.basis(async (client) => {
      const newBindingId = randomUUID();
      const confId = randomUUID();
      const oldProofId = randomUUID();
      const newProofId = randomUUID();
      const dig = numberDigest(ring, 'SYNTHETIC', normalizeE164(newPhone)).digest;
      const { rows: [periodRow] } = await client.query<{ id: string }>(
        `SELECT id FROM foundation.phone_identity_numbers WHERE identity_id = $1 LIMIT 1`,
        [newIdentityId],
      );
      const periodId = must(periodRow, 'periodRow').id;

      await client.query(`UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'NUMBER_CHANGED' WHERE id = $1`, [epLocal.bindingId]);
      await client.query(`
        INSERT INTO foundation.endpoint_bindings (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
        VALUES ($1, $2, $3, 2, 'ACTIVE', 'LOCAL_ONLY', NULL)`,
      [newBindingId, epLocal.endpointId, newIdentityId]);
      await client.query(`
        INSERT INTO foundation.channel_proofs (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
        VALUES ($1, $2, $3, 'SYNTHETIC_TEST', $4, $5, 'SYNTHETIC', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour', 'FRESH'),
               ($6, $7, $8, 'SYNTHETIC_TEST', $4, $9, 'SYNTHETIC', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour', 'FRESH')`,
      [oldProofId, epOldAnchor.context.connectionId, epOldAnchor.endpointId, dig, randomBytes(32).toString('hex'),
        newProofId, epLocal.context.connectionId, epLocal.endpointId, randomBytes(32).toString('hex')]);
      await client.query(`
        INSERT INTO foundation.channel_link_confirmations
          (id, handoff_digest, new_endpoint_id, old_endpoint_id, new_binding_id, new_binding_version, old_binding_id, old_binding_version,
           number_period_id, number_digest, issued_at, expires_at, state)
        VALUES ($1, $2, $3, $4, $5, 1, $6, 1, $7, $8, clock_timestamp() - interval '1 minute', clock_timestamp() + interval '1 hour', 'ISSUED')`,
      [confId, randomBytes(32), epLocal.endpointId, epOldAnchor.endpointId, epLocal.bindingId, epOldAnchor.bindingId, periodId, dig]);
      await client.query(`
        INSERT INTO foundation.channel_link_proof_presentations (confirmation_id, endpoint_id, proof_id)
        VALUES ($1, $2, $3), ($1, $4, $5)`,
      [confId, epOldAnchor.endpointId, oldProofId, epLocal.endpointId, newProofId]);
      await client.query(`
        UPDATE foundation.channel_link_confirmations
           SET state = 'CONSUMED', consumed_at = clock_timestamp(), new_proof_id = $2, old_proof_id = $3, result_binding_id = $4
         WHERE id = $1`,
      [confId, newProofId, oldProofId, newBindingId]);
      await client.query(`
        INSERT INTO foundation.identity_continuations
          (id, endpoint_id, identity_id, created_identity_id, prior_identity_id, rule, outcome, reason, number_digest,
           proof_id, isolated_binding_id, continuation_binding_id, decided_at)
        VALUES ($1, $2, $3, NULL, $4, 'B31', 'CONTINUED', 'PRIOR_ACCOUNT_CONFIRMED', $5, $6, NULL, $7, clock_timestamp())`,
      [randomUUID(), epLocal.endpointId, newIdentityId, priorIdentityId, dig, newProofId, newBindingId]);
    });

    const d25LocalAuth = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: epLocal.context, requestId: reqLocal.requestId, mode: 'READ' }));
    expect(d25LocalAuth.accessBasisKind).toBe('D25_LOCAL');
    await expect(fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: epNewOther.context, requestId: reqLocal.requestId, mode: 'READ' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 2. D25_CROSS: TG endpoint continued to newIdentityId with ALLOWED crossBasis -> epNewOther reads as D25_CROSS.
    const priorCrossIdentityId = await seedIdentity(fixture, ring, keySlots, '+79995500003');
    const epCross = await addEndpointToIdentity(fixture, { identityId: priorCrossIdentityId, provider: 'TG', crossMode: 'ALLOWED' });
    const reqCross = await submitRequest(fixture, ring, keySlots, basics, epCross.context, '+79995500003');

    await fixture.basis(async (client) => {
      const newBindingId = randomUUID();
      const confId = randomUUID();
      const oldProofId = randomUUID();
      const newProofId = randomUUID();
      const dig = numberDigest(ring, 'SYNTHETIC', normalizeE164(newPhone)).digest;
      const { rows: [periodRow] } = await client.query<{ id: string }>(
        `SELECT id FROM foundation.phone_identity_numbers WHERE identity_id = $1 LIMIT 1`,
        [newIdentityId],
      );
      const periodId = must(periodRow, 'periodRow').id;

      await client.query(`UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'NUMBER_CHANGED' WHERE id = $1`, [epCross.bindingId]);
      await client.query(`
        INSERT INTO foundation.endpoint_bindings (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
        VALUES ($1, $2, $3, 2, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
      [newBindingId, epCross.endpointId, newIdentityId]);
      await client.query(`
        INSERT INTO foundation.channel_proofs (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
        VALUES ($1, $2, $3, 'SYNTHETIC_TEST', $4, $5, 'SYNTHETIC', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour', 'FRESH'),
               ($6, $7, $8, 'SYNTHETIC_TEST', $4, $9, 'SYNTHETIC', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour', 'FRESH')`,
      [oldProofId, epOldAnchor.context.connectionId, epOldAnchor.endpointId, dig, randomBytes(32).toString('hex'),
        newProofId, epCross.context.connectionId, epCross.endpointId, randomBytes(32).toString('hex')]);
      await client.query(`
        INSERT INTO foundation.channel_link_confirmations
          (id, handoff_digest, new_endpoint_id, old_endpoint_id, new_binding_id, new_binding_version, old_binding_id, old_binding_version,
           number_period_id, number_digest, issued_at, expires_at, state)
        VALUES ($1, $2, $3, $4, $5, 1, $6, 1, $7, $8, clock_timestamp() - interval '1 minute', clock_timestamp() + interval '1 hour', 'ISSUED')`,
      [confId, randomBytes(32), epCross.endpointId, epOldAnchor.endpointId, epCross.bindingId, epOldAnchor.bindingId, periodId, dig]);
      await client.query(`
        INSERT INTO foundation.channel_link_proof_presentations (confirmation_id, endpoint_id, proof_id)
        VALUES ($1, $2, $3), ($1, $4, $5)`,
      [confId, epOldAnchor.endpointId, oldProofId, epCross.endpointId, newProofId]);
      await client.query(`
        UPDATE foundation.channel_link_confirmations
           SET state = 'CONSUMED', consumed_at = clock_timestamp(), new_proof_id = $2, old_proof_id = $3, result_binding_id = $4
         WHERE id = $1`,
      [confId, newProofId, oldProofId, newBindingId]);
      await client.query(`
        INSERT INTO foundation.identity_continuations
          (id, endpoint_id, identity_id, created_identity_id, prior_identity_id, rule, outcome, reason, number_digest,
           proof_id, isolated_binding_id, continuation_binding_id, decided_at)
        VALUES ($1, $2, $3, NULL, $4, 'B31', 'CONTINUED', 'PRIOR_ACCOUNT_CONFIRMED', $5, $6, NULL, $7, clock_timestamp())`,
      [randomUUID(), epCross.endpointId, newIdentityId, priorCrossIdentityId, dig, newProofId, newBindingId]);
    });

    const d25CrossAuth = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: epNewOther.context, requestId: reqCross.requestId, mode: 'READ' }));
    expect(d25CrossAuth.accessBasisKind).toBe('D25_CROSS');

    const hist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: epNewOther.context, cursor: null }));
    expect(hist.items.map((i) => i.publicNumber)).toContain(reqCross.publicNumber);
    expect(hist.items.map((i) => i.publicNumber)).not.toContain(reqLocal.publicNumber);
  });

  it('keeps cross-channel OWN read and Q04-12 3(b) group read allowed when origin connection is in maintenance (R2-P2-1)', async () => {
    const ownerPhone = '+79995500101';
    const ownerId = await seedIdentity(fixture, ring, keySlots, ownerPhone);
    const epOrigin = await addEndpointToIdentity(fixture, { identityId: ownerId, provider: 'TG', crossMode: 'ALLOWED' });
    const epSecondBot = await addEndpointToIdentity(fixture, { identityId: ownerId, provider: 'TG', crossMode: 'ALLOWED' });
    const req = await submitRequest(fixture, ring, keySlots, basics, epOrigin.context, ownerPhone);

    const memberPhone = '+79995500102';
    const memberId = await seedIdentity(fixture, ring, keySlots, memberPhone);
    const epMember = await addEndpointToIdentity(fixture, { identityId: memberId, provider: 'TG', crossMode: 'ALLOWED' });

    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: epSecondBot.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('expected fresh invite'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: epMember.context, proof: makeChannelProof(epMember.context, memberPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const { rows: [ctlProbe] } = await fixture.migrator.query<{ present: boolean }>(
      `SELECT to_regclass('foundation.channel_connection_controls') IS NOT NULL AS present`,
    );
    if (ctlProbe?.present) {
      await fixture.migrator.query(
        `INSERT INTO foundation.channel_connection_controls (connection_id, maintenance, maintenance_reason)
         VALUES ($1::uuid, true, 'synthetic-maintenance')
         ON CONFLICT (connection_id) DO UPDATE
           SET maintenance = EXCLUDED.maintenance,
               maintenance_reason = EXCLUDED.maintenance_reason,
               row_version = foundation.channel_connection_controls.row_version + 1`,
        [epOrigin.context.connectionId],
      );
    }

    const ownRead = await fixture.asRuntime((c) =>
      authorizeClientRead(c, gate, { context: epSecondBot.context, requestId: req.requestId, mode: 'READ' }),
    );
    expect(ownRead.accessBasisKind).toBe('OWN');

    const groupRead = await fixture.asRuntime((c) =>
      authorizeClientRead(c, gate, { context: epMember.context, requestId: req.requestId, mode: 'READ' }),
    );
    expect(groupRead.accessBasisKind).toBe('GROUP');

    const groupHist = await fixture.asRuntime((c) =>
      readGroupHistory(c, { ring, gate }, { context: epMember.context, cursor: null }),
    );
    expect(groupHist.items.map((i) => i.publicNumber)).toContain(req.publicNumber);
  });
});
