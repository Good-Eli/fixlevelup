import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { openClientIntakeDraft } from '../src/files/client-files/draft.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import {
  admitReadyAttachments, captureReadyPreliminaryFiles, lockAttachmentRuntime,
  transferReadyPreliminaryFiles,
} from '../src/files/file-access/ready-attachment.js';
import { P07_036_TABLES } from '../src/files/file-restore/p05-inventory.js';
import { P07_037_RESTORE_INVENTORY, P07_04_RESTORE_INVENTORY } from '../src/files/file-restore/p07-client-restore.js';
import { fenceRead } from '../src/catalog/transaction.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup, revokeInvitation } from '../src/history/invitations/service.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { canonicalJson } from '../src/infrastructure/admission/proof.js';
import { loadPreliminaryKeyAvailability, runPreliminaryMaintenance } from '../src/infrastructure/database/preliminary-maintenance.js';
import { loadKeyring } from '../src/requests/crypto/keyring.js';
import type { KeyPurpose, KeyringConfig } from '../src/requests/crypto/keyring.js';
import { openManagedPayload, sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadCiphertext } from '../src/requests/crypto/payload-cipher.js';
import { openPayloadKeyDirectory } from '../src/requests/crypto/payload-key-directory.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { capturePayloadKeyBackup, restorePayloadKeyBackup } from '../src/requests/crypto/payload-key-recovery.js';
import { openPreliminaryDraft } from '../src/requests/crypto/preliminary-envelope.js';
import type { SealedPreliminary } from '../src/requests/crypto/preliminary-envelope.js';
import { digestMatches, normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { activeReference, confirmEvidence, geoFence, staffEvidenceLive } from '../src/requests/intake/basis.js';
import type { StaffEvidencePort, StaffEvidencePurpose } from '../src/requests/intake/basis.js';
import { applyChannelSubmit, lockNumber, resolveIdentity } from '../src/requests/intake/channel.js';
import {
  claimChannelLink, confirmChannelLink, issueChannelLink, readChannelLink, spendClaimAttempt,
} from '../src/requests/intake/channel-link.js';
import type { ChannelLinkIssueResult, ChannelLinkPorts } from '../src/requests/intake/channel-link.js';
import {
  checkedReceipt, findManualEvent, lockStaffCommandKey, replayReceipt, requestRepresentation, writeEffect,
} from '../src/requests/intake/effects.js';
import type { Actor, CommandIdentity } from '../src/requests/intake/effects.js';
import { deny } from '../src/requests/intake/errors.js';
import {
  bindPhoneEndpoint, createPreliminary, issuePhoneLink, listPreliminary, redeemPreliminary,
} from '../src/requests/intake/preliminary.js';
import type { ConvertedRequestWriter } from '../src/requests/intake/preliminary.js';
import {
  createRequestRow, insertStaffEvidence, requestRow, writeAddress, writeAppliance, writeContact,
  writePhone, writePreference,
} from '../src/requests/intake/store.js';
import type { Snapshots } from '../src/requests/intake/store.js';
import { decide } from '../src/requests/workflow/registry.js';
import type { SingleCityContext } from '../src/settings/geography/city-context.js';
import { publishLegalDocumentVersion } from '../src/settings/legal/index.js';
import { decodeP05ManualRequest, P05DecodeError } from '@fixlevelup/p03-contracts/p05';
import type { P05ManualRepairRequest } from '@fixlevelup/p03-contracts/p05';
import { decodeP07VisitWindows } from '@fixlevelup/p03-contracts/p07';
import { p07FixtureMigrations, verifyOperatorMigrationHistory } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase, syntheticLabMode } from './owned-test-database.js';
import { createSyntheticKeySlots } from './p05-key-slot-fixture.js';
import { attestDisposableFixture } from './p05-request-fixtures.js';
import { png, seedReadFixture, wireStore } from './file-lifecycle-fixture.js';
import { newConsentedAnchor, proof } from './file-reservations-fixture.js';
import type { FileReservationsFixture } from './file-reservations-fixture.js';
import {
  bindEndpoint, createCatalog, createChannelConsent, createConnection, createEndpoint, createProof,
  createRequestWithEvent, seedWaitingRequest, sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture, Sql } from './p07-fixture.js';
import {
  createHistoryAudit, createTestClientFileLedger, createTestClientFileSanitizer,
  createTestClientFileStorage, makeProof as make04Proof, seedChannelConnection,
} from './p07-04-test-helpers.js';
import {
  channelContext, channelProof, createDraftBasis, createFormSession, harness,
  sampleDraft, syntheticNumber as freshNumber,
} from './p07-preliminary-fixture.js';

/**
 * The archive proof needs the lab's `pg_dump`/`pg_restore` at `/opt/p05-lab/bin`, which
 * exist only in the Linux lab image. The platform is part of the gate ON PURPOSE: with
 * only the env flags, a Windows synthetic lab would enter `describe` and then throw
 * "Invalid P07 archive lab binding" from `pgArchive` — a FAILURE dressed as an
 * environment problem. Skipping here is honest, and the CI gate (`--skipped 0`) is what
 * makes the skip unacceptable there.
 */
const linuxLab = process.platform === 'linux';
const enabled = linuxLab && syntheticLabMode()
  && process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] === '1';
const databasePattern = /^fixlevelup_configuration_test_[a-f0-9]{24}$/u;
const connection = { host: '127.0.0.1', port: 55432, user: 'fixlevelup_migrator' };
const environment = 'SYNTHETIC';
const syntheticNumber = '+12025550123';
const linkTtlMs = 30 * 60 * 1000;
const fileEpoch = { namespace: randomUUID(), epoch: 1n };

async function attestOwnedDatabase(client: Sql, database: string): Promise<string> {
  if (!databasePattern.test(database) || await attestDisposableFixture(client) !== database) {
    throw new Error('Invalid P07 archive database');
  }
  const { rows: [fact] } = await client.query<{ oid: string }>(`SELECT oid::text AS oid FROM pg_catalog.pg_database
    WHERE datname=current_database() AND datdba=current_user::regrole`);
  if (!fact) { throw new Error('Missing P07 archive database ownership'); }
  return fact.oid;
}

function pgArchive(tool: 'pg_dump' | 'pg_restore', database: string, args: readonly string[], input?: Buffer): Buffer {
  const runId = process.env['FIXLEVELUP_SESSION_RUN_ID'] ?? '';
  if (!enabled || process.platform !== 'linux' || !databasePattern.test(database) || !/^[a-f0-9]{12}$/u.test(runId)) {
    throw new Error('Invalid P07 archive lab binding');
  }
  const result = spawnSync(`/opt/p05-lab/bin/${tool}`, ['--no-password', `--dbname=${database}`, ...args], {
    env: { LANG: 'C.UTF-8', LD_LIBRARY_PATH: '/opt/p05-lab/lib', PGHOST: connection.host,
      PGPORT: String(connection.port), PGAPPNAME: `fixlevelup-p05s4-${runId}`, PGUSER: connection.user,
      PGPASSWORD: fixtureCredentials().migrator, PGCONNECT_TIMEOUT: '5', PGTZ: 'UTC' },
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000, maxBuffer: 8 * 1024 * 1024, input,
  });
  // An error may contain archive bytes or process details.
  if (result.status !== 0 || result.error !== undefined || !Buffer.isBuffer(result.stdout)) {
    throw new Error(`P07 archive ${tool} failed`);
  }
  return result.stdout;
}

