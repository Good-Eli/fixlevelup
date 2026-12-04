import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { currentCity } from '../src/requests/intake/basis.js';
import { requestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { decide } from '../src/requests/workflow/registry.js';
import { readCard } from '../src/requests/card/store.js';
import { createDraftBasis, phoneRequestWriter, sampleDraft } from './p07-preliminary-fixture.js';
import type { DraftBasis } from './p07-preliminary-fixture.js';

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

p07DatabaseIntegration('P07-06b card callPolicy', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ChannelSubmitPorts;
  let basis: DraftBasis;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
    basis = await createDraftBasis(fixture);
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

  it('exposes callPolicy (DO_NOT_CALL / UNSPECIFIED / null) only for p07-v1 and omits it for p06-v1', async () => {
    const now = Date.now();
    const subject = randomUUID();
    const channelReq = await fixture.asRuntime(async (client) => {
      const outcome = await applyChannelSubmit(client, ports, {
        idempotencyKey: randomUUID(),
        channel: { provider: 'TG', connectionId: connection.id, subject, environment: 'SYNTHETIC' },
        proof: {
          provider: 'TG', connectionId: connection.id, subject, method: 'SYNTHETIC_TEST',
          number: '+15550102222', payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(now - 1000).toISOString(),
          admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60_000).toISOString(), fresh: true },
          senderLink: { kind: 'SYNTHETIC', synthetic: true },
        },
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'LG F2' },
          fault: { faultIds: [catalog.faultId], description: 'Fault' },
          address: { street: 'Oak', building: '2' },
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });

    const writePhone = phoneRequestWriter(fixture, basis, KEYS);
    const phoneReq = await fixture.asRuntime(async (client) => {
      const receipt = await writePhone(client, {
        draft: sampleDraft(fixture, randomUUID(), basis.categoryId),
        contact: { name: 'Phone No Policy', phone: '+15550102223' },
        cityId: fixture.cityId,
        sessionId: randomUUID(),
        staffId: fixture.staffId,
        key: randomUUID(),
        extraDetails: {},
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return receipt;
    });

    await fixture.asRuntime(async (client) => {
      const cRow = await requestRow(client, channelReq.requestId, false);
      const pRow = await requestRow(client, phoneReq.requestId, false);
      if (!cRow || !pRow) { throw new Error('Missing rows'); }

      const cP06 = await readCard(client, cRow, true, { contractVersion: 'p06-v1' });
      expect('callPolicy' in cP06).toBe(false);

      const cP07 = await readCard(client, cRow, true, { contractVersion: 'p07-v1' });
      expect('callPolicy' in cP07 && cP07.callPolicy).toBe('UNSPECIFIED');

      const pP07 = await readCard(client, pRow, true, { contractVersion: 'p07-v1' });
      expect('callPolicy' in pP07 && pP07.callPolicy).toBeNull();
    });

    await fixture.asRuntimeTrial(async (client) => {
      const pRow = await requestRow(client, phoneReq.requestId, false);
      if (!pRow) { throw new Error('Missing phone row'); }
      const { rows: [ev] } = await client.query<{ id: string }>(
        'SELECT id FROM foundation.request_events WHERE request_id=$1 LIMIT 1', [pRow.id]);
      if (!ev) { throw new Error('Missing event'); }
      await client.query(`INSERT INTO foundation.request_call_policies (request_id, mode, source, event_id)
        VALUES ($1, 'DO_NOT_CALL', 'STAFF_MANUAL', $2)`, [pRow.id, ev.id]);
      const card = await readCard(client, pRow, true, { contractVersion: 'p07-v1' });
      expect('callPolicy' in card && card.callPolicy).toBe('DO_NOT_CALL');
    });
  });
});
