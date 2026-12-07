import { createHash } from 'node:crypto';
import {
  BadRequestException, ConflictException, HttpException, InternalServerErrorException, NotFoundException,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { P03_REFERENCE_TYPES } from '@fixlevelup/p03-contracts';
import type { P03Target } from '@fixlevelup/p03-contracts';
import type { Principal, StaffWebPrincipal } from './principal.js';
import type {
  Capability, ChannelAdminCapability, CloudWitnessCapability, GeoCapability, GeoGrant, P03Capability, P03Grant,
  P05Capability, P05Grant, Scope,
} from './capability.js';
import {
  CHANNEL_ADMIN_CAPABILITIES, CHANNEL_ADMIN_MODULE, CLOUD_WITNESS_CAPABILITIES, CLOUD_WITNESS_MODULE,
  GEO_CAPABILITIES, GEO_SCOPE_CONTRACT, isCapability, isChannelAdminCapability, isCloudWitnessCapability,
  isGeoCapability, isP03Capability, isP05Capability, PERMISSION_CONTRACT, PROTECTED_CAPABILITIES, scopeMatches,
} from './capability.js';
import { activeAdminCityIds, effectiveP03Grants } from './p03-grants.js';
import { effectiveP04Grants } from './p04-grants.js';
import { effectiveP05Grants } from './p05-grants.js';
import type { P04Capability, P04Grant, P04Target } from './p04-grants.js';
import { lockAccessPolicy } from './rbac-lock.js';
import type { GeoAction, GeoContext, GeographyAuthorizationApi } from '../settings/geography/geo-contract.js';

export type { P03Target } from '@fixlevelup/p03-contracts';
export type { P04Capability, P04Target } from './p04-grants.js';

export type AuthorizationErrorCode = 'UNAUTHORIZED' | 'FORBIDDEN' | 'PASSWORD_CHANGE_REQUIRED' | 'FAILED';
export class AuthorizationError extends Error {
  constructor(readonly code: AuthorizationErrorCode) { super('Authorization failed'); this.name = 'AuthorizationError'; }
}
/** Receipt-backed P03/P04 writes only: COMMIT was not acknowledged. Never retry the
 * mutation automatically. No raw error is kept; P03's existing receipt path is unchanged. */
export class P03CommitUnknown extends Error {
  constructor() { super('P03 commit acknowledgement unknown'); this.name = 'P03CommitUnknown'; }
}
/** P05 domain commands use the same shared policy lock and their own receipt code, so a
 * caller cannot confuse a P03/P04 uncertain commit with a P05 one. Never auto-retry. */
export class P05CommitUnknown extends Error {
  readonly code = 'P05_COMMIT_UNKNOWN';
  constructor() { super('P05 commit acknowledgement unknown'); this.name = 'P05CommitUnknown'; }
}

function definiteCommitRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('severity' in error) || error.severity !== 'ERROR'
    || !('code' in error) || typeof error.code !== 'string') { return false; }
  return /^[A-Z0-9]{5}$/.test(error.code) && !error.code.startsWith('08') && error.code !== '40003';
}
export interface SessionProof { readonly token: string; readonly kind: Principal['kind'] }
export interface EffectiveRole { readonly id: string; readonly code: string; readonly type: 'SYSTEM' | 'CUSTOM' }
export type StaffSurface = 'STAFF_MASTER' | 'STAFF_MANAGER' | 'CRM_ADMIN';

/** Session projection for the UI and command callbacks. Missing domain grants in legacy
 * callers/test doubles are treated as no grants, never authority. */
export interface AccessView {
  readonly staffId: string; readonly role: EffectiveRole; readonly permissions: readonly Capability[];
  readonly surface?: StaffSurface;
  readonly mustChangePassword?: boolean;
  readonly geoPermissions?: readonly GeoGrant[];
  readonly p03Permissions?: readonly P03Grant[];
  readonly p04Permissions?: readonly P04Grant[];
  readonly p05Permissions?: readonly P05Grant[];
  /** Own active P04 CITY assignments for UI affordances; never used as authorization. */
  readonly p04PricingWriteCityIds?: readonly string[];
  /** P07-06a · the caller's effective `channels.*` codes (SYSTEM ADMIN, GLOBAL only). Present
   * only when migration 042 is installed and the set is non-empty; absent means no grant. */
  readonly channelPermissions?: readonly ChannelAdminCapability[];
  /** P07-STORE · the caller's effective `cloud.witness.*` codes (SYSTEM ADMIN, GLOBAL only).
   * Present only when migration 043 is installed and the set is non-empty; absent means no
   * grant, so a pre-043 database can never be read as an implicit permission. */
  readonly cloudWitnessPermissions?: readonly CloudWitnessCapability[];
}
export interface StaffWriteContext extends AccessView { readonly client: PoolClient; readonly principal: Principal }
type Command<T> = (ctx: StaffWriteContext) => Promise<T>;
export interface AuthorizationServiceApi {
  authorize(principal: Principal, capability: Capability, scope: Scope): Promise<void>;
  inspectAccess(proof: SessionProof): Promise<AccessView>;
  authorizeForRead<T>(proof: SessionProof, capability: Capability, scope: Scope, read: Command<T>): Promise<T>;
  authorizeForWrite<T>(proof: SessionProof, capability: Capability, scope: Scope, write: Command<T>): Promise<T>;
}

export interface P03PolicyContext extends StaffWriteContext {
  readonly principal: StaffWebPrincipal;
  readonly p03Permissions: readonly P03Grant[];
  readonly geoPermissions: readonly GeoGrant[];
}
export interface P03Context extends P03PolicyContext {
  readonly target: P03Target;
  /** null means all required grants are GLOBAL, not authority over a different target. */
  readonly cityIds: readonly string[] | null;
}
type P03TargetResolver = (ctx: P03PolicyContext) => Promise<P03Target>;
export type P03DiscoveryDomain = 'content' | 'callback_interval';
export interface P03AuthorizationApi {
  withP03<T>(proof: SessionProof, mode: 'read' | 'write', required: readonly P03Capability[], target: P03Target | P03TargetResolver,
    callback: (ctx: P03Context) => Promise<T>): Promise<T>;
  withP03Discovery<T>(proof: SessionProof, domain: P03DiscoveryDomain,
    callback: (ctx: P03PolicyContext, cityIds: readonly string[] | null) => Promise<T>): Promise<T>;
}

export interface P04Context {
  readonly client: PoolClient;
  readonly staffId: string;
  readonly target: P04Target;
  /** Null means all required grants are GLOBAL; a CITY query must still bind its target. */
  readonly cityIds: readonly string[] | null;
  recheck(target?: P04Target): Promise<void>;
}
export interface P04AuthorizationApi {
  withP04<T>(proof: SessionProof, mode: 'read' | 'write', required: readonly P04Capability[], target: P04Target,
    callback: (ctx: P04Context) => Promise<T>): Promise<T>;
}

/** P07-06a · the 403 of the administrative channel surface (contract §7). Every FORBIDDEN
 * decided by `withChannelAdmin` becomes this code; 401 (stale session) is unchanged. */
export const CHANNEL_EVIDENCE_FORBIDDEN = 'CHANNEL_EVIDENCE_FORBIDDEN' as const;
export class ChannelEvidenceForbidden extends HttpException {
  readonly code = CHANNEL_EVIDENCE_FORBIDDEN;
  constructor() { super(CHANNEL_EVIDENCE_FORBIDDEN, 403); this.name = 'ChannelEvidenceForbidden'; }
}
/** What a P07-ADM command sees after `withChannelAdmin`: the locked transaction, the live
 * CRM principal of the exact SYSTEM ADMIN and its effective `channels.*` codes. */
export interface ChannelAdminContext {
  readonly client: PoolClient;
  readonly principal: StaffWebPrincipal;
  readonly staffId: string;
  readonly role: EffectiveRole;
  readonly channelPermissions: readonly ChannelAdminCapability[];
}
export interface ChannelAdminAuthorizationApi {
  /** Each required code is checked independently (`publish` never implies `attest`). An
   * empty or unknown `requiredCapabilities` is a programming error (400 before any IO). */
  withChannelAdmin<T>(proof: SessionProof, requiredCapabilities: readonly ChannelAdminCapability[],
    fn: (ctx: ChannelAdminContext) => Promise<T>): Promise<T>;
}

/** P07-STORE · the 403 of the cloud witness administrative surface (§4.4). Every FORBIDDEN
 * decided by `withCloudWitness` becomes this code; 401 (stale session) is unchanged. */
export const CLOUD_WITNESS_FORBIDDEN = 'CLOUD_WITNESS_FORBIDDEN' as const;
export class CloudWitnessForbidden extends HttpException {
  readonly code = CLOUD_WITNESS_FORBIDDEN;
  constructor() { super(CLOUD_WITNESS_FORBIDDEN, 403); this.name = 'CloudWitnessForbidden'; }
}
/** What a P07-STORE command sees after `withCloudWitness`: the locked transaction, the live
 * CRM principal of the exact SYSTEM ADMIN and its effective `cloud.witness.*` codes. */
export interface CloudWitnessContext {
  readonly client: PoolClient;
  readonly principal: StaffWebPrincipal;
  readonly staffId: string;
  readonly role: EffectiveRole;
  readonly cloudWitnessPermissions: readonly CloudWitnessCapability[];
}
export interface CloudWitnessAuthorizationApi {
  /** Each required code is checked independently (`manage` never implies `read`). An empty
   * or unknown `requiredCapabilities` is a programming error (400 before any IO).
   *
   * `mode` is `'read'` by default. A MUTATION passes `'write'`, so the callback's SQL runs on
   * the SAME authorization transaction that `assertProofCurrent` re-verifies immediately
   * before COMMIT: a session that expires during an out-of-transaction S3 round trip then
   * rolls the mutation back instead of returning `401` over an already-committed effect
   * (§4.3: `4xx` is never journaled, and the PG mutation, its receipt and its audit row are
   * one authorized transaction). */
  withCloudWitness<T>(proof: SessionProof, requiredCapabilities: readonly CloudWitnessCapability[],
    fn: (ctx: CloudWitnessContext) => Promise<T>, mode?: 'read' | 'write'): Promise<T>;
}

/**
 * P07-STORE · the dedicated loader of `cloud.witness.*` authority (§4.3).
 *
 * `policy()` reads only `PERMISSION_CONTRACT` codes, so a `cloud.witness.*` row never
 * becomes authority there. This loader is the only source: a CRM principal, the exact
 * SYSTEM ADMIN role, an active ordinary (never protected) catalog row in the
 * `cloud_witness` module and an enabled GLOBAL grant on the CURRENT role. Anything else is
 * no grant, and a non-admin role or a Telegram principal does not even reach the query.
 */
