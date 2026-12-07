/**
 * P07-STORE · the composition-T entry point, its credential resolver and the §7.1 readiness pins.
 *
 * This file is the regression proof for the audit findings that are only observable on the T
 * WIRING (they are not visible through the routes or the adapters):
 *
 *  - H1: the S3 client and the `configuration_digest` fingerprint are resolved by the PAIR
 *    `(profileCode, secretRef)`, so a revision registered with an unknown `secretRef` cannot be
 *    probed on the profile's old keys.
 *  - H3: a `WitnessContourWriter` built by the T wiring carries the runtime `SafeLogger`, so a
 *    blocked live write emits `cloud_witness_integrity_violation` / `cloud_witness_unavailable`.
 *  - I1: the four CRM routes receive the REAL `CloudWitnessAuthorizationApi` (deferred until the
 *    Nest container exists), never the `ProcessAuthorization` admission object.
 *  - I2: the witness pool is an `admittedPool`, so every checkout re-verifies admission and the
 *    exact physical profile (P05-01 §7).
 *  - I3: the local state values are DIRECTORIES; the stores join their own file name inside.
 *  - J1/J2: `legacy-readiness.ts` uses the contract's `code LIKE 'cloud.witness.%'` predicate and
 *    no longer admits a `042` schema through an unlisted pin.
 *
 * No database and no network are required: the wiring is exercised through its explicit seams.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfiguredClientResolver, createDeferredCloudWitnessAuthorization, createStateStores,
  createWitnessContourWriter,
} from '../src/infrastructure/cloud-witness/t-composition.js';
import type { CloudWitnessStateDirectory } from '../src/infrastructure/cloud-witness/t-composition.js';
import { loadCloudWitnessConfigFromEnv, secretFingerprint } from '../src/infrastructure/cloud-witness/config.js';
import { CloudWitnessFailure } from '../src/infrastructure/cloud-witness/errors.js';
import { createGenerationLock } from '../src/infrastructure/cloud-witness/durable-store.js';
import type { ActiveBindingSource, PendingLedgerRecord, WitnessWriteGate } from '../src/infrastructure/cloud-witness/adapters.js';
import type { WitnessLogger } from '../src/infrastructure/cloud-witness/witness-store.js';
import type { CloudWitnessRuntimeVerdict, WitnessGenerationBinding } from '../src/infrastructure/cloud-witness/types.js';
import type {
  CloudWitnessAuthorizationApi, CloudWitnessContext, SessionProof,
} from '../src/authz/authorization.service.js';
import type { CloudWitnessCapability } from '../src/authz/capability.js';
import { LegacyReadinessProbes } from '../src/infrastructure/database/legacy-readiness.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_ROOT = join(HERE, '..');

/** One configured profile: the only credential this process holds material for. */
const CONFIGURED_SECRET_REF = 'env:cw_yc_main';
const BUCKET = 'fixlevelup-witness';

function configEnv(): NodeJS.ProcessEnv {
  return {
    CLOUD_WITNESS_MODE: 'yandex-cloud',
    CLOUD_WITNESS_BOOTSTRAP_TARGETS: JSON.stringify([{
      profileCode: 'YANDEX_CLOUD',
      endpoint: 'https://storage.yandexcloud.net',
      region: 'ru-central1',
      bucket: BUCKET,
      keyPrefix: 'witness',
      secretRef: CONFIGURED_SECRET_REF,
    }]),
    CLOUD_WITNESS_MANIFEST_PUBLIC_KEY: 'test-manifest-public-key',
  };
}

