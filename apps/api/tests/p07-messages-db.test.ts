/**
 * P07-05b · Request messages DB visibility, authorKind, and CRM comments isolation
 * (docs/P07-05-CONTRACT.md §4.6, §5.1, §10).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listClientMessages, listStaffMessages, sendClientMessage, sendStaffMessage } from '../src/contact-tasks/messages.js';
import { sealMessagePayload } from '../src/contact-tasks/envelope.js';
import { recordAuditInTx } from '../src/history/access/audit.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { readClientCard } from '../src/history/projection/card.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { idempotencyHmac } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05b request messages DB & visibility', () => {
  let fixture: P07Fixture;
  let ring: KeyringConfig;
  let keySlots: PayloadKeySlots;
  let gate: RevocationRuntimeGate;
  let audit: Awaited<ReturnType<typeof initReadyGate>>['audit'];
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    const ready = await initReadyGate(fixture);
    gate = ready.gate;
    audit = ready.audit;
    basics = await seedCatalogBasics(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('hides INTERNAL staff messages from listClientMessages and ClientProjection.messages, distinguishes authorKind, and isolates p06_crm.comments', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79991112233');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79991112233');
    const requestId = submitted.receipt.requestId;

    const page = await fixture.asRuntime((client) =>
      readGroupHistory(client, { ring, gate }, { context: account.context, cursor: null, limit: 20 }),
    );
    const requestHandle = page.items.find((i) => i.publicNumber === submitted.receipt.publicNumber)?.requestHandle;
    if (!requestHandle) {
      throw new Error('Missing requestHandle');
    }

    const clientPorts = { ring, environment: 'SYNTHETIC', gate, audit };
    const staffPorts = {
      ring,
      environment: 'SYNTHETIC',
      gate,
      staffCapability: createStaffCapabilityAllowAll(new Set([fixture.cityId])),
      audit,
    };

    const card0 = await fixture.asRuntime((client) =>
      readClientCard(
        client,
        {
          ring,
          keySlots,
          environment: 'SYNTHETIC',
          gate,
          audit,
          clientMessages: {
            listVisibleMessages: (c, input) => listClientMessages(c, clientPorts, input),
          },
        },
        { context: account.context, requestHandle },
      ),
    );

    const clientMsg = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: card0.etag,
      text: 'Hello from client',
      idempotencyKey: randomUUID(),
    });
    expect(clientMsg.replayed).toBe(false);

    const staffInternal = await sendStaffMessage(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      requestId,
      text: 'Internal staff note — must stay hidden from client',
      visibility: 'INTERNAL',
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    expect(staffInternal.replayed).toBe(false);

    const staffClient = await sendStaffMessage(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      requestId,
      text: 'Public reply from staff',
      visibility: 'CLIENT',
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    expect(staffClient.replayed).toBe(false);

    const visible = await fixture.asRuntime((client) =>
      listClientMessages(client, clientPorts, { context: account.context, requestHandle }),
    );
    expect(visible.map((m) => ({ id: m.id, authorKind: m.authorKind, visibility: m.visibility, body: m.body }))).toEqual([
      { id: clientMsg.messageId, authorKind: 'C', visibility: 'CLIENT', body: 'Hello from client' },
      { id: staffClient.messageId, authorKind: 'STAFF', visibility: 'CLIENT', body: 'Public reply from staff' },
    ]);
    expect(visible.some((m) => m.id === staffInternal.messageId)).toBe(false);

    const cardAfter = await fixture.asRuntime((client) =>
      readClientCard(
        client,
        {
          ring,
          keySlots,
          environment: 'SYNTHETIC',
          gate,
          audit,
          clientMessages: {
            listVisibleMessages: (c, input) => listClientMessages(c, clientPorts, input),
          },
        },
        { context: account.context, requestHandle },
      ),
    );
    expect(cardAfter.projection.messages?.map((m) => ({ id: m.id, body: m.body }))).toEqual([
      { id: clientMsg.messageId, body: 'Hello from client' },
      { id: staffClient.messageId, body: 'Public reply from staff' },
    ]);

    const staffView = await fixture.asRuntime((client) =>
      listStaffMessages(client, staffPorts, { staffId: fixture.staffId, requestId }),
    );
    expect(staffView).toHaveLength(3);
    expect(staffView.map((m) => ({ id: m.id, authorKind: m.authorKind, visibility: m.visibility }))).toEqual([
      { id: clientMsg.messageId, authorKind: 'C', visibility: 'CLIENT' },
      { id: staffInternal.messageId, authorKind: 'STAFF', visibility: 'INTERNAL' },
      { id: staffClient.messageId, authorKind: 'STAFF', visibility: 'CLIENT' },
    ]);

    const { rows: [crmReg] } = await fixture.migrator.query<{ rel: string | null }>(
      `SELECT to_regclass('p06_crm.comments')::text AS rel`,
    );
    if (crmReg?.rel) {
      const { rows: [crmCount] } = await fixture.migrator.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM p06_crm.comments WHERE request_id = $1::uuid',
        [requestId],
      );
      expect(crmCount?.count).toBe('0');
    } else {
      expect(crmReg?.rel).toBeNull();
    }
  });

  it('rejects C actor inserting visibility = INTERNAL via DB CHECK constraint', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79991112234');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79991112234');
    const requestId = submitted.receipt.requestId;
    const messageId = randomUUID();
    const idempotencyKey = randomUUID();
    const correlationId = randomUUID();
    const hmac = idempotencyHmac({
      ring,
      namespace: `TestCheck:${account.endpointId}:${requestId}`,
      canonicalIntent: 'test',
    });
    const sealed = sealMessagePayload(
      ring,
      { environment: 'SYNTHETIC', requestId, messageId },
      'Should be rejected',
    );

    const code = await fixture.asRuntimeTrial(async (client) => {
      const auditId = await recordAuditInTx(client, 'P07_SEND_CLIENT_MESSAGE', correlationId, { test: true });
      await client.query(
        `INSERT INTO foundation.request_messages (
           id, request_id, visibility, author_kind, principal,
           author_identity_id, author_endpoint_id, author_staff_id,
           request_version, correlation_id, idempotency_key, key_id, fingerprint, audit_id
         ) VALUES (
           $1::uuid, $2::uuid, 'INTERNAL', 'C', $3,
           $4::uuid, $5::uuid, NULL,
           1, $6::uuid, $7::uuid, $8, $9, $10::uuid
         )`,
        [
          messageId,
          requestId,
          `C:${account.endpointId}`,
          account.identityId,
          account.endpointId,
          correlationId,
          idempotencyKey,
          hmac.keyId,
          hmac.digest,
          auditId,
        ],
      );
      await client.query(
        `INSERT INTO foundation.request_message_payloads (
           id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8)`,
        [
          randomUUID(),
          messageId,
          sealed.keyId,
          sealed.wrappedDek,
          sealed.nonce,
          sealed.ciphertext,
          sealed.authTag,
          sealed.aadContext,
        ],
      );
    });

    expect(code).toBe('23514');
  });

  it('[SHOULD-04] listStaffMessages fails closed with 503 DEPENDENCY_UNAVAILABLE if audit is missing at runtime before any decryption', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79991112235');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79991112235');
    const requestId = submitted.receipt.requestId;
    const staffPorts = {
      ring,
      environment: 'SYNTHETIC',
      gate,
      staffCapability: createStaffCapabilityAllowAll(new Set([fixture.cityId])),
      audit,
    };

    await sendStaffMessage(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      requestId,
      text: 'Encrypted staff message',
      visibility: 'INTERNAL',
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });

    let keysAccessed = false;
    const spyRing: KeyringConfig = {
      ...ring,
      keys: new Proxy(ring.keys, {
        get(target, prop, receiver) {
          keysAccessed = true;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      }),
    };

    await expect(
      fixture.asRuntime((client) =>
        listStaffMessages(
          client,
          {
            ring: spyRing,
            environment: 'SYNTHETIC',
            gate,
            staffCapability: staffPorts.staffCapability,
            audit: undefined as unknown as typeof audit,
          },
          { staffId: fixture.staffId, requestId },
        ),
      ),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', status: 503 });

    expect(keysAccessed).toBe(false);
  });
});
