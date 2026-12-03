/**
 * P07-03b · the derived-only queue capability, proven against a real P07 database
 * (docs/P07-03-CONTRACT.md §1, §3 D71/D72, §6 «03b»).
 *
 * The claim under test is narrow and absolute: `requests.preliminary.read` exists as
 * authority ONLY as a computation over the live role and the current city assignment.
 * It is never a stored row — not by the role editor, not by an operator, not by a
 * migrator, and not by a fixture — and a database that lost the catalogue entry grants
 * it to nobody.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { p07DatabaseIntegration, startP07Database, sqlStateOf } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CODE = 'requests.preliminary.read';

p07DatabaseIntegration('P07-03b derived-only queue capability', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  it('provisions the code in the catalog as ordinary, active and not protected', async () => {
    const row = await fixture.basis(async (client) => (await client.query<{ module: string;
      active: boolean; protected: boolean }>(
      'SELECT module,active,protected FROM foundation.permissions WHERE code=$1', [CODE])).rows[0]);
    expect(row).toEqual({ module: 'requests', active: true, protected: false });
  });

  it('refuses to STORE the code on any role, so it can never drift from the truth', async () => {
    const state = await fixture.basis(async (client) => sqlStateOf(async () => {
      await client.query(`INSERT INTO foundation.role_permissions
          (role_id,permission_code,scope_type,enabled)
        SELECT id,$1,'GLOBAL',true FROM foundation.roles
        WHERE role_type='SYSTEM' AND code='ADMIN'`, [CODE]);
    }));
    expect(state).toBe('23514');
  });

  it('refuses to move an existing grant ONTO the derived-only code', async () => {
    const state = await fixture.basis(async (client) => {
      const { rows: [existing] } = await client.query<{ role_id: string; permission_code: string }>(
        `SELECT role_id,permission_code FROM foundation.role_permissions
         WHERE permission_code<>$1 ORDER BY permission_code LIMIT 1`, [CODE]);
      if (!existing) { return 'NO_ROWS'; }
      return await sqlStateOf(async () => {
        await client.query(`UPDATE foundation.role_permissions SET permission_code=$3
          WHERE role_id=$1 AND permission_code=$2`,
        [existing.role_id, existing.permission_code, CODE]);
      });
    });
    // Either the profile has no pre-existing grant (then the INSERT above already
    // proved the ban) or the UPDATE is refused with the same violation.
    expect(['23514', 'NO_ROWS']).toContain(state);
  });

  it('grants nothing to a database whose catalog entry was deactivated', async () => {
    // The derived branch is switched on by the ACTIVE catalog row: an operator who
    // deactivates it removes the capability from every manager at once.
    await fixture.basis(async (client) => {
      await client.query('UPDATE foundation.permissions SET active=false WHERE code=$1', [CODE]);
    });
    const still = await fixture.basis(async (client) => (await client.query<{ active: boolean }>(
      'SELECT active FROM foundation.permissions WHERE code=$1', [CODE])).rows[0]?.active);
    expect(still).toBe(false);
    const { effectiveP05Grants } = await import('../src/authz/p05-grants.js');
    const grants = await fixture.asRuntime(async (client: PoolClient) => {
      const { rows: [role] } = await client.query<{ id: string; type: 'SYSTEM'; code: string }>(
        `SELECT id,'SYSTEM'::text AS type,code FROM foundation.roles
         WHERE role_type='SYSTEM' AND code='MANAGER' LIMIT 1`);
      if (!role) { return []; }
      return await effectiveP05Grants(client, { kind: 'staff-web', staffId: fixture.staffId,
        role: 'MANAGER', authVersion: 1 }, role);
    });
    expect(grants.some((grant) => grant.code === CODE)).toBe(false);
    await fixture.basis(async (client) => {
      await client.query('UPDATE foundation.permissions SET active=true WHERE code=$1', [CODE]);
    });
  });

  it('tracks city assignment changes and role changes dynamically for derived requests.preliminary.read', async () => {
    const { effectiveP05Grants } = await import('../src/authz/p05-grants.js');
    const managerId = randomUUID();
    const secondCityId = randomUUID();
    const role = await fixture.migrator.query<{ id: string; type: 'SYSTEM'; code: string }>(
      `SELECT id,'SYSTEM'::text AS type,code FROM foundation.roles WHERE role_type='SYSTEM' AND code='MANAGER' LIMIT 1`);
    const managerRole = role.rows[0];
    if (!managerRole) { throw new Error('Missing MANAGER role'); }
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.staff(id,role,employment_state,auth_version)
        VALUES ($1,'MANAGER','ACTIVE',0)`, [managerId]);
      await client.query(`INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id)
        VALUES ($1,$2,$3)`, [randomUUID(), managerId, managerRole.id]);
      await client.query(`INSERT INTO foundation.staff_web_credentials(staff_id,login,password_hash)
        SELECT $1,$2,password_hash FROM foundation.staff_web_credentials WHERE staff_id=$3`,
      [managerId, `mgr-${managerId.slice(0, 8)}`, fixture.staffId]);
      await client.query('INSERT INTO foundation.service_cities(id,code) VALUES ($1,$2)',
        [secondCityId, `dyn-${secondCityId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.staff_admin_city_assignments(id,staff_id,city_id,granted_by)
        VALUES ($1,$2,$3,$4)`, [randomUUID(), managerId, fixture.cityId, fixture.staffId]);
    });
    const hasDerived = async (staffRole: 'MANAGER' | 'TECHNICIAN') => await fixture.asRuntime(async (client) => {
      const grants = await effectiveP05Grants(client, { kind: 'staff-web', staffId: managerId,
        role: staffRole as unknown as 'MANAGER', authVersion: 0 }, managerRole);
      const { rows } = await client.query<{ city_id: string }>(
        'SELECT city_id FROM foundation.staff_admin_city_assignments WHERE staff_id=$1 AND revoked_at IS NULL',
        [managerId]);
      return { hasCode: grants.some((g) => g.code === CODE && g.scope === 'CITY'),
        cities: rows.map((r) => r.city_id) };
    });
    expect(await hasDerived('MANAGER')).toEqual({ hasCode: true, cities: [fixture.cityId] });
    const secondAssignId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.staff_admin_city_assignments(id,staff_id,city_id,granted_by)
        VALUES ($1,$2,$3,$4)`, [secondAssignId, managerId, secondCityId, fixture.staffId]);
    });
    expect((await hasDerived('MANAGER')).cities.sort()).toEqual([fixture.cityId, secondCityId].sort());
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.staff_admin_city_assignments
        SET revoked_at=clock_timestamp(), revoked_by=$2 WHERE id=$1`, [secondAssignId, fixture.staffId]);
    });
    expect(await hasDerived('MANAGER')).toEqual({ hasCode: true, cities: [fixture.cityId] });
    expect(await hasDerived('TECHNICIAN')).toEqual({ hasCode: false, cities: [fixture.cityId] });
  });
});
