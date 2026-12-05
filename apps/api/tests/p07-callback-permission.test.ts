import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import {
  readCallbackNumber,
  requestCallback,
  takeContactTask,
} from '../src/contact-tasks/index.js';
import type { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { replaceNumber } from '../src/requests/identity/number-change.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedConnection,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05b · callback permission, number change, binding revoke & E5 audit', () => {
  let fixture: P07Fixture;
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  const environment = 'SYNTHETIC';
  let gate: RevocationRuntimeGate;
  let journal: LocalDurableRevocationJournal;
  let audit: ReturnType<typeof import('../src/history/access/audit.js').createHistoryAudit>;
  const staffCapability = createStaffCapabilityAllowAll();

  beforeAll(async () => {
    fixture = await startP07Database();
    ({ gate, journal, audit } = await initReadyGate(fixture));
  });

  afterAll(async () => {
    await fixture.close();
  });

  function ports() {
    return {
      ring,
      keySlots,
      environment,
      gate,
      audit,
      staffCapability,
    };
  }

  async function expectFailure(promise: Promise<unknown>, code: string): Promise<void> {
    try {
      await promise;
      throw new Error(`Expected RequestFailure(${code}), but succeeded`);
    } catch (error) {
      expect(error).toBeInstanceOf(RequestFailure);
      expect((error as RequestFailure).code).toBe(code);
    }
  }

  it('rejects wrong numberPeriodId with 409 CONFLICT', async () => {
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995020001');
    await expectFailure(
      requestCallback(fixture.runtime, ports(), {
        context: acc.context,
        cityId: fixture.cityId,
        numberPeriodId: randomUUID(),
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      }),
      'CONFLICT',
    );
  });

  it('transitions task to CANCELLED/ACCESS_LOST and returns 409 CALLBACK_PERMISSION_LOST on TakeContactTask after Г3 replaceNumber', async () => {
    const phone1 = '+79995020002';
    const phone2 = '+79995020003';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone1);

    const cb = await requestCallback(fixture.runtime, ports(), {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });

    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const proofNow = clk?.now ?? new Date();
    await fixture.asRuntime((tx) =>
      replaceNumber(
        tx,
        { ring, keySlots, revocationJournal: journal, revocationGate: gate },
        {
          expectedBindingVersion: 1,
          newClaim: { context: acc.context, proof: makeProof(acc.context, phone2, { issuedAt: proofNow, receivedAt: proofNow }) },
          key: randomUUID(),
        },
      ),
    );

    await expectFailure(
      takeContactTask(fixture.runtime, ports(), {
        staffId: fixture.staffId,
        taskId: cb.task.id,
        expectedVersion: 1,
      }),
      'CALLBACK_PERMISSION_LOST',
    );

    const { rows: [row] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.callback_requests WHERE id = $1::uuid`,
      [cb.task.id],
    );
    expect(row?.state).toBe('CANCELLED');
    expect(row?.close_reason).toBe('ACCESS_LOST');
  });

  it('transitions task to CANCELLED/ACCESS_LOST on ReadCallbackNumber when binding is revoked', async () => {
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995020004');
    const cb = await requestCallback(fixture.runtime, ports(), {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, ports(), {
      staffId: fixture.staffId,
      taskId: cb.task.id,
      expectedVersion: 1,
    });

    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [acc.bindingId],
    );

    await expectFailure(
      readCallbackNumber(fixture.runtime, ports(), {
        staffId: fixture.staffId,
        taskId: cb.task.id,
      }),
      'CALLBACK_PERMISSION_LOST',
    );

    const { rows: [row] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.callback_requests WHERE id = $1::uuid`,
      [cb.task.id],
    );
    expect(row?.state).toBe('CANCELLED');
    expect(row?.close_reason).toBe('ACCESS_LOST');
  });

  it('closes task ACCESS_LOST without decryption or P07_READ_CALLBACK_NUMBER audit when p07_read_identity_phone_cell mismatches call_number_period_id (E5)', async () => {
    const phone1 = '+79995020005';
    const phone2 = '+79995020006';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone1);
    const cb = await requestCallback(fixture.runtime, ports(), {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, ports(), {
      staffId: fixture.staffId,
      taskId: cb.task.id,
      expectedVersion: 1,
    });

    // Replace number while task is ASSIGNED -> p07_read_identity_phone_cell returns new period id !== call_number_period_id
    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const proofNow = clk?.now ?? new Date();
    await fixture.asRuntime((tx) =>
      replaceNumber(
        tx,
        { ring, keySlots, revocationJournal: journal, revocationGate: gate },
        {
          expectedBindingVersion: 1,
          newClaim: { context: acc.context, proof: makeProof(acc.context, phone2, { issuedAt: proofNow, receivedAt: proofNow }) },
          key: randomUUID(),
        },
      ),
    );

    let keySlotReadCalled = false;
    const spyPorts = {
      ...ports(),
      keySlots: {
        environment,
        create: keySlots.create.bind(keySlots),
        read: async (ref: Parameters<typeof keySlots.read>[0]) => {
          keySlotReadCalled = true;
          return keySlots.read(ref);
        },
      },
    };

    await expectFailure(
      readCallbackNumber(fixture.runtime, spyPorts, {
        staffId: fixture.staffId,
        taskId: cb.task.id,
      }),
      'CALLBACK_PERMISSION_LOST',
    );
    expect(keySlotReadCalled).toBe(false);

    const { rows: [row] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.callback_requests WHERE id = $1::uuid`,
      [cb.task.id],
    );
    expect(row?.state).toBe('CANCELLED');
    expect(row?.close_reason).toBe('ACCESS_LOST');

    const { rows: auditRows } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_READ_CALLBACK_NUMBER' AND details->>'taskId' = $1`,
      [cb.task.id],
    );
    expect(auditRows).toHaveLength(0);
  });

  it('allows ReadCallbackNumber only for assignee (403 FORBIDDEN for other staff) and records P07_READ_CALLBACK_NUMBER audit before decryption', async () => {
    const phone = '+79995020007';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone);
    const cb = await requestCallback(fixture.runtime, ports(), {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, ports(), {
      staffId: fixture.staffId,
      taskId: cb.task.id,
      expectedVersion: 1,
    });

    await expectFailure(
      readCallbackNumber(fixture.runtime, ports(), {
        staffId: randomUUID(),
        taskId: cb.task.id,
      }),
      'FORBIDDEN',
    );

    const events: string[] = [];
    const spyPorts = {
      ...ports(),
      audit: {
        record: async (operation: string, correlationId: string, details: Record<string, unknown>) => {
          events.push(`audit:${operation}`);
          return audit.record(operation, correlationId, details);
        },
      },
      keySlots: {
        environment,
        create: keySlots.create.bind(keySlots),
        read: async (ref: Parameters<typeof keySlots.read>[0]) => {
          events.push('decrypt:keySlots.read');
          return keySlots.read(ref);
        },
      },
    };

    const res = await readCallbackNumber(fixture.runtime, spyPorts, {
      staffId: fixture.staffId,
      taskId: cb.task.id,
    });
    expect(res.number).toBe(phone);
    expect(events).toEqual(['audit:P07_READ_CALLBACK_NUMBER', 'decrypt:keySlots.read']);

    const { rows: auditRows } = await fixture.migrator.query<{ operation: string }>(
      `SELECT operation FROM foundation.audit_logs
        WHERE operation = 'P07_READ_CALLBACK_NUMBER' AND details->>'taskId' = $1`,
      [cb.task.id],
    );
    expect(auditRows).toHaveLength(1);
  });

  /**
   * A SECOND endpoint of an existing identity on its own connection.
   *
   * `P07-ADAPTER-CORE` §4.3 (`MAX-02`) forbids Г3 on a MAX endpoint, so the "another
   * endpoint of this identity changes the number" scenario is played on a second TG
   * endpoint: the identity-level period still closes, while the FIRST TG binding stays
   * ACTIVE — which is exactly the shape `[SHOULD-09]` is about.
   */
  async function seedSecondEndpoint(identityId: string, firstEndpointId: string,
    provider: 'TG' | 'MAX'): Promise<P07ChannelContext> {
    const connectionId = await seedConnection(fixture, provider, 'SYNTHETIC');
    const endpointId = randomUUID();
    const bindingId = randomUUID();
    const context: P07ChannelContext = {
      provider,
      connectionId,
      subject: `${provider.toLowerCase()}-${randomUUID().slice(0, 8)}`,
      displayName: 'Test Client second endpoint',
      environment: 'SYNTHETIC',
    };
    const mode = provider === 'TG' ? 'ALLOWED' : 'LOCAL_ONLY';
    const basis = provider === 'TG' ? 'PLATFORM_UNRESTRICTED' : null;
    await fixture.asRuntime(async (tx) => {
      await tx.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
        [endpointId, connectionId, context.subject],
      );
      await tx.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
         VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5)`,
        [bindingId, endpointId, identityId, mode, basis],
      );
      await tx.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
         SELECT $1, $2, $3, $4, p.number_digest, $5, $6,
                clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH'
           FROM foundation.channel_proofs p
          WHERE p.endpoint_id = $7::uuid
          LIMIT 1`,
        [randomUUID(), connectionId, endpointId,
          provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
          createHash('sha256').update(endpointId).digest('hex'),
          provider === 'TG' ? 'TG_USER_ID_MATCH' : 'MAX_BOT_HMAC', firstEndpointId],
      );
    });
    return context;
  }

  it('[SHOULD-09] catches cell.id !== task.call_number_period_id on takeContactTask & readCallbackNumber when a second endpoint of the same identity replaces the number while the first TG binding stays ACTIVE (MAX Г3 is refused)', async () => {
    // 1. acc1 (TG) creates CALLBACK; acc2 (TG, same identity) replaces number -> takeContactTask catches period mismatch
    const acc1 = await seedBoundAccount(fixture, ring, keySlots, '+79995020008', { provider: 'TG' });
    const acc2Context = await seedSecondEndpoint(acc1.identityId, acc1.endpointId, 'TG');
    // §4.3 MAX-02: the MAX endpoint of the same identity cannot replace the number at all.
    const maxContext = await seedSecondEndpoint(acc1.identityId, acc1.endpointId, 'MAX');
    await expect(fixture.asRuntime((tx) => replaceNumber(tx,
      { ring, keySlots, revocationJournal: journal, revocationGate: gate },
      { expectedBindingVersion: 1,
        newClaim: { context: maxContext, proof: makeProof(maxContext, '+79995020012') },
        key: randomUUID() }))).rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });

    const cbForTake = await requestCallback(fixture.runtime, ports(), {
      context: acc1.context,
      cityId: fixture.cityId,
      numberPeriodId: acc1.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });

    const { rows: [clk1] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const proofNow1 = clk1?.now ?? new Date();
    await fixture.asRuntime((tx) =>
      replaceNumber(
        tx,
        { ring, keySlots, revocationJournal: journal, revocationGate: gate },
        {
          expectedBindingVersion: 1,
          newClaim: { context: acc2Context, proof: makeProof(acc2Context, '+79995020009', { issuedAt: proofNow1, receivedAt: proofNow1 }) },
          key: randomUUID(),
        },
      ),
    );

    const { rows: [acc1Binding1] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.endpoint_bindings WHERE id = $1::uuid`,
      [acc1.bindingId],
    );
    expect(acc1Binding1?.state).toBe('ACTIVE');

    await expectFailure(
      takeContactTask(fixture.runtime, ports(), {
        staffId: fixture.staffId,
        taskId: cbForTake.task.id,
        expectedVersion: 1,
      }),
      'CALLBACK_PERMISSION_LOST',
    );
    const { rows: [takeRow] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.callback_requests WHERE id = $1::uuid`,
      [cbForTake.task.id],
    );
    expect(takeRow?.state).toBe('CANCELLED');
    expect(takeRow?.close_reason).toBe('ACCESS_LOST');

    // 2. acc1b (TG) creates CALLBACK and staff takes it; acc2b (TG, same identity) replaces
    // the number -> readCallbackNumber catches period mismatch
    const acc1b = await seedBoundAccount(fixture, ring, keySlots, '+79995020010', { provider: 'TG' });
    const acc2bContext = await seedSecondEndpoint(acc1b.identityId, acc1b.endpointId, 'TG');

    const cbForRead = await requestCallback(fixture.runtime, ports(), {
      context: acc1b.context,
      cityId: fixture.cityId,
      numberPeriodId: acc1b.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, ports(), {
      staffId: fixture.staffId,
      taskId: cbForRead.task.id,
      expectedVersion: 1,
    });

    const { rows: [clk2] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const proofNow2 = clk2?.now ?? new Date();
    await fixture.asRuntime((tx) =>
      replaceNumber(
        tx,
        { ring, keySlots, revocationJournal: journal, revocationGate: gate },
        {
          expectedBindingVersion: 1,
          newClaim: { context: acc2bContext, proof: makeProof(acc2bContext, '+79995020011', { issuedAt: proofNow2, receivedAt: proofNow2 }) },
          key: randomUUID(),
        },
      ),
    );

    const { rows: [acc1bBinding] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.endpoint_bindings WHERE id = $1::uuid`,
      [acc1b.bindingId],
    );
    expect(acc1bBinding?.state).toBe('ACTIVE');

    await expectFailure(
      readCallbackNumber(fixture.runtime, ports(), {
        staffId: fixture.staffId,
        taskId: cbForRead.task.id,
      }),
      'CALLBACK_PERMISSION_LOST',
    );
    const { rows: [readRow] } = await fixture.migrator.query<{ state: string; close_reason: string | null }>(
      `SELECT state, close_reason FROM foundation.callback_requests WHERE id = $1::uuid`,
      [cbForRead.task.id],
    );
    expect(readRow?.state).toBe('CANCELLED');
    expect(readRow?.close_reason).toBe('ACCESS_LOST');
  });
});