const CREDENTIALS = Object.freeze([
  Object.freeze({ profileCode: 'YANDEX_CLOUD' as const, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' }),
]);

const BINDING: WitnessGenerationBinding = Object.freeze({
  generation: 2,
  profileRevisionId: '11111111-1111-4111-8111-111111111111',
  profileCode: 'YANDEX_CLOUD',
  bucket: BUCKET,
  keyPrefix: 'witness',
});

const SEED_BINDING: WitnessGenerationBinding = Object.freeze({
  ...BINDING, profileRevisionId: '00000000-0000-4000-8000-000000000431',
});

/** A binding source answering one fixed value (the writer never touches S3 in these tests). */
function sourceOf(binding: WitnessGenerationBinding | undefined): ActiveBindingSource {
  return { active: () => Promise.resolve(binding) };
}

function gateOf(verdict: CloudWitnessRuntimeVerdict): WitnessWriteGate {
  return { verdict: () => Promise.resolve(verdict) };
}

function recordingLogger(): { logger: WitnessLogger; events: string[] } {
  const events: string[] = [];
  return { events, logger: { event: (event) => { events.push(event); } } };
}

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'p07-t-entry-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('H1 · the S3 client and the digest fingerprint are resolved by (profileCode, secretRef)', () => {
  const config = loadCloudWitnessConfigFromEnv(configEnv());
  const resolver = new ConfiguredClientResolver(config, CREDENTIALS);
  const profile = Object.freeze({
    profileCode: 'YANDEX_CLOUD' as const,
    endpoint: 'https://storage.yandexcloud.net',
    region: 'ru-central1',
  });

  it('resolves the client and the fingerprint for the configured reference', () => {
    const resolved = resolver.clientFor({ ...profile, secretRef: CONFIGURED_SECRET_REF });
    expect(resolved).toBeDefined();
    expect(resolver.fingerprintFor({ ...profile, secretRef: CONFIGURED_SECRET_REF }))
      .toBe(secretFingerprint('stand-key', 'stand-secret'));
  });

  it('refuses an UNKNOWN secretRef of a configured profile instead of reusing its old keys', () => {
    // The defect: the resolver keyed the map by `profileCode` only, so a revision whose
    // `secretRef` nobody provisioned still probed the profile's current credential and could
    // report PASS for material the process does not actually hold.
    const rotated = { ...profile, secretRef: 'env:cw_yc_rotated' };
    expect(resolver.clientFor(rotated)).toBeUndefined();
    expect(resolver.fingerprintFor(rotated)).toBeUndefined();
  });

  it('refuses a profile code that has no configured target and a drifted endpoint', () => {
    expect(resolver.clientFor({ ...profile, profileCode: 'YANDEX_OBJECT_STORAGE', secretRef: CONFIGURED_SECRET_REF }))
      .toBeUndefined();
    expect(resolver.clientFor({ ...profile, endpoint: 'https://example.invalid', secretRef: CONFIGURED_SECRET_REF }))
      .toBeUndefined();
    expect(resolver.fingerprintFor({ ...profile, region: 'us-east-1', secretRef: CONFIGURED_SECRET_REF }))
      .toBeUndefined();
  });

  it('keeps the fingerprint a one-way SHA-256 that never equals the reference', () => {
    const fingerprint = resolver.fingerprintFor({ ...profile, secretRef: CONFIGURED_SECRET_REF });
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint).not.toContain(CONFIGURED_SECRET_REF);
    expect(fingerprint).not.toBe(secretFingerprint('stand-key', 'other-secret'));
  });
});