async function revokeConsent(db: Sql, consentId: string): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.consent_records
    (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
    SELECT $1,channel_endpoint_id,document_id,document_version_id,purpose,'REVOKED',legal_basis,'CHANNEL',$2,id
    FROM foundation.consent_records WHERE id=$3`, [id, randomUUID(), consentId]);
  return id;
}

/**
 * The F-link ports of this composition.
 *
 * Readiness and E permits describe the active synthetic connection. The consent port
 * reads the current document so claim and confirmation agree on the accepted version.
 */
function linkPorts(fixture: Pick<P07Fixture, 'policyId' | 'consentDocumentId'>,
  ring: KeyringConfig, keySlots: PayloadKeySlots): ChannelLinkPorts {
  return {
    ring, keySlots, environment,
    // The archived connection is a SYNTHETIC one, and the channel namespace is the
    // platform fact `lockConnection` compares with it.
    channelEnvironment: 'SYNTHETIC',
    activityPolicy: () => ({ months: 6, revision: 'p07-restore' }),
    policyId: fixture.policyId,
    workflow: async (client: PoolClient, policyId: string) => {
      const { rows: [row] } = await client.query<{ workflow_version: string }>(
        'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [policyId]);
      return row?.workflow_version ?? 'wf-r2-p05-v1';
    },
    linkTtlMs, claimAttempts: 5,
    permits: () => Promise.resolve({ platform: true, optIn: true }),
    readiness: async (client: PoolClient) => {
      const { rows: [row] } = await client.query<{ id: string }>(`SELECT id
        FROM foundation.channel_connections WHERE environment=$1 AND state='ACTIVE'
        ORDER BY created_at, id LIMIT 1`, [environment]);
      return row === undefined ? undefined : { connectionId: row.id };
    },
    consentDocumentVersion: async (client: PoolClient) => {
      const { rows: [row] } = await client.query<{ current_version_id: string }>(
        'SELECT current_version_id FROM foundation.legal_documents WHERE id=$1', [fixture.consentDocumentId]);
      return row?.current_version_id ?? '';
    },
    syntheticChannel: (channel) => channel.environment === 'SYNTHETIC',
  };
}

/** The READY-attachment budget of this composition; the port owns the rest of the proof. */
function attachmentRuntime() {
  return { epoch: fileEpoch, policy: { mode: 'local-synthetic' as const,
    expiresAt: new Date(Date.now() + 120_000), maxAccessAgeMs: 120_000, maxFiles: 4, maxBytes: 65_536 } };
}

/**
 * One evidence act as the reviewed procedure issuer records it.
 *
 * `RequestIntake.submitStaffInTransaction` obtains both acts of a phone repair
 * (`MANUAL_INTAKE` and `PHONE_GIVE`) through `StaffEvidencePort`, whose every member is
 * bound by the issuer — `canonicalJson` of the exact command body, the exact
 * `cityId`/`cityVersionId`/`sourceVersionId`/`operation`/`key` target and the staff id.
 * This map is that issuer: it is filled BEFORE the conversion, so a body or target the
 * real writer produces differently is refused by `confirmEvidence`, not rubber-stamped.
 */
interface IssuedEvidence {
  readonly id: string; readonly purpose: StaffEvidencePurpose; readonly staffId: string;
  readonly target: string; readonly canonicalIntent: string; readonly procedureRevision: string;
  readonly validUntil: Date;
}

function evidenceIssuer(issued: Map<string, IssuedEvidence>): StaffEvidencePort {
  return {
    verify: (_client, expected) => {
      const found = issued.get(expected.id);
      return Promise.resolve(found?.purpose === expected.purpose && found.staffId === expected.staffId
        && found.target === expected.target && found.canonicalIntent === expected.canonicalIntent
        ? found : undefined);
    },
    isCurrent: (_client, evidence) =>
      Promise.resolve(issued.get(evidence.id)?.procedureRevision === evidence.procedureRevision),
  };
}

/** The city row a STAFF command is authorized against, read exactly as the service reads it. */
async function staffCity(client: PoolClient, cityId: string, cityVersionId: string): Promise<SingleCityContext> {
  const { rows: [version] } = await client.query<{ id: string; timezone: string }>(`SELECT v.id,v.timezone
    FROM foundation.service_city_versions v JOIN foundation.service_cities c ON c.id=v.city_id
    WHERE c.id=$1 AND v.id=$2`, [cityId, cityVersionId]);
  return version === undefined
    ? deny('NOT_FOUND')
    : { cityId, cityVersionId: version.id, timezone: version.timezone };
}

/** The workflow version the reviewed package of this composition pins. */
async function policyWorkflow(client: PoolClient, policyId: string): Promise<string> {
  const { rows: [row] } = await client.query<{ workflow_version: string }>(
    'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [policyId]);
  return row?.workflow_version ?? deny('REQUEST_RULES_UNAVAILABLE');
}

/**
 * The writer `RequestIntake.redeemPreliminary` supplies to the conversion.
 *
 * The conversion module owns the draft, the contact and the `p07_03` marker; the request
 * aggregate has exactly ONE writer, and in the composition that writer is
 * `RequestIntake.submitStaffInTransaction` (service.ts, the `redeemPreliminary` callback),
 * which builds a STAFF `CreateRepair` through `create`: the same `decodeP05ManualRequest`
 * mapping, the same workflow `decide`, the same live source reference, the same two
 * evidence acts, the same store writers (which seal the payload cells with the ring and
 * publish their key slots), the same `writeEffect`/`writePhone` pair and the same final
 * `SET CONSTRAINTS ALL IMMEDIATE`.
 *
 * `RequestIntake` itself cannot be constructed here — it requires a launcher-minted
 * `ProcessAuthorization` — so this is the deepest level at which the real writer is
 * reachable, exactly as `p07-channel-sequence-db` reaches `applyChannelSubmit`. The one
 * step that is NOT repeated is `staff.authorizeCity`: it is the caller's P05
 * authorization, and the test has no P05 session to prove it with. Nothing else is
 * skipped, and every row below is written by the production writer, not by an INSERT
 * that has to invent the payload cells.
 */
function conversionWriter(options: {
  readonly fixture: P07Fixture;
  readonly snapshots: Snapshots;
  readonly evidence: StaffEvidencePort;
  readonly evidenceId: string;
  readonly phoneEvidenceId: string;
}): ConvertedRequestWriter {
  const { fixture, snapshots, evidence, evidenceId, phoneEvidenceId } = options;
  return async (client, input) => {
    if (input.basis === undefined) { return deny('NOT_READY'); }
    let body: P05ManualRepairRequest;
    try {
      const decoded = decodeP05ManualRequest({ type: 'REPAIR', sourceEntryId: input.basis.sourceEntryId,
        evidenceId, contact: { mode: 'PHONE', name: input.contact.name, phone: input.contact.phone,
          phonePermission: true, phoneEvidenceId }, address: input.draft.address,
        appliance: input.draft.appliance, fault: input.draft.fault });
      if (decoded.type !== 'REPAIR' || decoded.contact.mode !== 'PHONE') { return deny('UNPROCESSABLE'); }
      body = decoded;
    } catch (error) {
      if (error instanceof P05DecodeError) { return deny('UNPROCESSABLE'); }
      throw error;
    }
    const preferredWindows = decodeP07VisitWindows(input.draft.preferredWindows);
    // The order of `submitStaffInTransaction`: both fences, then the command lock, then
    // the replay lookup, then the one `create`.
    await fenceRead(client);
    await geoFence(client);
    const city = await staffCity(client, input.cityId, input.basis.cityVersionId);
    const actor: Actor = { kind: 'STAFF', id: input.staffId };
    const cmd: CommandIdentity = { actor, command: 'CreateRepair', key: input.key, target: null, match: null, body };
    await lockStaffCommandKey(client, actor, 'CreateManualRequest', input.key);
    const known = await findManualEvent(client, cmd);
    if (known) {
      const row = await requestRow(client, known.request_id, false);
      if (!row) { return deny('NOT_READY'); }
      return replayReceipt(snapshots.ring, cmd, await checkedReceipt(client, row, known.id));
    }
    if (decide({ workflowVersion: await policyWorkflow(client, fixture.policyId), command: 'CreateRepair',
      actor: 'S', status: null, type: null, branch: 'PHONE' }).decision !== 'EXECUTABLE') {
      return deny('CONFLICT');
    }
    const source = await activeReference(client, 'REQUEST_SOURCE', body.sourceEntryId);
    if (source.versionId !== input.basis.sourceVersionId) { return deny('CONFLICT'); }
    const evidenceTarget = canonicalJson({ cityId: city.cityId, cityVersionId: city.cityVersionId,
      sourceVersionId: source.versionId, operation: cmd.command, key: cmd.key });
    const canonicalIntent = canonicalJson(body);
    const manual = await confirmEvidence(client, evidence, { id: evidenceId, staffId: input.staffId,
      purpose: 'MANUAL_INTAKE', target: evidenceTarget, canonicalIntent });
    const phone = await confirmEvidence(client, evidence, { id: phoneEvidenceId, staffId: input.staffId,
      purpose: 'PHONE_GIVE', target: evidenceTarget, canonicalIntent });
    const ids = { contact: randomUUID(), preference: randomUUID(), address: randomUUID(),
      appliance: randomUUID(), assessment: null };
    const row = await createRequestRow(client, { id: randomUUID(), customerId: randomUUID(),
      cityId: city.cityId, cityVersionId: city.cityVersionId, policyId: fixture.policyId,
      type: 'REPAIR', status: 'NEW', revisions: ids });
    await writeContact(client, snapshots, row.id, ids.contact, 1, 'PHONE', body.contact);
    await writeAddress(client, snapshots, row, ids.address, 1, body.address);
    await writeAppliance(client, snapshots, row.id, ids.appliance, 1, body.appliance, body.fault);
    await writePreference(client, row.id, ids.preference, 1, 'PHONE', city.timezone, body.urgency,
      body.preferredVisit, preferredWindows);
    await client.query(`INSERT INTO foundation.request_intake_provenance
      (request_id,source_entry_id,source_version_id,callback_entry_id,callback_version_id)
      VALUES ($1,$2,$3,$4,$5)`, [row.id, source.entryId, source.versionId, null, null]);
    await insertStaffEvidence(client, row.id, input.staffId, 'MANUAL_INTAKE', manual);
    await insertStaffEvidence(client, row.id, input.staffId, 'PHONE_GIVE', phone);
    const eventId = randomUUID();
    const receipt = await writeEffect(client, snapshots.ring, row, cmd, eventId, randomUUID(), input.extraDetails);
    await writePhone(client, row, eventId, 'GIVEN', randomUUID(), phone.id);
    // NO flush here: the deferred guards need the conversion edge, which the command
    // writes only after this writer returns. The caller flushes in `finalize`.
    for (const proof of [manual, phone]) {
      if (!await staffEvidenceLive(client, evidence, proof)) { return deny('FORBIDDEN'); }
    }
    return receipt;
  };
}

async function etagOf(client: PoolClient, requestId: string, kind: 'F' | 'C' | 'STAFF'): Promise<string> {
  const row = await requestRow(client, requestId, false);
  if (!row) { throw new Error('Missing archived request'); }
  return requestRepresentation(kind, row, true).etag;
}

/**
 * A ring whose PAYLOAD_KEK the restored environment does NOT have.
 *
 * A draft sealed under it is a LIVE draft — `purge_after` a week ahead — that nobody can
 * open. That is exactly the state §5/D13 calls "нечитаемая строка": the TTL pass cannot
 * erase it (its window has not passed) and no manager can convert it, so a restore that
 * only handles the deadline leaves a draft in the queue that fails on every use.
 */
function orphanRing(): KeyringConfig {
  const key = (keyId: string, purpose: KeyPurpose) => ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-99', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST'), key('code-2026-01', 'PRELIMINARY_CODE_HMAC')],
  activeKeyId: 'payload-2026-99', activeHmacKeyId: 'hmac-2026-01',
  activeNumberDigestKeyId: 'digest-2026-01', activePreliminaryCodeKeyId: 'code-2026-01' };
}

async function archivePreliminary(fixture: P07Fixture) {
  const h = harness(fixture, await createDraftBasis(fixture));
  const owner = await createFormSession(fixture);
  const plaintext = sampleDraft(fixture, owner.consentId, h.basis.categoryId);
  const create = async () => await fixture.asRuntime((client) => createPreliminary(client, h.ports(),
    { key: randomUUID(), sessionId: owner.sessionId, sessionRecheck: () => Promise.resolve(new Date()), draft: plaintext }));
  const live = await create();
  const erased = await create();
  const due = await create();
  // The fourth draft is LIVE and sealed under a key this environment does not hold: no
  // TTL applies to it, so only the keyring can say that it is unreadable.
  const orphan = harness(fixture, h.basis, { ring: orphanRing() });
  const orphanOwner = await createFormSession(fixture);
  const unreadable = await fixture.asRuntime((client) => createPreliminary(client, orphan.ports(), {
    key: randomUUID(), sessionId: orphanOwner.sessionId, sessionRecheck: () => Promise.resolve(new Date()),
    draft: sampleDraft(fixture, orphanOwner.consentId, h.basis.categoryId) }));
  await fixture.basis(async (client) => {
    await client.query('ALTER TABLE foundation.intake_preliminary_requests DISABLE TRIGGER intake_preliminary_requests_guard');
    await client.query(`UPDATE foundation.intake_preliminary_requests SET
      created_at=clock_timestamp()-interval '8 days',purge_after=clock_timestamp()-interval '1 day' WHERE id=ANY($1::uuid[])`,
    [[erased.preliminaryId, due.preliminaryId]]);
    await client.query('ALTER TABLE foundation.intake_preliminary_requests ENABLE TRIGGER intake_preliminary_requests_guard');
  });
  expect((await fixture.runtime.query('SELECT foundation.intake_preliminary_purge($1) AS purged',
    [erased.preliminaryId])).rows).toEqual([{ purged: true }]);
  return { live: live.preliminaryId, erased: erased.preliminaryId, due: due.preliminaryId,
    unreadable: unreadable.preliminaryId, plaintext, ring: h.ring, ports: h.ports(), cityId: fixture.cityId };
}

async function archivedPreliminaryPayload(db: Sql, draftId: string): Promise<SealedPreliminary> {
  const { rows: [stored] } = await db.query<SealedPreliminary>(`SELECT key_id AS "keyId",wrapped_dek AS "wrappedDek",
    nonce,ciphertext,auth_tag AS "authTag",aad_context AS "aadContext",format_version AS "formatVersion"
    FROM foundation.intake_preliminary_payloads WHERE preliminary_id=$1`, [draftId]);
  if (!stored) { throw new Error('Missing archived preliminary draft'); }
  return stored;
}

async function preliminaryErasure(db: Sql, draftId: string) {
  const { rows: [erasure] } = await db.query<{ state: string; context: boolean; payload: boolean; audits: number }>(`SELECT d.state,
    EXISTS (SELECT FROM foundation.intake_preliminary_contexts x WHERE x.preliminary_id=d.id) AS context,
    EXISTS (SELECT FROM foundation.intake_preliminary_payloads x WHERE x.preliminary_id=d.id) AS payload,
    (SELECT count(*)::int FROM foundation.intake_call_operations o
      WHERE o.preliminary_id=d.id AND o.operation='PURGE') AS audits
    FROM foundation.intake_preliminary_requests d WHERE d.id=$1`, [draftId]);
  return erasure;
}

async function preliminarySnapshot(db: Sql, data: Awaited<ReturnType<typeof archivePreliminary>>) {
  const stored = await archivedPreliminaryPayload(db, data.live);
  const erasure = await preliminaryErasure(db, data.erased);
  return { stored, erasure };
}

/** The state and the strong validator of one draft, as a fact of the restored bytes. */
async function preliminaryState(db: Sql, draftId: string) {
  const { rows: [row] } = await db.query<{ state: string; version: number }>(
    'SELECT state,version FROM foundation.intake_preliminary_requests WHERE id=$1', [draftId]);
  return row;
}

/** The worker's own journal row for a draft it closed because no key of this run opens it. */
async function quarantineJournal(db: Sql, draftId: string) {
  const { rows: [row] } = await db.query<{ operation: string; outcome: string; reason: string;
    actor_scope: string; expiries: number }>(`SELECT o.operation,o.outcome,o.reason,o.actor_scope,
    (SELECT count(*)::int FROM foundation.intake_call_operations x
      WHERE x.preliminary_id=$1 AND x.operation='EXPIRE') AS expiries
    FROM foundation.intake_call_operations o
    WHERE o.preliminary_id=$1 AND o.operation='EXPIRE'`, [draftId]);
  return row;
}

/** The ids used to read back the archived requests and their channel facts. */
interface ArchivedChannel {
  /** A staff request with a staff effect and NO channel chain: the origin probe target. */
  readonly plainRequestId: string;
  /** The 03a web request that waits for its messenger: link challenge and S3 file edge. */
  readonly waitingRequestId: string;
  readonly waitingSessionId: string;
  /** The 03b request a real conversion produced: invitations, binding and the second edge. */
  readonly phoneRequestId: string;
  readonly contactRevisionId: string;
  readonly connectionId: string;
  readonly endpointId: string;
  readonly proofId: string;
  readonly bindingId: string;
  readonly givenId: string;
  readonly revokedId: string;
  readonly numberId: string;
  readonly identityId: string;
  readonly currentVersionId: string;
  readonly draftSessionId: string;
  readonly preliminaryId: string;
  readonly revokedInvitation: string;
  readonly consumedInvitation: string;
  /** The А1 link the second Issue REVOKED, and the one it replaced. */
  readonly revokedLinkId: string;
  /** The А1 link brought to `CANDIDATE` by a real claim. */
  readonly candidateLinkId: string;
  readonly candidateEndpointId: string;
  readonly candidateProofId: string;
  readonly confirmedLinkId: string;
  readonly confirmedRequestId: string;
  readonly confirmedSessionId: string;
  /** The `BindPhoneRequestEndpoint` effect the consumed invitation names. */
  readonly bindEventId: string;
  readonly submittedFileId: string;
  readonly submittedIntentId: string;
  readonly preparedFileId: string;
  readonly preparedIntentId: string;
}

type ChannelRow = Record<string, unknown>;

interface ChannelSlice {
  readonly challenges: ChannelRow[] | null;
  readonly candidatePayloads: ChannelRow[] | null;
  readonly confirmedChain: {
    readonly completion: ChannelRow;
    readonly event: ChannelRow | null;
    readonly receipt: ChannelRow | null;
    readonly proof: ChannelRow | null;
    readonly origin: ChannelRow | null;
    readonly consent: ChannelRow | null;
  } | null;
  readonly invitations: ChannelRow[] | null;
  readonly submittedFiles: ChannelRow[] | null;
  readonly preparedFiles: ChannelRow[] | null;
  readonly consumed: number;
  readonly revoked: number;
  readonly confirmations: number;
  readonly origins: number;
  readonly conversions: number;
}

/**
 * The 03a/03b artefacts a restore must preserve byte for byte.
 *
 * A draft and its envelope are not enough. What is read back here is every row whose
 * loss a restore would silently paper over, and each one is asserted by its FULL stored
 * shape, not by "a row exists":
 *
 *   * the 03a challenges in REVOKED, CANDIDATE and CONFIRMED, the remaining sealed
 *     candidate payload, and the completion chain of the confirmed link;
 *   * the S3 `request_files` edge of that request — `preliminary_id` NULL and the
 *     generated `f_owner_session_id` filled, which is one of the two mutually exclusive
 *     forms of §5/D13;
 *   * the 03b conversion edge, its two invitations (one CONSUMED naming the binding
 *     event, one REVOKED keeping no consumption at all), the CLIENT_CONFIRMED
 *     attestation and the origin that names the binding event;
 *   * the second `request_files` form — `preliminary_id` set and `f_owner_session_id`
 *     NULL — which only a real conversion can produce.
 */
async function archiveChannelSlice(db: Sql, facts: ArchivedChannel): Promise<ChannelSlice> {
  const { rows: [slice] } = await db.query<ChannelSlice>(`SELECT
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id)
      FROM foundation.channel_link_challenges c WHERE c.request_id IN ($1,$3)) AS challenges,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.challenge_id)
      FROM foundation.channel_link_candidate_payloads p
      JOIN foundation.channel_link_challenges c ON c.id=p.challenge_id
      WHERE c.request_id IN ($1,$3)) AS "candidatePayloads",
    (SELECT jsonb_build_object('completion',to_jsonb(c),'event',to_jsonb(e),'receipt',to_jsonb(r),
      'proof',to_jsonb(p),'origin',to_jsonb(o),'consent',to_jsonb(g))
      FROM foundation.channel_link_completions c
      LEFT JOIN foundation.request_events e ON e.id=c.event_id
      LEFT JOIN foundation.request_command_receipts r ON r.event_id=c.event_id
      LEFT JOIN foundation.channel_proofs p ON p.id=c.proof_id
      LEFT JOIN foundation.request_channel_origins o ON o.request_id=c.request_id
      LEFT JOIN foundation.consent_records g ON g.id=c.consent_id
      WHERE c.request_id=$3) AS "confirmedChain",
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.call_ref)
      FROM foundation.request_phone_link_challenges v WHERE v.request_id=$2) AS invitations,
    (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.file_id)
      FROM foundation.request_files f WHERE f.request_id=$1) AS "submittedFiles",
    (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.file_id)
      FROM foundation.request_files f WHERE f.request_id=$2) AS "preparedFiles",
    (SELECT count(*)::int FROM foundation.request_phone_link_challenges
      WHERE request_id=$2 AND state='CONSUMED' AND consumed_event_id IS NOT NULL
        AND consumed_proof_id IS NOT NULL AND consumed_endpoint_id IS NOT NULL
        AND consumed_at IS NOT NULL) AS consumed,
    (SELECT count(*)::int FROM foundation.request_phone_link_challenges
      WHERE request_id=$2 AND state='REVOKED' AND consumed_event_id IS NULL
        AND consumed_proof_id IS NULL AND consumed_endpoint_id IS NULL) AS revoked,
    (SELECT count(*)::int FROM foundation.request_contact_attestations
      WHERE request_id=$2 AND state='CLIENT_CONFIRMED' AND source='CHANNEL') AS confirmations,
    (SELECT count(*)::int FROM foundation.request_channel_origins
      WHERE request_id=$2 AND created_event_id IS NOT NULL) AS origins,
    (SELECT count(*)::int FROM foundation.intake_preliminary_conversions WHERE request_id=$2) AS conversions`,
  [facts.waitingRequestId, facts.phoneRequestId, facts.confirmedRequestId]);
  if (!slice) { throw new Error('Missing channel slice facts'); }
  return slice;
}

/**
 * Build the 03a/03b archive through the REAL writers.
 *
 * Nothing below inserts a row that a guard would have refused: the link challenges come
 * from `issueChannelLink`, the candidate from `claimChannelLink`, both `request_files`
 * forms come from the attachment port (`admitReadyAttachments` for the F edge, the
 * conversion transfer for the preliminary one), the conversion edge and its invitations
 * come from `redeemPreliminary`, `issuePhoneLink` and `bindPhoneEndpoint`, and the
 * converted request itself is written by the same STAFF writer the composition supplies
 * to `redeemPreliminary` (`conversionWriter`). That is also why the F session token of
 * the waiting request is its own id: the fixture stores `sha256(id)` as the anchor
 * secret, so the id IS the raw preimage the file ports verify.
 */
async function populate(fixture: P07Fixture, ring: KeyringConfig, keySlots: PayloadKeySlots,
  files: FileReservationsFixture, wire: Awaited<ReturnType<typeof wireStore>>,
): Promise<ArchivedChannel> {
  const identityId = randomUUID();
  const numberId = randomUUID();
  const number = { ...numberDigest(ring, environment, syntheticNumber), e164: syntheticNumber };
  await fixture.asRuntime(async (client) => {
    await lockNumber(client, number);
    expect(await resolveIdentity(client, { ring, keySlots, number, identityId, numberId }))
      .toEqual({ identityId, created: true });
  });
  const plainRequestId = await createRequestWithEvent(fixture);
  const chain = await fixture.basis(async (client) => {
    const channel = await createConnection(client);
    const endpointId = await createEndpoint(client, channel, 'synthetic-restore-endpoint');
    const bindingId = await bindEndpoint(client, { endpointId, identityId, provider: channel.provider });
    const proofId = await createProof(client, { connection: channel, endpointId, digest: number.digest });
    await client.query("UPDATE foundation.channel_proofs SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1",
      [proofId, plainRequestId]);
    const givenId = await createChannelConsent(client, fixture, { endpointId });
    return { channel, endpointId, bindingId, proofId, givenId };
  });

  /* 03a: a real submitted web request, its real link challenges and its S3 file edge. */
  const waiting = await seedWaitingRequest(fixture);
  const edge = (await fixture.basis((client) => client.query<{ consent_id: string; document_version_id: string }>(
    `SELECT consent_id,document_version_id FROM foundation.request_session_submits WHERE request_id=$1`,
    [waiting.requestId]))).rows[0];
  if (!edge) { throw new Error('Missing P07 form submit edge'); }
  const phone = freshNumber();
  const ports = linkPorts(fixture, ring, keySlots);
  const session = (sessionId: string) => ({ sessionId, recheck: () => Promise.resolve(new Date()) });
  const issueLink = (target: typeof waiting) => fixture.asRuntime(async (client) =>
    await issueChannelLink(client, ports, {
      requestId: target.requestId, session: session(target.sessionId),
      key: randomUUID(), ifMatch: await etagOf(client, target.requestId, 'F') }));
  const claimLink = async ({ linkId, token }: ChannelLinkIssueResult, number: string) => {
    const subject = `tg-claim-${randomBytes(6).toString('hex')}`;
    const attempt = await fixture.asRuntime((client) => spendClaimAttempt(client, ports, { linkId, token }));
    expect(attempt.admitted).toBe(true);
    const claim = await fixture.asRuntime(async (client) => await claimChannelLink(client, ports, {
      linkId, token, channel: channelContext(chain.channel.id, subject),
      proof: channelProof({ connectionId: chain.channel.id, subject, number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: await ports.consentDocumentVersion(client), attempt }));
    expect(claim.accepted).toBe(true);
  };
  const revokedLink = await issueLink(waiting);
  const issuedLink = await issueLink(waiting);
  await claimLink(issuedLink, phone);
  const candidate = await fixture.basis(async (client) => {
    const { rows: [row] } = await client.query<{ state: string; endpoint_id: string; proof_id: string }>(
      `SELECT state,candidate_endpoint_id AS endpoint_id,candidate_proof_id AS proof_id
       FROM foundation.channel_link_challenges WHERE id=$1`, [issuedLink.linkId]);
    if (!row) { throw new Error('Missing claimed А1 link'); }
    return row;
  });
  expect(candidate.state).toBe('CANDIDATE');

  // Use a separate F submission to retain the first request's sealed candidate.
  const confirmTarget = await seedWaitingRequest(fixture);
  const confirmationLink = await issueLink(confirmTarget);
  const confirmedLinkId = confirmationLink.linkId;
  await claimLink(confirmationLink, freshNumber());
  const confirmSession = session(confirmTarget.sessionId);
  const view = await fixture.asRuntime((client) => readChannelLink(client, ports, {
    session: confirmSession, requestId: confirmTarget.requestId, linkId: confirmedLinkId }));
  const { candidateVersion, pairing } = view;
  expect(view.nextAction).toBe('CONFIRM');
  if (candidateVersion === null || pairing === null) { throw new Error('Missing А1 pairing'); }
  const confirmed = await fixture.asRuntime(async (client) => await confirmChannelLink(client, ports, {
    linkId: confirmedLinkId, session: confirmSession, candidateVersion, pairing, confirmed: true,
    key: randomUUID(), ifMatch: await etagOf(client, confirmTarget.requestId, 'F') }));
  expect(confirmed).toMatchObject({ linkId: confirmedLinkId, requestId: confirmTarget.requestId,
    state: 'CONFIRMED', status: 'MANAGER_REVIEW', replayed: false });
  // The file ports prove the anchor by its raw token, and the fixture session stores
  // sha256(sessionId); the id is therefore the preimage. The document/evidence members
  // are the facts of that same session and are not used by the reservation.
  const waitingOwner = { sessionId: waiting.sessionId, token: waiting.sessionId,
    documentId: fixture.consentDocumentId, documentVersionId: edge.document_version_id,
    evidenceId: edge.consent_id };
  const submitted = await seedReadFixture(files, wire, png, waitingOwner);
  await fixture.basis(async (client) => {
    const runtime = await lockAttachmentRuntime(client, attachmentRuntime());
    await admitReadyAttachments(client, runtime, { requestId: waiting.requestId,
      session: proof(waitingOwner), consentEvidenceId: edge.consent_id,
      consentDocumentVersionId: edge.document_version_id, fileIds: [submitted.pub] });
  });

  /* 03b: a real draft with one READY publication, converted by the STAFF writer. */
  const h = harness(fixture, await createDraftBasis(fixture));
  const owner = await newConsentedAnchor(files);
  const prepared = await seedReadFixture(files, wire, png, owner);
  const draft = sampleDraft(fixture, owner.evidenceId, h.basis.categoryId);
  const created = await fixture.asRuntime(async (client) => {
    const runtime = await lockAttachmentRuntime(client, attachmentRuntime());
    return await createPreliminary(client, h.ports({ captureDraftFiles: (inner, input) =>
      captureReadyPreliminaryFiles(inner, runtime, { ...input, session: proof(owner) }) }), {
      key: randomUUID(), sessionId: owner.sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      draft, publicationIds: [prepared.pub] });
  });
  // The two acts of the phone repair, issued BEFORE the conversion and bound to the exact
  // body and target the writer must produce: `confirmEvidence` refuses anything else.
  const convertKey = randomUUID();
  const evidenceId = randomUUID();
  const phoneEvidenceId = randomUUID();
  const issuedEvidence = new Map<string, IssuedEvidence>();
  const conversionBody = decodeP05ManualRequest({ type: 'REPAIR',
    sourceEntryId: h.basis.sourceEntryId, evidenceId,
    contact: { mode: 'PHONE', name: 'Синтетический клиент', phone, phonePermission: true, phoneEvidenceId },
    address: draft.address, appliance: draft.appliance, fault: draft.fault });
  const evidenceTarget = canonicalJson({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId,
    sourceVersionId: h.basis.sourceVersionId, operation: 'CreateRepair', key: convertKey });
  for (const [id, purpose] of [[evidenceId, 'MANUAL_INTAKE'], [phoneEvidenceId, 'PHONE_GIVE']] as const) {
    issuedEvidence.set(id, { id, purpose, staffId: fixture.staffId, target: evidenceTarget,
      canonicalIntent: canonicalJson(conversionBody), procedureRevision: 'p07-restore-r1',
      validUntil: new Date(Date.now() + 300_000) });
  }
  const conversion = await fixture.asRuntime(async (client) => {
    const runtime = await lockAttachmentRuntime(client, attachmentRuntime());
    return await redeemPreliminary(client, h.ports({ transferDraftFiles: (inner, input) =>
      transferReadyPreliminaryFiles(inner, runtime, input) }), {
      preliminaryId: created.preliminaryId, code: created.code, staffId: fixture.staffId,
      cityId: fixture.cityId, key: convertKey, ifMatch: created.version,
      contact: { name: 'Синтетический клиент', phone }, source: 'PHONE',
      commandIntent: { evidenceId } },
    conversionWriter({ fixture, evidence: evidenceIssuer(issuedEvidence), evidenceId, phoneEvidenceId,
      snapshots: { ring, environment, keySlots } }),
    /*
     * The deferred guards are flushed HERE, not inside the writer.
     *
     * `redeemPreliminary` writes the conversion edge and the А3 attestation only AFTER the
     * writer returns, and the 035 guards demand both when they see the conversion event.
     * Flushing inside the writer would therefore fail on a chain the command has not
     * finished building. This is exactly the split the production composition uses, where
     * the flush lives in `finalize` too.
     */
    async () => {
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return undefined;
    });
  });
  const contactRevisionId = (await fixture.basis(async (client) => {
    const { rows: [row] } = await client.query<{ contact: string | null }>(
      'SELECT current_contact_revision_id AS contact FROM foundation.requests WHERE id=$1', [conversion.requestId]);
    return row;
  }))?.contact;
  if (contactRevisionId === undefined || contactRevisionId === null) {
    throw new Error('Missing converted contact revision');
  }
  // The binding and the contact digest port must use the same NUMBER_DIGEST key.
  h.digests.set(contactRevisionId, numberDigest(h.ring, environment, normalizeE164(phone)).digest);

  const target = { requestId: conversion.requestId, contactRevisionId, staffId: fixture.staffId };
  const invite = async (callRef: string) => await fixture.asRuntime(async (client) =>
    await issuePhoneLink(client, h.ports(), { ...target, callRef, key: randomUUID(),
      ifMatch: await etagOf(client, conversion.requestId, 'STAFF') }));
  // The second Issue revokes the first one: one REVOKED invitation that keeps no
  // consumption, and one ISSUED that the binding below consumes.
  const revoked = await invite('restore-revoked');
  const invited = await invite('restore-consumed');
  const subject = `tg-${randomBytes(6).toString('hex')}`;
  const bound = await fixture.asRuntime(async (client) => await bindPhoneEndpoint(client, h.ports(), {
    invitationId: invited.invitationId, token: invited.token,
    channel: channelContext(chain.channel.id, subject),
    proof: channelProof({ connectionId: chain.channel.id, subject, number: phone }),
    key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
    consentDocumentVersionId: fixture.consentDocumentVersionId,
    ifMatch: await etagOf(client, conversion.requestId, 'C') }));

  const current = await fixture.basis(async (client) => {
    const { rows: [document] } = await client.query<{ row_version: number }>(
      'SELECT row_version FROM foundation.legal_documents WHERE id=$1', [fixture.consentDocumentId]);
    if (!document) { throw new Error('Missing consent document for the P07 archive'); }
    return await publishLegalDocumentVersion(client, {
      documentId: fixture.consentDocumentId, expectedVersion: document.row_version, reviewedBy: fixture.staffId,
      title: 'Synthetic P07 restore consent v2', body: 'Synthetic P07 restore consent text.',
      legalBasis: 'Synthetic revision 2 basis', sourceRef: 'synthetic:p07-restore',
    });
  });
  const revokedId = await fixture.basis((client) => revokeConsent(client, chain.givenId));
  await fixture.basis(async (client) => {
    await client.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED', binding_version=binding_version+1, revoke_reason='CUSTOMER' WHERE id=$1`,
    [chain.bindingId]);
  });

  return { plainRequestId, waitingRequestId: waiting.requestId, waitingSessionId: waiting.sessionId,
    phoneRequestId: conversion.requestId, contactRevisionId,
    connectionId: chain.channel.id, endpointId: chain.endpointId, proofId: chain.proofId,
    bindingId: chain.bindingId, givenId: chain.givenId, revokedId, numberId, identityId,
    currentVersionId: current.versionId, draftSessionId: owner.sessionId,
    preliminaryId: created.preliminaryId, revokedInvitation: revoked.invitationId,
    consumedInvitation: invited.invitationId, bindEventId: bound.eventId,
    submittedFileId: submitted.pub, submittedIntentId: submitted.intent.intentId,
    preparedFileId: prepared.pub, preparedIntentId: prepared.intent.intentId,
    revokedLinkId: revokedLink.linkId, candidateLinkId: issuedLink.linkId,
    confirmedLinkId, confirmedRequestId: confirmTarget.requestId, confirmedSessionId: confirmTarget.sessionId,
    candidateEndpointId: candidate.endpoint_id, candidateProofId: candidate.proof_id };
}

