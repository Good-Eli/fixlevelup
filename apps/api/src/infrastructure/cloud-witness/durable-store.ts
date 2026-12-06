/**
 * P07-STORE · the snapshot-independent durable local stores (§2.2 rule 1, §2.3 rule 1,
 * §2.4 rule 1).
 *
 * The revocation journal and the client file ledger must survive a restart AND a rollback of
 * the main database, so their source of truth cannot be the PostgreSQL snapshot being
 * restored. Each store is one append-only JSON-lines file, written with an atomic
 * replace-then-rename so a crash leaves either the old file or the new one, never a torn one.
 *
 * Concurrency: the enclosing adapter already serializes its own mutations with a `SerialLock`,
 * and this store additionally guards every read-modify-write with its own in-process queue and
 * an exclusive, OWNED lock file, so a second process sharing the same directory cannot
 * interleave an allocation with the first.
 *
 * The lock is deliberately NOT a bare create-exclusive marker and NOT a plain timeout lease:
 *  - the lock file is created with its complete content (a unique owner token, the pid, the
 *    host and a creation instant) through an atomic hard link, so a waiter can never observe
 *    an empty "half-created" lock;
 *  - the owner's heartbeat lives in a SEPARATE file named by its token, so the lock file is
 *    never rewritten and a waiter can never overwrite a successor's lock while refreshing;
 *  - a lock is broken ONLY when its owner is PROVABLY dead on this host (`pid` not alive and
 *    heartbeat older than the staleness window). A bare timeout never breaks a lock, so a slow
 *    but live holder cannot lose its file to a waiter — and a waiter cannot delete the lock of
 *    a successor because the token it observed is re-verified before the file is discarded.
 */
import { link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { LocalClientFileEntry, LocalClientFileStore, LocalRevocationEntry, LocalRevocationStore,
  PendingLedgerRecord, PendingLedgerStore } from './adapters.js';

/** Serializes every read-modify-write of one file inside this process. */
class FileQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }
}

/**
 * A closed refusal of the durable local store (STORE-06 follow-up).
 *
 * The store used to throw a bare `Error` for "the lock could not be acquired" and "the journal
 * is corrupt". Both are fail-closed by behaviour, but a bare `Error` is NOT in the contract's
 * closed vocabulary: it escapes the adapters' translation (`ledgerUnavailable` maps only what
 * it sees) and surfaces as a generic `500 INTERNAL_ERROR` instead of
 * `DEPENDENCY_UNAVAILABLE`/`LEDGER_UNAVAILABLE` (§2.1:54-55). A typed code lets the single
 * `mutatePending` funnel translate it exactly once, without the store knowing the domain
 * vocabulary and without the adapter reaching into the store's internals.
 */
export class DurableStoreError extends Error {
  constructor(readonly code: 'LOCKED' | 'CORRUPT' | 'UNAVAILABLE') {
    super(code);
    this.name = 'DurableStoreError';
  }
}

/**
 * Classifies any failure of this module into the closed store vocabulary (P2-N3).
 *
 * A `DurableStoreError` already carries its code. Everything else that can come out of the
 * filesystem layer — `EACCES`, `EISDIR`, `ENOSPC`, `EROFS`, a transient `EIO`, or a failure of
 * the atomic replace — is `UNAVAILABLE`: the store could not be read or durably written RIGHT
 * NOW. Leaving those raw would push a filesystem error past every `mutatePending`/domain
 * translator and turn a recoverable storage problem into a generic `500`.
 *
 * A programming error (`TypeError`, `RangeError`, a failed assertion) is deliberately NOT
 * swallowed: masking a bug as "dependency unavailable" makes it invisible in exactly the place
 * where it is cheapest to find (P2-N4).
 */
export function durableFailure(error: unknown): DurableStoreError {
  if (error instanceof DurableStoreError) { return error; }
  if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError
    || error instanceof ReferenceError) {
    throw error;
  }
  return new DurableStoreError('UNAVAILABLE');
}

/** The `code` member of a Node filesystem error, or `undefined` when there is none. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) { return undefined; }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * A JSON-lines store of one record type.
 *
 * `save` writes the WHOLE array: the arrays are small (one entry per critical operation) and a
 * whole-file replace is what makes the update atomic. The file is written to a sibling
 * temporary path and renamed over the target, so a reader never observes a partial document.
 */
