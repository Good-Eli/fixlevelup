import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
import { readRegistrySearch } from '../src/requests/registry/store.js';
import { normalizeSearchName } from '../src/requests/search/contract.js';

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

const SEARCH_KEY = randomBytes(32);
const SEARCH_GEN = randomUUID();
function searchToken(kind: 'name' | 'phone', cityId: string, value: string): Buffer {
  return createHmac('sha256', SEARCH_KEY)
    .update(JSON.stringify(['p06-contact-search-v1', 'SYNTHETIC', SEARCH_GEN, 'token', cityId, kind, value]))
    .digest();
}

p07DatabaseIntegration('P07-06b search for channel request C', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ChannelSubmitPorts;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    await fixture.migrator.query('CREATE SCHEMA IF NOT EXISTS p06_crm');
    await fixture.migrator.query(await readFile(new URL('../../../infra/p06-lab/search-v1.sql', import.meta.url), 'utf8'));
    await fixture.migrator.query('GRANT USAGE ON SCHEMA p06_crm TO fixlevelup_runtime');
    await fixture.migrator.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA p06_crm TO fixlevelup_runtime');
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
      search: {
        setContact: async (client, row, contact, granted) => {
          expect(granted).toBe(false);
          if (!row.current_contact_revision_id) { throw new Error('missing contact revision'); }
          await client.query(`INSERT INTO p06_crm.contact_search
              (request_id, city_id, contact_revision_id, name_token, phone_token, created_at, public_number)
            VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
          [row.id, row.city_id, row.current_contact_revision_id,
            searchToken('name', row.city_id, normalizeSearchName(contact.name)),
            new Date(), row.public_number]);
        },
      },
    };
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('finds C request by publicNumber and name, and does not find it by phone', async () => {
    const now = Date.now();
    const subject = randomUUID();
    const phone = '+15550104444';
    const created = await fixture.asRuntime(async (client) => {
      const outcome = await applyChannelSubmit(client, ports, {
        idempotencyKey: randomUUID(),
        channel: { provider: 'TG', connectionId: connection.id, subject, displayName: 'Channel Search Person', environment: 'SYNTHETIC' },
        proof: {
          provider: 'TG', connectionId: connection.id, subject, method: 'SYNTHETIC_TEST',
          number: phone, payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(now - 1000).toISOString(),
          admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60_000).toISOString(), fresh: true },
          senderLink: { kind: 'SYNTHETIC', synthetic: true },
        },
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Samsung WW' },
          fault: { faultIds: [catalog.faultId], description: 'Fault' },
          address: { street: 'Pine', building: '3' },
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });

    await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, created.requestId, false);
      if (!row) { throw new Error('Missing row'); }
      const byNumber = await readRegistrySearch(client, fixture.cityId, { kind: 'number', key: created.publicNumber }, undefined, true);
      expect(byNumber.items.map(item => item.id)).toEqual([created.requestId]);

      const byName = await readRegistrySearch(
        client,
        fixture.cityId,
        { kind: 'name', key: searchToken('name', fixture.cityId, normalizeSearchName('Channel Search Person')) },
        undefined,
        true,
      );
      expect(byName.items.map(item => item.id)).toEqual([created.requestId]);

      const byPhone = await readRegistrySearch(
        client,
        fixture.cityId,
        { kind: 'phone', key: searchToken('phone', fixture.cityId, phone) },
        undefined,
        true,
      );
      expect(byPhone.items).toEqual([]);
    });
  });
});
