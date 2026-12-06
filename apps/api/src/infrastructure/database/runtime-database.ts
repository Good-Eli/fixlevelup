import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';
import { ConfigurationError } from '../../runtime/config.js';
import { admittedPool, requireRuntimeAuthorization } from '../admission/pool-guard.js';
import type { GuardedPool } from '../admission/pool-guard.js';
import type { ProcessAuthorization } from '../admission/process-admission.js';
import { LegacyReadinessProbes } from './legacy-readiness.js';
import type { LegacySchemaProfile } from './legacy-readiness.js';
import { probeP05Layer } from './p05-profile-catalog.js';
import { probeP07Family } from './p07-profile-catalog.js';
import { requestEffectsHistoryComplete } from './request-phone-history.js';
import type { PoolClient } from 'pg';
import type { ConsumerKind } from '../admission/proof.js';

export interface DatabaseConfig {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly database: string;
  readonly user: 'fixlevelup_runtime';
  readonly password: string;
}

export function loadDatabaseConfig(env: NodeJS.ProcessEnv): DatabaseConfig {
  const fields: string[] = [];
  if (env['DB_HOST'] !== '127.0.0.1') { fields.push('DB_HOST'); }
  if (env['DB_PORT'] !== '55432') { fields.push('DB_PORT'); }
  if (env['DB_NAME'] !== 'fixlevelup_dev') { fields.push('DB_NAME'); }
  if (env['DB_USER'] !== 'fixlevelup_runtime') { fields.push('DB_USER'); }
  const password = env['DB_PASSWORD'] ?? '';
  if (password.length < 32 || password.length > 256 || /[\r\n\0]/.test(password)) { fields.push('DB_PASSWORD'); }
  if (fields.length) { throw new ConfigurationError(fields); }
  return Object.freeze({ host: '127.0.0.1', port: 55432, database: 'fixlevelup_dev', user: 'fixlevelup_runtime', password });
}

export type { ReadinessRow } from './legacy-readiness.js';

@Injectable()
export class RuntimeDatabase implements OnModuleDestroy {
  private readonly pool: GuardedPool | undefined;
  private readonly client: PrismaClient | undefined;
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly schemaProfile: LegacySchemaProfile = 'S3';
  private closing = false;

  constructor(private readonly config?: DatabaseConfig, private readonly authEnabled = false,
    authorization?: ProcessAuthorization, kind: ConsumerKind = 'API') {
    if (!config) { return; }
    if (!authorization) { throw new ConfigurationError(['LAUNCH_PROOF_TOKEN']); }
    const admission = requireRuntimeAuthorization(authorization, kind, config);
    this.schemaProfile = admission.binding.profile === 'P07' ? 'P07' : 'S3';
    this.pool = admittedPool({ authorization, kind }, config, { max: 2, connectionTimeoutMillis: 1000,
      query_timeout: 1000, statement_timeout: 1000, idleTimeoutMillis: 1000,
      options: '-c lock_timeout=1000', application_name: 'fixlevelup-api-runtime' });
    this.pool.on('error', () => { /* never log driver errors or credentials */ });
    this.client = new PrismaClient({ adapter: new PrismaPg(this.pool, {
      schema: 'foundation', disposeExternalPool: false,
      onPoolError: () => undefined, onConnectionError: () => undefined,
    }), log: [], errorFormat: 'minimal' });
  }

  private run(key: string, probe: (client: PoolClient) => Promise<boolean>): Promise<boolean> {
    const pool = this.pool;
    if (this.closing || !pool) { return Promise.resolve(false); }
    const existing = this.pending.get(key);
    if (existing) { return existing; }
    const pending = (async () => {
      const client = await pool.connect();
      try { return await probe(client) && !this.closing; }
      finally { client.release(); }
    })().catch(() => false).finally(() => { this.pending.delete(key); });
    this.pending.set(key, pending);
    return pending;
  }

  ready(): Promise<boolean> {
    const prisma = this.client;
    if (this.closing || !prisma) { return Promise.resolve(false); }
    const existing = this.pending.get('legacy');
    if (existing) { return existing; }
    // Real Prisma adapter consumer, using the guarded Pool on every query.
    // The pool verifies all legacy/P04 predicates before this round trip.
    const pending = prisma.$queryRaw<{ ready: boolean }[]>`
      SELECT current_database() = ${this.config?.database} AND current_user = 'fixlevelup_runtime' AS ready
    `
      .then((rows) => !this.closing && rows[0]?.ready === true)
      .catch(() => false).finally(() => { this.pending.delete('legacy'); });
    this.pending.set('legacy', pending);
    return pending;
  }

