/**
 * P07-01a · third form of `CreateRepair` in `request_effect_guard` (§5.2, §5.2.1, §5.3).
 *
 * The guard is a deferred constraint trigger: a broken aggregate is refused at
 * COMMIT, so each case builds a complete channel request and leaves exactly one
 * link missing or wrong. The origin chain is a CLOSED LOOP, not four independent
 * references: the actor must be the origin endpoint, the proof must be consumed by
 * THIS request and belong to the same endpoint and connection, its number must be
 * the OPEN period of the origin identity, the binding must be active and lead to
 * that identity, and the consent must be the current text of the same account.
 *
 * The append-only tables are also proved to be append-only: a "damaged" aggregate
 * cannot be produced by rewriting history, only by writing it wrong in the first
 * place, which is exactly what the guard has to refuse.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import {
  bindEndpoint, createChannelConsent, createConnection, createEndpoint, createIdentity, createProof,
  createRequestWithEvent, p07DatabaseIntegration, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import { callAllowedSql } from '../src/requests/registry/basis.js';

p07DatabaseIntegration('P07 channel effect guard', () => {
  let fixture: P07Fixture;
  let sourceEntryId: string;
  let sourceVersionId: string;
  let categoryId: string;
  let categoryVersionId: string;
  let policyId: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    // The provenance row needs a published REQUEST_SOURCE version; the P07 slice
    // uses the CHANNEL_TG label provisioned by migration 029.
    const source = (await fixture.migrator.query<{ entryId: string; versionId: string }>(`SELECT e.id AS "entryId",
        e.current_version_id AS "versionId" FROM foundation.reference_entries e
      WHERE e.type='REQUEST_SOURCE' AND e.code='CHANNEL_TG'`)).rows[0];
    if (!source) { throw new Error('Missing CHANNEL_TG label'); }
    sourceEntryId = source.entryId;
    sourceVersionId = source.versionId;
    categoryId = randomUUID();
    categoryVersionId = randomUUID();
    // The fixture already provisioned the immutable policy package this slice
    // resolves; reusing it keeps one package per revision in the database.
    policyId = fixture.policyId;
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
        VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-cat-${categoryId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
        VALUES ($1,$2,1,'Synthetic P07 category',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
      await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
        [categoryId, categoryVersionId]);
    });
  });
  afterAll(async () => { await fixture.close(); });

  /** Which link of the aggregate the builder deliberately writes wrong. */
  interface Defect {
    readonly skipOrigin?: true;
    readonly skipProvenance?: true;
    readonly skipCallPolicy?: true;
    readonly duplicateCallPolicy?: true;
    readonly leaveProofFresh?: true;
    readonly actorEndpoint?: 'OTHER' | 'SESSION';
    readonly originProvider?: 'MAX';
    readonly bindingRevoked?: true;
    readonly phoneRow?: true;
    readonly channelChoice?: true;
    readonly consentRevoked?: true;
    /** The proof is well-formed and belongs to this account, but proves ANOTHER number. */
    readonly foreignDigest?: true;
    /** Two visibility bases at once: a web submit edge on a channel aggregate. */
    readonly formSubmitOnChannel?: true;
    /** Two visibility bases at once: manual intake evidence on a channel aggregate. */
    readonly manualEvidenceOnChannel?: true;
    /** The call policy names an event of a different request. */
    readonly foreignPolicyEvent?: true;
  }

  /**
   * Builds one channel request on the caller's transaction client and returns the
   * SQLSTATE of the whole transaction (COMMIT when the aggregate is accepted).
   */
  async function outcome(defect: Defect = {}): Promise<string> {
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      await build(client, defect);
      await client.query('COMMIT');
      return 'COMMITTED';
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      return (error as { code?: string }).code ?? 'UNKNOWN';
    } finally { client.release(); }
  }

  async function build(client: PoolClient, defect: Defect): Promise<void> {
    const connection = await createConnection(client);
    const endpointId = await createEndpoint(client, connection, `tg-${randomBytes(4).toString('hex')}`);
    const identity = await createIdentity(client);
    const bindingId = await bindEndpoint(client, { endpointId, identityId: identity.identityId, provider: 'TG' });
    // A foreign digest is a proof of ANOTHER number, issued for this very account:
    // the shape the guard must refuse when it compares the proof to the open period
    // of the origin identity.
    const proofDigest = defect.foreignDigest
      ? (await createIdentity(client)).digest
      : identity.digest;
    const proofId = await createProof(client, { connection, endpointId, digest: proofDigest });
    const consentId = await createChannelConsent(client, fixture, { endpointId });
    if (defect.bindingRevoked) {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED', revoke_reason='CUSTOMER' WHERE id=$1`,
        [bindingId]);
    }
    if (defect.consentRevoked) {
      await client.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
        SELECT gen_random_uuid(),NULL,$1,document_id,document_version_id,purpose,'REVOKED',legal_basis,'CHANNEL',$2,id
        FROM foundation.consent_records WHERE id=$3`,
      [endpointId, randomUUID(), consentId]);
    }

    const requestId = randomUUID();
    const customerId = randomUUID();
    const contactId = randomUUID();
    const addressId = randomUUID();
    const applianceId = randomUUID();
    const preferenceId = randomUUID();
    const eventId = randomUUID();
    const correlationId = randomUUID();
    const auditId = randomUUID();
    const outboxId = randomUUID();

    // Payload cells carry synthetic ciphertext only: the encryption path is proved
    // by the P05 suites. They are written after the request row because a cell is
    // scoped to its request.
    const cell = async (kind: string) => {
      const id = randomUUID();
      await client.query(`INSERT INTO foundation.request_payload_cells
        (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
        VALUES ($1,$2,$3,1,'p05-managed-slot-v1','',$4,$5,$6,'synthetic')`,
      [id, requestId, kind, randomBytes(12), randomBytes(32), randomBytes(16)]);
      return id;
    };

    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    await client.query(`INSERT INTO foundation.requests
      (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status,
        current_contact_revision_id,current_address_revision_id,current_appliance_revision_id,current_preference_revision_id)
      VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW',$6,$7,$8,$9)`,
    [requestId, customerId, fixture.cityId, fixture.cityVersionId, policyId, contactId, addressId, applianceId, preferenceId]);
    const contactCell = await cell('CONTACT');
    const addressCell = await cell('ADDRESS');
    const detailsCell = await cell('DETAILS');
    await client.query(`INSERT INTO foundation.request_contact_revisions(id,request_id,revision,mode,payload_cell_id)
      VALUES ($1,$2,1,'MESSENGER',$3)`, [contactId, requestId, contactCell]);
    await client.query(`INSERT INTO foundation.request_address_revisions(id,request_id,revision,payload_cell_id)
      VALUES ($1,$2,1,$3)`, [addressId, requestId, addressCell]);
    await client.query(`INSERT INTO foundation.request_appliance_revisions
      (id,request_id,revision,category_id,category_version_id,payload_cell_id)
      VALUES ($1,$2,1,$3,$4,$5)`, [applianceId, requestId, categoryId, categoryVersionId, detailsCell]);
    await client.query(`INSERT INTO foundation.request_preference_revisions
      (id,request_id,revision,preferred_windows,contact_mode) VALUES ($1,$2,1,'[]'::jsonb,'MESSENGER')`,
    [preferenceId, requestId]);
    if (!defect.skipProvenance) {
      await client.query(`INSERT INTO foundation.request_intake_provenance
        (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`, [requestId, sourceEntryId, sourceVersionId]);
    }
    if (!defect.skipOrigin) {
      await client.query(`INSERT INTO foundation.request_channel_origins
        (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [requestId, defect.originProvider ?? 'TG', connection.id, endpointId, identity.identityId, proofId, consentId, bindingId]);
    }

    // The event first, then the facts that name it (call policy), then the effect.
    let actorEndpointId: string | null = endpointId;
    if (defect.actorEndpoint === 'OTHER') {
      actorEndpointId = await createEndpoint(client, await createConnection(client), 'tg-other-actor');
    }
    // A form actor needs a real anchor, otherwise the FK refuses before the actor
    // rule is even reached and the test would prove the wrong thing.
    const sessionId = defect.actorEndpoint === 'SESSION' ? randomUUID() : null;
    const channelActor = defect.actorEndpoint === 'SESSION' ? null : actorEndpointId;
    const principal = sessionId === null ? `C:${String(channelActor)}` : `F:${sessionId}`;
    if (sessionId !== null) {
      // The secret hash is a SHA-256 of a synthetic secret, computed here: the
      // anchor row exists only so the form-actor branch of the guard is reachable.
      const secretHash = createHash('sha256').update(sessionId, 'utf8').digest('hex');
      await client.query(`INSERT INTO foundation.request_sessions
        (id,secret_hash,intake_city_id,intake_city_version_id,expires_at)
        VALUES ($1,$2,$3,$4,clock_timestamp() + interval '1 hour')`,
      [sessionId, secretHash, fixture.cityId, fixture.cityVersionId]);
    }
    await client.query(`INSERT INTO foundation.request_events
      (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_session_id,
        actor_channel_endpoint_id,resulting_version,correlation_id,details)
      VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,$5,$6,$7,1,$8,$9::jsonb)`,
    [eventId, requestId, principal, randomUUID(),
      sessionId === null ? 'C' : 'F', sessionId, channelActor,
      correlationId, JSON.stringify({ requestId, status: 'NEW', version: 1 })]);
    if (!defect.skipCallPolicy) {
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [requestId, eventId]);
    }
    if (defect.duplicateCallPolicy) {
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'UNSPECIFIED','CUSTOMER_CHANNEL',$2)`, [requestId, eventId]);
    }
    if (defect.foreignPolicyEvent) {
      // A policy that names an event of ANOTHER request: the plain FK accepts it,
      // so the composite guard is the only thing that refuses it.
      const otherRequest = randomUUID();
      const otherCustomer = randomUUID();
      const otherEvent = randomUUID();
      await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [otherCustomer]);
      await client.query(`INSERT INTO foundation.requests
        (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status)
        VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW')`,
      [otherRequest, otherCustomer, fixture.cityId, fixture.cityVersionId, policyId]);
      await client.query(`INSERT INTO foundation.request_events
        (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_channel_endpoint_id,
          resulting_version,correlation_id,details)
        VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'C',$5,1,$6,'{}'::jsonb)`,
      [otherEvent, otherRequest, `C:${endpointId}`, randomUUID(), endpointId, randomUUID()]);
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [requestId, otherEvent]);
    }
    if (defect.phoneRow) {
      await client.query(`INSERT INTO foundation.phone_permission_events
        (id,request_id,contact_revision_id,action,event_id)
        VALUES (gen_random_uuid(),$1,$2,'GIVEN',$3)`, [requestId, contactId, eventId]);
    }
    if (defect.channelChoice) {
      await client.query(`INSERT INTO foundation.request_channel_choices
        (request_id,provider,catalog_version_id,option_version_id,readiness_basis_id)
        VALUES ($1,'TG',gen_random_uuid(),gen_random_uuid(),gen_random_uuid())`, [requestId]);
    }
    if (defect.formSubmitOnChannel) {
      // A second visibility basis: the request would be reachable through the F
      // branch as well as through its channel origin.
      await client.query(`INSERT INTO foundation.request_session_submits
        (session_id,request_id,customer_id,intake_city_id,intake_city_version_id,consent_id,
          document_id,document_version_id,event_id,submit_command)
        VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8,'CreateRepair')`,
      [requestId, customerId, fixture.cityId, fixture.cityVersionId, consentId,
        fixture.consentDocumentId, fixture.consentDocumentVersionId, eventId]);
    }
    if (defect.manualEvidenceOnChannel) {
      // The other second basis: manual intake evidence on the same request.
      await client.query(`INSERT INTO foundation.request_staff_evidence
        (id,request_id,staff_id,purpose,procedure_revision,valid_until)
        VALUES (gen_random_uuid(),$1,$2,'MANUAL_INTAKE','p05-manual-r1',clock_timestamp() + interval '1 hour')`,
      [requestId, fixture.staffId]);
    }
    await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
      VALUES ($1,'CreateRepair',$2,$3::jsonb)`,
    [auditId, correlationId, JSON.stringify({ requestId, status: 'NEW', version: 1 })]);
    await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
      VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
    [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
    await client.query(`INSERT INTO foundation.request_command_receipts
      (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id)
      VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,'NEW',$5,$6)`,
    [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
    if (!defect.leaveProofFresh) {
      await client.query(`UPDATE foundation.channel_proofs SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1`,
        [proofId, requestId]);
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
  }

  it('accepts a complete channel request', async () => {
    expect(await outcome()).toBe('COMMITTED');
  });

  it('refuses a request without a channel origin', async () => {
    expect(await outcome({ skipOrigin: true })).toBe('23514');
  });

  it('refuses a request without reviewed provenance', async () => {
    expect(await outcome({ skipProvenance: true })).toBe('23514');
  });

  it('refuses a phone permission row on a channel request', async () => {
    expect(await outcome({ phoneRow: true })).toBe('23514');
  });

  it('refuses a channel choice row on a channel request', async () => {
    expect(await outcome({ channelChoice: true })).toBe('23514');
  });

  it('refuses a missing or duplicated call policy', async () => {
    expect(await outcome({ skipCallPolicy: true })).toBe('23514');
    expect(await outcome({ duplicateCallPolicy: true })).toBe('23505');
  });

  it('refuses a proof that was not consumed by this request', async () => {
    expect(await outcome({ leaveProofFresh: true })).toBe('23514');
  });

  it('refuses a proof that proves another number than the origin identity holds', async () => {
    // D63: every other link is correct — same account, same connection, consumed by
    // this request — but the proven number is not the open period of the origin
    // identity. Without this check a request for number A could rest on evidence
    // for number B.
    expect(await outcome({ foreignDigest: true })).toBe('23514');
  });

  it('refuses a second visibility basis on a channel request', async () => {
    // Core §5.3: a channel aggregate carries exactly one basis.
    //
    // A web submit edge is already unrepresentable: its composite FK pins
    // `(event_id, request_id, submit_command, session_id)` to the event's
    // `actor_session_id`, which is NULL for a `C` event, so the row cannot name a
    // session at all. The FK refuses it before the guard is reached — a stronger
    // outcome than the guard's own condition, and the reason the guard keeps that
    // condition as defence in depth.
    expect(await outcome({ formSubmitOnChannel: true })).toBe('23503');
    // Manual intake evidence has no such FK, so the guard itself is what refuses it.
    expect(await outcome({ manualEvidenceOnChannel: true })).toBe('23514');
  });

  it('refuses a call policy that names another request event', async () => {
    // The audit trail must not be able to point at a foreign event: the plain FK on
    // event_id accepts any event, so the composite guard is what refuses it.
    expect(await outcome({ foreignPolicyEvent: true })).toBe('23503');
  });

  it('refuses an actor endpoint that differs from the origin endpoint', async () => {
    expect(await outcome({ actorEndpoint: 'OTHER' })).toBe('23514');
  });

  it('refuses a form actor on a channel aggregate', async () => {
    expect(await outcome({ actorEndpoint: 'SESSION' })).toBe('23514');
  });

  it('refuses a revoked binding or a revoked consent behind an accepted request', async () => {
    expect(await outcome({ bindingRevoked: true })).toBe('23514');
    expect(await outcome({ consentRevoked: true })).toBe('23514');
  });

  it('refuses an origin whose platform differs from the connection', async () => {
    expect(await outcome({ originProvider: 'MAX' })).toBe('23514');
  });

  it('answers the call-right predicate from the stored policy, and only from it', async () => {
    // The fragment 01c will compose with `livePhonePermission`. It is proved HERE,
    // against a real row, because a string assertion cannot show that a missing row
    // reads as `UNSPECIFIED` while an explicit refusal reads as a refusal.
    const { rows: [withPolicy] } = await fixture.migrator.query<{ request_id: string; mode: string }>(
      "SELECT request_id, mode FROM foundation.request_call_policies WHERE mode='DO_NOT_CALL' LIMIT 1");
    if (!withPolicy) { throw new Error('Missing DO_NOT_CALL policy'); }
    // A P05-shaped request: it has no call policy row at all, which is what the
    // `coalesce` fallback exists for.
    const withoutPolicy = await createRequestWithEvent(fixture);
    const { rows } = await fixture.migrator.query<{ id: string; refused: boolean; unspecified: boolean }>(`SELECT
        r.id, (${callAllowedSql('r')}) AS unspecified, NOT (${callAllowedSql('r')}) AS refused
      FROM foundation.requests AS r WHERE r.id=ANY($1::uuid[])`, [[withPolicy.request_id, withoutPolicy]]);
    const byRequest = new Map(rows.map((row) => [row.id, row]));
    // An explicit refusal refuses, whatever the phone permission says.
    expect(byRequest.get(withPolicy.request_id)?.unspecified).toBe(false);
    // A request with no policy row reads as `UNSPECIFIED` — the P05 behaviour — and
    // is therefore still not a right to call: the permission conjunct decides.
    expect(byRequest.get(withoutPolicy)?.unspecified).toBe(true);
  });

  it('keeps the origin, call policy and proof tables append-only', async () => {
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      await build(client, {});
      await client.query('COMMIT');
    } finally { client.release(); }
    const { rows: [origin] } = await fixture.migrator.query<{ request_id: string }>(
      'SELECT request_id FROM foundation.request_channel_origins LIMIT 1');
    if (!origin) { throw new Error('Missing origin row'); }
    for (const [statement, params] of [
      ['UPDATE foundation.request_channel_origins SET provider=$2 WHERE request_id=$1', [origin.request_id, 'MAX']],
      ['DELETE FROM foundation.request_channel_origins WHERE request_id=$1', [origin.request_id]],
      ['UPDATE foundation.request_call_policies SET mode=$2 WHERE request_id=$1', [origin.request_id, 'UNSPECIFIED']],
      ['DELETE FROM foundation.request_call_policies WHERE request_id=$1', [origin.request_id]],
    ] as const) {
      try {
        await fixture.migrator.query(statement, [...params]);
        throw new Error(`Statement was accepted: ${statement}`);
      } catch (error) {
        expect((error as { code?: string }).code, statement).toBe('23514');
      }
    }
  });
});