class JsonLinesStore<T> {
  private readonly queue = new FileQueue();
  /** Orders the cross-process sections; deliberately separate from `queue`. */
  private readonly lockQueue = new FileQueue();

  constructor(private readonly path: string) {}

  private get temp(): string { return `${this.path}.tmp`; }

  private get lock(): string { return `${this.path}.lock`; }

  async load(): Promise<readonly T[]> {
    return this.queue.run(async () => this.readUnlocked());
  }

  save(entries: readonly T[]): Promise<void> {
    return this.queue.run(async () => {
      await this.writeUnlocked(entries);
    });
  }

  private async readUnlocked(): Promise<readonly T[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      // A MISSING file is an empty journal; any other read failure (EACCES, EIO) is NOT — it
      // would silently shorten the history and hide a revocation, so it fails closed.
      if (errorCode(error) === 'ENOENT') { return []; }
      throw durableFailure(error);
    }
    const entries: T[] = [];
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) { continue; }
      try { entries.push(JSON.parse(line) as T); } catch {
        // A corrupt line is not silently dropped: a partially written journal would hide a
        // revocation, so the caller must see a failure instead of a shorter history.
        throw new DurableStoreError('CORRUPT');
      }
    }
    return entries;
  }

  /**
   * Writes the whole journal durably.
   *
   * `fsync` on the file BEFORE the rename and on the DIRECTORY after it is what makes the
   * replacement crash-safe: without the first, a power cut can leave a renamed-but-empty file;
   * without the second, the rename itself can be lost. A plain `writeFile` + `rename` is only
   * atomic with respect to other readers, not with respect to a crash.
   */
  private async writeUnlocked(entries: readonly T[]): Promise<void> {
    const directory = dirname(this.path);
    const body = entries.map((entry) => JSON.stringify(entry)).join('\n');
    let handle: FileHandle | undefined;
    try {
      await mkdir(directory, { recursive: true });
      handle = await open(this.temp, 'w', 0o600);
      await handle.writeFile(body.length === 0 ? '' : `${body}\n`, 'utf8');
      await handle.sync();
    } catch (error) {
      // A failed write is `UNAVAILABLE`, never a raw fs error: the journal is intact on disk
      // (the rename below never happened), so the operation is retryable, not corrupt.
      throw durableFailure(error);
    } finally { await handle?.close().catch(() => undefined); }
    try {
      await rename(this.temp, this.path);
    } catch (error) {
      throw durableFailure(error);
    }
    // Persist the directory entry itself, so the rename survives a crash. Some platforms do
    // not support `fsync` on a directory (Windows answers `EPERM`); there the file-level
    // `sync()` above is the durable guarantee and NTFS journals the rename itself. That
    // "unsupported" answer is NOT an I/O error, but any other failure is: swallowing it would
    // let a rename that was never persisted resurrect a torn journal, so it fails closed.
    try {
      const directoryHandle = await open(directory, 'r');
      try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined || !DIRECTORY_SYNC_UNSUPPORTED.has(code)) { throw durableFailure(error); }
    }
  }

  /**
   * A cross-process exclusive lock around one read-modify-write.
   *
   * It uses its OWN queue, not the read/write one: the callback calls `load()` and `save()`,
   * which run on `this.queue`. Sharing the queue would make `run` wait on itself and deadlock
   * the very first `prepare()`. The lock is held for the WHOLE read-modify-persist section, so
   * a second process can never allocate from the same snapshot.
   */
  exclusive<R>(fn: () => Promise<R>): Promise<R> {
    return this.lockQueue.run(() => withFileLease(this.lock, fn));
  }

  get filePath(): string { return this.path; }
}

/**
 * Error codes that mean "this platform/filesystem cannot do it", as opposed to a real failure.
 *
 * They are listed explicitly because the two cases must not be conflated: an unsupported
 * directory `fsync` is expected on Windows, while `EIO`/`ENOSPC` mean the rename may have been
 * lost and the write must fail closed.
 */
const DIRECTORY_SYNC_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF', 'ENOSYS',
]);

/** Error codes that mean hard links are unavailable, so the lock falls back to `wx`. */
const LINK_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS',
]);

