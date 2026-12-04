import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { updateVisibilitySettings } from '../src/history/access/settings.js';
import { dispatchClientHttpRequest, sendClientProblem, type ClientHistoryHttpDeps } from '../src/history/http/client-routes.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { readClientCard, type ClientCardFilesPort } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { deny } from '../src/requests/intake/errors.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  initReadyGate,
  seedChannelConnection,
  type HistoryAuditPort,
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
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04b-audit-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04b-audit-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04b-audit-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04b-audit-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04b-audit-handle') }],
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
    displayName: 'Audit Secret Name',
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
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'AuditDistrict', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
      [categoryId, `cat-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Плита', $3)`,
      [categoryVersionId, categoryId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
      [faultId, `flt-${faultId.slice(0, 8)}`, categoryId]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Не греет', $3)`,
      [faultVersionId, faultId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [faultId, faultVersionId]);
  });
  return { districtId, categoryId, faultId };
}

async function callCardHttp(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  context: P07ChannelContext,
  requestHandle: string,
): Promise<{ status: number; rawBody: string; body: unknown }> {
  const headersMap = new Map<string, string>();
  let statusCode = 200;
  let rawBody = '';
  let headersSent = false;
  const req = {
    method: 'GET',
    url: `/api/v1/client/requests/${encodeURIComponent(requestHandle)}`,
    headers: {},
  } as unknown as IncomingMessage;
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v: number) { statusCode = v; },
    get headersSent() { return headersSent; },
    destroyed: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headersMap.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    },
    end(chunk?: string | Buffer) {
      headersSent = true;
      if (chunk !== undefined) {
        rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      }
    },
  } as unknown as ServerResponse;

  try {
    await dispatchClientHttpRequest({ ...deps, resolveChannelContext: () => context }, req, res);
  } catch (error) {
    sendClientProblem(res, error);
  }
  return {
    status: statusCode,
    rawBody,
    body: rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : null,
  };
}

