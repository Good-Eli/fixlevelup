import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  seedChannelConnection,
} from './p07-04-test-helpers.js';

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function makeRing(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

async function seedAccount(fixture: P07Fixture, ring: KeyringConfig, keySlots: PayloadKeySlots, phone: string) {
  const connectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
  const subject = `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = { provider: 'TG', connectionId, subject, displayName: 'Test Client', environment: 'SYNTHETIC' };
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ring, plaintext);
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(
      `INSERT INTO foundation.phone_identity_numbers (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext],
    );
    await client.query(`INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`, [endpointId, connectionId, subject]);
    await client.query(
      `INSERT INTO foundation.endpoint_bindings (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
      [bindingId, endpointId, identityId],
    );
  });
  return { context, identityId, endpointId, bindingId };
}

p07DatabaseIntegration('P07-04a · visibility settings defaults, ETag, 428/412, SETTINGS_HIDDEN fence & append-only events', () => {
  let fixture: P07Fixture;
  const ring = makeRing();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const journal = new LocalDurableRevocationJournal();

  beforeAll(async () => {
    fixture = await startP07Database();
    await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
  });
  afterAll(async () => { await fixture.close(); });

  it('enforces defaults, ETag 428/412, journal.prepare BEFORE BEGIN on hiding, and append-only event log', async () => {
    const audit = createHistoryAudit(fixture.runtime);
    const acc = await seedAccount(fixture, ring, keySlots, '+79997030001');

    // Defaults when no row exists in identity_visibility_settings.
    const initial = await fixture.asRuntime((tx) => getVisibilitySettings(tx, gate, acc.context));
    expect(initial.settings).toEqual({
      addressVisible: false,
      contactsVisible: false,
      filesVisible: false,
      messagesVisible: false,
      manageAllowed: true,
      notifyOthers: false,
      version: 0,
    });
    expect(initial.settingsETag).toMatch(/^"p07s-[A-Za-z0-9_-]+"$/);

    // Missing If-Match -> PRECONDITION_REQUIRED (428); wrong If-Match -> PRECONDITION_FAILED (412).
    await expect(updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: acc.context,
      idempotencyKey: randomUUID(),
      ifMatch: undefined,
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: true,
      },
    })).rejects.toMatchObject({ code: 'PRECONDITION_REQUIRED' });

    await expect(updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: acc.context,
      idempotencyKey: randomUUID(),
      ifMatch: '"p07s-stale-etag"',
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: true,
      },
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    // Enable all flags -> version 1, no SETTINGS_HIDDEN fence prepared.
    const entriesBeforeOpen = journal.snapshot().length;
    const v1 = await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context: acc.context,
      idempotencyKey: randomUUID(),
      ifMatch: initial.settingsETag,
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: true,
      },
    });
    expect(v1.replayed).toBe(false);
    expect(v1.settings.version).toBe(1);
    expect(v1.settingsETag).not.toBe(initial.settingsETag);
    expect(journal.snapshot().length).toBe(entriesBeforeOpen);

    // Hide addressVisible -> journal.prepare must run BEFORE BEGIN for the write tx + SETTINGS_HIDDEN fence.
    const trace: string[] = [];
    const tracedJournal = new LocalDurableRevocationJournal();
    const origPrepare = tracedJournal.prepare.bind(tracedJournal);
    tracedJournal.prepare = async (input) => {
      trace.push(`prepare:${input.fenceKind}`);
      return await origPrepare(input);
    };
    const wrappedClients = new WeakSet<PoolClient>();
    const tracedPool = {
      connect: async (): Promise<PoolClient> => {
        const client = await fixture.runtime.connect();
        if (!wrappedClients.has(client)) {
          wrappedClients.add(client);
          const origQuery = client.query.bind(client);
          const wrappedQuery = ((...args: unknown[]) => {
            if (typeof args[0] === 'string' && args[0].trim().toUpperCase() === 'BEGIN') {
              trace.push('BEGIN');
            }
            return (origQuery as (...a: unknown[]) => unknown)(...args);
          }) as PoolClient['query'];
          client.query = wrappedQuery;
        }
        return client;
      },
    };

    const hideKey = randomUUID();
    const v2 = await updateVisibilitySettings(tracedPool, audit, ring, gate, tracedJournal, {
      context: acc.context,
      idempotencyKey: hideKey,
      ifMatch: v1.settingsETag,
      patch: {
        addressVisible: false,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: true,
      },
    });
    expect(v2.settings.version).toBe(2);
    expect(v2.settings.addressVisible).toBe(false);
    expect(trace).toEqual(['prepare:SETTINGS_HIDDEN', 'BEGIN']);

    const fenceEntry = tracedJournal.snapshot().find((e) => e.scopeKind === 'SETTINGS' && e.scopeId === acc.identityId);
    expect(fenceEntry?.state).toBe('COMMITTED');
    expect(fenceEntry?.fenceKind).toBe('SETTINGS_HIDDEN');
    expect(fenceEntry?.fenceValue).toBe('2');

    const { rows: [appliedFence] } = await fixture.migrator.query<{ fence_kind: string; fence_value: string }>(
      `SELECT fence_kind, fence_value FROM foundation.restore_fence_applied WHERE scope_kind = 'SETTINGS' AND scope_id = $1::uuid`,
      [acc.identityId],
    );
    expect(appliedFence?.fence_kind).toBe('SETTINGS_HIDDEN');
    expect(appliedFence?.fence_value).toBe('2');

    // Append-only event history in identity_visibility_setting_events.
    const { rows: events } = await fixture.migrator.query<{ version: number; address_visible: boolean }>(
      `SELECT version, address_visible FROM foundation.identity_visibility_setting_events WHERE identity_id = $1::uuid ORDER BY version ASC`,
      [acc.identityId],
    );
    expect(events).toEqual([
      { version: 1, address_visible: true },
      { version: 2, address_visible: false },
    ]);

    const delCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(`DELETE FROM foundation.identity_visibility_setting_events WHERE identity_id = $1::uuid`, [acc.identityId]);
    });
    expect(delCode).not.toBe('ALLOWED');
  });
});
