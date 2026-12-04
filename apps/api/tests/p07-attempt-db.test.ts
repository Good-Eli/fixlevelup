import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { reconciliationKey } from '../src/notifications/routing.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07-05a notification_attempts DB constraints & guard', () => {
  let fixture: P07Fixture;
  let close: (() => Promise<void>) | undefined;
  let ring: ReturnType<typeof createP0705Keyring>;
  let keySlots: ReturnType<typeof createMemoryKeySlots>;
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    close = () => fixture.close();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    basics = await seedCatalogBasics(fixture);
  });

  afterAll(async () => {
    await close?.();
  });

  async function seedOutboxEvent(): Promise<string> {
    const id = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, 'REQUEST_EFFECT_RECORDED', '{}'::jsonb)`,
        [id, randomUUID()],
      );
    });
    return id;
  }

  async function insertPendingAttempt(
    client: PoolClient,
    input: {
      readonly id?: string;
      readonly requestId: string;
      readonly sourceId: string;
      readonly recipientIdentityId: string;
      readonly purpose?: string;
      readonly attemptKind?: 'PRIMARY' | 'RESERVE';
      readonly connectionId: string;
      readonly endpointId: string;
      readonly bindingId: string;
      readonly outboxEventId: string;
    },
  ): Promise<string> {
    const id = input.id ?? randomUUID();
    const purpose = input.purpose ?? 'REQUEST_ACCEPTED';
    const attemptKind = input.attemptKind ?? 'PRIMARY';
    const key = reconciliationKey({
      sourceId: input.sourceId,
      recipientIdentityId: input.recipientIdentityId,
      purpose: purpose as 'REQUEST_ACCEPTED',
      attemptKind,
    });
    await client.query(
      `INSERT INTO foundation.notification_attempts
         (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
          connection_id, endpoint_id, binding_id, outbox_event_id,
          request_version, client_status, template_code, template_version,
          state, reconciliation_key, correlation_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
               $7::uuid, $8::uuid, $9::uuid, $10::uuid,
               1, 'ACCEPTED', 'REQUEST_ACCEPTED', 1,
               'PENDING', $11, $12::uuid)`,
      [
        id,
        input.requestId,
        input.sourceId,
        input.recipientIdentityId,
        purpose,
        attemptKind,
        input.connectionId,
        input.endpointId,
        input.bindingId,
        input.outboxEventId,
        key,
        randomUUID(),
      ],
    );
    return id;
  }

  it('enforces uniqueness of delivery key (source_id, recipient_identity_id, purpose, attempt_kind)', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79004440001');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79004440001');
    const sourceId = randomUUID();
    const outbox1 = await seedOutboxEvent();
    const outbox2 = await seedOutboxEvent();

    await fixture.asRuntime(async (client) => {
      await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId,
        recipientIdentityId: account.identityId,
        connectionId: account.context.connectionId,
        endpointId: account.endpointId,
        bindingId: account.bindingId,
        outboxEventId: outbox1,
      });
    });

    const dupCode = await fixture.asRuntimeTrial(async (client) => {
      // Use a distinct reconciliation_key to isolate the delivery_key unique constraint
      await client.query(
        `INSERT INTO foundation.notification_attempts
           (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
            connection_id, endpoint_id, binding_id, outbox_event_id,
            request_version, client_status, template_code, template_version,
            state, reconciliation_key, correlation_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'REQUEST_ACCEPTED', 'PRIMARY',
                 $5::uuid, $6::uuid, $7::uuid, $8::uuid,
                 1, 'ACCEPTED', 'REQUEST_ACCEPTED', 1,
                 'PENDING', $9, $10::uuid)`,
        [
          randomUUID(),
          submitted.receipt.requestId,
          sourceId,
          account.identityId,
          account.context.connectionId,
          account.endpointId,
          account.bindingId,
          outbox2,
          'b'.repeat(64),
          randomUUID(),
        ],
      );
    });
    expect(dupCode).toBe('23505');
  });

  it('enforces external_message_id CHECK in PENDING, UNKNOWN, and SENT', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79004440002');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79004440002');
    const outboxId = await seedOutboxEvent();

    // Forbidden in PENDING
    const pendingWithExt = await fixture.asRuntimeTrial(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: account.identityId,
        connectionId: account.context.connectionId,
        endpointId: account.endpointId,
        bindingId: account.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts
            SET external_message_id = 'ext-forbidden-in-pending'
          WHERE id = $1::uuid`,
        [id],
      );
    });
    expect(pendingWithExt).toBe('23514');

    // Allowed in UNKNOWN (with or without external_message_id)
    const unknownAttemptId = await fixture.asRuntime(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: account.identityId,
        connectionId: account.context.connectionId,
        endpointId: account.endpointId,
        bindingId: account.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'UNKNOWN', settled_by = 'SEND', external_message_id = 'ext-in-unknown'
          WHERE id = $1::uuid`,
        [id],
      );
      return id;
    });

    // SENT without external_message_id forbidden for settled_by = 'SEND'
    const sentWithoutExtBySend = await fixture.asRuntimeTrial(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: account.identityId,
        connectionId: account.context.connectionId,
        endpointId: account.endpointId,
        bindingId: account.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'SENT', settled_by = 'SEND', external_message_id = NULL
          WHERE id = $1::uuid`,
        [id],
      );
    });
    expect(sentWithoutExtBySend).toBe('23514');

    // SENT without external_message_id allowed ONLY with settled_by = 'RECONCILE'
    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'SENT', settled_by = 'RECONCILE', external_message_id = NULL
          WHERE id = $1::uuid`,
        [unknownAttemptId],
      );
    });
    const { rows: [settled] } = await fixture.runtime.query<{
      state: string;
      settled_by: string | null;
      external_message_id: string | null;
    }>(
      `SELECT state, settled_by, external_message_id
         FROM foundation.notification_attempts
        WHERE id = $1::uuid`,
      [unknownAttemptId],
    );
    expect(settled).toEqual({
      state: 'SENT',
      settled_by: 'RECONCILE',
      external_message_id: null,
    });
  });

  it('enforces guard transitions: terminal SENT/FAILED, UNKNOWN -> SENT/FAILED via RECONCILE, and RESERVE rules', async () => {
    const accountTg = await seedBoundAccount(fixture, ring, keySlots, '+79004440003', { provider: 'TG' });
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, accountTg.context, '+79004440003');
    const outboxId = await seedOutboxEvent();

    // Add MAX account for same identity + second TG endpoint on another TG connection
    const accountMax = await seedBoundAccount(fixture, ring, keySlots, '+79004440099', {
      provider: 'MAX',
      mode: 'LOCAL_ONLY',
    });
    // Link accountMax.endpointId to accountTg.identityId
    const maxBindingForTgId = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'USER_UNLINKED'
          WHERE id = $1::uuid`,
        [accountMax.bindingId],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 2, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
        [maxBindingForTgId, accountMax.endpointId, accountTg.identityId],
      );
    });

    const otherTgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const otherTgEp = randomUUID();
    const otherTgBinding = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
         VALUES ($1::uuid, $2::uuid, 'tg-other', 'ACTIVE')`,
        [otherTgEp, otherTgConn],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
        [otherTgBinding, otherTgEp, accountTg.identityId],
      );
    });

    // 1. Terminal SENT cannot transition
    const sentId = await fixture.asRuntime(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: accountTg.identityId,
        connectionId: accountTg.context.connectionId,
        endpointId: accountTg.endpointId,
        bindingId: accountTg.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'SENT', settled_by = 'SEND', external_message_id = 'ext-terminal-1'
          WHERE id = $1::uuid`,
        [id],
      );
      return id;
    });
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'PERMANENT', settled_by = 'RECONCILE', external_message_id = NULL
          WHERE id = $1::uuid`,
        [sentId],
      );
    })).toBe('23514');

    // 2. UNKNOWN -> SENT/FAILED requires settled_by = 'RECONCILE'
    const unkId = await fixture.asRuntime(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: accountTg.identityId,
        connectionId: accountTg.context.connectionId,
        endpointId: accountTg.endpointId,
        bindingId: accountTg.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts SET state = 'UNKNOWN', settled_by = 'SEND' WHERE id = $1::uuid`,
        [id],
      );
      return id;
    });
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'NOT_DELIVERED', settled_by = 'SEND'
          WHERE id = $1::uuid`,
        [unkId],
      );
    })).toBe('23514');

    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'NOT_DELIVERED', settled_by = 'RECONCILE'
          WHERE id = $1::uuid`,
        [unkId],
      );
    });
    // Terminal FAILED cannot transition either
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'SENT', failure_code = NULL, settled_by = 'RECONCILE'
          WHERE id = $1::uuid`,
        [unkId],
      );
    })).toBe('23514');

    // 3. RESERVE without FAILED primary rejected
    expect(await fixture.asRuntimeTrial(async (client) => {
      await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: accountTg.identityId,
        attemptKind: 'RESERVE',
        connectionId: accountMax.context.connectionId,
        endpointId: accountMax.endpointId,
        bindingId: maxBindingForTgId,
        outboxEventId: outboxId,
      });
    })).toBe('23514');

    // 4. RESERVE with CONSENT_REVOKED primary rejected
    const consentRevokedSrc = randomUUID();
    await fixture.asRuntime(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: consentRevokedSrc,
        recipientIdentityId: accountTg.identityId,
        connectionId: accountTg.context.connectionId,
        endpointId: accountTg.endpointId,
        bindingId: accountTg.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'CONSENT_REVOKED', settled_by = 'PRECHECK'
          WHERE id = $1::uuid`,
        [id],
      );
    });
    expect(await fixture.asRuntimeTrial(async (client) => {
      await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: consentRevokedSrc,
        recipientIdentityId: accountTg.identityId,
        attemptKind: 'RESERVE',
        connectionId: accountMax.context.connectionId,
        endpointId: accountMax.endpointId,
        bindingId: maxBindingForTgId,
        outboxEventId: outboxId,
      });
    })).toBe('23514');

    // 5. RESERVE on same provider (TG -> TG) rejected, different provider (TG -> MAX) allowed
    const failedSrc = randomUUID();
    await fixture.asRuntime(async (client) => {
      const id = await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: failedSrc,
        recipientIdentityId: accountTg.identityId,
        connectionId: accountTg.context.connectionId,
        endpointId: accountTg.endpointId,
        bindingId: accountTg.bindingId,
        outboxEventId: outboxId,
      });
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'PERMANENT', settled_by = 'SEND'
          WHERE id = $1::uuid`,
        [id],
      );
    });

    expect(await fixture.asRuntimeTrial(async (client) => {
      await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: failedSrc,
        recipientIdentityId: accountTg.identityId,
        attemptKind: 'RESERVE',
        connectionId: otherTgConn,
        endpointId: otherTgEp,
        bindingId: otherTgBinding,
        outboxEventId: outboxId,
      });
    })).toBe('23514');

    await fixture.asRuntime(async (client) => {
      await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: failedSrc,
        recipientIdentityId: accountTg.identityId,
        attemptKind: 'RESERVE',
        connectionId: accountMax.context.connectionId,
        endpointId: accountMax.endpointId,
        bindingId: maxBindingForTgId,
        outboxEventId: outboxId,
      });
    });
  });

  it('allows endpoint reselection ONLY when PENDING & in_flight=false, and rejects connection_id mismatch with endpoint', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79004440004', { provider: 'TG' });
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79004440004');
    const outboxId = await seedOutboxEvent();

    const ep2 = randomUUID();
    const bind2 = randomUUID();
    const otherConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
         VALUES ($1::uuid, $2::uuid, 'tg-ep2', 'ACTIVE')`,
        [ep2, account.context.connectionId],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
        [bind2, ep2, account.identityId],
      );
    });

    // connection_id mismatch on INSERT rejected
    expect(await fixture.asRuntimeTrial(async (client) => {
      await insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: account.identityId,
        connectionId: otherConn,
        endpointId: account.endpointId,
        bindingId: account.bindingId,
        outboxEventId: outboxId,
      });
    })).toBe('23514');

    // Valid PENDING attempt
    const attemptId = await fixture.asRuntime(async (client) =>
      insertPendingAttempt(client, {
        requestId: submitted.receipt.requestId,
        sourceId: randomUUID(),
        recipientIdentityId: account.identityId,
        connectionId: account.context.connectionId,
        endpointId: account.endpointId,
        bindingId: account.bindingId,
        outboxEventId: outboxId,
      }),
    );

    // connection_id mismatch on UPDATE rejected
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid
          WHERE id = $1::uuid`,
        [attemptId, otherConn, ep2, bind2],
      );
    })).toBe('23514');

    // Reselection allowed when PENDING & in_flight=false
    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET endpoint_id = $2::uuid, binding_id = $3::uuid
          WHERE id = $1::uuid`,
        [attemptId, ep2, bind2],
      );
    });

    // Set in_flight = true -> further reselection rejected
    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts SET in_flight = true WHERE id = $1::uuid`,
        [attemptId],
      );
    });
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET endpoint_id = $2::uuid, binding_id = $3::uuid
          WHERE id = $1::uuid`,
        [attemptId, account.endpointId, account.bindingId],
      );
    })).toBe('23514');
  });
});
