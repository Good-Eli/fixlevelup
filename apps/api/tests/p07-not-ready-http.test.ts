import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ArgumentsHost } from '@nestjs/common';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { AppModule } from '../src/app.module.js';
import { authorizeClientCommand } from '../src/history/access/authorize.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import {
  CLIENT_HISTORY_HTTP,
  ClientHistoryController,
  ClientHistoryProblemFilter,
  dispatchClientHttpRequest,
  sendClientProblem,
  type ClientHistoryHttpDeps,
} from '../src/history/http/client-routes.js';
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
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04b-notready-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04b-notready-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04b-notready-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04b-notready-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04b-notready-handle') }],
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
    displayName: 'Command Client',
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
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'NotReadyDistrict', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
      [categoryId, `cat-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Кондиционер', $3)`,
      [categoryVersionId, categoryId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
      [faultId, `flt-${faultId.slice(0, 8)}`, categoryId]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Течет', $3)`,
      [faultVersionId, faultId, fixture.staffId]);
    await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`, [faultId, faultVersionId]);
  });
  return { districtId, categoryId, faultId };
}

async function callCommandHttp(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  input: {
    readonly context: P07ChannelContext;
    readonly handle: string;
    readonly command: string;
    readonly ifMatch?: string;
    readonly idempotencyKey?: string | null;
  },
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const headersMap = new Map<string, string>();
  let statusCode = 200;
  let rawBody = '';
  let headersSent = false;
  const resolvedIdempotencyKey = input.idempotencyKey === undefined ? randomUUID() : input.idempotencyKey;
  const req = {
    method: 'POST',
    url: `/api/v1/client/requests/${encodeURIComponent(input.handle)}/commands/${encodeURIComponent(input.command)}`,
    headers: {
      ...(resolvedIdempotencyKey !== null ? { 'idempotency-key': resolvedIdempotencyKey } : {}),
      ...(input.ifMatch !== undefined ? { 'if-match': input.ifMatch } : {}),
    },
    body: {},
  } as unknown as IncomingMessage & { body?: unknown };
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
    await dispatchClientHttpRequest({ ...deps, resolveChannelContext: () => input.context }, req, res);
  } catch (error) {
    sendClientProblem(res, error);
  }
  return {
    status: statusCode,
    headers: Object.fromEntries(headersMap.entries()),
    body: rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : null,
  };
}

p07DatabaseIntegration('P07-04b · Unready client commands (503 NOT_READY), precondition checks & AppModule isolation', () => {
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

  it('checks handle (404), manageAllowed (403), If-Match (428/412) and returns 503 NOT_READY with zero DB/outbox mutations', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const ownerPhone = '+79998100001';
    const memberPhone = '+79998100002';
    const owner = await seedTgAccount(fixture, ring, keySlots, ownerPhone);
    const member = await seedTgAccount(fixture, ring, keySlots, memberPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeChannelProof(member.context, memberPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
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
            appliance: { categoryId: basics.categoryId },
            fault: { faultIds: [basics.faultId] },
            address: { districtId: basics.districtId, street: 'ул. Заводская', building: '3' },
            preferredWindows: [{ from: '2026-12-09T10:00:00.000Z', to: '2026-12-09T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );
    const { rows: [reqRow] } = await fixture.migrator.query<{ id: string; row_version: number }>(
      `SELECT id, row_version FROM foundation.requests WHERE public_number = $1::bigint`,
      [out.receipt.publicNumber],
    );
    const requestId = must(reqRow, 'reqRow').id;

    const ownerHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: owner.context, cursor: null }));
    const ownerHandle = must(ownerHist.items.find((i) => i.publicNumber === out.receipt.publicNumber), 'ownerHandle').requestHandle;
    const ownerETag = (await fixture.asRuntime((c) => authorizeClientCommand(c, gate, { context: owner.context, requestId, mode: 'COMMAND' }))).cardETag;

    const memberHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: member.context, cursor: null }));
    const memberHandle = must(memberHist.items.find((i) => i.publicNumber === out.receipt.publicNumber), 'memberHandle').requestHandle;
    const memberETag = (await fixture.asRuntime((c) => authorizeClientCommand(c, gate, { context: member.context, requestId, mode: 'COMMAND' }))).cardETag;

    // Snapshot DB counts before command checks.
    const countsOf = async () => {
      const { rows: [c] } = await fixture.migrator.query<{ ev: string; ob: string; au: string; rv: number }>(`
        SELECT (SELECT count(*)::text FROM foundation.request_events WHERE request_id = $1) AS ev,
               (SELECT count(*)::text FROM foundation.outbox_events o JOIN foundation.request_events e ON e.id = o.event_id WHERE e.request_id = $1) AS ob,
               (SELECT count(*)::text FROM foundation.audit_logs) AS au,
               (SELECT row_version FROM foundation.requests WHERE id = $1) AS rv`,
      [requestId]);
      return must(c, 'counts');
    };
    const beforeCounts = await countsOf();

    // 1. Handle check -> 404 NOT_FOUND.
    const badHandleRes = await callCommandHttp(deps, {
      context: owner.context,
      handle: memberHandle,
      command: 'CancelRequest',
      ifMatch: ownerETag,
    });
    expect(badHandleRes.status).toBe(404);
    expect((badHandleRes.body as { code: string }).code).toBe('NOT_FOUND');

    // 2. If-Match missing -> 428 PRECONDITION_REQUIRED; stale -> 412 VERSION_MISMATCH.
    const noIfMatchRes = await callCommandHttp(deps, {
      context: owner.context,
      handle: ownerHandle,
      command: 'CancelRequest',
    });
    expect(noIfMatchRes.status).toBe(428);
    expect((noIfMatchRes.body as { code: string }).code).toBe('PRECONDITION_REQUIRED');

    const staleIfMatchRes = await callCommandHttp(deps, {
      context: owner.context,
      handle: ownerHandle,
      command: 'CancelRequest',
      ifMatch: '"p07-stale"',
    });
    expect(staleIfMatchRes.status).toBe(412);

    // Uppercase or malformed Idempotency-Key must be rejected with 400 MALFORMED.
    const upperIdempotencyRes = await callCommandHttp(deps, {
      context: owner.context,
      handle: ownerHandle,
      command: 'CancelRequest',
      ifMatch: ownerETag,
      idempotencyKey: randomUUID().toUpperCase(),
    });
    expect(upperIdempotencyRes.status).toBe(400);
    expect((upperIdempotencyRes.body as { code: string }).code).toBe('MALFORMED');

    // 3. All unready commands (including UploadRequestFile / DetachRequestFile when clientFiles absent) return 503 NOT_READY.
    const unreadyCommands = [
      'CancelRequest',
      'ConfirmVisitSlot',
      'ApproveQuote',
      'SendClientMessage',
      'BindAdditionalRequestEndpoint',
      'CancelAppointment',
      'RequestStop',
      'CancelPaused',
      'CancelWaitingParts',
      'UploadRequestFile',
      'DetachRequestFile',
    ];
    for (const command of unreadyCommands) {
      const res = await callCommandHttp(deps, {
        context: owner.context,
        handle: ownerHandle,
        command,
        ifMatch: ownerETag,
      });
      expect(res.status).toBe(503);
      expect((res.body as { code: string }).code).toBe('NOT_READY');
      expect(res.headers['cache-control']).toContain('no-store');
    }

    // Group member with manageAllowed=true also gets 503 NOT_READY.
    const memberAllowedRes = await callCommandHttp(deps, {
      context: member.context,
      handle: memberHandle,
      command: 'CancelRequest',
      ifMatch: memberETag,
    });
    expect(memberAllowedRes.status).toBe(503);
    expect((memberAllowedRes.body as { code: string }).code).toBe('NOT_READY');

    // 4. Disable manageAllowed on owner -> member gets 403 FORBIDDEN (even before If-Match check!).
    const vis = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: owner.context,
      idempotencyKey: randomUUID(),
      ifMatch: vis.settingsETag,
      patch: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: false, notifyOthers: false },
    });
    const memberAfterVis = must((await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: member.context, cursor: null })))
      .items.find((i) => i.publicNumber === out.receipt.publicNumber), 'memberAfterVis').requestHandle;
    const forbiddenRes = await callCommandHttp(deps, {
      context: member.context,
      handle: memberAfterVis,
      command: 'CancelRequest',
    });
    expect(forbiddenRes.status).toBe(403);
    expect((forbiddenRes.body as { code: string }).code).toBe('FORBIDDEN');

    // Verify zero request/outbox mutations occurred during any of the command calls (audit increased only by the 1 settings update).
    const afterCounts = await countsOf();
    expect(afterCounts.ev).toBe(beforeCounts.ev);
    expect(afterCounts.ob).toBe(beforeCounts.ob);
    expect(afterCounts.rv).toBe(beforeCounts.rv);
    expect(Number(afterCounts.au)).toBe(Number(beforeCounts.au) + 1);
  });

  it('AppModule in apps/api/src/app.module.ts never registers ClientHistoryController, and tsconfig.build.json excludes src/history and src/files/client-files', () => {
    const dyn = AppModule.register();
    expect(dyn.controllers).toBeDefined();
    expect(dyn.controllers).not.toContain(ClientHistoryController);
    const metaControllers = Reflect.getMetadata('controllers', AppModule) as unknown[] | undefined;
    expect(metaControllers ?? []).not.toContain(ClientHistoryController);

    const tsconfigBuildPath = resolve(import.meta.dirname, '..', 'tsconfig.build.json');
    const tsconfigBuild = JSON.parse(readFileSync(tsconfigBuildPath, 'utf8')) as { exclude?: string[] };
    expect(tsconfigBuild.exclude ?? []).toContain('src/history');
    expect(tsconfigBuild.exclude ?? []).toContain('src/files/client-files');
  });

  it('ClientHistoryController + ClientHistoryProblemFilter dispatches and maps RequestFailure to problem+json', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const deps: ClientHistoryHttpDeps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      resolveChannelContext: () => ({
        provider: 'TG',
        connectionId: randomUUID(),
        subject: 'missing-subject',
        displayName: 'Missing',
        environment: 'SYNTHETIC',
      }),
    };
    expect(CLIENT_HISTORY_HTTP).toBeTypeOf('symbol');
    const controller = new ClientHistoryController(deps);
    const filter = new ClientHistoryProblemFilter();

    const headersMap = new Map<string, string>();
    let statusCode = 200;
    let rawBody = '';
    const req = {
      method: 'GET',
      url: '/api/v1/client/history',
      headers: {},
    } as unknown as IncomingMessage;
    const res = {
      get statusCode() { return statusCode; },
      set statusCode(v: number) { statusCode = v; },
      headersSent: false,
      destroyed: false,
      setHeader(name: string, value: string | number | readonly string[]) {
        headersMap.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        }
      },
    } as unknown as ServerResponse;

    try {
      await controller.handle(req, res);
      throw new Error('expected RequestFailure');
    } catch (error) {
      const host = {
        switchToHttp: () => ({ getResponse: () => res }),
      } as unknown as ArgumentsHost;
      filter.catch(error, host);
    }

    expect(statusCode).toBe(404);
    expect(headersMap.get('content-type')).toBe('application/problem+json');
    expect((JSON.parse(rawBody) as { code: string }).code).toBe('NOT_FOUND');
  });

  it('returns 404 NOT_FOUND for a stale pre-manageAllowed=false requestHandle and 403 FORBIDDEN for a fresh handle issued after manageAllowed=false', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const ownerPhone = '+79998100101';
    const memberPhone = '+79998100102';
    const owner = await seedTgAccount(fixture, ring, keySlots, ownerPhone);
    const member = await seedTgAccount(fixture, ring, keySlots, memberPhone);

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('unexpected replay'); }
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeChannelProof(member.context, memberPhone) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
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
            appliance: { categoryId: basics.categoryId },
            fault: { faultIds: [basics.faultId] },
            address: { districtId: basics.districtId, street: 'ул. Заводская', building: '4' },
            preferredWindows: [{ from: '2026-12-09T10:00:00.000Z', to: '2026-12-09T12:00:00.000Z' }],
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );

    const staleMemberHandle = must((await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: member.context, cursor: null })))
      .items.find((i) => i.publicNumber === out.receipt.publicNumber), 'staleMemberHandle').requestHandle;

    const vis = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: owner.context,
      idempotencyKey: randomUUID(),
      ifMatch: vis.settingsETag,
      patch: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: false, notifyOthers: false },
    });

    const staleRes = await callCommandHttp(deps, {
      context: member.context,
      handle: staleMemberHandle,
      command: 'CancelRequest',
    });
    expect(staleRes.status).toBe(404);
    expect((staleRes.body as { code: string }).code).toBe('NOT_FOUND');

    const freshMemberHandle = must((await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: member.context, cursor: null })))
      .items.find((i) => i.publicNumber === out.receipt.publicNumber), 'freshMemberHandle').requestHandle;

    const freshRes = await callCommandHttp(deps, {
      context: member.context,
      handle: freshMemberHandle,
      command: 'CancelRequest',
    });
    expect(freshRes.status).toBe(403);
    expect((freshRes.body as { code: string }).code).toBe('FORBIDDEN');
  });
});