/** How long a lock may sit without a heartbeat before it MAY be broken (owner dead). */
const LOCK_STALE_MS = 30_000;
/** How long to wait for a live holder before failing closed. */
const LOCK_WAIT_MS = 30_000;
/** The heartbeat period of a held lock: a third of the staleness window. */
const LOCK_HEARTBEAT_MS = Math.floor(LOCK_STALE_MS / 3);

/** This host's name: a lock owned by ANOTHER host can never be proved abandoned here. */
const HOSTNAME = hostname();

/**
 * The complete, self-describing content of a lock file.
 *
 * The token is the ownership proof: every refresh, every release and every break re-reads it,
 * so a process that lost its lock (or a waiter that raced a successor) can never delete
 * somebody else's file. `heartbeatAt` is the CREATION instant and acts as the floor of the
 * lease when the separate heartbeat file does not exist yet.
 */
interface LockRecord {
  readonly v: 1;
  readonly token: string;
  readonly pid: number;
  readonly host: string;
  readonly heartbeatAt: string;
}

/** A held cross-process lock. */
interface LockLease {
  release(): Promise<void>;
}

function newLockRecord(): LockRecord {
  return Object.freeze({ v: 1 as const, token: randomUUID(), pid: process.pid, host: HOSTNAME,
    heartbeatAt: new Date().toISOString() });
}

/** The lock record currently on disk, or `undefined` when it is missing or unreadable. */
async function readLockRecord(path: string): Promise<LockRecord | undefined> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch { return undefined; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { return undefined; }
  const record = parsed as Record<string, unknown>;
  const token = record['token'];
  const pid = record['pid'];
  const host = record['host'];
  const heartbeatAt = record['heartbeatAt'];
  if (record['v'] !== 1 || typeof token !== 'string' || token.length === 0
    || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0
    || typeof host !== 'string' || host.length === 0
    || typeof heartbeatAt !== 'string' || Number.isNaN(Date.parse(heartbeatAt))) {
    // An unparseable lock is NEVER treated as stale: it is most likely a lock that is being
    // created right now, and deleting it would break a live holder. The waiter keeps waiting
    // and eventually fails closed.
    return undefined;
  }
  return Object.freeze({ v: 1 as const, token, pid, host, heartbeatAt });
}

/** Whether the process that wrote a lock record still exists on THIS host. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // `EPERM` means the process exists but belongs to another user.
    return errorCode(error) === 'EPERM';
  }
}

/**
 * Whether a lock may be broken.
 *
 * Three independent proofs are required, in this order: the owner is on THIS host (a foreign
 * host cannot be inspected), its heartbeat is older than the staleness window, and its pid is
 * not alive. A bare timeout is deliberately NOT enough — that is exactly the race in which a
 * waiter would delete the lock of a slow, live writer. The heartbeat lives in its OWN file
 * named by the owner token, so the lock file itself is written once and never rewritten: a
 * waiter can never overwrite (or "refresh") a successor's lock.
 */
async function isProvablyAbandoned(lockPath: string, record: LockRecord): Promise<boolean> {
  if (record.host !== HOSTNAME) { return false; }
  const beat = await readHeartbeat(lockPath, record.token);
  const last = Math.max(Date.parse(record.heartbeatAt), beat ?? 0);
  if (Date.now() - last <= LOCK_STALE_MS) { return false; }
  return !isProcessAlive(record.pid);
}

/** The heartbeat file of one lock token; separate from the lock file by design. */
function heartbeatPath(lockPath: string, token: string): string {
  return `${lockPath}.${token}.hb`;
}

/** Writes the heartbeat of a held lock atomically, so no reader ever observes a torn record. */
async function writeHeartbeat(lockPath: string, token: string): Promise<void> {
  const target = heartbeatPath(lockPath, token);
  const temp = `${target}.tmp`;
  await writeFile(temp, JSON.stringify({ v: 1, token, at: new Date().toISOString() }), { mode: 0o600 });
  await rename(temp, target);
}