export async function effectiveCloudWitnessGrants(client: PoolClient, principal: Principal,
  role: EffectiveRole): Promise<readonly CloudWitnessCapability[]> {
  if (principal.kind !== 'staff-web' || !isSystemAdmin(role)) { return Object.freeze([]); }
  const { rows } = await client.query<{ code: string }>(
    `SELECT p.code FROM foundation.role_permissions rp
     JOIN foundation.permissions p ON p.code=rp.permission_code
     WHERE rp.role_id=$1 AND rp.permission_code=ANY($2::text[]) AND p.module=$3
       AND NOT p.protected AND p.active AND rp.enabled AND rp.scope_type='GLOBAL'
     ORDER BY p.code`, [role.id, CLOUD_WITNESS_CAPABILITIES, CLOUD_WITNESS_MODULE]);
  const codes = new Set<CloudWitnessCapability>();
  for (const row of rows) { if (isCloudWitnessCapability(row.code)) { codes.add(row.code); } }
  return Object.freeze([...codes]);
}

/**
 * P07-06a · the dedicated loader of `channels.*` authority (§4.1 rule 2).
 *
 * `policy()` reads only `PERMISSION_CONTRACT` codes, so a `channels.*` row never becomes
 * authority there. This loader is the only source: a CRM principal, the exact SYSTEM
 * ADMIN role, an active ordinary (never protected) catalog row in the `channels` module
 * and an enabled GLOBAL grant on the CURRENT role. Anything else is no grant, and a
 * non-admin role or a Telegram principal does not even reach the query.
 */
export async function effectiveChannelAdminGrants(client: PoolClient, principal: Principal,
  role: EffectiveRole): Promise<readonly ChannelAdminCapability[]> {
  if (principal.kind !== 'staff-web' || !isSystemAdmin(role)) { return Object.freeze([]); }
  const { rows } = await client.query<{ code: string }>(
    `SELECT p.code FROM foundation.role_permissions rp
     JOIN foundation.permissions p ON p.code=rp.permission_code
     WHERE rp.role_id=$1 AND rp.permission_code=ANY($2::text[]) AND p.module=$3
       AND NOT p.protected AND p.active AND rp.enabled AND rp.scope_type='GLOBAL'
     ORDER BY p.code`, [role.id, CHANNEL_ADMIN_CAPABILITIES, CHANNEL_ADMIN_MODULE]);
  const codes = new Set<ChannelAdminCapability>();
  for (const row of rows) { if (isChannelAdminCapability(row.code)) { codes.add(row.code); } }
  return Object.freeze([...codes]);
}

/** Narrow P05 staff port. The callback resolves the persisted target under its own
 * request/GEO locks and then names the target's city, so a wrong city and a missing
 * target are indistinguishable (404); a missing command grant is a 403 decided from the
 * locked policy, never from the body. Every command additionally requires
 * `requests.read` on the same target. P05 domain writes take the *shared* RBAC lock:
 * they never block each other and cannot invert against a policy writer, while a
 * revocation still wins for every later command. */
export interface P05Context {
  /** The transaction. On the SCOPED service path this is the same connection behind a
   * statement guard: reads pass, and a write must name one of `P05_SCOPED_WRITE_TABLES`. */
  readonly client: PoolClient;
  readonly staffId: string;
  /** Exact locked web session row, for receipts that bind a staff actor. */
  readonly sessionId: string;
  readonly role: EffectiveRole;
  /** Null means every required grant is GLOBAL (exact SYSTEM ADMIN). */
  readonly cityIds: readonly string[] | null;
  readonly authorizeCity: (cityId: string) => Promise<void>;
  readonly hasCityGrant: (code: P05Capability, cityId: string) => Promise<boolean>;
  readonly recheck: () => Promise<Date>;
}
/**
 * Where the receipt of a P05 command goes (§1).
 *
 * `REQUEST` is the ordinary per-request receipt, `AGGREGATE` is the journal row of a
 * command whose draft has no `request_id` yet, and `NONE` is the closed service-write
 * path, which must not claim a receipt it does not write.
 */
export type P05ReceiptTarget = 'REQUEST' | 'AGGREGATE' | 'NONE';

/**
 * §1 O3 · the ONLY tables a scoped service command may write.
 *
 * `MatchPreliminary` must write a disclosure journal row and spend a quota attempt
 * without changing a request aggregate. Naming the two tables here is what turns the
 * "closed set of service writes" from a comment into a rule: the scoped callback gets a
 * statement-guarded client, and a write to any other table is refused before PostgreSQL
 * sees it. Reads (including `FOR UPDATE` locks) are not restricted: the match path has
 * to find the draft it discloses.
 */
export const P05_SCOPED_WRITE_TABLES: readonly string[] = Object.freeze([
  'foundation.intake_call_throttle_buckets',
  'foundation.intake_preliminary_match_attempts',
]);

const P05_SCOPED_READ = /^\s*(?:select|values|show|table)\b/i;
const P05_SCOPED_WRITE = /^\s*(?:insert|update|delete|merge)\b/i;
/** DDL and maintenance are never a service write, whatever table they name. */
const P05_SCOPED_FORBIDDEN =
  /^\s*(?:truncate|alter|drop|create|grant|revoke|copy|comment|reindex|cluster|vacuum|analyze|explain|set|reset|call|do|with)\b/i;
const P05_SELECT_INTO = /\bselect\b[\s\S]*\binto\b/i;
const P05_FORBIDDEN_FUNCTIONS = new RegExp(
  String.raw`\b(?:set_config|setval|nextval|lowrite|lo_[a-z0-9_]*` +
  String.raw`|(?:query|cursor|table|database|schema)_to_xml[a-z0-9_]*` +
  String.raw`|pg_advisory_(?:lock|lock_shared|unlock|unlock_shared|unlock_all)` +
  String.raw`|pg_try_advisory_lock(?:_shared)?` +
  String.raw`|pg_(?:terminate_backend|cancel_backend|reload_conf|rotate_logfile|switch_wal|stat_file|export_snapshot)` +
  String.raw`|pg_(?:create|drop|stat_reset|read|ls)_[a-z0-9_]*` +
  String.raw`|cleanup_web_(?:sessions|auth_attempts|auth_throttles)` +
  String.raw`|intake_preliminary_(?:purge|maintain)|channel_link_(?:clear_candidate|expire)` +
  String.raw`|issue_first_(?:geo|p03)_permissions|issue_p04_synthetic_permissions)\b`,
  'i',
);
const P05_SAFE_FOUNDATION_FUNCS = new Set([
  'p07_connection_lock_key', 'p07_number_lock_key', 'p07_endpoint_lock_key',
  'p07_add_calendar_months', 'city_timezone_is_valid', 'city_office_hours_is_valid',
]);
const P05_SCHEMA_FUNC_CALL = /\b([a-z_][a-z0-9_]*)\s*\.\s*([a-z_][a-z0-9_]*)\s*\(/gi;
const FOUNDATION_TABLE_REF = /\bfoundation\s*\.\s*([a-z_][a-z0-9_]*)/gi;
const P05_SCOPED_WRITE_HEAD = /^\s*(?:insert\s+into|update|delete\s+from|merge\s+into)(?:\s+only)?\s+(?:([a-z_][a-z0-9_]*)\s*\.\s*)?([a-z_][a-z0-9_]*)/i;
const P05_DML_TARGET = /\b(?:insert\s+into|delete\s+from|merge\s+into|update)(?:\s+only)?\s+(?:([a-z_][a-z0-9_]*)\s*\.\s*)?([a-z_][a-z0-9_]*)/gi;

/**
 * Single-pass PostgreSQL lexical normalizer: rejects comments, escape/Unicode strings,
 * dollar-quoting, embedded-quote/non-identifier double quotes, and multi-statements,
 * replaces `'...'` string literals with spaces, unwraps valid `"ident"` tokens, and
 * rejects unsafe built-ins or non-allowlisted schema function calls.
 */
function lexGuardSql(sql: string): string | null {
  let out = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';
    if ((ch === '/' && next === '*') || (ch === '*' && next === '/') || (ch === '-' && next === '-')) {
      return null;
    }
    if (ch === "'") {
      if (/(?:^|[^a-zA-Z0-9_])(?:e|u&)$/i.test(out)) { return null; }
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) { return null; }
      out += ' ';
      continue;
    }
    if (ch === '"') {
      if (/(?:^|[^a-zA-Z0-9_])u&$/i.test(out)) { return null; }
      i += 1;
      let ident = '';
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { return null; }
          closed = true;
          break;
        }
        ident += sql[i] ?? '';
        i += 1;
      }
      if (!closed || !/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(ident)) { return null; }
      out += ` ${ident} `;
      continue;
    }
    if (ch === '$') {
      const rest = sql.slice(i + 1);
      const digits = /^([1-9][0-9]*)/u.exec(rest)?.[1];
      if (digits === undefined) { return null; }
      const after = sql[i + 1 + digits.length] ?? '';
      if (/[a-zA-Z0-9_$\u0080-\uFFFF]/u.test(after)) { return null; }
      out += `$${digits}`;
      i += digits.length;
      continue;
    }
    if (ch === ';') {
      if (!/^\s*$/u.test(sql.slice(i + 1))) { return null; }
      out += ';';
      break;
    }
    out += ch;
  }
  if (P05_FORBIDDEN_FUNCTIONS.test(out)) { return null; }
  for (const match of out.matchAll(P05_SCHEMA_FUNC_CALL)) {
    const schema = (match[1] ?? '').toLowerCase();
    const fn = (match[2] ?? '').toLowerCase();
    if (schema === 'pg_catalog') { continue; }
    if (schema === 'foundation') {
      const isInsertCols = /^\s*insert\s+into\s+$/i.test(out.slice(0, match.index))
        && P05_SCOPED_WRITE_TABLES.includes(`foundation.${fn}`);
      if (!isInsertCols && !P05_SAFE_FOUNDATION_FUNCS.has(fn)) { return null; }
      continue;
    }
    return null;
  }
  return out;
}

/**
 * Whether a statement is allowed through the scoped client: a read, or a DML statement
 * that touches nothing but the closed service-write set.
 */