  settingsManagementReady(): Promise<boolean> {
    const config = this.config;
    return this.authEnabled && config ? this.run('management', (client) =>
      new LegacyReadinessProbes(client, config.database, true, 'fixlevelup_runtime', this.schemaProfile)
        .settingsManagementReady()) : Promise.resolve(false);
  }

  catalogManagementReady(): Promise<boolean> {
    const config = this.config;
    return this.authEnabled && config ? this.run('catalog', (client) =>
      new LegacyReadinessProbes(client, config.database, true, 'fixlevelup_runtime', this.schemaProfile)
        .catalogManagementReady()) : Promise.resolve(false);
  }

  private layer(layer: 'S1' | 'S2' | 'S3' | 'NO_S1' | 'NO_S2'): Promise<boolean> {
    return this.authEnabled ? this.run(layer, (client) => probeP05Layer(client, layer)) : Promise.resolve(false);
  }

  /**
   * The P07 family answers "may this P07 database serve?" for every P05 capability
   * question. It is NOT a superset of S3 — the P05 objects the P07 migrations
   * extended have a different reviewed shape, so the S3 pins legitimately fail
   * there. What it does guarantee is that the measured SET is the S3 set: the
   * relations and guard functions are imported from the P05 profile
   * (`P05_CHAIN_TABLES`/`P05_CHAIN_FUNCTIONS`, which include the S3 boundary
   * dependencies), every trigger and index of the extended tables is measured rather
   * than a name list, the runtime's table AND column ACLs on them are measured, the
   * public-number sequence and the row-security policies are measured, the permission
   * codes are the S3 list by reference, and every object's ACL surface is pinned.
   * A drift that S3 rejects is therefore rejected here too — that parity is asserted
   * case by case in `p07-profile-db.test.ts`, not assumed.
   *
   * `probeP07Family` — never `probeP07Catalog` alone: the latter measures the P07
   * delta only, so using it as a readiness answer would stop noticing a drift in a
   * P05 object the P07 migrations never touched.
   *
   * It runs on the caller's already-pinned client and is NOT wrapped in its own
   * `run()`: `run` holds a connection for the whole probe, so nesting would need a
   * second one, and on a two-connection pool that is how a readiness round turns
   * into a false `NOT_READY` (connection timeout) instead of an answer. Each method
   * therefore pays for one connection, exactly as it did before P07.
   */
  private p07Family(client: PoolClient): Promise<boolean> {
    const config = this.config;
    return config ? probeP07Family(client, config.database) : Promise.resolve(false);
  }

  requestIntakeReady(): Promise<boolean> {
    return this.authEnabled ? this.run('intake', async (client) =>
      await probeP05Layer(client, 'S1') || await probeP05Layer(client, 'S3') || await this.p07Family(client))
      : Promise.resolve(false);
  }
  formSessionReady(): Promise<boolean> {
    return this.authEnabled ? this.run('form-session', async (client) =>
      await probeP05Layer(client, 'S2') || await this.p07Family(client)) : Promise.resolve(false);
  }
  requestEffectsReady(): Promise<boolean> {
    if (!this.authEnabled) { return Promise.resolve(false); }
    // Closed test feature: a physically reviewed schema is necessary but is
    // not enough. Partial durable effects never make an anchor/key reusable.
    return this.run('request-effects', async (client) => {
      if (await probeP05Layer(client, 'S3')) { return await requestEffectsHistoryComplete(client); }
      return await this.p07Family(client) && await requestEffectsHistoryComplete(client, true);
    });
  }
  preIntakeProfileAbsent(): Promise<boolean> { return this.layer('NO_S1'); }
  formSessionProfileAbsent(): Promise<boolean> { return this.layer('NO_S2'); }
  p07Ready(): Promise<boolean> {
    return this.authEnabled ? this.run('p07', (client) => this.p07Family(client)) : Promise.resolve(false);
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    await Promise.all(this.pending.values());
    try { await this.client?.$disconnect(); }
    finally { await this.pool?.end(); }
  }
}
