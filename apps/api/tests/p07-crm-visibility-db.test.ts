/**
 * P07-01c · a channel request inside the CRM (docs/P07-01-CONTRACT.md §7).
 *
 * Three things are proven here, and each is measured against real tables:
 *
 *   1. **One basis predicate, three branches.** `readRequestBasis` reports FORM,
 *      MANUAL or CHANNEL for the same request the visibility SQL admits, and a request
 *      that satisfies none is `NOT_FOUND` — never a distinguishable "hidden".
 *   2. **A channel request is visible where a web request is.** The registry, the
 *      search index, the card and the dashboard all compose `requestBasisSql`, so a `C`
 *      request appears in each without any of them knowing a third kind exists.
 *   3. **Visibility is not authority.** A phone search still does not find a channel
 *      request, and the C workflow row is never selected for an F or S actor.
 *
 * Every channel request is produced by `applyChannelSubmit` — the real write path. A
 * hand-built row would prove nothing: the 028 guard demands the whole chain (revisions,
 * provenance, a consumed proof, a channel consent, one call policy), so a hand-rolled
 * fixture would either fail the guard or quietly differ from what production writes.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { currentCity } from '../src/requests/intake/basis.js';
import { channelBasisSql, readRequestBasis, requestBasisSql } from '../src/requests/registry/basis.js';
import { registryVisibilitySql } from '../src/requests/registry/store.js';
import { decide, REGISTRY } from '../src/requests/workflow/registry.js';
import { readCard, readTimeline } from '../src/requests/card/store.js';
import { captureDashboard } from '../src/requests/dashboard/store.js';
import { readContactMode } from '../src/requests/intake/store.js';
import { resolveStaffBasis } from '../src/requests/intake/basis.js';
import { RequestFailure } from '../src/requests/intake/errors.js';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

const KEYS = ring();
const ENVIRONMENT = 'SYNTHETIC';
const snapshots = { ring: KEYS, environment: ENVIRONMENT,
  keySlots: { environment: ENVIRONMENT, create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) } as PayloadKeySlots };

async function refusalOf(run: () => unknown): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

/** Everything a channel request is made of, read back from the origin. */
interface ChannelFacts {
  readonly requestId: string;
  readonly publicNumber: string;
  readonly identityId: string;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly consentId: string;
  readonly proofId: string;
}

