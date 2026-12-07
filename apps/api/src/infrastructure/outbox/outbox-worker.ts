import { randomUUID } from 'node:crypto';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigurationError } from '../../runtime/config.js';
import { RuntimeDatabase } from '../database/runtime-database.js';
import type { DatabaseConfig } from '../database/runtime-database.js';
import { admittedPool, requireRuntimeAuthorization } from '../admission/pool-guard.js';
import type { GuardedPool } from '../admission/pool-guard.js';
import type { ProcessAuthorization } from '../admission/process-admission.js';
import { SafeLogger } from '../../runtime/safe-logger.js';
import { OutboxStore } from './outbox-store.js';
import type { OutboxLease } from './outbox-store.js';
import { runPreliminaryMaintenance } from '../database/preliminary-maintenance.js';
import type { PreliminaryKeyAvailability } from '../database/preliminary-maintenance.js';

// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
export type OutboxHandler = (lease: OutboxLease, signal: AbortSignal) => Promise<void | 'SETTLED'>;

export interface OutboxNotificationPort {
  bind(store: OutboxStore): ReadonlyMap<string, OutboxHandler>;
  sweep(pool: GuardedPool): Promise<void>;
  readonly leaseMs?: number;
}

/** No handlers are registered in production until a real implementation exists. */
export class OutboxWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly owner = randomUUID();
  private readonly database: RuntimeDatabase | undefined;
  private readonly store: OutboxStore | undefined;
  private readonly maintenancePool: GuardedPool | undefined;
  private nextMaintenanceAt = 0;
  private readonly handlers: ReadonlyMap<string, OutboxHandler>;
  private readonly notificationPorts: readonly OutboxNotificationPort[];
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> | undefined;
  private closing = false;
  private shutdown: Promise<void> | undefined;

  constructor(config: DatabaseConfig | undefined, private readonly logger: SafeLogger,
    handlers: ReadonlyMap<string, OutboxHandler> = new Map(), authorization?: ProcessAuthorization,
    private readonly preliminaryKeys?: PreliminaryKeyAvailability,
    notifications?: OutboxNotificationPort | readonly OutboxNotificationPort[]) {
    const merged = new Map(handlers);
    const ports: readonly OutboxNotificationPort[] = notifications === undefined
      ? []
      : Array.isArray(notifications)
        ? notifications
        : [notifications];
    this.notificationPorts = ports;
    if (config) {
      // P05-01 §7: the worker's DB consumers exist only behind a COMPLETED
      // process admission (launcher-approved); the branded authorization
      // cannot be produced from an offline loader output.
      if (!authorization) { throw new ConfigurationError(['LAUNCH_PROOF_TOKEN']); }
      requireRuntimeAuthorization(authorization, 'WORKER', config);
      this.database = new RuntimeDatabase(config, false, authorization, 'WORKER');
      this.store = new OutboxStore(config, authorization);
      for (const port of ports) {
        for (const [eventType, handler] of port.bind(this.store)) {
          if (merged.has(eventType)) {
            throw new Error(`Duplicate outbox handler for eventType: ${eventType}`);
          }
          merged.set(eventType, handler);
        }
      }
      if (authorization.admission.binding.profile === 'P07') {
        this.maintenancePool = admittedPool({ authorization, kind: 'WORKER' }, config, {
          max: 1, connectionTimeoutMillis: 1000, query_timeout: 2000, statement_timeout: 1000,
          idleTimeoutMillis: 1000, options: '-c lock_timeout=1000', application_name: 'fixlevelup-intake-maintenance',
        });
        this.maintenancePool.on('error', () => { this.logger.event('intake_maintenance_unavailable'); });
      }
    }
    this.handlers = merged;
  }

  onApplicationBootstrap(): void {
    if (this.database && !this.closing) { void this.runOnce(); }
  }

  runOnce(): Promise<void> {
    if (this.closing) { return Promise.resolve(); }
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.pending ??= this.processOne().catch(() => {
      this.logger.event('outbox_unavailable');
    }).finally(() => {
      this.pending = undefined;
      if (!this.closing && this.database) {
        this.timer = setTimeout(() => { this.timer = undefined; void this.runOnce(); }, 1000);
      }
    });
    return this.pending;
  }

  private async processOne(): Promise<void> {
    if (!this.database || !this.store) { return; }
    if (!await this.database.ready()) { this.logger.event('outbox_unavailable'); return; }
    if (this.closing) { return; }
    const ports = this.notificationPorts;
    if (this.maintenancePool && Date.now() >= this.nextMaintenanceAt) {
      this.nextMaintenanceAt = Date.now() + 60_000;
      try { await runPreliminaryMaintenance(this.maintenancePool, 50, this.preliminaryKeys); }
      catch { this.logger.event('intake_maintenance_unavailable'); }
      for (const port of ports) {
        try { await port.sweep(this.maintenancePool); }
        catch { this.logger.event('notification_maintenance_unavailable'); }
      }
    }
    if (this.isClosing()) { return; }
    const leaseMs = ports.length === 0
      ? 30_000
      : Math.max(...ports.map(port => port.leaseMs ?? 30_000));
    const lease = await this.store.claim(this.owner, [...this.handlers.keys()], leaseMs);
    if (!lease) { return; }
    // Shutdown can race the claim commit. Leave that lease to expire; never
    // execute a new handler after closing starts or mark it successful.
    if (this.isClosing() || !await this.database.ready() || this.isClosing()) { return; }
    const handler = this.handlers.get(lease.eventType);
    if (!handler) { return; }
    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
    let outcome: void | 'SETTLED';
    try {
      outcome = await handler(lease, this.abort.signal);
    } catch {
      if (!this.isClosing() && !await this.store.retry(lease)) { this.logger.event('outbox_lease_lost'); }
      return;
    }
    if (outcome !== 'SETTLED' && !this.isClosing() && !await this.store.complete(lease)) {
      this.logger.event('outbox_lease_lost');
    }
  }

  private isClosing(): boolean { return this.closing; }

  onModuleDestroy(): Promise<void> {
    this.shutdown ??= this.stop();
    return this.shutdown;
  }

  private async stop(): Promise<void> {
    this.closing = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.abort.abort();
    // The process lifecycle supplies the final force-exit deadline for a handler
    // that ignores cancellation. Do not detach a still-running handler/SQL call.
    await this.pending;
    try { await this.maintenancePool?.end(); }
    finally {
      try { await this.store?.close(); }
      finally { await this.database?.onModuleDestroy(); }
    }
  }
}
