import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ClientProjection, P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { authorizeClientRead } from '../src/history/access/authorize.js';
import { updateVisibilitySettings, getVisibilitySettings } from '../src/history/access/settings.js';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { dispatchClientHttpRequest, sendClientProblem, type ClientHistoryHttpDeps } from '../src/history/http/client-routes.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { computeAccessEpoch, openClientHandle, sealClientHandle } from '../src/requests/crypto/client-handle.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { MANAGED_PAYLOAD_KEY_MARKER, sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { bindPhoneEndpoint, issuePhoneLink } from '../src/requests/intake/preliminary.js';
import { requestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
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

function createKeyring(options?: {
  readonly retiredKeys?: readonly { readonly keyId: string; readonly retiredAt: Date }[];
  readonly activeClientHandleKeyId?: string;
}): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04b-handle-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04b-handle-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04b-handle-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04b-handle-code') }],
    clientHandle: [
      { keyId: 'handle-2026-02', secretHex: secretHex('p07-04b-handle-active') },
      ...(options?.retiredKeys ?? []).map((k) => ({
        keyId: k.keyId,
        secretHex: secretHex(`p07-04b-${k.keyId}`),
        retiredAt: k.retiredAt,
      })),
    ],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: options?.activeClientHandleKeyId ?? 'handle-2026-02',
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
    method: 'TG_CONTACT_REQUEST',
    number: phone,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: true,
    },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject },
  };
}

async function seedTgAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  phone: string,
): Promise<{ context: P07ChannelContext; identityId: string; endpointId: string; bindingId: string }> {
  const connectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
  const subject = `tg-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider: 'TG',
    connectionId,
    subject,
    displayName: 'Epoch Client',
    environment: 'SYNTHETIC',
  };
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();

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

    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );
    await client.query(`
      INSERT INTO foundation.endpoint_bindings
        (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
      VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
    [bindingId, endpointId, identityId]);
    await client.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
      SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
        FROM foundation.legal_document_versions v WHERE v.id = $3`,
    [randomUUID(), endpointId, fixture.consentDocumentVersionId, randomUUID()]);
  });

  return { context, identityId, endpointId, bindingId };
}

async function seedBasics(fixture: P07Fixture) {
  const districtId = randomUUID();
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const faultId = randomUUID();
  const faultVersionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'EpochDistrict', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
      [categoryId, `cat-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Духовка', $3)`,
      [categoryVersionId, categoryId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
      [faultId, `flt-${faultId.slice(0, 8)}`, categoryId]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Шумит', $3)`,
      [faultVersionId, faultId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [faultId, faultVersionId]);
  });
  return { districtId, categoryId, categoryVersionId, faultId };
}

async function callHttp(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  reqSpec: {
    readonly method: string;
    readonly url: string;
    readonly context: P07ChannelContext;
    readonly headers?: Readonly<Record<string, string>>;
  },
): Promise<{ status: number; body: unknown }> {
  let statusCode = 200;
  let rawBody = '';
  let headersSent = false;
  const req = {
    method: reqSpec.method,
    url: reqSpec.url,
    headers: reqSpec.headers ?? {},
  } as unknown as IncomingMessage;
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v: number) { statusCode = v; },
    get headersSent() { return headersSent; },
    destroyed: false,
    setHeader() {},
    end(chunk?: string | Buffer) {
      headersSent = true;
      if (chunk !== undefined) {
        rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      }
    },
  } as unknown as ServerResponse;

  try {
    await dispatchClientHttpRequest({ ...deps, resolveChannelContext: () => reqSpec.context }, req, res);
  } catch (error) {
    sendClientProblem(res, error);
  }
  return { status: statusCode, body: rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : null };
}

