/**
 * P07-06a · Channel policy settings (D90, D91, D95), `ChannelPolicy`,
 * `ProofAdmissionService`, `ContactTaskPolicyPort`, and Б3 inactivity window
 * (docs/P07-06-CONTRACT.md §4.5, §8 `p07-06-policy`).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelAdminFailure,
  createChannelConnection,
  parseIfMatch,
  parsePolicy,
  requestDigest,
  updateChannelPolicy,
  type AdminActor,
  type CommandRequest,
  type UpdateChannelPolicyBody,
} from '../src/channels/admin/index.js';
import { channelContactTaskPolicy, requestCallback, withdrawContactTask } from '../src/contact-tasks/tasks.js';
import { dispatchClientHttpRequest, type ClientHistoryHttpDeps } from '../src/history/http/client-routes.js';
import { decideContinuation } from '../src/requests/identity/continuation.js';
import { issueLinkConfirmation, prepareLinkHandoff } from '../src/requests/identity/link-confirmation.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import {
  channelActivityPolicy,
  ChannelPolicy,
  DEFAULT_CHANNEL_POLICY,
  ProofAdmissionService,
} from '../src/requests/intake/channel-policy.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import { createMemoryKeySlots, createP0705Keyring, initReadyGate, makeProof, seedBoundAccount } from './p07-05-test-helpers.js';

describe('P07-06a policy DTO range validation and If-Match (§4.5)', () => {
  it('accepts boundary values of all 6 fields and rejects out-of-range values', () => {
    const validMin = parsePolicy({
      inactivityMonths: 1,
      proofTtlMinutes: 5,
      callbackDailyLimit: 1,
      ctechTtlHours: 1,
      cliveTtlDays: 1,
      dTtlDays: 1,
      reason: 'min boundary',
    });
    expect(validMin.inactivityMonths).toBe(1);
    expect(validMin.callbackDailyLimit).toBe(1);

    const validMax = parsePolicy({
      inactivityMonths: 60,
      proofTtlMinutes: 60,
      callbackDailyLimit: 20,
      ctechTtlHours: 168,
      cliveTtlDays: 365,
      dTtlDays: 730,
      reason: 'max boundary',
    });
    expect(validMax.dTtlDays).toBe(730);

    const base = {
      inactivityMonths: 6,
      proofTtlMinutes: 15,
      callbackDailyLimit: 3,
      ctechTtlHours: 24,
      cliveTtlDays: 90,
      dTtlDays: 365,
      reason: 'test',
    };
    const badCases: Array<Partial<typeof base>> = [
      { inactivityMonths: 0 },
      { inactivityMonths: 61 },
      { proofTtlMinutes: 4 },
      { proofTtlMinutes: 61 },
      { callbackDailyLimit: 0 },
      { callbackDailyLimit: 21 },
      { ctechTtlHours: 0 },
      { ctechTtlHours: 169 },
      { cliveTtlDays: 0 },
      { cliveTtlDays: 366 },
      { dTtlDays: 0 },
      { dTtlDays: 731 },
    ];
    for (const patch of badCases) {
      expect(() => parsePolicy({ ...base, ...patch })).toThrow(ChannelAdminFailure);
    }

    expect(() => parseIfMatch(undefined)).toThrow(ChannelAdminFailure);
    try {
      parseIfMatch(undefined);
    } catch (err) {
      expect(err).toBeInstanceOf(ChannelAdminFailure);
      expect((err as ChannelAdminFailure).getStatus()).toBe(428);
    }
    expect(parseIfMatch('"v1"')).toBe(1);
  });
});

p07DatabaseIntegration('P07-06a policy DB & ProofAdmissionService (§4.5, §8)', () => {
  let fixture: P07Fixture;
  let pre040Fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
    pre040Fixture = await startP07Database({ stopBefore: '20261206000100_p07_channel_admin_catalog' });
  }, 180_000);

  afterAll(async () => {
    await Promise.all([fixture.close(), pre040Fixture.close()]);
  });

  function makeActor(): AdminActor {
    return { staffId: fixture.staffId };
  }

  function policyRequest(
    body: UpdateChannelPolicyBody,
    expectedVersion: number,
    idempotencyKey = randomUUID(),
  ): CommandRequest<UpdateChannelPolicyBody> {
    const targetRef = 'policy:current';
    const ifMatchHeader = `"v${String(expectedVersion)}"`;
    return {
      command: 'UpdateChannelPolicy',
      targetRef,
      ifMatch: expectedVersion,
      idempotencyKey,
      digest: requestDigest(targetRef, ifMatchHeader, body),
      body,
    };
  }

  it('pre-040 fallback returns DEFAULT_CHANNEL_POLICY and ProofAdmissionService works without table', async () => {
    const policy = await pre040Fixture.asRuntime((client) => ChannelPolicy.current(client));
    expect(policy).toEqual(DEFAULT_CHANNEL_POLICY);

    const issuedAt = new Date('2026-12-01T10:00:00.000Z').toISOString();
    const receivedAt = new Date('2026-12-01T10:10:00.000Z').toISOString();
    const admitted = await pre040Fixture.asRuntime((client) =>
      ProofAdmissionService.admitForEvent(client, {
        connectionId: randomUUID(),
        externalEventId: `pre040-${randomUUID()}`,
        issuedAt,
        receivedAt,
      }),
    );
    expect(admitted.admissionRecordId).toBeNull();
    expect(admitted.policyRevision).toBeNull();
    expect(admitted.admission.fresh).toBe(true);
    expect(admitted.admission.validUntil).toBe('2026-12-01T10:15:00.000Z');
  });

  it('ChannelPolicy.current is MVCC SELECT (does not block under UpdateChannelPolicy lock) and enforces If-Match', async () => {
    const c1 = await fixture.runtime.connect();
    const c2 = await fixture.runtime.connect();
    try {
      await c1.query('BEGIN');
      await c1.query('SELECT version_id FROM foundation.channel_policy_current WHERE singleton FOR UPDATE');

      await c2.query('BEGIN');
      const snap = await ChannelPolicy.current(c2);
      expect(snap.revision).toBe(1);
      expect(snap.inactivityMonths).toBe(6);
      await c2.query('COMMIT');
      await c1.query('ROLLBACK');
    } finally {
      c1.release();
      c2.release();
    }

    // Wrong If-Match -> 412
    await expect(
      fixture.asRuntime((client) =>
        updateChannelPolicy(
          client,
          makeActor(),
          policyRequest(
            {
              inactivityMonths: 12,
              proofTtlMinutes: 20,
              callbackDailyLimit: 2,
              ctechTtlHours: 24,
              cliveTtlDays: 90,
              dTtlDays: 365,
              reason: 'bad version',
            },
            999,
          ),
        ),
      ),
    ).rejects.toMatchObject({ status: 412 });
  });

  it('ProofAdmissionService persists verdict & policyRevision and replays without recomputing after policy change', async () => {
    const connId = await fixture.asRuntime(async (client) => {
      const body = {
        provider: 'TG' as const,
        environment: 'SYNTHETIC' as const,
        externalConnectionId: `tg-policy-${randomUUID()}`,
        reason: 'policy test connection',
      };
      const outcome = await createChannelConnection(client, makeActor(), {
        command: 'CreateChannelConnection',
        targetRef: 'connection:new',
        ifMatch: undefined,
        idempotencyKey: randomUUID(),
        digest: requestDigest('connection:new', undefined, body),
        body,
      });
      return outcome.entityId;
    });

    const eventId = `evt-${randomUUID()}`;
    const issuedAt = '2026-12-01T12:00:00.000Z';
    const receivedAt10m = '2026-12-01T12:10:00.000Z';

    // Under default proofTtlMinutes = 15: 10 minutes later is fresh=true, validUntil=12:15:00Z
    const first = await fixture.asRuntime((client) =>
      ProofAdmissionService.admitForEvent(client, {
        connectionId: connId,
        externalEventId: eventId,
        issuedAt,
        receivedAt: receivedAt10m,
      }),
    );
    expect(first.admission.fresh).toBe(true);
    expect(first.admission.validUntil).toBe('2026-12-01T12:15:00.000Z');
    expect(first.policyRevision).toBe(1);
    expect(first.admissionRecordId).toBeTruthy();

    // Update policy to proofTtlMinutes = 5, inactivityMonths = 2, callbackDailyLimit = 1
    await fixture.asRuntime((client) =>
      updateChannelPolicy(
        client,
        makeActor(),
        policyRequest(
          {
            inactivityMonths: 2,
            proofTtlMinutes: 5,
            callbackDailyLimit: 1,
            ctechTtlHours: 24,
            cliveTtlDays: 90,
            dTtlDays: 365,
            reason: 'tighten ttl and limits',
          },
          1,
        ),
      ),
    );

    // Replay with equivalent timestamptz in +03:00 offset: must return original fresh=true & policyRevision=1
    const replay = await fixture.asRuntime((client) =>
      ProofAdmissionService.admitForEvent(client, {
        connectionId: connId,
        externalEventId: eventId,
        issuedAt: '2026-12-01T15:00:00.000+03:00',
        receivedAt: '2026-12-01T12:59:00.000Z',
      }),
    );
    expect(replay).toEqual(first);

    // Replay with different issuedAt -> CHANNEL_PROOF_REQUIRED
    await expect(
      fixture.asRuntime((client) =>
        ProofAdmissionService.admitForEvent(client, {
          connectionId: connId,
          externalEventId: eventId,
          issuedAt: '2026-12-01T12:00:01.000Z',
        }),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_PROOF_REQUIRED' });

    // New event under policy revision 2 (proofTtlMinutes = 5) -> 10m is NOT fresh
    const second = await fixture.asRuntime((client) =>
      ProofAdmissionService.admitForEvent(client, {
        connectionId: connId,
        externalEventId: `evt-new-${randomUUID()}`,
        issuedAt,
        receivedAt: receivedAt10m,
      }),
    );
    expect(second.policyRevision).toBe(2);
    expect(second.admission.validUntil).toBe('2026-12-01T12:05:00.000Z');
    expect(second.admission.fresh).toBe(false);
  });

  it('channelActivityPolicy uses updated inactivityMonths for Б3 while Б3.1 6-month rule is unchanged, and ContactTaskPolicyPort enforces callbackDailyLimit inside runTx', async () => {
    // Policy is currently at revision 2 (inactivityMonths = 2, callbackDailyLimit = 1)
    const activityPolicy = await fixture.asRuntime((client) => channelActivityPolicy(client));
    expect(activityPolicy).toEqual({ months: 2, revision: 'policy:2' });

    const contactPolicy = await fixture.asRuntime((client) => channelContactTaskPolicy(client));
    expect(contactPolicy).toEqual({ callbackDailyLimit: 1, revision: 'policy:2' });

    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const { gate, audit } = await initReadyGate(fixture);

    const connId = await fixture.asRuntime(async (client) => {
      const body = {
        provider: 'TG' as const,
        environment: 'SYNTHETIC' as const,
        externalConnectionId: `tg-cb-${randomUUID()}`,
        reason: 'callback limit test',
      };
      const outcome = await createChannelConnection(client, makeActor(), {
        command: 'CreateChannelConnection',
        targetRef: 'connection:new',
        ifMatch: undefined,
        idempotencyKey: randomUUID(),
        digest: requestDigest('connection:new', undefined, body),
        body,
      });
      return outcome.entityId;
    });

    const seeded = await seedBoundAccount(fixture, keyring, keySlots, '+79991112233', {
      provider: 'TG',
      connectionId: connId,
    });

    // Б3 decision with 3 months inactivity: under policy:2 (months=2), 3 months >= 2 -> NEW_IDENTITY!
    await fixture.asRuntime((client) =>
      client.query(
        `INSERT INTO foundation.identity_activity (identity_id, last_qualified_at)
         VALUES ($1::uuid, clock_timestamp() - interval '3 months')
         ON CONFLICT (identity_id) DO UPDATE SET last_qualified_at = EXCLUDED.last_qualified_at`,
        [seeded.identityId],
      ),
    );
    const newCtx = { ...seeded.context, subject: `new-subj-${randomUUID().slice(0, 8)}` };
    const decision = await fixture.asRuntime((client) =>
      decideContinuation(
        client,
        { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
        {
          claim: {
            context: newCtx,
            proof: makeProof(newCtx, '+79991112233'),
          },
        },
      ),
    );
    expect(decision.result.rule).toBe('B3');
    expect(decision.identityCreated).toBe(true);

    // Б3.1 6-month window via issueLinkConfirmation is UNCHANGED even though policy inactivityMonths = 2:
    // (a) new endpoint with first_seen_at = 3 months ago (>= 2m inactivity, < 6m Б3.1 window) -> SUCCEEDS!
    const ctxWithin6m = { ...seeded.context, subject: `b31-3m-${randomUUID().slice(0, 8)}` };
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, first_seen_at)
         VALUES ($1::uuid, $2::uuid, $3, date_trunc('second', clock_timestamp()) - interval '3 months')`,
        [randomUUID(), connId, ctxWithin6m.subject],
      );
    });
    const state3m = await fixture.asRuntime((client) =>
      decideContinuation(
        client,
        { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
        { claim: { context: ctxWithin6m, proof: makeProof(ctxWithin6m, '+79991112233') } },
      ),
    );
    expect(state3m.result).toMatchObject({ rule: 'B3', outcome: 'ISOLATED', reason: 'STALE_ACTIVITY' });
    const { pairHandle: handle3m } = await fixture.asRuntime((client) =>
      prepareLinkHandoff(
        client,
        { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
        { context: ctxWithin6m, proof: makeProof(ctxWithin6m, '+79991112233') },
      ),
    );
    const issued3m = await fixture.asRuntime((client) =>
      issueLinkConfirmation(
        client,
        { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
        { pairHandle: handle3m, context: seeded.context, key: randomUUID() },
      ),
    );
    expect(issued3m.confirmationId).toBeTruthy();
    expect(Date.parse(issued3m.windowEnd)).toBeGreaterThan(Date.now() + 60 * 86_400_000);

    // (b) new endpoint with first_seen_at = 7 months ago (>= 6m Б3.1 window) -> REJECTED with HISTORY_NOT_AVAILABLE
    const ctxPast6m = { ...seeded.context, subject: `b31-7m-${randomUUID().slice(0, 8)}` };
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, first_seen_at)
         VALUES ($1::uuid, $2::uuid, $3, date_trunc('second', clock_timestamp()) - interval '7 months')`,
        [randomUUID(), connId, ctxPast6m.subject],
      );
    });
    await fixture.asRuntime((client) =>
      decideContinuation(
        client,
        { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
        { claim: { context: ctxPast6m, proof: makeProof(ctxPast6m, '+79991112233') } },
      ),
    );
    const { pairHandle: handle7m } = await fixture.asRuntime((client) =>
      prepareLinkHandoff(
        client,
        { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
        { context: ctxPast6m, proof: makeProof(ctxPast6m, '+79991112233') },
      ),
    );
    await expect(
      fixture.asRuntime((client) =>
        issueLinkConfirmation(
          client,
          { ring: keyring, keySlots, activityPolicy: channelActivityPolicy },
          { pairHandle: handle7m, context: seeded.context, key: randomUUID() },
        ),
      ),
    ).rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });

    // ContactTaskPolicyPort inside runTx: callbackDailyLimit = 1 allows 1st callback and rejects 2nd with DAILY_LIMIT_REACHED
    const ports = {
      ring: keyring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      staffCapability: { hasCapability: () => Promise.resolve(true) },
      contactTaskPolicy: channelContactTaskPolicy,
    };

    const firstCb = await requestCallback(fixture.runtime, ports, {
      context: seeded.context,
      cityId: fixture.cityId,
      numberPeriodId: seeded.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    expect(firstCb.replayed).toBe(false);

    // Withdraw first callback so OPEN_TASK_EXISTS doesn't fire, then try second -> DAILY_LIMIT_REACHED because limit=1!
    await withdrawContactTask(fixture.runtime, ports, {
      context: seeded.context,
      taskId: (firstCb.task as { id: string }).id,
    });

    await expect(
      requestCallback(fixture.runtime, ports, {
        context: seeded.context,
        cityId: fixture.cityId,
        numberPeriodId: seeded.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow(RequestFailure);
  });

  it('client-routes.ts wires ProofAdmissionService on proof endpoints when externalEventId is present', async () => {
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const { gate, journal, audit } = await initReadyGate(fixture);
    const connId = await fixture.asRuntime(async (client) => {
      const body = {
        provider: 'TG' as const,
        environment: 'SYNTHETIC' as const,
        externalConnectionId: `tg-http-${randomUUID()}`,
        reason: 'client-routes proof admission',
      };
      const outcome = await createChannelConnection(client, makeActor(), {
        command: 'CreateChannelConnection',
        targetRef: 'connection:new',
        ifMatch: undefined,
        idempotencyKey: randomUUID(),
        digest: requestDigest('connection:new', undefined, body),
        body,
      });
      return outcome.entityId;
    });

    let admittedCalls = 0;
    const deps: ClientHistoryHttpDeps = {
      pool: fixture.runtime,
      ring: keyring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy: channelActivityPolicy,
      proofAdmission: {
        async admitForEvent(client, input) {
          admittedCalls += 1;
          return ProofAdmissionService.admitForEvent(client, input);
        },
      },
      resolveChannelContext: () => ({
        provider: 'TG',
        connectionId: connId,
        subject: '999888777',
        environment: 'SYNTHETIC',
      }),
    };

    const res = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      body: '',
      setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
      end(chunk?: string | Buffer) { if (chunk !== undefined) { this.body += chunk.toString(); } },
    };

    const ctx = {
      provider: 'TG' as const,
      connectionId: connId,
      subject: '999888777',
      environment: 'SYNTHETIC' as const,
    };
    await dispatchClientHttpRequest(
      deps,
      {
        method: 'POST',
        url: '/api/v1/client/group/invitations/preview',
        headers: {},
        body: {
          token: 'invalid-token',
          externalEventId: `http-evt-${randomUUID()}`,
          proof: makeProof(ctx, '+79991112233'),
        },
      } as never,
      res as never,
    ).catch(() => undefined);

    expect(admittedCalls).toBe(1);
  });
});