export function isP05ScopedWriteStatement(sql: string): boolean {
  const norm = lexGuardSql(sql);
  if (norm === null) { return false; }
  if (P05_SCOPED_READ.test(norm)) { return !P05_SELECT_INTO.test(norm); }
  if (P05_SCOPED_FORBIDDEN.test(norm) || !P05_SCOPED_WRITE.test(norm) || P05_SELECT_INTO.test(norm)) { return false; }
  const head = P05_SCOPED_WRITE_HEAD.exec(norm);
  if (!head) { return false; }
  const headTarget = `${(head[1] ?? '').toLowerCase()}.${(head[2] ?? '').toLowerCase()}`;
  if (!P05_SCOPED_WRITE_TABLES.includes(headTarget)) { return false; }
  const scrubbed = norm.replace(/\bdo\s+update\s+set\b/gi, ' ');
  const tables = [...scrubbed.matchAll(FOUNDATION_TABLE_REF)].map((match) => `foundation.${(match[1] ?? '').toLowerCase()}`);
  if (tables.length === 0 || !tables.every((table) => P05_SCOPED_WRITE_TABLES.includes(table))) { return false; }
  const targets = [...scrubbed.matchAll(P05_DML_TARGET)].map((match) => {
    const schema = (match[1] ?? '').toLowerCase();
    const table = (match[2] ?? '').toLowerCase();
    return schema ? `${schema}.${table}` : table;
  });
  return targets.length > 0 && targets.every((table) => P05_SCOPED_WRITE_TABLES.includes(table));
}

/**
 * The transaction as a scoped service command may see it: `query`, and nothing else.
 *
 * The guard is a proxy over the real connection, so the driver member that would end
 * the transaction (`release`), open a COPY stream or hand out the raw socket is simply
 * not reachable from the callback. A refused statement is a 500 and rolls the whole
 * command back: silently widening the set is the failure this exists to prevent.
 */
function guardedClient(client: PoolClient, allowed: (sql: string) => boolean): PoolClient {
  const guarded = (text: unknown, values?: unknown[]): Promise<unknown> => {
    if (typeof text !== 'string' || !allowed(text)) { throw new InternalServerErrorException(); }
    return values === undefined ? client.query(text) : client.query(text, values);
  };
  return new Proxy(client, {
    get(_target, property) {
      if (property === 'query') { return guarded; }
      // Neither a thenable nor an inspectable tag: the guard must not look like either.
      if (property === 'then' || typeof property === 'symbol') { return undefined; }
      throw new InternalServerErrorException();
    },
  });
}

const P05_READ_ONLY_STATEMENT = /^\s*(?:select|values|show|table)\b/i;

/**
 * The transaction as a CLEAN READ may see it: statements that cannot write.
 *
 * `SET TRANSACTION READ ONLY` would be the physical form of the same rule, and it is
 * NOT used on purpose: PostgreSQL refuses a locking clause in a read-only transaction
 * (`25006`), while this path must take `FOR SHARE` on the staff row, the session and the
 * telegram link so a concurrent revocation cannot pass between the policy read and the
 * decision. Weakening those locks to buy the flag would trade a real guarantee for a
 * cosmetic one; the guard refuses the write instead, and the transaction still commits
 * nothing that was not a read.
 */
function readOnlyClient(client: PoolClient): PoolClient {
  return guardedClient(client, (sql) => {
    const norm = lexGuardSql(sql);
    return norm !== null && P05_READ_ONLY_STATEMENT.test(norm) && !P05_SELECT_INTO.test(norm);
  });
}

