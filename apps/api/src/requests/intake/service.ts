import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  decodeP05Body, decodeP05ManualRequest, p05DecodeStatus, P05DecodeError, P05_IF_MATCH_OPERATIONS, parseP05Etag,
} from '@fixlevelup/p03-contracts/p05';
import type { P05BodyOperation, P05Bodies, P05CallbackRequest, P05ManualRequest, P05ManualRepairRequest, P05RepairRequest, P05ChannelSelection, P05FContact } from '@fixlevelup/p03-contracts/p05';
import type { AccessView, P05AuthorizationApi, P05Context, SessionProof } from '../../authz/authorization.service.js';
import { P05CommitUnknown } from '../../authz/authorization.service.js';
import type { P05Capability } from '../../authz/capability.js';
import { requireFormSessionPool, requireRequestEffectsPool } from '../../infrastructure/admission/pool-guard.js';
import type { GuardedPool } from '../../infrastructure/admission/pool-guard.js';
import { canonicalJson } from '../../infrastructure/admission/proof.js';
import type { FormSessionSelectorInput, FormSessionService } from '../../form-session/service.js';
import { FormSessionError } from '../../form-session/contract.js';
import { beginLegalTransaction, lockRequestSession } from '../../settings/legal/index.js';
import type { SingleCityContext } from '../../settings/geography/city-context.js';
import { fenceRead } from '../../catalog/transaction.js';
import { admitReadyAttachments, captureReadyPreliminaryFiles, lockAttachmentRuntime, transferReadyPreliminaryFiles } from '../../files/file-access/ready-attachment.js';
import type { ReadyAttachmentContext, ReadyAttachmentRuntime } from '../../files/file-access/ready-attachment.js';
import { isLifecycleError } from '../../files/file-lifecycle/errors.js';
import { decide, policyPairKey, SUPPORTED_WORKFLOW_VERSIONS } from '../workflow/registry.js';
import type { CommandName, DispatchBranch, RequestStatus } from '../workflow/registry.js';
import { deny, RequestFailure } from './errors.js';
import type { RequestFailureCode } from './errors.js';
import { activeReference, confirmEvidence, confirmOffer, currentCity, formBasisOf, geoFence, lockConsent,
  resolveStaffBasis, staffEvidenceLive, submitEdge } from './basis.js';
import { readRegistrySearch, readVisibleRegistry } from '../registry/store.js';
import type { CrmContractVersion } from '../registry/store.js';
import { readRegistryOptions } from '../registry/options.js';
import type { RegistryQuery } from '../registry/filters.js';
import { listUndeliveredNotifications, readCard, readTimeline, toStaffUndeliveredNotificationItem } from '../card/store.js';
import type { StaffUndeliveredNotificationItem } from '../card/store.js';
import { authorizeComments, commentGrant, COMMENT_KEY_ENVIRONMENT, readInternalComments, writeInternalComment } from '../card/comments.js';
import type { CommentConfig } from '../card/comments.js';
import { hasContactGrant, readContactDetails, readStoredContact } from '../card/contacts.js';
import type { ContactAudit } from '../card/contacts.js';
import { parseSearch } from '../search/contract.js';
import type { ContactSearchIndex } from '../search/index.js';
import { captureDashboard, dashboardRowsCurrent } from '../dashboard/store.js';
import { dashboardDto, dashboardPage } from '../dashboard/snapshots.js';
import type { DashboardSnapshot, DashboardSnapshots, DashboardSubject } from '../dashboard/snapshots.js';
import type { DashboardLink } from '../dashboard/contract.js';
import type { ConsentBinding, OfferBasis, RequestOffers, SessionSubmit, StaffEvidence,
  StaffEvidencePort } from './basis.js';
import { activePhone, clonePhonePreference, createRequestRow, insertStaffEvidence, modeOf, readContactMode,
  requestRow, updateRequestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact, writePhone,
  writePreference } from './store.js';
import type { RequestRow, Revisions, Snapshots } from './store.js';
import { actorClassOf, checkedReceipt, findEvent, findManualEvent, lockStaffCommandKey, replayReceipt, requestRepresentation, writeEffect } from './effects.js';
import type { Actor, CommandIdentity, EffectReceipt } from './effects.js';
import {
  applyChannelSubmit, findChannelEndpoint, lockReadingBinding, lockReadingConnection, touchIdentityActivity,
} from './channel.js';
import { channelActivityPolicy } from './channel-policy.js';
import type { ActivityPolicyPort, OwnershipBasisPort } from '../identity/continuation.js';
import { numberDigest } from '../identity/number.js';
import {
  bindPhoneEndpoint, cancelPhoneLink, cancelPreliminary, confirmPhoneCallback, createPhoneIntake, createPreliminary,
  invitationBucketKey, isPhoneBindRecorded, isPreliminaryCancelReason, issuePhoneLink, listPreliminary, matchPreliminary,
  preliminaryPublicationIds, redeemPreliminary, spendInvitationQuota, spendMatchQuota, spendPreliminaryIssueQuota,
} from './preliminary.js';
import type { CreatePreliminaryInput, MatchInput, PreliminaryPorts, RedeemInput } from './preliminary.js';
import { claimChannelLink, confirmChannelLink, issueChannelLink, readChannelLink,
  spendClaimAttempt } from './channel-link.js';
import type { ChannelLinkPorts, ClaimInput, ConfirmInput, IssueInput, LinkSession,
  ReadInput } from './channel-link.js';
import { clientStatusOf } from '../history/status.js';
import { readChannelPage, readCursor, readLimit } from '../history/store.js';
import { decodeP07VisitWindows } from '@fixlevelup/p03-contracts/p07';
import type { MessageVisibility, P07ChannelContext, P07ChannelSubmit, P07Environment, P07HistoryPage, P07SubmitResult, P07VisitWindow, RequestMessage } from '@fixlevelup/p03-contracts/p07';
import {
  closeContactTask, listContactTasks, readCallbackNumber, readContactTask, replyToInquiry, returnContactTask,
  takeContactTask, toContactTaskDetailWireDTO, toContactTaskWireDTO,
} from '../../contact-tasks/tasks.js';
import type {
  ContactTaskDetailWireDTO, ContactTaskOutcome, ContactTasksPorts, ContactTaskState, ContactTaskWireDTO,
  ReadCallbackNumberResult, ReplyToInquiryResult,
} from '../../contact-tasks/tasks.js';
import { listStaffMessages, sendStaffMessage } from '../../contact-tasks/messages.js';
import type { StaffMessagePorts } from '../../contact-tasks/messages.js';

export type FProof = Omit<FormSessionSelectorInput, 'body'>;
export type FSubmit = 'createCallback' | 'createRepair';
export type FCommand = 'chooseCallback' | 'withdrawPhonePermission' | 'cancelRequestF';
export type StaffCommand = 'startReview' | 'convertCallback' | 'changeDetails' | 'recordCoverage' | 'changeContact'
  | 'readyForDispatch' | 'withdrawPhoneStaff' | 'cancelRequestStaff';
export interface WriteInput { readonly key: string; readonly ifMatch?: string; readonly bytes: Uint8Array }
export interface WriteResult { readonly receipt: EffectReceipt; readonly replayed: boolean }
export type SyntheticChannelPort = (context: P07ChannelContext) => boolean;
export interface CoverageEffect {
  assess(context: { client: PoolClient; actor: P05Context; request: RequestRow; body: P05Bodies['recordCoverage'];
    eventId: string; recheck: () => Promise<Date> }): Promise<{ id: string; expiresAt: Date }>;
  eligible(client: PoolClient, request: RequestRow): Promise<boolean>;
}
export interface RequestIntakeConfig extends Snapshots {
  readonly currentPolicyId: string;
  /**
   * The VERIFIED platform environment of the channel namespace (§4.1 step 6).
   *
   * It is deliberately a SEPARATE field from `environment` (the envelope namespace of
   * `Snapshots`, used for the payload key slots and the sealed AAD): the two are
   * different facts that happened to share a name, and only this one may be presented
   * as `P07ChannelContext['environment']`. It must equal
   * `foundation.channel_connections.environment` of this composition, which is what
   * `lockConnection` compares against.
   *
   * Absent means the composition has not provisioned the channel namespace at all; the
   * P07 ports then refuse with `NOT_READY` instead of borrowing the envelope value.
   */
  readonly channelEnvironment?: P07Environment;
  /** Independently provisioned expected metadata digest per exact workflow/policy pair. */
  readonly supportedPolicies: ReadonlyMap<string,string>;
  readonly formSourceEntryId: string;
  /**
   * The versioned Б3 inactivity policy of this composition (contract 02 §3.3). It is a
   * SERVER setting: neither the adapter nor the client passes a threshold. Absent means
   * the reviewed default (`default-v1`, 6 months).
   */
  readonly activityPolicy?: ActivityPolicyPort;
  /**
   * The trusted ownership basis of a number (§3.5). When the composition has one, BOTH the
   * standalone command and А2 use it: the conflict rules must not depend on the entry point.
   */
  readonly ownership?: OwnershipBasisPort;
  readonly staffEvidence?: StaffEvidencePort;
  readonly offers?: RequestOffers;
  readonly attachments?: ReadyAttachmentContext;
  readonly coverage?: CoverageEffect;
  readonly comments?: CommentConfig;
  readonly contactAudit?: ContactAudit;
  readonly search?: ContactSearchIndex;
  readonly dashboard?: DashboardSnapshots;
  readonly syntheticChannel?: SyntheticChannelPort;
  readonly preliminary?: PreliminaryIntakeConfig;
  readonly channelLink?: ChannelLinkIntakeConfig;
  readonly contactTasks?: Omit<ContactTasksPorts, 'ring' | 'keySlots' | 'environment'>;
}

/** Provisioned by the closed composition. Call evidence comes from its trusted source. */
export interface PreliminaryIntakeConfig {
  readonly codeTtlMs: number;
  readonly invitationTtlMs: number;
  readonly draftTtlMs: number;
  readonly limits: PreliminaryPorts['limits'];
  readonly serviceNumber: PreliminaryPorts['serviceNumber'];
  readonly verifyCall: (client: PoolClient, input: { requestId: string; contactRevisionId: string;
    staffId: string; callRef: string }) => Promise<boolean>;
}

/**
 * The channel-link half of the composition (§2).
 *
 * `permits` and `readiness` are the two trusted ports of §2.5 and §2.1. Until P07-06
 * provisions the evidence read path, the composition supplies the SYNTHETIC ports the
 * contract names for T: a permit is a server-side lookup with the same fence/recheck
 * shape, and readiness resolves the saved basis. They are injected, never defaulted,
 * so an unprovisioned deployment refuses instead of silently opening a channel.
 */
export interface ChannelLinkIntakeConfig {
  readonly linkTtlMs: number;
  readonly claimAttempts: number;
  readonly permits: ChannelLinkPorts['permits'];
  readonly readiness: ChannelLinkPorts['readiness'];
  readonly recordInternalAttempt: NonNullable<ChannelLinkPorts['recordInternalAttempt']>;
}

type StaffRepair = Omit<P05ManualRepairRequest, 'contact'> & {
  readonly contact: Extract<P05ManualRepairRequest['contact'], { mode: 'PHONE' }>;
};
type StaffPhoneTarget = { readonly requestId: string; readonly contactRevisionId: string;
  readonly key: string; readonly ifMatch: string };