p07DatabaseIntegration('P07-04b · Client access synchronous separate-connection audit & fail-closed 503', () => {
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

  it('records P07_READ_CLIENT_CONTACT, P07_READ_CLIENT_ADDRESS before non-own DETAILS decryption, and P07_READ_CLIENT_FILE on a separate connection; audit error yields 503 with zero PII', async () => {
    const baseAudit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit: baseAudit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };

    const ownerPhone = '+79996100001';
    const readerPhone = '+79996100002';
    const owner = await seedTgAccount(fixture, ring, keySlots, ownerPhone);
    const reader = await seedTgAccount(fixture, ring, keySlots, readerPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: readerPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: reader.context, proof: makeChannelProof(reader.context, readerPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // Enable address, contacts, and files visibility on owner.
    const { settingsETag } = await fixture.asRuntime(async (client) => {
      const { getVisibilitySettings } = await import('../src/history/access/settings.js');
      return getVisibilitySettings(client, gate, owner.context);
    });
    await updateVisibilitySettings(fixture.runtime, baseAudit, ring, gate, journal, {
      context: owner.context,
      idempotencyKey: randomUUID(),
      ifMatch: settingsETag,
      patch: { addressVisible: true, contactsVisible: true, filesVisible: true, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });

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
            appliance: { categoryId: basics.categoryId, modelText: 'AUDIT_SECRET_MODELTEXT' },
            fault: { faultIds: [basics.faultId], description: 'AUDIT_SECRET_DESCRIPTION' },
            address: { districtId: basics.districtId, street: 'ул. Секретная', building: '99' },
            preferredWindows: [{ from: '2026-12-07T10:00:00.000Z', to: '2026-12-07T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );
    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
      [out.receipt.publicNumber],
    );
    const requestId = must(reqRow, 'reqRow').id;

    const hist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: reader.context, cursor: null }));
    const handle = must(hist.items.find((i) => i.publicNumber === out.receipt.publicNumber), 'historyItem').requestHandle;

    // 1. Track call order: P07_READ_CLIENT_CONTACT & P07_READ_CLIENT_ADDRESS (and P07_READ_CLIENT_FILE) before DETAILS keySlots.read.
    const events: string[] = [];
    const spyingAudit: HistoryAuditPort = {
      async record(operation, correlationId, details) {
        events.push(`AUDIT:${operation}`);
        return baseAudit.record(operation, correlationId, details);
      },
    };
    const spyingKeySlots: PayloadKeySlots = {
      environment: keySlots.environment,
      create: (ref, wrap) => keySlots.create(ref, wrap),
      async read(ref) {
        events.push(`DECRYPT:${ref.kind}`);
        return keySlots.read(ref);
      },
    };
    const clientFilesPort: ClientCardFilesPort = {
      listVisibleFiles: () => Promise.resolve([{ id: randomUUID(), mime: 'image/png', bytes: 123 }]),
    };

    const card = await fixture.asRuntime((client) =>
      readClientCard(
        client,
        { ring, keySlots: spyingKeySlots, environment: 'SYNTHETIC', gate, audit: spyingAudit, clientFiles: clientFilesPort },
        { context: reader.context, requestHandle: handle },
      ),
    );
    expect(card.projection.problemDescription).toBe('Не греет; AUDIT_SECRET_DESCRIPTION');

    const { rows: auditRows } = await fixture.migrator.query<{
      operation: string;
      details: Record<string, unknown>;
    }>(`
      SELECT operation, details
        FROM foundation.audit_logs
       WHERE operation IN ('P07_READ_CLIENT_CONTACT', 'P07_READ_CLIENT_ADDRESS', 'P07_READ_CLIENT_FILE')
         AND details->>'requestId' = $1`,
    [requestId]);
    const byOp = new Map(auditRows.map((r) => [r.operation, r.details]));
    for (const [op, category] of [
      ['P07_READ_CLIENT_CONTACT', 'CONTACT'],
      ['P07_READ_CLIENT_ADDRESS', 'ADDRESS'],
      ['P07_READ_CLIENT_FILE', 'FILE'],
    ] as const) {
      expect(byOp.get(op)).toEqual({
        requestId,
        ownerIdentityId: owner.identityId,
        readerIdentityId: reader.identityId,
        endpointId: reader.endpointId,
        category,
        basis: 'GROUP',
        isOwnRequest: false,
      });
    }

    const contactAuditIdx = events.indexOf('AUDIT:P07_READ_CLIENT_CONTACT');
    const addressAuditIdx = events.indexOf('AUDIT:P07_READ_CLIENT_ADDRESS');
    const fileAuditIdx = events.indexOf('AUDIT:P07_READ_CLIENT_FILE');
    const detailsDecryptIdx = events.indexOf('DECRYPT:DETAILS');
    expect(contactAuditIdx).toBeGreaterThanOrEqual(0);
    expect(addressAuditIdx).toBeGreaterThanOrEqual(0);
    expect(fileAuditIdx).toBeGreaterThanOrEqual(0);
    expect(detailsDecryptIdx).toBeGreaterThan(contactAuditIdx);
    expect(detailsDecryptIdx).toBeGreaterThan(addressAuditIdx);
    expect(detailsDecryptIdx).toBeGreaterThan(fileAuditIdx);

    // 2. Separate-connection durability proof: even if DETAILS keySlots.read fails AFTER audit,
    //    the audit rows committed independently in foundation.audit_logs!
    const beforeSeparateCount = Number(must((await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.audit_logs WHERE operation = 'P07_READ_CLIENT_CONTACT' AND details->>'requestId' = $1`,
      [requestId],
    )).rows[0], 'beforeCount').count);

    const failDetailsKeySlots: PayloadKeySlots = {
      environment: keySlots.environment,
      create: (ref, wrap) => keySlots.create(ref, wrap),
      async read(ref) {
        if (ref.kind === 'DETAILS') {
          throw new Error('Injected DETAILS decryption failure');
        }
        return keySlots.read(ref);
      },
    };
    await expect(fixture.asRuntime((client) =>
      readClientCard(
        client,
        { ring, keySlots: failDetailsKeySlots, environment: 'SYNTHETIC', gate, audit: baseAudit, clientFiles: clientFilesPort },
        { context: reader.context, requestHandle: card.projection.requestHandle },
      ),
    )).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });

    const afterSeparateCount = Number(must((await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.audit_logs WHERE operation = 'P07_READ_CLIENT_CONTACT' AND details->>'requestId' = $1`,
      [requestId],
    )).rows[0], 'afterCount').count);
    expect(afterSeparateCount).toBe(beforeSeparateCount + 1);

    // 3. Injected audit error -> 503 DEPENDENCY_UNAVAILABLE with zero PII disclosed.
    const failingAudit: HistoryAuditPort = {
      record: () => Promise.reject(new Error('unused')).catch(() => deny('DEPENDENCY_UNAVAILABLE')),
    };
    const httpRes = await callCardHttp(
      {
        pool: fixture.runtime,
        ring,
        keySlots,
        environment: 'SYNTHETIC',
        gate,
        audit: failingAudit,
        journal,
        activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      },
      reader.context,
      card.projection.requestHandle,
    );
    expect(httpRes.status).toBe(503);
    expect((httpRes.body as { code: string }).code).toBe('NOT_READY');
    expect(httpRes.rawBody).not.toContain('Audit Secret Name');
    expect(httpRes.rawBody).not.toContain(ownerPhone);
    expect(httpRes.rawBody).not.toContain('Секретная');
    expect(httpRes.rawBody).not.toContain('AUDIT_SECRET_DESCRIPTION');
    expect(httpRes.rawBody).not.toContain('AUDIT_SECRET_MODELTEXT');
  });
});
