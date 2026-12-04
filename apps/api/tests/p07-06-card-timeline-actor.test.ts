import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { currentCity } from '../src/requests/intake/basis.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { readContactMode, requestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { decide } from '../src/requests/workflow/registry.js';
import { readTimeline } from '../src/requests/card/store.js';

function testRing(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return {
    keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'), key('digest-2026-01', 'NUMBER_DIGEST')],
    activeKeyId: 'payload-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'digest-2026-01',
  };
}

const KEYS = testRing();
const snapshots = {
  ring: KEYS,
  environment: 'SYNTHETIC' as const,
  keySlots: {
    environment: 'SYNTHETIC' as const,
    create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }),
  } satisfies PayloadKeySlots,
};

p07DatabaseIntegration('P07-06b card timeline actors', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ChannelSubmitPorts;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
    ports = {
      ring: KEYS,
      keySlots: snapshots.keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null, type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
      },
    };
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('accepts CreateRepair (C v1), ConfirmPhoneCallback (STAFF), CompleteChannelLink (F), BindPhoneRequestEndpoint (C v>1) and rejects invalid C commands', async () => {
    const now = Date.now();
    const subject = randomUUID();
    const created = await fixture.asRuntime(async (client) => {
      const outcome = await applyChannelSubmit(client, ports, {
        idempotencyKey: randomUUID(),
        channel: { provider: 'TG', connectionId: connection.id, subject, environment: 'SYNTHETIC' },
        proof: {
          provider: 'TG', connectionId: connection.id, subject, method: 'SYNTHETIC_TEST',
          number: '+15550101111', payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(now - 1000).toISOString(),
          admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60_000).toISOString(), fresh: true },
          senderLink: { kind: 'SYNTHETIC', synthetic: true },
        },
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Bosch WGG' },
          fault: { faultIds: [catalog.faultId], description: 'Fault' },
          address: { street: 'Main', building: '1' },
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });

    const mode = await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, created.requestId, false);
      if (!row) { throw new Error('Missing request'); }
      return await readContactMode(client, row);
    });
    expect(mode).toBe('MESSENGER');

    const timeline = await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, created.requestId, false);
      if (!row) { throw new Error('Missing request'); }
      return await readTimeline(client, row, true);
    });
    expect(timeline.items).toHaveLength(1);
    expect(timeline.items[0]).toMatchObject({ version: 1, command: 'CreateRepair', actorKind: 'C', actorChannel: 'TG' });

    const row = await fixture.asRuntime(async (client) => {
      const r = await requestRow(client, created.requestId, false);
      if (!r) { throw new Error('Missing request'); }
      return r;
    });

    const mockClient = (rows: unknown[]): PoolClient =>
      ({ query: vi.fn().mockResolvedValue({ rows }) }) as unknown as PoolClient;

    const full = await readTimeline(mockClient([
      { version: 4, command: 'BindPhoneRequestEndpoint', actorKind: 'C', createdAt: '2026-12-03T10:03:00.000000Z', actorChannel: 'TG' },
      { version: 3, command: 'CompleteChannelLink', actorKind: 'F', createdAt: '2026-12-03T10:02:00.000000Z', actorChannel: null },
      { version: 2, command: 'ConfirmPhoneCallback', actorKind: 'STAFF', createdAt: '2026-12-03T10:01:00.000000Z', actorChannel: null },
      { version: 1, command: 'CreateRepair', actorKind: 'C', createdAt: '2026-12-03T10:00:00.000000Z', actorChannel: 'TG' },
    ]), { ...row, row_version: 4 }, true);
    expect(full.items.map(item => `${item.actorKind}:${item.command}:${String(item.version)}`)).toEqual([
      'C:BindPhoneRequestEndpoint:4',
      'F:CompleteChannelLink:3',
      'STAFF:ConfirmPhoneCallback:2',
      'C:CreateRepair:1',
    ]);

    await expect(readTimeline(mockClient([
      { version: 5, command: 'StartReview', actorKind: 'C', createdAt: '2026-12-03T10:04:00.000000Z', actorChannel: 'TG' },
    ]), { ...row, row_version: 5 }, true)).rejects.toThrow(RequestFailure);

    await expect(readTimeline(mockClient([
      { version: 5, command: 'ConfirmPhoneCallback', actorKind: 'UNKNOWN', createdAt: '2026-12-03T10:04:00.000000Z', actorChannel: null },
    ]), { ...row, row_version: 5 }, true)).rejects.toThrow(RequestFailure);
  });
});