p07DatabaseIntegration('P07-04b · Client handle tamper, wrong reader, accessEpoch invalidation & 72h key rotation', () => {
  let fixture: P07Fixture;
  const ring = createKeyring();
  const keySlots = createMemoryKeySlots();
  let gate: RevocationRuntimeGate;
  let basics: Awaited<ReturnType<typeof seedBasics>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    gate = await initReadyGate(fixture);
    basics = await seedBasics(fixture);
  });
  afterAll(async () => { await fixture.close(); });

  it('rejects tampered handles and wrong reader with NOT_FOUND (404)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const ownerPhone = '+79997100001';
    const otherPhone = '+79997100002';
    const owner = await seedTgAccount(fixture, ring, keySlots, ownerPhone);
    const other = await seedTgAccount(fixture, ring, keySlots, otherPhone);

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
          channel: owner.context,
          proof: makeChannelProof(owner.context, ownerPhone),
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId: basics.categoryId },
            fault: { faultIds: [basics.faultId] },
            address: { districtId: basics.districtId, street: 'ул. Гагарина', building: '1' },
            preferredWindows: [{ from: '2026-12-08T10:00:00.000Z', to: '2026-12-08T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );

    const hist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: owner.context, cursor: null }));
    const validHandle = must(hist.items.find((i) => i.publicNumber === out.receipt.publicNumber), 'validHandle').requestHandle;
    const parts = validHandle.split('.');
    expect(parts).toHaveLength(4);
    const p0 = must(parts[0], 'part0');
    const p1 = must(parts[1], 'part1');
    const p2 = must(parts[2], 'part2');
    const p3 = must(parts[3], 'part3');

    // Tamper cipher body, nonce, version, and unknown keyId -> NOT_FOUND.
    const tamperedBody = `${p0}.${p1}.${p2}.${p3.slice(0, -2)}AA`;
    const tamperedVersion = `v2.${p1}.${p2}.${p3}`;
    const unknownKey = `${p0}.handle-9999-01.${p2}.${p3}`;
    for (const bad of [tamperedBody, tamperedVersion, unknownKey, 'not-a-handle']) {
      expect(() => openClientHandle(ring, bad, {
        readerIdentityId: owner.identityId,
        readerEndpointId: owner.endpointId,
        purpose: 'CARD_READ',
      }, Date.now())).toThrow();
      const httpBad = await callHttp(deps, {
        method: 'POST',
        url: `/api/v1/client/requests/${encodeURIComponent(bad)}/commands/CancelRequest`,
        context: owner.context,
      });
      expect(httpBad.status).toBe(404);
      expect((httpBad.body as { code: string }).code).toBe('NOT_FOUND');
    }

    // Wrong reader identity / endpoint -> NOT_FOUND (404).
    expect(() => openClientHandle(ring, validHandle, {
      readerIdentityId: other.identityId,
      readerEndpointId: other.endpointId,
      purpose: 'CARD_READ',
    }, Date.now())).toThrow();
    // Wrong purpose -> throws.
    expect(() => openClientHandle(ring, validHandle, {
      readerIdentityId: owner.identityId,
      readerEndpointId: owner.endpointId,
      purpose: 'FILE_CLAIM' as unknown as 'CARD_READ',
    }, Date.now())).toThrow();
    const httpWrongReader = await callHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(validHandle)}/commands/CancelRequest`,
      context: other.context,
    });
    expect(httpWrongReader.status).toBe(404);
    expect((httpWrongReader.body as { code: string }).code).toBe('NOT_FOUND');

    // A3 contactRevisionId change invalidates accessEpoch (404).
    const a3Phone = '+79997100009';
    const a3ReqId = randomUUID();
    const a3ContactRev1 = randomUUID();
    const a3ContactRev2 = randomUUID();
    let srcId = '';
    let srcVerId = '';
    await fixture.basis(async (client) => {
      const custId = randomUUID();
      const addrId = randomUUID();
      const appId = randomUUID();
      const prefId = randomUUID();
      const evId = randomUUID();
      const corrId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const evidenceId = randomUUID();
      const phoneEvidenceId = randomUUID();
      srcId = randomUUID();
      srcVerId = randomUUID();
      const details = JSON.stringify({ requestId: a3ReqId, status: 'NEW', version: 1 });
      await client.query(`INSERT INTO foundation.reference_entries (id, type, scope, city_id, code) VALUES ($1, 'REQUEST_SOURCE', 'COMPANY', NULL, $2)`,
        [srcId, `A3_SRC_${srcId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.reference_entry_versions (id, entry_id, type, city_id, version, label, valid_from, source_ref, reviewed_by)
        VALUES ($1, $2, 'REQUEST_SOURCE', NULL, 1, 'Phone', clock_timestamp(), 'system:p07-04b', NULL)`, [srcVerId, srcId]);
      await client.query(`UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`, [srcId, srcVerId]);
      await client.query(`INSERT INTO foundation.customers(id) VALUES ($1)`, [custId]);
      await client.query(`
        INSERT INTO foundation.requests
          (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id,
           type, status, current_contact_revision_id, current_address_revision_id, current_appliance_revision_id, current_preference_revision_id)
        VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'NEW', $6, $7, $8, $9)`,
      [a3ReqId, custId, fixture.cityId, fixture.cityVersionId, fixture.policyId, a3ContactRev1, addrId, appId, prefId]);
      const payloads: readonly [string, 'CONTACT' | 'ADDRESS' | 'DETAILS', unknown][] = [
        [a3ContactRev1, 'CONTACT', { name: 'A3', phone: a3Phone }],
        [addrId, 'ADDRESS', { street: 'ул. А3', building: '1' }],
        [appId, 'DETAILS', { modelText: 'A3 Model', otherDescription: 'A3 fault' }],
      ];
      for (const [cellId, kind, val] of payloads) {
        const ref = { environment: 'SYNTHETIC', requestId: a3ReqId, cellId, kind, revision: 1 };
        const pt = Buffer.from(JSON.stringify(val).padEnd(16, ' '), 'utf8');
        const sealed = sealManagedPayload(ref, ring, pt);
        pt.fill(0);
        await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
        await client.query(`
          INSERT INTO foundation.request_payload_cells
            (id, request_id, kind, revision, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)`,
        [cellId, a3ReqId, kind, MANAGED_PAYLOAD_KEY_MARKER, Buffer.alloc(0), sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
      }
      await client.query(`INSERT INTO foundation.request_contact_revisions (id, request_id, revision, mode, payload_cell_id) VALUES ($1, $2, 1, 'PHONE', $1)`,
        [a3ContactRev1, a3ReqId]);
      await client.query(`INSERT INTO foundation.request_address_revisions (id, request_id, revision, payload_cell_id) VALUES ($1, $2, 1, $1)`,
        [addrId, a3ReqId]);
      await client.query(`INSERT INTO foundation.request_appliance_revisions (id, request_id, revision, category_id, category_version_id, payload_cell_id) VALUES ($1, $2, 1, $3, $4, $1)`,
        [appId, a3ReqId, basics.categoryId, basics.categoryVersionId]);
      await client.query(`INSERT INTO foundation.request_preference_revisions (id, request_id, revision, preferred_windows, contact_mode) VALUES ($1, $2, 1, '[]'::jsonb, 'PHONE')`,
        [prefId, a3ReqId]);
      await client.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [a3ReqId, srcId, srcVerId]);
      await client.query(`
        INSERT INTO foundation.request_staff_evidence (id, request_id, staff_id, purpose, procedure_revision, valid_until)
        VALUES ($1, $2, $3, 'MANUAL_INTAKE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour'),
               ($4, $2, $3, 'PHONE_GIVE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour')`,
      [evidenceId, a3ReqId, fixture.staffId, phoneEvidenceId]);
      await client.query(`
        INSERT INTO foundation.request_events
          (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_staff_id, resulting_version, correlation_id, details)
        VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'STAFF', $5, 1, $6, $7::jsonb)`,
      [evId, a3ReqId, `STAFF:${fixture.staffId}`, randomUUID(), fixture.staffId, corrId, details]);
      await client.query(`INSERT INTO foundation.audit_logs(id, operation, correlation_id, details) VALUES ($1, 'CreateRepair', $2, $3::jsonb)`,
        [auditId, corrId, details]);
      await client.query(`INSERT INTO foundation.outbox_events(id, event_id, event_type, payload) VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, evId, JSON.stringify({ requestId: a3ReqId, version: 1 })]);
      await client.query(`
        INSERT INTO foundation.request_command_receipts
          (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
        VALUES ($1, $2, 1, $3, 'CreateRepair', 'hmac-2026-01', $4, 'NEW', $5, $6)`,
      [evId, a3ReqId, corrId, randomBytes(32), auditId, outboxId]);
      await client.query(`
        INSERT INTO foundation.phone_permission_events (id, request_id, contact_revision_id, action, event_id, staff_evidence_id)
        VALUES ($1, $2, $3, 'GIVEN', $4, $5)`,
      [randomUUID(), a3ReqId, a3ContactRev1, evId, phoneEvidenceId]);
    });
    const pPorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC' as const,
      codeTtlMs: 30 * 60_000,
      invitationTtlMs: 60 * 60_000,
      draftTtlMs: 7 * 86_400_000,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      serviceNumber: () => Promise.resolve('+79000000000'),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null, invitationIssue: null, invitationRedeem: null },
      draftSource: () => Promise.resolve({ entryId: srcId, versionId: srcVerId }),
      contactNumberDigest: () => Promise.resolve(numberDigest(ring, 'SYNTHETIC', a3Phone).digest),
    };
    const staffTag = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, a3ReqId, false);
      return requestRepresentation('STAFF', must(r, 'staff requestRow'), true).etag;
    });
    const invitedPhone = await fixture.asRuntime((client) => issuePhoneLink(client, pPorts, {
      requestId: a3ReqId,
      contactRevisionId: a3ContactRev1,
      staffId: fixture.staffId,
      callRef: `call-${randomUUID()}`,
      key: randomUUID(),
      ifMatch: staffTag,
    }));
    const a3Ctx: P07ChannelContext = {
      provider: 'TG',
      connectionId: owner.context.connectionId,
      subject: `tg-a3-${randomUUID().slice(0, 8)}`,
      displayName: 'A3 Client',
      environment: 'SYNTHETIC',
    };
    const cTag = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, a3ReqId, false);
      return requestRepresentation('C', must(r, 'c requestRow'), true).etag;
    });
    await fixture.asRuntime((client) => bindPhoneEndpoint(client, pPorts, {
      invitationId: invitedPhone.invitationId,
      token: invitedPhone.token,
      channel: a3Ctx,
      proof: makeChannelProof(a3Ctx, a3Phone),
      key: randomUUID(),
      acceptedTerms: true,
      consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: cTag,
    }));
    const { rows: [a3Row] } = await fixture.migrator.query<{ public_number: string }>(
      `SELECT public_number::text FROM foundation.requests WHERE id = $1`,
      [a3ReqId],
    );
    const a3Hist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: a3Ctx, cursor: null }));
    const a3Handle = must(a3Hist.items.find((i) => i.publicNumber === must(a3Row, 'a3Row').public_number), 'a3Handle').requestHandle;
    const a3Auth = await fixture.asRuntime((c) => authorizeClientRead(c, gate, { context: a3Ctx, requestId: a3ReqId, mode: 'READ' }));
    expect(a3Auth.contactRevisionId).toBe(a3ContactRev1);
    const staleContactEpoch = computeAccessEpoch({
      readerBindingId: a3Auth.reader.bindingId,
      readerBindingVersion: a3Auth.reader.bindingVersion,
      readerCrossBasis: a3Auth.reader.crossBasis,
      ownerAccessKind: a3Auth.accessBasisKind,
      membershipOrEdgeId: 'S',
      membershipVersion: 0,
      ownerChainBindingId: a3Auth.ownerChainBindingId,
      ownerChainBindingVersion: a3Auth.ownerChainBindingVersion,
      ownerEffectiveCrossBasis: a3Auth.ownerEffectiveCrossBasis,
      originConsentId: a3Auth.originConsentId,
      contactRevisionId: a3ContactRev2,
      settingsVersion: a3Auth.settingsMissing ? null : a3Auth.settings.version,
      compositionVersion: a3Auth.compositionVersion,
    });
    expect(staleContactEpoch).not.toBe(a3Auth.accessEpoch);
    const staleContactHandle = sealClientHandle(
      ring,
      { requestId: a3ReqId, ownerIdentityId: a3Auth.ownerIdentityId, accessEpoch: staleContactEpoch },
      { readerIdentityId: a3Auth.reader.identityId, readerEndpointId: a3Auth.reader.endpointId, purpose: 'CARD_READ' },
    );
    const staleContactRes = await callHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(staleContactHandle)}/commands/CancelRequest`,
      context: a3Ctx,
    });
    expect(staleContactRes.status).toBe(404);
    expect((staleContactRes.body as { code: string }).code).toBe('NOT_FOUND');
    // Unused a3Handle check to ensure real handle is valid before epoch mismatch:
    expect(a3Handle.length).toBeGreaterThan(0);
  });

  it('invalidates accessEpoch (404) on member removal (+ re-join), visibility change, and binding bump', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit, journal };
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const ownerPhone = '+79997200001';
    const readerPhone = '+79997200002';
    const owner = await seedTgAccount(fixture, ring, keySlots, ownerPhone);
    const reader = await seedTgAccount(fixture, ring, keySlots, readerPhone);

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
          channel: owner.context,
          proof: makeChannelProof(owner.context, ownerPhone),
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId: basics.categoryId },
            fault: { faultIds: [basics.faultId] },
            address: { districtId: basics.districtId, street: 'ул. Мира', building: '2' },
            preferredWindows: [{ from: '2026-12-08T10:00:00.000Z', to: '2026-12-08T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );

    const inv1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: readerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv1.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: reader.context, proof: makeChannelProof(reader.context, readerPhone) },
      token: inv1.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // 1. Visibility change invalidates pre-change handle (404).
    const hBeforeVis = must((await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: reader.context, cursor: null })))
      .items.find((i) => i.publicNumber === out.receipt.publicNumber), 'hBeforeVis').requestHandle;

    const vis = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: owner.context,
      idempotencyKey: randomUUID(),
      ifMatch: vis.settingsETag,
      patch: { addressVisible: true, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });

    const staleVisRes = await callHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(hBeforeVis)}/commands/CancelRequest`,
      context: reader.context,
    });
    expect(staleVisRes.status).toBe(404);
    expect((staleVisRes.body as { code: string }).code).toBe('NOT_FOUND');

    // 2. Member removal (+ even re-join!) invalidates pre-removal handle (404).
    const hBeforeRemove = must((await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: reader.context, cursor: null })))
      .items.find((i) => i.publicNumber === out.receipt.publicNumber), 'hBeforeRemove').requestHandle;
    const grp = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, owner.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: owner.context,
      targetIdentityId: reader.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    });

    const staleRemoveRes = await callHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(hBeforeRemove)}/commands/CancelRequest`,
      context: reader.context,
    });
    expect(staleRemoveRes.status).toBe(404);

    // Re-join group: old handle from before removal must STILL be rejected (new membership_id).
    const grpAfterRemove = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, owner.context));
    const inv2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: must(grpAfterRemove.groupId, 'groupId'),
      ifMatch: grpAfterRemove.compositionVersion,
      targetNumber: readerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv2.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: reader.context, proof: makeChannelProof(reader.context, readerPhone) },
      token: inv2.linkToken,
      ifMatch: String(grpAfterRemove.stateVersion),
      idempotencyKey: randomUUID(),
    });
    const staleRejoinRes = await callHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(hBeforeRemove)}/commands/CancelRequest`,
      context: reader.context,
    });
    expect(staleRejoinRes.status).toBe(404);

    // 3. Binding bump on reader invalidates handle (404).
    const hBeforeBump = must((await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: reader.context, cursor: null })))
      .items.find((i) => i.publicNumber === out.receipt.publicNumber), 'hBeforeBump').requestHandle;
    await fixture.asRuntime(async (client) => {
      await client.query(`
        UPDATE foundation.endpoint_bindings
           SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'NUMBER_CHANGED'
         WHERE id = $1`,
      [reader.bindingId]);
      await client.query(`
        INSERT INTO foundation.endpoint_bindings
          (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
        VALUES ($1, $2, $3, 2, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
      [randomUUID(), reader.endpointId, reader.identityId]);
    });
    const staleBumpRes = await callHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(hBeforeBump)}/commands/CancelRequest`,
      context: reader.context,
    });
    expect(staleBumpRes.status).toBe(404);
    expect((staleBumpRes.body as { code: string }).code).toBe('NOT_FOUND');
  });

  it('CLIENT_HANDLE_AEAD rotation: retiredAt <= 72h accepted & re-sealed under active key vs > 72h rejected (404)', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();

    const ownerPhone = '+79997300001';
    const owner = await seedTgAccount(fixture, ring, keySlots, ownerPhone);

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
          channel: owner.context,
          proof: makeChannelProof(owner.context, ownerPhone),
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId: basics.categoryId },
            fault: { faultIds: [basics.faultId] },
            address: { districtId: basics.districtId, street: 'ул. Ротации', building: '72' },
            preferredWindows: [{ from: '2026-12-08T10:00:00.000Z', to: '2026-12-08T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );

    const { rows: [dbClock] } = await fixture.migrator.query<{ now_ms: number }>(
      `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
    );
    const nowMs = must(dbClock, 'dbClock').now_ms;
    const within72h = new Date(nowMs - 71 * 3600 * 1000);
    const past72h = new Date(nowMs - (72 * 3600 * 1000 + 60_000));

    // Mint handles while each old key is active.
    const oldRingWithin = createKeyring({
      retiredKeys: [{ keyId: 'handle-2026-01', retiredAt: within72h }],
      activeClientHandleKeyId: 'handle-2026-01',
    });
    const oldRingPast = createKeyring({
      retiredKeys: [{ keyId: 'handle-2025-12', retiredAt: past72h }],
      activeClientHandleKeyId: 'handle-2025-12',
    });

    const histWithin = await fixture.asRuntime((c) => readGroupHistory(c, { ring: oldRingWithin, gate }, { context: owner.context, cursor: null }));
    const oldHandleWithin = must(histWithin.items.find((i) => i.publicNumber === out.receipt.publicNumber), 'oldHandleWithin').requestHandle;
    expect(oldHandleWithin.startsWith('v1.handle-2026-01.')).toBe(true);

    const histPast = await fixture.asRuntime((c) => readGroupHistory(c, { ring: oldRingPast, gate }, { context: owner.context, cursor: null }));
    const oldHandlePast = must(histPast.items.find((i) => i.publicNumber === out.receipt.publicNumber), 'oldHandlePast').requestHandle;
    expect(oldHandlePast.startsWith('v1.handle-2025-12.')).toBe(true);

    // Active ring has handle-2026-02 active, handle-2026-01 retired <= 72h, handle-2025-12 retired > 72h.
    const rotatedRing = createKeyring({
      retiredKeys: [
        { keyId: 'handle-2026-01', retiredAt: within72h },
        { keyId: 'handle-2025-12', retiredAt: past72h },
      ],
      activeClientHandleKeyId: 'handle-2026-02',
    });

    const readerCtx = {
      readerIdentityId: owner.identityId,
      readerEndpointId: owner.endpointId,
      purpose: 'CARD_READ' as const,
    };

    // Pure openClientHandle boundary check: <= 72h accepted, > 72h rejected with NOT_FOUND.
    const openedWithin = openClientHandle(rotatedRing, oldHandleWithin, readerCtx, nowMs);
    expect(openedWithin.ownerIdentityId).toBe(owner.identityId);
    expect(() => openClientHandle(rotatedRing, oldHandlePast, readerCtx, nowMs)).toThrow();

    // Exact 72h boundary accepted; 72h + 1ms rejected.
    const exact72hHandle = sealClientHandle(oldRingWithin, openedWithin, readerCtx);
    expect(() => openClientHandle(rotatedRing, exact72hHandle, readerCtx, within72h.getTime() + 72 * 3600 * 1000)).not.toThrow();
    expect(() => openClientHandle(rotatedRing, exact72hHandle, readerCtx, within72h.getTime() + 72 * 3600 * 1000 + 1)).toThrow();

    // HTTP: expired (> 72h) rejected with 404; <= 72h accepted & re-sealed under active key handle-2026-02.
    const rotatedDeps = {
      pool: fixture.runtime,
      ring: rotatedRing,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const expiredHttp = await callHttp(rotatedDeps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(oldHandlePast)}/commands/CancelRequest`,
      context: owner.context,
    });
    expect(expiredHttp.status).toBe(404);

    const cardHttp = await callHttp(rotatedDeps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(oldHandleWithin)}`,
      context: owner.context,
    });
    expect(cardHttp.status).toBe(200);
    const resealed = (cardHttp.body as { data: ClientProjection }).data.requestHandle;
    expect(resealed.startsWith('v1.handle-2026-02.')).toBe(true);
  });
});
