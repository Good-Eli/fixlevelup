import { ForbiddenException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { AccessView, EffectiveRole } from './authorization.service.js';
import {
  HISTORICAL_P05_CAPABILITIES, isDerivedOnlyCapability, isP05Capability,
  P05_MODULE, P05_SCOPE_CONTRACT,
} from './capability.js';
import type { P05Capability, P05Grant, P05Scope } from './capability.js';
import type { Principal } from './principal.js';

type RoleIdentity = Pick<EffectiveRole, 'type' | 'code'>;
const EMPTY: readonly P05Grant[] = Object.freeze([]);

/** Stored scopes a P05 code may legally carry on a target role. The exact SYSTEM
 * ADMIN role may store CITY or GLOBAL; SYSTEM MANAGER and CUSTOM web roles may store
 * CITY only; the technician channel (and every other role) may store none. A CUSTOM
 * role shared with Telegram is masked at grant-projection time, not by name.
 *
 * A DERIVED-ONLY code may store nothing at all, for any role: its authority is the
 * live role plus the current city assignment, so a stored row would be a second,
 * stale source of the same fact (§3, O4). */
export function p05GrantableScopes(code: P05Capability, role: RoleIdentity): readonly P05Scope[] {
  if (isDerivedOnlyCapability(code)) { return []; }
  const scopes: readonly P05Scope[] = P05_SCOPE_CONTRACT[code];
  if (role.type === 'SYSTEM' && role.code === 'ADMIN') { return scopes; }
  if (role.type === 'CUSTOM' || role.code === 'MANAGER') { return scopes.filter((scope) => scope === 'CITY'); }
  return [];
}

/** The only live delegation authority: exact SYSTEM ADMIN with role management and the
 * exact GLOBAL P05 grant. The ordinary release composition never issues or expands P05
 * through the role editor; this predicate exists for the fail-closed checks and for
 * future operator-owned synthetic provisioning, not to open a new runtime source. */
export function holdsGlobalP05(actor: AccessView, code: P05Capability): boolean {
  return actor.role.type === 'SYSTEM' && actor.role.code === 'ADMIN'
    && actor.permissions.includes('roles.permissions.manage')
    && (actor.p05Permissions ?? []).some((grant) => grant.code === code && grant.scope === 'GLOBAL');
}

interface GrantRow { code: string; scope: P05Scope }

/**
 * The STORED P05 grants on the already locked RBAC/policy snapshot.
 *
 * The source rows are the ordinary `foundation.permissions` catalog and the current
 * assignment's enabled `role_permissions`. A row is authority only when the catalog
 * entry is the exact active ordinary code in the fixed `requests` module and the
 * stored scope is allowed for the live role. A drifted, protected, inactive or
 * foreign-module row is ignored rather than repaired, and an absent catalog (any
 * pre-024 profile) simply yields no grants.
 */
async function storedP05Grants(client: PoolClient, principal: Principal,
  role: EffectiveRole): Promise<readonly P05Grant[]> {
  if (principal.kind !== 'staff-web' || (role.type === 'CUSTOM' && principal.role !== 'MANAGER')) { return EMPTY; }
  const result = await client.query<GrantRow>(
    `WITH current_assignment AS (
       SELECT id,role_id FROM foundation.staff_role_assignments
       WHERE staff_id=$1 AND role_id=$2 AND revoked_at IS NULL
     )
     SELECT rp.permission_code AS code,rp.scope_type AS scope
     FROM current_assignment ca
     JOIN foundation.role_permissions rp ON rp.role_id=ca.role_id AND rp.enabled
     JOIN foundation.permissions p ON p.code=rp.permission_code
     WHERE rp.permission_code=ANY($3::text[]) AND p.active AND NOT p.protected AND p.module=$4
     ORDER BY rp.permission_code`,
    [principal.staffId, role.id, HISTORICAL_P05_CAPABILITIES, P05_MODULE]);
  const byCode = new Map<P05Capability, P05Grant>();
  for (const { code, scope } of result.rows) {
    if (!isP05Capability(code) || !p05GrantableScopes(code, role).includes(scope)) { continue; }
    byCode.set(code, Object.freeze({ code, scope }));
  }
  return Object.freeze([...byCode.values()]);
}

/**
 * The DERIVED P05 grants (§3, D71).
 *
 * `requests.preliminary.read` is held automatically by every manager INSIDE the cities
 * they are assigned to. It is therefore computed, never stored: the two facts it
 * rests on — the live MANAGER role and the current, non-revoked city assignment —
 * are read here on the same locked snapshot as everything else, so a revocation takes
 * effect immediately and no grant row can drift from the truth.
 *
 * The derived branch is switched on by the catalog entry being active: a database
 * whose catalogue never provisioned the code yields no derived grant, which is what
 * makes an older profile fail closed rather than silently widen.
 */
async function derivedP05Grants(client: PoolClient, principal: Principal,
  role: EffectiveRole): Promise<readonly P05Grant[]> {
  if (principal.kind !== 'staff-web' || principal.role !== 'MANAGER') { return EMPTY; }
  if (!(role.type === 'SYSTEM' && role.code === 'MANAGER') && role.type !== 'CUSTOM') { return EMPTY; }
  const result = await client.query<{ code: string }>(
    `SELECT p.code FROM foundation.permissions p
     WHERE p.code='requests.preliminary.read' AND p.active AND NOT p.protected AND p.module=$1
     LIMIT 1`, [P05_MODULE]);
  if (result.rowCount !== 1) { return EMPTY; }
  return Object.freeze([Object.freeze({ code: 'requests.preliminary.read', scope: 'CITY' })]);
}

/**
 * Every effective P05 grant: the stored ones plus the derived ones.
 *
 * The two sources are merged HERE, in one function, so no caller can obtain one
 * without the other and no reader can tell which half a code came from.
 */
export async function effectiveP05Grants(client: PoolClient, principal: Principal,
  role: EffectiveRole): Promise<readonly P05Grant[]> {
  const stored = await storedP05Grants(client, principal, role);
  const derived = await derivedP05Grants(client, principal, role);
  if (derived.length === 0) { return stored; }
  const byCode = new Map<P05Capability, P05Grant>();
  for (const grant of [...stored, ...derived]) { byCode.set(grant.code, grant); }
  return Object.freeze([...byCode.values()]);
}

/** Called under the RBAC write lock, only on the path that adds a *new* administrative
 * city to an existing staff member. A live CITY-scoped P05 grant widens with every new
 * admin-city assignment, so the ordinary release composition refuses that indirect
 * expansion before the INSERT; an operator-owned synthetic provisioning path grants the
 * new city explicitly instead. GLOBAL P05 grants are not widened by an assignment.
 *
 * Only the SEVEN historical codes are measured: the derived-only code is not stored,
 * so it cannot widen with an assignment and must not block one. */
export async function requireNoP05CityExpansion(ctx: { readonly client: PoolClient }, targetStaffId: string): Promise<void> {
  const result = await ctx.client.query(
    `SELECT 1 FROM foundation.staff s
     JOIN foundation.staff_role_assignments a ON a.staff_id=s.id AND a.revoked_at IS NULL
     JOIN foundation.roles r ON r.id=a.role_id AND r.status='ACTIVE'
     JOIN foundation.role_permissions rp ON rp.role_id=r.id AND rp.enabled AND rp.scope_type='CITY'
     JOIN foundation.permissions p ON p.code=rp.permission_code AND p.active AND NOT p.protected AND p.module=$2
     WHERE s.id=$1 AND p.code=ANY($3::text[]) LIMIT 1`,
    [targetStaffId, P05_MODULE, HISTORICAL_P05_CAPABILITIES]);
  if (result.rowCount !== 0) { throw new ForbiddenException(); }
}
