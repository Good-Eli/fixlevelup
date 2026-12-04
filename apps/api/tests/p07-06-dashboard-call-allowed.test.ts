import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { currentCity } from '../src/requests/intake/basis.js';
import { DASHBOARD_VERSION } from '../src/requests/dashboard/contract.js';
import { DashboardSnapshots, dashboardDto } from '../src/requests/dashboard/snapshots.js';
import { captureDashboard, dashboardRowsCurrent } from '../src/requests/dashboard/store.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { requestRow, updateRequestRow } from '../src/requests/intake/store.js';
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

p07DatabaseIntegration('P07-06b dashboard callAllowed & snapshots version', () => {
  let fixture: P07Fixture;
  let basis: DraftBasis;

  beforeAll(async () => {
    fixture = await startP07Database();
    basis = await createDraftBasis(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('uses DASHBOARD_VERSION p07-v1, rejects foreign snapshot version, excludes DO_NOT_CALL from callbackRequired and keeps S3 safe', async () => {
    expect(DASHBOARD_VERSION).toBe('p07-v1');

    const writePhone = phoneRequestWriter(fixture, basis, KEYS);
    const phoneReq = await fixture.asRuntime(async (client) => {
      const receipt = await writePhone(client, {
        draft: sampleDraft(fixture, randomUUID(), basis.categoryId),
        contact: { name: 'Callback User', phone: '+15550103333' },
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
      const row = await requestRow(client, phoneReq.requestId, true);
      if (!row) { throw new Error('Missing row'); }
      const next = await updateRequestRow(client, row, 'CALLBACK_REQUIRED', 'CALLBACK', {
        contact: row.current_contact_revision_id,
        address: row.current_address_revision_id,
        appliance: row.current_appliance_revision_id,
        preference: row.current_preference_revision_id,
        assessment: row.current_assessment_id,
      });
      await writeEffect(client, KEYS, next, {
        actor: { kind: 'STAFF', id: fixture.staffId },
        command: 'ConvertCallback',
        key: randomUUID(),
        target: row.id,
        match: 'v1',
        body: {},
      }, randomUUID(), randomUUID());
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

    await fixture.asRuntime(async (client) => {
      const city = await currentCity(client);
      const s3Material = await captureDashboard(client, city, () => true, false);
      expect(s3Material.queues.callbackRequired.map(item => item.id)).toContain(phoneReq.requestId);
      expect(await dashboardRowsCurrent(client, city.cityId, s3Material, false)).toBe(true);

      const material = await captureDashboard(client, city, () => true, true);
      expect(material.queues.callbackRequired.map(item => item.id)).toContain(phoneReq.requestId);

      const snapshots = new DashboardSnapshots();
      const subject = { ...city, staffId: fixture.staffId, sessionId: randomUUID() };
      const snap = snapshots.issue(subject, material);
      expect(snap.definitionsVersion).toBe('p07-v1');
      snapshots.remember(snap);
      expect(snapshots.find(snap.id, subject)?.id).toBe(snap.id);
      expect(dashboardDto(snap).definitionsVersion).toBe('p07-v1');

      const staleSnap = { ...snap, id: randomUUID(), definitionsVersion: 'p06-v1' };
      snapshots.remember(staleSnap);
      expect(snapshots.find(staleSnap.id, subject)).toBeUndefined();
    });

    await fixture.asRuntimeTrial(async (client) => {
      const city = await currentCity(client);
      const { rows: [ev] } = await client.query<{ id: string }>(
        'SELECT id FROM foundation.request_events WHERE request_id=$1 LIMIT 1', [phoneReq.requestId]);
      if (!ev) { throw new Error('Missing event'); }
      await client.query(`INSERT INTO foundation.request_call_policies (request_id, mode, source, event_id)
        VALUES ($1, 'DO_NOT_CALL', 'STAFF_MANUAL', $2)`, [phoneReq.requestId, ev.id]);

      const material = await captureDashboard(client, city, () => true, true);
      expect(material.queues.callbackRequired.map(item => item.id)).not.toContain(phoneReq.requestId);
    });
  });
});
