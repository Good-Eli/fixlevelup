import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { activeReference } from '../src/requests/intake/basis.js';
import { createRequestSession, hashSessionSecret, recordConsentGiven, recordConsentRevoked } from '../src/settings/legal/index.js';
import { p05FixtureMigrations, p07FixtureMigrations, verifyOperatorMigrationHistory } from './auth-db-fixture.js';
import { channelSources, createRequestWithEvent, p07DatabaseIntegration, sqlStateOf, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const FIRST_P07_MIGRATION = '20261201000100_p07_channel_identity';

async function createWebSession(fixture: P07Fixture) {
  const token = randomBytes(32).toString('base64url');
  const { sessionId } = await fixture.asRuntime((client) => createRequestSession(client, {
    secretHash: hashSessionSecret(token), intakeCityId: fixture.cityId,
    intakeCityVersionId: fixture.cityVersionId, expiresAt: new Date(Date.now() + 3_600_000),
  }));
  return { sessionId, token };
}

async function snapshot(fixture: P07Fixture, requestId: string, sessionId: string, sourceId: string) {
  const { rows: [facts] } = await fixture.migrator.query<Record<string, unknown>>(`SELECT
    (SELECT to_jsonb(e) - 'actor_channel_endpoint_id' FROM foundation.request_events e WHERE e.request_id=$1) AS event,
    (SELECT to_jsonb(r) FROM foundation.requests r WHERE r.id=$1) AS request,
    (SELECT to_jsonb(r) FROM foundation.request_command_receipts r WHERE r.request_id=$1) AS receipt,
    (SELECT to_jsonb(a) FROM foundation.audit_logs a JOIN foundation.request_command_receipts r ON r.audit_id=a.id
      WHERE r.request_id=$1) AS audit,
    (SELECT to_jsonb(o) FROM foundation.outbox_events o JOIN foundation.request_command_receipts r ON r.outbox_id=o.id
      WHERE r.request_id=$1) AS outbox,
    (SELECT jsonb_agg(to_jsonb(c) - 'channel_endpoint_id' ORDER BY c.action)
      FROM foundation.consent_records c WHERE c.session_id=$2) AS consents,
    (SELECT to_jsonb(e) FROM foundation.reference_entries e WHERE e.id=$3) AS source,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version)
      FROM foundation.reference_entry_versions v WHERE v.entry_id=$3) AS source_versions`,
  [requestId, sessionId, sourceId]);
  return facts;
}

p07DatabaseIntegration('P07 upgrade from the exact populated S3 snapshot', () => {
  it('preserves historical web evidence, effects and a reviewed published channel source', async () => {
    const fixture = await startP07Database({ stopBefore: FIRST_P07_MIGRATION });
    try {
      expect(p05FixtureMigrations).toHaveLength(24);
      expect((await verifyOperatorMigrationHistory(fixture.migrator, p05FixtureMigrations)).ok).toBe(true);
      const oldSchema = await fixture.migrator.query("SELECT to_regclass('foundation.channel_connections') AS channel_connections");
      expect(oldSchema.rows).toEqual([{ channel_connections: null }]);

      const requestId = await createRequestWithEvent(fixture);
      const session = await createWebSession(fixture);
      const given = await fixture.asRuntime((client) => recordConsentGiven(client, {
        session, purpose: 'REQUEST_PROCESSING', documentVersionId: fixture.consentDocumentVersionId,
        accepted: true, evidenceRef: randomUUID(),
      }));
      const revoked = await fixture.asRuntime((client) => recordConsentRevoked(client, {
        session, purpose: 'REQUEST_PROCESSING', supersedesEvidenceId: given.evidenceId, evidenceRef: randomUUID(),
      }));
      const sourceId = randomUUID();
      const versionId = randomUUID();
      await fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
          VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,'CHANNEL_TG')`, [sourceId]);
        await client.query(`INSERT INTO foundation.reference_entry_versions
          (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
          VALUES ($1,$2,'REQUEST_SOURCE',1,'Reviewed Telegram','2026-11-01T00:00:00.000Z','review://upgrade',$3)`,
        [versionId, sourceId, fixture.staffId]);
        await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1', [sourceId, versionId]);
      });
      const before = await snapshot(fixture, requestId, session.sessionId, sourceId);
      expect(before).toMatchObject({
        request: { id: requestId }, event: { actor_type: 'STAFF', actor_staff_id: fixture.staffId },
        receipt: { request_id: requestId }, audit: { operation: 'ChangeDetails' },
        outbox: { event_type: 'REQUEST_EFFECT_RECORDED' },
        consents: [
          { id: given.evidenceId, source: 'FORM', session_id: session.sessionId, action: 'GIVEN' },
          { id: revoked.evidenceId, source: 'FORM', session_id: session.sessionId, action: 'REVOKED',
            document_version_id: fixture.consentDocumentVersionId, supersedes_id: given.evidenceId },
        ],
        source: { id: sourceId, current_version_id: versionId },
        source_versions: [{ id: versionId, label: 'Reviewed Telegram', reviewed_by: fixture.staffId }],
      });

      expect(await fixture.continueChain()).toEqual(p07FixtureMigrations.slice(24));
      expect((await verifyOperatorMigrationHistory(fixture.migrator, p07FixtureMigrations)).ok).toBe(true);
      expect(await snapshot(fixture, requestId, session.sessionId, sourceId)).toEqual(before);
      const { rows } = await fixture.migrator.query(`SELECT
        (SELECT actor_channel_endpoint_id IS NULL FROM foundation.request_events WHERE request_id=$1) AS historical_actor_kept,
        (SELECT bool_and(channel_endpoint_id IS NULL) FROM foundation.consent_records WHERE session_id=$2) AS historical_owner_kept,
        (SELECT convalidated FROM pg_catalog.pg_constraint WHERE conrelid='foundation.request_events'::regclass
          AND conname='request_events_actor_exactly_one_check') AS actor_validated`, [requestId, session.sessionId]);
      expect(rows).toEqual([{ historical_actor_kept: true, historical_owner_kept: true, actor_validated: true }]);
      expect((await channelSources(fixture.migrator)).map((source) => source.code)).toEqual(['CHANNEL_MAX', 'CHANNEL_TG', 'CHANNEL_VK']);
      expect(await fixture.asRuntime((client) => activeReference(client, 'REQUEST_SOURCE', sourceId)))
        .toMatchObject({ entryId: sourceId, versionId, version: 1 });

      expect(await sqlStateOf(() => fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.request_events
          (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_session_id,actor_staff_id,
            resulting_version,correlation_id,details)
          VALUES ($1,$2,'ChangeDetails',$3,'ChangeDetails',$4,'F',$5,$6,2,$7,'{}'::jsonb)`,
        [randomUUID(), requestId, `F:${session.sessionId}`, randomUUID(), session.sessionId, fixture.staffId, randomUUID()]);
      }))).toBe('23514');

      const other = await createWebSession(fixture);
      const document = [fixture.consentDocumentId, fixture.consentDocumentVersionId];
      expect(await sqlStateOf(() => fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.consent_records
          (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
          VALUES ($1,NULL,NULL,$2,$3,'REQUEST_PROCESSING','GIVEN','synthetic basis','FORM',$4)`,
        [randomUUID(), ...document, randomUUID()]);
      }))).toBe('23503');
      expect(await sqlStateOf(() => fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.consent_records
          (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
          VALUES ($1,$2,$3,$4,$5,'REQUEST_PROCESSING','GIVEN','synthetic basis','FORM',$6)`,
        [randomUUID(), other.sessionId, randomUUID(), ...document, randomUUID()]);
      }))).toBe('23514');

      expect(await sqlStateOf(() => fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.reference_entry_versions
          (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
          VALUES ($1,$2,'REQUEST_SOURCE',2,'Synthetic unreviewed','2026-12-01T00:00:00.000Z','review://none',NULL)`,
        [randomUUID(), sourceId]);
      }))).toBe('23514');
    } finally { await fixture.close(); }
  }, 120_000);

  it('upgrades a populated 033 P07-02 database cleanly through 034 and 035', async () => {
    const fixture = await startP07Database({ stopBefore: '20261203000100_p07_channel_link' });
    try {
      const requestId = await createRequestWithEvent(fixture);
      const session = await createWebSession(fixture);
      const given = await fixture.asRuntime((client) => recordConsentGiven(client, {
        session, purpose: 'REQUEST_PROCESSING', documentVersionId: fixture.consentDocumentVersionId,
        accepted: true, evidenceRef: randomUUID(),
      }));
      const connectionId = randomUUID();
      const endpointId = randomUUID();
      const identityId = randomUUID();
      const oldNumberId = randomUUID();
      const newNumberId = randomUUID();
      const bindingId = randomUUID();
      const newBindingId = randomUUID();
      const proofId = randomUUID();
      const intakeProofId = randomUUID();
      const numProofId = randomUUID();
      const numberChangeId = randomUUID();
      const linkOldIdentityId = randomUUID();
      const linkNewIdentityId = randomUUID();
      const linkOldEndpointId = randomUUID();
      const linkNewEndpointId = randomUUID();
      const linkOldBindingId = randomUUID();
      const linkNewBindingId = randomUUID();
      const linkResultBindingId = randomUUID();
      const linkPeriodId = randomUUID();
      const confirmationId = randomUUID();
      const linkOldProofId = randomUUID();
      const linkNewProofId = randomUUID();
      const digest = randomBytes(32);
      const digest2 = randomBytes(32);
      await fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.channel_connections (id,provider,external_connection_id,environment,state)
          VALUES ($1,'TG',$2,'SYNTHETIC','ACTIVE')`, [connectionId, `ext-${connectionId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
          VALUES ($1,$2,'upgrade-033-sub','ACTIVE')`, [endpointId, connectionId]);
        await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [identityId]);
        await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
          VALUES ($1,$2,$3,'num-2026-01','synthetic-kek',$4,$5,$6,'synthetic')`,
        [oldNumberId, identityId, digest, randomBytes(12), randomBytes(24), randomBytes(16)]);
        await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
          VALUES ($1,$2,$3,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL)`,
        [bindingId, endpointId, identityId]);
        await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,sender_link_kind,number_digest,payload_sha256,
            issued_at,received_at,valid_until,state)
          VALUES ($1,$2,$3,'SYNTHETIC_TEST','SYNTHETIC',$4,$5,
            clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour','FRESH')`,
        [proofId, connectionId, endpointId, digest, 'a'.repeat(64)]);

        // Seed CONSUMED channel_proof (REQUEST_INTAKE) before 033 (must be inserted FRESH then transitioned to CONSUMED).
        await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,sender_link_kind,number_digest,payload_sha256,
            issued_at,received_at,valid_until,state)
          VALUES ($1,$2,$3,'SYNTHETIC_TEST','SYNTHETIC',$4,$5,
            clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour','FRESH')`,
        [intakeProofId, connectionId, endpointId, digest, 'b'.repeat(64)]);
        await client.query(`UPDATE foundation.channel_proofs
          SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1`,
        [intakeProofId, requestId]);

        // Seed NUMBER_CHANGE + number_action_proof_uses before 033.
        await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,sender_link_kind,number_digest,payload_sha256,
            issued_at,received_at,valid_until,state)
          VALUES ($1,$2,$3,'SYNTHETIC_TEST','SYNTHETIC',$4,$5,
            clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour','FRESH')`,
        [numProofId, connectionId, endpointId, digest2, 'c'.repeat(64)]);
        await client.query(`UPDATE foundation.phone_identity_numbers
          SET valid_to = clock_timestamp(), ended_reason = 'SUPERSEDED' WHERE id = $1`, [oldNumberId]);
        await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
          VALUES ($1,$2,$3,'num-2026-01','synthetic-kek',$4,$5,$6,'synthetic')`,
        [newNumberId, identityId, digest2, randomBytes(12), randomBytes(24), randomBytes(16)]);
        await client.query(`UPDATE foundation.endpoint_bindings
          SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='NUMBER_CHANGED' WHERE id=$1`, [bindingId]);
        await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
          VALUES ($1,$2,$3,2,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL)`,
        [newBindingId, endpointId, identityId]);
        await client.query(`INSERT INTO foundation.identity_number_changes
          (id,identity_id,endpoint_id,old_number_id,new_number_id,old_binding_id,new_binding_id,proof_id,changed_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp())`,
        [numberChangeId, identityId, endpointId, oldNumberId, newNumberId, bindingId, newBindingId, numProofId]);
        await client.query(`INSERT INTO foundation.number_action_proof_uses (proof_id, number_change_id)
          VALUES ($1, $2)`, [numProofId, numberChangeId]);

        // Seed dual-proof LINK_CONFIRMATION + number_action_proof_uses before 033.
        await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1), ($2)', [linkOldIdentityId, linkNewIdentityId]);
        await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
          VALUES ($1,$2,$3,'num-2026-01','synthetic-kek',$4,$5,$6,'synthetic')`,
        [linkPeriodId, linkOldIdentityId, digest, randomBytes(12), randomBytes(24), randomBytes(16)]);
        await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
          VALUES ($1,$3,'upgrade-033-link-old','ACTIVE'), ($2,$3,'upgrade-033-link-new','ACTIVE')`,
        [linkOldEndpointId, linkNewEndpointId, connectionId]);
        await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
          VALUES ($1,$2,$3,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL),
                 ($4,$5,$6,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL)`,
        [linkOldBindingId, linkOldEndpointId, linkOldIdentityId, linkNewBindingId, linkNewEndpointId, linkNewIdentityId]);
        await client.query(`INSERT INTO foundation.channel_link_confirmations
          (id,handoff_digest,new_endpoint_id,old_endpoint_id,new_binding_id,new_binding_version,
            old_binding_id,old_binding_version,number_period_id,number_digest,issued_at,expires_at,state)
          VALUES ($1,$2,$3,$4,$5,1,$6,1,$7,$8,clock_timestamp()-interval '5 minutes',clock_timestamp()+interval '1 hour','ISSUED')`,
        [confirmationId, randomBytes(32), linkNewEndpointId, linkOldEndpointId, linkNewBindingId, linkOldBindingId, linkPeriodId, digest]);
        await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,sender_link_kind,number_digest,payload_sha256,
            issued_at,received_at,valid_until,state)
          VALUES ($1,$2,$3,'SYNTHETIC_TEST','SYNTHETIC',$4,$5,
                   clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour','FRESH'),
                 ($6,$2,$7,'SYNTHETIC_TEST','SYNTHETIC',$4,$8,
                   clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour','FRESH')`,
        [linkOldProofId, connectionId, linkOldEndpointId, digest, 'd'.repeat(64),
          linkNewProofId, linkNewEndpointId, 'e'.repeat(64)]);
        await client.query(`INSERT INTO foundation.channel_link_proof_presentations (confirmation_id,endpoint_id,proof_id)
          VALUES ($1,$2,$3), ($1,$4,$5)`,
        [confirmationId, linkOldEndpointId, linkOldProofId, linkNewEndpointId, linkNewProofId]);
        await client.query(`UPDATE foundation.endpoint_bindings
          SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='LINK_CONFIRMED' WHERE id=$1`, [linkNewBindingId]);
        await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
          VALUES ($1,$2,$3,2,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL)`,
        [linkResultBindingId, linkNewEndpointId, linkOldIdentityId]);
        await client.query(`UPDATE foundation.channel_link_confirmations
          SET state='CONSUMED', consumed_at=clock_timestamp(), new_proof_id=$2, old_proof_id=$3, result_binding_id=$4
          WHERE id=$1`,
        [confirmationId, linkNewProofId, linkOldProofId, linkResultBindingId]);
        await client.query(`INSERT INTO foundation.number_action_proof_uses (proof_id, confirmation_id)
          VALUES ($1, $3), ($2, $3)`, [linkOldProofId, linkNewProofId, confirmationId]);
      });
      const applied = await fixture.continueChain();
      expect(applied).toEqual([
        '20261203000100_p07_channel_link',
        '20261203000200_p07_preliminary_phone_intake',
        '20261204000100_p07_history_groups',
        '20261204000200_p07_client_files',
        '20261205000100_p07_notifications',
        '20261205000200_p07_messages_callback',
        '20261206000100_p07_channel_admin_catalog',
        '20261206000200_p07_channel_evidence',
        '20261206000300_p07_channel_admin_acl',
        '20261207000100_p07_cloud_event_witness',
        '20261208000100_p07_channel_adapter_runtime',
        '20261209000100_staff_pwa_core',
        '20261210000100_p04_ext_warranty_markup_referral',
      ]);
      expect((await verifyOperatorMigrationHistory(fixture.migrator, p07FixtureMigrations)).ok).toBe(true);
      const { rows: [kept] } = await fixture.migrator.query<{
        req: number; consent: number; binding: number; perm: number; controls: number;
      }>(`SELECT
        (SELECT count(*)::int FROM foundation.requests WHERE id=$1) AS req,
        (SELECT count(*)::int FROM foundation.consent_records WHERE id=$2) AS consent,
        (SELECT count(*)::int FROM foundation.endpoint_bindings WHERE id=$3 AND state='ACTIVE') AS binding,
        (SELECT count(*)::int FROM foundation.permissions WHERE code='requests.preliminary.read' AND active) AS perm,
        -- 040 backfill: a connection written before the upgrade gets its control row.
        (SELECT count(*)::int FROM foundation.channel_connection_controls
          WHERE connection_id=$4 AND current_revision IS NULL AND NOT maintenance AND row_version=1) AS controls`,
      [requestId, given.evidenceId, newBindingId, connectionId]);
      expect(kept).toEqual({ req: 1, consent: 1, binding: 1, perm: 1, controls: 1 });

      // 036 backfill: pre-033 CONSUMED channel_proofs and number_action_proof_uses are backfilled into channel_proof_consumptions.
      const { rows: backfilled } = await fixture.migrator.query<{ proof_id: string; consumer_kind: string; consumer_id: string }>(
        `SELECT proof_id, consumer_kind, consumer_id
           FROM foundation.channel_proof_consumptions
          WHERE proof_id = ANY($1::uuid[])`,
        [[intakeProofId, numProofId, linkOldProofId, linkNewProofId]],
      );
      expect(new Map(backfilled.map((r) => [r.proof_id, { kind: r.consumer_kind, id: r.consumer_id }]))).toEqual(new Map([
        [intakeProofId, { kind: 'REQUEST_INTAKE', id: requestId }],
        [numProofId, { kind: 'NUMBER_CHANGE', id: numberChangeId }],
        [linkOldProofId, { kind: 'LINK_CONFIRMATION', id: confirmationId }],
        [linkNewProofId, { kind: 'LINK_CONFIRMATION', id: confirmationId }],
      ]));

      // Post-upgrade re-spend of backfilled proofs fails (23505 / 23514).
      expect(await sqlStateOf(() => fixture.basis((client) =>
        client.query(`INSERT INTO foundation.channel_proof_consumptions (proof_id, consumer_kind, consumer_id)
          VALUES ($1, 'REQUEST_INTAKE', $2)`, [intakeProofId, requestId]),
      ))).toBe('23505');
      expect(await sqlStateOf(() => fixture.basis((client) =>
        client.query(`INSERT INTO foundation.channel_proof_consumptions (proof_id, consumer_kind, consumer_id)
          VALUES ($1, 'NUMBER_CHANGE', $2)`, [numProofId, numberChangeId]),
      ))).toBe('23505');
      expect(await sqlStateOf(() => fixture.basis((client) =>
        client.query(`UPDATE foundation.channel_proofs
          SET state = 'FRESH', consumed_by_request_id = NULL WHERE id = $1`, [intakeProofId]),
      ))).toBe('23514');
    } finally { await fixture.close(); }
  }, 120_000);

  it('aborts migration 036 DO $$ guard on artificially double-consumed pre-036 channel proof', async () => {
    const fixture = await startP07Database({ stopBefore: '20261204000100_p07_history_groups' });
    try {
      const requestId = await createRequestWithEvent(fixture);
      const connectionId = randomUUID();
      const endpointId = randomUUID();
      const identityId = randomUUID();
      const oldNumberId = randomUUID();
      const newNumberId = randomUUID();
      const bindingId = randomUUID();
      const newBindingId = randomUUID();
      const numberChangeId = randomUUID();
      const conflictProofId = randomUUID();
      const oldDigest = randomBytes(32);
      const newDigest = randomBytes(32);

      await fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.channel_connections (id,provider,external_connection_id,environment,state)
          VALUES ($1,'TG',$2,'SYNTHETIC','ACTIVE')`, [connectionId, `ext-${connectionId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.channel_endpoints (id,connection_id,subject,state)
          VALUES ($1,$2,'upgrade-036-conflict-sub','ACTIVE')`, [endpointId, connectionId]);
        await client.query('INSERT INTO foundation.phone_identities (id) VALUES ($1)', [identityId]);
        await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
          VALUES ($1,$2,$3,'num-2026-01','synthetic-kek',$4,$5,$6,'synthetic')`,
        [oldNumberId, identityId, oldDigest, randomBytes(12), randomBytes(24), randomBytes(16)]);
        await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
          VALUES ($1,$2,$3,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL)`,
        [bindingId, endpointId, identityId]);
        await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,sender_link_kind,number_digest,payload_sha256,
            issued_at,received_at,valid_until,state)
          VALUES ($1,$2,$3,'SYNTHETIC_TEST','SYNTHETIC',$4,$5,
            clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour','FRESH')`,
        [conflictProofId, connectionId, endpointId, newDigest, 'f'.repeat(64)]);
        await client.query(`UPDATE foundation.phone_identity_numbers
          SET valid_to = clock_timestamp(), ended_reason = 'SUPERSEDED' WHERE id = $1`, [oldNumberId]);
        await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
          VALUES ($1,$2,$3,'num-2026-01','synthetic-kek',$4,$5,$6,'synthetic')`,
        [newNumberId, identityId, newDigest, randomBytes(12), randomBytes(24), randomBytes(16)]);
        await client.query(`UPDATE foundation.endpoint_bindings
          SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='NUMBER_CHANGED' WHERE id=$1`, [bindingId]);
        await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
          VALUES ($1,$2,$3,2,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED',NULL)`,
        [newBindingId, endpointId, identityId]);
        await client.query(`INSERT INTO foundation.identity_number_changes
          (id,identity_id,endpoint_id,old_number_id,new_number_id,old_binding_id,new_binding_id,proof_id,changed_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp())`,
        [numberChangeId, identityId, endpointId, oldNumberId, newNumberId, bindingId, newBindingId, conflictProofId]);
        // Corrupt pre-036 state: same proof spent both in 033 number_action_proof_uses AND as CONSUMED on channel_proofs.
        await client.query(`INSERT INTO foundation.number_action_proof_uses (proof_id, number_change_id)
          VALUES ($1, $2)`, [conflictProofId, numberChangeId]);
        await client.query(`UPDATE foundation.channel_proofs
          SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1`,
        [conflictProofId, requestId]);
      });

      await expect(fixture.continueChain()).rejects.toMatchObject({
        code: '23505',
        message: expect.stringMatching(/Historical double consumption of 1 proof\(s\)/) as unknown,
      });
    } finally { await fixture.close(); }
  }, 120_000);
});