p07DatabaseIntegration('P07 channel request in the CRM', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ChannelSubmitPorts;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
    ports = {
      ring: KEYS,
      keySlots: snapshots.keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
          type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone,
          input.form.preferredWindows ?? []);
      },
    };
  });
  afterAll(async () => { await fixture.close(); });

  /** One real channel aggregate, produced by the actual write path. */
  async function channelRequest(): Promise<ChannelFacts> {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    const receipt = await fixture.asRuntime(async (client: PoolClient) => {
      const outcome = await applyChannelSubmit(client, ports, {
        channel: { provider: 'TG', connectionId: connection.id, subject, displayName: 'Иван',
          environment: ENVIRONMENT },
        proof: { provider: 'TG', connectionId: connection.id, subject, method: 'TG_CONTACT_REQUEST', number: raw,
          payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(Date.now() - 60_000).toISOString(),
          admission: { receivedAt: new Date(Date.now() - 30_000).toISOString(),
            validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
          senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } },
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Стиральная машина' },
          fault: { faultIds: [catalog.faultId], description: 'Не сливает воду' },
          address: { street: 'Ленина', building: '1' },
          noCall: true,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });
    const { rows: [origin] } = await fixture.migrator.query<{
      identity_id: string; endpoint_id: string; binding_id: string; consent_id: string; proof_id: string;
    }>(`SELECT identity_id,endpoint_id,binding_id,consent_id,proof_id FROM foundation.request_channel_origins
      WHERE request_id=$1`, [receipt.requestId]);
    return { requestId: receipt.requestId, publicNumber: receipt.publicNumber,
      identityId: origin?.identity_id ?? '', endpointId: origin?.endpoint_id ?? '',
      bindingId: origin?.binding_id ?? '', consentId: origin?.consent_id ?? '', proofId: origin?.proof_id ?? '' };
  }

  /** Whether the visibility SQL admits one request, evaluated by the database. */
  async function visible(requestId: string, requireCurrentDocument: boolean): Promise<boolean> {
    const { rows: [row] } = await fixture.migrator.query<{ visible: boolean }>(`SELECT coalesce((
      SELECT ${registryVisibilitySql(requireCurrentDocument, true)}
      FROM foundation.requests AS request
      LEFT JOIN foundation.request_session_submits AS submit ON submit.request_id = request.id
      LEFT JOIN foundation.request_staff_evidence AS manual
        ON manual.request_id = request.id AND manual.purpose = 'MANUAL_INTAKE'
      WHERE request.id=$1),false) AS visible`, [requestId]);
    return row?.visible === true;
  }

  it('reports the CHANNEL basis for a channel request', async () => {
    const facts = await channelRequest();
    const basis = await fixture.asRuntime(async (client: PoolClient) =>
      readRequestBasis(client, facts.requestId, false, true));
    expect(basis.kind).toBe('CHANNEL');
    if (basis.kind !== 'CHANNEL') { throw new Error('unreachable'); }
    expect(basis.identityId).toBe(facts.identityId);
    expect(basis.consentId).toBe(facts.consentId);
    expect(basis.proofId).toBe(facts.proofId);
  });

  it('admits the request through the one composed predicate', async () => {
    const facts = await channelRequest();
    expect(await visible(facts.requestId, false)).toBe(true);
    // The current-document variant also admits it: the consent is on the current text.
    expect(await visible(facts.requestId, true)).toBe(true);
  });

  it('refuses the basis of a request no branch admits', async () => {
    // A complete aggregate with no basis: no session submit, no manual evidence, no origin.
    const { createRequestWithEvent } = await import('./p07-fixture.js');
    const bare = await createRequestWithEvent(fixture);
    expect(await refusalOf(() => fixture.asRuntime(async (client: PoolClient) =>
      readRequestBasis(client, bare, false, true)))).toBe('NOT_FOUND');
    // The predicate and the reader agree: neither admits it.
    expect(await visible(bare, false)).toBe(false);
  });

  it('drops a channel request when its consent is revoked', async () => {
    const facts = await channelRequest();
    expect(await visible(facts.requestId, false)).toBe(true);
    // A revocation supersedes the GIVEN row; the branch requires a live GIVEN.
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.consent_records
          (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,
            evidence_ref,supersedes_id)
        SELECT $1,NULL,$2,v.document_id,v.id,'REQUEST_PROCESSING','REVOKED',v.legal_basis,'CHANNEL',$3,$4
        FROM foundation.legal_document_versions v WHERE v.id=$5 AND v.purpose='REQUEST_PROCESSING'`,
      [randomUUID(), facts.endpointId, randomUUID(), facts.consentId, fixture.consentDocumentVersionId]);
    });
    expect(await visible(facts.requestId, false)).toBe(false);
  });

  it('keeps staff visibility after the channel binding is revoked with processing consent still valid', async () => {
    const facts = await channelRequest();
    expect(await visible(facts.requestId, false)).toBe(true);
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',revoked_at=clock_timestamp(),
        revoke_reason='CUSTOMER' WHERE id=$1`, [facts.bindingId]);
    });
    expect(await visible(facts.requestId, false)).toBe(true);
  });

  it('does not admit a channel request whose proof names another request', async () => {
    // The proof is the un-forgeable link: `consumed_by_request_id` must be THIS request.
    // Neither the proof nor the origin can be re-pointed afterwards — the proof allows
    // one FRESH -> CONSUMED transition and the origin is append-only — so the state is
    // built inside a transaction that is rolled back, and the predicate is asked
    // BEFORE the deferred aggregate guard runs.
    const facts = await channelRequest();
    expect(await visible(facts.requestId, false)).toBe(true);
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      const impostor = randomUUID();
      const customerId = randomUUID();
      await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
      await client.query(`INSERT INTO foundation.requests
          (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status)
        VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW')`,
      [impostor, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId]);
      // The impostor borrows the FIRST request's proof: consumed by somebody else.
      await client.query(`INSERT INTO foundation.request_channel_origins
          (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        SELECT $1,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id
        FROM foundation.request_channel_origins WHERE request_id=$2`, [impostor, facts.requestId]);
      const { rows: [row] } = await client.query<{ visible: boolean }>(`SELECT (${channelBasisSql(false)})
        AS visible FROM foundation.requests AS request WHERE request.id=$1`, [impostor]);
      // The chain is otherwise identical; only `consumed_by_request_id` differs.
      expect(row?.visible).toBe(false);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    // The original request is unaffected: its own link is intact.
    expect(await visible(facts.requestId, false)).toBe(true);
  });

  it('drops a channel request whose consent is on an older document edition', async () => {
    const facts = await channelRequest();
    // Publish a new edition: the consent is now on a superseded text.
    await fixture.basis(async (client) => {
      const versionId = randomUUID();
      await client.query(`INSERT INTO foundation.legal_document_versions
          (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
        SELECT $1,document_id,purpose,kind,version+1,'Новая редакция',body,
          encode(sha256(convert_to(body,'UTF8')),'hex'),legal_basis,source_ref,$2
        FROM foundation.legal_document_versions WHERE id=$3`,
      [versionId, fixture.staffId, fixture.consentDocumentVersionId]);
      await client.query(`UPDATE foundation.legal_documents SET current_version_id=$2
        WHERE id=(SELECT document_id FROM foundation.legal_document_versions WHERE id=$1)`,
      [versionId, versionId]);
    });
    // The registry uses `requireCurrentDocument=false`, so it still admits the request.
    expect(await visible(facts.requestId, false)).toBe(true);
    // A search by name uses `true`, and the request falls out — the same as for P05.
    expect(await visible(facts.requestId, true)).toBe(false);
    // Restore the pointer so later tests see the original edition.
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.legal_documents SET current_version_id=$2
        WHERE id=(SELECT document_id FROM foundation.legal_document_versions WHERE id=$1)`,
      [fixture.consentDocumentVersionId, fixture.consentDocumentVersionId]);
    });
  });

  it('composes the same predicate as requestBasisSql, term for term', () => {
    // `registryVisibilitySql` must stay a pure wrapper: if someone re-implements it,
    // the two strings diverge and this fails.
    expect(registryVisibilitySql(false, true)).toBe(requestBasisSql(false, true));
    expect(registryVisibilitySql(true, true)).toBe(requestBasisSql(true, true));
    // The channel branch is present in both variants, and only the document clause differs.
    expect(requestBasisSql(false, true)).toContain('request_channel_origins');
    expect(requestBasisSql(true, true)).toContain('request_channel_origins');
    expect(requestBasisSql(true, true)).toContain('document.current_version_id');
    expect(requestBasisSql(false, true)).not.toContain('document.current_version_id');
    // Three branches, one predicate: the manual and channel branches are both present.
    expect(requestBasisSql(false, true)).toContain('manual.valid_until');
    expect(requestBasisSql(false, true)).toContain('origin.request_id = request.id');
  });

  it('starts the review of a channel request from NEW', async () => {
    // The C-row creates in NEW; the existing S-row must take it to MANAGER_REVIEW.
    const workflowVersion = 'wf-r2-p05-v1';
    const create = decide({ workflowVersion, command: 'CreateRepair', actor: 'C', status: null, type: null,
      branch: 'MESSENGER' });
    expect(create.decision).toBe('EXECUTABLE');
    expect(create.target).toBe('NEW');
    const review = decide({ workflowVersion, command: 'StartReview', actor: 'S', status: 'NEW', type: 'REPAIR',
      branch: 'MESSENGER' });
    expect(review.decision).toBe('EXECUTABLE');
    expect(review.target).toBe('MANAGER_REVIEW');
    // And the transition is real: the created request is in NEW, ready for the review.
    const facts = await channelRequest();
    const { rows: [row] } = await fixture.migrator.query<{ status: string }>(
      'SELECT status FROM foundation.requests WHERE id=$1', [facts.requestId]);
    expect(row?.status).toBe('NEW');
  });

  it('keeps the channel workflow row isolated by its actor set', () => {
    // D5: no versioning, so the row's safety rests on its shape. The exhaustive F/S
    // non-leak sweep lives in `p07-workflow-compat.test.ts`; what belongs HERE is the
    // shape the CRM depends on: exactly one channel row, C only, creating in NEW.
    const channelRows = REGISTRY.filter((spec) => spec.command === 'CreateRepair'
      && spec.actors.length === 1 && spec.actors[0] === 'C');
    expect(channelRows).toHaveLength(1);
    const row = channelRows[0];
    expect(row?.command).toBe('CreateRepair');
    expect(row?.actors).toEqual(['C']);
    expect(row?.to).toEqual(['NEW']);
    expect(row?.branch).toBe('MESSENGER');
    expect(row?.from).toBeNull();
    // No P05 row names C, so widening an existing row instead of adding this one is a
    // different shape and fails here.
    expect(REGISTRY.filter((spec) => spec.command === 'CreateRepair'
      && spec.actors.includes('C') && spec.actors.length > 1)).toHaveLength(0);
    // And the S row that moves it out of NEW is the pre-existing one, unmodified.
    const review = REGISTRY.filter((spec) => spec.command === 'StartReview' && spec.actors.includes('S'));
    expect(review).toHaveLength(1);
    expect(review[0]?.from).toEqual(['NEW', 'CALLBACK_REQUIRED']);
    expect(review[0]?.to).toEqual(['MANAGER_REVIEW']);
  });

  it('keeps a channel request out of the phone search', async () => {
    // `livePhonePermission` requires contact_mode='PHONE' and a live GIVEN; a channel
    // request has MESSENGER, so a phone search can never surface it (core §9.3).
    const facts = await channelRequest();
    const { rows: [row] } = await fixture.migrator.query<{ permitted: boolean }>(`SELECT coalesce((
      SELECT EXISTS (
        SELECT FROM foundation.request_preference_revisions AS preference
        JOIN foundation.phone_permission_events AS permission ON permission.request_id=preference.request_id
        WHERE preference.request_id=request.id AND preference.id=request.current_preference_revision_id
          AND preference.contact_mode='PHONE' AND permission.contact_revision_id=request.current_contact_revision_id
          AND permission.purpose='REQUEST_SERVICE_CALL' AND permission.action='GIVEN'
          AND NOT EXISTS (SELECT FROM foundation.phone_permission_events AS revoked
            WHERE revoked.supersedes_given_id=permission.id)
      )),false) AS permitted
      FROM foundation.requests AS request WHERE request.id=$1`, [facts.requestId]);
    expect(row?.permitted).toBe(false);
    // The visibility predicate still admits it: "visible in the CRM" is not "callable".
    expect(await visible(facts.requestId, false)).toBe(true);
  });

  it('projects the provider from the origin, and the card keeps actor C', async () => {
    // The registry filter and the card both read the provider from the origin for a
    // channel request, because there is no `request_channel_choices` row.
    const facts = await channelRequest();
    const { rows: [row] } = await fixture.migrator.query<{ provider: string | null; choice: number }>(`
      SELECT coalesce(choice.provider,origin.provider) AS provider,
        (SELECT count(*) FROM foundation.request_channel_choices c WHERE c.request_id=request.id)::int AS choice
      FROM foundation.requests AS request
      LEFT JOIN foundation.request_channel_choices AS choice ON choice.request_id=request.id
      LEFT JOIN foundation.request_channel_origins AS origin ON origin.request_id=request.id
      WHERE request.id=$1`, [facts.requestId]);
    expect(row).toEqual({ provider: 'TG', choice: 0 });
    // The timeline admits the C actor class, so the card shows its own creation event.
    const { rows: events } = await fixture.migrator.query<{ actor: string }>(
      'SELECT actor_type AS actor FROM foundation.request_events WHERE request_id=$1', [facts.requestId]);
    expect(events.map((event) => event.actor)).toEqual(['C']);
  });
});

p07DatabaseIntegration('P07 channel request: card and review', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ChannelSubmitPorts;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
    ports = {
      ring: KEYS, keySlots: snapshots.keySlots, policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
          type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone,
          input.form.preferredWindows ?? []);
      },
    };
  });
  afterAll(async () => { await fixture.close(); });

  async function created(): Promise<{ requestId: string; publicNumber: string }> {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    const receipt = await fixture.asRuntime(async (client: PoolClient) => {
      const outcome = await applyChannelSubmit(client, ports, {
        channel: { provider: 'TG', connectionId: connection.id, subject, displayName: 'Иван',
          environment: ENVIRONMENT },
        proof: { provider: 'TG', connectionId: connection.id, subject, method: 'TG_CONTACT_REQUEST', number: raw,
          payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(Date.now() - 60_000).toISOString(),
          admission: { receivedAt: new Date(Date.now() - 30_000).toISOString(),
            validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
          senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } },
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Стиральная машина' },
          fault: { faultIds: [catalog.faultId], description: 'Не сливает воду' },
          address: { street: 'Ленина', building: '1' },
          noCall: true,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });
    return { requestId: receipt.requestId, publicNumber: receipt.publicNumber };
  }

  it('resolves a CHANNEL basis through the staff path instead of refusing it', async () => {
    // This is the defect the audit found: a channel request has no session edge, so the
    // old "edge-or-manual" dispatch sent it to the manual branch and returned NOT_READY,
    // making the card, the timeline and StartReview unreachable.
    const { requestId } = await created();
    const { requestRow } = await import('../src/requests/intake/store.js');
    const basis = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      // No edge: exactly the shape that used to be mis-dispatched.
      return await resolveStaffBasis(client, row, undefined, undefined, true);
    });
    expect(basis.historical).toBe(true);
    expect(basis.current).toBe(true);
    // A live consent has no time limit; that is not the same as absent evidence.
    expect(basis.expiresAtMs).toBeNull();
    expect(basis.manualEvidence).toBeUndefined();
    expect(await basis.historicalLive()).toBe(true);
  });

  it('reads the card of a channel request with its provider', async () => {
    const { requestId, publicNumber } = await created();
    const { requestRow } = await import('../src/requests/intake/store.js');
    const card = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await readCard(client, row, true);
    });
    expect(card.publicNumber).toBe(publicNumber);
    expect(card.status).toBe('NEW');
    expect(card.branch).toBe('MESSENGER');
    expect(card.contactMode).toBe('CHANNEL');
    // The provider comes from the origin, because there is no choice row.
    expect(card.provider).toBe('TG');
    expect(card.channel).toEqual({ provider: 'TG' });
  });

  it('shows the channel request timeline, admitting its C creation event', async () => {
    const { requestId } = await created();
    const { requestRow } = await import('../src/requests/intake/store.js');
    const timeline = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await readTimeline(client, row, true);
    });
    // Before 01c this refused with NOT_READY, because 'C' was not an accepted actor.
    expect(timeline.items).toHaveLength(1);
    const [createdEvent] = timeline.items;
    if (!createdEvent) { throw new Error('missing channel creation event'); }
    const { createdAt, ...projection } = createdEvent;
    expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u);
    expect(projection).toEqual({ version: 1, command: 'CreateRepair', actorKind: 'C', actorChannel: 'TG' });
  });

  it('allows StartReview on the channel request from NEW', async () => {
    // The workflow decision is the authority; this asserts it against the REAL row the
    // write path produced, not against a synthetic status.
    const { requestId } = await created();
    const { requestRow } = await import('../src/requests/intake/store.js');
    const outcome = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      const { rows: [pkg] } = await client.query<{ workflow_version: string }>(
        'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [row.workflow_package_id]);
      const branch = await readContactMode(client, row);
      return decide({ workflowVersion: pkg?.workflow_version ?? '', command: 'StartReview', actor: 'S',
        status: row.status, type: row.type, branch });
    });
    expect(outcome.decision).toBe('EXECUTABLE');
    expect(outcome.target).toBe('MANAGER_REVIEW');
  });
});

/**
 * The staff basis must NEVER turn a stale basis into `NOT_FOUND`.
 *
 * These are the cases the audit found uncovered: the CRM contract is that a request
 * whose legal basis has lapsed stays READABLE in a restricted form (200, version only)
 * and that a command against it is refused with `CONSENT_REQUIRED`. A 404 would both
 * change P05 behaviour and forbid the closing commands P05 allows on such a request.
 */
p07DatabaseIntegration('P07 staff basis: stale and revoked bases', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  /** A bare request plus a manual evidence row whose window is already closed. */
  async function manualRequest(input: { readonly expired: boolean }): Promise<string> {
    const { createRequestWithEvent } = await import('./p07-fixture.js');
    const requestId = await createRequestWithEvent(fixture);
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.request_staff_evidence
          (id,request_id,staff_id,purpose,procedure_revision,valid_until)
        VALUES ($1,$2,$3,'MANUAL_INTAKE','synthetic-procedure',
          clock_timestamp() + ($4::int || ' minutes')::interval)`,
      [randomUUID(), requestId, fixture.staffId, input.expired ? -5 : 15]);
    });
    return requestId;
  }

  it('reports a STALE manual basis as historical:false, never as NOT_FOUND', async () => {
    const requestId = await manualRequest({ expired: true });
    const { requestRow } = await import('../src/requests/intake/store.js');
    const basis = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await resolveStaffBasis(client, row, undefined, undefined, true);
    });
    // P05 behaviour: the request stays readable, restricted.
    expect(basis.historical).toBe(false);
    expect(basis.current).toBe(false);
    // The evidence itself is reported, so the CRM can show why it is restricted.
    expect(basis.manualEvidence).toBeDefined();
    expect(basis.expiresAtMs).not.toBeNull();
  });

  it('reports a live manual basis as historical:true when the evidence port confirms it', async () => {
    const requestId = await manualRequest({ expired: false });
    const { requestRow } = await import('../src/requests/intake/store.js');
    // A trusted port is what turns a row into a verdict; without one the row alone is
    // not evidence, which the next test pins down.
    const port = {
      verify: (_client: PoolClient, input: { readonly id: string; readonly staffId: string;
        readonly purpose: string; readonly target: string; readonly canonicalIntent: string }) =>
        Promise.resolve({ id: input.id, procedureRevision: 'synthetic-procedure',
          validUntil: new Date(Date.now() + 600_000) }),
      isCurrent: () => Promise.resolve(true),
    };
    const basis = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await resolveStaffBasis(client, row, undefined, port, true);
    });
    expect(basis.historical).toBe(true);
    expect(basis.current).toBe(true);
    expect(basis.manualEvidence).toBeDefined();
  });

  it('reports a live manual basis as historical:false without an evidence port', async () => {
    // staffEvidenceLive requires a trusted port: a row alone is not a verdict.
    const requestId = await manualRequest({ expired: false });
    const { requestRow } = await import('../src/requests/intake/store.js');
    const basis = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await resolveStaffBasis(client, row, undefined, undefined, true);
    });
    expect(basis.historical).toBe(false);
    expect(basis.manualEvidence).toBeDefined();
  });

  it('refuses a request with no reviewed basis at all', async () => {
    // No session edge, no origin, no manual evidence: nothing to read it under.
    const { createRequestWithEvent } = await import('./p07-fixture.js');
    const bare = await createRequestWithEvent(fixture);
    const { requestRow } = await import('../src/requests/intake/store.js');
    expect(await refusalOf(() => fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, bare, false);
      if (!row) { throw new Error('missing request'); }
      return await resolveStaffBasis(client, row, undefined, undefined, true);
    }))).toBe('NOT_FOUND');
  });

  it('returns restricted staff basis after channel consent is revoked', async () => {
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    const connection = await createConnection(fixture.migrator, { provider: 'TG', environment: ENVIRONMENT });
    const catalog = await createCatalog(fixture);
    const ports: ChannelSubmitPorts = {
      ring: KEYS, keySlots: snapshots.keySlots, policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
          type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone,
          input.form.preferredWindows ?? []);
      },
    };
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const receipt = await fixture.asRuntime(async (client: PoolClient) => {
      const outcome = await applyChannelSubmit(client, ports, {
        channel: { provider: 'TG', connectionId: connection.id, subject, displayName: 'Иван',
          environment: ENVIRONMENT },
        proof: { provider: 'TG', connectionId: connection.id, subject, method: 'TG_CONTACT_REQUEST',
          number: `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
          payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(Date.now() - 60_000).toISOString(),
          admission: { receivedAt: new Date(Date.now() - 30_000).toISOString(),
            validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
          senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } },
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Стиральная машина' },
          fault: { faultIds: [catalog.faultId], description: 'Не сливает воду' },
          address: { street: 'Ленина', building: '1' },
          noCall: true,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });
    const { requestRow } = await import('../src/requests/intake/store.js');
    const live = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, receipt.requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await resolveStaffBasis(client, row, undefined, undefined, true);
    });
    expect(live.historical).toBe(true);
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.consent_records
        (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
        SELECT $2,c.channel_endpoint_id,c.document_id,c.document_version_id,c.purpose,'REVOKED',c.legal_basis,c.source,$3,c.id
        FROM foundation.request_channel_origins o JOIN foundation.consent_records c ON c.id=o.consent_id
        WHERE o.request_id=$1`, [receipt.requestId,randomUUID(),randomUUID()]);
    });
    const stale = await fixture.asRuntime(async (client: PoolClient) => {
      const row = await requestRow(client, receipt.requestId, false);
      if (!row) { throw new Error('missing request'); }
      return await resolveStaffBasis(client, row, undefined, undefined, true);
    });
    // Still readable, restricted — not a 404.
    expect(stale.historical).toBe(false);
    expect(stale.current).toBe(false);
  });
});