function scopedServiceClient(client: PoolClient): PoolClient {
  return guardedClient(client, isP05ScopedWriteStatement);
}
export interface P05AuthorizationApi {
  withP05<T>(proof: SessionProof, required: readonly P05Capability[], callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  withP05<Prepared, Result>(proof: SessionProof, required: readonly P05Capability[],
    prepare: (ctx: P05Context) => Promise<Prepared>, decide: (prepared: Prepared, clock: Date) => Result,
    receipt?: 'write'): Promise<Result>;
  /**
   * P07-03b: the three additional surfaces of the queue (§1, O3).
   *
   * `withP05Read` is a clean read under an exact code set (no implicit
   * `requests.read`, no receipt); `withP05ScopedCommand` allows the closed service
   * writes of a matching attempt without a request receipt; `withP05Command` is the
   * ordinary command path whose receipt is AGGREGATE because the draft has no
   * `request_id` yet.
   */
  withP05Read<T>(proof: SessionProof, required: readonly P05Capability[],
    callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  /**
   * `receiptTarget` is an ARGUMENT, not a comment: a caller states where the receipt of
   * this command goes. The closed service-write path can only mean `'NONE'` — it writes
   * no receipt at all — so any other target is refused.
   *
   * The two-argument shape is the same call with the target elided; it is kept because
   * the P05 queue caller predates the explicit target, and it means exactly `'NONE'`.
   */
  withP05ScopedCommand<T>(proof: SessionProof, required: readonly P05Capability[], receiptTarget: P05ReceiptTarget,
    callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  withP05ScopedCommand<T>(proof: SessionProof, required: readonly P05Capability[],
    callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  /**
   * `receiptTarget` is required in the contract: `'REQUEST'` for the conversion, whose
   * receipt hangs on the created request, and `'AGGREGATE'` for the cancellation, whose
   * only receipt is the journal row. `'NONE'` is refused — a command that changes an
   * aggregate without a receipt would be an unauditable write.
   */
  withP05Command<T>(proof: SessionProof, required: readonly P05Capability[], receiptTarget: P05ReceiptTarget,
    callback: (ctx: P05Context) => Promise<T>): Promise<T>;
}

const P04_COMPANY_ACTIONS: readonly (readonly P04Capability[])[] = [
  ['catalog.read'], ['catalog.read', 'catalog.manage'], ['pricing.rules.read'], ['pricing.rules.read', 'pricing.rules.manage'],
  ['content.externalreviews.read'], ['content.externalreviews.read', 'content.externalreviews.manage'],
  ['content.externalreviews.read', 'content.externalreviews.manage', 'content.externalreviews.publish'],
];
const P04_FINAL_CLOCK_GUARDS = new Set([
  'catalog_price_periods_final_clock_guard', 'price_rule_periods_final_clock_guard',
  'pricing_policy_periods_final_clock_guard', 'public_price_estimate_periods_final_clock_guard',
]);
type ReceiptCommitMode = false | 'P03' | 'P04' | 'P05';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GEO_ACTIONS: readonly GeoAction[] = Object.freeze([
  ...GEO_CAPABILITIES, 'geography.admin.assign', 'geography.self.read', 'geography.bootstrap.revoke',
]);
/** A manager may write geography only with the independent matching read grant too. */
const WRITE_READ_PAIR: Readonly<Partial<Record<GeoAction, GeoCapability>>> = Object.freeze({
  'geography.manage': 'geography.read', 'staff.geography.manage': 'staff.geography.read',
});
function isGeoAction(value: unknown): value is GeoAction {
  return typeof value === 'string' && (GEO_ACTIONS as readonly string[]).includes(value);
}
interface IdentityRow { id: string; role: string; auth_version: number; has_045?: boolean }
interface LockedProof {
  readonly principal: Principal;
  readonly sessionId: string;
  readonly tokenHash: string;
  readonly channel: 'CRM' | 'STAFF_TELEGRAM' | 'STAFF_PWA';
  readonly linkId: string | null;
  readonly mustChangePassword: boolean;
}
interface PolicyRow {
  id: string; code: string; role_type: string; permission_code: string | null;
  scope_type: string | null; protected: boolean | null; p04_present?: boolean; p07_admin_present?: boolean;
  p07_store_present?: boolean; has_045?: boolean;
}
interface GeoGrantRow { code: string; scope: string; source: string }
export function isSystemAdmin(role: EffectiveRole): boolean { return role.type === 'SYSTEM' && role.code === 'ADMIN'; }
function requirePermission(view: AccessView, capability: Capability, scope: Scope): void {
  if (!scopeMatches(capability, scope, view.staffId) || !view.permissions.includes(capability)) {
    throw new AuthorizationError('FORBIDDEN');
  }
}
/** A stored geography grant is authority only when the scope is one the contract allows,
 * the row is not protected (protection would make it mandatory on every ADMIN), GLOBAL is
 * held by a SYSTEM ADMIN alone, and publish is held by a SYSTEM ADMIN alone. The bootstrap
 * exception is likewise never authority for a non-administrator role. A drifted row is
 * ignored rather than rejected, matching the "unknown grant is no grant" rule. */
function effectiveGeoGrant(code: unknown, scope: unknown, role: EffectiveRole, source: string): GeoGrant | null {
  if (!isGeoCapability(code) || !(GEO_SCOPE_CONTRACT[code] as readonly string[]).includes(scope as string)) { return null; }
  const stored = scope as 'GLOBAL' | 'CITY';
  const admin = isSystemAdmin(role);
  // The technician channel role never holds geography, matching the migration 012 grant guard.
  if (role.type === 'SYSTEM' && role.code === 'TECHNICIAN') { return null; }
  if (stored === 'GLOBAL' && !admin) { return null; }
  if (code === 'geography.publish' && !admin) { return null; }
  if (source === 'BOOTSTRAP' && !admin) { return null; }
  return { code, scope: stored };
}

/** No permission cache, plain unchecked read callback or channel-derived grants. A guard preflight
 * is not authority for a later read/write: every protected projection and command takes
 * the policy lock, verifies the specific session and reads the role on its own transaction. */
export class AuthorizationService implements AuthorizationServiceApi, GeographyAuthorizationApi, P03AuthorizationApi, P04AuthorizationApi, P05AuthorizationApi,
  ChannelAdminAuthorizationApi, CloudWitnessAuthorizationApi {
  constructor(private readonly pool: Pick<Pool, 'connect'>) {}

  private async transaction<T>(mode: 'read' | 'write', fn: (client: PoolClient) => Promise<T>, receiptCommitMode: ReceiptCommitMode = false): Promise<T> {
    let client: PoolClient | undefined;
    let inTransaction = false;
    let discard = false;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      inTransaction = true;
      await lockAccessPolicy(client, mode);
      if (receiptCommitMode === 'P05') { await client.query('SET LOCAL synchronous_commit=on'); }
      const result = await fn(client);
      if (receiptCommitMode) {
        try {
          const acknowledgement = await client.query('COMMIT');
          if (acknowledgement.command !== 'COMMIT') {
            if (receiptCommitMode === 'P05') { throw new P05CommitUnknown(); }
            throw new InternalServerErrorException();
          }
        } catch (error) {
          if (receiptCommitMode === 'P04' && definiteCommitRejection(error) && error && typeof error === 'object'
            && 'code' in error && error.code === '23514' && 'constraint' in error
            && typeof error.constraint === 'string' && P04_FINAL_CLOCK_GUARDS.has(error.constraint)) {
            throw new ConflictException();
          }
          if (error instanceof InternalServerErrorException || definiteCommitRejection(error)) { throw error; }
          // A broken/uncertain connection cannot be reused, even for rollback.
          // Only the caller's receipt-only path may open a new transaction.
          discard = true;
          inTransaction = false;
          throw receiptCommitMode === 'P05' ? new P05CommitUnknown() : new P03CommitUnknown();
        }
      } else {
        await client.query('COMMIT');
      }
      inTransaction = false;
      return result;
    } catch (error) {
      if (client && inTransaction) { try { await client.query('ROLLBACK'); } catch { discard = true; } }
      if (error instanceof AuthorizationError || error instanceof HttpException
        || (discard && (error instanceof P03CommitUnknown || error instanceof P05CommitUnknown))) { throw error; }
      if (error && typeof error === 'object' && 'code' in error &&
        ['40001', '40P01', '55P03', '23505'].some((code) => code === error.code)) { throw new ConflictException(); }
      throw new InternalServerErrorException();
    } finally { client?.release(discard); }
  }

  private async policy(client: PoolClient, principal: Principal, includeP04 = false,
    includeChannels = false, includeCloudWitness = false, checkPasswordChange = false): Promise<AccessView & { geoPermissions: readonly GeoGrant[] }> {
    // Legacy projections keep their statement sequence: detect 021 via pg_catalog in
    // the existing lookup, and never reference the new source relation on 018–020.
    const p04Marker = includeP04 && principal.kind === 'staff-web'
      ? ", to_regclass('foundation.p04_bootstrap_permissions') IS NOT NULL AS p04_present" : '';
    // P07-06a: the same pg_catalog probe for migration 042, so S0/S3 schemas and strict
    // SQL doubles never see the extra `channels.*` statement.
    const p07Marker = includeChannels && principal.kind === 'staff-web'
      ? ", to_regclass('foundation.channel_admin_command_results') IS NOT NULL AS p07_admin_present" : '';
    // P07-STORE: the same pg_catalog probe for migration 043, so an S0–S3 schema and a
    // strict SQL double never see the extra `cloud_witness.*` statement.
    const p07StoreMarker = includeCloudWitness && principal.kind === 'staff-web'
      ? ", to_regclass('foundation.cloud_witness_command_results') IS NOT NULL AS p07_store_present" : '';
    const pwaMarker = checkPasswordChange && principal.kind === 'staff-web'
      ? ", to_regclass('foundation.staff_push_subscriptions') IS NOT NULL AS has_045" : '';
    const result = await client.query<PolicyRow>(
      `SELECT r.id, r.code, r.role_type, p.code AS permission_code, rp.scope_type, p.protected${p04Marker}${p07Marker}${p07StoreMarker}${pwaMarker}
       FROM foundation.staff s
       JOIN foundation.staff_role_assignments a ON a.staff_id=s.id AND a.revoked_at IS NULL
       JOIN foundation.roles r ON r.id=a.role_id AND r.status='ACTIVE'
       LEFT JOIN foundation.role_permissions rp ON rp.role_id=r.id AND rp.enabled
       LEFT JOIN foundation.permissions p ON p.code=rp.permission_code AND p.active
       WHERE s.id=$1 AND s.auth_version=$2 AND s.employment_state='ACTIVE' AND s.role=$3
       ORDER BY p.code`, [principal.staffId, principal.authVersion, principal.role]);
    const first = result.rows[0];
    if (!first) {
      // A guard authentication can precede a concurrent deactivation/role change.
      // A stale identity is 401; a live identity with no valid assignment is 403.
      const live = await client.query("SELECT 1 FROM foundation.staff WHERE id=$1 AND role=$2 AND auth_version=$3 AND employment_state='ACTIVE'",
        [principal.staffId, principal.role, principal.authVersion]);
      throw new AuthorizationError(live.rowCount === 1 ? 'FORBIDDEN' : 'UNAUTHORIZED');
    }
    if (checkPasswordChange && principal.kind === 'staff-web') {
      if (principal.mustChangePassword === true) { throw new AuthorizationError('PASSWORD_CHANGE_REQUIRED'); }
      if (first.has_045 === true && principal.mustChangePassword === undefined) {
        const cred = await client.query<{ must_change_password: boolean }>(
          'SELECT must_change_password FROM foundation.staff_web_credentials WHERE staff_id=$1',
          [principal.staffId],
        );
        if (cred.rows[0]?.must_change_password === true) {
          throw new AuthorizationError('PASSWORD_CHANGE_REQUIRED');
        }
      }
    }
    if ((first.role_type !== 'SYSTEM' && first.role_type !== 'CUSTOM')
        || (first.role_type === 'SYSTEM' && first.code !== principal.role)) { throw new AuthorizationError('FORBIDDEN'); }
    const role: EffectiveRole = { id: first.id, code: first.code, type: first.role_type };
    const permissions: Capability[] = [];
    for (const row of result.rows) {
      if (row.id !== role.id) { throw new AuthorizationError('FAILED'); }
      const code = row.permission_code;
      if (!isCapability(code)) { continue; } // unknown, disabled or missing catalog entry: deny
      const protectedCode = PROTECTED_CAPABILITIES.includes(code);
      if (row.scope_type !== PERMISSION_CONTRACT[code] || row.protected !== protectedCode
        || (protectedCode && !isSystemAdmin(role))) { continue; }
      if (code === 'staff.credentials.manage' && !isSystemAdmin(role)) { continue; }
      permissions.push(code);
    }
    const geoPermissions = await this.geoGrants(client, principal.staffId, role);
    const p04Permissions = includeP04 && first.p04_present === true ? await effectiveP04Grants(client, principal, role) : [];
    const channelPermissions = includeChannels && first.p07_admin_present === true && isSystemAdmin(role)
      ? await effectiveChannelAdminGrants(client, principal, role) : [];
    const cloudWitnessPermissions = includeCloudWitness && first.p07_store_present === true && isSystemAdmin(role)
      ? await effectiveCloudWitnessGrants(client, principal, role) : [];
    return { staffId: principal.staffId, role, permissions, geoPermissions,
      ...(p04Permissions.length ? { p04Permissions } : {}),
      ...(channelPermissions.length ? { channelPermissions } : {}),
      ...(cloudWitnessPermissions.length ? { cloudWitnessPermissions } : {}) };
  }

  /** Geography grants on the same locked snapshot. Role grants come from the live role;
   * the bootstrap exception is resolved ONLY from the trusted assignment table and only
   * for the caller's *current* assignment, so an explicit revocation, a reassignment or a
   * redeploy cannot resurrect it, and no other administrator inherits it. */
  private async geoGrants(client: PoolClient, staffId: string, role: EffectiveRole): Promise<readonly GeoGrant[]> {
    const result = await client.query<GeoGrantRow>(
      `WITH current_assignment AS (
         SELECT a.id, a.role_id FROM foundation.staff_role_assignments a
         WHERE a.staff_id=$1 AND a.revoked_at IS NULL
       ), granted AS (
         SELECT rp.permission_code AS code, rp.scope_type AS scope, 'ROLE' AS source
         FROM current_assignment ca
         JOIN foundation.role_permissions rp ON rp.role_id=ca.role_id AND rp.enabled
         JOIN foundation.permissions p ON p.code=rp.permission_code AND p.active AND NOT p.protected
         WHERE rp.permission_code=ANY($2::text[])
         UNION ALL
         SELECT b.permission_code, 'GLOBAL', 'BOOTSTRAP'
         FROM foundation.geography_bootstrap_permissions b
         JOIN current_assignment ca ON ca.id=b.assignment_id
         JOIN foundation.permissions p ON p.code=b.permission_code AND p.active AND NOT p.protected
         WHERE b.revoked_at IS NULL AND b.permission_code=ANY($2::text[])
       )
       SELECT code, scope, source FROM granted ORDER BY code, source`,
      [staffId, GEO_CAPABILITIES]);
    const byCode = new Map<GeoCapability, GeoGrant>();
    for (const row of result.rows) {
      const grant = effectiveGeoGrant(row.code, row.scope, role, row.source);
      if (!grant) { continue; }
      const current = byCode.get(grant.code);
      // An explicit GLOBAL grant wins over a narrower CITY grant for the same code.
      if (!current || (current.scope === 'CITY' && grant.scope === 'GLOBAL')) { byCode.set(grant.code, grant); }
    }
    return Object.freeze([...byCode.values()]);
  }

  /** Deliberately obtain the staff lock before the channel link and session locks,
   * matching credential rotation/recovery and TG exchange. Revalidate token after waiting. */
  private async lockedPrincipal(client: PoolClient, proof: SessionProof, allowPasswordChangePending = false): Promise<LockedProof> {
    if (!TOKEN.test(proof.token)) {
      throw new AuthorizationError('UNAUTHORIZED');
    }
    const hash = createHash('sha256').update(proof.token).digest('hex');
    const lookup = proof.kind === 'staff-web'
      ? await client.query<{ staff_id: string; channel?: 'CRM' | 'STAFF_PWA'; telegram_link_id: string | null }>(
        "SELECT staff_id, channel, telegram_link_id FROM foundation.web_sessions WHERE token_hash=$1 AND channel IN ('CRM', 'STAFF_PWA')", [hash])
      : await client.query<{ staff_id: string; channel?: 'STAFF_TELEGRAM'; telegram_link_id: string | null }>(
        "SELECT staff_id, channel, telegram_link_id FROM foundation.web_sessions WHERE token_hash=$1 AND channel=$2", [hash, 'STAFF_TELEGRAM']);
    const candidate = lookup.rows[0];
    if (!candidate) { throw new AuthorizationError('UNAUTHORIZED'); }
    const channel: 'CRM' | 'STAFF_TELEGRAM' | 'STAFF_PWA' = candidate.channel
      ?? (proof.kind === 'staff-web' ? 'CRM' : 'STAFF_TELEGRAM');
    const staff = (await client.query<IdentityRow>(
      "SELECT id, role, auth_version, to_regclass('foundation.staff_push_subscriptions') IS NOT NULL AS has_045 FROM foundation.staff WHERE id=$1 AND employment_state='ACTIVE' FOR SHARE",
      [candidate.staff_id])).rows[0];
    if (!staff) { throw new AuthorizationError('UNAUTHORIZED'); }
    const has045 = staff.has_045 === true;
    if (channel === 'STAFF_PWA' && !has045) { throw new AuthorizationError('UNAUTHORIZED'); }
    let principal: Principal;
    if (proof.kind === 'staff-web' && candidate.telegram_link_id === null
      && ((channel === 'CRM' && (staff.role === 'ADMIN' || staff.role === 'MANAGER'))
        || (channel === 'STAFF_PWA' && (staff.role === 'ADMIN' || staff.role === 'MANAGER' || staff.role === 'TECHNICIAN')))) {
      principal = { kind: proof.kind, staffId: staff.id, role: staff.role, authVersion: staff.auth_version };
    } else if (proof.kind === 'staff-telegram' && channel === 'STAFF_TELEGRAM' && staff.role === 'TECHNICIAN' && candidate.telegram_link_id) {
      const link = (await client.query<{ telegram_user_id: string }>(
        `SELECT telegram_user_id::text FROM foundation.staff_telegram_links
         WHERE id=$1 AND staff_id=$2 AND revoked_at IS NULL FOR SHARE`, [candidate.telegram_link_id, staff.id])).rows[0];
      if (!link) { throw new AuthorizationError('UNAUTHORIZED'); }
      principal = { kind: proof.kind, staffId: staff.id, role: staff.role, authVersion: staff.auth_version, telegramUserId: link.telegram_user_id };
    } else { throw new AuthorizationError('UNAUTHORIZED'); }
    const session = proof.kind === 'staff-web' && has045
      ? await client.query<{ id: string; must_change_password?: boolean }>(
        `SELECT ws.id, COALESCE(swc.must_change_password, false) AS must_change_password
         FROM foundation.web_sessions ws
         LEFT JOIN foundation.staff_web_credentials swc ON swc.staff_id = ws.staff_id
         WHERE ws.token_hash=$1 AND ws.channel=$2 AND ws.staff_id=$3 AND ws.auth_version=$4
           AND ws.telegram_link_id IS NOT DISTINCT FROM $5::uuid AND ws.revoked_at IS NULL
           AND ws.idle_expires_at>clock_timestamp() AND ws.absolute_expires_at>clock_timestamp()
         FOR SHARE OF ws`,
        [hash, channel, staff.id, staff.auth_version, candidate.telegram_link_id])
      : await client.query<{ id: string; must_change_password?: boolean }>(
        `SELECT id FROM foundation.web_sessions WHERE token_hash=$1 AND channel=$2 AND staff_id=$3 AND auth_version=$4
         AND telegram_link_id IS NOT DISTINCT FROM $5::uuid AND revoked_at IS NULL
         AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp() FOR SHARE`,
        [hash, channel, staff.id, staff.auth_version, candidate.telegram_link_id]);
    const current = session.rows[0];
    if (session.rowCount !== 1 || !current) { throw new AuthorizationError('UNAUTHORIZED'); }
    const mustChangePassword = current.must_change_password === true;
    if (mustChangePassword && !allowPasswordChangePending) {
      throw new AuthorizationError('PASSWORD_CHANGE_REQUIRED');
    }
    if (principal.kind === 'staff-web' && has045) {
      principal = {
        ...principal,
        sessionId: current.id,
        channel: channel as 'CRM' | 'STAFF_PWA',
        mustChangePassword,
      };
    }
    return { principal, sessionId: current.id, tokenHash: hash, channel, linkId: candidate.telegram_link_id, mustChangePassword };
  }

  /** The held row/policy locks protect the identity and grants, but time still moves while
   * a data, audit or receipt statement waits. This is the last statement before COMMIT.
   * SELF deactivation may itself make the actor INACTIVE at exactly the next epoch; the
   * original locked token must still be live, and no other actor transition can pass. */
  private async assertProofCurrent(client: PoolClient, locked: LockedProof, selfDeactivation: boolean,
    sampleDecisionClock = false): Promise<Date | undefined> {
    const { principal, sessionId, tokenHash, channel, linkId } = locked;
    const clock = sampleDecisionClock ? 'sample.db_now' : 'clock_timestamp()';
    const result = await client.query<{ db_now?: Date }>(
      `SELECT s.id${sampleDecisionClock ? ',sample.db_now' : ''} FROM foundation.web_sessions ws
       JOIN foundation.staff s ON s.id=ws.staff_id AND s.role=$7
       ${sampleDecisionClock ? 'CROSS JOIN (SELECT clock_timestamp() AS db_now) sample' : ''}
       WHERE ws.id=$1 AND ws.token_hash=$2 AND ws.channel=$3 AND ws.staff_id=$4 AND ws.auth_version=$5
       AND ws.telegram_link_id IS NOT DISTINCT FROM $6::uuid AND ws.revoked_at IS NULL
       AND ((s.employment_state='ACTIVE' AND s.auth_version=$5)
         OR ($8 AND s.employment_state='INACTIVE' AND s.auth_version=$5::bigint+1))
       AND (ws.telegram_link_id IS NULL OR EXISTS (SELECT 1 FROM foundation.staff_telegram_links l
         WHERE l.id=ws.telegram_link_id AND l.staff_id=s.id AND l.revoked_at IS NULL))
       AND ws.idle_expires_at>${clock} AND ws.absolute_expires_at>${clock}`,
      [sessionId, tokenHash, channel, principal.staffId, principal.authVersion, linkId, principal.role, selfDeactivation]);
    if (result.rowCount !== 1) { throw new AuthorizationError('UNAUTHORIZED'); }
    const now = result.rows[0]?.db_now;
    if (sampleDecisionClock && (!(now instanceof Date) || !Number.isFinite(now.getTime()))) {
      throw new AuthorizationError('FAILED');
    }
    return now;
  }

  private async withProof<T>(mode: 'read' | 'write', proof: SessionProof, callback: (client: PoolClient, principal: Principal, locked: LockedProof) => Promise<T>,
    selfDeactivation = false, receiptCommitMode: ReceiptCommitMode = false, allowPasswordChangePending = false): Promise<T> {
    return this.transaction(mode, async (client) => {
      const locked = await this.lockedPrincipal(client, proof, allowPasswordChangePending);
      const result = await callback(client, locked.principal, locked);
      await this.assertProofCurrent(client, locked, selfDeactivation);
      return result;
    }, receiptCommitMode);
  }

  async authorize(principal: Principal, capability: Capability, scope: Scope): Promise<void> {
    if (principal.kind === 'staff-web' && principal.mustChangePassword === true) {
      throw new AuthorizationError('PASSWORD_CHANGE_REQUIRED');
    }
    await this.transaction('read', async (client) => { requirePermission(await this.policy(client, principal, false, false, false, true), capability, scope); });
  }
  async inspectAccess(proof: SessionProof): Promise<AccessView> {
    return this.withProof('read', proof, async (client, principal, locked) => {
      if (principal.kind === 'staff-web' && principal.role === 'TECHNICIAN') {
        const view = await this.policy(client, principal, false, false, false, false);
        return {
          staffId: view.staffId,
          role: view.role,
          permissions: view.permissions,
          geoPermissions: view.geoPermissions,
          surface: 'STAFF_MASTER',
          mustChangePassword: locked.mustChangePassword,
        };
      }
      const view = await this.policy(client, principal, true, true, true, false);
      const p03Permissions = await effectiveP03Grants(client, principal, view.role);
      const webExtras = principal.kind === 'staff-web'
        ? {
            surface: (isSystemAdmin(view.role) ? 'CRM_ADMIN' : 'STAFF_MANAGER') as StaffSurface,
            mustChangePassword: locked.mustChangePassword,
          }
        : {};
      const pricingRead = view.p04Permissions?.find(grant => grant.code === 'pricing.read');
      const pricingManage = view.p04Permissions?.find(grant => grant.code === 'pricing.manage');
      if (pricingRead === undefined || (pricingRead.scope !== 'CITY' && pricingManage?.scope !== 'CITY')) {
        return { ...view, ...webExtras, p03Permissions };
      }
      // The UI observes revocation even when the web session epoch and role
      // stay the same. In mixed scope, cityList proves only read. Expose just
      // the caller's active assignments, with a fail-closed bound.
      const { rows } = await client.query<{ city_id: string }>(`SELECT a.city_id
        FROM foundation.staff_admin_city_assignments a JOIN foundation.service_cities c ON c.id=a.city_id
        WHERE a.staff_id=$1 AND a.revoked_at IS NULL AND c.lifecycle='ACTIVE' AND c.current_version_id IS NOT NULL
        ORDER BY a.city_id LIMIT 129`, [principal.staffId]);
      return { ...view, ...webExtras, p03Permissions, p04PricingWriteCityIds: rows.length > 128 ? [] : rows.map(row => row.city_id) };
    }, false, false, true);
  }
  private async execute<T>(mode: 'read' | 'write', proof: SessionProof, capability: Capability, scope: Scope, operation: Command<T>): Promise<T> {
    return this.withProof(mode, proof, async (client, principal) => {
      // P07-06a/P07-STORE: the role editor and the role assignment must see the actor's own
      // `channels.*` and `cloud.witness.*` codes (RolesService.replacePermissions,
      // StaffService.assign).
      const roleWrite = mode === 'write' && (capability === 'roles.permissions.manage' || capability === 'staff.role.assign');
      const view = await this.policy(client, principal, roleWrite || (mode === 'write' && capability === 'staff.create'),
        roleWrite, roleWrite);
      requirePermission(view, capability, scope);
      const p03Permissions = await effectiveP03Grants(client, principal, view.role);
      return operation({ ...view, p03Permissions, client, principal });
    }, mode === 'write' && capability === 'staff.self.deactivate' && scope.kind === 'SELF');
  }
  authorizeForRead<T>(proof: SessionProof, capability: Capability, scope: Scope, read: Command<T>): Promise<T> {
    return this.execute('read', proof, capability, scope, read);
  }
  authorizeForWrite<T>(proof: SessionProof, capability: Capability, scope: Scope, write: Command<T>): Promise<T> {
    return this.execute('write', proof, capability, scope, write);
  }

  /**
   * P07-06a · the single authorization port of the administrative channel surface
   * (§4.1 rule 2, D89). The live CRM session is verified on this transaction under the
   * SHARED policy lock (`withProof('read')`), the role is read from the locked snapshot,
   * and `channels.*` authority comes only from `effectiveChannelAdminGrants`. Every
   * required code must be held independently. Any FORBIDDEN — no assignment, a non-admin
   * role, a Telegram principal, a missing code, or one raised by the callback — becomes
   * `CHANNEL_EVIDENCE_FORBIDDEN` (403); a stale session stays 401.
   */
  async withChannelAdmin<T>(proof: SessionProof, requiredCapabilities: readonly ChannelAdminCapability[],
    fn: (ctx: ChannelAdminContext) => Promise<T>): Promise<T> {
    const required = [...requiredCapabilities];
    if (!required.length || required.some((code) => !isChannelAdminCapability(code))) { throw new BadRequestException(); }
    try {
      return await this.withProof('read', proof, async (client, principal) => {
        if (principal.kind !== 'staff-web') { throw new AuthorizationError('FORBIDDEN'); }
        const view = await this.policy(client, principal);
        if (!isSystemAdmin(view.role)) { throw new AuthorizationError('FORBIDDEN'); }
        const channelPermissions = await effectiveChannelAdminGrants(client, principal, view.role);
        if (required.some((code) => !channelPermissions.includes(code))) { throw new AuthorizationError('FORBIDDEN'); }
        return fn(Object.freeze({ client, principal, staffId: principal.staffId, role: view.role, channelPermissions }));
      });
    } catch (error) {
      if (error instanceof AuthorizationError && error.code === 'FORBIDDEN') { throw new ChannelEvidenceForbidden(); }
      throw error;
    }
  }

  /**
   * P07-STORE · the single authorization port of the cloud witness administrative
   * surface (§4.3, D89/D109). The live CRM session is verified on this transaction under
   * the SHARED policy lock (`withProof('read')`), the role is read from the locked
   * snapshot, and `cloud.witness.*` authority comes only from
   * `effectiveCloudWitnessGrants`. Every required code must be held independently. Any
   * FORBIDDEN — no assignment, a non-admin role, a Telegram principal, a missing code, or
   * one raised by the callback — becomes `CLOUD_WITNESS_FORBIDDEN` (403); a stale session
   * stays 401.
   */
  async withCloudWitness<T>(proof: SessionProof, requiredCapabilities: readonly CloudWitnessCapability[],
    fn: (ctx: CloudWitnessContext) => Promise<T>, mode: 'read' | 'write' = 'read'): Promise<T> {
    const required = [...requiredCapabilities];
    if (!required.length || required.some((code) => !isCloudWitnessCapability(code))) { throw new BadRequestException(); }
    try {
      return await this.withProof(mode, proof, async (client, principal) => {
        if (principal.kind !== 'staff-web') { throw new AuthorizationError('FORBIDDEN'); }
        const view = await this.policy(client, principal);
        if (!isSystemAdmin(view.role)) { throw new AuthorizationError('FORBIDDEN'); }
        const cloudWitnessPermissions = await effectiveCloudWitnessGrants(client, principal, view.role);
        if (required.some((code) => !cloudWitnessPermissions.includes(code))) { throw new AuthorizationError('FORBIDDEN'); }
        return fn(Object.freeze({ client, principal, staffId: principal.staffId, role: view.role,
          cloudWitnessPermissions }));
      });
    } catch (error) {
      if (error instanceof AuthorizationError && error.code === 'FORBIDDEN') { throw new CloudWitnessForbidden(); }
      throw error;
    }
  }

  private async p03Policy(client: PoolClient, principal: Principal): Promise<P03PolicyContext> {
    if (principal.kind !== 'staff-web' || principal.role === 'TECHNICIAN') { throw new AuthorizationError('FORBIDDEN'); }
    const view = await this.policy(client, principal);
    const p03Permissions = await effectiveP03Grants(client, principal, view.role);
    return { ...view, p03Permissions, client, principal };
  }

  /** All required capabilities cover the same target. The optional resolver is trusted
   * server code, and exists only to resolve a stored identity's actual scope, not to read
   * its body or replay receipts before that scope has been authorized. */
  async withP03<T>(proof: SessionProof, mode: 'read' | 'write', required: readonly P03Capability[], inputTarget: P03Target | P03TargetResolver,
    callback: (ctx: P03Context) => Promise<T>): Promise<T> {
    const codes = [...required];
    if (codes.some((code) => !isP03Capability(code))) { throw new BadRequestException(); }
    const resolver = typeof inputTarget === 'function' ? inputTarget : null;
    const explicitTarget = typeof inputTarget === 'function' ? null : this.p03Target(inputTarget);
    return this.withProof(mode, proof, async (client, principal) => {
      const ctx = await this.p03Policy(client, principal);
      if (!codes.length) {
        // The only grant-less path is own bootstrap-source inspection. Its query must
        // still restrict every source to a code the caller currently holds at GLOBAL.
        if (mode !== 'read' || explicitTarget?.scope !== 'COMPANY' || !isSystemAdmin(ctx.role)
          || !ctx.permissions.includes('roles.permissions.manage')) { throw new AuthorizationError('FORBIDDEN'); }
      }
      const applicable = codes.map((code) => ctx.p03Permissions.find((grant) => grant.code === code));
      if (applicable.some((grant) => !grant)) { throw new AuthorizationError('FORBIDDEN'); }
      const target = resolver ? this.p03Target(await resolver(Object.freeze(ctx))) : explicitTarget;
      if (!target) { throw new BadRequestException(); }
      const cityLimited = applicable.some((grant) => grant?.scope === 'CITY');
      if (target.scope === 'COMPANY') {
        // If a stored identity resolved to a scope outside the caller's grant, don't
        // distinguish it from a missing identifier; explicit COMPANY requests are 403.
        if (cityLimited) {
          if (resolver) { throw new NotFoundException(); }
          throw new AuthorizationError('FORBIDDEN');
        }
        return callback({ ...ctx, target, cityIds: null });
      }
      const cityIds = cityLimited ? await activeAdminCityIds(client, principal.staffId) : null;
      if (cityIds !== null && !cityIds.includes(target.cityId)) { throw new NotFoundException(); }
      if ((await client.query('SELECT id FROM foundation.service_cities WHERE id=$1', [target.cityId])).rowCount !== 1) {
        throw new NotFoundException();
      }
      return callback({ ...ctx, target, cityIds });
    }, false, mode === 'write' && 'P03');
  }

  /** P04 uses the same RC policy lock and live session proof as P03. The callback
   * rechecks actual stored targets after its own fence/receipt waits; all such targets
   * then remain part of the last proof even on a thrown conflict or other late error. */
  async withP04<T>(proof: SessionProof, mode: 'read' | 'write', required: readonly P04Capability[], inputTarget: P04Target,
    callback: (ctx: P04Context) => Promise<T>): Promise<T> {
    const codes = [...required];
    const target = this.p04Target(inputTarget);
    const matches = (expected: readonly P04Capability[]): boolean =>
      codes.length === expected.length && expected.every((code) => codes.includes(code));
    const validate = (current: P04Target): void => {
      if (current.scope === 'COMPANY') {
        if (P04_COMPANY_ACTIONS.some((action) => (mode === 'read') === (action.length === 1) && matches(action))) { return; }
      } else if (mode === 'read' ? matches(['pricing.read']) : current.scope === 'CITY' && matches(['pricing.read', 'pricing.manage'])) {
        return;
      }
      throw new BadRequestException();
    };
    validate(target);
    return this.transaction(mode, async (client) => {
      const locked = await this.lockedPrincipal(client, proof);
      const { principal } = locked;
      if (principal.kind !== 'staff-web' || principal.role === 'TECHNICIAN') { throw new AuthorizationError('FORBIDDEN'); }
      const authorizeTargets = async (targets: readonly P04Target[]): Promise<readonly string[] | null> => {
        await this.assertProofCurrent(client, locked, false);
        const view = await this.policy(client, principal, true);
        const grants = codes.map((code) => view.p04Permissions?.find((grant) => grant.code === code));
        if (grants.some((grant) => !grant)) { throw new AuthorizationError('FORBIDDEN'); }
        const cityIds = grants.some((grant) => grant?.scope === 'CITY') ? await activeAdminCityIds(client, principal.staffId) : null;
        for (const current of targets) {
          if (current.scope === 'COMPANY' && cityIds !== null) { throw new AuthorizationError('FORBIDDEN'); }
          if (current.scope === 'CITY' && ((cityIds !== null && !cityIds.includes(current.cityId)) ||
            (await client.query('SELECT id FROM foundation.service_cities WHERE id=$1', [current.cityId])).rowCount !== 1)) {
            throw new NotFoundException();
          }
        }
        // Keep the time-sensitive session predicate the last statement in the proof.
        await this.assertProofCurrent(client, locked, false);
        return cityIds;
      };
      const cityIds = await authorizeTargets([target]);
      const checked = new Map([[JSON.stringify(target), target]]);
      const recheck = async (otherTarget = target): Promise<void> => {
        const current = this.p04Target(otherTarget);
        // Receipt targets can change the city, but cannot convert a scoped command
        // into a company or discovery operation (or vice versa).
        if (current.scope !== target.scope) { throw new NotFoundException(); }
        checked.set(JSON.stringify(current), current);
        await authorizeTargets([...checked.values()]);
      };
      await client.query('SAVEPOINT p04_authorized_callback');
      let result: T;
      try {
        result = await callback(Object.freeze({ client, staffId: principal.staffId, target, cityIds, recheck }));
      } catch (error) {
        // A raw SQL failure can abort the transaction; restore the pre-callback state
        // first so we can do the live, locked proof before exposing its status.
        await client.query('ROLLBACK TO SAVEPOINT p04_authorized_callback');
        await authorizeTargets([...checked.values()]);
        throw error;
      }
      await authorizeTargets([...checked.values()]);
      return result;
    }, mode === 'write' && 'P04');
  }

  /** P05 staff commands. The policy lock is deliberately the *shared* one, exactly as
   * P04 uses it for its domain writes: P05 domain writers are serialized by their own
   * request/anchor/geography locks, a shared policy lock cannot invert against a
   * role/revocation writer, and a revocation still wins before every later command
   * because its exclusive lock waits for running commands and is visible to the next
   * one. `required` is the exact command set; `requests.read` is added here so no caller
   * can forget it, and the union is never widened to another target. The callback
   * resolves the persisted target under its own locks and calls `authorizeCity`, which
   * turns a wrong city and a missing target into the same 404 and a missing command
   * grant into a 403 only *after* that target exists. The proof is re-read after the
   * callback, before COMMIT; a domain write gets its own unknown-COMMIT signal. */
  async withP05<T>(proof: SessionProof, required: readonly P05Capability[], callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  async withP05<Prepared, Result>(proof: SessionProof, required: readonly P05Capability[],
    prepare: (ctx: P05Context) => Promise<Prepared>, decide: (prepared: Prepared, clock: Date) => Result,
    receipt?: 'write'): Promise<Result>;
  async withP05<Prepared, Result = Prepared>(proof: SessionProof, required: readonly P05Capability[],
    callback: (ctx: P05Context) => Promise<Prepared>, decide?: (prepared: Prepared, clock: Date) => Result,
    receipt?: 'write'): Promise<Prepared | Result> {
    const codes = [...required];
    if (!codes.length || codes.some((code) => !isP05Capability(code))) { throw new BadRequestException(); }
    const needed = Object.freeze([...new Set<P05Capability>(['requests.read', ...codes])]);
    const write = receipt === 'write' || codes.some((code) => code !== 'requests.read');
    return this.transaction('read', async (client) => {
      const locked = await this.lockedPrincipal(client, proof);
      const { principal } = locked;
      if (principal.kind !== 'staff-web' || principal.role === 'TECHNICIAN') { throw new AuthorizationError('FORBIDDEN'); }
      const authorizeTargets = async (targets: readonly string[], sampleDecisionClock = false) => {
        const view = await this.policy(client, principal);
        const p05Permissions = await effectiveP05Grants(client, principal, view.role);
        const grants = needed.map((code) => p05Permissions.find((grant) => grant.code === code));
        if (grants.some((grant) => !grant)) { throw new AuthorizationError('FORBIDDEN'); }
        const cityIds = grants.some((grant) => grant?.scope === 'CITY') ? await activeAdminCityIds(client, principal.staffId) : null;
        for (const cityId of targets) {
          // A city outside the trusted assignment is indistinguishable from a missing one.
          if (cityIds !== null && !cityIds.includes(cityId)) { throw new NotFoundException(); }
          if ((await client.query('SELECT id FROM foundation.service_cities WHERE id=$1', [cityId])).rowCount !== 1) {
            throw new NotFoundException();
          }
        }
        // Keep the time-sensitive session predicate the last statement in the proof.
        const clock = await this.assertProofCurrent(client, locked, false, sampleDecisionClock);
        return { cityIds, role: view.role, clock, grants: p05Permissions };
      };
      const checked: string[] = [];
      const authorizeCity = async (cityId: string): Promise<void> => {
        if (typeof cityId !== 'string' || !UUID.test(cityId)) { throw new BadRequestException(); }
        const city = cityId.toLowerCase();
        checked.push(city);
        await authorizeTargets([city]);
      };
      const recheck = async (): Promise<Date> => {
        const { clock } = await authorizeTargets([...checked], true);
        if (!clock) { throw new AuthorizationError('FAILED'); }
        return clock;
      };
      const initial = await authorizeTargets([]);
      const hasCityGrant = async (code: P05Capability, cityId: string): Promise<boolean> => {
        const grant = initial.grants.find(candidate => candidate.code === code);
        return checked.includes(cityId) && (grant?.scope === 'GLOBAL'
          || (grant?.scope === 'CITY' && (initial.cityIds ?? await activeAdminCityIds(client, principal.staffId)).includes(cityId)));
      };
      const result = await callback(Object.freeze({ client, staffId: principal.staffId, sessionId: locked.sessionId,
        role: initial.role, cityIds: initial.cityIds, authorizeCity, hasCityGrant, recheck }));
      // A command that never named its target has no authority over any row: fail closed
      // before COMMIT rather than after an effect.
      if (!checked.length) { throw new InternalServerErrorException(); }
      const { clock } = await authorizeTargets([...checked], decide !== undefined);
      // No IO after this common SQL clock. The isolated domain can choose a
      // restricted representation or roll back a write whose basis has expired.
      if (decide) {
        if (!clock) { throw new AuthorizationError('FAILED'); }
        return decide(result, clock);
      }
      return result;
    }, write && 'P05');
  }

  /**
   * §1 · the CLEAN read path of the preliminary queue (D72).
   *
   * `withP05` always adds `requests.read` and treats every other code as a write; the
   * queue needs neither: it is opened by `requests.preliminary.read` ALONE, and the
   * contract says explicitly that `requests.read` is not required and must not be
   * silently demanded. This path therefore:
   *   * requires the exact listed codes and adds nothing;
   *   * opens the transaction in `read` policy mode and takes no receipt;
   *   * hands the callback a READ-ONLY statement guard, so a write cannot be issued on
   *     this path at all (see `readOnlyClient` for why the physical flag is not used);
   *   * still verifies the live session and the target city, and still re-reads the
   *     proof before COMMIT, so it is not a weaker authorization — only a narrower one.
   */
  async withP05Read<T>(proof: SessionProof, required: readonly P05Capability[],
    callback: (ctx: P05Context) => Promise<T>): Promise<T> {
    const codes = [...required];
    if (!codes.length || codes.some((code) => !isP05Capability(code))) { throw new BadRequestException(); }
    const needed = Object.freeze([...new Set<P05Capability>(codes)]);
    return this.transaction('read', async (client) => {
      const locked = await this.lockedPrincipal(client, proof);
      const { principal } = locked;
      if (principal.kind !== 'staff-web' || principal.role === 'TECHNICIAN') { throw new AuthorizationError('FORBIDDEN'); }
      const authorizeTargets = async (targets: readonly string[], sampleDecisionClock = false) => {
        const view = await this.policy(client, principal);
        const p05Permissions = await effectiveP05Grants(client, principal, view.role);
        const grants = needed.map((code) => p05Permissions.find((grant) => grant.code === code));
        if (grants.some((grant) => !grant)) { throw new AuthorizationError('FORBIDDEN'); }
        const cityIds = grants.some((grant) => grant?.scope === 'CITY')
          ? await activeAdminCityIds(client, principal.staffId) : null;
        for (const cityId of targets) {
          if (cityIds !== null && !cityIds.includes(cityId)) { throw new NotFoundException(); }
          if ((await client.query('SELECT id FROM foundation.service_cities WHERE id=$1', [cityId])).rowCount !== 1) {
            throw new NotFoundException();
          }
        }
        const clock = await this.assertProofCurrent(client, locked, false, sampleDecisionClock);
        return { cityIds, role: view.role, clock, grants: p05Permissions };
      };
      const checked: string[] = [];
      const authorizeCity = async (cityId: string): Promise<void> => {
        if (typeof cityId !== 'string' || !UUID.test(cityId)) { throw new BadRequestException(); }
        const city = cityId.toLowerCase();
        checked.push(city);
        await authorizeTargets([city]);
      };
      const recheck = async (): Promise<Date> => {
        const { clock } = await authorizeTargets([...checked], true);
        if (!clock) { throw new AuthorizationError('FAILED'); }
        return clock;
      };
      const initial = await authorizeTargets([]);
      const hasCityGrant = async (code: P05Capability, cityId: string): Promise<boolean> => {
        const grant = initial.grants.find((candidate) => candidate.code === code);
        return checked.includes(cityId) && (grant?.scope === 'GLOBAL'
          || (grant?.scope === 'CITY'
            && (initial.cityIds ?? await activeAdminCityIds(client, principal.staffId)).includes(cityId)));
      };
      const result = await callback(Object.freeze({ client: readOnlyClient(client), staffId: principal.staffId,
        sessionId: locked.sessionId, role: initial.role, cityIds: initial.cityIds, authorizeCity,
        hasCityGrant, recheck }));
      if (!checked.length) { throw new InternalServerErrorException(); }
      const { clock } = await authorizeTargets([...checked], true);
      if (!clock) { throw new AuthorizationError('FAILED'); }
      return result;
    });
  }

  /**
   * §1 · the NARROW service path of `MatchPreliminary` (O3).
   *
   * Matching by code both WRITES a disclosure audit row and SPENDS a quota attempt, so
   * it is not a read; but it changes no request aggregate, so a command receipt would
   * be a lie. This path is the third one the contract names: the exact code set, no
   * receipt (`receiptTarget: 'NONE'`), and only the service writes the caller is
   * allowed to perform — the throttle bucket and the match attempt row. The transaction
   * uses a `'read'` policy lock for the staff role/principal snapshot.
   *
   * The callback receives the transaction through a statement guard rather than as a
   * raw `PoolClient`: every write must name one of `P05_SCOPED_WRITE_TABLES`, so the
   * closed set is enforced and not merely documented, and no other driver member
   * (`release`, a COPY stream) is reachable from inside the transaction.
   */
  async withP05ScopedCommand<T>(proof: SessionProof, required: readonly P05Capability[],
    receiptTarget: P05ReceiptTarget, callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  async withP05ScopedCommand<T>(proof: SessionProof, required: readonly P05Capability[],
    callback: (ctx: P05Context) => Promise<T>): Promise<T>;
  async withP05ScopedCommand<T>(proof: SessionProof, required: readonly P05Capability[],
    targetOrCallback: P05ReceiptTarget | ((ctx: P05Context) => Promise<T>),
    maybeCallback?: (ctx: P05Context) => Promise<T>): Promise<T> {
    const callback = typeof targetOrCallback === 'function' ? targetOrCallback : maybeCallback;
    // A scoped command writes no receipt: any other target would describe an effect that
    // never happens, and the legacy shape can only mean "no receipt".
    const receiptTarget = typeof targetOrCallback === 'function' ? 'NONE' : targetOrCallback;
    if (!callback || receiptTarget !== 'NONE') { throw new BadRequestException(); }
    const codes = [...required];
    if (!codes.length || codes.some((code) => !isP05Capability(code))) { throw new BadRequestException(); }
    const needed = Object.freeze([...new Set<P05Capability>(codes)]);
    return this.transaction('read', async (client) => {
      const locked = await this.lockedPrincipal(client, proof);
      const { principal } = locked;
      if (principal.kind !== 'staff-web' || principal.role === 'TECHNICIAN') { throw new AuthorizationError('FORBIDDEN'); }
      const authorizeTargets = async (targets: readonly string[], sampleDecisionClock = false) => {
        const view = await this.policy(client, principal);
        const p05Permissions = await effectiveP05Grants(client, principal, view.role);
        const grants = needed.map((code) => p05Permissions.find((grant) => grant.code === code));
        if (grants.some((grant) => !grant)) { throw new AuthorizationError('FORBIDDEN'); }
        const cityIds = grants.some((grant) => grant?.scope === 'CITY')
          ? await activeAdminCityIds(client, principal.staffId) : null;
        for (const cityId of targets) {
          if (cityIds !== null && !cityIds.includes(cityId)) { throw new NotFoundException(); }
          if ((await client.query('SELECT id FROM foundation.service_cities WHERE id=$1', [cityId])).rowCount !== 1) {
            throw new NotFoundException();
          }
        }
        const clock = await this.assertProofCurrent(client, locked, false, sampleDecisionClock);
        return { cityIds, role: view.role, clock, grants: p05Permissions };
      };
      const checked: string[] = [];
      const authorizeCity = async (cityId: string): Promise<void> => {
        if (typeof cityId !== 'string' || !UUID.test(cityId)) { throw new BadRequestException(); }
        const city = cityId.toLowerCase();
        checked.push(city);
        await authorizeTargets([city]);
      };
      const recheck = async (): Promise<Date> => {
        const { clock } = await authorizeTargets([...checked], true);
        if (!clock) { throw new AuthorizationError('FAILED'); }
        return clock;
      };
      const initial = await authorizeTargets([]);
      const hasCityGrant = async (code: P05Capability, cityId: string): Promise<boolean> => {
        const grant = initial.grants.find((candidate) => candidate.code === code);
        return checked.includes(cityId) && (grant?.scope === 'GLOBAL'
          || (grant?.scope === 'CITY'
            && (initial.cityIds ?? await activeAdminCityIds(client, principal.staffId)).includes(cityId)));
      };
      const result = await callback(Object.freeze({ client: scopedServiceClient(client), staffId: principal.staffId,
        sessionId: locked.sessionId, role: initial.role, cityIds: initial.cityIds, authorizeCity,
        hasCityGrant, recheck }));
      if (!checked.length) { throw new InternalServerErrorException(); }
      const { clock } = await authorizeTargets([...checked], true);
      if (!clock) { throw new AuthorizationError('FAILED'); }
      return result;
    }, 'P05');
  }

  /**
   * §1 · the ordinary command path with an EXPLICIT receipt target.
   *
   * `withP05` hard-codes `requests.read` and writes a per-REQUEST receipt. Two 03b
   * commands need neither: `CancelPreliminary` changes an OPEN draft that has no
   * `request_id` at all, so its receipt is AGGREGATE (the caller writes it into
   * `intake_call_operations`), and `ListPreliminary` is a read. The command path keeps
   * every other property of `withP05` — exact codes, live session, city check, proof
   * re-read and the unknown-COMMIT signal — and only names where the receipt goes.
   *
   * `receiptTarget` is therefore a required argument of the contract: `'REQUEST'` for the
   * conversion (the receipt hangs on the created request) and `'AGGREGATE'` for the
   * cancellation (the journal row is all there is). `'NONE'` is refused — a command that
   * changes an aggregate without a receipt would be an unauditable write.
   */
  async withP05Command<T>(proof: SessionProof, required: readonly P05Capability[], receiptTarget: P05ReceiptTarget,
    callback: (ctx: P05Context) => Promise<T>): Promise<T> {
    // A command writes an aggregate, so it always owes a receipt somewhere.
    if (receiptTarget !== 'REQUEST' && receiptTarget !== 'AGGREGATE') { throw new BadRequestException(); }
    const codes = [...required];
    if (!codes.length || codes.some((code) => !isP05Capability(code))) { throw new BadRequestException(); }
    const needed = Object.freeze([...new Set<P05Capability>(codes)]);
    return this.transaction('read', async (client) => {
      const locked = await this.lockedPrincipal(client, proof);
      const { principal } = locked;
      if (principal.kind !== 'staff-web' || principal.role === 'TECHNICIAN') { throw new AuthorizationError('FORBIDDEN'); }
      const authorizeTargets = async (targets: readonly string[], sampleDecisionClock = false) => {
        const view = await this.policy(client, principal);
        const p05Permissions = await effectiveP05Grants(client, principal, view.role);
        const grants = needed.map((code) => p05Permissions.find((grant) => grant.code === code));
        if (grants.some((grant) => !grant)) { throw new AuthorizationError('FORBIDDEN'); }
        const cityIds = grants.some((grant) => grant?.scope === 'CITY')
          ? await activeAdminCityIds(client, principal.staffId) : null;
        for (const cityId of targets) {
          if (cityIds !== null && !cityIds.includes(cityId)) { throw new NotFoundException(); }
          if ((await client.query('SELECT id FROM foundation.service_cities WHERE id=$1', [cityId])).rowCount !== 1) {
            throw new NotFoundException();
          }
        }
        const clock = await this.assertProofCurrent(client, locked, false, sampleDecisionClock);
        return { cityIds, role: view.role, clock, grants: p05Permissions };
      };
      const checked: string[] = [];
      const authorizeCity = async (cityId: string): Promise<void> => {
        if (typeof cityId !== 'string' || !UUID.test(cityId)) { throw new BadRequestException(); }
        const city = cityId.toLowerCase();
        checked.push(city);
        await authorizeTargets([city]);
      };
      const recheck = async (): Promise<Date> => {
        const { clock } = await authorizeTargets([...checked], true);
        if (!clock) { throw new AuthorizationError('FAILED'); }
        return clock;
      };
      const initial = await authorizeTargets([]);
      const hasCityGrant = async (code: P05Capability, cityId: string): Promise<boolean> => {
        const grant = initial.grants.find((candidate) => candidate.code === code);
        return checked.includes(cityId) && (grant?.scope === 'GLOBAL'
          || (grant?.scope === 'CITY'
            && (initial.cityIds ?? await activeAdminCityIds(client, principal.staffId)).includes(cityId)));
      };
      const result = await callback(Object.freeze({ client, staffId: principal.staffId,
        sessionId: locked.sessionId, role: initial.role, cityIds: initial.cityIds, authorizeCity,
        hasCityGrant, recheck }));
      if (!checked.length) { throw new InternalServerErrorException(); }
      await authorizeTargets([...checked], true);
      return result;
    }, 'P05');
  }

  private p04Target(value: unknown): P04Target {
    if (value && typeof value === 'object' && 'scope' in value) {
      if (value.scope === 'CITY' && Object.keys(value).length === 2
        && 'cityId' in value && typeof value.cityId === 'string' && UUID.test(value.cityId)) {
        return Object.freeze({ scope: 'CITY', cityId: value.cityId.toLowerCase() });
      }
      if ((value.scope === 'COMPANY' || value.scope === 'DISCOVERY') && Object.keys(value).length === 1) {
        return Object.freeze({ scope: value.scope });
      }
    }
    throw new BadRequestException();
  }

  private p03Target(value: unknown): P03Target {
    if (value && typeof value === 'object' && 'scope' in value) {
      if (value.scope === 'COMPANY' && (!('cityId' in value) || value.cityId === undefined)) { return Object.freeze({ scope: 'COMPANY' }); }
      if (value.scope === 'CITY' && 'cityId' in value && typeof value.cityId === 'string' && UUID.test(value.cityId)) {
        return Object.freeze({ scope: 'CITY', cityId: value.cityId.toLowerCase() });
      }
    }
    throw new BadRequestException();
  }

  /** Separate narrow operation for the two domain city pickers; this never confers
   * geography authority or allows an unscoped content/callback data query. */
  async withP03Discovery<T>(proof: SessionProof, domain: P03DiscoveryDomain,
    callback: (ctx: P03PolicyContext, cityIds: readonly string[] | null) => Promise<T>): Promise<T> {
    const codes = { content: 'content.read', callback_interval: P03_REFERENCE_TYPES.callback_interval.read } as const;
    if (!Object.hasOwn(codes, domain)) { throw new BadRequestException(); }
    const code = codes[domain];
    return this.withProof('read', proof, async (client, principal) => {
      const ctx = await this.p03Policy(client, principal);
      const grant = ctx.p03Permissions.find((item) => item.code === code);
      if (!grant) { throw new AuthorizationError('FORBIDDEN'); }
      return callback(ctx, grant.scope === 'GLOBAL' ? null : await activeAdminCityIds(client, principal.staffId));
    });
  }

  /** Single central authority for every geography route and command. The raw session
   * proof is verified on this transaction only, after the policy lock and before any
   * command reads or writes. There is no `@RequireCapability` preflight for geography:
   * the callback receives the trusted city scope and must use it in its own SQL. */
  async withGeography<T>(proof: SessionProof, mode: 'read' | 'write', action: GeoAction, cityId: string | null,
    command: (ctx: GeoContext) => Promise<T>): Promise<T> {
    if (!isGeoAction(action)) { throw new BadRequestException(); }
    if (cityId !== null && !UUID.test(cityId)) { throw new BadRequestException(); }
    const target = cityId === null ? null : cityId.toLowerCase();
    return this.withProof(mode, proof, async (client, principal) => {
      const view = await this.policy(client, principal, action === 'geography.admin.assign' && mode === 'write');
      const grants = view.geoPermissions;
      if (action === 'geography.self.read') {
        // SELF summary is a verified Telegram master reading only its own row. A CRM
        // session and every other channel can never reach it; TG can never become admin.
        if (principal.kind !== 'staff-telegram' || target !== null) { throw new AuthorizationError('FORBIDDEN'); }
        if (!view.permissions.includes('staff.self.read')) { throw new AuthorizationError('FORBIDDEN'); }
        return command({ ...view, client, principal, cityIds: [] });
      }
      if (principal.kind === 'staff-telegram') { throw new AuthorizationError('FORBIDDEN'); }
      const admin = isSystemAdmin(view.role);
      if (action === 'geography.admin.assign') {
        // Delegating administrative cities is never a manager operation, cannot be
        // self-derived from staff.geography.*, and needs a GLOBAL geography.manage grant.
        // The target city is a nested path id, so it may be present; the callback proves
        // that the city exists and that the target is not the caller itself.
        if (!admin || !view.permissions.includes('staff.role.assign')
          || !grants.some((g) => g.code === 'geography.manage' && g.scope === 'GLOBAL')) {
          throw new AuthorizationError('FORBIDDEN');
        }
        const p03Permissions = await effectiveP03Grants(client, principal, view.role);
        return command({ ...view, p03Permissions, client, principal, cityIds: null });
      }
      if (action === 'geography.bootstrap.revoke') {
        // Technical action, not a catalog permission: revoking one bootstrap exception is
        // available only to the live CRM SYSTEM ADMIN that manages role permissions, and
        // only as a global operation. The callback still proves the target assignment and
        // that the actor holds the specific GLOBAL code; after a handover/demotion the
        // exception is already ineffective, so this only records the explicit removal.
        if (mode !== 'write' || !admin || !view.permissions.includes('roles.permissions.manage')
          || target !== null) {
          throw new AuthorizationError('FORBIDDEN');
        }
        return command({ ...view, client, principal, cityIds: null });
      }
      const grant = grants.find((g) => g.code === action);
      if (!grant) { throw new AuthorizationError('FORBIDDEN'); }
      const unrestricted = admin && grant.scope === 'GLOBAL';
      const cityIds = unrestricted ? null : await activeAdminCityIds(client, principal.staffId);
      if (target !== null) {
        // A city outside the trusted assignment is indistinguishable from a missing one.
        if (cityIds !== null && !cityIds.includes(target)) { throw new NotFoundException(); }
      } else if (mode === 'write' && cityIds !== null) {
        // A global command may only run for an unrestricted SYSTEM ADMIN; a list read
        // with cityId=null is authorized above and filtered by cityIds in the callback.
        throw new AuthorizationError('FORBIDDEN');
      }
      if (mode === 'write' && !admin) {
        // The matrix is explicit: a manager writes geography only with the independent
        // matching read grant, in a city from the trusted assignment checked above.
        const paired = WRITE_READ_PAIR[action];
        if (paired && !grants.some((g) => g.code === paired)) { throw new AuthorizationError('FORBIDDEN'); }
      }
      return command({ ...view, client, principal, cityIds });
    });
  }
}