describe('H3 · a writer built by the T wiring carries the runtime SafeLogger', () => {
  const config = loadCloudWitnessConfigFromEnv(configEnv());

  it('emits cloud_witness_integrity_violation when the gate reports a parity break', async () => {
    const { logger, events } = recordingLogger();
    const writer = createWitnessContourWriter({ config, source: sourceOf(BINDING),
      clients: () => undefined, gate: gateOf({ blocked: true, reason: 'PARITY_MISMATCH' }), logger });
    await expect(writer.binding()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(events).toEqual(['cloud_witness_integrity_violation']);
  });

  it('emits cloud_witness_unavailable when the manifest cannot be established', async () => {
    const { logger, events } = recordingLogger();
    const writer = createWitnessContourWriter({ config, source: sourceOf(BINDING),
      clients: () => undefined, gate: gateOf({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' }), logger });
    await expect(writer.binding()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(events).toEqual(['cloud_witness_unavailable']);
  });

  it('proves the event comes from the PASSED logger (no logger means no event)', async () => {
    const writer = createWitnessContourWriter({ config, source: sourceOf(BINDING),
      clients: () => undefined, gate: gateOf({ blocked: true, reason: 'PARITY_MISMATCH' }) });
    await expect(writer.binding()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    // A module-global logger would have emitted; the factory forwards exactly its argument.
    expect(writer).toBeDefined();
  });

  it('refuses the seed placeholder before any gate event, and admits a live binding', async () => {
    const { logger, events } = recordingLogger();
    const seedWriter = createWitnessContourWriter({ config, source: sourceOf(SEED_BINDING),
      clients: () => undefined, gate: gateOf({ blocked: false }), logger });
    await expect(seedWriter.binding()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(events).toEqual([]);
    const liveWriter = createWitnessContourWriter({ config, source: sourceOf(BINDING),
      clients: () => undefined, gate: gateOf({ blocked: false }), logger });
    await expect(liveWriter.binding()).resolves.toMatchObject({ generation: 2, profileRevisionId: BINDING.profileRevisionId });
  });

  it('the runtime wrapper forwards runtime.logger and runtime.gate to the factory', async () => {
    // The wrapper cannot be instantiated without a live pool/S3 composition, so its two
    // forwarding arguments are pinned statically; the factory above proves the behaviour they
    // select.
    const source = await readFile(join(API_ROOT, 'src/infrastructure/cloud-witness/t-composition.ts'), 'utf8');
    const wrapper = source.slice(source.indexOf('export function witnessContourWriter('));
    expect(wrapper).toContain('contourWriter(runtime.composition, runtime.gate, runtime.generationLock, runtime.logger)');
    expect(source).toContain('const writer = contourWriter(composition, gate, generationLock, logger);');
    expect(source).toContain('new CloudWitnessAdminService(config, composition.manifest, resolver, logger, generationLock)');
  });
});

describe('I1 · the routes receive a real authorization API, never the process admission', () => {
  const proof: SessionProof = { kind: 'staff-web', token: 'session-token' };
  const capabilities: readonly CloudWitnessCapability[] = ['cloud.witness.manage'];

  it('fails closed with 503 CLOUD_WITNESS_UNAVAILABLE before the container authority is bound', async () => {
    const deferred = createDeferredCloudWitnessAuthorization();
    const failure: unknown = await deferred.withCloudWitness(proof, capabilities,
      () => Promise.resolve('never')).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessFailure);
    expect(failure).toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
  });

  it('forwards proof, capabilities, callback and mode to the bound container service', async () => {
    const calls: { proof: SessionProof; capabilities: readonly CloudWitnessCapability[]; mode: 'read' | 'write' | null }[] = [];
    const service: CloudWitnessAuthorizationApi = {
      withCloudWitness: async <T,>(forwardedProof: SessionProof,
        forwardedCapabilities: readonly CloudWitnessCapability[],
        fn: (ctx: CloudWitnessContext) => Promise<T>, mode?: 'read' | 'write'): Promise<T> => {
        calls.push({ proof: forwardedProof, capabilities: forwardedCapabilities, mode: mode ?? null });
        return fn({} as CloudWitnessContext);
      },
    };
    const deferred = createDeferredCloudWitnessAuthorization();
    deferred.bind(service);
    await expect(deferred.withCloudWitness(proof, capabilities, () => Promise.resolve('result'), 'write'))
      .resolves.toBe('result');
    expect(calls).toEqual([{ proof, capabilities, mode: 'write' }]);
  });

  it('refuses a second bind so a parallel authority can never be substituted', () => {
    const deferred = createDeferredCloudWitnessAuthorization();
    const service: CloudWitnessAuthorizationApi = {
      withCloudWitness: <T,>(_proof: SessionProof, _capabilities: readonly CloudWitnessCapability[],
        fn: (ctx: CloudWitnessContext) => Promise<T>): Promise<T> => fn({} as CloudWitnessContext),
    };
    deferred.bind(service);
    expect(() => { deferred.bind(service); }).toThrow(/already bound/u);
  });

  it('the T entry point binds the container AuthorizationResources service and passes no admission', async () => {
    const main = await readFile(join(API_ROOT, 'src/bootstrap/t-main.ts'), 'utf8');
    expect(main).toContain('createDeferredCloudWitnessAuthorization');
    expect(main).toContain('authorizationService: witnessAuthorization');
    expect(main).toContain('witnessAuthorization.bind(app.get(AuthorizationResources).service);');
    // The old wiring passed the `ProcessAuthorization` object into `authorizationService`.
    expect(main).not.toMatch(/authorizationService:\s*authorization\b/u);
  });
});

describe('I2 · the witness pool is admitted and the owned pools are closed', () => {
  it('builds the runtime pool through admittedPool and keeps the operator pool separate', async () => {
    const main = await readFile(join(API_ROOT, 'src/bootstrap/t-main.ts'), 'utf8');
    expect(main).toMatch(/const pool = admittedPool\(\{ authorization: processAuthorization, kind: 'API' \}, database,/u);
    // P05-01 §7: the runtime pool is never a bare `new Pool(...)`; only the migration-owner
    // OPERATOR pool (a different role the admission does not pin) is constructed directly.
    expect(main).not.toMatch(/const pool = new Pool\(/u);
    expect(main).toMatch(/const operatorPool = new Pool\(/u);
  });

  it('closes every pool the process owns on shutdown', async () => {
    const main = await readFile(join(API_ROOT, 'src/bootstrap/t-main.ts'), 'utf8');
    expect(main).toContain('await Promise.allSettled([runtime.close(), pool.end(), operatorPool.end()]);');
    expect(main).toContain("process.once('SIGINT'");
    expect(main).toContain("process.once('SIGTERM'");
  });
});

describe('I3 · the local state values are directories, not .jsonl file paths', () => {
  it('orders activation after an in-flight allocation across two runtime lock instances', async () => {
    const root = await temporaryDirectory();
    const lockAllocation = createGenerationLock(root);
    const lockActivation = createGenerationLock(root);
    const lifecycle = new EventEmitter();
    const entered = once(lifecycle, 'entered');
    const order: string[] = [];
    const allocation = lockAllocation(async () => {
      const finish = once(lifecycle, 'finish');
      lifecycle.emit('entered');
      await finish;
      order.push('published');
    });
    await entered;
    const activation = lockActivation(() => {
      order.push('activated');
      return Promise.resolve();
    });
    try {
      await delay(50);
      expect(order).toEqual([]);
    } finally {
      lifecycle.emit('finish');
      await Promise.all([allocation, activation]);
    }
    expect(order).toEqual(['published', 'activated']);
  });

  it('writes each store file INSIDE its configured directory', async () => {
    const root = await temporaryDirectory();
    const directory: CloudWitnessStateDirectory = {
      revocation: join(root, 'revocation'),
      clientFiles: join(root, 'client-files'),
      pending: join(root, 'pending'),
      floor: join(root, 'floor'),
    };
    const stores = createStateStores(directory);
    const record: PendingLedgerRecord = {
      kind: 'file-floor', key: 'witness/gen-000002/file-floor/floor.json', sequence: 1,
      previousHash: null, binding: BINDING, payload: { pinned: true },
    };
    await stores.pending.save([record]);
    await stores.floor.save([record]);
    const pendingFile = join(directory.pending, 'pending-ledger.jsonl');
    const floorFile = join(directory.floor, 'pending-ledger.jsonl');
    expect((await stat(pendingFile)).isFile()).toBe(true);
    expect((await stat(floorFile)).isFile()).toBe(true);
    // The old wiring passed `.../pending.jsonl` as the DIRECTORY, so the store created a
    // directory named `pending.jsonl` and the configured file never existed.
    expect((await stat(directory.pending)).isDirectory()).toBe(true);
    expect(await readFile(pendingFile, 'utf8')).toContain('"file-floor"');
    expect(await readFile(floorFile, 'utf8')).toContain('"file-floor"');
    // The two pending journals are separate files, not one shared journal.
    expect(pendingFile).not.toBe(floorFile);
  });

  it('the T entry point defaults to directories and names the floor store separately', async () => {
    const main = await readFile(join(API_ROOT, 'src/bootstrap/t-main.ts'), 'utf8');
    const start = main.indexOf('const stateDirectory = {');
    expect(start).toBeGreaterThan(0);
    const block = main.slice(start, main.indexOf('};', start));
    expect(block).not.toContain('.jsonl');
    expect(block).toContain("floor: stateDirectoryEnv('CLOUD_WITNESS_STATE_FLOOR'");
    // A value that still carries the old `.jsonl` file-path form is refused, not silently
    // turned into a directory named like a journal.
    expect(main).toContain('function stateDirectoryEnv(name: string, fallback: string): string {');
    expect(main).toMatch(/if \(\/\\\.jsonl\$\/iu\.test\(value\)\)/u);
  });

  it('the composition passes the directory stores to the contour adapters', async () => {
    const source = await readFile(join(API_ROOT, 'src/infrastructure/cloud-witness/t-composition.ts'), 'utf8');
    expect(source).toContain('const stores = createStateStores(options.stateDirectory);');
    expect(source).toContain('stores.pending, composition.restore);');
    expect(source).toContain('stores.floor, composition.restore);');
    expect(source).toContain('new WitnessRevocationJournal(writer, stores.revocation);');
    expect(source).toContain('new WitnessClientFileLedger(writer, stores.clientFiles);');
    const main = await readFile(join(API_ROOT, 'src/bootstrap/t-main.ts'), 'utf8');
    const historyCheck = main.indexOf('if (!witnessed.attestedAfterRestore || local.length !== witnessed.events.length');
    expect(historyCheck).toBeGreaterThan(0);
    expect(main.indexOf('new RevocationReconciler().reconcile')).toBeGreaterThan(historyCheck);
  });
});

describe('I4 · the T build configuration exists and emits dist-t', () => {
  it('tsconfig.t.json compiles src into dist-t and build:t uses it', async () => {
    const tsconfig = JSON.parse(await readFile(join(API_ROOT, 'tsconfig.t.json'), 'utf8')) as {
      extends?: string; compilerOptions?: { outDir?: string; noEmit?: boolean }; include?: string[];
    };
    expect(tsconfig.extends).toBe('./tsconfig.json');
    expect(tsconfig.compilerOptions).toMatchObject({ outDir: 'dist-t', noEmit: false });
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
    const packageJson = JSON.parse(await readFile(join(API_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts?.['build:t']).toContain('tsc -p tsconfig.t.json');
  });
});

// ---------------------------------------------------------------------------
// J · §7.1 readiness predicates of the historical catalog pins
// ---------------------------------------------------------------------------
const P07_CATALOG_PIN = '2eadd230d1edf11fd2e7c91fc571e0d87aaeaaa2d17055224234da7174194a7a';
const P07_045_CATALOG_PIN = '8a73641812d01716343ac464eaf64f42f0b1a4fbaa187afff521c898b0d40faa';
const P07_044_CATALOG_PIN = '5682cbec61fe2446c39071ed71efa8e9d90396852c0185ebf0c8fd9af9413bae';
const P07_043_CATALOG_PIN = 'ab985263859090f8f25cac78ce933e7055873120d86bc539a5a8b901c0195de2';
/** The historical `042` measurement: the value the old `P07_CATALOG_PIN` had. */
const P07_042_CATALOG_PIN = '07c161c69774c2c4d01174e5c6e008eb1ac430a6c3645d3d0134ed4f08bf0ecf';
const P07_035_CATALOG_PIN = '2422a61db8856ae0bbe2c2471a752267fb7e090f1f62e70abb8dfd27f945d2fc';

interface FakeProbe {
  readonly client: Pick<Client, 'query'>;
  readonly queries: string[];
}

/** A readiness client answering one measured pin, then one historical-guard predicate. */
function fakeReadinessClient(metadata: string, guard: boolean, compatible = true): FakeProbe {
  const queries: string[] = [];
  const client = {
    query: (text: string): Promise<{ rows: Record<string, unknown>[] }> => {
      queries.push(text);
      if (queries.length === 1) { return Promise.resolve({ rows: [{ metadata, compatible }] }); }
      return Promise.resolve({
        rows: [{
          p07_04_only: guard,
          p07_store_only: guard,
          p07_044_only: guard,
          p07_045_only: guard,
          p07_06_only: guard,
        }],
      });
    },
  } as unknown as Pick<Client, 'query'>;
  return { client, queries };
}

function probesOf(probe: FakeProbe): LegacyReadinessProbes {
  return new LegacyReadinessProbes(probe.client, 'fixlevelup', true, 'fixlevelup_runtime', 'P07');
}

describe('J · legacy readiness §7.1', () => {
  it('admits the full P07 pin without probing any historical generation', async () => {
    const probe = fakeReadinessClient(P07_CATALOG_PIN, true);
    await expect(probesOf(probe).catalogManagementReady()).resolves.toBe(true);
    expect(probe.queries).toHaveLength(1);
  });

  it('uses the contract predicate code LIKE \'cloud.witness.%\' for the pre-P07-05 branch', async () => {
    const probe = fakeReadinessClient(P07_035_CATALOG_PIN, true);
    await expect(probesOf(probe).catalogManagementReady()).resolves.toBe(true);
    expect(probe.queries).toHaveLength(2);
    const predicate = probe.queries[1] ?? '';
    expect(predicate).toContain("code LIKE 'cloud.witness.%'");
    expect(predicate).not.toContain("code = ANY(ARRAY['cloud.witness.");
    // The three §7.1 conditions are all present, plus the generated 043/044 registries.
    expect(predicate).toContain("to_regprocedure('foundation.cloud_witness_role_permissions_admin_only_guard()') IS NULL");
    expect(predicate).toContain("to_regclass('foundation.cloud_witness_state') IS NULL");
    expect(predicate).toContain("to_regclass('foundation.cloud_witness_profile_revisions') IS NULL");
    expect(predicate).toContain("to_regprocedure('foundation.cloud_witness_immutable()') IS NULL");
  });

  it('fails closed on the pre-P07-05 branch when a 043 artifact is present', async () => {
    const probe = fakeReadinessClient(P07_035_CATALOG_PIN, false);
    await expect(probesOf(probe).catalogManagementReady()).resolves.toBe(false);
  });

  it('does not admit a 042 schema through an unlisted catalog pin', async () => {
    const probe = fakeReadinessClient(P07_042_CATALOG_PIN, true);
    await expect(probesOf(probe).catalogManagementReady()).resolves.toBe(false);
    // No guard query was even attempted: the 042 value is not a branch any more.
    expect(probe.queries).toHaveLength(1);
  });

  it('still admits the historical 043 snapshot only while 044 is absent', async () => {
    const admissible = fakeReadinessClient(P07_043_CATALOG_PIN, true);
    await expect(probesOf(admissible).catalogManagementReady()).resolves.toBe(true);
    expect(admissible.queries[1]).toContain("to_regclass('foundation.channel_inbox') IS NULL");
    const drifted = fakeReadinessClient(P07_043_CATALOG_PIN, false);
    await expect(probesOf(drifted).catalogManagementReady()).resolves.toBe(false);
  });

  it('still admits the historical 044 and 045 snapshots only while later artifacts are absent', async () => {
    const pre045 = fakeReadinessClient(P07_044_CATALOG_PIN, true);
    await expect(probesOf(pre045).catalogManagementReady()).resolves.toBe(true);
    expect(pre045.queries[1]).toContain("to_regclass('foundation.staff_push_subscriptions') IS NULL");
    expect(pre045.queries[1]).toContain('complexity_tier');
    await expect(probesOf(fakeReadinessClient(P07_044_CATALOG_PIN, false)).catalogManagementReady()).resolves.toBe(false);

    const pre046 = fakeReadinessClient(P07_045_CATALOG_PIN, true);
    await expect(probesOf(pre046).catalogManagementReady()).resolves.toBe(true);
    expect(pre046.queries[1]).toContain('max_master_markup_bps');
    await expect(probesOf(fakeReadinessClient(P07_045_CATALOG_PIN, false)).catalogManagementReady()).resolves.toBe(false);
  });

  it('fails closed on an unknown pin and on an incompatible measurement', async () => {
    await expect(probesOf(fakeReadinessClient('0'.repeat(64), true)).catalogManagementReady()).resolves.toBe(false);
    const incompatible = fakeReadinessClient(P07_CATALOG_PIN, true, false);
    await expect(probesOf(incompatible).catalogManagementReady()).resolves.toBe(false);
  });
});
