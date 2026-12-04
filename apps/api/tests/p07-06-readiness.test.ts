/**
 * P07-06a · Readiness evaluation `evaluateReadiness` (docs/P07-06-CONTRACT.md §4.3, §8 `p07-06-readiness`).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  CHANNEL_CHECK_KINDS, ChannelEvidenceServicePorts, evaluateReadiness,
} from '../src/channels/admin/index.js';
import type { ChannelCheckerPrincipal, ChannelEnvironment, ChannelRecorderPrincipal } from '../src/channels/admin/index.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CHECKER: ChannelCheckerPrincipal = { kind: 'SCHEDULED_CHECKER', identity: 'readiness-checker' };
const RECORDER: ChannelRecorderPrincipal = { kind: 'RECORDER', identity: 'readiness-recorder' };
const DIGEST_64 = 'c'.repeat(64);
const CHECKSUM_64 = 'd'.repeat(64);

async function seedFullReadyConnection(
  fixture: P07Fixture,
  ports: ChannelEvidenceServicePorts,
  environment: ChannelEnvironment,
  protocolRef = 'tg-v1',
  credKey = 'k1',
) {
  const connId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
      VALUES ($1, 'TG', $2, $3, 'ACTIVE')`, [connId, `ext-${connId.slice(0, 8)}`, environment]);
    await client.query(`INSERT INTO foundation.channel_connection_controls (connection_id, current_revision, maintenance, row_version, updated_by)
      VALUES ($1, NULL, false, 1, $2)`, [connId, fixture.staffId]);
    await client.query(`INSERT INTO foundation.channel_connection_revisions
      (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
      VALUES ($1, $2, 1, $3, $4, 'vault://tg/k1', $5, 'init', $6)`,
    [randomUUID(), connId, credKey, protocolRef, DIGEST_64, fixture.staffId]);
    await client.query(`UPDATE foundation.channel_connection_controls SET current_revision = 1, row_version = 2 WHERE connection_id = $1`, [connId]);
  });

  const now = Date.now();
  const checkRunIds: string[] = [];
  await fixture.asRuntime(async (client) => {
    for (const kind of CHANNEL_CHECK_KINDS) {
      const id = randomUUID();
      checkRunIds.push(id);
      await client.query(`INSERT INTO foundation.channel_check_runs
        (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, requested_by, correlation_id, state, due_at)
        VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, 'PENDING', clock_timestamp())`,
      [id, connId, environment, kind, credKey, protocolRef, fixture.staffId, randomUUID()]);
    }
  });
  for (const [i, kind] of CHANNEL_CHECK_KINDS.entries()) {
    const runId = checkRunIds[i] ?? '';
    await ports.claimChannelCheckRun(CHECKER, { runId });
    await ports.recordChannelReadinessCheck(CHECKER, {
      runId, kind, result: 'PASS',
      checkedAt: new Date(now - 60_000).toISOString(), evidenceRef: randomUUID(), algorithmVersion: 'v1',
    });
  }

  let bindingId = '';
  await fixture.asRuntime(async (client) => {
    for (const cap of ['SERVICE', 'INTERACTIVE', 'BINDING'] as const) {
      const id = randomUUID();
      if (cap === 'BINDING') { bindingId = id; }
      await client.query(`INSERT INTO foundation.channel_capability_evidence
        (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref, source_checksum,
         status, effective_from, valid_until, reviewer_staff_id, reason)
        VALUES ($1, $2, $3, 'TG', 'REQUEST_CONFIRMATION', $4, $5, 'REVIEWED_SOURCE', 'doc', $6, 'VERIFIED',
          $7::timestamptz, $7::timestamptz + interval '365 days', $8, 'ok')`,
      [id, connId, environment, cap, protocolRef, CHECKSUM_64, new Date(now - 60_000).toISOString(), fixture.staffId]);
    }
  });

  const liveRunId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.channel_live_acceptance_runs
      (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref, capability_evidence_id,
       purpose, participant_ref, authorization_ref, requested_by, state)
      VALUES ($1, $2, $3, 1, $4, $5, $6, 'REQUEST_CONFIRMATION', 'p1', 'a1', $7, 'PENDING')`,
    [liveRunId, connId, environment, credKey, protocolRef, bindingId, fixture.staffId]);
  });
  await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: liveRunId });
  await ports.recordLiveAcceptance(RECORDER, {
    runId: liveRunId, reportRef: 'rep-1', reportChecksum: CHECKSUM_64, outcome: 'PASS',
    completedAt: new Date(now + 1000).toISOString(), reviewerStaffId: fixture.staffId,
  });

  return { connId, bindingId, liveRunId };
}

p07DatabaseIntegration('P07-06a readiness evaluation (§4.3)', () => {
  let fixture: P07Fixture;
  let ports: ChannelEvidenceServicePorts;

  beforeAll(async () => {
    fixture = await startP07Database();
    ports = new ChannelEvidenceServicePorts(fixture.runtime);
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  });

  it('evaluates B, C-tech, D, C-live, validUntil min, and isolates SYNTHETIC from LIVE', async () => {
    const { connId } = await seedFullReadyConnection(fixture, ports, 'SYNTHETIC');
    const verdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 5000));
    expect(verdict.ready).toBe(true);
    expect(verdict.code).toBeNull();
    expect(verdict.blockers).toEqual([]);
    expect(verdict.validUntil).not.toBeNull();

    // SYNTHETIC connection/evidence is never ready in LIVE (R)
    const liveVerdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'LIVE', new Date(Date.now() + 5000));
    expect(liveVerdict.ready).toBe(false);
    expect(liveVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');

    // validUntil = min of 5 C-tech, 3 D, 1 C-live (here C-tech is 24h, shortest)
    const validMs = verdict.validUntil?.getTime() ?? 0;
    const diffHours = (validMs - (Date.now() - 60_000)) / 3600_000;
    expect(diffHours).toBeGreaterThan(23.9);
    expect(diffHours).toBeLessThanOrEqual(24.1);

    // Layer B: maintenance -> CHANNEL_MAINTENANCE_CONFLICT
    await fixture.asRuntime(c => c.query(`UPDATE foundation.channel_connection_controls SET maintenance = true, maintenance_reason = 'm', row_version = row_version + 1 WHERE connection_id = $1`, [connId]));
    const maintVerdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 5000));
    expect(maintVerdict.ready).toBe(false);
    expect(maintVerdict.code).toBe('CHANNEL_MAINTENANCE_CONFLICT');
    await fixture.asRuntime(c => c.query(`UPDATE foundation.channel_connection_controls SET maintenance = false, maintenance_reason = NULL, row_version = row_version + 1 WHERE connection_id = $1`, [connId]));

    // Expiration: now > C-tech valid_until (25h later) -> CHANNEL_EVIDENCE_MISSING
    const expiredVerdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 25 * 3600_000));
    expect(expiredVerdict.ready).toBe(false);
    expect(expiredVerdict.layers.cTech).toBe(false);
    expect(expiredVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');
  });

  it('handles FAIL/DENIED overrides, revocations, STALE on key/protocol change, and STALE > MISSING priority', async () => {
    const { connId } = await seedFullReadyConnection(fixture, ports, 'SYNTHETIC', 'tg-v1', 'k1');

    // Newer DENIED overrides older VERIFIED in layer D
    await fixture.asRuntime(c => c.query(`INSERT INTO foundation.channel_capability_evidence
      (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref, source_checksum,
       status, effective_from, valid_until, reviewer_staff_id, reason)
      VALUES ($1, $2, 'SYNTHETIC', 'TG', 'REQUEST_CONFIRMATION', 'SERVICE', 'tg-v1', 'REVIEWED_SOURCE', 'doc-deny', $3, 'DENIED',
        clock_timestamp(), clock_timestamp() + interval '365 days', $4, 'denied')`,
    [randomUUID(), connId, CHECKSUM_64, fixture.staffId]));
    const deniedVerdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 60_000));
    expect(deniedVerdict.ready).toBe(false);
    expect(deniedVerdict.layers.d).toBe(false);
    expect(deniedVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');

    // Restore VERIFIED for SERVICE
    await fixture.asRuntime(c => c.query(`INSERT INTO foundation.channel_capability_evidence
      (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref, source_checksum,
       status, effective_from, valid_until, reviewer_staff_id, reason)
      VALUES ($1, $2, 'SYNTHETIC', 'TG', 'REQUEST_CONFIRMATION', 'SERVICE', 'tg-v1', 'REVIEWED_SOURCE', 'doc-ok2', $3, 'VERIFIED',
        clock_timestamp() + interval '1 second', clock_timestamp() + interval '365 days', $4, 'restored')`,
    [randomUUID(), connId, CHECKSUM_64, fixture.staffId]));
    expect((await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 60_000))).ready).toBe(true);

    // Newer FAIL in C-tech overrides prior PASS
    const failRunId = randomUUID();
    await fixture.asRuntime(c => c.query(`INSERT INTO foundation.channel_check_runs
      (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, requested_by, correlation_id, state, due_at)
      VALUES ($1, $2, 'SYNTHETIC', 'TLS', 1, 'k1', 'tg-v1', $3, $4, 'PENDING', clock_timestamp())`,
    [failRunId, connId, fixture.staffId, randomUUID()]));
    await ports.claimChannelCheckRun(CHECKER, { runId: failRunId });
    await ports.recordChannelReadinessCheck(CHECKER, {
      runId: failRunId, kind: 'TLS', result: 'FAIL', checkedAt: new Date(Date.now() + 2000).toISOString(),
      evidenceRef: randomUUID(), algorithmVersion: 'v1', reasonCode: 'TLS_EXPIRED',
    });
    const failVerdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 60_000));
    expect(failVerdict.ready).toBe(false);
    expect(failVerdict.layers.cTech).toBe(false);
    expect(failVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');

    // Change credentialKeyVersion AND protocolRef to revision 2 -> STALE takes priority over MISSING
    await fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.channel_connection_revisions
        (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
        VALUES ($1, $2, 2, 'k2', 'tg-v2', 'vault://tg/k2', $3, 'rotate', $4)`,
      [randomUUID(), connId, DIGEST_64, fixture.staffId]);
      await client.query(`UPDATE foundation.channel_connection_controls SET current_revision = 2, row_version = 3 WHERE connection_id = $1`, [connId]);
    });
    const staleVerdict = await evaluateReadiness(fixture.runtime, { connectionId: connId }, 'SYNTHETIC', new Date(Date.now() + 60_000));
    expect(staleVerdict.ready).toBe(false);
    expect(staleVerdict.code).toBe('CHANNEL_EVIDENCE_STALE');
    expect(staleVerdict.blockers.some(b => b.layer === 'C-tech' && b.code === 'CHANNEL_EVIDENCE_STALE')).toBe(true);
    expect(staleVerdict.blockers.some(b => b.layer === 'D' && b.code === 'CHANNEL_EVIDENCE_STALE')).toBe(true);
    expect(staleVerdict.blockers.some(b => b.layer === 'C-live' && b.code === 'CHANNEL_EVIDENCE_STALE')).toBe(true);
  });

  it('marks readiness missing on revoked D, revoked C-live, and FAIL after PASS in C-live', async () => {
    // 1. Revoked D
    const revokedD = await seedFullReadyConnection(fixture, ports, 'SYNTHETIC', 'tg-v1', 'k1');
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_capability_evidence
           (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref,
            source_checksum, status, effective_from, valid_until, reviewer_staff_id, reason, supersedes_id)
         SELECT $1, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref,
                source_checksum, 'REVOKED', effective_from, valid_until, $2, 'revoked d', id
           FROM foundation.channel_capability_evidence
          WHERE connection_id = $3 AND capability = 'SERVICE' AND supersedes_id IS NULL
          LIMIT 1`,
        [randomUUID(), fixture.staffId, revokedD.connId],
      );
    });
    const dVerdict = await evaluateReadiness(fixture.runtime, { connectionId: revokedD.connId }, 'SYNTHETIC', new Date(Date.now() + 5000));
    expect(dVerdict.ready).toBe(false);
    expect(dVerdict.layers.d).toBe(false);
    expect(dVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');
    expect(dVerdict.blockers.some(b => b.layer === 'D' && b.code === 'CHANNEL_EVIDENCE_MISSING')).toBe(true);

    // 2. Revoked C-live
    const revokedLive = await seedFullReadyConnection(fixture, ports, 'SYNTHETIC', 'tg-v1', 'k1');
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_live_acceptances
           (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version,
            protocol_ref, capability_evidence_id, report_ref, report_checksum, completed_at, valid_until,
            reviewer_staff_id, revokes_id, revoke_reason)
         SELECT $1, run_id, connection_id, environment, 'REVOKED', configuration_revision, credential_key_version,
                protocol_ref, capability_evidence_id, report_ref, report_checksum, completed_at, valid_until,
                $2, id, 'MANUAL'
           FROM foundation.channel_live_acceptances
          WHERE run_id = $3 AND status = 'PASS'`,
        [randomUUID(), fixture.staffId, revokedLive.liveRunId],
      );
    });
    const liveRevVerdict = await evaluateReadiness(fixture.runtime, { connectionId: revokedLive.connId }, 'SYNTHETIC', new Date(Date.now() + 5000));
    expect(liveRevVerdict.ready).toBe(false);
    expect(liveRevVerdict.layers.cLive).toBe(false);
    expect(liveRevVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');
    expect(liveRevVerdict.blockers.some(b => b.layer === 'C-live' && b.code === 'CHANNEL_EVIDENCE_MISSING')).toBe(true);

    // 3. FAIL after PASS in C-live overrides prior PASS
    const failLive = await seedFullReadyConnection(fixture, ports, 'SYNTHETIC', 'tg-v1', 'k1');
    const secondRunId = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_live_acceptance_runs
           (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref,
            capability_evidence_id, purpose, participant_ref, authorization_ref, requested_by, state)
         VALUES ($1, $2, 'SYNTHETIC', 1, 'k1', 'tg-v1', $3, 'REQUEST_CONFIRMATION', 'p2', 'a2', $4, 'PENDING')`,
        [secondRunId, failLive.connId, failLive.bindingId, fixture.staffId],
      );
    });
    await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: secondRunId });
    await ports.recordLiveAcceptance(RECORDER, {
      runId: secondRunId,
      reportRef: 'rep-fail',
      reportChecksum: CHECKSUM_64,
      outcome: 'FAIL',
      completedAt: new Date(Date.now() + 10_000).toISOString(),
      reviewerStaffId: fixture.staffId,
    });
    const liveFailVerdict = await evaluateReadiness(fixture.runtime, { connectionId: failLive.connId }, 'SYNTHETIC', new Date(Date.now() + 20_000));
    expect(liveFailVerdict.ready).toBe(false);
    expect(liveFailVerdict.layers.cLive).toBe(false);
    expect(liveFailVerdict.code).toBe('CHANNEL_EVIDENCE_MISSING');
    expect(liveFailVerdict.blockers.some(b => b.layer === 'C-live' && b.code === 'CHANNEL_EVIDENCE_MISSING')).toBe(true);
  });
});
