import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { OutboxHandler } from '../src/infrastructure/outbox/outbox-worker.js';
import { createTestOutboxStore, createTestOutboxWorker } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

p07DatabaseIntegration('P07-05a OutboxStore.withLease & OutboxWorker SETTLED', () => {
  let fixture: P07Fixture;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fixture = await startP07Database();
    close = () => fixture.close();
  });

  afterAll(async () => {
    await close?.();
  });

  async function seedOutboxEvent(eventType = 'P07_TEST_LEASE'): Promise<{ id: string; eventId: string }> {
    const id = randomUUID();
    const eventId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb)`,
        [id, eventId, eventType, JSON.stringify({ test: true })],
      );
    });
    return { id, eventId };
  }

  async function getOutboxRow(id: string): Promise<{
    status: string;
    lease_owner: string | null;
    lease_generation: string;
    attempt_count: number;
  }> {
    const { rows: [row] } = await fixture.runtime.query<{
      status: string;
      lease_owner: string | null;
      lease_generation: string;
      attempt_count: number;
    }>(
      `SELECT status, lease_owner, lease_generation::text, attempt_count
         FROM foundation.outbox_events
        WHERE id = $1::uuid`,
      [id],
    );
    if (!row) {
      throw new Error(`Missing outbox row ${id}`);
    }
    return row;
  }

  async function identityExists(identityId: string): Promise<boolean> {
    const { rowCount } = await fixture.runtime.query(
      'SELECT 1 FROM foundation.phone_identities WHERE id = $1::uuid',
      [identityId],
    );
    return rowCount === 1;
  }

  it('KEEP preserves lease and returns owned=true with leaseRemainingMs and measuredAtMs', async () => {
    const store = createTestOutboxStore(fixture.runtime);
    const { id } = await seedOutboxEvent('P07_LEASE_KEEP');
    const owner = randomUUID();
    const lease = await store.claim(owner, ['P07_LEASE_KEEP'], 5000);
    expect(lease?.id).toBe(id);
    if (!lease) {
      return;
    }

    const markerId = randomUUID();
    const res = await store.withLease(lease, async (client) => {
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)', [markerId]);
      return { finish: 'KEEP', value: 'kept-ok' as const };
    });

    expect(res.owned).toBe(true);
    expect(res.value).toBe('kept-ok');
    expect(typeof res.leaseRemainingMs).toBe('number');
    expect(res.leaseRemainingMs).toBeGreaterThan(0);
    expect(typeof res.measuredAtMs).toBe('number');

    expect(await identityExists(markerId)).toBe(true);
    const row = await getOutboxRow(id);
    expect(row.status).toBe('PENDING');
    expect(row.lease_owner).toBe(owner);
    expect(row.lease_generation).toBe(lease.generation.toString());
  });

  it('COMPLETE and RETRY are atomic with DB writes inside work', async () => {
    const store = createTestOutboxStore(fixture.runtime);

    // COMPLETE
    const ev1 = await seedOutboxEvent('P07_LEASE_COMPLETE');
    const owner1 = randomUUID();
    const lease1 = await store.claim(owner1, ['P07_LEASE_COMPLETE'], 5000);
    expect(lease1?.id).toBe(ev1.id);
    if (!lease1) {
      return;
    }

    const marker1 = randomUUID();
    const res1 = await store.withLease(lease1, async (client) => {
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)', [marker1]);
      return { finish: 'COMPLETE', value: 42 };
    });
    expect(res1).toEqual({ owned: true, value: 42 });
    expect(await identityExists(marker1)).toBe(true);
    const row1 = await getOutboxRow(ev1.id);
    expect(row1.status).toBe('EXPANDED');
    expect(row1.lease_owner).toBeNull();

    // RETRY
    const ev2 = await seedOutboxEvent('P07_LEASE_RETRY');
    const owner2 = randomUUID();
    const lease2 = await store.claim(owner2, ['P07_LEASE_RETRY'], 5000);
    expect(lease2?.id).toBe(ev2.id);
    if (!lease2) {
      return;
    }

    const marker2 = randomUUID();
    const res2 = await store.withLease(lease2, async (client) => {
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)', [marker2]);
      return { finish: 'RETRY', value: 'retried' };
    });
    expect(res2).toEqual({ owned: true, value: 'retried' });
    expect(await identityExists(marker2)).toBe(true);
    const row2 = await getOutboxRow(ev2.id);
    expect(row2.status).toBe('PENDING');
    expect(row2.lease_owner).toBeNull();
    expect(row2.attempt_count).toBe(1);
  });

  it('returns owned=false and rolls back writes when lease is expired/stolen on entry or expires inside work', async () => {
    const store = createTestOutboxStore(fixture.runtime);

    // 1. Stolen/expired on entry
    const ev1 = await seedOutboxEvent('P07_LEASE_STOLEN');
    const owner1 = randomUUID();
    const lease1 = await store.claim(owner1, ['P07_LEASE_STOLEN'], 5000);
    expect(lease1?.id).toBe(ev1.id);
    if (!lease1) {
      return;
    }

    // Expire lease in DB and let another owner claim it
    await fixture.basis(async (client) => {
      await client.query(
        `UPDATE foundation.outbox_events
            SET lease_expires_at = clock_timestamp() - interval '1 second'
          WHERE id = $1::uuid`,
        [ev1.id],
      );
    });
    const thief = randomUUID();
    const stolenLease = await store.claim(thief, ['P07_LEASE_STOLEN'], 5000);
    expect(stolenLease?.owner).toBe(thief);

    let workCalled = false;
    const entryRes = await store.withLease(lease1, () => {
      workCalled = true;
      return Promise.resolve({ finish: 'COMPLETE' as const, value: 'should-not-run' });
    });
    expect(entryRes).toEqual({ owned: false });
    expect(workCalled).toBe(false);

    // 2. Lease expires inside work -> COMPLETE returns owned=false and rolls back work writes
    const ev2 = await seedOutboxEvent('P07_LEASE_EXPIRE_INSIDE');
    const owner2 = randomUUID();
    const lease2 = await store.claim(owner2, ['P07_LEASE_EXPIRE_INSIDE'], 120);
    expect(lease2?.id).toBe(ev2.id);
    if (!lease2) {
      return;
    }

    const rolledBackMarker = randomUUID();
    const insideRes = await store.withLease(lease2, async (client) => {
      await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)', [rolledBackMarker]);
      await sleep(220);
      return { finish: 'COMPLETE', value: 'too-late' };
    });
    expect(insideRes).toEqual({ owned: false });
    expect(await identityExists(rolledBackMarker)).toBe(false);
    const row2 = await getOutboxRow(ev2.id);
    expect(row2.status).toBe('PENDING');
  });

  it('withLease(KEEP, { minRemainingMs }) rolls back writes and returns owned=false when remaining < minRemainingMs', async () => {
    const store = createTestOutboxStore(fixture.runtime);
    const ev = await seedOutboxEvent('P07_LEASE_MIN_REMAINING');
    const owner = randomUUID();
    const lease = await store.claim(owner, ['P07_LEASE_MIN_REMAINING'], 300);
    expect(lease?.id).toBe(ev.id);
    if (!lease) {
      return;
    }

    const markerId = randomUUID();
    const res = await store.withLease(
      lease,
      async (client) => {
        await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)', [markerId]);
        await sleep(160);
        return { finish: 'KEEP', value: 'in-flight' };
      },
      { minRemainingMs: 220 },
    );

    expect(res).toEqual({ owned: false });
    expect(await identityExists(markerId)).toBe(false);
  });

  it('exception inside work rolls back everything and rethrows', async () => {
    const store = createTestOutboxStore(fixture.runtime);
    const ev = await seedOutboxEvent('P07_LEASE_THROW');
    const owner = randomUUID();
    const lease = await store.claim(owner, ['P07_LEASE_THROW'], 5000);
    expect(lease?.id).toBe(ev.id);
    if (!lease) {
      return;
    }

    const markerId = randomUUID();
    await expect(
      store.withLease(lease, async (client) => {
        await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)', [markerId]);
        throw new Error('boom-inside-work');
      }),
    ).rejects.toThrow('boom-inside-work');

    expect(await identityExists(markerId)).toBe(false);
    const row = await getOutboxRow(ev.id);
    expect(row.status).toBe('PENDING');
    expect(row.lease_owner).toBe(owner);
  });

  it('OutboxWorker does not call complete when handler returns SETTLED, but calls complete when handler returns void', async () => {
    const settledHandler: OutboxHandler = async (lease) => {
      await worker1.store.complete(lease);
      return 'SETTLED';
    };
    const worker1 = createTestOutboxWorker(fixture.runtime, {
      handlers: new Map([['P07_WORKER_SETTLED', settledHandler]]),
    });
    const completeSpy1 = vi.spyOn(worker1.store, 'complete');

    const ev1 = await seedOutboxEvent('P07_WORKER_SETTLED');
    await worker1.runOnce();
    // Handler called complete once itself; OutboxWorker must NOT call it a second time.
    expect(completeSpy1).toHaveBeenCalledTimes(1);
    expect((await getOutboxRow(ev1.id)).status).toBe('EXPANDED');
    await worker1.stop();

    const voidHandler: OutboxHandler = () => Promise.resolve(undefined);
    const worker2 = createTestOutboxWorker(fixture.runtime, {
      handlers: new Map([['P07_WORKER_VOID', voidHandler]]),
    });
    const completeSpy2 = vi.spyOn(worker2.store, 'complete');

    const ev2 = await seedOutboxEvent('P07_WORKER_VOID');
    await worker2.runOnce();
    expect(completeSpy2).toHaveBeenCalledTimes(1);
    expect((await getOutboxRow(ev2.id)).status).toBe('EXPANDED');
    await worker2.stop();
  });
});