/** The recorded heartbeat instant of one token, or `undefined` when there is no heartbeat. */
async function readHeartbeat(lockPath: string, token: string): Promise<number | undefined> {
  let text: string;
  try { text = await readFile(heartbeatPath(lockPath, token), 'utf8'); } catch { return undefined; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { return undefined; }
  const at = (parsed as Record<string, unknown>)['at'];
  if (typeof at !== 'string') { return undefined; }
  const parsedAt = Date.parse(at);
  return Number.isNaN(parsedAt) ? undefined : parsedAt;
}

/** Removes the heartbeat file of one token (ours, or the dead owner's). */
async function removeHeartbeat(lockPath: string, token: string): Promise<void> {
  try { await rm(heartbeatPath(lockPath, token), { force: true }); } catch { /* already gone */ }
}

/** Refreshes the heartbeat of a lock we still own; a missed beat only shortens the lease. */
async function refreshLock(lockPath: string, token: string): Promise<void> {
  try {
    const current = await readLockRecord(lockPath);
    // Ownership is re-verified on EVERY refresh: a process that lost its lock never extends it.
    if (current === undefined || current.token !== token) { return; }
    await writeHeartbeat(lockPath, token);
  } catch { /* the lease just goes stale sooner; the pid proof still protects the owner */ }
}

/** Starts the heartbeat of a held lock. */
function startHeartbeat(lockPath: string, token: string): LockLease {
  let inFlight: Promise<void> | undefined;
  const beat = (): void => { inFlight = refreshLock(lockPath, token); };
  beat();
  const timer = setInterval(beat, LOCK_HEARTBEAT_MS);
  // A pending heartbeat must never keep the process (or a test runner) alive.
  timer.unref();
  return {
    async release() {
      clearInterval(timer);
      const pending = inFlight;
      if (pending !== undefined) { await pending; }
      await releaseLock(lockPath, token);
    },
  };
}

/**
 * Removes a lock we own.
 *
 * The token is re-read first: if the file now belongs to somebody else, it is left alone — a
 * process that overran its lease must never delete its successor's lock.
 */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  const current = await readLockRecord(lockPath);
  if (current !== undefined && current.token === token) {
    try { await rm(lockPath, { force: true }); } catch { /* the lease is stale now */ }
  }
  await removeHeartbeat(lockPath, token);
}

/**
 * Removes a lock whose owner was proved dead, re-verifying the token it was proved about.
 *
 * The file is first MOVED to a unique tombstone: while the lock path is occupied no other
 * process can create a lock there, so the rename is an atomic claim. The tombstone is then
 * checked against the token that was proved dead; a mismatch gives the file back instead of
 * deleting an unknown owner's lock, and when even the give-back is impossible the call fails
 * closed rather than destroying a lock it cannot account for.
 */
async function breakLock(lockPath: string, observed: LockRecord): Promise<void> {
  const tombstone = `${lockPath}.${observed.token}.stale`;
  try {
    await rename(lockPath, tombstone);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') { return; }
    throw error;
  }
  const moved = await readLockRecord(tombstone);
  if (moved !== undefined && moved.token === observed.token) {
    await rm(tombstone, { force: true });
    await removeHeartbeat(lockPath, observed.token);
    return;
  }
  // The content changed between the proof and the claim: never delete it, give it back.
  try {
    await link(tombstone, lockPath);
  } catch {
    // The path is already re-occupied by a new owner. The moved file is kept (never deleted)
    // and the caller fails closed: breaking a lock whose owner cannot be accounted for is
    // exactly the failure this whole protocol exists to avoid.
    throw new DurableStoreError('LOCKED');
  }
  await rm(tombstone, { force: true });
}

/**
 * Creates the lock file with complete content, or answers `undefined` when it already exists.
 *
 * A hard link is the atomic primitive: the content is written to a private temp file first and
 * then linked into place, so the lock path either does not exist or holds a COMPLETE record.
 * Filesystems without hard links fall back to `open(..., 'wx')`, where a reader treats the
 * short "being written" window as a live lock and waits.
 */
async function tryCreateLock(path: string): Promise<LockRecord | undefined> {
  const record = newLockRecord();
  const temp = `${path}.${record.token}.create`;
  await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
  try {
    try {
      await link(temp, path);
      return record;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') { return undefined; }
      if (code === undefined || !LINK_UNSUPPORTED.has(code)) { throw error; }
    }
  } finally {
    await rm(temp, { force: true });
  }
  let handle: FileHandle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') { return undefined; }
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify(record), 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(path, { force: true });
    throw error;
  }
  await handle.close();
  return record;
}

/**
 * Acquires the cross-process lock.
 *
 * Failing closed after `LOCK_WAIT_MS` is better than corrupting an allocation: a lock that is
 * neither free nor provably abandoned is a live holder, and deleting it would let two writers
 * share one snapshot.
 */