interface IdentityNumber extends PayloadCiphertext {
  id: string;
  identity_id: string;
  number_key_id: string;
  number_digest: Buffer;
  digest_key_id: string;
}

async function readIdentityNumber(db: Sql, numberId: string): Promise<IdentityNumber> {
  const { rows: [row] } = await db.query<IdentityNumber>(`SELECT id, identity_id, number_key_id,
    number_digest, digest_key_id, number_nonce AS nonce, number_cipher AS ciphertext,
    number_tag AS "authTag", aad_context AS "aadContext"
    FROM foundation.phone_identity_numbers WHERE id=$1`, [numberId]);
  if (!row) { throw new Error('Missing P07 archive identity number'); }
  return row;
}

function identitySlot(row: IdentityNumber) {
  return { environment, cellId: row.id, requestId: row.identity_id, kind: 'IDENTITY_PHONE' as const, revision: 1 };
}

async function openIdentityNumber(row: IdentityNumber, ring: KeyringConfig, slots: PayloadKeySlots) {
  const ref = identitySlot(row);
  const plaintext = openManagedPayload(ref, ring, row, await slots.read(ref));
  try {
    const payload: unknown = JSON.parse(plaintext.toString('utf8'));
    if (typeof payload !== 'object' || payload === null || !('number' in payload) || typeof payload.number !== 'string') {
      throw new Error('Invalid P07 archive identity payload');
    }
    return payload.number;
  } finally { plaintext.fill(0); }
}