/**
 * The 01c criterion names three surfaces that must agree on one snapshot:
 * "реестр, поиск, счётчик". The registry and the card are covered above; these two
 * tests close the remaining pair.
 */
p07DatabaseIntegration('P07 channel request: dashboard counter and search write', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let catalog: { categoryId: string; faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
  });
  afterAll(async () => { await fixture.close(); });

  function portsWith(search: NonNullable<ChannelSubmitPorts['search']> | undefined): ChannelSubmitPorts {
    return {
      ring: KEYS, keySlots: snapshots.keySlots, policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
          type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone,
          input.form.preferredWindows ?? []);
      },
      ...(search === undefined ? {} : { search }),
    };
  }

  async function submitWith(ports: ChannelSubmitPorts, displayName: string | undefined,
    number: string): Promise<string> {
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const receipt = await fixture.asRuntime(async (client: PoolClient) => {
      const outcome = await applyChannelSubmit(client, ports, {
        channel: { provider: 'TG', connectionId: connection.id, subject,
          ...(displayName === undefined ? {} : { displayName }), environment: ENVIRONMENT },
        proof: { provider: 'TG', connectionId: connection.id, subject, method: 'TG_CONTACT_REQUEST', number,
          payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(Date.now() - 60_000).toISOString(),
          admission: { receivedAt: new Date(Date.now() - 30_000).toISOString(),
            validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
          senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } },
        idempotencyKey: randomUUID(),
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Стиральная машина' },
          fault: { faultIds: [catalog.faultId], description: 'Не сливает воду' },
          address: { street: 'Ленина', building: '1' },
          noCall: true,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });
    return receipt.requestId;
  }

  it('counts the channel request in the dashboard new-requests queue', async () => {
    // The counter reads the SAME predicate as the registry, so a request visible in the
    // list must be counted here too; a request counted but not listable would be worse
    // than either failure alone.
    const requestId = await submitWith(portsWith(undefined), 'Иван', `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`);
    const material = await fixture.asRuntime(async (client: PoolClient) => {
      const city = await currentCity(client);
      return await captureDashboard(client, city, undefined, true);
    });
    expect(material.queues.newRequests.map((item) => item.id)).toContain(requestId);
    // It is also "created today", because it was created now.
    expect(material.queues.createdToday.map((item) => item.id)).toContain(requestId);
    // A channel request never lands in the callback queue: it has no phone permission.
    expect(material.queues.callbackRequired.map((item) => item.id)).not.toContain(requestId);
  });

  it('writes the search token with the name and WITHOUT the phone', async () => {
    // §7.2/§7.4: a channel request is findable by name and never by phone, because the
    // index is written with `phoneEnabled=false`. The port records the exact arguments,
    // which is the whole contract at this seam: the index itself treats `false` the same
    // way it already does for a MESSENGER form request.
    const calls: { name: string; phone: string; granted: boolean }[] = [];
    const search = {
      setContact: (_client: PoolClient, _row: unknown, contact: { name: string; phone: string },
        granted: boolean) => { calls.push({ ...contact, granted }); return Promise.resolve(); },
    };
    const raw = `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
    await submitWith(portsWith(search), 'Иван', raw);
    expect(calls).toHaveLength(1);
    // The phone is stored on the request but never indexed: `granted` is the flag the
    // index turns into `phone_token`.
    expect(calls[0]?.granted).toBe(false);
    expect(calls[0]?.phone).toBe(raw);
    expect(calls[0]?.name).toBe('Иван');
  });

  it('uses the fallback name when the platform profile has none', async () => {
    // A display name is optional; the index column is NOT NULL, so the service must
    // substitute the documented fallback instead of writing an empty token.
    const calls: { name: string }[] = [];
    const search = {
      setContact: (_client: PoolClient, _row: unknown, contact: { name: string }) =>
        { calls.push({ name: contact.name }); return Promise.resolve(); },
    };
    await submitWith(portsWith(search), undefined, `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('Клиент канала');
  });
});