async function acquireLock(path: string): Promise<LockLease> {
  const started = Date.now();
  for (;;) {
    // N-1: the lock primitives below touch the filesystem directly (`writeFile`, `link`,
    // `open`, `rename`, `rm`, `sync`), so EVERY failure they raise must leave this function
    // as a `DurableStoreError`. Without this wrapper an `EPERM`/`EACCES`/`ENOSPC` from the
    // lock path escaped as a raw `Error` from `exclusive()`, which `mutatePending` and the two
    // domain contours pass through unchanged — i.e. a filesystem problem surfaced as a generic
    // 500 instead of the contract's `DEPENDENCY_UNAVAILABLE`/`LEDGER_UNAVAILABLE`.
    try {
      const record = await tryCreateLock(path);
      if (record !== undefined) { return startHeartbeat(path, record.token); }
      const existing = await readLockRecord(path);
      if (existing !== undefined && await isProvablyAbandoned(path, existing)) {
        await breakLock(path, existing);
        continue;
      }
    } catch (error) {
      throw durableFailure(error);
    }
    if (Date.now() - started > LOCK_WAIT_MS) { throw new DurableStoreError('LOCKED'); }
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
}

async function withFileLease<T>(path: string, fn: () => Promise<T>): Promise<T> {
  try { await mkdir(dirname(path), { recursive: true }); }
  catch (error) { throw durableFailure(error); }
  const lease = await acquireLock(path);
  try { return await fn(); }
  finally { await lease.release().catch(() => undefined); }
}

/** Serializes profile activation against new allocations across processes sharing the state. */
export function createGenerationLock(directory: string): <T>(fn: () => Promise<T>) => Promise<T> {
  const queue = new FileQueue();
  const path = join(directory, 'generation.lock');
  return (fn) => queue.run(() => withFileLease(path, fn));
}

/** A durable `LocalRevocationStore` over one JSON-lines file. */
export class FileRevocationStore implements LocalRevocationStore {
  private readonly store: JsonLinesStore<LocalRevocationEntry>;

  constructor(directory: string) { this.store = new JsonLinesStore<LocalRevocationEntry>(join(directory, 'revocation.jsonl')); }

  load(): Promise<readonly LocalRevocationEntry[]> { return this.store.load(); }
  save(entries: readonly LocalRevocationEntry[]): Promise<void> { return this.store.save(entries); }

  /**
   * Runs one allocation under the cross-process lock.
   *
   * The `SerialLock` in `WitnessRevocationJournal` only orders THIS process; two processes
   * sharing the directory would otherwise both read the same maximum LSN and both claim it.
   * The lock is held for the whole read-modify-persist section, not just for the allocation.
   */
  exclusive<R>(fn: () => Promise<R>): Promise<R> { return this.store.exclusive(fn); }
}

/** A durable `LocalClientFileStore` over one JSON-lines file. */
export class FileClientFileStore implements LocalClientFileStore {
  private readonly store: JsonLinesStore<LocalClientFileEntry>;

  constructor(directory: string) { this.store = new JsonLinesStore<LocalClientFileEntry>(join(directory, 'client-files.jsonl')); }

  load(): Promise<readonly LocalClientFileEntry[]> { return this.store.load(); }
  save(entries: readonly LocalClientFileEntry[]): Promise<void> { return this.store.save(entries); }

  exclusive<R>(fn: () => Promise<R>): Promise<R> { return this.store.exclusive(fn); }
}

/** A durable `PendingLedgerStore` over one JSON-lines file. */
export class FilePendingLedgerStore implements PendingLedgerStore {
  private readonly store: JsonLinesStore<PendingLedgerRecord>;

  constructor(directory: string) { this.store = new JsonLinesStore<PendingLedgerRecord>(join(directory, 'pending-ledger.jsonl')); }

  load(): Promise<readonly PendingLedgerRecord[]> { return this.store.load(); }
  save(entries: readonly PendingLedgerRecord[]): Promise<void> { return this.store.save(entries); }

  /**
   * The cross-process counterpart of the adapter `SerialLock`.
   *
   * The pending ledger is a read-modify-write over one file and it records the write-ahead
   * intents of the file ledger, so two processes must never interleave an intent with a
   * publication — that would resurrect an intent after its fact was already published.
   */
  exclusive<R>(fn: () => Promise<R>): Promise<R> { return this.store.exclusive(fn); }
}
