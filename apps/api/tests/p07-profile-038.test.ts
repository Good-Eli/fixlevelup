/**
 * P07-05a · Physical profile P07 readiness & 038 drift detection (docs/P07-05-CONTRACT.md §10).
 */
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { verifyPhysicalProfile } from '../src/infrastructure/admission/physical-profile.js';
import { probeP07Catalog, probeP07Family } from '../src/infrastructure/database/p07-profile-catalog.js';
import { reconciliationKey } from '../src/notifications/index.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05a · P07 physical profile & 038 drift detection', () => {
  it('reports READY on schema with 038..039', async () => {
    const fixture = await startP07Database();
    try {
      expect(await fixture.asRuntime((client) => probeP07Catalog(client))).toBe(true);
      expect(await fixture.asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
      expect(
        await fixture.asRuntime((client) => verifyPhysicalProfile(client, { database: fixture.database }, 'P07')),
      ).toBe(true);
    } finally {
      await fixture.close();
    }
  }, 30_000);

  it('reports DRIFTED when any 038 guard trigger is dropped, a CHECK is weakened, or a table privilege is granted', async () => {
    const drifts = [
      {
        name: 'drop notification_attempts_guard',
        sql: 'DROP TRIGGER notification_attempts_guard ON foundation.notification_attempts',
      },
      {
        name: 'drop identity_notification_settings_guard',
        sql: 'DROP TRIGGER identity_notification_settings_guard ON foundation.identity_notification_settings',
      },
      {
        name: 'drop endpoint_number_prompts_guard',
        sql: 'DROP TRIGGER endpoint_number_prompts_guard ON foundation.endpoint_number_prompts',
      },
      {
        name: 'drop notification_outbox_skips_guard',
        sql: 'DROP TRIGGER notification_outbox_skips_guard ON foundation.notification_outbox_skips',
      },
      {
        name: 'weaken notification_attempts_template_check',
        sql: `ALTER TABLE foundation.notification_attempts
              DROP CONSTRAINT notification_attempts_template_check,
              ADD CONSTRAINT notification_attempts_template_check CHECK (template_version >= 0)`,
      },
      {
        name: 'table-level SELECT grant on notification_attempts',
        sql: 'GRANT SELECT ON foundation.notification_attempts TO fixlevelup_runtime',
      },
      {
        name: 'table-level DELETE grant on notification_outbox_skips',
        sql: 'GRANT DELETE ON foundation.notification_outbox_skips TO fixlevelup_runtime',
      },
    ] as const;

    for (const drift of drifts) {
      const isolated = await startP07Database();
      try {
        expect(await isolated.asRuntime((client) => probeP07Catalog(client)), drift.name).toBe(true);
        expect(await isolated.asRuntime((client) => probeP07Family(client, isolated.database)), drift.name).toBe(true);

        await isolated.migrator.query(drift.sql);

        expect(await isolated.asRuntime((client) => probeP07Catalog(client)), drift.name).toBe(false);
        expect(await isolated.asRuntime((client) => probeP07Family(client, isolated.database)), drift.name).toBe(false);
        expect(
          await isolated.asRuntime((client) => verifyPhysicalProfile(client, { database: isolated.database }, 'P07')),
          drift.name,
        ).toBe(false);
      } finally {
        await isolated.close();
      }
    }
  }, 300_000);

  it('[SHOULD-07a] rejects updating a PENDING (in_flight = false) RESERVE attempt to primary connection/endpoint/binding with SQLSTATE 23514', async () => {
    const fixture = await startP07Database();
    try {
      const ring = createP0705Keyring();
      const keySlots = createMemoryKeySlots();
      const basics = await seedCatalogBasics(fixture);
      const primary = await seedBoundAccount(fixture, ring, keySlots, '+79997050381', { provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, primary.context, '+79997050381');

      const reserveConnId = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const reserveEpId = randomUUID();
      const reserveBindingId = randomUUID();
      const primaryAttemptId = randomUUID();
      const reserveAttemptId = randomUUID();
      const correlationId = randomUUID();

      const { rows: [outboxRow] } = await fixture.runtime.query<{ id: string }>(
        `SELECT id
           FROM foundation.outbox_events
          WHERE payload->>'requestId' = $1
            AND event_type = 'REQUEST_EFFECT_RECORDED'`,
        [req.receipt.requestId],
      );
      if (!outboxRow) {
        throw new Error('Expected REQUEST_EFFECT_RECORDED outbox row');
      }

      await fixture.asRuntime(async (client) => {
        await client.query(
          `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
           VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
          [reserveEpId, reserveConnId, `max-038-${randomUUID().slice(0, 8)}`],
        );
        await client.query(
          `INSERT INTO foundation.endpoint_bindings
             (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
          [reserveBindingId, reserveEpId, primary.identityId],
        );

        await client.query(
          `INSERT INTO foundation.notification_attempts (
             id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
             connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
             client_status, template_code, template_version, state,
             reconciliation_key, correlation_id
           ) VALUES (
             $1::uuid, $2::uuid, $2::uuid, $3::uuid, 'REQUEST_ACCEPTED', 'PRIMARY',
             $4::uuid, $5::uuid, $6::uuid, $7::uuid, 1,
             'ACCEPTED', 'REQUEST_ACCEPTED', 1, 'PENDING',
             $8, $9::uuid
           )`,
          [
            primaryAttemptId,
            req.receipt.requestId,
            primary.identityId,
            primary.context.connectionId,
            primary.endpointId,
            primary.bindingId,
            outboxRow.id,
            reconciliationKey({
              sourceId: req.receipt.requestId,
              recipientIdentityId: primary.identityId,
              purpose: 'REQUEST_ACCEPTED',
              attemptKind: 'PRIMARY',
            }),
            correlationId,
          ],
        );

        await client.query(
          `UPDATE foundation.notification_attempts
              SET state = 'FAILED',
                  failure_code = 'PERMANENT',
                  settled_by = 'SEND',
                  settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [primaryAttemptId],
        );

        await client.query(
          `INSERT INTO foundation.notification_attempts (
             id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
             connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
             client_status, template_code, template_version, state, reconciliation_key, correlation_id
           ) VALUES (
             $1::uuid, $2::uuid, $2::uuid, $3::uuid, 'REQUEST_ACCEPTED', 'RESERVE',
             $4::uuid, $5::uuid, $6::uuid, $7::uuid, 1,
             'ACCEPTED', 'REQUEST_ACCEPTED', 1, 'PENDING', $8, $9::uuid
           )`,
          [
            reserveAttemptId,
            req.receipt.requestId,
            primary.identityId,
            reserveConnId,
            reserveEpId,
            reserveBindingId,
            outboxRow.id,
            reconciliationKey({
              sourceId: req.receipt.requestId,
              recipientIdentityId: primary.identityId,
              purpose: 'REQUEST_ACCEPTED',
              attemptKind: 'RESERVE',
            }),
            correlationId,
          ],
        );

        await expect(
          client.query(
            `UPDATE foundation.notification_attempts
                SET connection_id = $2::uuid,
                    endpoint_id = $3::uuid,
                    binding_id = $4::uuid
              WHERE id = $1::uuid`,
            [reserveAttemptId, primary.context.connectionId, primary.endpointId, primary.bindingId],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      });
    } finally {
      await fixture.close();
    }
  }, 30_000);
});