type StaffPhoneCall = StaffPhoneTarget & { readonly callRef: string };
const PRELIMINARY_CAPABILITIES = ['requests.preliminary.read'] as const;
const REDEEM_CAPABILITIES = ['requests.preliminary.read', 'requests.create'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CLOSING = new Set<CommandName>(['WithdrawPhonePermission','CancelRequest']);
const F_COMMANDS: Readonly<Record<FCommand,CommandName>> = Object.freeze({ chooseCallback: 'ChooseCallback',
  withdrawPhonePermission: 'WithdrawPhonePermission', cancelRequestF: 'CancelRequest' });
const STAFF_COMMANDS: Readonly<Record<StaffCommand, readonly [CommandName,P05Capability]>> = Object.freeze({
  startReview: ['StartReview','requests.review'], convertCallback: ['ConvertCallback','requests.review'],
  changeDetails: ['ChangeDetails','requests.review'], recordCoverage: ['RecordCoverageAssessment','requests.coverage.assess'],
  changeContact: ['ChangeContact','requests.contact.manage'], readyForDispatch: ['ReadyForDispatch','requests.ready'],
  withdrawPhoneStaff: ['WithdrawPhonePermission','requests.contact.manage'], cancelRequestStaff: ['CancelRequest','requests.cancel'],
});

function readBody<O extends P05BodyOperation>(operation: O, bytes: Uint8Array): P05Bodies[O] {
  try { return decodeP05Body(operation,bytes); }
  catch (error) {
    if (error instanceof P05DecodeError) {
      const { status } = p05DecodeStatus(error);
      return deny(status === 413 ? 'BODY_TOO_LARGE' : status === 422 ? 'UNPROCESSABLE' : 'INVALID_REQUEST');
    }
    throw error;
  }
}
function requireHeaders(op: P05BodyOperation, input: WriteInput) {
  if (!UUID.test(input.key)) { deny('INVALID_REQUEST'); }
  const needV = (P05_IF_MATCH_OPERATIONS as readonly P05BodyOperation[]).includes(op);
  if (input.ifMatch === undefined) {
    if (needV) { deny('PRECONDITION_REQUIRED'); }
  } else if (!needV || parseP05Etag(input.ifMatch) === null) { deny('INVALID_REQUEST'); }
}

async function activeGiven(client: PoolClient, selector: string, doc: string | undefined): Promise<ConsentBinding> {
  if (!doc) { return deny('CONSENT_REQUIRED'); }
  const { rows } = await client.query<ConsentBinding>(`SELECT c.id,c.document_id,c.document_version_id
    FROM foundation.consent_records c JOIN foundation.legal_documents d ON d.id=c.document_id
    WHERE c.session_id=$1 AND c.document_id=$2 AND c.document_version_id=d.current_version_id
      AND c.action='GIVEN' AND c.purpose='REQUEST_PROCESSING' AND c.source='FORM'
      AND NOT EXISTS(SELECT FROM foundation.consent_records r WHERE r.supersedes_id=c.id) LIMIT 2`, [selector,doc]);
  return rows.length === 1 && rows[0] ? rows[0] : deny('CONSENT_REQUIRED');
}

interface Basis {
  readonly historical: boolean; readonly current: boolean;
  readonly recheck: () => Promise<boolean>;
  readonly historicalLive: () => Promise<boolean>;
  /** Null denotes a legal basis without a time limit, not absent manual evidence. */
  readonly expiresAtMs: number | null;
  readonly manualEvidence?: StaffEvidence;
}
type Authorization = { readonly form?: { selector: string; secret: string }; readonly staff?: P05Context;
  readonly recheck: () => Promise<Date> };
type Decision<T> = (clock: Date) => T;
type Deadline = readonly [expiresAtMs: number, refusal: RequestFailureCode];

function atDecision<T>(deadlines: readonly Deadline[], outcome: () => T): Decision<T> {
  return (clock) => {
    const now = clock.getTime();
    if (!Number.isFinite(now)) { return deny('NOT_READY'); }
    for (const [expiresAtMs, refusal] of deadlines) {
      if (!Number.isSafeInteger(expiresAtMs)) { return deny('NOT_READY'); }
      if (expiresAtMs <= now) { return deny(refusal); }
    }
    return outcome();
  };
}
const basisDeadline = (basis: Basis): readonly Deadline[] =>
  basis.expiresAtMs === null ? [] : [[basis.expiresAtMs,'CONSENT_REQUIRED']];
const decidePrepared = <T>(fn: Decision<T>, clock: Date): T => fn(clock);

/** Isolated P05 application only. There is no HTTP, issuer, secret reader or
 * provider integration in this module. A checked-out connection must belong to
 * an admitted S3 process; no raw environment switch constructs a runtime here. */
export class RequestIntake {
  private readonly logger = new Logger(RequestIntake.name);
  private readonly config: RequestIntakeConfig;
  private readonly hasChannelRequests: boolean;
  constructor(private readonly pool: GuardedPool, private readonly form: FormSessionService,
    private readonly staff: P05AuthorizationApi, config: RequestIntakeConfig) {
    requireRequestEffectsPool(pool);
    this.hasChannelRequests = requireFormSessionPool(pool) === 'P07';
    if (config.keySlots.environment !== config.environment
      || !UUID.test(config.currentPolicyId) || !UUID.test(config.formSourceEntryId) || !config.supportedPolicies.size) {
      throw new Error('Invalid request intake configuration');
    }
    if ([...config.supportedPolicies.values()].some(digest => !/^[0-9a-f]{64}$/.test(digest))) {
      throw new Error('Invalid request policy metadata pins');
    }
    this.config = Object.freeze({ ...config, supportedPolicies: new Map(config.supportedPolicies) });
  }

  private async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect().catch(() => deny('NOT_READY'));
    let commit = false;
    let discard = false;
    try {
      await beginLegalTransaction(client);
      await client.query('SET LOCAL synchronous_commit=on');
      const result = await fn(client);
      commit = true;
      if ((await client.query('COMMIT')).command !== 'COMMIT') { return deny('NOT_READY'); }
      return result;
    } catch (error) {
      if (commit) { discard = true; return deny('NOT_READY'); }
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      if (error instanceof RequestFailure || error instanceof FormSessionError) { throw error; }
      // Driver exceptions (including connection/busy failures) may carry a query
      // and bindings. Do not send them, retry, or reinterpret as a fresh command.
      if (isLifecycleError(error)) {
        if (error.code === 'NOT_FOUND') { return deny('NOT_FOUND'); }
        if (error.code === 'NOT_CONFIGURED' || error.code === 'WRITE_OUTCOME_UNKNOWN') { return deny('NOT_READY'); }
        return deny('CONFLICT');
      }
      return deny('NOT_READY');
    } finally { client.release(discard); }
  }

  private async ruleVersion(client: PoolClient, id: string): Promise<string | null> {
    const { rows: [row] } = await client.query<{ workflow_version: string; policy_revision: string; metadata_sha256: string; digest_ok: boolean }>(`
      SELECT workflow_version,policy_revision,metadata_sha256,metadata_sha256=encode(sha256(convert_to(metadata::text,'UTF8')),'hex') AS digest_ok
      FROM foundation.request_policy_packages WHERE id=$1`, [id]);
    if (!row?.digest_ok || !SUPPORTED_WORKFLOW_VERSIONS.includes(row.workflow_version)
      || this.config.supportedPolicies.get(policyPairKey(row.workflow_version,row.policy_revision)) !== row.metadata_sha256) {
      return null;
    }
    return row.workflow_version;
  }

  private async rules(client: PoolClient, id: string): Promise<string> {
    return await this.ruleVersion(client,id) ?? deny('REQUEST_RULES_UNAVAILABLE');
  }

  /**
   * The FORM base, unchanged from P05. The channel and manual kinds are dispatched by
   * `resolveStaffBasis` (see `basis.ts`), which is where the "no session edge" case used
   * to be mis-routed.
   */
  private async formBasis(client: PoolClient, edge: SessionSubmit): Promise<Basis> {
    return await formBasisOf(client, edge);
  }

  /**
   * A missing submit edge is not sufficient evidence of no committed effect.
   *
   * Kept here rather than moved: it is the F path's own guard, and the channel path
   * cannot reach it (a channel request has no session to be partial about).
   */
  private async noPartialForm(client: PoolClient, selector: string): Promise<void> {
    const partial = await client.query(`SELECT e.id FROM foundation.request_events e WHERE e.actor_session_id=$1
      AND e.command IN ('CreateCallback','CreateRepair') LIMIT 1`, [selector]);
    if (partial.rowCount !== 0) { deny('NOT_READY'); }
  }

  private async knownFormSubmit(client: PoolClient, edge: SessionSubmit, row: RequestRow) {
    const receipt = await checkedReceipt(client,row,edge.event_id);
    if (receipt.command !== edge.submit_command || receipt.principal !== `F:${edge.session_id}` || receipt.version !== 1) {
      return deny('NOT_READY');
    }
    return receipt;
  }

  async submitForm(operation: FSubmit, proof: FProof, input: WriteInput): Promise<WriteResult> {
    requireHeaders(operation,input);
    const prepared = await this.form.prepareRequestProof(proof,true);
    const actor: Actor = { kind: 'F', id: prepared.selector };
    const command = operation === 'createCallback' ? 'CreateCallback' : 'CreateRepair';
    return await this.transaction(async (client) => {
      await this.config.search?.lock(client);
      if (operation === 'createRepair') { await fenceRead(client); }
      await geoFence(client);
      if (operation === 'createRepair') { await this.config.offers?.lock(client); }
      let files: ReadyAttachmentRuntime | undefined;
      if (operation === 'createRepair' && this.config.attachments) {
        try { files = await lockAttachmentRuntime(client,this.config.attachments); }
        catch (error) { if (!isLifecycleError(error) || error.code !== 'NOT_CONFIGURED') { throw error; } }
      }
      const { anchor, recheck } = await prepared.lock(client);
      const edge = await submitEdge(client,{sessionId:anchor.id});
      const doc = await lockConsent(client,edge);
      if (edge) {
        if (!doc || !(await this.formBasis(client,edge)).historical) { await recheck(); return deny('CONSENT_REQUIRED'); }
        const row = await requestRow(client,edge.request_id,true);
        if (!row) { return deny('NOT_READY'); }
        const receipt = await this.knownFormSubmit(client,edge,row);
        await recheck();
        if (receipt.command !== command || receipt.key !== input.key) { return deny('FORM_ALREADY_SUBMITTED'); }
        const body = readBody(operation,input.bytes);
        const result = replayReceipt(this.config.ring,{ actor,command,key:input.key,target:null, match:null,body },receipt);
        await recheck();
        return { receipt: result,replayed: true };
      }
      // No address/contact decode before the live anchor and current exact
      // processing authority have been established independently of that body.
      const consent = await activeGiven(client,anchor.id,doc);
      await recheck();
      await this.noPartialForm(client,anchor.id);
      const body = readBody(operation,input.bytes);
      if (body.consent.evidenceId !== consent.id || body.consent.documentVersionId !== consent.document_version_id) { return deny('CONSENT_REQUIRED'); }
      const city = await currentCity(client);
      if (city.cityId !== anchor.intake_city_id || city.cityVersionId !== anchor.intake_city_version_id) { return deny('CITY_CONTEXT_STALE'); }
      const { finish } = await this.create(client,{ actor,command,key:input.key,target:null,match:null,body },body,city,
        { form:{ selector:anchor.id,secret:prepared.secret }, recheck },consent,files);
      return finish(await recheck());
    });
  }

  async submitStaff(proof: SessionProof, input: WriteInput): Promise<WriteResult> {
    requireHeaders('createManualRequest',input);
    return await this.staffCall(() => this.staff.withP05(proof,['requests.create'],async (staff) => {
      const { client } = staff;
      await this.config.search?.lock(client);
      await fenceRead(client);
      await geoFence(client);
      const actor: Actor = { kind:'STAFF',id:staff.staffId };
      const identity = { actor,key:input.key,target:null,match:null };
      const decode = () => {
        const body = readBody('createManualRequest',input.bytes);
        const command = body.type === 'CALLBACK' ? 'CreateCallback' : 'CreateRepair';
        const cmd: CommandIdentity = { ...identity,command,body };
        return { body,cmd };
      };
      // An immutable hint determines which target must be authorized before
      // decoding PII. It grants no authority and is read again under the key.
      // Fresh-only channel prerequisites never gate historical replay.
      const hint = await findManualEvent(client,identity);
      let fresh: ReturnType<typeof decode> & { city: SingleCityContext } | undefined;
      if (!hint) {
        const city = await currentCity(client);
        await staff.authorizeCity(city.cityId);
        fresh = { ...decode(),city };
        if (fresh.body.type === 'REPAIR' && fresh.body.contact.mode === 'CHANNEL') { await this.config.offers?.lock(client); }
      }
      // The manual route shares one namespace across callback and repair.
      await lockStaffCommandKey(client,actor,'CreateManualRequest',input.key);
      const event = await findManualEvent(client,identity);
      if (hint && hint.id !== event?.id) { return deny('NOT_READY'); }
      if (event) {
        const target = await this.staffTarget(staff,event.request_id);
        if (target.edge) { return deny('NOT_READY'); }
        const { row,basis } = await this.lockedStaffTarget(staff,target);
        if (!basis.historical) { return deny('CONSENT_REQUIRED'); }
        const receipt = await checkedReceipt(client,row,event.id);
        if (!await basis.historicalLive()) { return deny('CONSENT_REQUIRED'); }
        await staff.recheck();
        const { cmd } = fresh ?? decode();
        return atDecision(basisDeadline(basis), () => {
          if (receipt.command !== cmd.command) { return deny('IDEMPOTENCY_KEY_REUSED'); }
          return { receipt:replayReceipt(this.config.ring,cmd,receipt),replayed:true };
        });
      }
      if (!fresh) { return deny('NOT_READY'); }
      return (await this.create(client,fresh.cmd,fresh.body,fresh.city,{ staff, recheck:staff.recheck })).finish;
    },decidePrepared));
  }

  private async create(client: PoolClient, cmd: CommandIdentity, body: P05CallbackRequest | P05RepairRequest | P05ManualRequest,
    city: SingleCityContext, authorization: Authorization, consent?: ConsentBinding, files?: ReadyAttachmentRuntime,
    extraDetails: Readonly<Record<string,string>> = {}, compound?: { readonly sourceVersionId?: string;
      readonly preferredWindows?: readonly P07VisitWindow[] }) {
    const staffBody = 'type' in body ? body : undefined;
    const repair = 'address' in body ? body : undefined;
    const callback = repair ? undefined : body as P05CallbackRequest | Extract<P05ManualRequest,{type:'CALLBACK'}>;
    const staff = authorization.staff;
    const form = authorization.form;
    const { staffEvidence } = this.config;
    const workflow = await this.rules(client,this.config.currentPolicyId);
    const selection: P05ChannelSelection | undefined = 'channelSelection' in body ? body.channelSelection
      : staffBody?.contact.mode === 'CHANNEL' ? staffBody.contact.channelSelection : undefined;
    const mode: DispatchBranch = selection ? 'MESSENGER' : 'PHONE';
    const result = decide({ workflowVersion: workflow, command:cmd.command, actor:staff ? 'S' : 'F',status:null,type:null,branch:mode });
    if (result.decision !== 'EXECUTABLE') { return deny('CONFLICT'); }
    const offer = selection ? await confirmOffer(client,this.config.offers,selection) : undefined;
    const status: RequestStatus = offer ? offer.provider === 'TG' ? 'WAITING_TELEGRAM_LINK' : 'WAITING_CHANNEL_LINK'
      : repair ? 'NEW' : 'CALLBACK_REQUIRED';
    const source = await activeReference(client,'REQUEST_SOURCE',staffBody?.sourceEntryId ?? this.config.formSourceEntryId);
    if (compound?.sourceVersionId !== undefined && source.versionId !== compound.sourceVersionId) { return deny('CONFLICT'); }
    const interval = callback?.callbackIntervalId ? await activeReference(client,'CALLBACK_INTERVAL',callback.callbackIntervalId,city) : null;
    const staffEvidenceTarget = canonicalJson({ cityId:city.cityId, cityVersionId:city.cityVersionId, sourceVersionId:source.versionId,
      operation:cmd.command,key:cmd.key });
    let manual: StaffEvidence | undefined;
    let phone: StaffEvidence | undefined;
    if (staff && staffBody) {
      manual = await confirmEvidence(client,staffEvidence,{ id:staffBody.evidenceId,staffId:staff.staffId,
        purpose:'MANUAL_INTAKE',target:staffEvidenceTarget,canonicalIntent:canonicalJson(body) });
      if (staffBody.contact.mode === 'PHONE') {
        phone = await confirmEvidence(client,staffEvidence,{ id:staffBody.contact.phoneEvidenceId,staffId:staff.staffId,
          purpose:'PHONE_GIVE',target:staffEvidenceTarget,canonicalIntent:canonicalJson(body) });
      }
    } else if (!form || !consent) { return deny('FORBIDDEN'); }
    const ids = { contact:randomUUID(), preference:randomUUID(), address:repair ? randomUUID() : null,
      appliance:repair ? randomUUID() : null, assessment:null };
    const row = await createRequestRow(client,{ id:randomUUID(),customerId:randomUUID(),cityId:city.cityId,
      cityVersionId:city.cityVersionId,policyId:this.config.currentPolicyId,type:repair ? 'REPAIR' : 'CALLBACK',status,revisions:ids });
    await writeContact(client,this.config,row.id,ids.contact,1,mode,body.contact,callback?.comment);
    if (repair && ids.address && ids.appliance) {
      await writeAddress(client,this.config,row,ids.address,1,repair.address);
      await writeAppliance(client,this.config,row.id,ids.appliance,1,repair.appliance,repair.fault);
    }
    await writePreference(client,row.id,ids.preference,1,mode,city.timezone,repair?.urgency,repair?.preferredVisit,
      compound?.preferredWindows);
    await client.query(`INSERT INTO foundation.request_intake_provenance
      (request_id,source_entry_id,source_version_id,callback_entry_id,callback_version_id) VALUES ($1,$2,$3,$4,$5)`,
    [row.id,source.entryId,source.versionId,interval?.entryId ?? null,interval?.versionId ?? null]);
    if (manual && staff) { await insertStaffEvidence(client,row.id,staff.staffId,'MANUAL_INTAKE',manual); }
    if (phone && staff) { await insertStaffEvidence(client,row.id,staff.staffId,'PHONE_GIVE',phone); }
    if (offer) { await this.storeOffer(client,row.id,offer); }
    const event = randomUUID();
    const receipt = await writeEffect(client,this.config.ring,row,cmd,event,randomUUID(),extraDetails);
    if (mode === 'PHONE') { await writePhone(client,row,event,'GIVEN',randomUUID(),phone?.id); }
    if (form && consent) {
      await client.query(`INSERT INTO foundation.request_session_submits
        (session_id,request_id,customer_id,intake_city_id,intake_city_version_id,consent_id,document_id,document_version_id,event_id,submit_command)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [form.selector,row.id,row.customer_id,row.city_id,row.intake_city_version_id,
        consent.id,consent.document_id,consent.document_version_id,event,cmd.command]);
    }
    await this.config.search?.setContact(client,row,body.contact,mode === 'PHONE');
    if (!compound) { await client.query('SET CONSTRAINTS ALL IMMEDIATE'); }
    const deadlines: Deadline[] = [];
    const fileIds = 'attachments' in body ? body.attachments : undefined;
    if (fileIds?.length) {
      if (!files || !form || !consent) { return deny('NOT_READY'); }
      const attached = await admitReadyAttachments(client,files,{ requestId:row.id,session:{sessionId:form.selector,token:form.secret},
        consentEvidenceId:consent.id,consentDocumentVersionId:consent.document_version_id,fileIds });
      deadlines.push([attached.expiresAtMs,'CONFLICT']);
    }
    if (offer) { deadlines.push([offer.validUntil.getTime(),'CHANNEL_NOT_READY']); }
    const evidenceProofs = [manual, phone].filter((proof) => proof !== undefined);
    const ensureEvidence = async () => {
      for (const evidence of evidenceProofs) {
        if (!await staffEvidenceLive(client,staffEvidence,evidence)) { return deny('FORBIDDEN'); }
      }
    };
    if (!compound) { await ensureEvidence(); }
    for (const evidence of evidenceProofs) {
      deadlines.push([evidence.validUntil.getTime(),'FORBIDDEN']);
    }
    for (const reference of [source,interval]) {
      if (reference && reference.validUntil !== null) { deadlines.push([Date.parse(reference.validUntil),'CONFLICT']); }
    }
    // All mutable facts remain under their fences. Expiry is decided at the
    // caller's last F proof or final staff-proof SQL sample, after all awaits.
    const written = { receipt, replayed: false };
    return { result: written, finish: atDecision(deadlines, () => written), ensureEvidence };
  }

  /**
   * P07-03b · the STAFF intake inside a transaction the CALLER already owns.
   *
   * A converted preliminary and a phone intake both need a manual STAFF request as one
   * step of a larger transaction (the conversion edge, the spent code, the
   * attestation). Opening a second transaction inside `withP05` would put those rows
   * in a different snapshot, so the write path is exposed here with the caller's
   * `P05Context` and its already-authorized city.
   *
   * It is the SAME `create` the ordinary manual path uses: every P05 invariant of a
   * manual intake (evidence, consent, provenance, phone permission, effect, audit and
   * outbox) still applies, and the only addition is the `extraDetails` marker that
   * lets the later commands prove a phone intake without a new command name.
   */
  private async submitStaffInTransaction(staff: P05Context, input: {
    readonly key: string; readonly body: P05ManualRequest; readonly city: SingleCityContext;
    readonly ifMatch?: string; readonly extraDetails?: Readonly<Record<string, string>>;
    readonly sourceVersionId?: string; readonly preferredWindows?: readonly P07VisitWindow[];
  }): Promise<WriteResult & { readonly finalize?: () => Promise<Date> }> {
    const { client } = staff;
    await this.config.search?.lock(client);
    await fenceRead(client);
    await geoFence(client);
    // The target city is authorized HERE, not assumed from the caller: the conversion
    // and the phone intake both name a city, and a command that writes into a city the
    // actor is not assigned to must fail like any other P05 command.
    await staff.authorizeCity(input.city.cityId);
    // A city version must belong to the city it is claimed for, or the aggregate would
    // cite a version that never described this city.
    const { rows: [version] } = await client.query<{ present: boolean }>(
      `SELECT true AS present FROM foundation.service_city_versions
       WHERE id=$1 AND city_id=$2`, [input.city.cityVersionId, input.city.cityId]);
    if (!version) { return deny('CONFLICT'); }
    const actor: Actor = { kind: 'STAFF', id: staff.staffId };
    const command: CommandName = input.body.type === 'CALLBACK' ? 'CreateCallback' : 'CreateRepair';
    const cmd: CommandIdentity = { actor, command, key: input.key, target: null, match: input.ifMatch ?? null,
      body: input.body };
    await lockStaffCommandKey(client, actor, 'CreateManualRequest', input.key);
    const known = await findManualEvent(client, cmd);
    if (known) {
      const row = await requestRow(client, known.request_id, false);
      if (!row) { return deny('NOT_READY'); }
      await staff.authorizeCity(row.city_id);
      if (row.city_id !== input.city.cityId) { return deny('NOT_FOUND'); }
      const { rows: [event] } = await client.query<{ matches: boolean }>(
        `SELECT details @> $2::jsonb AS matches FROM foundation.request_events WHERE id=$1 AND request_id=$3`,
        [known.id, JSON.stringify(input.extraDetails ?? {}), row.id]);
      if (!event?.matches) { return deny('IDEMPOTENCY_KEY_REUSED'); }
      const receipt = await checkedReceipt(client, row, known.id);
      const replay = replayReceipt(this.config.ring, cmd, receipt);
      // A replay answers only for a city the actor may still see, and only after the
      // live re-basis: a revoked assignment or an expired session must not read back a
      // recorded result.
      await staff.recheck();
      return { receipt: replay, replayed: true };
    }
    const prepared = await this.create(client, cmd, input.body, input.city, { staff, recheck: staff.recheck },
      undefined, undefined, input.extraDetails ?? {},
      { ...(input.sourceVersionId === undefined ? {} : { sourceVersionId: input.sourceVersionId }),
        ...(input.preferredWindows === undefined ? {} : { preferredWindows: input.preferredWindows }) });
    return { ...prepared.result, finalize: async () => {
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await prepared.ensureEvidence();
      const clock = await staff.recheck();
      prepared.finish(clock);
      return clock;
    } };
  }

  private async storeOffer(client: PoolClient, id: string, offer: OfferBasis): Promise<void> {
    await client.query(`INSERT INTO foundation.request_channel_choices
      (request_id,provider,catalog_version_id,option_version_id,readiness_basis_id) VALUES ($1,$2,$3,$4,$5)`,
    [id,offer.provider,offer.catalogVersionId,offer.optionVersionId,offer.basisId]);
  }

  private mapLifecycleError(error: unknown): never {
    if (isLifecycleError(error)) {
      if (error.code === 'NOT_FOUND') { return deny('NOT_FOUND'); }
      if (error.code === 'NOT_CONFIGURED' || error.code === 'WRITE_OUTCOME_UNKNOWN') { return deny('NOT_READY'); }
      return deny('CONFLICT');
    }
    throw error;
  }

  private async staffCall<T>(run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (error instanceof P05CommitUnknown) { return deny('NOT_READY'); }
      return this.mapLifecycleError(error);
    }
  }

  private preliminaryConfig(): PreliminaryIntakeConfig {
    if (!this.hasChannelRequests || !this.config.preliminary) { return deny('NOT_READY'); }
    return this.config.preliminary;
  }

  /**
   * The channel namespace of this composition, or a refusal.
   *
   * `environment` is the ENVELOPE namespace (key slots, sealed AAD) and must never be
   * substituted here: a number digested under an envelope label is not the number the
   * adapter proved under `P07ChannelContext['environment']`. An unprovisioned value is
   * a configuration defect, so it fails closed rather than defaulting.
   */
  private channelEnvironment(): P07Environment {
    return this.config.channelEnvironment ?? deny('NOT_READY');
  }

  private preliminaryPorts(config: PreliminaryIntakeConfig): PreliminaryPorts {
    return {
      ring: this.config.ring, keySlots: this.config.keySlots, environment: this.config.environment,
      channelEnvironment: this.channelEnvironment(),
      policyId: this.config.currentPolicyId, workflow: (client, id) => this.rules(client, id),
      activityPolicy: this.config.activityPolicy ?? channelActivityPolicy,
      ...(this.config.ownership === undefined ? {} : { ownership: this.config.ownership }),
      quotaBoundary: 'COMPOSITION',
      codeTtlMs: config.codeTtlMs, invitationTtlMs: config.invitationTtlMs, draftTtlMs: config.draftTtlMs,
      limits: config.limits,
      serviceNumber: (client, cityId) => config.serviceNumber(client, cityId),
      consentDocumentVersion: async (client) => {
        const { rows: [document] } = await client.query<{ current_version_id: string | null }>(
          `SELECT current_version_id FROM foundation.legal_documents
           WHERE purpose='REQUEST_PROCESSING' AND kind='CONSENT_FORM'`);
        return document?.current_version_id ?? deny('CONSENT_REQUIRED');
      },
      draftSource: async (client) => {
        const source = await activeReference(client, 'REQUEST_SOURCE', this.config.formSourceEntryId);
        return { entryId: source.entryId, versionId: source.versionId };
      },
      contactNumberDigest: async (client, input) => {
        const contact = await readStoredContact(client, {
          id: input.requestId, current_contact_revision_id: input.contactRevisionId,
        }, this.config);
        // The contact digest is the CHANNEL namespace: `requireProof` digests the
        // presented number under `P07ChannelContext['environment']`, so the stored
        // number must be digested under the same value or a lawful binding can never
        // match its own proof.
        return numberDigest(this.config.ring, this.channelEnvironment(), contact.phone).digest;
      },
    };
  }

  private async lockPreliminaryFileRuntime(client: PoolClient): Promise<ReadyAttachmentRuntime | undefined> {
    if (!this.config.attachments) { return undefined; }
    try { return await lockAttachmentRuntime(client, this.config.attachments); }
    catch (error) {
      if (isLifecycleError(error) && error.code === 'NOT_CONFIGURED') { return undefined; }
      throw error;
    }
  }

  async createPreliminary(proof: FProof, input: Omit<CreatePreliminaryInput, 'sessionId' | 'sessionRecheck'>) {
    const config = this.preliminaryConfig();
    if (!UUID.test(input.key)) { return deny('INVALID_REQUEST'); }
    preliminaryPublicationIds(input.publicationIds);
    const ports = this.preliminaryPorts(config);
    const prepared = await this.form.prepareRequestProof(proof, true);
    const quotaAllowed = await this.transaction(async (client) => {
      await fenceRead(client);
      await geoFence(client);
      const { anchor } = await prepared.lock(client);
      if (!anchor.intake_city_id) { return deny('NOT_READY'); }
      return await spendPreliminaryIssueQuota(client, ports, {
        sessionId: anchor.id, cityId: anchor.intake_city_id, key: input.key,
      });
    });
    if (!quotaAllowed) { return deny('QUOTA'); }
    return await this.transaction(async (client) => {
      await fenceRead(client);
      await geoFence(client);
      const files = input.publicationIds?.length ? await this.lockPreliminaryFileRuntime(client) : undefined;
      const { anchor, recheck } = await prepared.lock(client);
      if (!anchor.intake_city_id) { return deny('NOT_READY'); }
      const serviceNumber = await ports.serviceNumber(client, anchor.intake_city_id);
      const result = await createPreliminary(client, {
        ...ports,
        ...(files === undefined ? {} : { captureDraftFiles: (inner, target) => captureReadyPreliminaryFiles(inner, files, {
          ...target, session: { sessionId: anchor.id, token: prepared.secret },
        }) }),
      }, { ...input, sessionId: anchor.id, sessionRecheck: recheck, quotaCharged: true });
      return { ...result, serviceNumber };
    });
  }

  async readPreliminaryStatus(
    proof: FProof,
    preliminaryId: string,
  ): Promise<{ readonly preliminaryId: string; readonly state: 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED'; readonly expiresAt: string }> {
    if (!UUID.test(preliminaryId)) { return deny('INVALID_REQUEST'); }
    const normalizedId = preliminaryId.toLowerCase();
    const prepared = await this.form.prepareRequestProof(proof, false);
    return await this.transaction(async (client) => {
      await fenceRead(client);
      const { anchor } = await prepared.lock(client);
      const { rows: [row] } = await client.query<{
        id: string;
        state: 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';
        expires_at: Date;
        db_now: Date;
      }>(
        `SELECT p.id, p.state, COALESCE(c.expires_at, p.purge_after) AS expires_at, clock_timestamp() AS db_now
         FROM foundation.intake_preliminary_requests p
         JOIN foundation.intake_preliminary_contexts ctx ON ctx.preliminary_id = p.id
         LEFT JOIN foundation.intake_call_codes c ON c.preliminary_id = p.id
         WHERE p.id = $1 AND ctx.session_id = $2`,
        [normalizedId, anchor.id],
      );
      if (!row) { return deny('NOT_FOUND'); }
      const state = row.state === 'OPEN' && row.expires_at.getTime() <= row.db_now.getTime()
        ? 'EXPIRED'
        : row.state;
      return {
        preliminaryId: row.id,
        state,
        expiresAt: row.expires_at.toISOString(),
      };
    });
  }

  /**
   * §2 — the channel-link half of the composition.
   *
   * Issue/Read/Confirm are F-authorized: the same `prepareRequestProof(..., true)`
   * that the form submit path uses, whose `lock()` is the live F anchor and whose
   * `recheck()` re-proves the session at T0. Claim is C-authorized: the adapter has
   * already verified the private channel context and the platform proof, so this
   * layer supplies no F anchor at all.
   */
  private channelLinkPorts(config: ChannelLinkIntakeConfig): ChannelLinkPorts {
    return {
      ring: this.config.ring, keySlots: this.config.keySlots, environment: this.config.environment,
      channelEnvironment: this.channelEnvironment(),
      policyId: this.config.currentPolicyId, workflow: (client, id) => this.rules(client, id),
      activityPolicy: this.config.activityPolicy ?? channelActivityPolicy,
      ...(this.config.ownership === undefined ? {} : { ownership: this.config.ownership }),
      linkTtlMs: config.linkTtlMs, claimAttempts: config.claimAttempts,
      permits: config.permits, readiness: config.readiness,
      consentDocumentVersion: async (client) => {
        const { rows: [document] } = await client.query<{ current_version_id: string | null }>(
          `SELECT current_version_id FROM foundation.legal_documents
           WHERE purpose='REQUEST_PROCESSING' AND kind='CONSENT_FORM'`);
        return document?.current_version_id ?? deny('CONSENT_REQUIRED');
      },
      ...(this.config.syntheticChannel === undefined ? {} : { syntheticChannel: this.config.syntheticChannel }),
      recordInternalAttempt: async (attempt) => {
        try {
          this.logger.warn(JSON.stringify({
            event: 'CHANNEL_LINK_INTERNAL_ATTEMPT',
            operation: attempt.operation,
            reason: attempt.reason,
            linkId: attempt.linkId,
            actorSessionId: attempt.actorSessionId,
          }));
        } catch {
          // Never let logger failure mask the neutral 404 refusal.
        }
        try {
          await config.recordInternalAttempt(attempt);
        } catch {
          // Never turn a foreign link's 404 NOT_FOUND into 503 NOT_READY.
        }
      },
    };
  }

  private channelLinkConfig(): ChannelLinkIntakeConfig {
    const config = this.config.channelLink;
    // Fail closed: an unprovisioned composition must not silently issue links.
    if (!this.hasChannelRequests || config === undefined) { return deny('NOT_READY'); }
    return config;
  }

  async issueChannelLink(proof: FProof, input: Omit<IssueInput, 'session'>) {
    const config = this.channelLinkConfig();
    if (!UUID.test(input.key) || !UUID.test(input.requestId)) { return deny('INVALID_REQUEST'); }
    const prepared = await this.form.prepareRequestProof(proof, true);
    return await this.transaction(async (client) => {
      await fenceRead(client);
      await geoFence(client);
      const { anchor, recheck } = await prepared.lock(client);
      const session: LinkSession = { sessionId: anchor.id, recheck };
      return await issueChannelLink(client, this.channelLinkPorts(config), { ...input, session });
    });
  }

  async readChannelLink(proof: FProof, input: Omit<ReadInput, 'session'>) {
    const config = this.channelLinkConfig();
    if (!UUID.test(input.linkId)) { return deny('INVALID_REQUEST'); }
    const prepared = await this.form.prepareRequestProof(proof, false);
    return await this.transaction(async (client) => {
      await fenceRead(client);
      await geoFence(client);
      const { anchor, recheck } = await prepared.lock(client);
      const session: LinkSession = { sessionId: anchor.id, recheck };
      return await readChannelLink(client, this.channelLinkPorts(config), { ...input, session });
    });
  }

  /**
   * Claim is a C command: the adapter proves the platform account, so no F proof is
   * involved. The transaction still takes the global fences in the contract's order.
   *
   * The attempt budget is spent in a SEPARATE transaction that commits before the
   * claim itself — the `T_quota` shape of contract §3. An increment inside the claim's
   * transaction would be rolled back by every refusal it is meant to count (the
   * service rolls back on `deny`), so the bound would bound nothing. Spending first is
   * what makes "a bounded number of attempts" true; a refusal of the claim afterwards
   * leaves the counter spent, which is the whole point.
   */
  async claimChannelLink(input: Omit<ClaimInput, 'attempt'>) {
    const config = this.channelLinkConfig();
    if (!UUID.test(input.key) || !UUID.test(input.linkId)) { return deny('INVALID_REQUEST'); }
    // §2.6: the attempt is reserved and its verdict is judged in its OWN committed
    // transaction, then carried into the decision. The bound is decided exactly once.
    const ports = this.channelLinkPorts(config);
    const attempt = await this.transaction(async (client) => {
      await geoFence(client);
      return await spendClaimAttempt(client, ports, input);
    });
    // The ONE neutral refusal of §2.2: an exhausted budget is indistinguishable from a
    // link that never existed, so the limit cannot be probed either.
    if (!attempt.admitted) { return deny('NOT_FOUND'); }
    return await this.transaction(async (client) => {
      await geoFence(client);
      return await claimChannelLink(client, ports, { ...input, attempt });
    });
  }

  async confirmChannelLink(proof: FProof, input: Omit<ConfirmInput, 'session'>) {
    const config = this.channelLinkConfig();
    if (!UUID.test(input.key) || !UUID.test(input.linkId)) { return deny('INVALID_REQUEST'); }
    const prepared = await this.form.prepareRequestProof(proof, true);
    return await this.transaction(async (client) => {
      await fenceRead(client);
      await geoFence(client);
      const { anchor, recheck } = await prepared.lock(client);
      const session: LinkSession = { sessionId: anchor.id, recheck };
      const result = await confirmChannelLink(client, this.channelLinkPorts(config), { ...input, session });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return result;
    });
  }

  async listPreliminary(proof: SessionProof, input: Parameters<typeof listPreliminary>[2]) {
    const ports = this.preliminaryPorts(this.preliminaryConfig());
    if (!Number.isInteger(input.limit) || input.limit < 1) { return deny('INVALID_REQUEST'); }
    return await this.staffCall(() => this.staff.withP05Read(proof, PRELIMINARY_CAPABILITIES, async (staff) => {
      await geoFence(staff.client);
      await staff.authorizeCity(input.cityId);
      return await listPreliminary(staff.client, ports, input);
    }));
  }

  async matchPreliminary(proof: SessionProof, input: Omit<MatchInput, 'staffId'>) {
    const ports = this.preliminaryPorts(this.preliminaryConfig());
    // Both phases reauthorize the city. Quota commits independently before any lookup.
    const allowed = await this.staffCall(() => this.staff.withP05ScopedCommand(proof, PRELIMINARY_CAPABILITIES, async (staff) => {
      await geoFence(staff.client);
      await staff.authorizeCity(input.cityId);
      return await spendMatchQuota(staff.client, ports, { cityId: input.cityId, staffId: staff.staffId });
    }));
    if (!allowed) { return deny('QUOTA'); }
    const match = await this.staffCall(() => this.staff.withP05ScopedCommand(proof, PRELIMINARY_CAPABILITIES, async (staff) => {
      await geoFence(staff.client);
      await staff.authorizeCity(input.cityId);
      return await matchPreliminary(staff.client, ports, { ...input, staffId: staff.staffId });
    }));
    return match ?? deny('NOT_FOUND');
  }

  async cancelPreliminary(proof: SessionProof, input: Omit<Parameters<typeof cancelPreliminary>[2], 'staffId' | 'cityId'>) {
    const ports = this.preliminaryPorts(this.preliminaryConfig());
    if (!UUID.test(input.key) || !UUID.test(input.preliminaryId)) { return deny('INVALID_REQUEST'); }
    if (!isPreliminaryCancelReason(input.reason)) { return deny('INVALID_REQUEST'); }
    if (!Number.isInteger(input.ifMatch) || input.ifMatch < 1) { return deny('PRECONDITION_FAILED'); }
    return await this.staffCall(() => this.staff.withP05Command(proof, PRELIMINARY_CAPABILITIES, 'AGGREGATE', async (staff) => {
      await geoFence(staff.client);
      const { rows: [target] } = await staff.client.query<{ city_id: string }>(
        'SELECT city_id FROM foundation.intake_preliminary_requests WHERE id=$1', [input.preliminaryId]);
      if (!target) { return deny('NOT_FOUND'); }
      await staff.authorizeCity(target.city_id);
      return await cancelPreliminary(staff.client, ports, { ...input, staffId: staff.staffId });
    }));
  }

  async redeemPreliminary(proof: SessionProof, input: Omit<RedeemInput, 'staffId' | 'contact' | 'source' | 'commandIntent'> & {
    readonly contact: StaffRepair['contact'];
    readonly evidenceId: string;
    readonly changes?: Partial<Pick<StaffRepair, 'address' | 'appliance' | 'fault' | 'urgency' | 'preferredVisit'>>;
  }) {
    const config = this.preliminaryConfig();
    if (!UUID.test(input.key) || !UUID.test(input.preliminaryId)) { return deny('INVALID_REQUEST'); }
    return await this.staffCall(() => this.staff.withP05Command(proof, REDEEM_CAPABILITIES, 'REQUEST', async (staff) => {
      const { client } = staff;
      await this.config.search?.lock(client);
      await fenceRead(client);
      await geoFence(client);
      await staff.authorizeCity(input.cityId);
      const ports = this.preliminaryPorts(config);
      let files: ReadyAttachmentRuntime | undefined;
      try { files = await this.lockPreliminaryFileRuntime(client); }
      catch (error) { this.mapLifecycleError(error); }
      const { changes, evidenceId, ...command } = input;
      let finalize: (() => Promise<Date>) | undefined;
      return await redeemPreliminary(client, {
        ...ports,
        ...(files === undefined ? {} : {
          transferDraftFiles: async (inner, target) => {
            try { return await transferReadyPreliminaryFiles(inner, files, target); }
            catch (error) { this.mapLifecycleError(error); }
          },
        }),
      }, {
        ...command, source: 'PHONE', staffId: staff.staffId,
        commandIntent: { evidenceId, contact: input.contact, changes: changes ?? null },
      }, async (inner, effect) => {
        if (!effect.basis) { return deny('NOT_READY'); }
        const { cityVersionId, sourceEntryId, sourceVersionId } = effect.basis;
        const city = await this.preliminaryStaffCity(staff, effect.cityId, cityVersionId);
        const body = this.preliminaryManualRepair({
          address: effect.draft.address, appliance: effect.draft.appliance, fault: effect.draft.fault,
          ...changes, type: 'REPAIR', sourceEntryId, evidenceId, contact: input.contact,
        });
        const preferredWindows = this.preliminaryVisitWindows(effect.draft.preferredWindows);
        const editedFields = changes === undefined ? [] : [
          ...(['address', 'appliance', 'fault'] as const).filter((field) =>
            changes[field] !== undefined && canonicalJson(body[field]) !== canonicalJson(effect.draft[field])),
          ...(['urgency', 'preferredVisit'] as const).filter((field) => changes[field] !== undefined),
        ];
        const prepared = await this.submitStaffInTransaction(staff, {
          key: effect.key, body, city, sourceVersionId, preferredWindows,
          extraDetails: { ...effect.extraDetails, editedFields: editedFields.join(',') },
        });
        if (prepared.replayed) { return deny('CONFLICT'); }
        finalize = prepared.finalize;
        const { receipt } = prepared;
        if (effect.draft.noCall) {
          await inner.query(`INSERT INTO foundation.request_call_policies(request_id,mode,source,event_id)
            VALUES ($1,'DO_NOT_CALL','STAFF_MANUAL',$2)`, [receipt.requestId, receipt.eventId]);
        }
        return receipt;
      }, async () => await finalize?.());
    }));
  }

  private preliminaryVisitWindows(value: readonly unknown[]): readonly P07VisitWindow[] {
    try { return decodeP07VisitWindows(value); }
    catch (error) {
      if (error instanceof P05DecodeError) { return deny('UNPROCESSABLE'); }
      throw error;
    }
  }

  private preliminaryManualRepair(input: unknown): StaffRepair {
    try {
      const result = decodeP05ManualRequest(input);
      if (result.type === 'REPAIR' && result.contact.mode === 'PHONE') {
        return { ...result, contact: result.contact };
      }
    } catch (error) {
      if (!(error instanceof P05DecodeError)) { throw error; }
    }
    return deny('UNPROCESSABLE');
  }

  private async preliminaryStaffCity(staff: P05Context, cityId: string, versionId?: string): Promise<SingleCityContext> {
    await staff.authorizeCity(cityId);
    const { rows: [version] } = await staff.client.query<{ id: string; timezone: string }>(
      `SELECT v.id,v.timezone FROM foundation.service_city_versions v
       JOIN foundation.service_cities c ON c.id=v.city_id
       WHERE c.id=$1 AND v.id=coalesce($2::uuid,c.current_version_id)`, [cityId, versionId ?? null]);
    if (!version) { return deny('NOT_FOUND'); }
    return { cityId, cityVersionId: version.id, timezone: version.timezone };
  }

  async createPhoneIntake(proof: SessionProof, input: { readonly cityId: string; readonly key: string; readonly body: unknown }) {
    this.preliminaryConfig();
    if (!UUID.test(input.key)) { return deny('INVALID_REQUEST'); }
    return await this.staffCall(() => this.staff.withP05(proof, ['requests.create'], async (staff) => {
      await this.config.search?.lock(staff.client);
      await fenceRead(staff.client);
      await geoFence(staff.client);
      const city = await this.preliminaryStaffCity(staff, input.cityId);
      const body = this.preliminaryManualRepair(input.body);
      let finalize: (() => Promise<Date>) | undefined;
      const result = await createPhoneIntake(staff.client, { staffId: staff.staffId }, async (extraDetails) => {
        const prepared = await this.submitStaffInTransaction(staff, { body, city, key: input.key, extraDetails });
        finalize = prepared.finalize;
        return prepared;
      });
      await finalize?.();
      return result;
    }));
  }

  async confirmPhoneCallback(proof: SessionProof, input: StaffPhoneCall) {
    return await this.staffPhoneCommand(proof, 'requests.review', input,
      (staff, ports) => confirmPhoneCallback(staff.client, ports, { ...input, staffId: staff.staffId }));
  }

  async issuePhoneLink(proof: SessionProof, input: StaffPhoneCall) {
    const ports = this.preliminaryPorts(this.preliminaryConfig());
    if (![input.key, input.requestId, input.contactRevisionId].every((id) => UUID.test(id))) {
      return deny('INVALID_REQUEST');
    }
    if (!parseP05Etag(input.ifMatch)) { return deny('PRECONDITION_FAILED'); }
    const allowed = await this.staffCall(() => this.staff.withP05ScopedCommand(proof, ['requests.read', 'requests.review'],
      async (staff) => {
        await geoFence(staff.client);
        const request = await requestRow(staff.client, input.requestId, false);
        if (!request) { return deny('NOT_FOUND'); }
        // The city is authorized BEFORE anything is read or spent: the scoped read would
        // otherwise answer about a request this principal may not see.
        await staff.authorizeCity(request.city_id);
        // §4 п. 3: a REPLAY of an already recorded command returns its original receipt
        // even when the budget for NEW issuances is exhausted. Spending first would answer
        // `QUOTA` to a caller whose invitation already exists — the retry of a successful
        // command would look like a refusal. The journal is therefore asked BEFORE the
        // spend, and the spend is unchanged for a genuinely new key.
        if (await this.phoneIssueAlreadyRecorded(staff.client, { ...input, staffId: staff.staffId })) {
          return true;
        }
        return await spendInvitationQuota(staff.client, ports, { type: 'INVITE_ISSUE',
          key: staff.staffId.toLowerCase(), limit: ports.limits.invitationIssue });
      }));
    if (!allowed) { return deny('QUOTA'); }
    return await this.staffPhoneCommand(proof, 'requests.review', input,
      (staff, commandPorts) => issuePhoneLink(staff.client, commandPorts, { ...input, staffId: staff.staffId }));
  }

  /**
   * Whether this exact key was already recorded by a previous Issue.
   *
   * It is a READ of the command journal, so it creates no effect and needs no quota: it
   * only decides whether the attempt has to be charged again. The command itself still
   * owns the fingerprint comparison and the receipt, so a key reused with different
   * content is not silently accepted here.
   */
  private async phoneIssueAlreadyRecorded(client: PoolClient,
    input: StaffPhoneCall & { readonly staffId: string }): Promise<boolean> {
    const { rows } = await client.query(
      `SELECT 1 FROM foundation.intake_call_operations
        WHERE operation='ISSUE_INVITATION' AND actor_scope=$1 AND idempotency_key=$2`,
      [`STAFF:${input.staffId}`, input.key]);
    return rows.length > 0;
  }

  async cancelPhoneLink(proof: SessionProof, input: StaffPhoneTarget & { readonly invitationId: string }) {
    if (!UUID.test(input.invitationId)) { return deny('INVALID_REQUEST'); }
    return await this.staffPhoneCommand(proof, 'requests.cancel', input,
      (staff, ports) => cancelPhoneLink(staff.client, ports, { ...input, staffId: staff.staffId }));
  }

  private async staffPhoneCommand<T>(proof: SessionProof, capability: P05Capability, input: StaffPhoneTarget | StaffPhoneCall,
    callback: (staff: P05Context, ports: PreliminaryPorts) => Promise<T>): Promise<T> {
    const config = this.preliminaryConfig();
    if (![input.key, input.requestId, input.contactRevisionId].every((id) => UUID.test(id))) { return deny('INVALID_REQUEST'); }
    if (!parseP05Etag(input.ifMatch)) { return deny('PRECONDITION_FAILED'); }
    return await this.staffCall(() => this.staff.withP05(proof, [capability], async (staff) => {
      await geoFence(staff.client);
      const { row: current, basis } = await this.scopedStaffRequest(staff, input.requestId);
      if (!await basis.historicalLive()) { return deny('CONSENT_REQUIRED'); }
      if (current.current_contact_revision_id !== input.contactRevisionId) { return deny('PRECONDITION_FAILED'); }
      if ('callRef' in input) {
        if (typeof input.callRef !== 'string' || !input.callRef.trim().length || input.callRef.length > 160) { return deny('NOT_FOUND'); }
        if (!await config.verifyCall(staff.client, { ...input, staffId: staff.staffId, callRef: input.callRef })) {
          return deny('NOT_FOUND');
        }
      }
      return await callback(staff, this.preliminaryPorts(config));
    }));
  }

  async bindPhoneRequestEndpoint(input: Parameters<typeof bindPhoneEndpoint>[2]) {
    const ports = this.preliminaryPorts(this.preliminaryConfig());
    if (input.proof.method === 'SYNTHETIC_TEST' && (input.channel.environment !== 'SYNTHETIC'
      || this.config.syntheticChannel?.(input.channel) !== true)) { return deny('CHANNEL_PROOF_REQUIRED'); }
    if (![input.key, input.invitationId, input.consentEvidenceRef].every((id) => UUID.test(id))) { return deny('INVALID_REQUEST'); }
    const alreadyRecorded = await this.transaction(async (client) => {
      await geoFence(client);
      return await isPhoneBindRecorded(client, ports, {
        invitationId: input.invitationId, token: input.token,
        channel: input.channel, key: input.key,
      });
    });
    if (!alreadyRecorded) {
      const key = invitationBucketKey(ports, input.channel);
      if (key === undefined) { return deny('NOT_READY'); }
      // §4 п.3: the presentation budget is spent BEFORE the command holds any lock, so a
      // refusal or a rollback cannot refund it — and so the spend never waits on the
      // command's own connection while that connection waits for a pool slot.
      const allowed = await this.transaction(async (quotaClient) => await spendInvitationQuota(quotaClient, ports,
        { type: 'INVITE_REDEEM', key, limit: ports.limits.invitationRedeem }));
      if (!allowed) { return deny('QUOTA'); }
    }
    return await this.transaction(async (client) => {
      await geoFence(client);
      const result = await bindPhoneEndpoint(client, ports, input);
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return result;
    });
  }

  private async staffTarget(staff: P05Context, id: string) {
    const row = await requestRow(staff.client,id,false);
    if (!row) { return deny('NOT_FOUND'); }
    await staff.authorizeCity(row.city_id);
    const edge = await submitEdge(staff.client,{ requestId:id });
    return { row,edge };
  }

  private async lockStaffBasis(client: PoolClient, targets: readonly Awaited<ReturnType<RequestIntake['staffTarget']>>[]) {
    const edges = targets.flatMap(({ edge }) => edge ? [edge] : []);
    for (const id of [...new Set(edges.map(e => e.session_id))].sort()) {
      if (!await lockRequestSession(client,id)) { return deny('NOT_READY'); }
    }
    const docs = new Map(edges.map(e => [e.document_id,e]));
    for (const id of [...docs.keys()].sort()) {
      if (!await lockConsent(client,docs.get(id))) { return deny('NOT_READY'); }
    }
  }

  private async lockedStaffTarget(staff: P05Context, target: Awaited<ReturnType<RequestIntake['staffTarget']>>) {
    const { client } = staff;
    const row = await requestRow(client,target.row.id,true);
    if (!row || row.city_id !== target.row.city_id) { return deny('NOT_FOUND'); }
    const linked = target.edge;
    if (linked) { await this.knownFormSubmit(client,linked,row); }
    // The basis decides the branch, not the presence of a session edge: a channel
    // request has no edge and must still be readable.
    const basis = await resolveStaffBasis(client,row,linked,this.config.staffEvidence,this.hasChannelRequests);
    await staff.recheck();
    return { row,basis };
  }

  private async scopedStaffRequest(staff: P05Context, id: string) {
    const target = await this.staffTarget(staff,id);
    await this.lockStaffBasis(staff.client,[target]);
    return await this.lockedStaffTarget(staff,target);
  }

  async readStaff(proof: SessionProof, id: string) {
    return await this.staffCall(() => this.staff.withP05(proof,['requests.read'],async (staff) => {
      const { row,basis } = await this.scopedStaffRequest(staff,id);
      const available = await basis.historicalLive();
      return (clock: Date) => requestRepresentation('STAFF',row,available
        && (basis.expiresAtMs === null || clock.getTime() < basis.expiresAtMs));
    },decidePrepared));
  }

  private async readCrmTarget<T, R>(proof: SessionProof, id: string,
    project: (staff: P05Context, row: RequestRow, basis: Basis) => Promise<T>, restricted: (row: RequestRow) => R) {
    return await this.staffCall(() => this.staff.withP05(proof, ['requests.read'], async staff => {
      const { row,basis } = await this.scopedStaffRequest(staff,id);
      if (!basis.historical) { return () => restricted(row); }
      const stillCurrent = await this.crmBasisAtDecision(staff,basis);
      const data = await project(staff,row,basis);
      const available = await basis.historicalLive();
      return (clock: Date) => available && (basis.expiresAtMs === null || clock.getTime() < basis.expiresAtMs)
        && stillCurrent()
        ? data : restricted(row);
    },decidePrepared));
  }

  private async crmBasisAtDecision(staff: P05Context, basis: Basis): Promise<() => boolean> {
    const evidence = basis.manualEvidence;
    if (!evidence) { return () => true; }
    const isCurrent = await this.config.staffEvidence?.openRegistry?.(staff.client);
    if (!isCurrent) { return deny('NOT_READY'); }
    return () => isCurrent(evidence);
  }

  async readStaffCard(proof: SessionProof, id: string, contractVersion?: CrmContractVersion) {
    return await this.readCrmTarget(proof, id, async (staff,row,basis) => {
      const { branch, ...card } = await readCard(
        staff.client,
        row,
        this.hasChannelRequests,
        contractVersion === undefined ? undefined : { contractVersion },
      );
      let canStartReview = false;
      if (basis.current && branch !== null && (row.status === 'NEW' || row.status === 'CALLBACK_REQUIRED')
        && await staff.hasCityGrant('requests.review',row.city_id)) {
        const workflowVersion = await this.ruleVersion(staff.client,row.workflow_package_id);
        canStartReview = workflowVersion !== null && decide({ workflowVersion, command:'StartReview',
          actor:'S',status:row.status,type:row.type,branch }).decision === 'EXECUTABLE';
      }
      const comments = this.config.comments?.keySlots.environment === COMMENT_KEY_ENVIRONMENT ? await commentGrant(staff,row) : undefined;
      const contacts = this.config.contactAudit && basis.current && await hasContactGrant(staff,row.city_id);
      const unavailable = { ...card.unavailable,comments:comments?.canRead ? 'available' : 'not_ready',
        contactDetails:contacts ? 'available' : 'not_ready' };
      return { data:{ ...card,canStartReview,unavailable },commandEtag:requestRepresentation('STAFF',row,true).etag,
        canAddComment:basis.current && comments?.canWrite === true };
    }, row => ({ data:{ version:row.row_version },commandEtag:null,canAddComment:false }));
  }

  async readStaffTimeline(proof: SessionProof, id: string) {
    return await this.readCrmTarget(proof,id,(staff,row) => readTimeline(staff.client,row,this.hasChannelRequests),() => ({ items:[] }));
  }

  async readStaffUndeliveredNotifications(
    proof: SessionProof,
    requestId: string,
  ): Promise<{ readonly items: readonly StaffUndeliveredNotificationItem[] }> {
    if (typeof requestId !== 'string' || !UUID.test(requestId)) {
      return await this.staffCall(() =>
        this.staff.withP05(proof, ['requests.read'], () => deny('NOT_FOUND')),
      );
    }
    return await this.readCrmTarget(
      proof,
      requestId,
      async (staff, row) => {
        if (!this.hasChannelRequests) { return { items: [] }; }
        const items = await listUndeliveredNotifications(staff.client, row.id);
        return { items: items.map(toStaffUndeliveredNotificationItem) };
      },
      () => ({ items: [] }),
    );
  }

  private contactTaskPorts(): ContactTasksPorts {
    if (!this.hasChannelRequests || !this.config.contactTasks) { return deny('NOT_READY'); }
    return {
      ring: this.config.ring,
      keySlots: this.config.keySlots,
      environment: this.config.environment,
      ...this.config.contactTasks,
    };
  }

  private staffMessagePorts(): StaffMessagePorts {
    const ports = this.contactTaskPorts();
    return {
      ring: ports.ring,
      environment: ports.environment,
      gate: ports.gate,
      staffCapability: ports.staffCapability,
      audit: ports.audit,
    };
  }

  private async staffActorId(proof: SessionProof): Promise<string> {
    const inspector = (this.staff as P05AuthorizationApi & {
      inspectAccess?: (sessionProof: SessionProof) => Promise<AccessView>;
    }).inspectAccess;
    if (!inspector) { return deny('NOT_READY'); }
    const view = await inspector.call(this.staff, proof);
    return view.staffId;
  }

  async listContactTasks(
    proof: SessionProof,
    input: { readonly cityId: string; readonly state?: ContactTaskState },
  ): Promise<{ readonly items: readonly ContactTaskWireDTO[] }> {
    const ports = this.contactTaskPorts();
    const tasks = await this.staffCall(() => this.staff.withP05(proof, ['requests.read'], async (staff) => {
      await geoFence(staff.client);
      await staff.authorizeCity(input.cityId);
      return await listContactTasks(staff.client, {
        ...ports,
        staffEvidence: this.config.staffEvidence,
      }, {
        staffId: staff.staffId,
        cityId: input.cityId,
        ...(input.state === undefined ? {} : { state: input.state }),
        hasChannelRequests: this.hasChannelRequests,
      });
    }));
    return { items: tasks.map(toContactTaskWireDTO) };
  }

  async readContactTask(proof: SessionProof, taskId: string): Promise<ContactTaskDetailWireDTO> {
    const ports = this.contactTaskPorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    const detail = await readContactTask(this.pool, ports, { staffId, taskId });
    return toContactTaskDetailWireDTO(detail);
  }

  async takeContactTask(
    proof: SessionProof,
    input: {
      readonly taskId: string;
      readonly expectedVersion: number;
      readonly invalidBody?: boolean;
      readonly preconditionRequired?: boolean;
    },
  ): Promise<ContactTaskWireDTO> {
    const ports = this.contactTaskPorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    return toContactTaskWireDTO(await takeContactTask(this.pool, ports, { staffId, ...input }));
  }

  async returnContactTask(
    proof: SessionProof,
    input: {
      readonly taskId: string;
      readonly expectedVersion: number;
      readonly invalidBody?: boolean;
      readonly preconditionRequired?: boolean;
    },
  ): Promise<ContactTaskWireDTO> {
    const ports = this.contactTaskPorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    return toContactTaskWireDTO(await returnContactTask(this.pool, ports, { staffId, ...input }));
  }

  async closeContactTask(
    proof: SessionProof,
    input: {
      readonly taskId: string;
      readonly expectedVersion: number;
      readonly outcome: ContactTaskOutcome;
      readonly invalidBody?: boolean;
      readonly preconditionRequired?: boolean;
    },
  ): Promise<ContactTaskWireDTO> {
    const ports = this.contactTaskPorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    return toContactTaskWireDTO(await closeContactTask(this.pool, ports, { staffId, ...input }));
  }

  async readCallbackNumber(
    proof: SessionProof,
    taskId: string,
    options?: { readonly invalidBody?: boolean },
  ): Promise<ReadCallbackNumberResult> {
    const ports = this.contactTaskPorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    return await readCallbackNumber(this.pool, ports, {
      staffId,
      taskId,
      ...(options?.invalidBody ? { invalidBody: true } : {}),
    });
  }

  async replyToInquiry(
    proof: SessionProof,
    input: {
      readonly taskId: string;
      readonly text: string;
      readonly idempotencyKey: string;
      readonly invalidBody?: boolean;
    },
  ): Promise<ReplyToInquiryResult> {
    const ports = this.contactTaskPorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    return await replyToInquiry(this.pool, ports, { staffId, ...input });
  }

  async listStaffMessages(
    proof: SessionProof,
    requestId: string,
  ): Promise<{ readonly items: readonly RequestMessage[] }> {
    const ports = this.staffMessagePorts();
    if (typeof requestId !== 'string' || !UUID.test(requestId)) {
      return await this.staffCall(() =>
        this.staff.withP05(proof, ['requests.read'], async (staff) => {
          await ports.gate.assertRuntimeReady(staff.client);
          return deny('NOT_FOUND');
        }),
      );
    }
    return await this.readCrmTarget(
      proof,
      requestId,
      async (staff, row) => {
        if (!this.hasChannelRequests) { return { items: [] }; }
        const items = await listStaffMessages(staff.client, ports, { staffId: staff.staffId, requestId: row.id });
        return { items };
      },
      () => ({ items: [] }),
    );
  }

  async sendStaffMessage(
    proof: SessionProof,
    input: {
      readonly requestId: string;
      readonly text: string;
      readonly visibility: MessageVisibility;
      readonly expectedVersion: number;
      readonly idempotencyKey: string;
      readonly invalidBody?: boolean;
      readonly preconditionRequired?: boolean;
    },
  ): Promise<{ readonly messageId: string; readonly replayed: boolean; readonly requestVersion: number }> {
    const ports = this.staffMessagePorts();
    const staffId = await this.staffCall(() => this.staffActorId(proof));
    return await sendStaffMessage(this.pool, ports, { staffId, ...input });
  }

  async readStaffComments(proof: SessionProof, id: string) {
    const config = this.config.comments;
    return await this.readCrmTarget(proof,id,async (staff,row,basis) => {
      if (!config || config.keySlots.environment !== COMMENT_KEY_ENVIRONMENT) { return deny('NOT_READY'); }
      await authorizeComments(staff,row,false);
      const isCurrent = await this.crmBasisAtDecision(staff,basis);
      const beforeOpen = async () => {
        if (!await basis.recheck()) { return deny('CONSENT_REQUIRED'); }
        const clock = await staff.recheck();
        if ((basis.expiresAtMs !== null && basis.expiresAtMs <= clock.getTime()) || !isCurrent()) {
          return deny('CONSENT_REQUIRED');
        }
      };
      return await readInternalComments(staff,row,config,beforeOpen);
    },() => ({ items:[] }));
  }

  async readStaffContact(proof: SessionProof, id: string) {
    const audit = this.config.contactAudit;
    return await this.readCrmTarget(proof,id,async (staff,row,basis) => {
      if (!audit) { return deny('NOT_READY'); }
      if (!await hasContactGrant(staff,row.city_id)) { return deny('FORBIDDEN'); }
      const recheck = async () => {
        if (!await basis.recheck()) { return deny('CONSENT_REQUIRED'); }
        const clock = await staff.recheck();
        atDecision(basisDeadline(basis),() => undefined)(clock);
      };
      await recheck();
      const contact = await readContactDetails(staff,row,this.config,audit,recheck);
      await recheck();
      return contact;
    },() => deny('CONSENT_REQUIRED'));
  }

  async addStaffComment(proof: SessionProof, id: string, input: WriteInput) {
    const config = this.config.comments;
    return await this.staffCall(() => this.staff.withP05(proof, ['requests.read'], async staff => {
      const { row,basis } = await this.scopedStaffRequest(staff,id);
      if (!config || config.keySlots.environment !== COMMENT_KEY_ENVIRONMENT) { return deny('NOT_READY'); }
      await authorizeComments(staff,row,true);
      if (!basis.current) { return deny('CONSENT_REQUIRED'); }
      const stillCurrent = await this.crmBasisAtDecision(staff,basis);
      const result = await writeInternalComment(staff,row,config,input,requestRepresentation('STAFF',row,true).etag,proof.token);
      if (!await basis.recheck()) { return deny('CONSENT_REQUIRED'); }
      return atDecision(basisDeadline(basis),() => stillCurrent() ? result : deny('CONSENT_REQUIRED'));
    },decidePrepared,'write'));
  }

  async readStaffRegistry(proof: SessionProof, query: RegistryQuery, contractVersion?: CrmContractVersion) {
    return await this.staffCall(() => this.staff.withP05(proof, ['requests.read'], async (staff) => {
      await geoFence(staff.client);
      const city = await currentCity(staff.client);
      await staff.authorizeCity(city.cityId);
      // Consent withdrawal takes this same document lock before writing the revocation.
      if (!await lockConsent(staff.client, undefined, 'shared')) { return deny('NOT_READY'); }
      const evidencePort = this.config.staffEvidence;
      if (evidencePort && !evidencePort.openRegistry) { return deny('NOT_READY'); }
      const isCurrent = await evidencePort?.openRegistry?.(staff.client);
      return { ...await readVisibleRegistry(staff.client, city, query, isCurrent, this.hasChannelRequests, contractVersion), isCurrent };
    }, ({ items, nextCursor, manualEvidence, isCurrent }, clock) => {
      if (manualEvidence.some(evidence => !(evidence.validUntil.getTime() > clock.getTime()) || !isCurrent?.(evidence))) {
        return deny('NOT_READY');
      }
      return { items, nextCursor };
    }));
  }

  async readStaffRegistryOptions(proof: SessionProof) {
    return await this.staffCall(() => this.staff.withP05(proof, ['requests.read'], async (staff) => {
      await geoFence(staff.client);
      const city = await currentCity(staff.client);
      await staff.authorizeCity(city.cityId);
      return await readRegistryOptions(staff.client, city.cityId);
    }));
  }

  async searchStaffRegistry(proof: SessionProof, bytes: Uint8Array) {
    return await this.staffCall(() => this.staff.withP05(proof, ['requests.read'], async staff => {
      const search = this.config.search;
      if (!search) { return deny('NOT_READY'); }
      await search.lock(staff.client);
      await geoFence(staff.client);
      const city = await currentCity(staff.client);
      await staff.authorizeCity(city.cityId);
      const query = parseSearch(bytes);
      if (query.kind !== 'number' && !await hasContactGrant(staff,city.cityId)) { return deny('FORBIDDEN'); }
      if (query.kind !== 'number') { await search.assertCurrent(staff.client); }
      await search.admit(staff.staffId,city.cityId,query.kind);
      if (!await lockConsent(staff.client,undefined,'shared')) { return deny('NOT_READY'); }
      const port = this.config.staffEvidence;
      if (port && !port.openRegistry) { return deny('NOT_READY'); }
      const isCurrent = await port?.openRegistry?.(staff.client);
      const match = query.kind === 'number' ? { kind:query.kind,key:query.value } as const
        : { kind:query.kind,key:search.token(query.kind,city.cityId,query.value) };
      return { ...await readRegistrySearch(staff.client,city.cityId,match,isCurrent,this.hasChannelRequests),isCurrent };
    }, ({ items,truncated,manualEvidence,isCurrent }, clock) => {
      if (manualEvidence.some(evidence => !(evidence.validUntil.getTime() > clock.getTime()) || !isCurrent?.(evidence))) {
        return deny('NOT_READY');
      }
      return { items,truncated };
    }));
  }

  async readStaffDashboard(proof: SessionProof) {
    return dashboardDto((await this.dashboardSnapshot(proof)).snapshot);
  }

  async readStaffDashboardPage(proof: SessionProof, link: DashboardLink) {
    const { snapshot,reused } = await this.dashboardSnapshot(proof,link);
    return dashboardPage(snapshot,link,!reused);
  }

  private async dashboardSnapshot(proof: SessionProof, link?: DashboardLink) {
    const cache = this.config.dashboard;
    if (!cache) { return deny('NOT_READY'); }
    const run = async (tryReuse: boolean) => await this.staffCall(() => this.staff.withP05(proof,['requests.read'],async staff => {
      await geoFence(staff.client);
      const city = await currentCity(staff.client);
      await staff.authorizeCity(city.cityId);
      if (!await lockConsent(staff.client,undefined,'shared')) { return deny('NOT_READY'); }
      const port = this.config.staffEvidence;
      if (port && !port.openRegistry) { return deny('NOT_READY'); }
      const isCurrent = await port?.openRegistry?.(staff.client);
      const subject: DashboardSubject = { ...city,staffId:staff.staffId,sessionId:staff.sessionId };
      const basisCurrent = (snapshot: DashboardSnapshot, clock: Date) => snapshot.material.evidence.every(evidence =>
        evidence.validUntil.getTime() > clock.getTime() && isCurrent?.(evidence) === true);
      const usable = (snapshot: DashboardSnapshot, clock: Date) => cache.live(snapshot)
        && Date.parse(snapshot.material.localDay.to) > clock.getTime() && basisCurrent(snapshot,clock);
      const previous = tryReuse && link ? cache.find(link.snapshot,subject) : undefined;
      if (previous && await dashboardRowsCurrent(staff.client,city.cityId,previous.material,this.hasChannelRequests)
        && usable(previous,await staff.recheck())) {
        return (clock:Date) => usable(previous,clock) ? { snapshot:previous,reused:true } : null;
      }
      const snapshot = cache.issue(subject,await captureDashboard(staff.client,city,isCurrent,this.hasChannelRequests));
      return (clock:Date) => usable(snapshot,clock) ? { snapshot,reused:false } : null;
    },decidePrepared));
    const selected = await run(true) ?? await run(false);
    if (!selected) { return deny('NOT_READY'); }
    if (!selected.reused) { cache.remember(selected.snapshot); }
    return selected;
  }

  async readForm(proof: FProof) {
    const prepared = await this.form.prepareRequestProof(proof,false);
    return await this.transaction(async (client) => {
      const { anchor,recheck } = await prepared.lock(client);
      const edge = await submitEdge(client,{ sessionId:anchor.id });
      if (!edge) { await this.noPartialForm(client,anchor.id); await recheck(); return deny('NOT_FOUND'); }
      if (!await lockConsent(client,edge)) { return deny('NOT_READY'); }
      const row = await requestRow(client,edge.request_id,true);
      if (!row) { return deny('NOT_READY'); }
      await this.knownFormSubmit(client,edge,row);
      const basis = await this.formBasis(client,edge);
      await recheck();
      return requestRepresentation('F',row,basis.historical);
    });
  }

  async commandForm(operation: FCommand, proof: FProof, input: WriteInput): Promise<WriteResult> {
    requireHeaders(operation,input);
    const prepared = await this.form.prepareRequestProof(proof,true);
    return await this.transaction(async (client) => {
      if (operation !== 'cancelRequestF') { await this.config.search?.lock(client); }
      await geoFence(client);
      const { anchor,recheck } = await prepared.lock(client);
      const edge = await submitEdge(client,{ sessionId:anchor.id });
      if (!edge) { await this.noPartialForm(client,anchor.id); await recheck(); return deny('NOT_FOUND'); }
      if (!await lockConsent(client,edge)) { return deny('NOT_READY'); }
      const row = await requestRow(client,edge.request_id,true);
      if (!row) { return deny('NOT_READY'); }
      const basis = await this.formBasis(client,edge);
      if (!basis.historical && !CLOSING.has(F_COMMANDS[operation])) { await recheck(); return deny('CONSENT_REQUIRED'); }
      await this.knownFormSubmit(client,edge,row);
      await recheck();
      const body = readBody(operation,input.bytes);
      const cmd: CommandIdentity = { actor:{kind:'F',id:anchor.id},command:F_COMMANDS[operation],key:input.key,
        target:row.id,match:input.ifMatch ?? null,body };
      const finish = await this.mutate(client,row,basis,cmd,body,{ form:{selector:anchor.id,secret:prepared.secret},recheck });
      return finish(await recheck());
    });
  }

  async commandStaff(operation: StaffCommand, proof: SessionProof, id: string, input: WriteInput): Promise<WriteResult> {
    requireHeaders(operation,input);
    const [command,code] = STAFF_COMMANDS[operation];
    return await this.staffCall(() => this.staff.withP05(proof,[code],async (staff) => {
      if (operation === 'changeContact' || operation === 'withdrawPhoneStaff') { await this.config.search?.lock(staff.client); }
      if (operation === 'convertCallback' || operation === 'changeDetails') { await fenceRead(staff.client); }
      await geoFence(staff.client);
      const identity = { actor:{kind:'STAFF' as const,id:staff.staffId},command,key:input.key,target:id,match:input.ifMatch ?? null };
      const { client } = staff;
      const target = await this.staffTarget(staff,id);
      // This hint is a non-authoritative immutable lookup before we take any
      // anchors. If it changes while waiting for the key, fail closed rather
      // than extend the lock set backwards or disclose a prior effect.
      const hint = await findEvent(client,identity);
      const previous = hint && hint.request_id !== id ? await this.staffTarget(staff,hint.request_id) : undefined;
      await this.lockStaffBasis(client,previous ? [target,previous] : [target]);
      await lockStaffCommandKey(client,identity.actor,command,input.key);
      const prior = await findEvent(client,identity);
      if (prior && prior.request_id !== id && (!previous || previous.row.id !== prior.request_id)) { return deny('NOT_READY'); }
      const targets = new Map<string,Awaited<ReturnType<RequestIntake['lockedStaffTarget']>>>();
      for (const item of (previous ? [target,previous] : [target]).sort((left,right) => left.row.id < right.row.id ? -1 : 1)) {
        targets.set(item.row.id,await this.lockedStaffTarget(staff,item));
      }
      const own = targets.get(id);
      if (!own) { return deny('NOT_READY'); }
      const { row,basis } = own;
      const closing = CLOSING.has(command);
      if (!closing && !await basis.historicalLive()) { return deny('CONSENT_REQUIRED'); }
      if (prior && prior.request_id !== id) {
        const other = targets.get(prior.request_id);
        if (!other) { return deny('NOT_READY'); }
        if (!closing && !await other.basis.historicalLive()) { return deny('CONSENT_REQUIRED'); }
        await checkedReceipt(client,other.row,prior.id);
        const deadlines = closing ? [] : [...basisDeadline(basis),...basisDeadline(other.basis)];
        return atDecision<WriteResult>(deadlines, () => deny('IDEMPOTENCY_KEY_REUSED'));
      }
      const body = readBody(operation,input.bytes);
      return await this.mutate(client,row,basis,{ ...identity,body },body,{ staff,recheck:staff.recheck });
    },decidePrepared));
  }

  private async mutate(client: PoolClient, row: RequestRow, basis: Basis, cmd: CommandIdentity,
    body: P05Bodies[FCommand|StaffCommand], auth: Authorization): Promise<Decision<WriteResult>> {
    const closing = CLOSING.has(cmd.command);
    const prior = await findEvent(client,cmd);
    if (prior) {
      // Cross-target staff reuse was resolved under the ordered lock set.
      if (prior.request_id !== row.id) { return deny('NOT_READY'); }
      const persisted = await checkedReceipt(client,row,prior.id);
      if (!closing && !await basis.historicalLive()) { return deny('CONSENT_REQUIRED'); }
      return atDecision(closing ? [] : basisDeadline(basis), () => ({
        receipt:replayReceipt(this.config.ring,cmd,persisted),replayed:true,
      }));
    }
    if (!closing && !basis.current) { await auth.recheck(); return deny('CONSENT_REQUIRED'); }
    const workflow = await this.rules(client,row.intake_policy_revision_id);
    const fullAtStart = await basis.historicalLive();
    if (cmd.match !== requestRepresentation(cmd.actor.kind,row,fullAtStart).etag) { await auth.recheck(); return deny('PRECONDITION_FAILED'); }
    const mode = await modeOf(client,row);
    // The workflow class of the actor. `STAFF` is spelled `S` in the registry, and
    // `C` must stay `C`: collapsing a channel actor into `S` would let a channel
    // request be judged by the staff rows (docs/P07-01-CONTRACT.md §7.3). A `C` actor
    // is unreachable in 01a — only the channel service of 01b builds one — but a
    // wrong default here would be silent.
    const decision = decide({ workflowVersion:workflow, command:cmd.command,actor:actorClassOf(cmd.actor.kind),
      status:row.status,type:row.type,branch:mode });
    if (decision.decision === 'AWAIT_DEPENDENCY') { return deny('DEPENDENCY_UNAVAILABLE'); }
    if (decision.decision !== 'EXECUTABLE') { return deny('CONFLICT'); }
    const effectId = randomUUID();
    const nextVersion = row.row_version + 1;
    const staff = auth.staff;
    let revisions: Revisions = { contact:row.current_contact_revision_id,address:row.current_address_revision_id,
      appliance:row.current_appliance_revision_id,preference:row.current_preference_revision_id,assessment:row.current_assessment_id };
    let extra: Record<string,string> = {};
    let permission: { action:'GIVEN'|'REVOKED'; id:string; evidenceId?:string; supersedes?:string } | undefined;
    let finalEvidence: StaffEvidence | undefined;
    let changedContact: P05FContact | undefined;
    let assessmentDeadline: number | undefined;
    let expires: string | null = null;
    switch (cmd.command) {
      case 'StartReview': break;
      case 'ConvertCallback': {
        const patch = body as P05Bodies['convertCallback'];
        const city = await currentCity(client);
        if (city.cityId !== row.city_id) { return deny('CITY_CONTEXT_STALE'); }
        const address = randomUUID(), appliance = randomUUID(), preference = randomUUID();
        await writeAddress(client,this.config,row,address,nextVersion,patch.address);
        await writeAppliance(client,this.config,row.id,appliance,nextVersion,patch.appliance,patch.fault);
        await writePreference(client,row.id,preference,nextVersion,mode,city.timezone,patch.urgency,patch.preferredVisit);
        revisions = { ...revisions,address,appliance,preference,assessment:null };
        break;
      }
      case 'ChangeDetails': {
        const patch = body as P05Bodies['changeDetails'];
        const city = await currentCity(client);
        if (city.cityId !== row.city_id) { return deny('CITY_CONTEXT_STALE'); }
        if (patch.section === 'ADDRESS') {
          const address = randomUUID();
          await writeAddress(client,this.config,row,address,nextVersion,patch.address);
          revisions = { ...revisions,address,assessment:null };
        } else if (patch.section === 'APPLIANCE') {
          const appliance = randomUUID();
          await writeAppliance(client,this.config,row.id,appliance,nextVersion,patch.appliance,patch.fault);
          revisions = { ...revisions,appliance };
        } else {
          const preference = randomUUID();
          await writePreference(client,row.id,preference,nextVersion,mode,city.timezone,patch.urgency,patch.preferredVisit);
          revisions = { ...revisions,preference };
        }
        break;
      }
      case 'RecordCoverageAssessment': {
        if (!staff || !this.config.coverage) { return deny('DEPENDENCY_UNAVAILABLE'); }
        const assessment = await this.config.coverage.assess({ client,actor:staff,request:row,body:body as P05Bodies['recordCoverage'],
          eventId:effectId,recheck:async () => {
             if (!await basis.recheck()) { deny('CONSENT_REQUIRED'); }
             const clock = await auth.recheck();
             atDecision(basisDeadline(basis), () => undefined)(clock);
             return clock;
           } });
        revisions = { ...revisions,assessment:assessment.id };
        assessmentDeadline = assessment.expiresAt.getTime();
        if (!Number.isFinite(assessmentDeadline)) { return deny('FORBIDDEN'); }
        break;
      }
      case 'ChangeContact': {
        if (!staff) { return deny('FORBIDDEN'); }
        const patch = body as P05Bodies['changeContact'];
        finalEvidence = await this.consumeStaffEvidence(staff,row,'CONTACT_CHANGE',patch.evidenceId,cmd);
        const contact = randomUUID();
        await writeContact(client,this.config,row.id,contact,nextVersion,await readContactMode(client,row),patch.contact);
        changedContact = patch.contact;
        revisions = { ...revisions,contact };
        break;
      }
      case 'ChooseCallback': {
        if (!auth.form || mode !== 'MESSENGER' || await activePhone(client,row)) { return deny('CONFLICT'); }
        const preference = randomUUID();
        await clonePhonePreference(client,row,preference);
        revisions = { ...revisions,preference };
        permission = { action:'GIVEN',id:randomUUID() };
        break;
      }
      case 'WithdrawPhonePermission': {
        const given = await activePhone(client,row);
        if (!given) { return deny('CONFLICT'); }
        if (staff) {
          finalEvidence = await this.consumeStaffEvidence(staff,row,'PHONE_WITHDRAW',(body as P05Bodies['withdrawPhoneStaff']).evidenceId,cmd,given);
        }
        permission = { action:'REVOKED',id:randomUUID(),supersedes:given,...(finalEvidence ? { evidenceId:finalEvidence.id } : {}) };
        break;
      }
      case 'ReadyForDispatch': {
        if (!await activePhone(client,row)) { return deny('CONFLICT'); }
        if (!this.config.coverage || !await this.config.coverage.eligible(client,row)) { return deny('COVERAGE_ASSESSMENT_STALE'); }
        break;
      }
      case 'CancelRequest': {
        const reason = await activeReference(client,'CANCEL_REASON',(body as P05Bodies['cancelRequestStaff']).reasonEntryId);
        extra = { reasonEntryId:reason.entryId,reasonVersionId:reason.versionId };
        expires = reason.validUntil;
        break;
      }
      default: return deny('CONFLICT');
    }
    const changed = await updateRequestRow(client,row,decision.target ?? row.status,decision.resultingType ?? row.type,revisions);
    const receipt = await writeEffect(client,this.config.ring,changed,cmd,effectId,randomUUID(),extra);
    if (permission) { await writePhone(client,changed,effectId,permission.action,permission.id,permission.evidenceId,permission.supersedes); }
    const search = this.config.search;
    if (search && changedContact) {
      await search.setContact(client,changed,changedContact,false);
    } else if (search && permission?.action === 'GIVEN') {
      await search.assertCurrent(client);
      await search.setContact(client,changed,await readStoredContact(client,changed,this.config),true);
    } else if (search && permission?.action === 'REVOKED') {
      await search.removePhone(client,changed);
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    if (!closing && !await basis.recheck()) { return deny('CONSENT_REQUIRED'); }
    if (finalEvidence && !await staffEvidenceLive(client,this.config.staffEvidence,finalEvidence)) { return deny('FORBIDDEN'); }
    const deadlines: Deadline[] = closing ? [] : [...basisDeadline(basis)];
    if (finalEvidence) { deadlines.push([finalEvidence.validUntil.getTime(),'FORBIDDEN']); }
    if (expires !== null) { deadlines.push([Date.parse(expires),'CONFLICT']); }
    if (assessmentDeadline !== undefined) { deadlines.push([assessmentDeadline,'FORBIDDEN']); }
    const available = closing ? await basis.historicalLive() : true;
    return (clock) => {
      const full = available && (basis.expiresAtMs === null || clock.getTime() < basis.expiresAtMs);
      if (closing && full !== fullAtStart) { return deny('PRECONDITION_FAILED'); }
      return atDecision(deadlines, () => ({ receipt,replayed:false }))(clock);
    };
  }

  private async consumeStaffEvidence(staff: P05Context, row: RequestRow, purpose:'CONTACT_CHANGE'|'PHONE_WITHDRAW', id:string,
    cmd: CommandIdentity, permit?: string) {
    const evidence = await confirmEvidence(staff.client,this.config.staffEvidence,{ id,purpose,staffId:staff.staffId,
      target:canonicalJson({ requestId:row.id,contactRevisionId:row.current_contact_revision_id,permit:permit ?? null,
        version:row.row_version,ifMatch:cmd.match }),canonicalIntent:canonicalJson(cmd.body) });
    await insertStaffEvidence(staff.client,row.id,staff.staffId,purpose,evidence);
    return evidence;
  }

  /**
   * P07-01b · the first request from a messenger (docs/P07-01-CONTRACT.md §4).
   *
   * The service owns exactly two things here: the transaction and the wiring of the
   * ports. Every step of §4.1 — and its order — lives in `applyChannelSubmit`, so the
   * sequence can be driven by a test against a real P07 schema, which a method on this
   * class cannot be (constructing it needs a launcher-minted `ProcessAuthorization`).
   */
  async submitChannel(submit: P07ChannelSubmit): Promise<P07SubmitResult> {
    if (!this.hasChannelRequests) { return deny('CHANNEL_NOT_READY'); }
    if (submit.proof.method === 'SYNTHETIC_TEST' && (submit.channel.environment !== 'SYNTHETIC'
      || this.config.syntheticChannel?.(submit.channel) !== true)) { return deny('CHANNEL_PROOF_REQUIRED'); }
    // 1. The command key is a UUID in the verified account's namespace.
    if (!UUID.test(submit.idempotencyKey)) { return deny('INVALID_REQUEST'); }
    return await this.transaction(async (client) => {
      // 2–4. The same fences every intake path takes, in the same order.
      await this.config.search?.lock(client);
      await fenceRead(client);
      await geoFence(client);
      const { receipt, replayed } = await applyChannelSubmit(client, {
        ring: this.config.ring,
        keySlots: this.config.keySlots,
        policyId: this.config.currentPolicyId,
        activityPolicy: this.config.activityPolicy ?? channelActivityPolicy,
        ...(this.config.ownership === undefined ? {} : { ownership: this.config.ownership }),
        city: async (inner) => await currentCity(inner),
        workflow: async (inner, id) => await this.rules(inner, id),
        target: (workflow) => {
          const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null,
            type: null, branch: 'MESSENGER' });
          return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
        },
        aggregate: async (inner, input) => {
          // `createRequestRow` already named the revision ids as the current ones, so
          // each writer receives exactly the id the request row points at.
          const contact = input.row.current_contact_revision_id;
          const address = input.row.current_address_revision_id;
          const appliance = input.row.current_appliance_revision_id;
          const preference = input.row.current_preference_revision_id;
          if (!contact || !address || !appliance || !preference) { return deny('NOT_READY'); }
          await writeContact(inner, this.config, input.row.id, contact, 1, 'MESSENGER', input.contact);
          await writeAddress(inner, this.config, input.row, address, 1, input.form.address);
          await writeAppliance(inner, this.config, input.row.id, appliance, 1, input.form.appliance,
            input.form.fault);
          // Every window is stored, stamped with the city timezone; a wish, not a booking.
          await writeChannelPreference(inner, input.row.id, preference, 1, 'MESSENGER', input.timezone,
            input.form.preferredWindows ?? []);
        },
        ...(this.config.search === undefined ? {} : { search: this.config.search }),
      }, submit);
      // The deferred guards judge the whole aggregate here, inside the transaction.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return { applied: true as const, replayed, publicNumber: receipt.publicNumber,
        clientStatus: clientStatusOf(receipt.status), version: receipt.version };
    });
  }

  /**
   * P07-01b · the account's own history (docs/P07-01-CONTRACT.md §6).
   *
   * A read never reveals why it was refused: an unknown subject, a revoked binding
   * and a suspended connection all end as `NOT_FOUND` (D9). The binding is locked
   * `FOR SHARE` for the whole read, so a concurrent `SUSPEND` cannot land between the
   * check and the page — it either waits or the read waits for it.
   */
  async readChannelHistory(context: P07ChannelContext,
    query: { readonly cursor: string | null; readonly limit: number }): Promise<P07HistoryPage> {
    if (!this.hasChannelRequests) { return deny('NOT_FOUND'); }
    const limit = readLimit(query.limit);
    return await this.transaction(async (client) => {
      const connection = await lockReadingConnection(client, context);
      const endpoint = await findChannelEndpoint(client, { connectionId: connection.id, subject: context.subject });
      if (!endpoint || endpoint.state !== 'ACTIVE') { return deny('NOT_FOUND'); }
      const binding = await lockReadingBinding(client, endpoint.id).catch((error: unknown) => {
        if (error instanceof RequestFailure && error.code === 'BINDING_REVOKED') { return deny('NOT_FOUND'); }
        throw error;
      });
      const scope = { identityId: binding.identityId, bindingId: binding.id, mode: binding.mode, limit };
      const position = readCursor(query.cursor, scope);
      const page = await readChannelPage(client, { identityId: binding.identityId, endpointId: endpoint.id,
        mode: binding.mode, bindingId: binding.id, position, limit });
      // Activity moves only on a successful read (core §10 rule 2).
      await touchIdentityActivity(client, binding.identityId);
      return page;
    });
  }

  /** Read-only reference predicate for both future admission points. This is
   * NOT an enqueue/execution grant: future callers must hold the corresponding
   * transaction through admission. There is no consumer in P05. */
  async inspectPhoneEligibility(proof: SessionProof, id: string, expectedVersion: number, expectedPermit: string): Promise<boolean> {
    return await this.staffCall(() => this.staff.withP05(proof,['requests.ready'],async (staff) => {
      await geoFence(staff.client);
      const { row,basis } = await this.scopedStaffRequest(staff,id);
      if (!basis.current || row.row_version !== expectedVersion || row.status !== 'WAITING_ASSIGNMENT'
        || await modeOf(staff.client,row) !== 'PHONE' || await activePhone(staff.client,row) !== expectedPermit
        || !this.config.coverage) { return () => false; }
      const eligible = await this.config.coverage.eligible(staff.client,row) && await basis.recheck();
      return (clock: Date) => eligible && (basis.expiresAtMs === null || clock.getTime() < basis.expiresAtMs);
    },decidePrepared));
  }
}

