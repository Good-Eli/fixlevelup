/**
 * P07-05b · Physical profile P07 readiness and drift detection for migration 039
 * (docs/P07-05-CONTRACT.md §10).
 */
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { verifyPhysicalProfile } from '../src/infrastructure/admission/physical-profile.js';
import {
  probeP07Catalog,
  probeP07Family,
  readP07Metadata,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

const TRIGGERS_039: readonly { readonly table: string; readonly trigger: string }[] = [
  { table: 'callback_requests', trigger: 'callback_requests_guard' },
  { table: 'request_messages', trigger: 'request_messages_append_only_guard' },
  { table: 'request_message_payloads', trigger: 'request_message_payloads_append_only_guard' },
  { table: 'request_message_tasks', trigger: 'request_message_tasks_append_only_guard' },
  { table: 'inquiry_payloads', trigger: 'inquiry_payloads_guard' },
  { table: 'inquiry_replies', trigger: 'inquiry_replies_guard' },
  { table: 'request_messages', trigger: 'request_messages_payload_deferred_guard' },
  { table: 'callback_requests', trigger: 'callback_requests_inquiry_payload_deferred_guard' },
];

p07DatabaseIntegration('P07 physical profile (039 messages & callbacks)', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
  });

  afterAll(async () => {
    await fixture.close();
  });

  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fixture.runtime.connect();
    try {
      return await run(client);
    } finally {
      client.release();
    }
  }

  async function expectProfileReady(expected: boolean, label: string): Promise<void> {
    expect(await asRuntime((client) => probeP07Catalog(client)), `${label}: probeP07Catalog`).toBe(expected);
    expect(await asRuntime((client) => probeP07Family(client, fixture.database)), `${label}: probeP07Family`).toBe(expected);
    expect(
      await asRuntime((client) => verifyPhysicalProfile(client, { database: fixture.database }, 'P07')),
      `${label}: verifyPhysicalProfile`,
    ).toBe(expected);
  }

  it('reports READY on the complete P07 schema with 039', async () => {
    await expectProfileReady(true, 'baseline 039');
  });

  it('reports DRIFTED when any 039 guard or deferred constraint trigger is dropped', async () => {
    const baseline = await asRuntime((client) => readP07Metadata(client));
    expect(baseline.compatible).toBe(true);

    for (const { table, trigger } of TRIGGERS_039) {
      const { rows: [trg] } = await fixture.migrator.query<{ def: string }>(
        `SELECT pg_get_triggerdef(t.oid) AS def
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
          WHERE c.relnamespace = 'foundation'::regnamespace
            AND c.relname = $1
            AND t.tgname = $2`,
        [table, trigger],
      );
      if (!trg) {
        throw new Error(`Missing 039 trigger ${table}.${trigger}`);
      }

      await fixture.migrator.query(`DROP TRIGGER "${trigger}" ON foundation."${table}"`);
      try {
        await expectProfileReady(false, `dropped ${table}.${trigger}`);
      } finally {
        await fixture.migrator.query(trg.def);
      }
      await expectProfileReady(true, `restored ${table}.${trigger}`);
    }
  }, 30_000);

  it('reports DRIFTED when a 039 CHECK constraint is weakened', async () => {
    await fixture.migrator.query(
      'ALTER TABLE foundation.request_messages DROP CONSTRAINT request_messages_visibility_check',
    );
    await fixture.migrator.query(
      `ALTER TABLE foundation.request_messages ADD CONSTRAINT request_messages_visibility_check
         CHECK (visibility IN ('CLIENT', 'INTERNAL', 'EXTRA'))`,
    );
    try {
      await expectProfileReady(false, 'weakened CHECK');
    } finally {
      await fixture.migrator.query(
        'ALTER TABLE foundation.request_messages DROP CONSTRAINT request_messages_visibility_check',
      );
      await fixture.migrator.query(
        `ALTER TABLE foundation.request_messages ADD CONSTRAINT request_messages_visibility_check
           CHECK (visibility IN ('CLIENT', 'INTERNAL'))`,
      );
    }
    await expectProfileReady(true, 'restored CHECK');
  });

  it('reports DRIFTED when a table-level privilege is granted on a 039 table', async () => {
    await fixture.migrator.query('GRANT TRUNCATE ON foundation.request_messages TO fixlevelup_runtime');
    try {
      await expectProfileReady(false, 'table-level GRANT');
    } finally {
      await fixture.migrator.query('REVOKE TRUNCATE ON foundation.request_messages FROM fixlevelup_runtime');
    }
    await expectProfileReady(true, 'revoked table-level GRANT');
  });
});
