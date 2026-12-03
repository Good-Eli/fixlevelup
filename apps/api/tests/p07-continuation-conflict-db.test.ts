/** P07-02a · continuation conflicts against real PostgreSQL (contract §3.5, §10). */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { activeBindingOf, confirmedOriginOwnership, decideContinuation, openPeriodOf,
  recordReissue } from '../src/requests/identity/continuation.js';
import type { ChannelClaim, ContinuationPorts, ReissueVerdict } from '../src/requests/identity/continuation.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { requireProof } from '../src/requests/intake/channel.js';
import type { RequestFailureCode } from '../src/requests/intake/errors.js';
import {
  bindEndpoint, createChannelConsent, createChannelRequest, createConnection, createEndpoint, createIdentity,
  createProof, createRequestWithEvent, p07DatabaseIntegration, startP07Database,
} from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

function keySlots(): PayloadKeySlots & { readonly written: number } {
  const written: { key: string }[] = [];
  return { environment: 'SYNTHETIC', written: 0,
    create: (ref, wrap) => { written.push({ key: `${ref.cellId}:${wrap.keyId}` }); return Promise.resolve(); },
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

const ENVIRONMENT = 'SYNTHETIC';
const ports: ContinuationPorts = { ring: ring(), keySlots: keySlots(),
  activityPolicy: () => ({ months: 6, revision: 'test-v1' }) };

function proofFor(connectionId: string, subject: string, number: string): P07ChannelProof {
  const now = Date.now();
  return { provider: 'TG', connectionId, subject, method: 'TG_CONTACT_REQUEST', number,
    payloadSha256: randomBytes(32).toString('hex'), issuedAt: new Date(now - 60_000).toISOString(),
    admission: { receivedAt: new Date(now - 30_000).toISOString(),
      validUntil: new Date(now + 600_000).toISOString(), fresh: true },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } };
}

async function expectRefusal(run: () => Promise<unknown>, code: RequestFailureCode): Promise<void> {
  const result = run();
  await expect(result).rejects.toBeInstanceOf(RequestFailure);
  await expect(result).rejects.toHaveProperty('code', code);
}

function digestOf(raw: string) {
  return numberDigest(ports.ring, ENVIRONMENT, normalizeE164(raw));
}

p07DatabaseIntegration('P07 continuation conflicts', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;

  beforeAll(async () => {
    fixture = await startP07Database();
    connection = await fixture.basis((client) => createConnection(client));
  });
  afterAll(async () => { await fixture.close(); });

  function claimFor(subject: string, number: string): ChannelClaim {
    const context: P07ChannelContext = { provider: 'TG', connectionId: connection.id, subject,
      displayName: 'Клиент', environment: ENVIRONMENT };
    return { context, proof: proofFor(connection.id, subject, number) };
  }

  async function openOwnership(raw: string) {
    const { digest, keyId } = digestOf(raw);
    return fixture.basis((client) => createIdentity(client, { digest, digestKeyId: keyId }));
  }

  // Snapshot committed state: the resolver runs in the caller's transaction and a refusal rolls it back.
  async function counts() {
    const { rows: [row] } = await fixture.migrator.query<{ identities: number; bindings: number;
      decisions: number; proofs: number; activity: number }>(`
      SELECT (SELECT count(*) FROM foundation.phone_identities)::int AS identities,
             (SELECT count(*) FROM foundation.endpoint_bindings)::int AS bindings,
             (SELECT count(*) FROM foundation.identity_continuations)::int AS decisions,
             (SELECT count(*) FROM foundation.channel_proofs)::int AS proofs,
             (SELECT count(*) FROM foundation.identity_activity)::int AS activity`);
    return row;
  }

  /**
   * §2.4: the real А1 basis, not a scripted stub.
   *
   * It must be built from confirmed evidence only: an origin whose binding is still the
   * ACTIVE binding of that endpoint and identity, and whose proof carries the presented
   * number's digest. A foreign endpoint contributes nothing, so the ordinary decision
   * stands instead of a conflict the caller cannot justify.
   */
  it('derives the А1 ownership basis from confirmed origin evidence only', async () => {
    const claim = claimFor('tg-confirmed-owner', '+12025550111');
    const owner = await openOwnership(claim.proof.number);
    const claimNumber = requireProof(ports.ring, claim.context, claim.proof);
    const endpointId = await createEndpoint(fixture.migrator, connection,
      `tg-owner-${randomUUID()}`);
    const bindingId = await bindEndpoint(fixture.migrator, { endpointId,
      identityId: owner.identityId, provider: connection.provider });
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId });
    const proofId = randomUUID();
    await createChannelRequest(fixture, { connectionId: connection.id, endpointId,
      identityId: owner.identityId, bindingId, proofId, consentId,
      numberDigest: digestOf(claim.proof.number).digest });
    // The basis names the identity the confirmed edge belongs to.
    expect(await fixture.basis((client) => confirmedOriginOwnership().resolve(client, {
      number: claimNumber, endpointId }))).toEqual({ kind: 'SINGLE', identityId: owner.identityId });
    // An endpoint with no confirmed edge contributes NO basis, so P07-02 decides normally
    // instead of being handed a conflict it cannot justify.
    const stranger = await createEndpoint(fixture.migrator, connection, `tg-stranger-${randomUUID()}`);
    expect(await fixture.basis((client) => confirmedOriginOwnership().resolve(client, {
      number: claimNumber, endpointId: stranger }))).toBeUndefined();
    // A different number has no confirmed edge either: the digest is part of the basis.
    expect(await fixture.basis((client) => confirmedOriginOwnership().resolve(client, {
      number: { ...claimNumber, digest: digestOf('+12025550199').digest }, endpointId })))
      .toBeUndefined();
    // The endpoint is then re-bound to a DIFFERENT identity: the confirmed edge still names
    // the old owner, so the basis must report the conflict instead of answering for the
    // newcomer (§3.5). This is the case the resolver refuses as IDENTITY_CONFLICT.
    const intruder = await fixture.basis((client) => createIdentity(client, {
      digest: digestOf('+12025550188').digest, digestKeyId: 'digest-2026-01' }));
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings
        SET state='REVOKED', binding_version=binding_version+1, revoke_reason='CUSTOMER'
        WHERE id=$1`, [bindingId]);
    });
    await bindEndpoint(fixture.migrator, { endpointId, identityId: intruder.identityId,
      provider: connection.provider });
    expect(await fixture.basis((client) => confirmedOriginOwnership().resolve(client, {
      number: claimNumber, endpointId })))
      .toEqual({ kind: 'FOREIGN', identityId: owner.identityId });
  });

  it('isolates a never-bound endpoint when only the ownership basis is ambiguous', async () => {
    const claim = claimFor('tg-ambiguous-owner', '+12025550101');
    const owner = await openOwnership(claim.proof.number);
    const state = await fixture.asRuntime((client) => decideContinuation(client, {
      ...ports, ownership: { resolve: () => Promise.resolve({ kind: 'AMBIGUOUS' }) },
    }, { claim }));

    expect(state.result).toMatchObject({ outcome: 'ISOLATED', rule: 'B3', reason: 'AMBIGUOUS' });
    expect(state.identityCreated).toBe(true);
    expect(state.result.identityId).not.toBe(owner.identityId);
    const { rows: [stored] } = await fixture.migrator.query<Record<string, unknown>>(`SELECT d.outcome,d.rule,d.reason,d.identity_id,
        b.cross_channel_mode,b.cross_channel_basis,b.cross_channel_consent_id,
        EXISTS (SELECT FROM foundation.phone_identity_numbers n
          WHERE n.identity_id=i.id AND n.valid_to IS NULL) AS owns_number
      FROM foundation.identity_continuations d
      JOIN foundation.endpoint_bindings b ON b.id=d.isolated_binding_id
        AND b.endpoint_id=d.endpoint_id AND b.identity_id=d.created_identity_id AND b.state='ACTIVE'
      JOIN foundation.phone_identities i ON i.id=d.created_identity_id
      WHERE d.id=$1 AND b.id=$2 AND i.id=$3`, [state.isolatedDecisionId, state.bindingId, state.result.identityId]);
    expect(stored).toEqual({ outcome: 'ISOLATED', rule: 'B3', reason: 'AMBIGUOUS', identity_id: null,
      cross_channel_mode: 'LOCAL_ONLY', cross_channel_basis: null, cross_channel_consent_id: null, owns_number: false });
    expect(await fixture.asRuntime((client) => openPeriodOf(client, state.number)))
      .toMatchObject({ id: owner.numberId, identityId: owner.identityId });
  });

  it('refuses contradictory proof without committing identity, binding, decision or proof', async () => {
    const claim = claimFor('tg-conflicting-evidence', '+12025550102');
    await openOwnership(claim.proof.number);
    await fixture.basis(async (client) => {
      const endpointId = await createEndpoint(client, connection, claim.context.subject);
      await createProof(client, { connection, endpointId, method: 'TG_CONTACT_REQUEST',
        digest: digestOf('+12025550199').digest });
    });
    const before = await counts();

    await expectRefusal(() => fixture.asRuntime((client) => decideContinuation(client, ports,
      { claim, conflictingEvidence: true })), 'CHANNEL_PROOF_STALE');
    expect(await counts()).toEqual(before);
  });

  it('refuses an incompatible active binding without committing partial writes', async () => {
    const claim = claimFor('tg-incompatible-binding', '+12025550103');
    const owner = await openOwnership(claim.proof.number);
    const other = await openOwnership('+12025550198');
    const { endpointId, bindingId } = await fixture.basis(async (client) => {
      const endpointId = await createEndpoint(client, connection, claim.context.subject);
      const bindingId = await bindEndpoint(client, { endpointId, identityId: other.identityId, provider: 'TG' });
      return { endpointId, bindingId };
    });
    const before = await counts();

    await expectRefusal(() => fixture.asRuntime((client) => decideContinuation(client, {
      ...ports, ownership: { resolve: () => Promise.resolve({ kind: 'FOREIGN', identityId: owner.identityId }) },
    }, { claim })), 'IDENTITY_CONFLICT');
    expect(await counts()).toEqual(before);
    expect(await fixture.asRuntime((client) => activeBindingOf(client, endpointId)))
      .toMatchObject({ id: bindingId, identityId: other.identityId });
  });

  it('returns BINDING_REVOKED without restoring an endpoint whose binding was revoked', async () => {
    const claim = claimFor('tg-revoked-binding', '+12025550104');
    const owner = await openOwnership(claim.proof.number);
    const endpointId = await fixture.basis(async (client) => {
      const endpointId = await createEndpoint(client, connection, claim.context.subject);
      const bindingId = await bindEndpoint(client, { endpointId, identityId: owner.identityId, provider: 'TG' });
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED', revoke_reason='CUSTOMER'
        WHERE id=$1`, [bindingId]);
      return endpointId;
    });
    const before = await counts();

    await expectRefusal(() => fixture.asRuntime((client) => decideContinuation(client, ports, { claim })),
      'BINDING_REVOKED');
    expect(await counts()).toEqual(before);
    expect(await fixture.asRuntime((client) => activeBindingOf(client, endpointId))).toBeUndefined();
  });

  it('isolates a new endpoint after reissue and refuses the previous isolated endpoint', async () => {
    const raw = '+12025550105';
    const owner = await openOwnership(raw);
    const oldClaim = claimFor('tg-previous-isolation', raw);
    const previous = await fixture.asRuntime((client) => decideContinuation(client, ports, { claim: oldClaim }));
    expect(previous.result).toMatchObject({ outcome: 'ISOLATED', rule: 'B3' });
    expect(await fixture.asRuntime((client) => activeBindingOf(client, previous.endpointId)))
      .toMatchObject({ id: previous.bindingId });

    const newOwnerClaim = claimFor('tg-confirmed-new-owner', raw);
    const endpointId = await fixture.basis((client) => createEndpoint(client, connection, newOwnerClaim.context.subject));
    const requestId = await createRequestWithEvent(fixture);
    const verdict: ReissueVerdict = { requestId, endpointId, staffId: fixture.staffId, cityId: fixture.cityId,
      evidenceRef: randomUUID(), oldNumberId: owner.numberId, numberDigest: previous.number.digest,
      digestKeyId: previous.number.keyId };
    const reissued = await fixture.asRuntime((client) => recordReissue(client, {
      ...ports,
      reissueEvidence: {
        permitsCity: (_client, staffId, cityId) =>
          Promise.resolve(staffId === verdict.staffId && cityId === verdict.cityId),
        verify: (_client, input) =>
          Promise.resolve(input.evidenceRef === verdict.evidenceRef ? verdict : undefined),
      },
    }, { requestId, evidenceRef: verdict.evidenceRef, staffId: verdict.staffId, key: randomUUID(), newOwnerClaim }));
    const next = await fixture.asRuntime((client) => decideContinuation(client, ports,
      { claim: claimFor('tg-after-reissue', raw) }));
    expect(next.result).toMatchObject({ outcome: 'ISOLATED', rule: 'B4', reason: 'REISSUED' });
    expect(next.result.identityId).not.toBe(previous.result.identityId);
    expect(next.result.identityId).not.toBe(reissued.newIdentityId);

    // A2 also calls this resolver before inserting the origin: a fresh proof cannot reuse the old B3 basis.
    await expectRefusal(() => fixture.asRuntime((client) => decideContinuation(client, ports,
      { claim: claimFor(oldClaim.context.subject, raw) })), 'BINDING_REVOKED');
    expect(await fixture.asRuntime((client) => activeBindingOf(client, previous.endpointId))).toBeUndefined();
  });
});