async function populateP07_04Slice(fixture: P07Fixture, slots: PayloadKeySlots) {
  const hashHex = (seed: string) => createHash('sha256').update(seed, 'utf8').digest('hex');
  const ring04 = loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: hashHex('p07-04-restore-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: hashHex('p07-04-restore-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: hashHex('p07-04-restore-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: hashHex('p07-04-restore-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: hashHex('p07-04-restore-handle') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
  const journal = new LocalDurableRevocationJournal();
  const gate = new RevocationRuntimeGate();
  await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
  const audit = createHistoryAudit(fixture.runtime);
  const policy = { months: 6, revision: 'p07-restore-04' };
  const invPorts = { ring: ring04, keySlots: slots, gate, audit, journal, activityPolicy: () => policy };
  const grpPorts = { ring: ring04, keySlots: slots, gate, audit, journal };

  // The archive publishes a second consent text version above, so every account seeded
  // here must consent to the version that is current NOW. The `GIVEN` trigger refuses
  // stale text (`23514`), and the `037` views expose client files only against the
  // current version, so reusing the fixture's original version id would be wrong twice.
  const currentConsentVersionId = await fixture.asRuntime(async (client) => {
    const { rows: [row] } = await client.query<{ current_version_id: string | null }>(
      'SELECT current_version_id FROM foundation.legal_documents WHERE id=$1', [fixture.consentDocumentId]);
    if (!row?.current_version_id) { throw new Error('Missing current consent version for the P07 archive'); }
    return row.current_version_id;
  });

  const seed04Account = async (phone: string) => {
    const connId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    const subject = `tg04-${randomUUID().slice(0, 8)}`;
    const context: P07ChannelContext = { provider: 'TG', connectionId: connId, subject, displayName: 'Archive04', environment };
    const e164 = normalizeE164(phone);
    const dig = numberDigest(ring04, environment, e164);
    const identityId = randomUUID();
    const numberId = randomUUID();
    const endpointId = randomUUID();
    const bindingId = randomUUID();
    const consentId = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
      const ref = { environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
      const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
      const sealed = sealManagedPayload(ref, ring04, plaintext);
      plaintext.fill(0);
      await slots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
      await client.query(
        `INSERT INTO foundation.phone_identity_numbers
           (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext],
      );
      await client.query(`INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
        [endpointId, connId, subject]);
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED', NULL)`,
        [bindingId, endpointId, identityId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
           FROM foundation.legal_document_versions v WHERE v.id = $3`,
        [consentId, endpointId, currentConsentVersionId, randomUUID()],
      );
    });
    return { context, identityId, endpointId, consentId };
  };

  const a = await seed04Account('+79996100001');
  const bPhone = '+79996100002';
  const b = await seed04Account(bPhone);
  const cPhone = '+79996100003';
  const c = await seed04Account(cPhone);

  const invB = await inviteToGroup(fixture.runtime, invPorts, {
    context: a.context,
    destinationKind: 'NEW_GROUP',
    targetNumber: bPhone,
    idempotencyKey: randomUUID(),
  });
  if (invB.replayed) { throw new Error('expected fresh invB'); }
  await acceptInvitation(fixture.runtime, invPorts, {
    claim: { context: b.context, proof: make04Proof(b.context, bPhone) },
    token: invB.linkToken,
    ifMatch: '0',
    idempotencyKey: randomUUID(),
  });

  const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
  if (!grp.groupId) { throw new Error('Expected groupId for a'); }
  const invC = await inviteToGroup(fixture.runtime, invPorts, {
    context: a.context,
    destinationKind: 'EXISTING_GROUP',
    groupId: grp.groupId,
    targetNumber: cPhone,
    ifMatch: grp.compositionVersion,
    idempotencyKey: randomUUID(),
  });
  if (invC.replayed) { throw new Error('expected fresh invC'); }
  await revokeInvitation(fixture.runtime, invPorts, {
    context: a.context,
    invitationId: invC.invitationId,
    // `revokeInvitation` compares `ifMatch` with the invitation's `destination_version`,
    // which for an EXISTING_GROUP invite is the group's `state_version` read at issue
    // time — issuing does not bump it, only accept does.
    ifMatch: String(grp.stateVersion),
    idempotencyKey: randomUUID(),
  });

  const grp2 = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, a.context));
  await removeMember(fixture.runtime, grpPorts, {
    context: a.context,
    targetIdentityId: b.identityId,
    idempotencyKey: randomUUID(),
    ifMatch: grp2.compositionVersion,
    confirm: true,
  });

  const curVis = await fixture.asRuntime((tx) => getVisibilitySettings(tx, gate, a.context));
  await updateVisibilitySettings(fixture.runtime, audit, ring04, gate, journal, {
    context: a.context,
    idempotencyKey: randomUUID(),
    ifMatch: curVis.settingsETag,
    patch: {
      addressVisible: false,
      contactsVisible: true,
      filesVisible: true,
      messagesVisible: true,
      manageAllowed: true,
      notifyOthers: true,
    },
  });

  // Leave one PREPARED fence so restore_unresolved_scopes is also populated & reconciled.
  await journal.prepare({
    correlationId: randomUUID(),
    scopeKind: 'SETTINGS',
    scopeId: c.identityId,
    fenceKind: 'SETTINGS_HIDDEN',
    fenceValue: '1',
  });
  await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);

  // 037 writers: draft, intent, attempt, quarantine, sanitized, publication, request_client_files, privacy_controls.
  const catalog04 = await createCatalog(fixture);
  const sub = await fixture.asRuntime((client) =>
    applyChannelSubmit(client, {
      ring: ring04,
      keySlots: slots,
      policyId: fixture.policyId,
      activityPolicy: () => policy,
      city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      target: () => 'NEW',
      aggregate: async (tx, input) => {
        const cfg = { ring: ring04, keySlots: slots, environment };
        if (!input.row.current_contact_revision_id || !input.row.current_preference_revision_id
          || !input.row.current_address_revision_id || !input.row.current_appliance_revision_id) {
          throw new Error('Missing revision ids');
        }
        await writeContact(tx, cfg, input.row.id, input.row.current_contact_revision_id, 1, 'MESSENGER', input.contact);
        await writePreference(tx, input.row.id, input.row.current_preference_revision_id, 1, 'MESSENGER', input.timezone, undefined, undefined, input.form.preferredWindows);
        await writeAddress(tx, cfg, input.row, input.row.current_address_revision_id, 1, input.form.address);
        await writeAppliance(tx, cfg, input.row.id, input.row.current_appliance_revision_id, 1, input.form.appliance, input.form.fault);
      },
    }, {
      channel: a.context,
      proof: make04Proof(a.context, '+79996100001'),
      idempotencyKey: randomUUID(),
      form: {
        appliance: { categoryId: catalog04.categoryId, modelText: 'Archive04 Washer' },
        fault: { faultIds: [catalog04.faultId], description: 'Archive04' },
        address: { street: 'ул. Мира', building: '5' },
        preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
        noCall: false,
        consent: { documentVersionId: currentConsentVersionId, evidenceRef: randomUUID() },
      },
    }),
  );
  const hist = await fixture.asRuntime((tx) => readGroupHistory(tx, { ring: ring04, gate }, { context: a.context, cursor: null }));
  const reqHandle = hist.items.find((i) => i.publicNumber === sub.receipt.publicNumber)?.requestHandle;
  if (!reqHandle) { throw new Error('Missing requestHandle for 037 archive'); }

  const cfPorts = {
    ring: ring04,
    keySlots: slots,
    environment,
    gate,
    storage: createTestClientFileStorage(),
    quarantineBucket: 'quarantine-bucket',
    sanitizedBucket: 'sanitized-bucket',
    ledger: createTestClientFileLedger(),
    sanitizer: createTestClientFileSanitizer(),
    audit,
    journal,
    activityPolicy: () => policy,
    limits: { maxFilesPerDraft: 5, maxFilesPerRequest: 5, maxFileBytes: 1024 * 1024, intentTtlSeconds: 3600 },
  };
  const draft = await openClientIntakeDraft(fixture.runtime, cfPorts, {
    context: a.context,
    proof: make04Proof(a.context, '+79996100001'),
    documentVersionId: currentConsentVersionId,
    evidenceRef: randomUUID(),
    idempotencyKey: randomUUID(),
  });
  const draftIntent = await createClientFileIntent(fixture.runtime, cfPorts, {
    context: a.context,
    draftId: draft.draftId,
    declaredMime: 'image/png',
    declaredBytes: 32,
    idempotencyKey: randomUUID(),
  });
  await uploadClientFileAttempt(fixture.runtime, cfPorts, {
    context: a.context,
    intentId: draftIntent.intentId,
    rawBytes: Buffer.alloc(32, 0x11),
  });
  await processAndPublishClientFile(fixture.runtime, cfPorts, draftIntent.intentId);

  const reqIntent = await createClientFileIntent(fixture.runtime, cfPorts, {
    context: a.context,
    targetRequestHandle: reqHandle,
    declaredMime: 'image/png',
    declaredBytes: 32,
    consentId: a.consentId,
    idempotencyKey: randomUUID(),
  });
  await uploadClientFileAttempt(fixture.runtime, cfPorts, {
    context: a.context,
    intentId: reqIntent.intentId,
    rawBytes: Buffer.alloc(32, 0x22),
  });
  await processAndPublishClientFile(fixture.runtime, cfPorts, reqIntent.intentId);
}

async function archiveP07_04Slice(db: Sql) {
  const projections = P07_04_RESTORE_INVENTORY.map((t) => `(SELECT count(*)::int FROM foundation.${t}) AS "${t}"`);
  const { rows: [counts] } = await db.query<Record<string, number>>(`SELECT ${projections.join(', ')}`);
  const { rows: [details] } = await db.query<Record<string, unknown>>(`SELECT
    (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM foundation.history_groups g) AS groups,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM foundation.history_group_memberships m) AS memberships,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM foundation.history_group_invitations i) AS invitations,
    (SELECT jsonb_agg(to_jsonb(n) ORDER BY n.id) FROM foundation.membership_notices n) AS notices,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.identity_id) FROM foundation.identity_visibility_settings s) AS settings,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM foundation.identity_visibility_setting_events e) AS setting_events,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.operation, c.actor_scope, c.key_digest) FROM foundation.history_group_command_results c) AS command_results,
    (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.correlation_id) FROM foundation.restore_unresolved_scopes u) AS unresolved,
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM foundation.client_intake_draft d) AS drafts,
    (SELECT jsonb_agg(to_jsonb(ci) ORDER BY ci.id) FROM foundation.client_file_intents ci) AS intents,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.file_id) FROM foundation.client_file_publications p) AS publications,
    (SELECT jsonb_agg(to_jsonb(rcf) ORDER BY rcf.request_id, rcf.file_id) FROM foundation.request_client_files rcf) AS request_client_files,
    (SELECT jsonb_agg(to_jsonb(pc) ORDER BY pc.intent_id) FROM foundation.client_file_privacy_controls pc) AS privacy_controls`);
  return { counts, details };
}

async function snapshot(db: Sql, facts: ArchivedChannel, documentId: string) {
  const { rows: [data] } = await db.query<Record<string, unknown>>(`SELECT
    (SELECT to_jsonb(p) FROM foundation.channel_proofs p WHERE p.id=$1) AS proof,
    (SELECT to_jsonb(b) FROM foundation.endpoint_bindings b WHERE b.id=$2) AS binding,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.action)
      FROM foundation.consent_records c WHERE c.channel_endpoint_id=$3) AS consents,
    (SELECT to_jsonb(d) FROM foundation.legal_documents d WHERE d.id=$4) AS document,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version)
      FROM foundation.legal_document_versions v WHERE v.document_id=$4) AS versions`,
  [facts.proofId, facts.bindingId, facts.endpointId, documentId]);
  return data;
}

/**
 * The origin guard, not a foreign key, must refuse this row.
 *
 * Every id below EXISTS and is internally consistent: the request, its connection, its
 * endpoint, the identity, the CONSUMED proof, the GIVEN consent and the binding. What is
 * missing is the CHAIN — the request has no `C` `CreateRepair`, no link completion and no
 * consumed invitation — so the only thing that can reject it is the reviewed guard. The
 * refusal is a DEFERRED constraint trigger, so it is forced inside the transaction; the
 * rollback then proves that a refused origin leaves nothing behind.
 */
async function refuseOriginWithoutChain(pool: Pool, facts: ArchivedChannel): Promise<void> {
  const probe = await pool.connect();
  try {
    await probe.query('BEGIN');
    await probe.query(`INSERT INTO foundation.request_channel_origins
        (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
      VALUES ($1,'TG',$2,$3,$4,$5,$6,$7)`,
    [facts.plainRequestId, facts.connectionId, facts.endpointId, facts.identityId,
      facts.proofId, facts.givenId, facts.bindingId]);
    await expect(probe.query('SET CONSTRAINTS ALL IMMEDIATE')).rejects.toMatchObject({
      code: '23514', message: 'Channel origin has no reviewed chain' });
  } finally {
    await probe.query('ROLLBACK').catch(() => undefined);
    probe.release();
  }
  expect((await pool.query('SELECT count(*)::int AS n FROM foundation.request_channel_origins WHERE request_id=$1',
    [facts.plainRequestId])).rows).toEqual([{ n: 0 }]);
}

describe.runIf(enabled)('P07 isolated PostgreSQL archive restore', () => {
  it('restores identity, consent, encrypted preliminary data and an audited erasure', async () => {
    const hmac = [{ keyId: 'restore-hmac', secretHex: randomBytes(32).toString('hex') }];
    const digest = [{ keyId: 'restore-number-digest', secretHex: randomBytes(32).toString('hex') }];
    const ring = (keyId: string) => loadKeyring({
      activeKekId: keyId, kek: [{ keyId, secretHex: randomBytes(32).toString('hex') }],
      activeHmacKeyId: 'restore-hmac', hmac, activeNumberDigestKeyId: 'restore-number-digest', numberDigest: digest,
    });
    const previous = ring('restore-kek-old');
    const next = ring('restore-kek-new');
    const source = await startP07Database();
    let sourceSlots: Awaited<ReturnType<typeof createSyntheticKeySlots>> | undefined;
    let targetSlots: Awaited<ReturnType<typeof createSyntheticKeySlots>> | undefined;
    let wire: Awaited<ReturnType<typeof wireStore>> | undefined;
    try {
      const original = sourceSlots = await createSyntheticKeySlots(environment);
      const recovered = targetSlots = await createSyntheticKeySlots(environment);
      // The file ports of the P07 fixture: the pools, the city and the reviewer are the
      // ones the archive is built under, so the attachments are real rows of THIS database.
      const files: FileReservationsFixture = { ...source, reviewer: source.staffId,
        city: { cityId: source.cityId, cityVersionId: source.cityVersionId },
        inTransaction: (run) => source.asRuntime(run),
        // The P07 fixture owns these pools and closes them in its own `finally`.
        drainPools: () => Promise.resolve() };
      await source.migrator.query(`INSERT INTO foundation.file_runtime_epochs(singleton,namespace_id,epoch,mode)
        VALUES (true,$1,1,'ACTIVE')`, [fileEpoch.namespace]);
      wire = await wireStore();
      const targetName = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
      const target = await OwnedTestDatabase.create({
        name: targetName, pattern: databasePattern,
        prepare: async (client) => {
          await client.query(`REVOKE ALL ON DATABASE "${targetName}" FROM PUBLIC, fixlevelup_runtime`);
        },
      });
      const restored = new Pool({ ...connection, database: target.name, password: fixtureCredentials().migrator, max: 1 });
      try {
        const preliminary = await archivePreliminary(source);
        const facts = await populate(source, previous, original.slots, files, wire);
        await populateP07_04Slice(source, original.slots);
        // The consumed invitation names a REAL binding effect, and that effect is the
        // one the CLIENT_CONFIRMED attestation of this revision was written under.
        expect((await source.migrator.query<{ command: string; actor: string; confirmed: boolean }>(
          `SELECT e.command,e.actor_type AS actor,EXISTS (SELECT FROM foundation.request_contact_attestations a
              WHERE a.event_id=e.id AND a.invitation_id=$2 AND a.request_id=e.request_id
                AND a.state='CLIENT_CONFIRMED' AND a.source='CHANNEL') AS confirmed
            FROM foundation.request_events e WHERE e.id=$1`,
          [facts.bindEventId, facts.consumedInvitation])).rows)
          .toEqual([{ command: 'BindPhoneRequestEndpoint', actor: 'C', confirmed: true }]);
        const sourceOid = await attestOwnedDatabase(source.migrator, source.database);
        const targetOid = await attestOwnedDatabase(restored, target.name);
        expect(targetOid).not.toBe(sourceOid);
        expect((await restored.query("SELECT to_regnamespace('foundation') AS schema")).rows).toEqual([{ schema: null }]);
        const sourceClient = await source.migrator.connect();
        const { dump, before, numberBefore, preliminaryBefore, channelBefore, p07_04Before, backup } = await (async () => {
          try {
            await sourceClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            const { rows: [exported] } = await sourceClient.query<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot');
            if (!exported || !/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/u.test(exported.snapshot)) {
              throw new Error('Missing P07 export snapshot');
            }
            const before = await snapshot(sourceClient, facts, source.consentDocumentId);
            const numberBefore = await readIdentityNumber(sourceClient, facts.numberId);
            const preliminaryBefore = await preliminarySnapshot(sourceClient, preliminary);
            const channelBefore = await archiveChannelSlice(sourceClient, facts);
            const p07_04Before = await archiveP07_04Slice(sourceClient);
            const backup = await capturePayloadKeyBackup([identitySlot(numberBefore)], original.slots);
            const dump = pgArchive('pg_dump', source.database, ['--format=custom', `--snapshot=${exported.snapshot}`]);
            return { dump, before, numberBefore, preliminaryBefore, channelBefore, p07_04Before, backup };
          } finally {
            await sourceClient.query('ROLLBACK').finally(() => { sourceClient.release(); });
          }
        })();

        expect(before).toMatchObject({
          proof: { id: facts.proofId, endpoint_id: facts.endpointId, state: 'CONSUMED', consumed_by_request_id: facts.plainRequestId },
          binding: { id: facts.bindingId, identity_id: facts.identityId, state: 'REVOKED',
            binding_version: 2, revoke_reason: 'CUSTOMER' },
          document: { current_version_id: facts.currentVersionId },
          versions: [{ id: source.consentDocumentVersionId, version: 1 }, { id: facts.currentVersionId, version: 2 }],
          consents: [
            { id: facts.givenId, document_version_id: source.consentDocumentVersionId, action: 'GIVEN' },
            { id: facts.revokedId, document_version_id: source.consentDocumentVersionId, action: 'REVOKED',
              supersedes_id: facts.givenId },
          ],
        });
        expect(dump.subarray(0, 5).toString('ascii')).toBe('PGDMP');
        pgArchive('pg_restore', target.name, ['--single-transaction', '--exit-on-error', '--no-owner'], dump);
        expect(await attestOwnedDatabase(restored, target.name)).toBe(targetOid);
        expect((await verifyOperatorMigrationHistory(restored, p07FixtureMigrations)).ok).toBe(true);
        expect(await snapshot(restored, facts, source.consentDocumentId)).toEqual(before);
        // The archive preserves all three А1 states, the completion chain, the sealed
        // candidate, both А3 invitation states, and both forms of `request_files`.
        expect(await archiveChannelSlice(restored, facts)).toEqual(channelBefore);
        expect((channelBefore.challenges ?? []).map((row) => row['state']).sort())
          .toEqual(['CANDIDATE', 'CONFIRMED', 'REVOKED']);
        // The claimed link is archived as a CANDIDATE with the endpoint, the proof and
        // the mask the claim fixed — not as a freshly issued row.
        expect((channelBefore.challenges ?? []).find((row) => row['state'] === 'CANDIDATE'))
          .toMatchObject({ id: facts.candidateLinkId, request_id: facts.waitingRequestId,
            session_id: facts.waitingSessionId, provider: 'TG', connection_id: facts.connectionId,
            candidate_version: 1, candidate_endpoint_id: facts.candidateEndpointId,
            candidate_proof_id: facts.candidateProofId, consumed_event_id: null });
        // The link the re-issue replaced keeps its history and NO candidate at all.
        expect((channelBefore.challenges ?? []).find((row) => row['state'] === 'REVOKED'))
          .toMatchObject({ id: facts.revokedLinkId, request_id: facts.waitingRequestId,
            session_id: facts.waitingSessionId, state: 'REVOKED', candidate_version: null,
            candidate_endpoint_id: null, candidate_proof_id: null, claimed_at: null,
            consumed_event_id: null });
        const confirmedLink = channelBefore.challenges?.find((row) => row['state'] === 'CONFIRMED');
        const confirmedChain = channelBefore.confirmedChain;
        if (!confirmedLink || !confirmedChain) { throw new Error('Missing archived А1 completion chain'); }
        const { consumed_event_id: eventId, candidate_endpoint_id: endpointId,
          candidate_proof_id: proofId } = confirmedLink;
        expect(typeof eventId).toBe('string');
        expect(typeof endpointId).toBe('string');
        expect(typeof proofId).toBe('string');
        expect(typeof confirmedLink['consumed_at']).toBe('string');
        expect(confirmedLink).toMatchObject({ id: facts.confirmedLinkId, request_id: facts.confirmedRequestId,
          session_id: facts.confirmedSessionId, connection_id: facts.connectionId, candidate_version: 1 });
        expect(confirmedChain).toMatchObject({
          completion: { request_id: facts.confirmedRequestId, challenge_id: facts.confirmedLinkId,
            event_id: eventId, endpoint_id: endpointId, proof_id: proofId },
          event: { id: eventId, request_id: facts.confirmedRequestId,
            command: 'CompleteChannelLink', actor_type: 'F', actor_session_id: facts.confirmedSessionId },
          receipt: { event_id: eventId, request_id: facts.confirmedRequestId,
            command: 'CompleteChannelLink', resulting_status: 'MANAGER_REVIEW' },
          proof: { id: proofId, endpoint_id: endpointId, state: 'CONSUMED',
            consumed_by_request_id: facts.confirmedRequestId },
          origin: { request_id: facts.confirmedRequestId, connection_id: facts.connectionId,
            endpoint_id: endpointId, proof_id: proofId, binding_id: confirmedChain.completion['binding_id'],
            consent_id: confirmedChain.completion['consent_id'] },
          consent: { document_version_id: source.consentDocumentVersionId,
            channel_endpoint_id: endpointId, action: 'GIVEN' },
        });
        // The candidate snapshot is sealed with the composition ring, and the restore
        // brings back its exact bytes: a lost `wrapped_dek` would leave a candidate that
        // can never be confirmed.
        expect(channelBefore.candidatePayloads).toHaveLength(1);
        expect(channelBefore.candidatePayloads?.[0]).toMatchObject({ challenge_id: facts.candidateLinkId,
          key_id: previous.activeKeyId, format_version: 1 });
        expect(channelBefore.invitations).toHaveLength(2);
        expect((channelBefore.invitations ?? []).map((row) =>
          [row['call_ref'], row['state'], row['consumed_event_id'] !== null]))
          .toEqual([['restore-consumed', 'CONSUMED', true], ['restore-revoked', 'REVOKED', false]]);
        expect((channelBefore.invitations ?? []).find((row) => row['state'] === 'CONSUMED'))
          .toMatchObject({ id: facts.consumedInvitation, request_id: facts.phoneRequestId,
            contact_revision_id: facts.contactRevisionId, consumed_event_id: facts.bindEventId });
        expect((channelBefore.invitations ?? []).find((row) => row['state'] === 'REVOKED'))
          .toMatchObject({ id: facts.revokedInvitation, request_id: facts.phoneRequestId,
            consumed_event_id: null, consumed_proof_id: null, consumed_endpoint_id: null, consumed_at: null });
        expect(channelBefore).toMatchObject({ consumed: 1, revoked: 1, confirmations: 1, origins: 1,
          conversions: 1 });
        // §5/D13: the two forms are mutually exclusive, and the generated selector proves
        // it in the restored bytes rather than in a comment.
        expect(channelBefore.submittedFiles).toEqual([{ request_id: facts.waitingRequestId,
          owner_session_id: facts.waitingSessionId, intent_id: facts.submittedIntentId,
          file_id: facts.submittedFileId, open_state: 'OPEN', preliminary_id: null,
          f_owner_session_id: facts.waitingSessionId }]);
        expect(channelBefore.preparedFiles).toEqual([{ request_id: facts.phoneRequestId,
          owner_session_id: facts.draftSessionId, intent_id: facts.preparedIntentId,
          file_id: facts.preparedFileId, open_state: 'OPEN', preliminary_id: facts.preliminaryId,
          f_owner_session_id: null }]);
        // ...and the deferred origin guard still refuses a row with no chain after the
        // restore, so the restore did not quietly re-open the fallback it once had.
        await refuseOriginWithoutChain(restored, facts);
        const restoredPreliminary = await preliminarySnapshot(restored, preliminary);
        expect(restoredPreliminary).toEqual(preliminaryBefore);
        expect(restoredPreliminary.erasure).toEqual({ state: 'EXPIRED', context: false, payload: false, audits: 1 });
        const draftRef = { environment, cityId: preliminary.cityId, preliminaryId: preliminary.live };
        expect(() => openPreliminaryDraft(next, draftRef, restoredPreliminary.stored)).toThrow('UNKNOWN_KEY');
        expect(openPreliminaryDraft(preliminary.ring, draftRef, restoredPreliminary.stored))
          .toEqual(preliminary.plaintext);
        const duePayload = await archivedPreliminaryPayload(restored, preliminary.due);
        // The draft the TTL pass must still purge is the one whose window has PASSED: the
        // purge is a data operation, never a decryption.
        expect(() => openPreliminaryDraft(next, { ...draftRef, preliminaryId: preliminary.due }, duePayload))
          .toThrow('UNKNOWN_KEY');
        // A LIVE draft whose key this environment does not have. Its window is a week
        // ahead, so no TTL applies to it: the row would stay OPEN — listable, matchable
        // and impossible to convert — unless the pass is told which keys exist.
        const unreadableRef = { ...draftRef, preliminaryId: preliminary.unreadable };
        const unreadablePayload = await archivedPreliminaryPayload(restored, preliminary.unreadable);
        expect(() => openPreliminaryDraft(preliminary.ring, unreadableRef, unreadablePayload))
          .toThrow('UNKNOWN_KEY');
        expect(await preliminaryState(restored, preliminary.unreadable)).toEqual({ state: 'OPEN', version: 1 });
        expect((await restored.query<{ live: boolean; key_id: string }>(`SELECT
          r.purge_after > clock_timestamp() AS live,y.key_id FROM foundation.intake_preliminary_requests r
          JOIN foundation.intake_preliminary_payloads y ON y.preliminary_id=r.id WHERE r.id=$1`,
        [preliminary.unreadable])).rows).toEqual([{ live: true, key_id: 'payload-2026-99' }]);
        const queueClient = await restored.connect();
        try {
          const queue = await listPreliminary(queueClient, preliminary.ports, { cityId: preliminary.cityId, limit: 50 });
          const ids = queue.items.map((item) => item.preliminaryId);
          expect(ids).toContain(preliminary.live);
          expect(ids).not.toContain(preliminary.unreadable);
        } finally { queueClient.release(); }
        // The PAYLOAD_KEK ids the restored environment is provisioned with: the ring the
        // drafts were sealed under and both rotations of the identity payload.
        const restoredPayloadKeys = new Set([...preliminary.ring.keys, ...previous.keys, ...next.keys]
          .filter((key) => key.purpose === 'PAYLOAD_KEK').map((key) => key.keyId));
        expect(restoredPayloadKeys.has('payload-2026-99')).toBe(false);
        const keyring = loadPreliminaryKeyAvailability({
          P07_PRELIMINARY_PAYLOAD_KEY_IDS: [...restoredPayloadKeys].join(','),
        });
        expect(keyring?.keyAvailable(preliminary.ring.activeKeyId)).toBe(true);
        await runPreliminaryMaintenance(restored, 50, keyring);
        await runPreliminaryMaintenance(restored, 50, keyring);
        expect(await preliminaryErasure(restored, preliminary.due))
          .toEqual({ state: 'EXPIRED', context: false, payload: false, audits: 1 });
        expect((await restored.query('SELECT count(*)::int AS n FROM foundation.intake_preliminary_payloads WHERE preliminary_id=$1',
          [preliminary.due])).rows).toEqual([{ n: 0 }]);
        expect((await restored.query('SELECT count(*)::int AS n FROM foundation.intake_preliminary_contexts WHERE preliminary_id=$1',
          [preliminary.due])).rows).toEqual([{ n: 0 }]);
        // The unreadable draft is CLOSED once and journalled once, and its payload is left
        // to the ordinary pass at `purge_after`: a draft inside its window is never
        // erased, only taken out of a queue nobody could serve. The second pass adds no
        // second journal row, so the worker is idempotent.
        expect(await preliminaryState(restored, preliminary.unreadable))
          .toEqual({ state: 'EXPIRED', version: 2 });
        expect(await quarantineJournal(restored, preliminary.unreadable)).toEqual({ operation: 'EXPIRE',
          outcome: 'EXPIRED', reason: 'PAYLOAD_KEY_UNAVAILABLE', actor_scope: 'SYSTEM:worker', expiries: 1 });
        expect(await preliminaryErasure(restored, preliminary.unreadable))
          .toEqual({ state: 'EXPIRED', context: true, payload: true, audits: 0 });
        // A second pass over an already-purged draft is a no-op, and the READABLE draft of
        // the same city keeps its state, its payload and its audit trail.
        expect(await preliminaryErasure(restored, preliminary.erased))
          .toEqual({ state: 'EXPIRED', context: false, payload: false, audits: 1 });
        expect(await preliminaryState(restored, preliminary.live)).toEqual({ state: 'OPEN', version: 1 });
        expect(await preliminaryErasure(restored, preliminary.live))
          .toEqual({ state: 'OPEN', context: true, payload: true, audits: 0 });
        const restoredNumber = await readIdentityNumber(restored, facts.numberId);
        expect(restoredNumber).toEqual(numberBefore);
        expect(restoredNumber.identity_id).toBe(facts.identityId);
        await expect(openIdentityNumber(restoredNumber, next, recovered.slots))
          .rejects.toThrow('Payload key slot unavailable');
        const ref = identitySlot(restoredNumber);
        await restorePayloadKeyBackup({ ...backup, refs: [ref], destination: recovered.slots, previous, next });
        const reopened = await openPayloadKeyDirectory(recovered.directory, environment);
        expect((await reopened.read(ref)).keyId).toBe(next.activeKeyId);
        const reopenedNumber = await openIdentityNumber(restoredNumber, next, reopened);
        expect(reopenedNumber).toBe(syntheticNumber);
        expect(digestMatches(next, restoredNumber.digest_key_id, environment, reopenedNumber, restoredNumber.number_digest)).toBe(true);
        expect(await sqlStateOf(() => restored.query(`UPDATE foundation.channel_proofs
          SET state='EXPIRED', consumed_by_request_id=NULL WHERE id=$1`, [facts.proofId]))).toBe('23514');
        expect(await sqlStateOf(() => restored.query('DELETE FROM foundation.consent_records WHERE id=$1',
          [facts.revokedId]))).toBe('23514');

        // P07-036 + P07-037 restore inventory counts & rows survive pg_dump/pg_restore, and append-only journals still reject mutations.
        expect(Object.keys(p07_04Before.counts ?? {}).sort()).toEqual([...P07_036_TABLES, ...P07_037_RESTORE_INVENTORY].sort());
        expect(p07_04Before.counts).toMatchObject({
          history_groups: 1,
          history_group_memberships: 2,
          history_group_invitations: 2,
          history_group_invitation_revocations: 1,
          membership_notices: 1,
          identity_visibility_settings: 1,
          identity_visibility_setting_events: 1,
          restore_unresolved_scopes: 1,
          client_intake_draft: 1,
          client_file_intents: 2,
          client_file_publications: 2,
          request_client_files: 1,
          client_file_privacy_controls: 2,
        });
        expect(await archiveP07_04Slice(restored)).toEqual(p07_04Before);
        expect(await sqlStateOf(() => restored.query(`UPDATE foundation.identity_visibility_setting_events SET address_visible = NOT address_visible`))).toBe('23514');
        expect(await sqlStateOf(() => restored.query(`DELETE FROM foundation.history_group_command_results`))).toBe('23514');
      } finally { await target.dispose(async () => { await restored.end(); }); }
    } finally {
      await Promise.all([source.close(), sourceSlots?.close(), targetSlots?.close(), wire?.close()]);
    }
  }, 180_000);
});
