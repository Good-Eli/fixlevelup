/** P07-02a · A2 on isolated histories, including the deferred request effect guard. */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelForm, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { readChannelPage } from '../src/requests/history/store.js';
import { actorOf, identityContinuationApi } from '../src/requests/identity/api.js';
import { identityHoldsOpenPeriod } from '../src/requests/identity/continuation.js';
import { numberDigest } from '../src/requests/identity/number.js';
import { currentCity } from '../src/requests/intake/basis.js';
import { applyChannelSubmit, channelFingerprintBody, resolveChannelSource } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { createRequestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { decide } from '../src/requests/workflow/registry.js';
import {
  bindEndpoint, createCatalog, createChannelConsent, createChannelRequest, createConnection, createEndpoint,
  createIdentity, createProof, p07DatabaseIntegration, startP07Database,
} from './p07-fixture.js';
import type { ConnectionRow, P07Fixture, Sql } from './p07-fixture.js';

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
const keySlots: PayloadKeySlots = { environment: STORAGE_ENVIRONMENT, create: () => Promise.resolve(),
  read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
const snapshots = { ring: KEYS, environment: STORAGE_ENVIRONMENT, keySlots };

interface Origin {
  readonly endpointId: string;
  readonly identityId: string;
  readonly bindingId: string;
  readonly consentId: string;
  readonly proofId: string;
}

p07DatabaseIntegration('P07 A2 for isolated histories', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let catalog: Awaited<ReturnType<typeof createCatalog>>;
  let ports: ChannelSubmitPorts;

  beforeAll(async () => {
    fixture = await startP07Database();
    connection = await fixture.basis((client) => createConnection(client));
    catalog = await createCatalog(fixture);
    ports = {
      ring: KEYS,
      keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: currentCity,
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const result = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
          type: null, branch: 'MESSENGER' });
        return result.decision === 'EXECUTABLE' ? result.target ?? 'NEW' : null;
      },
      aggregate: async (client, { row, contact, form, timezone }) => {
        const { current_contact_revision_id: contactId, current_address_revision_id: addressId,
          current_appliance_revision_id: applianceId, current_preference_revision_id: preferenceId } = row;
        if (!contactId || !addressId || !applianceId || !preferenceId) { throw new Error('Missing revision ids'); }
        await writeContact(client, snapshots, row.id, contactId, 1, 'MESSENGER', contact);
        await writeAddress(client, snapshots, row, addressId, 1, form.address);
        await writeAppliance(client, snapshots, row.id, applianceId, 1, form.appliance, form.fault);
        await writeChannelPreference(client, row.id, preferenceId, 1, 'MESSENGER', timezone,
          form.preferredWindows ?? []);
      },
    };
  });
  afterAll(async () => { await fixture.close(); });

  function proofFor(subject: string, number: string): P07ChannelProof {
    const now = Date.now();
    return { provider: 'TG', connectionId: connection.id, subject, method: 'TG_CONTACT_REQUEST', number,
      payloadSha256: randomBytes(32).toString('hex'), issuedAt: new Date(now - 60_000).toISOString(),
      admission: { receivedAt: new Date(now - 30_000).toISOString(),
        validUntil: new Date(now + 600_000).toISOString(), fresh: true },
      senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } };
  }

  function formFor(): P07ChannelForm {
    return { appliance: { categoryId: catalog.categoryId, modelText: 'Стиральная машина' },
      fault: { faultIds: [catalog.faultId], description: 'Не сливает воду' },
      address: { street: 'Ленина', building: '1' }, noCall: true,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() } };
  }

  function submit(subject: string, number: string) {
    const channel: P07ChannelContext = { provider: 'TG', connectionId: connection.id, subject,
      environment: ENVIRONMENT, displayName: 'Клиент' };
    return fixture.asRuntime(async (client) => {
      const result = await applyChannelSubmit(client, ports, { channel, proof: proofFor(subject, number),
        idempotencyKey: randomUUID(), form: formFor() });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return result;
    });
  }

  async function insertOrigin(client: Sql, requestId: string, origin: Origin): Promise<void> {
    await client.query(`INSERT INTO foundation.request_channel_origins
      (request_id,provider,connection_id,endpoint_id,identity_id,binding_id,consent_id,proof_id)
      VALUES ($1,'TG',$2,$3,$4,$5,$6,$7)`, [requestId, connection.id,
      origin.endpointId, origin.identityId, origin.bindingId, origin.consentId, origin.proofId]);
  }

  async function submitIsolated(subject: string, number: string) {
    const { digest, keyId } = numberDigest(KEYS, ENVIRONMENT, number);
    const owner = await fixture.basis(async (client) => {
      const owner = await createIdentity(client, { digest, digestKeyId: keyId });
      await client.query(`INSERT INTO foundation.identity_activity (identity_id,last_qualified_at)
        VALUES ($1,'2020-01-01T00:00:00Z')`, [owner.identityId]);
      return owner;
    });
    const { receipt, replayed } = await submit(subject, number);
    const { rows: [origin] } = await fixture.migrator.query<Origin>(`SELECT endpoint_id AS "endpointId",
        identity_id AS "identityId", binding_id AS "bindingId", consent_id AS "consentId", proof_id AS "proofId"
      FROM foundation.request_channel_origins WHERE request_id=$1`, [receipt.requestId]);
    if (!origin) { throw new Error('Missing origin of committed A2 request'); }
    return { owner, receipt, replayed, origin };
  }

  it('commits an A2 request in the B3 history without acquiring the number', async () => {
    const { owner, receipt, replayed, origin } = await submitIsolated('tg-a2-isolated', '+12025550111');
    expect(replayed).toBe(false);
    expect(origin.identityId).not.toBe(owner.identityId);
    expect(await fixture.asRuntime((client) => identityHoldsOpenPeriod(client, origin.identityId))).toBe(false);
    expect(await fixture.asRuntime((client) => identityHoldsOpenPeriod(client, owner.identityId))).toBe(true);

    const { rows: [evidence] } = await fixture.migrator.query<Record<string, unknown>>(`SELECT r.status,b.state,b.cross_channel_mode,
        d.rule,d.outcome,d.reason,p.state AS proof_state,p.consumed_by_request_id,
        call.mode AS call_mode,call.source AS call_source
      FROM foundation.requests r
      JOIN foundation.request_channel_origins o ON o.request_id=r.id
      JOIN foundation.endpoint_bindings b ON b.id=o.binding_id
      JOIN foundation.identity_continuations d ON d.isolated_binding_id=b.id AND d.proof_id=o.proof_id
      JOIN foundation.channel_proofs p ON p.id=o.proof_id
      JOIN foundation.request_call_policies call ON call.request_id=r.id AND call.event_id=$2
      WHERE r.id=$1`, [receipt.requestId, receipt.eventId]);
    expect(evidence).toEqual({ status: 'NEW', state: 'ACTIVE', cross_channel_mode: 'LOCAL_ONLY', rule: 'B3',
      outcome: 'ISOLATED', reason: 'STALE_ACTIVITY', proof_state: 'CONSUMED', consumed_by_request_id: receipt.requestId,
      call_mode: 'DO_NOT_CALL', call_source: 'CUSTOMER_CHANNEL' });
  });

  it('returns the isolated endpoint’s request but not the number owner’s history', async () => {
    const { owner, receipt, origin } = await submitIsolated('tg-a2-local-history', '+12025550112');
    // Seed this projection after A2 so an OPEN owner request cannot trigger B2 instead of isolation.
    const ownerEndpointId = await createEndpoint(fixture.migrator, connection, 'tg-a2-number-owner');
    const ownerBindingId = await bindEndpoint(fixture.migrator, { endpointId: ownerEndpointId,
      identityId: owner.identityId, provider: 'TG' });
    const ownerConsentId = await createChannelConsent(fixture.migrator, fixture, { endpointId: ownerEndpointId });
    // An origin is admitted only inside a reviewed chain, so the owner's request is the
    // fixture's complete C `CreateRepair` aggregate: the owner holds the open period of
    // this number, which is exactly the chain the guard re-checks.
    const ownerProofId = randomUUID();
    const ownerRequestId = await createChannelRequest(fixture, { connectionId: connection.id,
      endpointId: ownerEndpointId, identityId: owner.identityId, bindingId: ownerBindingId,
      proofId: ownerProofId, consentId: ownerConsentId, numberDigest: owner.digest, provider: 'TG' });
    const ownerOrigin = { endpointId: ownerEndpointId, bindingId: ownerBindingId, consentId: ownerConsentId,
      proofId: ownerProofId, identityId: owner.identityId };
    const { rows: [ownerRequest] } = await fixture.migrator.query<{ public_number: string }>(
      'SELECT public_number::text FROM foundation.requests WHERE id=$1', [ownerRequestId]);
    if (!ownerRequest) { throw new Error('Missing owner request'); }

    const [ownPage, isolatedPage] = await fixture.asRuntime(async (client) => [
      await readChannelPage(client, { ...ownerOrigin, mode: 'ALLOWED', position: null, limit: 20 }),
      await readChannelPage(client, { ...origin, mode: 'LOCAL_ONLY', position: null, limit: 20 }),
    ] as const);
    expect(ownPage.items.map((item) => item.publicNumber)).toEqual([ownerRequest.public_number]);
    expect(isolatedPage.items.map((item) => item.publicNumber)).toEqual([receipt.publicNumber]);
  });

  it('rejects a channel origin whose proof digest does not match the isolation decision', async () => {
    const number = '+12025550113';
    const { owner, origin } = await submitIsolated('tg-a2-forged-origin', number);
    const wrongDigest = numberDigest(KEYS, ENVIRONMENT, '+12025550196').digest;

    // A staff-event fixture cannot reach this guard branch. Build a complete C/CreateRepair
    // aggregate and vary only the proof digest; the savepoint keeps both trials out of history.
    const trial = (digest: Buffer, expectMismatch: boolean) => fixture.asRuntime(async (client) => {
      await client.query('SAVEPOINT a2_guard_trial');
      const form = formFor();
      const city = await currentCity(client);
      const row = await createRequestRow(client, { id: randomUUID(), customerId: randomUUID(), cityId: city.cityId,
        cityVersionId: city.cityVersionId, policyId: fixture.policyId, type: 'REPAIR', status: 'NEW',
        revisions: { contact: randomUUID(), address: randomUUID(), appliance: randomUUID(),
          preference: randomUUID(), assessment: null } });
      await ports.aggregate(client, { row, contact: { name: 'Клиент', phone: number }, form, timezone: city.timezone });
      const source = await resolveChannelSource(client, 'TG');
      await client.query(`INSERT INTO foundation.request_intake_provenance (request_id,source_entry_id,source_version_id)
        VALUES ($1,$2,$3)`, [row.id, source.entryId, source.versionId]);
      const proofId = await createProof(client, { connection, endpointId: origin.endpointId, digest, method: 'TG_CONTACT_REQUEST' });
      await insertOrigin(client, row.id, { ...origin, proofId });
      await client.query(`UPDATE foundation.channel_proofs SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1`,
        [proofId, row.id]);
      const eventId = randomUUID();
      await writeEffect(client, KEYS, row, { actor: { kind: 'C', id: origin.endpointId }, command: 'CreateRepair',
        key: randomUUID(), target: null, match: null, body: channelFingerprintBody(form) }, eventId, randomUUID());
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [row.id, eventId]);
      const flush = client.query('SET CONSTRAINTS ALL IMMEDIATE');
      if (expectMismatch) {
        await expect(flush).rejects.toMatchObject({ code: '23514', message: 'Incomplete channel intake for a customer repair' });
      } else {
        await flush;
      }
      await client.query('ROLLBACK TO SAVEPOINT a2_guard_trial');
    });
    await trial(owner.digest, false);
    await trial(wrongDigest, true);
  });

  it('does not create another A2 request after the isolated binding is revoked', async () => {
    const subject = 'tg-a2-revoked';
    const number = '+12025550114';
    const { receipt, origin } = await submitIsolated(subject, number);
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED', revoke_reason='CUSTOMER'
        WHERE id=$1`, [origin.bindingId]);
    });
    const snapshot = () => fixture.migrator.query<{ requests: number; origins: number }>(`
      SELECT (SELECT count(*) FROM foundation.requests)::int AS requests,
             (SELECT count(*) FROM foundation.request_channel_origins)::int AS origins`);
    const { rows: before } = await snapshot();
    const attempt = submit(subject, number);
    await expect(attempt).rejects.toBeInstanceOf(RequestFailure);
    await expect(attempt).rejects.toHaveProperty('code', 'BINDING_REVOKED');
    expect((await snapshot()).rows).toEqual(before);
    const { rows } = await fixture.migrator.query<{ request_id: string }>(
      'SELECT request_id FROM foundation.request_channel_origins WHERE endpoint_id=$1', [origin.endpointId]);
    expect(rows).toEqual([{ request_id: receipt.requestId }]);
  });

  it('replays the same A2 key after Б3.1, and stops once the binding is revoked', async () => {
    const subject = 'tg-a2-replay';
    const number = '+1202555' + String(Math.floor(Math.random() * 10_000)).padStart(4, '0');
    const { owner, origin } = await submitIsolated(subject, number);
    // The SAME key must be answered from the journal, not executed twice.
    const channel: P07ChannelContext = { provider: 'TG', connectionId: connection.id, subject,
      environment: ENVIRONMENT, displayName: 'Клиент' };
    const key = randomUUID();
    const first = await fixture.asRuntime(async (client) => {
      const result = await applyChannelSubmit(client, ports, { channel,
        proof: proofFor(subject, number), idempotencyKey: key, form: formFor() });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return result;
    });
    const oldChannel = { ...channel, subject: 'tg-a2-previous' };
    await fixture.basis(async (client) => {
      const endpointId = await createEndpoint(client, connection, oldChannel.subject);
      await bindEndpoint(client, { endpointId, identityId: owner.identityId, provider: 'TG' });
    });
    const api = identityContinuationApi(fixture.runtime, {
      ...ports, staffCapability: { permits: () => Promise.resolve(false) },
    });
    const currentActor = actorOf(channel);
    const previousActor = actorOf(oldChannel);
    const { pairHandle } = await api.prepareLinkHandoff(currentActor, { context: channel, proof: proofFor(subject, number) });
    const { confirmationId } = await api.issueLinkConfirmation(previousActor, { pairHandle, key: randomUUID() });
    async function freshClaim(context: P07ChannelContext, raw: string) {
      const { rows: [clock] } = await fixture.migrator.query<{ now: string }>(
        'SELECT ceil(extract(epoch FROM clock_timestamp()) * 1000)::text AS now');
      const now = Number(clock?.now);
      const proof = { ...proofFor(context.subject, raw), issuedAt: new Date(now).toISOString(),
        admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60_000).toISOString(),
          fresh: true } };
      return { context, proof };
    }
    for (const context of [channel, oldChannel]) {
      await api.presentLinkProof(actorOf(context), { confirmationId, claim: await freshClaim(context, number) });
    }
    const linked = await api.completeLinkConfirmation(previousActor, { confirmationId, key: randomUUID() });
    const repeat = () => fixture.asRuntime((client) => applyChannelSubmit(client, ports, { channel,
      proof: proofFor(subject, number), idempotencyKey: key, form: formFor() }));
    await expect(repeat()).resolves.toMatchObject({ replayed: true, receipt: { requestId: first.receipt.requestId } });
    const changed = await api.replaceNumber(currentActor, { expectedBindingVersion: linked.bindingVersion,
      newClaim: await freshClaim(channel, '+12026660088'), key: randomUUID() });
    await expect(repeat()).resolves.toMatchObject({ replayed: true, receipt: { requestId: first.receipt.requestId } });

    // A hard revocation of the successor ends the replay.
    await fixture.basis((client) => client.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED',revoke_reason='CUSTOMER' WHERE id=$1`, [changed.bindingId]));
    await expect(repeat()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(owner.identityId).not.toBe(origin.identityId);
  });
});
