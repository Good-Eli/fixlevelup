import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Client } from 'pg';
import supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decodeP05ManualRequest } from '@fixlevelup/p03-contracts/p05';
import type { P07ChannelSubmit, P07Environment } from '@fixlevelup/p03-contracts/p07';
import { HISTORICAL_P05_CAPABILITIES } from '../src/authz/capability.js';
import { lockAccessPolicy } from '../src/authz/rbac-lock.js';
import { hashPassword } from '../src/staff/password.js';
import { acquireCompanySettingsLock } from '../src/settings/configuration/company-lock.js';
import { canonicalJson } from '../src/infrastructure/admission/proof.js';
import { loadKeyring } from '../src/requests/crypto/keyring.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { checkedReceipt, requestRepresentation, writeEffect } from '../src/requests/intake/effects.js';
import { clonePhonePreference, requestRow, updateRequestRow, writeContact, writePhone, writePreference } from '../src/requests/intake/store.js';
import { requestEffectsHistoryComplete } from '../src/infrastructure/database/request-phone-history.js';
import type { RequestOffers, StaffEvidence, StaffEvidencePort } from '../src/requests/intake/basis.js';
import type { ChannelLinkInternalAttempt } from '../src/requests/intake/channel-link.js';
import { coverageEffects } from '../src/requests/intake/coverage-effects.js';
import { parseRegistryQuery } from '../src/requests/registry/filters.js';
import { readRegistrySearch, readVisibleRegistry } from '../src/requests/registry/store.js';
import type { CoverageReviewEvidence } from '../src/requests/intake/coverage.js';
import { fixtureCredentials } from './owned-test-database.js';
import { RbacFixture, record, text } from './rbac-fixture.js';
import { policyPairKey } from '../src/requests/workflow/registry.js';
import { REQUEST_POLICY_METADATA_SHA256, seedPolicyPackage, seedRequestFixtures, supportedFixturePolicies } from './p05-request-fixtures.js';
import type { PolicyPackage, RequestFixtures } from './p05-request-fixtures.js';
import { RequestOfferFixture } from './p05-offer-fixture.js';
import { startIsolatedIntake } from './p05-composition.js';
import { provePartialWire } from './p05-partial-wire-proof.js';
import { proveHttpMatrix } from './p05-http-matrix-proof.js';
import { withHttpMatrixActors } from './p05-http-matrix-actors.js';
import type { StaffProof } from './p05-http-matrix-actors.js';
import { noP05CommandRoutes, witnesses } from './p05-http-matrix-oracle.js';
import { createSyntheticKeySlots } from './p05-key-slot-fixture.js';
import { COMMENT_KEY_ENVIRONMENT } from '../src/requests/card/comments.js';
import { installCommentFixture, grantCommentFixture, grantContactFixture } from './p06-comment-fixture.js';
import { createContactAudit } from '../src/requests/card/contacts.js';
import { ContactSearchIndex } from '../src/requests/search/index.js';
import { installSearchFixture, rebuildSearchFixture } from './p06-search-fixture.js';
import { DashboardSnapshots } from '../src/requests/dashboard/snapshots.js';
import { captureDashboard, dashboardClockSql, dashboardRowsCurrent } from '../src/requests/dashboard/store.js';
import { createConnection, seedWaitingRequest } from './p07-fixture.js';
import type { ChannelLinkPorts } from '../src/requests/intake/channel-link.js';
import { confirmedOriginOwnership } from '../src/requests/identity/continuation.js';

const origin = 'https://crm.example.test';
const enabled = process.env['FIXLEVELUP_SYNTHETIC_ORCHESTRATOR'] === '1'
  && process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] === '1';
const contact = Object.freeze({ name:'Synthetic intake sentinel',phone:'+15550100001' });
const address = Object.freeze({ street:'Synthetic comparison sentinel',building:'12' });
const pub = '/public';
const commentProof = process.env['FIXLEVELUP_P06_COMMENT_PROOF'] === '1';
const searchProof = process.env['FIXLEVELUP_P06_SEARCH_PROOF'] === '1';
const dashboardProof = process.env['FIXLEVELUP_P06_DASHBOARD_PROOF'] === '1';
const channelProof = process.env['FIXLEVELUP_P07_SUBMIT_PROOF'] === '1';
const channelCrmProof = channelProof && process.env['FIXLEVELUP_P07_HISTORY_PROOF'] === '1'
  && process.env['FIXLEVELUP_P07_CRM_PROOF'] === '1' && searchProof && dashboardProof;

/**
 * The two namespaces of this composition, which are deliberately DIFFERENT values.
 *
 * `environment` (see `settings` below) is the ENVELOPE namespace: it namespaces the
 * payload key slots and is the AAD of every sealed envelope. `channelEnvironment` is
 * the VERIFIED platform namespace: it must equal `foundation.channel_connections
 * .environment`, which `createConnection` writes as `SYNTHETIC` by default, and it is
 * the value `P07ChannelContext['environment']` carries. A composition that fed the
 * envelope label into a channel context made every number digest and every connection
 * fence disagree with the database.
 */
const T_CHANNEL_ENVIRONMENT: P07Environment = 'SYNTHETIC';

function syntheticTgAdmission(connectionId: string, number: string): Pick<P07ChannelSubmit, 'channel' | 'proof'> {
  const subject = randomUUID();
  const now = Date.now();
  return {
    channel: { provider: 'TG', connectionId, subject, environment: T_CHANNEL_ENVIRONMENT },
    proof: { provider: 'TG', connectionId, subject, method: 'SYNTHETIC_TEST', number,
      payloadSha256: randomBytes(32).toString('hex'), issuedAt: new Date(now - 1000).toISOString(),
      admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60000).toISOString(), fresh: true },
      senderLink: { kind: 'SYNTHETIC', synthetic: true } },
  };
}

/**
 * The §2.1 readiness port of the T composition.
 *
 * P07-06 owns the reviewed readiness-basis read path; until it exists, T records the
 * basis of record in the SAVED `request_channel_choices` row. The port therefore
 * resolves a connection only when EVERY input matches that row exactly — provider,
 * catalog version, option version and the recorded basis id.
 *
 * The connection is the one T ITSELF provisioned for this environment, never "the single
 * ACTIVE connection of this provider". That guess is exactly what the contract forbids:
 * if the original connection is suspended and a newer one becomes the only ACTIVE row,
 * the guess silently rebinds the customer to a connection the saved basis never named.
 * The pinned row must still be ACTIVE and still agree on provider and environment, so a
 * suspended or replaced connection answers `undefined` instead of falling through to a
 * substitute.
 */
const readinessOfSavedBasis = (pinned: () => string | undefined): ChannelLinkPorts['readiness'] =>
  async (client, input) => {
    const { rows: [basis] } = await client.query<{ present: boolean }>(
      `SELECT true AS present FROM foundation.request_channel_choices
        WHERE readiness_basis_id=$1 AND provider=$2 AND catalog_version_id=$3 AND option_version_id=$4`,
      [input.readinessBasisId, input.provider, input.catalogVersionId, input.optionVersionId]);
    if (basis === undefined) { return undefined; }
    const connectionId = pinned();
    if (connectionId === undefined) { return undefined; }
    const { rows: [row] } = await client.query<{ id: string }>(
      `SELECT id FROM foundation.channel_connections
        WHERE id=$1 AND provider=$2 AND environment=$3 AND state='ACTIVE'`,
      [connectionId, input.provider, T_CHANNEL_ENVIRONMENT]);
    return row === undefined ? undefined : { connectionId: row.id };
  };

interface Reply {
  readonly status: number;
  readonly bytes: string;
  readonly headers: import('node:http').IncomingHttpHeaders;
  data(): Record<string,unknown>;
}
interface BrowserForm { readonly sid: string; readonly csrf: string; readonly cookie: string }

describe.runIf(enabled)(`P05 isolated T, real HTTPS and PostgreSQL ${channelProof ? 'P07' : 'S3'}`, () => {
  let base: RbacFixture | undefined;
  let fixture: RequestFixtures;
  let testApp: Awaited<ReturnType<typeof startIsolatedIntake>> | undefined;
  let cert: Buffer;
  let staffTlsKey: Buffer;
  let port: number;
  let offers: RequestOfferFixture;
  let historical: PolicyPackage;
  let keyring: KeyringConfig;
  let managed: Awaited<ReturnType<typeof createSyntheticKeySlots>> | undefined;
  let managedComments: Awaited<ReturnType<typeof createSyntheticKeySlots>> | undefined;
  let activeSearch: ContactSearchIndex | undefined;
  let connectionId: string | undefined;
  let renewAdminAfter = 0;
  const firstSearchKey = { generation:randomUUID(),key:randomBytes(32) };
  let dashboardClockOffset = 0;
  let channelLinkAttempts: ChannelLinkInternalAttempt[] = [];
  let failChannelLinkAttemptSink = false;
  let launchWithPolicy: (id: string, pins?: ReadonlyMap<string,string>, anchorTtlMs?: number,
    matrixOffers?: RequestOffers, searchKey?: { generation:string; key:Buffer } | null) => ReturnType<typeof startIsolatedIntake>;
  const historicalDigest = '3799c7e532579641d010675a229541c998f4d02bf85c3156fe167f79d33631cf';
  const evidence = new Map<string, NonNullable<Awaited<ReturnType<StaffEvidencePort['verify']>>> & Parameters<StaffEvidencePort['verify']>[1]>();
  const review = new Map<string,CoverageReviewEvidence>();
  const evidenceClockHooks = new Map<string,(client: import('pg').PoolClient, proof: StaffEvidence) => Promise<void>>();
  const evidenceSnapshotHooks = new Map<string,() => void>();
  const registryEvidenceHooks = new Map<string,() => void>();
  let registryOpenHook: ((client: import('pg').PoolClient) => Promise<void>) | undefined;
  const evidencePort: StaffEvidencePort = {
    async verify(_client, expected) {
      await Promise.resolve();
      const verified = evidence.get(expected.id);
      return verified?.purpose === expected.purpose && verified.staffId === expected.staffId && verified.target === expected.target
        && verified.canonicalIntent === expected.canonicalIntent ? verified : undefined;
    },
    async isCurrent(client, proof) {
      await evidenceClockHooks.get(proof.id)?.(client,proof);
      const current = evidence.get(proof.id)?.procedureRevision === proof.procedureRevision;
      evidenceSnapshotHooks.get(proof.id)?.();
      return current;
    },
    async openRegistry(client) {
      await registryOpenHook?.(client);
      return proof => {
        const current = evidence.get(proof.id)?.procedureRevision === proof.procedureRevision;
        registryEvidenceHooks.get(proof.id)?.();
        return current;
      };
    },
  };
  function db() { if (!base) { throw new Error('Missing fixture'); } return base; }

  beforeAll(async () => {
    const lab = new RbacFixture({p04:true,p07:channelProof});
    base = lab;
    await lab.start();
    renewAdminAfter = Date.now() + 10 * 60_000;
    if (channelProof) { connectionId = (await createConnection(lab.db)).id; }
    fixture = await seedRequestFixtures(lab,{ reviewerId:lab.admin.id });
    historical = await seedPolicyPackage(lab,{ workflowVersion:fixture.workflowVersion });
    expect(fixture.policyMetadataSha256).toBe(REQUEST_POLICY_METADATA_SHA256);
    expect(historical.metadataSha256).toBe(historicalDigest);
    offers = await RequestOfferFixture.attach(lab,{provider:'TG'});
    await lab.db.query(`INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type)
      SELECT r.id,c,'GLOBAL' FROM foundation.roles r CROSS JOIN unnest($1::text[]) c WHERE r.role_type='SYSTEM' AND r.code='ADMIN'`, [HISTORICAL_P05_CAPABILITIES]);
    const dir = mkdtempSync(resolve(tmpdir(),'p05-intake-tls-'));
    try {
      const pem = resolve(dir,'server.pem');
      const privateKey = resolve(dir,'server.key');
      const openssl = existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe') ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl';
      execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
        '-addext','subjectAltName=IP:127.0.0.1,DNS:localhost','-keyout',privateKey,'-out',pem],{stdio:'ignore',timeout:10000});
      cert = readFileSync(pem);
      staffTlsKey = readFileSync(privateKey);
    } finally { rmSync(dir,{recursive:true,force:true}); }
    keyring = loadKeyring({ activeKekId:'test-kek-1',activeHmacKeyId:'test-hmac-1',
      kek:[{keyId:'test-kek-1',secretHex:randomBytes(32).toString('hex')}],
      hmac:[{keyId:'test-hmac-1',secretHex:randomBytes(32).toString('hex')}],
      ...(channelProof ? { activeNumberDigestKeyId:'test-number-1',
        numberDigest:[{keyId:'test-number-1',secretHex:randomBytes(32).toString('hex')}],
        activePreliminaryCodeKeyId:'test-preliminary-1',
        preliminaryCode:[{keyId:'test-preliminary-1',secretHex:randomBytes(32).toString('hex')}] } : {}) });
    const keys=await createSyntheticKeySlots('p05-isolated');
    managed=keys;
    if (commentProof || searchProof) {
      await installCommentFixture(lab);
      if (commentProof) { managedComments = await createSyntheticKeySlots(COMMENT_KEY_ENVIRONMENT); }
      if (searchProof) { await installSearchFixture(lab); }
    }
    const supportedPolicies = new Map(supportedFixturePolicies());
    supportedPolicies.set(policyPairKey(historical.workflowVersion,historical.policyRevision),historicalDigest);
    const csrf = randomBytes(32).toString('hex');
    // Every T instance uses the same exact admitted database and staff proof;
    // package and short-TTL settings are explicit synthetic inputs.
    launchWithPolicy = async (id, pins = supportedPolicies, anchorTtlMs = 600000, matrixOffers, searchKey = firstSearchKey) => {
      const settings = { ring:keyring,keySlots:keys.slots,environment:'p05-isolated',
        channelEnvironment:T_CHANNEL_ENVIRONMENT,currentPolicyId:id,
        supportedPolicies:pins,formSourceEntryId:fixture.formSourceEntryId };
      const matrix = matrixOffers !== undefined;
      return await startIsolatedIntake({ target:{ host:'127.0.0.1',port:55432,database:lab.database,user:'fixlevelup_runtime',password:fixtureCredentials().runtime },
        authorization:lab.admitted.authorization,tls:{key:staffTlsKey,cert},staff:{origin,csrfSecret:csrf},
        ...(connectionId === undefined ? {} : { syntheticChannel:context => context.connectionId === connectionId }),
        form:{ origin,csrfKeyring:{current:{keyId:'csrf-t1',secret:randomBytes(32)}},throttleSecret:randomBytes(32),
          groupTtlMs:matrix ? 1800000 : 900000,anchorTtlMs,csrfTtlMs:matrix ? anchorTtlMs : Math.min(300000,anchorTtlMs),
          throttles:{ source:{windowSeconds:600,maxHits:matrix ? 3000 : 300},global:{windowSeconds:600,maxHits:matrix ? 3000 : 300},
            anchor:{windowSeconds:600,maxHits:60} } },
        configure:audit=>({
          ...settings,offers:matrixOffers ?? offers,staffEvidence:evidencePort,
          ...(channelProof ? { preliminary: {
            codeTtlMs: 300000, invitationTtlMs: 300000, draftTtlMs: 604800000,
            limits: { issueSource: 5, issueGlobal: 5, matchStaff: 10, matchCity: 20,
              invitationIssue: 5, invitationRedeem: 10 },
            serviceNumber: () => Promise.resolve('+15550100930'),
            verifyCall: (_client, input) => Promise.resolve(input.callRef === 'synthetic-completed-call'),
          },
          channelLink: {
            linkTtlMs: 600000, claimAttempts: 5,
            // The synthetic E port of §2.5: T supplies it until P07-06 provisions the
            // evidence read path. An absent permit leaves the request waiting.
            permits: () => Promise.resolve({ platform: true, optIn: true }),
            readiness: readinessOfSavedBasis(() => connectionId),
            recordInternalAttempt: (attempt) => {
              if (failChannelLinkAttemptSink) { throw new Error('synthetic attempt sink failure'); }
              channelLinkAttempts.push(attempt);
            },
          },
          // §2.4: А1 hands the P07-02 resolver a basis built only from already confirmed
          // origin/binding evidence, so a claim cannot vouch for itself. T supplies the
          // production implementation rather than leaving the port unprovisioned.
          ownership: confirmedOriginOwnership() } : {}),
          ...(searchProof && searchKey ? { search:activeSearch = new ContactSearchIndex(audit,'p05-isolated',searchKey.generation,searchKey.key) } : {}),
          ...(dashboardProof ? { dashboard:new DashboardSnapshots(() => performance.now()+dashboardClockOffset) } : {}),
          ...(managedComments ? {comments:{ring:keyring,keySlots:managedComments.slots},contactAudit:createContactAudit(audit)} : {}),
          coverage:coverageEffects(settings,audit,{
          async verify(input) { return await Promise.resolve(review.get(input.evidenceId)); },
        },64)}),
      });
    };
    testApp = await launchWithPolicy(fixture.policyId);
    if (activeSearch) {
      await rebuildSearchFixture(lab,activeSearch,{ ring:keyring,keySlots:keys.slots,environment:'p05-isolated' },
        client => evidencePort.openRegistry?.(client) ?? Promise.reject(new Error('Missing evidence issuer')));
    }
    port = portOf(testApp);
    staffCsrf = csrf;
  },90000);

  beforeEach(async () => {
    // A full matrix can outlive the 30-minute CRM idle window. Reauthenticate
    // between cases through the real login flow, leaving per-case expiry intact.
    if (Date.now() < renewAdminAfter) { return; }
    const lab = db();
    const { id,login,password } = lab.admin;
    lab.admin = await lab.login(id,login,password);
    renewAdminAfter = Date.now() + 10 * 60_000;
  });

  let staffCsrf: string;
  afterAll(async () => {
    try { await testApp?.app.close(); }
    finally {
      try { await managed?.close(); }
      finally { try { await managedComments?.close(); } finally { await base?.close(); } }
    }
  },20000);

  function portOf(instance: Awaited<ReturnType<typeof startIsolatedIntake>>): number {
    const server = instance.app.getHttpServer() as import('node:https').Server;
    const bind = server.address();
    if (!bind || typeof bind === 'string' || bind.address !== '127.0.0.1') { throw new Error('Missing isolated TLS server'); }
    return bind.port;
  }

  function https(method: 'GET'|'POST',path: string,payload?: unknown,headers: Record<string,string> = {}, targetPort = port): Promise<Reply> {
    return new Promise((ok,fail) => {
      const body = payload === undefined ? undefined : JSON.stringify(payload);
      const req = request({ method,host:'127.0.0.1',port:targetPort,path:`/api/v1${path}`,ca:cert,agent:false,
        headers:{ Origin:origin,...(body === undefined ? {} : {'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body))}),...headers },
      },res=>{
        const chunks: Buffer[]=[];
        res.on('data',(chunk: Buffer)=>chunks.push(chunk));
        res.once('error',fail);
        res.once('end',()=>{
          const bytes=Buffer.concat(chunks).toString('utf8');
          ok({status:res.statusCode ?? 0,bytes,headers:res.headers,data:()=>record(record(JSON.parse(bytes) as unknown)['data'])});
        });
      });
      req.setTimeout(15000,()=>req.destroy(new Error('Isolated HTTPS deadline')));
      req.once('error',fail);
      req.end(body);
    });
  }
  function accepted(reply: Reply,status: number) {
    expect(reply.status,reply.status >= 400 ? reply.bytes : 'status').toBe(status);
    expect(reply.headers['cache-control']).toMatch(/^no-store/);
    expect(reply.bytes).not.toContain('sentinel');
    expect(reply.bytes).not.toContain(contact.phone);
    return reply;
  }
  const failure = (reply: Reply,status:number,code:string) => {
    accepted(reply,status);
    expect(record(JSON.parse(reply.bytes) as unknown)['code']).toBe(code);
  };
  function browser(reply: Reply): string {
    const first = reply.headers['set-cookie']?.[0];
    expect(first).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Strict;/);
    if (first === undefined) { throw new Error('Missing isolated cookie'); }
    return first.split(';')[0] ?? '';
  }
  function tag(reply: Reply): string {
    const value = reply.headers.etag;
    if (typeof value !== 'string') { throw new Error('Missing strong ETag'); }
    expect(value).toMatch(/^"p05-r1-[a-f0-9]{64}"$/);
    return value;
  }
  async function issue(targetPort = port): Promise<BrowserForm> {
    const group = browser(accepted(await https('POST',`${pub}/form-session/browser`,{},{'X-Form-Session-Bootstrap':'1'},targetPort),200));
    const created = accepted(await https('POST',`${pub}/form-sessions`,{},{Cookie:group},targetPort),201);
    return { sid:text(created.data(),'sessionId'),csrf:text(created.data(),'csrfToken'),cookie:browser(created) };
  }
  const proof = (form: BrowserForm) => ({Cookie:form.cookie,'X-Form-Session-Id':form.sid});
  const mutate = (form: BrowserForm,key=randomUUID(),ifMatch?:string) => ({...proof(form),'X-CSRF-Token':form.csrf,'Idempotency-Key':key,
    ...(ifMatch === undefined ? {} : {'If-Match':ifMatch})});
  async function given(form: BrowserForm,targetPort = port): Promise<string> {
    const key=randomUUID();
    return text(accepted(await https('POST',`${pub}/form-session/consents`,{action:'GIVEN',documentId:fixture.consentDocumentId,
      documentVersionId:fixture.consentDocumentVersionId,evidenceRef:key},mutate(form,key),targetPort),201).data(),'evidenceId');
  }
  const staff = () => ({Cookie:db().admin.cookie});
  function staffMutation(key=randomUUID(),ifMatch?:string) {
    const csrfToken=createHmac('sha256',staffCsrf).update('web-auth-csrf\0').update(db().admin.token).digest('base64url');
    return {...staff(),'X-CSRF-Token':csrfToken,'Idempotency-Key':key,...(ifMatch === undefined ? {} : {'If-Match':ifMatch})};
  }

  function mintEvidence(id: string, purpose: Parameters<StaffEvidencePort['verify']>[1]['purpose'], target: string, body: unknown) {
    evidence.set(id,{id,purpose,staffId:db().admin.id,target,canonicalIntent:canonicalJson(body),procedureRevision:'fixture-v1',
      validUntil:new Date(Date.now()+300000)});
  }

  async function withdrawAtEvidenceSnapshot<T>(id: string, target: number, read: () => Promise<T>): Promise<T> {
    let checks = 0;
    evidenceSnapshotHooks.set(id,() => { if (++checks === target) { evidence.delete(id); } });
    try {
      const result = await read();
      expect(checks).toBe(target);
      return result;
    } finally { evidenceSnapshotHooks.delete(id); }
  }

  async function manualPrepared(districtId?: string, inputContact: {name:string; phone:string} = contact) {
    const source=(await db().db.query<{version:string}>('SELECT current_version_id AS version FROM foundation.reference_entries WHERE id=$1',[fixture.formSourceEntryId])).rows[0];
    if (!source) { throw new Error('Missing synthetic source'); }
    const key=randomUUID();
    const body=decodeP05ManualRequest({type:'REPAIR',sourceEntryId:fixture.formSourceEntryId,evidenceId:randomUUID(),contact:{...inputContact,
      mode:'PHONE',phonePermission:true,phoneEvidenceId:randomUUID()},address:{...address,...(districtId ? {districtId} : {})},
      appliance:{categoryId:fixture.categoryId},fault:{faultIds:[fixture.faultId]}});
    if (body.type !== 'REPAIR' || body.contact.mode !== 'PHONE') { throw new Error('Wrong test DTO'); }
    const target=canonicalJson({cityId:fixture.cityId,cityVersionId:fixture.cityVersionId,sourceVersionId:source.version,operation:'CreateRepair',key});
    const phoneEvidenceId=body.contact.phoneEvidenceId;
    return { body,key,phoneEvidenceId, authorize: () => {
      mintEvidence(body.evidenceId,'MANUAL_INTAKE',target,body);
      mintEvidence(phoneEvidenceId,'PHONE_GIVE',target,body);
    } };
  }

  function closed(reply: Reply, status: number, keys: readonly string[]) {
    const result=accepted(reply,status);
    expect(Object.keys(record(JSON.parse(result.bytes) as unknown))).toEqual(['data']);
    expect(Object.keys(result.data()).sort()).toEqual([...keys].sort());
    for (const sample of [contact.name,contact.phone,address.street,'F matrix secret']) {
      expect(JSON.stringify([result.bytes,result.headers])).not.toContain(sample);
    }
    if (status !== 200 || result.headers['cache-control'] !== 'no-store, no-transform') {
      expect(result.headers.etag).toBeUndefined();
    }
    return result;
  }
  function closedFailure(reply: Reply,status: number,code: string) {
    failure(reply,status,code);
    expect(reply.headers.etag).toBeUndefined();
    const {requestId,...body}=record(JSON.parse(reply.bytes) as unknown);
    expect(requestId).toEqual(expect.any(String));
    expect(body).toEqual({type:'about:blank',title:code,status,code});
    const wire=JSON.stringify([reply.bytes,reply.headers]);
    for (const sample of [contact.name,contact.phone,address.street,'F matrix secret']) {
      expect(wire.includes(sample)).toBe(false);
    }
  }
  const staffViewKeys=['id','publicNumber','type','status','version'];
  const staffReceiptKeys=['id','publicNumber','status','version'];
  const fReceiptKeys=['publicNumber','status','version'];

  async function prepareCallback(targetPort = port) {
    const form=await issue(targetPort);
    const evidenceId=await given(form,targetPort);
    const key=randomUUID();
    const body={contact,consent:{evidenceId,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
      phonePermission:true,callbackIntervalId:fixture.callbackIntervalEntryId,comment:'F matrix secret callback'};
    return {form,evidenceId,key,body,send: (sendKey=key) => https('POST',`${pub}/callback-requests`,body,mutate(form,sendKey),targetPort)};
  }

  async function captureRequest(id: string, matrix = false) {
    const client=await db().db.connect();
    try {
      const row=await requestRow(client,id,false);
      if (!row) { throw new Error('Missing synthetic request'); }
      // Owner-side passive observations; never alter the business schema, roles or rows.
      const history=await client.query<{kind:string; value:Record<string,unknown>}>(`SELECT 'contact' AS kind,to_jsonb(x) AS value FROM foundation.request_contact_revisions x WHERE request_id=$1
        UNION ALL SELECT 'address',to_jsonb(x) FROM foundation.request_address_revisions x WHERE request_id=$1
        UNION ALL SELECT 'appliance',to_jsonb(x) FROM foundation.request_appliance_revisions x WHERE request_id=$1
        UNION ALL SELECT 'preference',to_jsonb(x) FROM foundation.request_preference_revisions x WHERE request_id=$1
        UNION ALL SELECT 'assessment',to_jsonb(x) FROM foundation.request_coverage_assessments x WHERE request_id=$1
        UNION ALL SELECT 'fault',to_jsonb(x) FROM foundation.request_faults x WHERE request_id=$1
        UNION ALL SELECT 'payload',to_jsonb(x) FROM foundation.request_payload_cells x WHERE request_id=$1
        UNION ALL SELECT 'phone',to_jsonb(x) FROM foundation.phone_permission_events x WHERE request_id=$1
        UNION ALL SELECT 'staffEvidence',to_jsonb(x) FROM foundation.request_staff_evidence x WHERE request_id=$1
        UNION ALL SELECT 'submit',to_jsonb(x) FROM foundation.request_session_submits x WHERE request_id=$1
        UNION ALL SELECT 'event',to_jsonb(x) FROM foundation.request_events x WHERE request_id=$1
        UNION ALL SELECT 'receipt',to_jsonb(x) FROM foundation.request_command_receipts x WHERE request_id=$1
        UNION ALL SELECT 'audit',to_jsonb(x) FROM foundation.audit_logs x WHERE details->>'requestId'=$1::uuid::text
        UNION ALL SELECT 'outbox',to_jsonb(x) FROM foundation.outbox_events x WHERE payload->>'requestId'=$1::uuid::text
        ${matrix ? `UNION ALL SELECT 'customer',to_jsonb(c) FROM foundation.customers c JOIN foundation.requests r ON r.customer_id=c.id WHERE r.id=$1
          UNION ALL SELECT 'intake',to_jsonb(x) FROM foundation.request_intake_provenance x WHERE request_id=$1
          UNION ALL SELECT 'channel',to_jsonb(x) FROM foundation.request_channel_choices x WHERE request_id=$1
          UNION ALL SELECT 'file',to_jsonb(x) FROM foundation.request_files x WHERE request_id=$1
          UNION ALL SELECT 'brand',to_jsonb(x) FROM foundation.request_appliance_brands x WHERE request_id=$1
          UNION ALL SELECT 'addressReview',to_jsonb(x) FROM foundation.request_address_review_attempts x WHERE request_id=$1` : ''}
        ORDER BY kind,value`,[id]);
      return {row,history:history.rows};
    } finally { client.release(); }
  }
  type CapturedRequest=Awaited<ReturnType<typeof captureRequest>>;
  function addedHistory(before: CapturedRequest, after: CapturedRequest, expectedKinds: readonly string[]) {
    for (const row of before.history) { expect(after.history).toContainEqual(row); }
    const added=after.history.filter((item) => !before.history.some((old) => old.kind === item.kind
      && canonicalJson(old.value) === canonicalJson(item.value)));
    expect(added.map(({kind})=>kind).sort()).toEqual([...expectedKinds,'event','receipt','audit','outbox'].sort());
    return (kind: string) => {
      const row=added.find(item=>item.kind === kind);
      if (!row) { throw new Error(`Missing appended ${kind}`); }
      return row.value;
    };
  }
  function staffEffect(before: CapturedRequest,after: CapturedRequest,key: string,command: string,
    patch: Partial<CapturedRequest['row']>, kinds: readonly string[],actorId=db().admin.id) {
    const row=after.row;
    expect(row).toEqual({...before.row,row_version:before.row.row_version+1,...patch});
    const added=addedHistory(before,after,kinds);
    const event=added('event');
    const receipt=added('receipt');
    const audit=added('audit');
    const outbox=added('outbox');
    const info={requestId:row.id,status:row.status,version:row.row_version};
    expect(event).toMatchObject({request_id:row.id,resulting_version:row.row_version,command,operation:command,idempotency_key:key,
      actor_type:'STAFF',actor_staff_id:actorId,actor_session_id:null,details:info});
    expect(receipt).toMatchObject({event_id:event['id'],request_id:row.id,version:row.row_version,resulting_status:row.status,
      correlation_id:event['correlation_id'],command,audit_id:audit['id'],outbox_id:outbox['id']});
    expect(audit).toMatchObject({operation:command,correlation_id:event['correlation_id'],details:{...info,actorId,actorKind:'STAFF'}});
    expect(outbox).toMatchObject({event_id:event['id'],event_type:command === 'ReadyForDispatch' ? 'REQUEST_READY_FOR_ASSIGNMENT' : 'REQUEST_EFFECT_RECORDED',
      payload:{requestId:row.id,version:row.row_version},status:'PENDING',lease_owner:null});
    expect(JSON.stringify([event,receipt,audit,outbox])).not.toMatch(/F matrix secret|Synthetic .*sentinel|15550100001/);
    return added;
  }

  async function readyCandidate() {
    const manual=await manualPrepared();
    manual.authorize();
    const created=accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201);
    const id=text(created.data(),'id');
    const path=`/requests/${id}`;
    const initial=accepted(await https('GET',path,undefined,staff()),200);
    accepted(await https('POST',`${path}/commands/start-review`,{},staffMutation(undefined,tag(initial))),200);
    const working=accepted(await https('GET',path,undefined,staff()),200);
    const {rows:[snapshot]}=await db().db.query<{ address_id:string; contact_id:string; permit_id:string }>(`SELECT
      r.current_address_revision_id AS address_id,r.current_contact_revision_id AS contact_id,p.id AS permit_id
      FROM foundation.requests r JOIN foundation.phone_permission_events p ON p.request_id=r.id AND p.action='GIVEN'
      WHERE r.id=$1`,[id]);
    if (!snapshot) { throw new Error('Missing synthetic review target'); }
    const evidenceId=randomUUID();
    review.set(evidenceId,{evidenceId,issuer:'T',purpose:'COVERAGE_REVIEW',staffId:db().admin.id,requestId:id,
      addressRevisionId:snapshot.address_id,candidate:address,expiresAt:new Date(Date.now()+90000)});
    accepted(await https('POST',`${path}/commands/record-coverage`,{evidenceId,outcome:'IN_ZONE',areaId:fixture.areaId},staffMutation(undefined,tag(working))),200);
    const latest=accepted(await https('GET',path,undefined,staff()),200);
    return { id,path,snapshot,latest };
  }

  async function waitForRequestLock(holder: number, waiting: number): Promise<void> {
    const until=performance.now()+3500;
    do {
      // pg_stat_activity.wait_event_type is hidden from the fixture owner for
      // another role's sessions. Wait edges from pg_locks/pg_blocking_pids
      // are visible and the recursive root is this test's exact backend.
      const n=await db().count(`WITH RECURSIVE pending AS (
        SELECT $1::int AS pid UNION SELECT a.pid FROM (SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND pid IS NOT NULL) a
        JOIN pending p ON p.pid=ANY(pg_blocking_pids(a.pid))
      ) SELECT count(*)::int AS n FROM pending WHERE pid<>$1`,[holder]);
      if (n>=waiting) { return; }
      await delay(20);
    } while (performance.now()<until);
    throw new Error('Expected two observed PostgreSQL lock contenders');
  }

  it.runIf(dashboardProof)('P06 dashboard keeps counts and pages on one authorized snapshot and refreshes expired or changed data', async () => {
    const path = '/crm/dashboard';
    const keys = ['snapshotId','asOf','definitionsVersion','cityId','cityVersionId','timezone','localDay','metrics'];
    const ready = ['newRequests','createdToday','callbackRequired','awaitingChannel','readyForAssignment'];
    const read = async (headers = staff()) => closed(await https('GET',path,undefined,headers),200,keys).data();
    const metric = (dashboard: Record<string,unknown>, name: string) => record(record(dashboard['metrics'])[name]);
    const drill = async (dashboard: Record<string,unknown>, name: string, headers = staff(), offset?: number) => {
      const href = text(metric(dashboard,name),'href');
      expect(href).toBe(`/crm/requests?snapshot=${text(dashboard,'snapshotId')}&metric=${name}`);
      return closed(await https('GET',href.slice(4)+(offset === undefined ? '' : `&offset=${String(offset)}`),undefined,headers),
        200,['snapshot','metric','items','nextOffset','refreshed']).data();
    };
    const rows = (data: Record<string,unknown>) => {
      const result = data['items'];
      if (!Array.isArray(result)) { throw new Error('Invalid snapshot result'); }
      return result.map(record);
    };
    const uuidOfNumber = async (number: unknown) => {
      const { rows:[row] } = await db().db.query<{ id:string }>('SELECT id FROM foundation.requests WHERE public_number=$1',[number]);
      if (!row) { throw new Error('Missing synthetic request'); }
      return row.id;
    };
    const createManual = async () => {
      const prepared = await manualPrepared();
      prepared.authorize();
      const result = accepted(await https('POST','/requests',prepared.body,staffMutation(prepared.key)),201).data();
      return {id:text(result,'id'),prepared};
    };
    failure(await https('GET',path),401,'UNAUTHORIZED');
    failure(await https('GET',`${path}?cityId=${fixture.cityId}`,undefined,staff()),404,'NOT_FOUND');
    const empty = await read();
    expect(empty).toMatchObject({definitionsVersion:'p06-v1',cityId:fixture.cityId,cityVersionId:fixture.cityVersionId,timezone:fixture.timezone});
    const day = record(empty['localDay']);
    expect(text(day,'from') <= text(empty,'asOf') && text(empty,'asOf') < text(day,'to')).toBe(true);
    for (const key of ready) { expect(metric(empty,key)).toMatchObject({state:'ready',count:0}); }
    expect(metric(empty,'newRequests')['appliedFilters']).toEqual({statuses:['NEW']});
    expect(metric(empty,'createdToday')['appliedFilters']).toEqual(day);
    expect(metric(empty,'callbackRequired')['appliedFilters']).toEqual({statuses:['CALLBACK_REQUIRED'],contactMode:'PHONE',
      phonePermission:'active_current_revision',processing:'current'});
    expect(metric(empty,'awaitingChannel')['appliedFilters']).toEqual({statuses:['WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK']});
    expect(metric(empty,'readyForAssignment')['appliedFilters']).toEqual({statuses:['WAITING_ASSIGNMENT']});
    for (const key of ['unassigned','unconfirmedAssignments','visitsToday','diagnosisOrApproval','pendingReports','overdueOrProblem','freeTechnicians']) {
      expect(metric(empty,key)).toEqual({state:'not_ready'});
    }
    expect(rows(await drill(empty,'newRequests'))).toEqual([]);
    const rawLink = text(metric(empty,'newRequests'),'href').slice(4);
    failure(await https('GET',`${rawLink}&status=NEW`,undefined,staff()),400,'MALFORMED');
    failure(await https('GET',`${rawLink}&offset=1`,undefined,staff()),400,'MALFORMED');
    failure(await https('GET',`${rawLink}&metric=createdToday`,undefined,staff()),400,'MALFORMED');

    const newRequest = await createManual();
    const pending = await createManual();
    const pendingPath = `/requests/${pending.id}`;
    const pendingTag = async () => tag(accepted(await https('GET',pendingPath,undefined,staff()),200));
    accepted(await https('POST',`${pendingPath}/commands/start-review`,{},staffMutation(undefined,await pendingTag())),200);
    const { rows:[pendingAddress] } = await db().db.query<{id:string}>(
      'SELECT current_address_revision_id AS id FROM foundation.requests WHERE id=$1',[pending.id]);
    if (!pendingAddress) { throw new Error('Missing synthetic address'); }
    const reviewId = randomUUID();
    review.set(reviewId,{evidenceId:reviewId,issuer:'T',purpose:'COVERAGE_REVIEW',staffId:db().admin.id,requestId:pending.id,
      addressRevisionId:pendingAddress.id,candidate:address,expiresAt:new Date(Date.now()+60000)});
    accepted(await https('POST',`${pendingPath}/commands/record-coverage`,
      {evidenceId:reviewId,outcome:'IN_ZONE',areaId:fixture.areaId},staffMutation(undefined,await pendingTag())),200);
    accepted(await https('POST',`${pendingPath}/commands/ready-for-dispatch`,{},staffMutation(undefined,await pendingTag())),200);

    const callback = await issue();
    const callbackConsent = await given(callback);
    const callbackResult = accepted(await https('POST',`${pub}/callback-requests`,{
      contact,phonePermission:true,callbackIntervalId:fixture.callbackIntervalEntryId,
      consent:{evidenceId:callbackConsent,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
    },mutate(callback)),201).data();
    const callbackId = await uuidOfNumber(callbackResult['publicNumber']);
    const channel = await issue();
    const channelConsent = await given(channel);
    const channelResult = accepted(await https('POST',`${pub}/repair-requests`,{
      contact,address,appliance:{categoryId:fixture.categoryId},fault:{faultIds:[fixture.faultId]},channelSelection:offers.ids,
      consent:{evidenceId:channelConsent,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
    },mutate(channel)),201).data();
    const channelId = await uuidOfNumber(channelResult['publicNumber']);

    const snapshot = await read();
    const expected: Record<string,string[]> = {newRequests:[newRequest.id],createdToday:[channelId,callbackId,pending.id,newRequest.id],
      callbackRequired:[callbackId],awaitingChannel:[channelId],readyForAssignment:[pending.id]};
    for (const [key,ids] of Object.entries(expected)) {
      const page = await drill(snapshot,key);
      expect(page).toMatchObject({metric:key,refreshed:false,nextOffset:null});
      expect(page['snapshot']).toEqual(snapshot);
      expect(metric(snapshot,key)['count']).toBe(ids.length);
      expect(rows(page).map(row => text(row,'id'))).toEqual(ids);
      for (const row of rows(page)) { expect(Object.keys(row).sort()).toEqual(['createdAt','id','publicNumber','status','type','version']); }
    }
    await withHttpMatrixActors(db(),fixture.cityId,async actors => {
      const foreign = await drill(snapshot,'newRequests',{Cookie:actors.reader.cookie});
      const missing = randomUUID();
      const unknown = {...snapshot,snapshotId:missing,metrics:{ ...record(snapshot['metrics']),
        newRequests:{...metric(snapshot,'newRequests'),href:`/crm/requests?snapshot=${missing}&metric=newRequests`} }};
      const absent = await drill(unknown,'newRequests',{Cookie:actors.reader.cookie});
      expect(foreign['refreshed']).toBe(true);
      expect(absent['refreshed']).toBe(true);
      expect(record(foreign['snapshot'])['snapshotId']).not.toEqual(snapshot['snapshotId']);
      failure(await https('GET',path,undefined,{Cookie:actors.wrong.cookie}),404,'NOT_FOUND');
      failure(await https('GET',rawLink,undefined,{Cookie:actors.wrong.cookie}),404,'NOT_FOUND');
    });

    const [duringInsert,inserted] = await Promise.all([drill(snapshot,'newRequests'),createManual()]);
    expect(duringInsert['snapshot']).toEqual(snapshot);
    expect(rows(duringInsert).map(row => row['id'])).toEqual([newRequest.id]);

    const formRequest = `${pub}/request-session`;
    const callbackTag = tag(accepted(await https('GET',formRequest,undefined,proof(callback)),200));
    accepted(await https('POST',`${formRequest}/phone-permissions`,{action:'REVOKED'},mutate(callback,randomUUID(),callbackTag)),200);
    const lostPhone = await drill(snapshot,'callbackRequired');
    const fresh = record(lostPhone['snapshot']);
    expect(lostPhone['refreshed']).toBe(true);
    expect(rows(lostPhone)).toEqual([]);
    expect(metric(fresh,'callbackRequired')['count']).toBe(0);
    expect(metric(fresh,'newRequests')['count']).toBe(2);

    const withdrew = randomUUID();
    accepted(await https('POST',`${pub}/form-session/consents`,{action:'REVOKED',evidenceRef:withdrew,supersedesEvidenceId:channelConsent},
      mutate(channel,withdrew)),201);
    const noChannel = await drill(fresh,'newRequests');
    expect(noChannel['refreshed']).toBe(true);
    expect(metric(record(noChannel['snapshot']),'awaitingChannel')['count']).toBe(0);

    registryEvidenceHooks.set(inserted.prepared.body.evidenceId,() => { evidence.delete(inserted.prepared.body.evidenceId); });
    try {
      const noLongerVisible = await drill(record(noChannel['snapshot']),'newRequests');
      expect(noLongerVisible['refreshed']).toBe(true);
      expect(rows(noLongerVisible).map(row => row['id'])).toEqual([newRequest.id]);
      const expired = record(noLongerVisible['snapshot']);
      dashboardClockOffset = 91000;
      const next = await drill(expired,'newRequests',staff(),30);
      expect(next['refreshed']).toBe(true);
      expect(record(next['snapshot'])['snapshotId']).not.toEqual(expired['snapshotId']);
      expect(rows(next).map(row => row['id'])).toEqual([newRequest.id]);
    } finally {
      dashboardClockOffset = 0;
      registryEvidenceHooks.delete(inserted.prepared.body.evidenceId);
    }
  },90000);

  it.runIf(dashboardProof)('P06 dashboard paginates a large snapshot without N+1 and uses true city-day bounds', async () => {
    if (!testApp) { throw new Error('Missing dashboard fixture'); }
    const app = testApp;
    const staffProof = {kind:'staff-web' as const,token:db().admin.token};
    const created: string[] = [];
    for (let index = 0; index < 105; index++) {
      const prepared = await manualPrepared(fixture.districtId);
      prepared.authorize();
      const {receipt} = await app.service.submitStaff(staffProof,{key:prepared.key,bytes:Buffer.from(JSON.stringify(prepared.body))});
      created.unshift(receipt.requestId);
    }
    const dashboard = accepted(await https('GET','/crm/dashboard',undefined,staff()),200).data();
    const metric = record(record(dashboard['metrics'])['newRequests']);
    const href = text(metric,'href').slice(4);
    const seen: string[] = [];
    let offset = 0;
    for (;;) {
      const page = accepted(await https('GET',`${href}&offset=${String(offset)}`,undefined,staff()),200).data();
      expect(page['refreshed']).toBe(false);
      expect(page['snapshot']).toEqual(dashboard);
      const items = page['items'];
      if (!Array.isArray(items)) { throw new Error('Invalid dashboard page'); }
      seen.push(...items.map(item => text(record(item),'id')));
      if (page['nextOffset'] === null) { break; }
      expect(page['nextOffset']).toBe(offset+30);
      offset += 30;
    }
    expect(seen).toHaveLength(Number(metric['count']));
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.slice(0,created.length)).toEqual(created);

    const dbClient = await app.filePool.connect();
    try {
      const { rows:[identity] } = await dbClient.query<{role:string}>('SELECT current_user AS role');
      expect(identity?.role).toBe('fixlevelup_runtime');
      const observed: number[] = [];
      const measured = new Proxy(dbClient,{get(target,key) {
        if (key !== 'query') { return Reflect.get(target,key,target) as unknown; }
        return async (sql: string, parameters: unknown[]) => {
          const plan = await target.query<{ 'QUERY PLAN': readonly { 'Execution Time': number }[] }>(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,parameters);
          const duration = plan.rows[0]?.['QUERY PLAN'][0]?.['Execution Time'];
          if (duration === undefined) { throw new Error('Missing dashboard execution plan'); }
          observed.push(duration);
          return await target.query(sql,parameters);
        };
      }});
      const city = {cityId:fixture.cityId,cityVersionId:fixture.cityVersionId,timezone:fixture.timezone};
      const current = (item: StaffEvidence) => evidence.get(item.id)?.procedureRevision === item.procedureRevision;
      const material = await captureDashboard(measured,city,current);
      expect(material.queues.newRequests.map(row => row.id)).toEqual(seen);
      expect(await dashboardRowsCurrent(measured,city.cityId,material)).toBe(true);
      expect(observed).toHaveLength(2);
      process.stdout.write(`P06 dashboard PostgreSQL capture and revalidation ms ${JSON.stringify(observed)}\n`);

      const dayBounds = dashboardClockSql('$1::timestamptz','$2::text');
      const boundary = async (instant: string, timezone: string) => (await dbClient.query<{
        from:Date; to:Date; includesStart:boolean; excludesEnd:boolean;
      }>(`SELECT clock.day_start AS "from",clock.day_end AS "to",
        (clock.day_start AT TIME ZONE $2::text)::date=clock.city_date AS "includesStart",
        (clock.day_end AT TIME ZONE $2::text)::date<>clock.city_date AS "excludesEnd"
        FROM (${dayBounds}) AS clock`,[instant,timezone])).rows[0];
      const beforeMidnight = await boundary('2026-11-27T20:59:59.999999Z','Europe/Moscow');
      const midnight = await boundary('2026-11-27T21:00:00Z','Europe/Moscow');
      expect(beforeMidnight?.from.toISOString()).toBe('2026-11-26T21:00:00.000Z');
      expect(beforeMidnight?.to.toISOString()).toBe(midnight?.from.toISOString());
      expect(midnight?.from.toISOString()).toBe('2026-11-27T21:00:00.000Z');
      expect(midnight).toMatchObject({includesStart:true,excludesEnd:true});
      const spring = await boundary('2026-03-29T12:00:00Z','Europe/Berlin');
      const autumn = await boundary('2026-10-25T12:00:00Z','Europe/Berlin');
      const repeatedMidnight = await boundary('2025-11-02T04:30:00Z','America/Havana');
      const secondMidnight = await boundary('2025-11-02T05:30:00Z','America/Havana');
      if (!spring || !autumn || !repeatedMidnight || !secondMidnight) { throw new Error('Missing DST boundaries'); }
      expect((spring.to.getTime()-spring.from.getTime())/3600000).toBe(23);
      expect((autumn.to.getTime()-autumn.from.getTime())/3600000).toBe(25);
      expect(repeatedMidnight.from.toISOString()).toBe('2025-11-02T04:00:00.000Z');
      expect((repeatedMidnight.to.getTime()-repeatedMidnight.from.getTime())/3600000).toBe(25);
      expect(secondMidnight).toEqual(repeatedMidnight);
    } finally { dbClient.release(); }
  },150000);

  it('P06 registry paginates only visible requests over HTTPS', async () => {
    const { rows: [start] } = await db().db.query<{ instant: string }>(`SELECT
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS instant`);
    if (!start) { throw new Error('Missing fixture clock'); }
    const path = `/requests?from=${encodeURIComponent(start.instant)}&limit=1`;
    const form = await issue();
    const evidenceId = await given(form);
    const callback = accepted(await https('POST',`${pub}/callback-requests`,{
      contact,phonePermission:true,callbackIntervalId:fixture.callbackIntervalEntryId,
      consent:{evidenceId,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
    },mutate(form,randomUUID())),201).data();
    const manual = await manualPrepared(fixture.districtId);
    manual.authorize();
    const repair = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201).data();

    failure(await https('GET',path),401,'UNAUTHORIZED');
    failure(await https('GET',path,undefined,{...staff(),Origin:'https://other.example.test'}),403,'FORBIDDEN');
    failure(await https('GET',`${path}&cityId=${fixture.cityId}`,undefined,staff()),400,'MALFORMED');
    const first = closed(await https('GET',path,undefined,staff()),200,['items','nextCursor']).data();
    const items = first['items'];
    if (!Array.isArray(items) || items.length !== 1) { throw new Error('Expected one registry item'); }
    const { createdAt, ...row } = record(items[0]);
    expect(row).toEqual({ id:repair['id'],publicNumber:repair['publicNumber'],status:repair['status'],type:'REPAIR',version:1 });
    expect(String(createdAt)).toMatch(/\.\d{6}Z$/);
    const optionsPath = '/requests/filters';
    failure(await https('GET',optionsPath),401,'UNAUTHORIZED');
    const options = closed(await https('GET',optionsPath,undefined,staff()),200,['categories','districts','sources','unavailable']).data();
    expect(options['categories']).toContainEqual({id:fixture.categoryId,name:'Synthetic category'});
    expect(options['districts']).toContainEqual({id:fixture.districtId,name:'Synthetic district'});
    expect(options['sources']).toContainEqual(expect.objectContaining({id:fixture.formSourceEntryId}));
    expect(options['unavailable']).toEqual({technician:'not_ready',payment:'not_ready',alert:'not_ready'});
    const named = `categoryId=${fixture.categoryId}&districtId=${fixture.districtId}&sourceId=${fixture.formSourceEntryId}`;
    expect(accepted(await https('GET',`${path}&${named}`,undefined,staff()),200).data()).toEqual({items,nextCursor:null});
    const cursor = encodeURIComponent(text(first,'nextCursor'));
    const second = accepted(await https('GET',`${path}&cursor=${cursor}`,undefined,staff()),200).data();
    expect(second).toEqual({items:[expect.objectContaining({publicNumber:callback['publicNumber']})],nextCursor:null});

    registryEvidenceHooks.set(manual.body.evidenceId, () => {
      registryEvidenceHooks.delete(manual.body.evidenceId);
      evidence.delete(manual.body.evidenceId);
    });
    try { failure(await https('GET',path,undefined,staff()),503,'NOT_READY'); }
    finally { registryEvidenceHooks.delete(manual.body.evidenceId); }
    manual.authorize();

    const withdrawalKey = randomUUID();
    accepted(await https('POST',`${pub}/form-session/consents`,{
      action:'REVOKED',evidenceRef:withdrawalKey,supersedesEvidenceId:evidenceId,
    },mutate(form,withdrawalKey)),201);
    expect(accepted(await https('GET',path,undefined,staff()),200).data()).toEqual({items:first['items'],nextCursor:null});
    expect(accepted(await https('GET',`${path}&cursor=${cursor}`,undefined,staff()),200).data()).toEqual({items:[],nextCursor:null});
    evidence.delete(manual.body.evidenceId);
    expect(accepted(await https('GET',path,undefined,staff()),200).data()).toEqual({items:[],nextCursor:null});
  },45000);

  it('P06 registry enforces GLOBAL and CITY grants over HTTPS', async () => {
    const path = '/requests?from=2099-01-01T00%3A00%3A00.000Z';
    const read = (actor: StaffProof) => https('GET', path, undefined, { Cookie:actor.cookie });
    await withHttpMatrixActors(db(), fixture.cityId, async actors => {
      const expected = {items:[],nextCursor:null};
      for (const actor of [actors.global,actors.reader,actors.manager,actors.custom]) {
        expect(accepted(await read(actor),200).data()).toEqual(expected);
      }
      failure(await read(actors.actionOnly),403,'FORBIDDEN');
      failure(await read(actors.wrong),404,'NOT_FOUND');
      failure(await https('GET','/requests/filters',undefined,{Cookie:actors.wrong.cookie}),404,'NOT_FOUND');
      failure(await read(actors.noCity),404,'NOT_FOUND');
      await actors.setAdminScope('CITY');
      expect(accepted(await read(actors.cityAdmin),200).data()).toEqual(expected);
      await actors.revokeCity(actors.cityAdmin);
      failure(await read(actors.cityAdmin),404,'NOT_FOUND');

      const app = testApp;
      if (!app) { throw new Error('Missing isolated app'); }
      const hash = createHash('sha256').update(actors.reader.token).digest('hex');
      const { rows: [session] } = await db().db.query<{ expires: Date }>(`UPDATE foundation.web_sessions
        SET idle_expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash=$1
        RETURNING idle_expires_at AS expires`,[hash]);
      if (!session) { throw new Error('Missing synthetic reader session'); }
      let opened = false;
      registryOpenHook = async client => {
        opened = true;
        await client.query("SELECT pg_sleep_until($1::timestamptz + interval '20 milliseconds')", [session.expires.toISOString()]);
      };
      try {
        await expect(app.service.readStaffRegistry({kind:'staff-web',token:actors.reader.token},
          parseRegistryQuery(new URLSearchParams({from:'2099-01-01T00:00:00.000Z'})))).rejects.toMatchObject({code:'UNAUTHORIZED'});
        expect(opened).toBe(true);
      } finally { registryOpenHook = undefined; }
    });
  },45000);

  it.runIf(process.env['FIXLEVELUP_P06_BROWSER'] === '1')('P06 browser renders and filters the live CRM registry and opens its card', async () => {
    const manual = await manualPrepared(fixture.districtId);
    manual.authorize();
    const created = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201).data();
    if (commentProof) {
      await grantCommentFixture(db(),db().admin.id,fixture.cityId,true);
    }
    if (commentProof || searchProof) {
      await grantContactFixture(db(),db().admin.id,fixture.cityId);
    }
    const requestId = text(created,'id');
    // A real committed staff change from outside the browser: the browser proof
    // uses it to exercise the stale-ETag comment path end to end.
    const bumpVersion = async () => {
      const latest = accepted(await https('GET',`/requests/${requestId}`,undefined,staff()),200);
      const latestVersion = Number(latest.data()['version']);
      const changed = accepted(await https('POST',`/requests/${requestId}/commands/change-details`,
        {section:'PREFERENCE',urgency:'WITHIN_DAY'},staffMutation(undefined,tag(latest))),200);
      // The staff receipt carries the new version, not the effect applied flag.
      expect(changed.data()).toMatchObject({ id:requestId, version:latestVersion + 1 });
    };
    const revokeContact = async () => {
      const client = await db().db.connect();
      try {
        await client.query('BEGIN');
        await lockAccessPolicy(client,'write');
        expect((await client.query('DELETE FROM p06_crm.contact_grants WHERE staff_id=$1 AND city_id=$2',
          [db().admin.id,fixture.cityId])).rowCount).toBe(1);
        await client.query('COMMIT');
      } finally { try { await client.query('ROLLBACK'); } finally { client.release(); } }
    };
    const browserFixture = { origin,apiPort:port,key:staffTlsKey,cert,sessionToken:db().admin.token,
      publicNumber:text(created,'publicNumber'),requestId,checkPanels:commentProof,checkSearch:searchProof,
      checkDashboard:dashboardProof,bumpVersion,revokeContact };
    const helper = new URL('../../../packages/browser-tooling/fixtures/p06-live.ts', import.meta.url);
    const { proveLiveRegistry } = await import(helper.href) as { proveLiveRegistry: (input: typeof browserFixture) => Promise<void> };
    await proveLiveRegistry(browserFixture);  },90000);

  it('P06 card and timeline use the request authority and the existing command validator', async () => {
    const manual = await manualPrepared(fixture.districtId);
    manual.authorize();
    const created = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201).data();
    const path = `/requests/${text(created,'id')}`;
    const cardPath = `${path}/card`;
    const timelinePath = `${path}/events`;
    failure(await https('GET',cardPath),401,'UNAUTHORIZED');
    const card = closed(await https('GET',cardPath,undefined,staff()),200,
      ['id','publicNumber','type','status','version','createdAt','contactMode','provider','facts','unavailable','canStartReview',
        ...(channelProof ? ['channel'] : [])]);
    expect(card.data()).toMatchObject({ ...created,type:'REPAIR',contactMode:'PHONE',provider:null,canStartReview:true });
    expect(card.data()['facts']).toEqual({source:'Synthetic REQUEST_SOURCE',category:'Synthetic category',district:'Synthetic district',
      urgency:null,coverage:null});
    expect(card.data()['unavailable']).toMatchObject({appointments:'not_ready',quotes:'not_ready',reports:'not_ready',payments:'not_ready'});
    const commandTag = card.headers['x-command-etag'];
    expect(card.headers['x-command-csrf']).toBeUndefined();
    const armed = accepted(await https('GET',cardPath,undefined,{...staff(),'X-Auth-Request':'1'}),200);
    const commandCsrf = armed.headers['x-command-csrf'];
    expect(commandCsrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(commandTag).toBe(tag(accepted(await https('GET',path,undefined,staff()),200)));
    if (typeof commandTag !== 'string' || typeof commandCsrf !== 'string') { throw new Error('Missing command proof'); }

    await withHttpMatrixActors(db(), fixture.cityId, async actors => {
      const reader = {Cookie:actors.reader.cookie,'X-Auth-Request':'1'};
      const readOnly = accepted(await https('GET',cardPath,undefined,reader),200);
      expect(readOnly.data()['canStartReview']).toBe(false);
      expect(readOnly.headers['x-command-csrf']).toBeUndefined();
      for (const route of [cardPath,timelinePath]) {
        failure(await https('GET',route,undefined,{Cookie:actors.wrong.cookie}),404,'NOT_FOUND');
      }
    });
    const key = randomUUID();
    const headers = {...staffMutation(key,commandTag),'X-CSRF-Token':commandCsrf};
    const started = accepted(await https('POST',`${path}/commands/start-review`,{},headers),200);
    expect(accepted(await https('POST',`${path}/commands/start-review`,{},headers),200).bytes).toBe(started.bytes);
    failure(await https('POST',`${path}/commands/start-review`,{},staffMutation(undefined,commandTag)),412,'VERSION_MISMATCH');
    const history = closed(await https('GET',timelinePath,undefined,staff()),200,['items']).data()['items'];
    if (!Array.isArray(history)) { throw new Error('Invalid timeline'); }
    expect(history.map(item => {
      const { createdAt,...fields } = record(item);
      expect(String(createdAt)).toMatch(/\.\d{6}Z$/);
      return fields;
    })).toEqual([{version:2,command:'StartReview',actorKind:'STAFF'},{version:1,command:'CreateRepair',actorKind:'STAFF'}]);

    const restricted = closed(await withdrawAtEvidenceSnapshot(manual.body.evidenceId,2,
      () => https('GET',cardPath,undefined,staff())),200,['version']);
    expect(restricted.data()).toEqual({version:2});
    expect(restricted.headers['x-command-etag']).toBeUndefined();
    expect(closed(await https('GET',timelinePath,undefined,staff()),200,['items']).data()).toEqual({items:[]});
  },60000);

  it.runIf(commentProof)('P06 comments are private, encrypted, versioned and idempotent over HTTPS', async () => {
    const manual = await manualPrepared();
    manual.authorize();
    const created = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201).data();
    const id = text(created,'id');
    const path = `/requests/${id}/comments`;
    const initial = tag(accepted(await https('GET',`/requests/${id}`,undefined,staff()),200));
    const note = {text:'Проверить наличие детали.'};
    failure(await https('GET',path,undefined,staff()),403,'FORBIDDEN');
    failure(await https('POST',path,note,staffMutation(undefined,initial)),403,'FORBIDDEN');
    await grantCommentFixture(db(),db().admin.id,fixture.cityId,true);
    const card = accepted(await https('GET',`/requests/${id}/card`,undefined,{...staff(),'X-Auth-Request':'1'}),200);
    expect(card.headers['x-comment-csrf']).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(card.data()['unavailable']).toMatchObject({comments:'available',contactDetails:'not_ready'});
    await withHttpMatrixActors(db(),fixture.cityId,async actors => {
      await grantCommentFixture(db(),actors.reader.id,fixture.cityId,false);
      const headers = {Cookie:actors.reader.cookie,'X-Auth-Request':'1'};
      const readerCard = accepted(await https('GET',`/requests/${id}/card`,undefined,headers),200);
      expect(readerCard.data()['unavailable']).toMatchObject({comments:'available'});
      expect(readerCard.headers['x-comment-csrf']).toBeUndefined();
      expect(accepted(await https('GET',path,undefined,headers),200).data()).toEqual({items:[]});
      const csrf = createHmac('sha256',staffCsrf).update('web-auth-csrf\0').update(actors.reader.token).digest('base64url');
      failure(await https('POST',path,note,{...headers,'X-CSRF-Token':csrf,'Idempotency-Key':randomUUID(),'If-Match':initial}),403,'FORBIDDEN');
      await grantCommentFixture(db(),actors.wrong.id,fixture.cityId,true);
      failure(await https('GET',path,undefined,{Cookie:actors.wrong.cookie}),404,'NOT_FOUND');
    });
    failure(await https('POST',path,note,staffMutation()),428,'PRECONDITION_REQUIRED');
    const key = randomUUID();
    const submitted = closed(await https('POST',path,note,staffMutation(key,initial)),201,['id','version','createdAt']);
    const commentId = text(submitted.data(),'id');
    expect(accepted(await https('POST',path,note,staffMutation(key,initial)),200).bytes).toBe(submitted.bytes);
    failure(await https('POST',path,{text:'Другая запись'},staffMutation(key,initial)),409,'IDEMPOTENCY_KEY_REUSED');
    const listed = closed(await https('GET',path,undefined,staff()),200,['items']).data();
    expect(listed).toEqual({items:[{...submitted.data(),...note}]});
    expect(await db().count(`SELECT count(*)::int n FROM p06_crm.comments
      WHERE id=$1 AND position(convert_to($2,'UTF8') IN ciphertext)=0`,[commentId,note.text])).toBe(1);
    expect(await db().count(`SELECT count(*)::int n FROM foundation.audit_logs
      WHERE correlation_id=$1 AND operation='P06_ADD_INTERNAL_COMMENT' AND position($2 IN details::text)=0`,[commentId,note.text])).toBe(1);
    accepted(await https('POST',`/requests/${id}/commands/start-review`,{},staffMutation(undefined,initial)),200);
    failure(await https('POST',path,note,staffMutation(undefined,initial)),412,'VERSION_MISMATCH');
    const latest = tag(accepted(await https('GET',`/requests/${id}`,undefined,staff()),200));
    failure(await withdrawAtEvidenceSnapshot(manual.body.evidenceId,2,
      () => https('POST',path,note,staffMutation(undefined,latest))),409,'CONSENT_REQUIRED');
    expect(await db().count('SELECT count(*)::int n FROM p06_crm.comments WHERE request_id=$1',[id])).toBe(1);
    expect(accepted(await https('GET',path,undefined,staff()),200).data()).toEqual({items:[]});
    failure(await https('POST',path,note,staffMutation(key,initial)),409,'CONSENT_REQUIRED');
  },60000);

  it.runIf(commentProof)('P06 contact details require explicit CITY authority and audit, and hide no-call phone', async () => {
    const manual = await manualPrepared();
    manual.authorize();
    const created = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201).data();
    const id = text(created,'id');
    const path = `/requests/${id}/contact-details`;
    const headers = {...staff(),'X-Auth-Request':'1'};
    failure(await https('GET',path,undefined,headers),403,'FORBIDDEN');
    const count = () => db().count(`SELECT count(*)::int n FROM foundation.audit_logs
      WHERE operation='P06_READ_REQUEST_CONTACT' AND details->>'requestId'=$1`,[id]);
    expect(await count()).toBe(0);
    await grantContactFixture(db(),db().admin.id,fixture.cityId);
    failure(await https('GET',path,undefined,staff()),403,'FORBIDDEN');
    await withHttpMatrixActors(db(),fixture.cityId,async actors => {
      await grantContactFixture(db(),actors.wrong.id,fixture.cityId);
      failure(await https('GET',path,undefined,{Cookie:actors.wrong.cookie,'X-Auth-Request':'1'}),404,'NOT_FOUND');
      failure(await https('GET',path,undefined,{Cookie:actors.reader.cookie,'X-Auth-Request':'1'}),403,'FORBIDDEN');
    });
    expect(await count()).toBe(0);
    const read = await https('GET',path,undefined,headers);
    expect(read.status).toBe(200);
    expect(read.headers['cache-control']).toBe('no-store, no-transform');
    expect(read.data()).toEqual(contact);
    expect(await count()).toBe(1);
    expect(await db().count(`SELECT count(*)::int n FROM foundation.audit_logs WHERE operation='P06_READ_REQUEST_CONTACT'
      AND details->>'requestId'=$1 AND position($2 IN details::text)=0 AND position($3 IN details::text)=0`,[id,contact.name,contact.phone])).toBe(1);
    failure(await withdrawAtEvidenceSnapshot(manual.body.evidenceId,6,
      () => https('GET',path,undefined,headers)),409,'CONSENT_REQUIRED');
    expect(await count()).toBe(2);
    failure(await https('GET',path,undefined,headers),409,'CONSENT_REQUIRED');
    expect(await count()).toBe(2);

    const form = await issue();
    const evidenceId = await given(form);
    const channel = accepted(await https('POST',`${pub}/repair-requests`,{
      contact,address,appliance:{categoryId:fixture.categoryId},fault:{faultIds:[fixture.faultId]},channelSelection:offers.ids,
      consent:{evidenceId,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
    },mutate(form,randomUUID())),201).data();
    const {rows:[target]} = await db().db.query<{id: string}>('SELECT id FROM foundation.requests WHERE public_number=$1',[channel['publicNumber']]);
    if (!target) { throw new Error('Missing isolated channel request'); }
    const noCall = await https('GET',`/requests/${target.id}/contact-details`,undefined,headers);
    expect(noCall.status).toBe(200);
    expect(noCall.data()).toEqual({name:contact.name,phone:null});
    failure(await https('POST',`/requests/${target.id}/commands/create-call-task`,{},staffMutation()),404,'NOT_FOUND');
  },60000);

  it.runIf(searchProof)('P06 search uses protected exact matches, independent CITY authority and durable quotas', async () => {
    const target = { name:'Синтетическая Ёлка',phone:'+15550110011' };
    const manual = await manualPrepared(undefined,target);
    const duplicate = await manualPrepared(undefined,target);
    manual.authorize();
    duplicate.authorize();
    const created = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201).data();
    const next = accepted(await https('POST','/requests',duplicate.body,staffMutation(duplicate.key)),201).data();
    const id = text(created,'id');
    const query = (kind: string, value: string) => ({kind,query:value});
    const browserProof = {'X-Auth-Request':'1'};
    const proof = {...staff(),...browserProof};
    const numberQuery = query('number',text(created,'publicNumber'));
    const nameQuery = query('name','  СИНТЕТИЧЕСКАЯ\u00a0Е\u0308ЛКА  ');
    const phoneQuery = query('phone','+1 (555) 011-0011');
    const find = (body: object, headers: Record<string,string> = proof) => https('POST','/requests/search',body,headers);
    const ids = (reply: Reply) => {
      const data = closed(reply,200,['items','truncated']).data();
      const items = data['items'];
      expect(data['truncated']).toBe(false);
      if (!Array.isArray(items)) { throw new Error('Invalid search items'); }
      return items.map(item => {
        const row = record(item);
        expect(Object.keys(row).sort()).toEqual(['createdAt','id','publicNumber','status','type','version']);
        return text(row,'id');
      });
    };
    failure(await find(numberQuery,browserProof),401,'UNAUTHORIZED');
    failure(await find(numberQuery,staff()),403,'FORBIDDEN');
    failure(await find(numberQuery,{...proof,Origin:'https://other.example.test'}),403,'FORBIDDEN');
    failure(await find({...nameQuery,unknown:target.name}),400,'MALFORMED');
    failure(await find(query('phone','011-0011')),400,'MALFORMED');
    failure(await https('GET','/requests/search',undefined,proof),404,'NOT_FOUND');
    failure(await https('POST','/requests/search?query=synthetic',numberQuery,proof),404,'NOT_FOUND');
    await withHttpMatrixActors(db(),fixture.cityId,async actors => {
      const reader = {Cookie:actors.reader.cookie,...browserProof};
      expect(ids(await find(numberQuery,reader))).toEqual([id]);
      failure(await find(nameQuery,reader),403,'FORBIDDEN');
      failure(await find(query('name','totally absent'),reader),403,'FORBIDDEN');
      await grantContactFixture(db(),actors.wrong.id,fixture.cityId);
      failure(await find(nameQuery,{Cookie:actors.wrong.cookie,...browserProof}),404,'NOT_FOUND');
      await grantContactFixture(db(),actors.reader.id,fixture.cityId);
      expect(ids(await find(nameQuery,reader))).toEqual([text(next,'id'),id]);
    });
    await grantContactFixture(db(),db().admin.id,fixture.cityId);
    expect(ids(await find(query('name','Синтетическая')))).toEqual([]);
    expect(ids(await find(query('name','Синтетическая Елка')))).toEqual([]);
    const result = await find(phoneQuery);
    expect(ids(result)).toEqual([text(next,'id'),id]);
    expect(result.headers['cache-control']).toBe('no-store, no-transform');
    expect(result.bytes).not.toContain(target.name);
    expect(result.bytes).not.toContain(target.phone);
    const {rows:[stored]} = await db().db.query<{ name:Buffer; phone:Buffer; row:string }>(`SELECT name_token AS name, phone_token AS phone,
      token::text AS row FROM p06_crm.contact_search token WHERE request_id=$1`,[id]);
    expect(stored?.name.length).toBe(32);
    expect(stored?.phone.length).toBe(32);
    expect(stored?.row).not.toContain(target.name);
    expect(stored?.row).not.toContain(target.phone);
    expect(await db().count(`SELECT count(*)::int n FROM foundation.audit_logs
      WHERE operation='P06_SEARCH_REQUESTS' AND (details ? 'query' OR details ? 'token' OR details ? 'items'
        OR position($1 IN details::text)>0 OR position($2 IN details::text)>0)`,[target.name,target.phone])).toBe(0);

    registryEvidenceHooks.set(manual.body.evidenceId,() => { evidence.delete(manual.body.evidenceId); });
    try { failure(await find(numberQuery),503,'NOT_READY'); }
    finally { registryEvidenceHooks.delete(manual.body.evidenceId); }
    expect(ids(await find(numberQuery))).toEqual([]);
    expect(ids(await find(nameQuery))).toEqual([text(next,'id')]);

    // A database time window and principal key apply across sessions and node processes.
    await db().db.query(`UPDATE p06_crm.search_budget SET used=24,minute=date_trunc('minute',statement_timestamp()) + interval '1 minute'
      WHERE scope='STAFF' AND subject_id=$1`,[db().admin.id]);
    try { failure(await find(phoneQuery),429,'QUOTA'); }
    finally { await db().db.query("DELETE FROM p06_crm.search_budget WHERE scope='STAFF' AND subject_id=$1",[db().admin.id]); }
  },75000);

  it.runIf(searchProof)('P06 search removes revoked and obsolete tokens and rebuilds a rotated historic index', async () => {
    const original = activeSearch;
    if (!original || !managed) { throw new Error('Missing isolated index source'); }
    const rebuild = (index: ContactSearchIndex) => {
      if (!managed) { throw new Error('Missing isolated key slots'); }
      return rebuildSearchFixture(db(),index,{ring:keyring,environment:'p05-isolated',keySlots:managed.slots},
        client => evidencePort.openRegistry?.(client) ?? Promise.reject(new Error('Missing evidence issuer')));
    };
    const searchHeaders = {...staff(),'X-Auth-Request':'1'};
    await grantContactFixture(db(),db().admin.id,fixture.cityId);
    const find = (kind:string, query:string, targetPort = port) => https('POST','/requests/search',{kind,query},searchHeaders,targetPort);
    const found = (reply: Reply) => {
      const items = closed(reply,200,['items','truncated']).data()['items'];
      if (!Array.isArray(items)) { throw new Error('Invalid search items'); }
      return items.map(item => text(record(item),'id'));
    };
    const seed = async (name: string, phone: string, targetPort = port) => {
      const prepared = await manualPrepared(undefined,{name,phone});
      prepared.authorize();
      return accepted(await https('POST','/requests',prepared.body,staffMutation(prepared.key),targetPort),201).data();
    };
    const token = async (id:string) => (await db().db.query<{name_token:Buffer;phone_token:Buffer|null}>(`
      SELECT name_token,phone_token FROM p06_crm.contact_search WHERE request_id=$1`,[id])).rows[0];
    const oldName = 'Synthetic only before replacement';
    const oldPhone = '+15550110111';
    const replaced = text(await seed(oldName,oldPhone),'id');
    const replacePath = `/requests/${replaced}`;
    const revisionTag = async () => tag(accepted(await https('GET',replacePath,undefined,staff()),200));
    accepted(await https('POST',`${replacePath}/commands/start-review`,{},staffMutation(undefined,await revisionTag())),200);
    const etag = await revisionTag();
    const { rows:[row] } = await db().db.query<{contact_id:string}>(`
      SELECT current_contact_revision_id AS contact_id FROM foundation.requests WHERE id=$1`,[replaced]);
    if (!row) { throw new Error('Missing contact revision'); }
    const newName = 'Synthetic only after replacement';
    const newPhone = '+15550110112';
    const change = { evidenceId:randomUUID(),contact:{name:newName,phone:newPhone} };
    mintEvidence(change.evidenceId,'CONTACT_CHANGE',canonicalJson({ requestId:replaced,contactRevisionId:row.contact_id,
      permit:null,version:2,ifMatch:etag }),change);
    accepted(await https('POST',`${replacePath}/commands/change-contact`,change,staffMutation(undefined,etag)),200);
    expect(found(await find('name',oldName))).toEqual([]);
    expect(found(await find('name',newName))).toEqual([replaced]);
    expect(found(await find('phone',oldPhone))).toEqual([]);
    expect(found(await find('phone',newPhone))).toEqual([]);
    expect((await token(replaced))?.phone_token).toBeNull();

    const linked = await issue();
    const consentId = await given(linked);
    const hidden = {name:'Synthetic channel name only',phone:'+15550110113'};
    const repair = accepted(await https('POST',`${pub}/repair-requests`,{
      contact:hidden,address,appliance:{categoryId:fixture.categoryId},fault:{faultIds:[fixture.faultId]},channelSelection:offers.ids,
      consent:{evidenceId:consentId,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
    },mutate(linked,randomUUID())),201).data();
    const { rows:[linkedRequest] } = await db().db.query<{id:string}>(
      'SELECT id FROM foundation.requests WHERE public_number=$1',[repair['publicNumber']]);
    if (!linkedRequest) { throw new Error('Missing indexed request'); }
    const channelId = linkedRequest.id;
    expect(found(await find('name',hidden.name))).toEqual([channelId]);
    expect(found(await find('phone',hidden.phone))).toEqual([]);
    const formRequest = `${pub}/request-session`;
    const formTag = async () => tag(accepted(await https('GET',formRequest,undefined,proof(linked)),200));
    const choose = await https('POST',`${formRequest}/contact-mode`,{phonePermission:true},mutate(linked,randomUUID(),await formTag()));
    accepted(choose,200);
    expect(found(await find('phone',hidden.phone))).toEqual([channelId]);
    const revokedPhone = await https('POST',`${formRequest}/phone-permissions`,{action:'REVOKED'},mutate(linked,randomUUID(),await formTag()));
    accepted(revokedPhone,200);
    expect(found(await find('phone',hidden.phone))).toEqual([]);
    expect((await token(channelId))?.phone_token).toBeNull();
    const withdrawalKey = randomUUID();
    accepted(await https('POST',`${pub}/form-session/consents`,{action:'REVOKED',evidenceRef:withdrawalKey,supersedesEvidenceId:consentId},
      mutate(linked,withdrawalKey)),201);
    expect(await token(channelId)).toBeUndefined();
    expect(found(await find('name',hidden.name))).toEqual([]);

    const oldApp = await launchWithPolicy(fixture.policyId,undefined,undefined,undefined,null);
    const legacyName = 'Synthetic before search installation';
    const legacyPhone = '+15550110114';
    let legacyId: string;
    try { legacyId = text(await seed(legacyName,legacyPhone,portOf(oldApp)),'id'); }
    finally { await oldApp.app.close(); }
    expect(found(await find('name',legacyName))).toEqual([]);
    const oldToken = (await token(replaced))?.name_token;
    const callback = await issue();
    const callbackConsent = await given(callback);
    const callbackContact = { name:'Synthetic rotation callback',phone:'+15550110115' };
    const callbackReceipt = accepted(await https('POST',`${pub}/callback-requests`,{
      contact:callbackContact,phonePermission:true,callbackIntervalId:fixture.callbackIntervalEntryId,
      consent:{evidenceId:callbackConsent,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
    },mutate(callback)),201).data();
    const expiring = await manualPrepared(undefined,{name:'Synthetic lost evidence during rebuild',phone:'+15550110116'});
    expiring.authorize();
    const expiringId = text(accepted(await https('POST','/requests',expiring.body,staffMutation(expiring.key)),201).data(),'id');
    const rotated = await launchWithPolicy(fixture.policyId,undefined,undefined,undefined,{generation:randomUUID(),key:randomBytes(32)});
    try {
      const newIndex = activeSearch;
      if (!newIndex) { throw new Error('Missing rotated search index'); }
      const newPort = portOf(rotated);
      failure(await find('name',legacyName,newPort),503,'NOT_READY');
      const sourceSlots = managed.slots;
      let withdrewBeforeOpen = false;
      await rebuildSearchFixture(db(),newIndex,{ring:keyring,environment:'p05-isolated',keySlots:{...sourceSlots,
        async read(ref) {
          const wrap = await sourceSlots.read(ref);
          if (ref.requestId !== expiringId) { return wrap; }
          withdrewBeforeOpen = evidence.delete(expiring.body.evidenceId);
          // Decryption would fail if the rebuilt path opened this wrap after revocation.
          return {keyId:'missing-key',wrappedDek:wrap.wrappedDek};
        },
      }}, client => evidencePort.openRegistry?.(client) ?? Promise.reject(new Error('Missing evidence issuer')));
      expect(withdrewBeforeOpen).toBe(true);
      expect(await token(expiringId)).toBeUndefined();
      failure(await find('name',legacyName),503,'NOT_READY');
      expect(found(await find('phone',legacyPhone,newPort))).toEqual([legacyId]);
      const callbackMatches = found(await find('phone',callbackContact.phone,newPort));
      expect(callbackMatches).toHaveLength(1);
      expect(found(await find('number',text(callbackReceipt,'publicNumber')))).toEqual(callbackMatches);
      const callbackTag = tag(accepted(await https('GET',formRequest,undefined,proof(callback)),200));
      accepted(await https('POST',`${formRequest}/phone-permissions`,{action:'REVOKED'},mutate(callback,randomUUID(),callbackTag)),200);
      expect(found(await find('phone',callbackContact.phone,newPort))).toEqual([]);
      expect(await token(channelId)).toBeUndefined();
      expect((await token(replaced))?.name_token).not.toEqual(oldToken);
      expect((await token(replaced))?.phone_token).toBeNull();
      await rebuild(newIndex);
      expect(found(await find('name',legacyName,newPort))).toEqual([legacyId]);
    } finally {
      try { await rebuild(original); } finally {
        activeSearch = original;
        await rotated.app.close();
      }
    }
  },90000);

  it.runIf(searchProof)('P06 search limits the retained and locked results across bounded candidate batches', async () => {
    if (!testApp || !activeSearch) { throw new Error('Missing isolated search'); }
    const app = testApp;
    const proof = {kind:'staff-web' as const,token:db().admin.token};
    const target = {name:'Synthetic common name batch',phone:'+15550110200'};
    const ids: string[] = [];
    for (let index = 0; index < 70; index++) {
      const prepared = await manualPrepared(undefined,target);
      prepared.authorize();
      const { receipt } = await app.service.submitStaff(proof,{key:prepared.key,bytes:Buffer.from(JSON.stringify(prepared.body))});
      if (index < 51) { ids.unshift(receipt.requestId); }
      else { evidence.delete(prepared.body.evidenceId); }
    }
    const client = await app.filePool.connect();
    try {
      await client.query('BEGIN');
      let batches = 0;
      let locked = 0;
      const wrapped = new Proxy(client,{get(targetClient,key) {
        if (key !== 'query') { return Reflect.get(targetClient,key,targetClient) as unknown; }
        return async (sql: string, parameters: unknown[]) => {
          if (sql.includes('LIMIT 64')) { batches++; }
          if (sql.includes('ORDER BY id FOR SHARE')) {
            expect(parameters[0]).toHaveLength(51);
            locked++;
          }
          return await targetClient.query(sql,parameters);
        };
      }});
      const key = activeSearch.token('name',fixture.cityId,target.name.toLowerCase());
      const data = await readRegistrySearch(wrapped,fixture.cityId,{kind:'name',key},
        item => evidence.get(item.id)?.procedureRevision === item.procedureRevision);
      expect(batches).toBe(2);
      expect(locked).toBe(1);
      expect(data.truncated).toBe(true);
      expect(data.items.map(item => item.id)).toEqual(ids.slice(0,50));
    } finally {
      try { await client.query('ROLLBACK'); } finally { client.release(); }
    }
  },150000);

  it('callback is consent-bound, single effect and exact replay; revoke changes both GET validators without changing row_version', async () => {
    const f=await issue();
    const cb=`${pub}/callback-requests`;
    const fGet=`${pub}/request-session`;
    const key=randomUUID();
    const evidenceIdBeforeConsent: string = randomUUID();
    const body = {contact,consent:{evidenceId:evidenceIdBeforeConsent,documentVersionId:fixture.consentDocumentVersionId,accepted:true},
      phonePermission:true,callbackIntervalId:fixture.callbackIntervalEntryId,comment:'Synthetic comment sentinel'};
    failure(await https('POST',cb,body,mutate(f,key)),409,'CONSENT_REQUIRED');
    const evidenceId=await given(f);
    body.consent.evidenceId=evidenceId;
    const [a,b]=await Promise.all([https('POST',cb,body,mutate(f,key)),https('POST',cb,body,mutate(f,key))]);
    expect([a.status,b.status].sort()).toEqual([200,201]);
    expect(a.data()).toEqual(b.data());
    expect(a.headers.etag).toBeUndefined();
    const requestId=text((await db().db.query<{id:string}>(`SELECT id FROM foundation.requests WHERE public_number=$1`,[a.data()['publicNumber']])).rows[0] ?? {},'id');
    const sGet=`/requests/${requestId}`;
    expect(await db().count(`SELECT count(*)::int n FROM foundation.outbox_events WHERE event_type='REQUEST_CALLBACK_INTENT' AND payload->>'requestId'=$1`,[requestId])).toBe(1);
    failure(await https('POST',cb,body,mutate(f)),409,'FORM_ALREADY_SUBMITTED');
    failure(await https('POST',cb,{...body,comment:'Other synthetic input'},mutate(f,key)),409,'IDEMPOTENCY_KEY_REUSED');
    const ownGet=accepted(await https('GET',fGet,undefined,proof(f)),200);
    const repeat=accepted(await https('GET',fGet,undefined,proof(f)),200);
    const staffGet=accepted(await https('GET',sGet,undefined,staff()),200);
    expect(ownGet.bytes).toBe(repeat.bytes);
    expect(ownGet.headers['x-request-id']).not.toBe(repeat.headers['x-request-id']);
    expect(tag(ownGet)).toBe(tag(repeat));
    expect(tag(ownGet)).not.toBe(tag(staffGet));
    expect(accepted(await https('GET',fGet,undefined,{...proof(f),'If-None-Match':tag(ownGet)}),304).bytes).toBe('');
    const withdrawalKey=randomUUID();
    accepted(await https('POST',`${pub}/form-session/consents`,{action:'REVOKED',evidenceRef:withdrawalKey,
      supersedesEvidenceId:evidenceId},mutate(f,withdrawalKey)),201);
    failure(await https('POST',cb,body,mutate(f,key)),409,'CONSENT_REQUIRED');
    failure(await https('POST',cb,body,mutate(f)),409,'CONSENT_REQUIRED');
    const restricted=accepted(await https('GET',fGet,undefined,{...proof(f),'If-None-Match':tag(ownGet)}),200);
    const staffRestricted=accepted(await https('GET',sGet,undefined,{...staff(),'If-None-Match':tag(staffGet)}),200);
    expect(restricted.data()).toEqual({version:1});
    expect(staffRestricted.data()).toEqual({version:1});
    expect(tag(restricted)).not.toBe(tag(ownGet));
    expect(tag(staffRestricted)).not.toBe(tag(staffGet));
    // Reject the old FULL staff validator while row_version is still exactly 1.
    // A different version would not prove that the representation changed.
    const staleStaffKey=randomUUID();
    failure(await https('POST',`${sGet}/commands/cancel`,{reasonEntryId:fixture.cancelReasonEntryId},staffMutation(staleStaffKey,tag(staffGet))),412,'VERSION_MISMATCH');
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=$1',[staleStaffKey])).toBe(0);
    expect(accepted(await https('GET',sGet,undefined,staff()),200).bytes).toBe(staffRestricted.bytes);
    failure(await https('POST',`${pub}/request-session/phone-permissions`,{action:'REVOKED'},mutate(f,undefined,tag(ownGet))),412,'VERSION_MISMATCH');
    const withdraw=accepted(await https('POST',`${pub}/request-session/phone-permissions`,{action:'REVOKED'},mutate(f,undefined,tag(restricted))),200);
    expect(withdraw.data()).toEqual({applied:true,version:2});
    failure(await https('POST',`${sGet}/commands/cancel`,{reasonEntryId:fixture.cancelReasonEntryId},staffMutation(undefined,tag(staffGet))),412,'VERSION_MISMATCH');
    const latest=accepted(await https('GET',sGet,undefined,staff()),200);
    expect(accepted(await https('POST',`${sGet}/commands/cancel`,{reasonEntryId:fixture.cancelReasonEntryId},staffMutation(undefined,tag(latest))),200).data()).toEqual({applied:true,version:3});
    const regain=randomUUID();
    failure(await https('POST',`${pub}/form-session/consents`,{action:'GIVEN',documentId:fixture.consentDocumentId,
      documentVersionId:fixture.consentDocumentVersionId,evidenceRef:regain},mutate(f,regain)),409,'CONFLICT');
    accepted(await https('POST',`${pub}/form-session/revoke`,{},mutate(f)),400); // idempotency belongs only to named request commands
    accepted(await https('POST',`${pub}/form-session/revoke`,{},{...proof(f),'X-CSRF-Token':f.csrf}),200);
    const dead=accepted(await https('GET',fGet,undefined,proof(f)),401);
    expect(dead.headers['set-cookie']?.[0]?.startsWith(`__Host-fixlevelup_f_${f.sid}=;`)).toBe(true);
  },45000);

  it('accepts other-only repair, persists the exact no-call offer and requires explicit PHONE fallback', async () => {
    const f=await issue();
    const evidenceId=await given(f);
    const repair=`${pub}/repair-requests`;
    const body={contact,address:{...address,districtId:fixture.districtId},appliance:{categoryId:fixture.categoryId},
      fault:{otherDescription:'Synthetic other symptom sentinel'},urgency:'WITHIN_DAY',
      consent:{evidenceId,documentVersionId:fixture.consentDocumentVersionId,accepted:true},channelSelection:offers.ids};
    const key=randomUUID();
    failure(await https('POST',repair,{...body,fault:{}},mutate(f,key)),422,'SEMANTIC');
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=$1',[key])).toBe(0);
    const created=accepted(await https('POST',repair,body,mutate(f,key)),201);
    expect(created.data()['status']).toBe('WAITING_TELEGRAM_LINK');
    const { rows:[stamp] } = await db().db.query<{ instant: string }>(`SELECT
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS instant
      FROM foundation.requests WHERE public_number=$1`,[created.data()['publicNumber']]);
    if (!stamp) { throw new Error('Missing captured request'); }
    const timestamp = encodeURIComponent(stamp.instant);
    const included = await https('GET',`/requests?from=${timestamp}&status=WAITING_TELEGRAM_LINK&urgency=WITHIN_DAY&contactMode=CHANNEL&provider=TG`,undefined,staff());
    expect(accepted(included,200).data()['items']).toContainEqual(expect.objectContaining({publicNumber:created.data()['publicNumber']}));
    for (const filter of ['status=NEW','urgency=FLEXIBLE','contactMode=PHONE','provider=VK']) {
      expect(accepted(await https('GET',`/requests?from=${timestamp}&${filter}`,undefined,staff()),200).data()).toEqual({items:[],nextCursor:null});
    }
    expect(accepted(await https('GET',`/requests?to=${timestamp}&status=WAITING_TELEGRAM_LINK&urgency=WITHIN_DAY&provider=TG`,undefined,staff()),200)
      .data()['items']).not.toContainEqual(expect.objectContaining({publicNumber:created.data()['publicNumber']}));
    const fault=await db().db.query(`SELECT f.is_other,f.fault_id,f.fault_version_id FROM foundation.request_faults f
      JOIN foundation.requests q ON q.id=f.request_id AND q.current_appliance_revision_id=f.appliance_revision_id
      WHERE q.public_number=$1`,[created.data()['publicNumber']]);
    expect(fault.rows).toEqual([{is_other:true,fault_id:null,fault_version_id:null}]);
    await offers.setOfferEnabled(false);
    const exact=accepted(await https('POST',repair,body,mutate(f,key)),200);
    expect(exact.bytes).toBe(created.bytes);
    const other=await issue();
    failure(await https('POST',repair,{...body,consent:{...body.consent,evidenceId:await given(other)}},mutate(other)),409,'CHANNEL_OFFER_DISABLED');
    const get=accepted(await https('GET',`${pub}/request-session`,undefined,proof(f)),200);
    const follow=`${pub}/request-session/contact-mode`;
    failure(await https('POST',follow,{phonePermission:false},mutate(f,undefined,tag(get))),422,'SEMANTIC');
    const id=text((await db().db.query<{id:string}>(
      'SELECT id FROM foundation.requests WHERE public_number=$1',[created.data()['publicNumber']])).rows[0] ?? {},'id');
    const instance=testApp;
    if (!instance) { throw new Error('Missing isolated HTTPS composition'); }
    const switchBody={phonePermission:true};
    const etag=tag(get);

    // Negative storage-contract proof: unfinished units exist only in an isolated
    // runtime transaction, never in committed history. No triggers are bypassed.
    // Check both read predicates before forcing the exact deferred refusal.
    for (const shape of ['missing-preference','different-anchor','changed-preference','changed-contact','unbound-cancel'] as const) {
      const deniedKey=randomUUID();
      const client=await instance.filePool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const prior=await requestRow(client,id,true);
        if (!prior || prior.row_version !== 1) { throw new Error('Missing waiting synthetic request'); }
        expect(await requestEffectsHistoryComplete(client)).toBe(true);
        const cancel=shape === 'unbound-cancel';
        let preference=prior.current_preference_revision_id;
        if (!cancel && shape !== 'missing-preference') {
          preference=randomUUID();
          if (shape === 'changed-preference') {
            await writePreference(client,id,preference,2,'PHONE','Europe/Moscow','URGENT');
          } else { await clonePhonePreference(client,prior,preference); }
        }
        let contactRevision=prior.current_contact_revision_id;
        if (shape === 'changed-contact') {
          contactRevision=randomUUID();
          if (!managed) { throw new Error('Missing synthetic key slots'); }
          await writeContact(client,{ring:keyring,keySlots:managed.slots,environment:'p05-isolated'},id,contactRevision,2,'MESSENGER',contact);
        }
        const next=await updateRequestRow(client,prior,cancel ? 'CANCELLED' : 'CALLBACK_REQUIRED','REPAIR',{
          contact:contactRevision,address:prior.current_address_revision_id,
          appliance:prior.current_appliance_revision_id,preference,assessment:prior.current_assessment_id,
        });
        const eventId=randomUUID();
        await writeEffect(client,keyring,next,{actor:{kind:'F',id:shape === 'different-anchor' || cancel ? other.sid : f.sid},
          command:cancel ? 'CancelRequest' : 'ChooseCallback',key:deniedKey,target:id,match:etag,
          body:cancel ? {reasonEntryId:fixture.cancelReasonEntryId} : switchBody},eventId,randomUUID());
        if (!cancel) { await writePhone(client,next,eventId,'GIVEN',randomUUID()); }
        expect(await requestEffectsHistoryComplete(client),shape).toBe(false);
        await expect(checkedReceipt(client,next,eventId)).rejects.toMatchObject({code:'NOT_READY'});
        await expect(client.query('SET CONSTRAINTS ALL IMMEDIATE')).rejects.toMatchObject({
          code:'23514',message:cancel ? 'Incomplete form submit for a follow-up command' : 'Incomplete callback switch',
        });
      } finally {
        try { await client.query('ROLLBACK'); } finally { client.release(); }
      }
      expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=$1',[deniedKey])).toBe(0);
    }
    expect((await https('GET',`${pub}/request-session`,undefined,proof(f))).bytes).toBe(get.bytes);
    const switchHeaders=mutate(f,randomUUID(),etag);
    const chosen=accepted(await https('POST',follow,switchBody,switchHeaders),200);
    expect(chosen.data()).toEqual({...created.data(),status:'CALLBACK_REQUIRED',version:2});
    expect(accepted(await https('POST',follow,switchBody,switchHeaders),200).bytes).toBe(chosen.bytes);
    const exactSwitch=await db().db.query(`SELECT q.type,q.row_version,pr.revision,pr.contact_mode,
      e.actor_session_id,p.contact_revision_id=q.current_contact_revision_id AS contact_bound
      FROM foundation.requests q JOIN foundation.request_preference_revisions pr ON pr.id=q.current_preference_revision_id
      JOIN foundation.request_events e ON e.request_id=q.id AND e.resulting_version=q.row_version
      JOIN foundation.phone_permission_events p ON p.event_id=e.id AND p.action='GIVEN'
      WHERE q.id=$1`,[id]);
    expect(exactSwitch.rows).toEqual([{type:'REPAIR',row_version:2,revision:2,contact_mode:'PHONE',
      actor_session_id:f.sid,contact_bound:true}]);

    // Later valid preference and contact changes cannot make the immutable
    // switch incomplete or copy its permission to a new contact.
    const path=`/requests/${id}`;
    const staffView=async () => tag(accepted(await https('GET',path,undefined,staff()),200));
    accepted(await https('POST',`${path}/commands/start-review`,{},staffMutation(undefined,await staffView())),200);
    const changed=accepted(await https('POST',`${path}/commands/change-details`,{section:'PREFERENCE',urgency:'URGENT'},
      staffMutation(undefined,await staffView())),200);
    expect(changed.data()['version']).toBe(4);
    const contactId=text((await db().db.query<{id:string}>(
      'SELECT current_contact_revision_id AS id FROM foundation.requests WHERE id=$1',[id])).rows[0] ?? {},'id');
    const newContact={evidenceId:randomUUID(),contact:{...contact,name:'Synthetic replacement sentinel'}};
    const contactTag=await staffView();
    mintEvidence(newContact.evidenceId,'CONTACT_CHANGE',canonicalJson({requestId:id,contactRevisionId:contactId,
      permit:null,version:4,ifMatch:contactTag}),newContact);
    expect(accepted(await https('POST',`${path}/commands/change-contact`,newContact,
      staffMutation(undefined,contactTag)),200).data()['version']).toBe(5);
    const { rows:[current] }=await db().db.query<{ contact_id:string; inherited:boolean }>(`SELECT
      q.current_contact_revision_id AS contact_id,EXISTS (SELECT FROM foundation.phone_permission_events p
        WHERE p.request_id=q.id AND p.contact_revision_id=q.current_contact_revision_id AND p.action='GIVEN') AS inherited
      FROM foundation.requests q WHERE q.id=$1`,[id]);
    expect(current?.contact_id).not.toBe(contactId);
    expect(current?.inherited).toBe(false);
    expect(accepted(await https('POST',follow,switchBody,switchHeaders),200).bytes).toBe(chosen.bytes);
  },75000);

  it('manual repair requires separate staff evidence and confirms a purpose-bound comparison before READY', async () => {
    const source=(await db().db.query<{version:string}>('SELECT current_version_id AS version FROM foundation.reference_entries WHERE id=$1',[fixture.formSourceEntryId])).rows[0];
    if (!source) { throw new Error('Missing synthetic source'); }
    const key=randomUUID();
    const body=decodeP05ManualRequest({type:'REPAIR',sourceEntryId:fixture.formSourceEntryId,evidenceId:randomUUID(),contact:{...contact,
      mode:'PHONE',phonePermission:true,phoneEvidenceId:randomUUID()},address,appliance:{categoryId:fixture.categoryId},fault:{faultIds:[fixture.faultId]}});
    if (body.type !== 'REPAIR' || body.contact.mode !== 'PHONE') { throw new Error('Wrong test DTO'); }
    failure(await https('POST','/requests',body,staffMutation(key)),403,'FORBIDDEN');
    const target=canonicalJson({cityId:fixture.cityId,cityVersionId:fixture.cityVersionId,sourceVersionId:source.version,operation:'CreateRepair',key});
    for (const [id,purpose] of [[body.evidenceId,'MANUAL_INTAKE'],[body.contact.phoneEvidenceId,'PHONE_GIVE']] as const) {
      evidence.set(id,{id,purpose,staffId:db().admin.id,target,canonicalIntent:canonicalJson(body),procedureRevision:'fixture-v1',validUntil:new Date(Date.now()+300000)});
    }
    const created=accepted(await https('POST','/requests',body,staffMutation(key)),201);
    const id=text(created.data(),'id');
    const path=`/requests/${id}`;
    expect(accepted(await https('POST','/requests',body,staffMutation(key)),200).bytes).toEqual(created.bytes);
    // The manual wire operation shares one namespace across both business branches.
    const callback=decodeP05ManualRequest({type:'CALLBACK',sourceEntryId:fixture.formSourceEntryId,evidenceId:randomUUID(),
      contact:{...contact,mode:'PHONE',phonePermission:true,phoneEvidenceId:randomUUID()}});
    if (callback.type !== 'CALLBACK') { throw new Error('Wrong callback test DTO'); }
    const callbackTarget=canonicalJson({cityId:fixture.cityId,cityVersionId:fixture.cityVersionId,
      sourceVersionId:source.version,operation:'CreateCallback',key});
    mintEvidence(callback.evidenceId,'MANUAL_INTAKE',callbackTarget,callback);
    mintEvidence(callback.contact.phoneEvidenceId,'PHONE_GIVE',callbackTarget,callback);
    failure(await https('POST','/requests',callback,staffMutation(key)),409,'IDEMPOTENCY_KEY_REUSED');
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=$1',[key])).toBe(1);
    const init=accepted(await https('GET',path,undefined,staff()),200);
    failure(await https('POST',`${path}/commands/start-review`,{},staffMutation()),428,'PRECONDITION_REQUIRED');
    const reviewStarted=accepted(await https('POST',`${path}/commands/start-review`,{},staffMutation(undefined,tag(init))),200);
    expect(reviewStarted.data()['status']).toBe('MANAGER_REVIEW');
    const working=accepted(await https('GET',path,undefined,staff()),200);
    const snapshot=(await db().db.query<{id:string}>('SELECT current_address_revision_id AS id FROM foundation.requests WHERE id=$1',[id])).rows[0];
    if (!snapshot) { throw new Error('Missing address snapshot'); }
    const coverage=`${path}/commands/record-coverage`;
    const noProof={evidenceId:randomUUID(),outcome:'IN_ZONE',areaId:fixture.areaId};
    failure(await https('POST',coverage,noProof,staffMutation(undefined,tag(working))),403,'FORBIDDEN');
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_address_review_attempts WHERE request_id=$1',[id])).toBe(0);
    const mint=(candidate:unknown) => {
      const evidenceId=randomUUID();
      review.set(evidenceId,{evidenceId,issuer:'T',purpose:'COVERAGE_REVIEW',staffId:db().admin.id,requestId:id,
        addressRevisionId:snapshot.id,candidate,expiresAt:new Date(Date.now()+60000)});
      return {...noProof,evidenceId};
    };
    failure(await https('POST',coverage,mint({...address,building:'13'}),staffMutation(undefined,tag(working))),403,'FORBIDDEN');
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_address_review_attempts WHERE request_id=$1',[id])).toBe(1);
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_coverage_assessments WHERE request_id=$1',[id])).toBe(0);
    accepted(await https('POST',coverage,mint(address),staffMutation(undefined,tag(working))),200);
    const reviewed=accepted(await https('GET',path,undefined,staff()),200);
    const ready=accepted(await https('POST',`${path}/commands/ready-for-dispatch`,{},staffMutation(undefined,tag(reviewed))),200);
    expect(ready.data()['status']).toBe('WAITING_ASSIGNMENT');
    expect(await db().count(`SELECT count(*)::int n FROM foundation.outbox_events WHERE payload->>'requestId'=$1
      AND event_type='REQUEST_READY_FOR_ASSIGNMENT' AND status='PENDING' AND lease_owner IS NULL`,[id])).toBe(1);
  },45000);

  it('uses the saved policy pin across a current-package change and refuses a self-consistent but unpinned digest', async () => {
    const manual = await manualPrepared();
    manual.authorize();
    const writer = await launchWithPolicy(historical.id);
    let id: string;
    try {
      const acceptedInHistory = accepted(await https('POST','/requests',manual.body,staffMutation(manual.key),portOf(writer)),201);
      id = text(acceptedInHistory.data(),'id');
    } finally { await writer.app.close(); }
    const path = `/requests/${id}`;
    const etag = tag(accepted(await https('GET',path,undefined,staff()),200));
    const key = randomUUID();
    const wrongPins = new Map(supportedFixturePolicies());
    wrongPins.set(policyPairKey(historical.workflowVersion,historical.policyRevision),REQUEST_POLICY_METADATA_SHA256);
    const wrong = await launchWithPolicy(fixture.policyId,wrongPins);
    try {
      const card = accepted(await https('GET',`${path}/card`,undefined,staff(),portOf(wrong)),200);
      expect(card.data()).toMatchObject({id,version:1,canStartReview:false});
      failure(await https('POST',`${path}/commands/start-review`,{},staffMutation(key,etag),portOf(wrong)),503,'REQUEST_RULES_UNAVAILABLE');
    } finally { await wrong.app.close(); }
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=$1',[key])).toBe(0);
    expect(tag(accepted(await https('GET',path,undefined,staff()),200))).toBe(etag);
    const started = accepted(await https('POST',`${path}/commands/start-review`,{},staffMutation(key,etag)),200);
    expect(started.data()).toMatchObject({status:'MANAGER_REVIEW',version:2});
    expect((await db().db.query(`SELECT intake_policy_revision_id,workflow_package_id,row_version
      FROM foundation.requests WHERE id=$1`,[id])).rows).toEqual([{
      intake_policy_revision_id:historical.id,workflow_package_id:historical.id,row_version:2,
    }]);
  },35000);

  it('rolls back the entire manual intake when the first evidence expires while the second is rechecked', async () => {
    const manual=await manualPrepared();
    manual.authorize();
    const proof=evidence.get(manual.body.evidenceId);
    if (!proof) { throw new Error('Missing synthetic manual evidence'); }
    const { rows:[clock] }=await db().db.query<{ deadline:Date }>("SELECT clock_timestamp()+interval '4 seconds' AS deadline");
    if (!clock) { throw new Error('Missing PostgreSQL clock'); }
    evidence.set(proof.id,{...proof,validUntil:clock.deadline});
    let phoneProofs=0;
    let crossedDeadline=false;
    evidenceClockHooks.set(manual.phoneEvidenceId,async (client) => {
      if (++phoneProofs !== 2) { return; }
      // The second PHONE proof follows the final MANUAL proof, after the writes.
      // Wait to the exact first deadline using the same isolated database clock.
      await client.query(`SELECT pg_sleep(least(4.5,greatest(0,extract(epoch FROM
        ($1::timestamptz-clock_timestamp()))+0.025)))`,[clock.deadline]);
      const { rows:[gate] }=await client.query<{ expired:boolean }>(
        'SELECT clock_timestamp()>=$1::timestamptz AS expired',[clock.deadline]);
      crossedDeadline=gate?.expired === true;
    });
    try {
      failure(await https('POST','/requests',manual.body,staffMutation(manual.key)),403,'FORBIDDEN');
      expect(phoneProofs).toBe(2);
      expect(crossedDeadline).toBe(true);
      expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=$1',[manual.key])).toBe(0);
      expect(await db().count('SELECT count(*)::int n FROM foundation.request_staff_evidence WHERE id=ANY($1::uuid[])',
        [[proof.id,manual.phoneEvidenceId]])).toBe(0);
    } finally { evidenceClockHooks.delete(manual.phoneEvidenceId); }
    // The denied key and evidence were not consumed; a fresh valid proof can win.
    manual.authorize();
    const created=accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),201);
    expect(accepted(await https('POST','/requests',manual.body,staffMutation(manual.key)),200).bytes).toBe(created.bytes);
  },25000);

  it.each(['withdraw-first','ready-first'] as const)('serializes PHONE withdrawal and READY on the same PostgreSQL row: %s', async (order) => {
    const {id,path,snapshot,latest}=await readyCandidate();
    const staffProof={kind:'staff-web' as const,token:db().admin.token};
    const readyPath=`${path}/commands/ready-for-dispatch`;
    const withdrawPath=`${path}/commands/withdraw-phone`;
    const makeWithdrawal=(view: Reply) => {
      const etag=tag(view);
      const body={evidenceId:randomUUID()};
      const key=randomUUID();
      mintEvidence(body.evidenceId,'PHONE_WITHDRAW',canonicalJson({requestId:id,contactRevisionId:snapshot.contact_id,
        permit:snapshot.permit_id,version:view.data()['version'],ifMatch:etag}),body);
      return () => https('POST',withdrawPath,body,staffMutation(key,etag));
    };
    const ready=() => https('POST',readyPath,{},staffMutation(undefined,tag(latest)));
    const withdraw=makeWithdrawal(latest);
    const hold=await db().db.connect();
    let first: Promise<Reply> | undefined;
    let second: Promise<Reply> | undefined;
    let withdrawalReply: Reply | undefined;
    let repeatWithdrawal=withdraw;
    try {
      await hold.query('BEGIN');
      const handle=(await hold.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0];
      if (!handle) { throw new Error('Missing lock observer identity'); }
      await hold.query('SELECT id FROM foundation.requests WHERE id=$1 FOR UPDATE',[id]);
      first=(order === 'ready-first' ? ready : withdraw)();
      await waitForRequestLock(handle.pid,1);
      second=(order === 'ready-first' ? withdraw : ready)();
      await waitForRequestLock(handle.pid,2);
      await hold.query('ROLLBACK');
      const [winner,loser]=await Promise.all([first,second]);
      accepted(winner,200);
      failure(loser,412,'VERSION_MISMATCH');
      if (order === 'withdraw-first') { withdrawalReply=winner; }
    } finally {
      await hold.query('ROLLBACK').catch(() => undefined);
      hold.release();
      await Promise.allSettled([first,second]);
    }
    let current=accepted(await https('GET',path,undefined,staff()),200);
    const effectCount = () => db().count(`SELECT count(*)::int n FROM foundation.outbox_events
      WHERE payload->>'requestId'=$1 AND event_type='REQUEST_READY_FOR_ASSIGNMENT' AND lease_owner IS NULL`,[id]);
    const version=current.data()['version'];
    if (typeof version !== 'number' || !testApp) { throw new Error('Missing committed version'); }
    if (order === 'ready-first') {
      expect(current.data()['status']).toBe('WAITING_ASSIGNMENT');
      expect(await effectCount()).toBe(1);
      expect(await testApp.service.inspectPhoneEligibility(staffProof,id,version,snapshot.permit_id)).toBe(true);
      repeatWithdrawal=makeWithdrawal(current);
      withdrawalReply=closed(await repeatWithdrawal(),200,['applied','version']);
      expect(withdrawalReply.data()).toEqual({applied:true,version:version+1});
      current=accepted(await https('GET',path,undefined,staff()),200);
      expect(current.data()['status']).toBe('WAITING_ASSIGNMENT');
      expect(await effectCount()).toBe(1);
    } else {
      expect(current.data()['status']).toBe('MANAGER_REVIEW');
      failure(await https('POST',readyPath,{},staffMutation(undefined,tag(current))),409,'CONFLICT');
      expect(await effectCount()).toBe(0);
    }
    expect(await testApp.service.inspectPhoneEligibility(staffProof,id,version,snapshot.permit_id)).toBe(false);
    expect(await testApp.service.inspectPhoneEligibility(staffProof,id,Number(current.data()['version']),snapshot.permit_id)).toBe(false);
    const settled=await captureRequest(id);
    expect(withdrawalReply?.data()).toEqual({applied:true,version:current.data()['version']});
    expect(closed(await repeatWithdrawal(),200,['applied','version']).bytes).toBe(withdrawalReply?.bytes);
    closedFailure(await makeWithdrawal(latest)(),412,'VERSION_MISMATCH');
    closedFailure(await makeWithdrawal(current)(),409,'CONFLICT');
    expect(await captureRequest(id)).toEqual(settled);
    expect(await db().count(`SELECT count(*)::int n FROM foundation.phone_permission_events WHERE supersedes_given_id=$1 AND action='REVOKED'`,[snapshot.permit_id])).toBe(1);
  },45000);

  it('F core: ConvertCallback and section/contact effects', async () => {
    const view=async (path:string) => closed(await https('GET',path,undefined,staff()),200,staffViewKeys);
    const call=(path:string,command:string,body:unknown,etag:string,key=randomUUID()) =>
      https('POST',`${path}/commands/${command}`,body,staffMutation(key,etag));
    const details={address:{...address,districtId:fixture.districtId},appliance:{categoryId:fixture.categoryId},
      fault:{faultIds:[fixture.faultId],description:'F matrix secret appliance'}};
    const paths=[];
    for (const from of ['CALLBACK_REQUIRED','MANAGER_REVIEW'] as const) {
      const seed=await prepareCallback();
      const created=closed(await seed.send(),201,fReceiptKeys);
      const id=text((await db().db.query<{id:string}>('SELECT id FROM foundation.requests WHERE public_number=$1',
        [created.data()['publicNumber']])).rows[0] ?? {},'id');
      const path=`/requests/${id}`;
      if (from === 'MANAGER_REVIEW') {
        closed(await call(path,'start-review',{},tag(await view(path))),200,staffReceiptKeys);
      }
      const source=await view(path);
      const before=await captureRequest(id);
      expect(source.data()).toEqual({id,publicNumber:created.data()['publicNumber'],type:'CALLBACK',status:from,version:before.row.row_version});
      expect([before.row.current_address_revision_id,before.row.current_appliance_revision_id,before.row.current_assessment_id]).toEqual([null,null,null]);
      // A valid ADDRESS is written before the missing category is discovered; it too must roll back.
      const key=randomUUID();
      closedFailure(await call(path,'convert-callback',{...details,appliance:{categoryId:randomUUID()}},tag(source),key),409,'CONFLICT');
      closedFailure(await call(path,'change-details',{section:'ADDRESS',address:details.address},tag(source)),409,'CONFLICT');
      expect(await captureRequest(id)).toEqual(before);
      if (paths[0]) {
        closedFailure(await call(path,'convert-callback',details,tag(paths[0].source)),412,'VERSION_MISMATCH');
        closedFailure(await call(path,'convert-callback',details,tag(source),paths[0].key),409,'IDEMPOTENCY_KEY_REUSED');
        expect(await captureRequest(id)).toEqual(before);
        expect(await captureRequest(paths[0].id)).toEqual(paths[0].converted);
      }
      const receipt=closed(await call(path,'convert-callback',details,tag(source),key),200,staffReceiptKeys);
      const converted=await captureRequest(id);
      const r=converted.row;
      expect(receipt.data()).toEqual({id,publicNumber:r.public_number,status:'MANAGER_REVIEW',version:r.row_version});
      expect(r.current_preference_revision_id).not.toBe(before.row.current_preference_revision_id);
      for (const field of [r.current_address_revision_id,r.current_appliance_revision_id,r.current_preference_revision_id]) {
        expect(field).toEqual(expect.any(String));
      }
      const added=staffEffect(before,converted,key,'ConvertCallback',{type:'REPAIR',status:'MANAGER_REVIEW',
        current_address_revision_id:r.current_address_revision_id,current_appliance_revision_id:r.current_appliance_revision_id,
        current_preference_revision_id:r.current_preference_revision_id},['address','appliance','preference','fault','payload','payload']);
      expect(added('address')).toMatchObject({id:r.current_address_revision_id,revision:r.row_version,district_id:fixture.districtId});
      expect(added('appliance')).toMatchObject({id:r.current_appliance_revision_id,revision:r.row_version,category_id:fixture.categoryId});
      expect(added('preference')).toMatchObject({id:r.current_preference_revision_id,revision:r.row_version,contact_mode:'PHONE'});
      expect(added('fault')).toMatchObject({appliance_revision_id:r.current_appliance_revision_id,fault_id:fixture.faultId,is_other:false});
      closedFailure(await call(path,'convert-callback',details,tag(await view(path))),409,'CONFLICT');
      expect(closed(await call(path,'convert-callback',details,tag(source),key),200,staffReceiptKeys).bytes).toBe(receipt.bytes);
      expect(await captureRequest(id)).toEqual(converted);
      paths.push({id,path,source,key,receipt,converted});
    }
    const [a,b]=paths;
    if (!a || !b) { throw new Error('Missing two converted requests'); }
    const addressId=a.converted.row.current_address_revision_id;
    if (!addressId) { throw new Error('Missing conversion address'); }
    const assessment=randomUUID();
    review.set(assessment,{evidenceId:assessment,issuer:'T',purpose:'COVERAGE_REVIEW',staffId:db().admin.id,requestId:a.id,
      addressRevisionId:addressId,candidate:details.address,expiresAt:new Date(Date.now()+90000)});
    closed(await call(a.path,'record-coverage',{evidenceId:assessment,outcome:'IN_ZONE',areaId:fixture.areaId},tag(await view(a.path))),200,staffReceiptKeys);
    let before=await captureRequest(a.id);
    expect(before.row.current_assessment_id).toEqual(expect.any(String));
    const other=await captureRequest(b.id);
    const sections=[
      {section:'APPLIANCE',body:{section:'APPLIANCE',appliance:details.appliance,fault:{otherDescription:'F matrix secret replacement'}},
        pointer:'current_appliance_revision_id',kinds:['appliance','fault','payload']},
      {section:'PREFERENCE',body:{section:'PREFERENCE',urgency:'URGENT'},pointer:'current_preference_revision_id',kinds:['preference']},
      {section:'ADDRESS',body:{section:'ADDRESS',address:{...details.address,building:'32'}},
        pointer:'current_address_revision_id',kinds:['address','payload']},
    ] as const;
    for (const {section,body,pointer,kinds} of sections) {
      const source=tag(await view(a.path));
      const otherTag=tag(await view(b.path));
      const key=randomUUID();
      closedFailure(await call(a.path,'change-details',{...body,contact},source,key),400,'MALFORMED');
      if (section === 'ADDRESS') {
        closedFailure(await call(a.path,'change-details',{section,address:{...details.address,districtId:randomUUID()}},source,key),404,'NOT_FOUND');
      }
      closedFailure(await call(a.path,'change-details',body,otherTag,key),412,'VERSION_MISMATCH');
      expect(await captureRequest(a.id)).toEqual(before);
      const receipt=closed(await call(a.path,'change-details',body,source,key),200,staffReceiptKeys);
      const after=await captureRequest(a.id);
      const r=after.row;
      expect(r[pointer]).toEqual(expect.any(String));
      expect(r[pointer]).not.toBe(before.row[pointer]);
      const added=staffEffect(before,after,key,'ChangeDetails',{[pointer]:r[pointer],
        ...(section === 'ADDRESS' ? {current_assessment_id:null} : {})},kinds);
      expect(added(section.toLowerCase())).toMatchObject({id:r[pointer],revision:r.row_version});
      if (section === 'APPLIANCE') { expect(added('fault')).toMatchObject({appliance_revision_id:r[pointer],is_other:true,fault_id:null}); }
      if (section === 'PREFERENCE') { expect(added('preference')).toMatchObject({urgency:'URGENT',contact_mode:'PHONE'}); }
      expect(closed(await call(a.path,'change-details',body,source,key),200,staffReceiptKeys).bytes).toBe(receipt.bytes);
      closedFailure(await call(b.path,'change-details',body,otherTag,key),409,'IDEMPOTENCY_KEY_REUSED');
      expect(await captureRequest(a.id)).toEqual(after);
      expect(await captureRequest(b.id)).toEqual(other);
      before=after;
    }
    const source=tag(await view(a.path));
    const otherTag=tag(await view(b.path));
    const key=randomUUID();
    const body={evidenceId:randomUUID(),contact:{...contact,name:'F matrix secret new contact'}};
    const evidenceTarget=canonicalJson({requestId:a.id,contactRevisionId:before.row.current_contact_revision_id,
      permit:null,version:before.row.row_version,ifMatch:source});
    mintEvidence(body.evidenceId,'CONTACT_CHANGE',evidenceTarget,body);
    closedFailure(await call(b.path,'change-contact',body,otherTag,key),403,'FORBIDDEN'); // valid declaration on wrong target
    closedFailure(await call(a.path,'change-contact',{...body,contact:{...body.contact,phonePermission:true}},source,key),400,'MALFORMED');
    let evidenceChecks=0;
    // Force the trusted declaration to disappear only after the contact/effect writes.
    evidenceClockHooks.set(body.evidenceId,async () => {
      if (++evidenceChecks === 2) { evidence.delete(body.evidenceId); }
      await Promise.resolve();
    });
    try {
      closedFailure(await call(a.path,'change-contact',body,source,key),403,'FORBIDDEN');
      expect(evidenceChecks).toBe(2);
      expect(await captureRequest(a.id)).toEqual(before);
      expect(await captureRequest(b.id)).toEqual(other);
    } finally { evidenceClockHooks.delete(body.evidenceId); }
    mintEvidence(body.evidenceId,'CONTACT_CHANGE',evidenceTarget,body);
    const receipt=closed(await call(a.path,'change-contact',body,source,key),200,staffReceiptKeys);
    const after=await captureRequest(a.id);
    const currentContact=after.row.current_contact_revision_id;
    expect(currentContact).toEqual(expect.any(String));
    expect(currentContact).not.toBe(before.row.current_contact_revision_id);
    const added=staffEffect(before,after,key,'ChangeContact',{current_contact_revision_id:currentContact},['contact','payload','staffEvidence']);
    expect(added('contact')).toMatchObject({id:currentContact,mode:'PHONE',revision:after.row.row_version});
    expect(added('staffEvidence')).toMatchObject({id:body.evidenceId,request_id:a.id,purpose:'CONTACT_CHANGE',staff_id:db().admin.id});
    expect(closed(await call(a.path,'change-contact',body,source,key),200,staffReceiptKeys).bytes).toBe(receipt.bytes);
    closedFailure(await call(b.path,'change-contact',body,otherTag,key),409,'IDEMPOTENCY_KEY_REUSED');
    expect(await captureRequest(a.id)).toEqual(after);
    expect(await captureRequest(b.id)).toEqual(other);
  },90000);

  it('conceals a fresh manual target before decoding an unauthorized CITY actor’s body', async () => {
    // P05 grants are intentionally not delegable through the staff HTTP API.
    // Create this isolated matrix actor as a DB fixture instead of weakening the
    // production requireDelegable policy just to obtain a synthetic MANAGER.
    const managerId = randomUUID();
    const managerRoleId = await db().systemRole('MANAGER');
    const provision = await db().db.connect();
    try {
      await provision.query('BEGIN');
      await lockAccessPolicy(provision,'write');
      // Staff + current system role must be committed atomically: the deferred
      // rbac_staff_current constraint validates the complete employee at COMMIT.
      await provision.query("INSERT INTO foundation.staff(id,role,employment_state,auth_version) VALUES ($1,'MANAGER','ACTIVE',0)",
        [managerId]);
      await provision.query('INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id) VALUES ($1,$2,$3)',
        [randomUUID(),managerId,managerRoleId]);
      const permissions = ['requests.read','requests.create'];
      // Earlier matrix scenarios can already have seeded these MANAGER grants.
      await provision.query(`INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type)
        SELECT $1,p,'CITY' FROM unnest($2::text[]) p
        ON CONFLICT (role_id,permission_code) DO NOTHING`, [managerRoleId,permissions]);
      const cityGrants = await provision.query(`SELECT permission_code FROM foundation.role_permissions
        WHERE role_id=$1 AND permission_code=ANY($2::text[]) AND scope_type='CITY' AND enabled`,
        [managerRoleId,permissions]);
      expect(cityGrants.rowCount).toBe(permissions.length);
      await provision.query('COMMIT');
    } catch (error) {
      await provision.query('ROLLBACK');
      throw error;
    } finally { provision.release(); }
    const managerCredentials = await db().credentials(managerId);
    const manager = await db().login(managerId,managerCredentials.login,managerCredentials.password);
    const mutateAsManager = (key: string) => ({ Cookie:manager.cookie, 'Idempotency-Key':key,
      'X-CSRF-Token':createHmac('sha256',staffCsrf).update('web-auth-csrf\0').update(manager.token).digest('base64url') });
    const manual = await manualPrepared();
    const other = randomUUID();
    failure(await https('POST','/requests',manual.body,mutateAsManager(manual.key)),404,'NOT_FOUND');
    // If the decoder ran first, this malformed object would reveal a 400/422.
    failure(await https('POST','/requests',{ type:'REPAIR', contact },mutateAsManager(other)),404,'NOT_FOUND');
    expect(await db().count('SELECT count(*)::int n FROM foundation.request_events WHERE idempotency_key=ANY($1::uuid[])',
      [[manual.key,other]])).toBe(0);
  },45000);

  it('F matrix: exact staff read/action and CITY boundaries', async () => {
    const lab=db();
    const policy=async (apply:(client:import('pg').PoolClient)=>Promise<void>) => {
      const client=await lab.db.connect();
      try {
        await client.query('BEGIN');
        await lockAccessPolicy(client,'write');
        await apply(client);
        await client.query('COMMIT');
      } finally { try { await client.query('ROLLBACK'); } finally { client.release(); } }
    };
    const makeStaff=async (channel:'MANAGER'|'ADMIN',roleId:string) => {
      const id=randomUUID();
      const login=randomBytes(24).toString('hex');
      const password=randomBytes(24).toString('hex');
      const passwordHash=await hashPassword(password);
      await policy(async client => {
        await client.query(`INSERT INTO foundation.staff (id,role,employment_state,auth_version) VALUES ($1,$2,'ACTIVE',0)`,[id,channel]);
        await client.query('INSERT INTO foundation.staff_web_credentials(staff_id,login,password_hash) VALUES ($1,$2,$3)',[id,login,passwordHash]);
        await client.query('INSERT INTO foundation.staff_role_assignments (id,staff_id,role_id) VALUES ($1,$2,$3)',[randomUUID(),id,roleId]);
      });
      return await lab.login(id,login,password);
    };
    const updateAdmin=async (mode:'GLOBAL'|'CITY'|'MIXED') => {
      await policy(async client => {
        // Reprovision only this fixture's ADMIN rows under RBAC X. The grant guard
        // correctly disallows changing an existing request grant's identity.
        const old=await client.query('DELETE FROM foundation.role_permissions WHERE role_id=$1 AND permission_code=ANY($2::text[])',
          [adminRole,HISTORICAL_P05_CAPABILITIES]);
        expect(old.rowCount).toBe(HISTORICAL_P05_CAPABILITIES.length);
        const seeded=await client.query(`INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type)
          SELECT $1,c,CASE WHEN $2='MIXED' THEN CASE WHEN c='requests.read' THEN 'GLOBAL' ELSE 'CITY' END ELSE $2 END
          FROM unnest($3::text[]) c`,[adminRole,mode,HISTORICAL_P05_CAPABILITIES]);
        expect(seeded.rowCount).toBe(HISTORICAL_P05_CAPABILITIES.length);
      });
    };
    const assignCity=async (staffId:string,cityId:string) => {
      const id=randomUUID();
      await policy(async client => { await client.query(`INSERT INTO foundation.staff_admin_city_assignments(id,staff_id,city_id,granted_by)
        VALUES ($1,$2,$3,$4)`,[id,staffId,cityId,lab.admin.id]); });
      return id;
    };
    const revokeCity=async (id:string) => {
      await policy(async client => { await client.query(`UPDATE foundation.staff_admin_city_assignments
        SET revoked_at=clock_timestamp(),revoked_by=$2 WHERE id=$1`,[id,lab.admin.id]); });
    };
    const managerRole=await lab.systemRole('MANAGER');
    const adminRole=await lab.systemRole('ADMIN');
    const otherCity=randomUUID();
    const roles=[randomUUID(),randomUUID(),randomUUID()];
    const [full,readOnly,actionOnly]=roles;
    if (!full || !readOnly || !actionOnly) { throw new Error('Missing matrix roles'); }
    await policy(async client => {
      // A second administrative CITY assignment is real; a DRAFT city leaves SINGLE_CITY intake unchanged.
      await acquireCompanySettingsLock(client);
      await client.query('INSERT INTO foundation.service_cities(id,code) VALUES ($1,$2)',[otherCity,`p05-other-${otherCity.slice(0,8)}`]);
      await client.query(`INSERT INTO foundation.role_permissions (role_id,permission_code,scope_type)
        SELECT $1,c,'CITY' FROM unnest($2::text[]) c ON CONFLICT (role_id,permission_code) DO NOTHING`,[managerRole,HISTORICAL_P05_CAPABILITIES]);
      for (const [roleId,codes] of [[full,HISTORICAL_P05_CAPABILITIES],[readOnly,['requests.read']],
        [actionOnly,HISTORICAL_P05_CAPABILITIES.filter(code=>code !== 'requests.read')]] as const) {
        await client.query('INSERT INTO foundation.roles (id,code,name) VALUES ($1,$2,$3)',[roleId,`CUSTOM_F_${roleId.slice(0,8).toUpperCase()}`,'Synthetic P05 HTTP role']);
        await client.query(`INSERT INTO foundation.role_permissions (role_id,permission_code,scope_type)
          SELECT $1,c,'CITY' FROM unnest($2::text[]) c`,[roleId,codes]);
      }
    });
    const administrator=await makeStaff('ADMIN',adminRole);
    const manager=await makeStaff('MANAGER',managerRole);
    const custom=await makeStaff('MANAGER',full);
    const reader=await makeStaff('MANAGER',readOnly);
    const actorOnly=await makeStaff('MANAGER',actionOnly);
    await assignCity(reader.id,fixture.cityId);
    await assignCity(actorOnly.id,fixture.cityId);
    // Provision authentic persisted TG-channel sessions with the same hashed-token
    // shape as the issuer. The denial under test starts at the P05 HTTPS boundary.
    const mintTelegram=async (staffId:string,userId:number) => {
      const token=randomBytes(32).toString('base64url');
      const link=randomUUID();
      await policy(async client => {
        await client.query(`INSERT INTO foundation.staff_telegram_links(id,staff_id,telegram_user_id) VALUES ($1,$2,$3)`,[link,staffId,userId]);
        const issued=await client.query(`INSERT INTO foundation.web_sessions(id,staff_id,token_hash,auth_version,created_at,
          idle_expires_at,absolute_expires_at,channel,initdata_digest,initdata_exchanged_at,telegram_link_id)
          SELECT $1,s.id,$2,s.auth_version,clock_timestamp(),clock_timestamp()+interval '10 minutes',clock_timestamp()+interval '1 hour',
          'STAFF_TELEGRAM',$3,clock_timestamp(),$4 FROM foundation.staff s WHERE s.id=$5`,
        [randomUUID(),createHash('sha256').update(token).digest('hex'),randomBytes(32).toString('hex'),link,staffId]);
        expect(issued.rowCount).toBe(1);
      });
      return token;
    };
    const tech=await mintTelegram(await lab.createStaff('TECHNICIAN'),700950001);
    const managerTg=await mintTelegram(manager.id,700950002);
    const mutant=(actor:{cookie:string;token:string},key:string,etag?:string) => ({Cookie:actor.cookie,'Idempotency-Key':key,
      'X-CSRF-Token':createHmac('sha256',staffCsrf).update('web-auth-csrf\0').update(actor.token).digest('base64url'),
      ...(etag === undefined ? {} : {'If-Match':etag})});
    const seed=async () => {
      const f=await prepareCallback();
      const reply=closed(await f.send(),201,fReceiptKeys);
      const id=text((await lab.db.query<{id:string}>('SELECT id FROM foundation.requests WHERE public_number=$1',[reply.data()['publicNumber']])).rows[0] ?? {},'id');
      return {id,path:`/requests/${id}`,f};
    };
    const target=await seed();
    const missing=`/requests/${randomUUID()}`;
    const get=(path:string,headers:Record<string,string>) => https('GET',path,undefined,headers);
    const view=closed(await get(target.path,staff()),200,staffViewKeys);
    const etag=tag(view);
    const initial=await captureRequest(target.id);
    const ops=[['start-review',{}],['convert-callback',{}],['change-details',{}],['record-coverage',{}],['change-contact',{}],
      ['ready-for-dispatch',{}],['withdraw-phone',{}],['cancel',{}]] as const;
    const deniedProofs: Record<string,string>[]=[{},{Cookie:target.f.form.cookie},{Authorization:`Bearer ${tech}`},
      {Authorization:`Bearer ${managerTg}`},{Cookie:`__Host-fixlevelup_session=${tech}`},{Cookie:`__Host-fixlevelup_session=${managerTg}`}];
    for (const [i,headers] of deniedProofs.entries()) {
      closedFailure(await get(target.path,{...headers,'If-None-Match':etag}),401,'UNAUTHORIZED');
      const writeHeaders=i >= 4 ? mutant({cookie:headers['Cookie'] ?? '',token:i === 4 ? tech : managerTg},randomUUID(),etag)
        : {...headers,'If-Match':etag,'Idempotency-Key':randomUUID()};
      closedFailure(await https('POST',`${target.path}/commands/start-review`,{},writeHeaders),401,'UNAUTHORIZED');
    }
    closedFailure(await get(target.path,{...proof(target.f.form),'If-None-Match':etag}),400,'MALFORMED');
    const denied=new Map([[reader,200],[actorOnly,403]]);
    for (const [actor,readStatus] of denied) {
      const result=await get(target.path,{Cookie:actor.cookie});
      if (readStatus === 200) { expect(closed(result,200,staffViewKeys).bytes).toBe(view.bytes); }
      else { closedFailure(result,403,'FORBIDDEN'); }
      for (const [op,body] of ops) {
        closedFailure(await https('POST',`${target.path}/commands/${op}`,body,mutant(actor,randomUUID(),etag)),403,'FORBIDDEN');
      }
      closedFailure(await https('POST','/requests',{contact},mutant(actor,randomUUID())),403,'FORBIDDEN');
    }
    expect(await captureRequest(target.id)).toEqual(initial);
    for (const actor of [manager,custom]) {
      const wrong=await assignCity(actor.id,otherCity);
      const headers={Cookie:actor.cookie,'If-None-Match':etag};
      const conceal=async () => {
        for (const path of [target.path,missing]) {
          closedFailure(await get(path,headers),404,'NOT_FOUND');
          closedFailure(await https('POST',`${path}/commands/start-review`,{},mutant(actor,randomUUID(),etag)),404,'NOT_FOUND');
        }
        closedFailure(await https('POST','/requests',{contact},mutant(actor,randomUUID())),404,'NOT_FOUND');
      };
      await conceal(); // A different CITY is not a permission for the target.
      await revokeCity(wrong);
      await conceal(); // No active CITY is not a GLOBAL fallback.
      const matching=await assignCity(actor.id,fixture.cityId);
      const own=await seed();
      const read=closed(await get(own.path,{Cookie:actor.cookie}),200,staffViewKeys);
      expect(closed(await get(target.path,{Cookie:actor.cookie}),200,staffViewKeys).bytes).toBe(view.bytes);
      const before=await captureRequest(own.id);
      const key=randomUUID();
      const apply=() => https('POST',`${own.path}/commands/start-review`,{},mutant(actor,key,tag(read)));
      closed(await apply(),200,staffReceiptKeys);
      const after=await captureRequest(own.id);
      staffEffect(before,after,key,'StartReview',{status:'MANAGER_REVIEW'},[],actor.id);
      await revokeCity(matching);
      closedFailure(await apply(),404,'NOT_FOUND'); // Existing receipt is not a grant.
      expect(await captureRequest(own.id)).toEqual(after);
    }
    try {
      expect(closed(await get(target.path,{Cookie:administrator.cookie}),200,staffViewKeys).bytes).toBe(view.bytes);
      await updateAdmin('MIXED'); // GLOBAL read cannot confer the missing CITY-scoped action.
      expect(closed(await get(target.path,{Cookie:administrator.cookie}),200,staffViewKeys).bytes).toBe(view.bytes);
      const key=randomUUID();
      const apply=() => https('POST',`${target.path}/commands/start-review`,{},mutant(administrator,key,etag));
      closedFailure(await apply(),404,'NOT_FOUND');
      await updateAdmin('CITY');
      closedFailure(await get(target.path,{Cookie:administrator.cookie,'If-None-Match':etag}),404,'NOT_FOUND');
      const matching=await assignCity(administrator.id,fixture.cityId);
      expect(closed(await get(target.path,{Cookie:administrator.cookie}),200,staffViewKeys).bytes).toBe(view.bytes);
      closed(await apply(),200,staffReceiptKeys);
      const after=await captureRequest(target.id);
      staffEffect(initial,after,key,'StartReview',{status:'MANAGER_REVIEW'},[],administrator.id);
      await revokeCity(matching);
      closedFailure(await apply(),404,'NOT_FOUND');
      expect(await captureRequest(target.id)).toEqual(after);
    } finally { await updateAdmin('GLOBAL'); }
  },90000);

  // One normative inventory, split into bounded HTTPS cases. Vitest's per-case cap
  // would truncate a single walk. Each witness and role slice asserts its own oracle-
  // derived count; the expected totals below must sum to the whole matrix.
  const sliceCells=(index:number) => witnesses.slice(index*3,index*3+3).reduce((sum,w)=>sum+8+(w.origin==='F' ? 3 : 0),0);
  const phases=[
    ['witnesses-0','F normative HTTPS matrix: lawful states 1/6',sliceCells(0),300000],
    ['witnesses-1','F normative HTTPS matrix: lawful states 2/6',sliceCells(1),300000],
    ['witnesses-2','F normative HTTPS matrix: lawful states 3/6',sliceCells(2),300000],
    ['witnesses-3','F normative HTTPS matrix: lawful states 4/6',sliceCells(3),300000],
    ['witnesses-4','F normative HTTPS matrix: lawful states 5/6',sliceCells(4),300000],
    ['witnesses-5','F normative HTTPS matrix: lawful states 6/6',sliceCells(5),300000],
    ['roles-admin-global','F normative HTTPS matrix: SYSTEM ADMIN GLOBAL role',5,300000],
    ['roles-admin-city','F normative HTTPS matrix: SYSTEM ADMIN CITY role',13,300000],
    ['roles-manager-city','F normative HTTPS matrix: SYSTEM MANAGER CITY role',13,300000],
    ['roles-custom-city','F normative HTTPS matrix: CUSTOM CITY role',13,300000],
    ['forms-f','F normative HTTPS matrix: original F creation forms',4,300000],
    ['denials','F normative HTTPS matrix: scope, proof and unmapped-route denials',3*19+8+19+4*10+8+noP05CommandRoutes.length+2,300000],
    ['city-admin-0','CITY-RBAC × state × command: SYSTEM ADMIN CITY states 1/3',6*8,900000],
    ['city-admin-1','CITY-RBAC × state × command: SYSTEM ADMIN CITY states 2/3',6*8,900000],
    ['city-admin-2','CITY-RBAC × state × command: SYSTEM ADMIN CITY states 3/3',6*8,900000],
    ['city-manager-0','CITY-RBAC × state × command: SYSTEM MANAGER CITY states 1/3',6*8,900000],
    ['city-manager-1','CITY-RBAC × state × command: SYSTEM MANAGER CITY states 2/3',6*8,900000],
    ['city-manager-2','CITY-RBAC × state × command: SYSTEM MANAGER CITY states 3/3',6*8,900000],
    ['city-custom-0','CITY-RBAC × state × command: CUSTOM CITY states 1/3',6*8,900000],
    ['city-custom-1','CITY-RBAC × state × command: CUSTOM CITY states 2/3',6*8,900000],
    ['city-custom-2','CITY-RBAC × state × command: CUSTOM CITY states 3/3',6*8,900000],
  ] as const;
  it('F normative HTTPS matrix inventory: phases cover every oracle cell exactly once', () => {
    expect(witnesses).toHaveLength(18);
    const witnessPhases=phases.filter(([phase])=>phase.startsWith('witnesses-'));
    expect(witnessPhases.map(([phase])=>phase)).toEqual([
      'witnesses-0','witnesses-1','witnesses-2','witnesses-3','witnesses-4','witnesses-5',
    ]);
    expect(witnessPhases.reduce((sum,[, ,cells])=>sum+cells,0)).toBe(18*8+9*3);
    const rolePhases=phases.filter(([phase])=>phase.startsWith('roles-'));
    expect(rolePhases.map(([phase])=>phase)).toEqual([
      'roles-admin-global','roles-admin-city','roles-manager-city','roles-custom-city',
    ]);
    expect(rolePhases.reduce((sum,[, ,cells])=>sum+cells,0)).toBe(5+13*3);
    const fFormsPhase=phases.find(([phase])=>phase==='forms-f');
    expect(fFormsPhase?.[2]).toBe(4);
    expect(rolePhases.reduce((sum,[, ,cells])=>sum+cells,0)+(fFormsPhase?.[2] ?? 0)).toBe(48);
    const cityPhases=phases.filter(([phase])=>phase.startsWith('city-'));
    expect(cityPhases.map(([phase])=>phase)).toEqual([
      'city-admin-0','city-admin-1','city-admin-2',
      'city-manager-0','city-manager-1','city-manager-2',
      'city-custom-0','city-custom-1','city-custom-2',
    ]);
    expect(cityPhases.reduce((sum,[, ,cells])=>sum+cells,0)).toBe(432);
    expect(new Set(cityPhases.map(([phase])=>phase)).size).toBe(9);
    expect([0,1,2,3,4,5].reduce((sum,index)=>sum+sliceCells(index),0)).toBe(18*8+9*3);
  });
  for (const [phase,name,expected,budget] of phases) {
    it(name, async () => {
      const began=performance.now();
      const progress=(label:string,checks:number) => {
        process.stdout.write(`[P05 HTTPS matrix/${phase}] ${label} checks=${String(checks)} elapsedMs=${String(Math.round(performance.now()-began))}\n`);
      };
      const requireTime=() => {
        if (performance.now()-began >= budget-25000) { throw new Error('P05 HTTPS matrix work deadline reached'); }
      };
      progress('setup',0);
      // Each phase owns three separate provider schemas inside the same
      // disposable test database. The database is the lifecycle boundary:
      // schemas are never dropped while other phases/clients may still use them.
      // Reusing the fixed mxtg/mxvk/mxmax names made the second phase collide
      // with the first even though each RequestOfferFixture instance is new.
      const phaseTag=phase.replace(/[^a-z0-9]/gi,'').toLowerCase();
      if (!/^[a-z0-9]{1,32}$/.test(phaseTag)) { throw new Error('Invalid P05 matrix phase schema tag'); }
      const tg=await RequestOfferFixture.attach(db(),{provider:'TG',schema:`p05_offer_fixture_${phaseTag}tg`});
      const vk=await RequestOfferFixture.attach(db(),{provider:'VK',schema:`p05_offer_fixture_${phaseTag}vk`});
      const max=await RequestOfferFixture.attach(db(),{provider:'MAX',schema:`p05_offer_fixture_${phaseTag}max`});
      // Each provider uses the fixture's real same-connection admission. They
      // share the same PG offer fence; the preliminary lock is provider-independent.
      const byProvider={TG:tg,VK:vk,MAX:max};
      const matrix=await launchWithPolicy(fixture.policyId,undefined,900000,{
        lock: client=>tg.lock(client),validateNewOffer:(client,choice)=>byProvider[choice.provider].validateNewOffer(client,choice),
      });
      try {
        const matrixPort=portOf(matrix);
        const executed=await proveHttpMatrix({lab:db(),fixture,staffCsrf,phase,offerIds:{TG:tg.ids,VK:vk.ids,MAX:max.ids},contact,address,
          send:(method,path,body,headers)=>{requireTime(); return https(method,path,body,headers,matrixPort);},
          issue:()=>{requireTime(); return issue(matrixPort);},given:form=>{requireTime(); return given(form,matrixPort);},
          capture:id=>captureRequest(id,true),progress,
          setStaff:proof=>{evidence.set(proof.id,proof);},setReview:proof=>{review.set(proof.evidenceId,proof);},
        });
        // The declared inventory is asserted per case, so no cell can silently vanish.
        expect(executed,`${phase} normative cells`).toBe(expected);
      } finally { await matrix.app.close(); }
    },budget);
  }

  it('F privacy: exact live authority and evidence gate the address SELECT behind a committed audit', async () => {
    const lab=db();
    const manual=await manualPrepared();
    manual.authorize();
    const created=closed(await https('POST','/requests',manual.body,staffMutation(manual.key)),201,staffReceiptKeys);
    const id=text(created.data(),'id');
    const path=`/requests/${id}`;
    const currentTag=async () => tag(closed(await https('GET',path,undefined,staff()),200,staffViewKeys));
    closed(await https('POST',`${path}/commands/start-review`,{},staffMutation(undefined,await currentTag())),200,staffReceiptKeys);
    const oldAddress=(await captureRequest(id)).row.current_address_revision_id;
    // Preserve the candidate while replacing its revision: an old, genuine
    // revision of this same request is not sufficient evidence for comparison.
    closed(await https('POST',`${path}/commands/change-details`,{section:'ADDRESS',address},
      staffMutation(undefined,await currentTag())),200,staffReceiptKeys);
    const etag=await currentTag();
    const before=await captureRequest(id);
    expect(before.row).toMatchObject({type:'REPAIR',status:'MANAGER_REVIEW',current_assessment_id:null});
    const addressId=before.row.current_address_revision_id;
    if (!oldAddress || !addressId || oldAddress === addressId) { throw new Error('Missing distinct address revisions'); }
    const current=before.history.find(({kind,value})=>kind === 'address' && value['id'] === addressId);
    const cellId=text(current?.value ?? {},'payload_cell_id');
    const staffId=lab.admin.id;
    const expiresAt=(await lab.db.query<{deadline:Date}>("SELECT clock_timestamp()+interval '5 minutes' AS deadline")).rows[0]?.deadline;
    if (!expiresAt) { throw new Error('Missing PostgreSQL evidence deadline'); }
    const exact={issuer:'T',purpose:'COVERAGE_REVIEW',staffId,requestId:id,addressRevisionId:addressId,candidate:address,expiresAt} as const;
    const attempts=async () => (await lab.db.query<Record<string,unknown>>(
      'SELECT * FROM foundation.request_address_review_attempts WHERE request_id=$1',[id])).rows;
    expect(await attempts()).toEqual([]);

    const original=Object.getOwnPropertyDescriptor(Client.prototype,'query')?.value as Client['query'] | undefined;
    if (!original) { throw new Error('Missing real PG query method'); }
    const compare=async (patch: Partial<CoverageReviewEvidence>, headers: Record<string,string>) => {
      const evidenceId=randomUUID();
      review.set(evidenceId,{...exact,...patch,evidenceId});
      const trace: string[]=[];
      const reads: {params: unknown; committed: Record<string,unknown>[]; rowCount: unknown; kind: unknown;
        hasCiphertext: boolean; separate: boolean}[]=[];
      const auditBackends=new WeakSet<Client>();
      // Only the two admitted runtime pools in this DB, during this single HTTPS
      // command. Owner snapshots and the independent visibility check do not enter
      // the trace. The driver still executes every observed statement unchanged.
      Client.prototype.query=function(this:Client,...args:unknown[]) {
        const delegate=():unknown => Reflect.apply(original,this,args);
        const application=(this as Client & {connectionParameters:{application_name?:string}}).connectionParameters.application_name;
        if (this.database !== lab.database || this.user !== 'fixlevelup_runtime'
          || (application !== 'fixlevelup-intake-isolated' && application !== 'fixlevelup-intake-audit-isolated')) { return delegate(); }
        const [input,values]=args;
        const config=typeof input === 'object' && input !== null ? record(input) : {};
        const sql=typeof input === 'string' ? input : config['text'];
        if (typeof sql !== 'string') { return delegate(); }
        const normalized=sql.trim().replace(/\s+/g,' ');
        if (/^INSERT INTO foundation\.request_address_review_attempts\s*\(/i.test(normalized)) {
          auditBackends.add(this);
          trace.push('audit INSERT');
        }
        if (auditBackends.has(this) && normalized === 'COMMIT') {
          return Promise.resolve(delegate()).then((result:unknown) => {
            trace.push(`audit ${text(record(result),'command')}`);
            return result;
          });
        }
        // A readiness/catalog query naming the relation does not read a cell.
        if (/\b(?:FROM|JOIN)\s+foundation\.request_payload_cells\b/i.test(normalized)) {
          trace.push('custody SELECT');
          return (async () => {
            // A separate owner connection sees the exact row before sending
            // the SELECT to PG, not merely before returning its result.
            const committed=await attempts();
            const result:unknown=await delegate();
            const rowset=record(result);
            const rows:unknown=rowset['rows'];
            const cell=Array.isArray(rows) && rows.length === 1 ? record(rows[0]) : {};
            const ciphertext=cell['ciphertext'];
            reads.push({params:values ?? config['values'],committed,rowCount:rowset['rowCount'],kind:cell['kind'],
              hasCiphertext:Buffer.isBuffer(ciphertext) && ciphertext.length > 0,
              separate:application === 'fixlevelup-intake-isolated' && !auditBackends.has(this)});
            return result;
          })();
        }
        return delegate();
      } as typeof original;
      try {
        const reply=await https('POST',`${path}/commands/record-coverage`,{evidenceId,outcome:'IN_ZONE',areaId:fixture.areaId},headers);
        return {reply,evidenceId,trace,reads};
      } finally { Client.prototype.query=original; review.delete(evidenceId); }
    };
    const denyCompare=async (name:string,status:number,code:string,patch:Partial<CoverageReviewEvidence>={},headers=staffMutation(undefined,etag)) => {
      const {reply,trace,reads}=await compare(patch,headers);
      expect({trace,reads},name).toEqual({trace:[],reads:[]});
      closedFailure(reply,status,code);
      expect(await attempts(),name).toEqual([]);
      expect(await captureRequest(id),name).toEqual(before);
    };
    for (const [name,patch] of [['wrong actor',{staffId:randomUUID()}],['wrong request',{requestId:randomUUID()}],
      ['old address revision',{addressRevisionId:oldAddress}],['expired evidence',{expiresAt:new Date(0)}]] as const) {
      await denyCompare(name,403,'FORBIDDEN',patch);
    }

    const access=async (sql:string,params:string[]) => {
      const client=await lab.db.connect();
      try {
        await client.query('BEGIN');
        await lockAccessPolicy(client,'write');
        expect((await client.query(sql,params)).rowCount).toBe(1);
        await client.query('COMMIT');
      } finally { try { await client.query('ROLLBACK'); } finally { client.release(); } }
    };
    const role=await lab.systemRole('ADMIN');
    await access("DELETE FROM foundation.role_permissions WHERE role_id=$1 AND permission_code=$2 AND scope_type='GLOBAL'",[role,'requests.coverage.assess']);
    try {
      expect(await currentTag()).toBe(etag); // Still has scoped read, but no compare capability.
      await denyCompare('no compare capability',403,'FORBIDDEN');
    } finally {
      await access("INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type) VALUES ($1,$2,'GLOBAL')",[role,'requests.coverage.assess']);
    }


    // The safe non-PII projection is available to each CITY role shape, but
    // decrypt/compare authority is narrower: role scope and an active city
    // assignment must both match before an audit attempt or ciphertext SELECT.
    await withHttpMatrixActors(lab,fixture.cityId,async actors => {
      await actors.setAdminScope('CITY');
      const actorMutation = (actor: StaffProof) => ({
        ...staffMutation(randomUUID(),etag),
        Cookie: actor.cookie,
        'X-CSRF-Token': createHmac('sha256',staffCsrf)
          .update('web-auth-csrf\0').update(actor.token).digest('base64url'),
      });
      for (const actor of [actors.cityAdmin,actors.manager,actors.custom]) {
        closed(await https('GET',path,undefined,{Cookie:actor.cookie}),200,staffViewKeys);
      }
      await denyCompare('wrong CITY assignment',404,'NOT_FOUND',{},actorMutation(actors.wrong));
      await denyCompare('missing CITY assignment',404,'NOT_FOUND',{},actorMutation(actors.noCity));
      await denyCompare('read-only CITY role without assess',403,'FORBIDDEN',{},actorMutation(actors.reader));
      await denyCompare('action-only CITY role without scoped read',403,'FORBIDDEN',{},actorMutation(actors.actionOnly));
    });

    const secondary=await lab.login(staffId,lab.admin.login,lab.admin.password);
    const secondaryHeaders={...staffMutation(undefined,etag),Cookie:secondary.cookie,
      'X-CSRF-Token':createHmac('sha256',staffCsrf).update('web-auth-csrf\0').update(secondary.token).digest('base64url')};
    expect(tag(closed(await https('GET',path,undefined,{Cookie:secondary.cookie}),200,staffViewKeys))).toBe(etag);
    // Logout has no JSON envelope. Exercise the real fixture HTTP route directly.
    await supertest(`http://127.0.0.1:${String(lab.httpPort)}`).post('/api/v1/auth/logout')
      .set('Origin',origin).set('Cookie',secondary.cookie).set('X-CSRF-Token',secondary.csrf).send({}).expect(204);
    await denyCompare('revoked staff web session',401,'UNAUTHORIZED',{},secondaryHeaders);

    const key=randomUUID();
    const {reply,evidenceId,trace,reads}=await compare({},staffMutation(key,etag));
    expect(trace).toEqual(['audit INSERT','audit COMMIT','custody SELECT']);
    expect(reads).toHaveLength(1);
    const [read]=reads;
    if (!read) { throw new Error('Missing real custody read'); }
    expect(read.separate).toBe(true);
    expect(read.params).toEqual([id,cellId]);
    expect(read.rowCount).toBe(1);
    expect(read.kind).toBe('ADDRESS');
    expect(read.hasCiphertext).toBe(true);
    const attempt=read.committed[0] ?? {};
    expect(text(attempt,'correlation_id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(attempt['occurred_at']).toBeInstanceOf(Date);
    expect(read.committed).toEqual([{evidence_id:evidenceId,staff_id:staffId,request_id:id,address_revision_id:addressId,
      purpose:'COVERAGE_REVIEW',correlation_id:attempt['correlation_id'],occurred_at:attempt['occurred_at']}]);
    expect(await attempts()).toEqual(read.committed);
    expect(closed(reply,200,staffReceiptKeys).data()).toEqual({id,publicNumber:created.data()['publicNumber'],status:'MANAGER_REVIEW',version:before.row.row_version+1});
    const after=await captureRequest(id);
    const assessmentId=after.row.current_assessment_id;
    expect(assessmentId).toEqual(expect.any(String));
    const added=staffEffect(before,after,key,'RecordCoverageAssessment',{current_assessment_id:assessmentId},['assessment']);
    expect(added('assessment')).toMatchObject({id:assessmentId,request_id:id,address_revision_id:addressId,staff_id:staffId,
      attempt_correlation_id:read.committed[0]?.['correlation_id'],outcome:'IN_ZONE',area_id:fixture.areaId});
  },60000);

  it('F lifecycle: consent revoke wins or loses to fresh submit and exact replay', async () => {
    for (const mode of ['fresh','replay'] as const) {
      for (const order of ['revoke-first','submit-first'] as const) {
        const seed=await prepareCallback();
        const prior=mode === 'replay' ? closed(await seed.send(),201,fReceiptKeys) : undefined;
        const {rows:[edge]}=await db().db.query<{request_id:string}>(`SELECT request_id FROM foundation.request_session_submits WHERE session_id=$1`,[seed.form.sid]);
        const before=edge ? await captureRequest(edge.request_id) : undefined;
        const revocationKey=randomUUID();
        const revoke=() => https('POST',`${pub}/form-session/consents`,{action:'REVOKED',supersedesEvidenceId:seed.evidenceId,
          evidenceRef:revocationKey},mutate(seed.form,revocationKey));
        const hold=await db().db.connect();
        let first:Promise<Reply>|undefined;
        let second:Promise<Reply>|undefined;
        try {
          await hold.query('BEGIN');
          const {rows:[holder]}=await hold.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
          if (!holder) { throw new Error('Missing anchor lock barrier'); }
          await hold.query('SELECT id FROM foundation.request_sessions WHERE id=$1 FOR UPDATE',[seed.form.sid]);
          first=order === 'revoke-first' ? revoke() : seed.send();
          void first.catch(() => undefined);
          await waitForRequestLock(holder.pid,1);
          second=order === 'revoke-first' ? seed.send() : revoke();
          void second.catch(() => undefined);
          await waitForRequestLock(holder.pid,2);
          await hold.query('ROLLBACK');
          const [a,b]=await Promise.all([first,second]);
          const [withdrawal,submit]=order === 'revoke-first' ? [a,b] : [b,a];
          expect(accepted(withdrawal,201).data()).toMatchObject({action:'REVOKED',sessionId:seed.form.sid,purpose:'REQUEST_PROCESSING'});
          if (order === 'revoke-first') { closedFailure(submit,409,'CONSENT_REQUIRED'); }
          else if (prior) { expect(closed(submit,200,fReceiptKeys).bytes).toBe(prior.bytes); }
          else { closed(submit,201,fReceiptKeys); }
        } finally {
          await hold.query('ROLLBACK').catch(() => undefined);
          hold.release();
          await Promise.allSettled([first,second]);
        }
        const expectedEffects=mode === 'fresh' && order === 'revoke-first' ? 0 : 1;
        expect(await db().count(`SELECT count(*)::int n FROM foundation.request_session_submits WHERE session_id=$1`,[seed.form.sid])).toBe(expectedEffects);
        expect(await db().count(`SELECT count(*)::int n FROM foundation.request_events WHERE actor_session_id=$1 AND operation='CreateCallback'`,[seed.form.sid])).toBe(expectedEffects);
        expect(await db().count(`SELECT count(*)::int n FROM foundation.consent_records WHERE session_id=$1 AND action='REVOKED' AND supersedes_id=$2`,
          [seed.form.sid,seed.evidenceId])).toBe(1);
        closedFailure(await seed.send(),409,'CONSENT_REQUIRED');
        const result=await https('GET',`${pub}/request-session`,undefined,proof(seed.form));
        if (expectedEffects === 0) { closedFailure(result,404,'NOT_FOUND'); }
        else { expect(closed(result,200,['version']).data()).toEqual({version:1}); }
        if (edge) { expect(await captureRequest(edge.request_id)).toEqual(before); }
      }
    }
  },75000);

  it('F lifecycle: post-submit authority, PHONE duplicate and real anchor TTL', async () => {
    // Keep enough live budget for the guarded HTTPS requests before deliberately waiting for expiry.
    const instance=await launchWithPolicy(fixture.policyId,undefined,60000);
    try {
      const targetPort=portOf(instance);
      const call=(method:'GET'|'POST',path:string,body:unknown,headers:Record<string,string>) => https(method,`${pub}${path}`,body,headers,targetPort);
      const seed=await prepareCallback(targetPort);
      const {form}=seed;
      const created=closed(await seed.send(),201,fReceiptKeys);
      const {rows:[edge]}=await db().db.query<{request_id:string; expires_at:Date}>(`SELECT e.request_id,s.expires_at
        FROM foundation.request_session_submits e JOIN foundation.request_sessions s ON s.id=e.session_id WHERE e.session_id=$1`,[form.sid]);
      if (!edge) { throw new Error('Missing live linked F anchor'); }
      const initial=await captureRequest(edge.request_id);
      const own=closed(await call('GET','/request-session',undefined,proof(form)),200,fReceiptKeys);
      expect(own.data()).toEqual(created.data());
      const foreign=await issue(targetPort);
      const fGet='/request-session';
      closedFailure(await call('GET',fGet,undefined,{...proof(foreign),'If-None-Match':tag(own)}),404,'NOT_FOUND');
      closedFailure(await call('GET',fGet,undefined,{...proof(form),Cookie:foreign.cookie,'If-None-Match':tag(own)}),401,'UNAUTHORIZED');
      closedFailure(await call('POST','/callback-requests',seed.body,mutate(foreign,seed.key)),409,'CONSENT_REQUIRED');
      const newConsentKey=randomUUID();
      const give={action:'GIVEN',documentId:fixture.consentDocumentId,documentVersionId:fixture.consentDocumentVersionId,evidenceRef:newConsentKey};
      closedFailure(await call('POST','/form-session/consents',give,mutate(form,newConsentKey)),409,'CONFLICT');
      closedFailure(await seed.send(randomUUID()),409,'FORM_ALREADY_SUBMITTED');
      closedFailure(await call('POST','/repair-requests',{},mutate(form,seed.key)),409,'FORM_ALREADY_SUBMITTED');
      closedFailure(await call('POST','/request-session/contact-mode',{phonePermission:true},mutate(form,undefined,tag(own))),409,'CONFLICT');
      const refreshed=accepted(await call('POST','/form-session/csrf',{},proof(form)),200);
      expect(Object.keys(refreshed.data()).sort()).toEqual(['csrfExpiresAt','csrfToken','expiresAt','sessionId']);
      expect(refreshed.data()).toMatchObject({sessionId:form.sid,expiresAt:edge.expires_at.toISOString()});
      expect(refreshed.headers.etag).toBeUndefined();
      const currentProof={...form,csrf:text(refreshed.data(),'csrfToken')};
      // Advisory lookup is district-only, not a continuation or address validation.
      const advisoryAuth={...proof(currentProof),'X-CSRF-Token':currentProof.csrf};
      const advisory=accepted(await call('POST','/coverage/check',{districtId:fixture.districtId},advisoryAuth),200);
      expect(Object.keys(advisory.data()).sort()).toEqual(['cityId','cityVersionId','districtId','hints','outcome']);
      closedFailure(await call('POST','/coverage/check',{districtId:fixture.districtId,address},advisoryAuth),400,'MALFORMED');
      expect(await captureRequest(edge.request_id)).toEqual(initial);
      // The same F key replays history; new keys do not reapply on no active permission.
      const phonePath='/request-session/phone-permissions';
      const phoneBody={action:'REVOKED'};
      const phoneHeaders=mutate(currentProof,randomUUID(),tag(own));
      const withdraw=closed(await call('POST',phonePath,phoneBody,phoneHeaders),200,['applied','version']);
      expect(withdraw.data()).toEqual({applied:true,version:2});
      const afterPhone=await captureRequest(edge.request_id);
      const phoneAdded=addedHistory(initial,afterPhone,['phone']);
      const givenPhone=initial.history.find(({kind,value})=>kind === 'phone' && value['action'] === 'GIVEN');
      if (!givenPhone) { throw new Error('Missing exact PHONE allow'); }
      expect(phoneAdded('phone')).toMatchObject({action:'REVOKED',supersedes_given_id:givenPhone.value['id'],
        contact_revision_id:initial.row.current_contact_revision_id,event_id:phoneAdded('event')['id']});
      expect(afterPhone.row).toEqual({...initial.row,row_version:2});
      expect(closed(await call('POST',phonePath,phoneBody,phoneHeaders),200,['applied','version']).bytes).toBe(withdraw.bytes);
      closedFailure(await call('POST',phonePath,phoneBody,mutate(currentProof,undefined,tag(own))),412,'VERSION_MISMATCH');
      const afterWithdraw=closed(await call('GET',fGet,undefined,proof(form)),200,fReceiptKeys);
      closedFailure(await call('POST',phonePath,phoneBody,mutate(currentProof,undefined,tag(afterWithdraw))),409,'CONFLICT');
      expect(await captureRequest(edge.request_id)).toEqual(afterPhone);
      const cancelPath='/request-session/cancel';
      const cancelBody={reasonEntryId:fixture.cancelReasonEntryId};
      const cancelHeaders=mutate(currentProof,randomUUID(),tag(afterWithdraw));
      const cancelled=closed(await call('POST',cancelPath,cancelBody,cancelHeaders),200,['applied','version']);
      expect(cancelled.data()).toEqual({applied:true,version:3});
      const afterCancel=await captureRequest(edge.request_id);
      addedHistory(afterPhone,afterCancel,[]);
      expect(afterCancel.row).toEqual({...afterPhone.row,row_version:3,status:'CANCELLED'});
      await db().db.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM ($1::timestamptz-clock_timestamp())))+0.025)`,[edge.expires_at]);
      expect(await db().count('SELECT count(*)::int n FROM foundation.request_sessions WHERE id=$1 AND expires_at <= clock_timestamp() AND revoked_at IS NULL',[form.sid])).toBe(1);
      for (const send of [() => call('GET',fGet,undefined,proof(form)),() => seed.send(),
        () => call('POST',phonePath,phoneBody,phoneHeaders),() => call('POST',cancelPath,cancelBody,cancelHeaders),
        () => call('POST','/form-session/csrf',{},proof(form))]) {
        const dead=await send();
        closedFailure(dead,401,'UNAUTHORIZED');
        expect(dead.headers['set-cookie']?.[0]).toContain(`__Host-fixlevelup_f_${form.sid}=;`);
      }
      expect(await captureRequest(edge.request_id)).toEqual(afterCancel);
    } finally { await instance.app.close(); }
  },120000);

  it('F partial: unreadable receipt fails closed over HTTPS without schema drift', async () => {
    const seed=await prepareCallback();
    const created=closed(await seed.send(),201,fReceiptKeys);
    const {rows:[target]}=await db().db.query<{id:string; event_id:string}>(`SELECT request_id AS id,event_id
      FROM foundation.request_session_submits WHERE session_id=$1`,[seed.form.sid]);
    if (!target) { throw new Error('Missing committed submit edge'); }
    const path=`/requests/${target.id}`;
    const fPath=`${pub}/request-session`;
    const fRead=closed(await https('GET',fPath,undefined,proof(seed.form)),200,fReceiptKeys);
    const staffRead=closed(await https('GET',path,undefined,staff()),200,staffViewKeys);
    const before=await captureRequest(target.id);
    const commandKey=randomUUID();
    const staffCommand=()=>https('POST',`${path}/commands/start-review`,{},staffMutation(commandKey,tag(staffRead)));
    const original=Object.getOwnPropertyDescriptor(Client.prototype,'query')?.value as Client['query'] | undefined;
    if (!original) { throw new Error('Missing test PG query method'); }
    let reads=0;
    // Trusted, test-local result fault after a real admitted connection and real SELECT.
    // Do not delete the receipt, change any ACL/DDL, skip readiness, or inject a write.
    Client.prototype.query=function(this:Client,...args:unknown[]) {
      const [sql,params]=args;
      const result:unknown=Reflect.apply(original,this,args);
      if (typeof sql !== 'string' || !sql.includes('SELECT r.event_id,r.request_id,r.version,r.resulting_status AS status')
        || !Array.isArray(params) || params[0] !== target.event_id || params[1] !== target.id) { return result; }
      return Promise.resolve(result).then((value:unknown) => {
        const rowset=record(value);
        expect(rowset['rowCount']).toBe(1); // persisted effect is demonstrably present, not a fresh request
        reads++;
        return {...rowset,rows:[],rowCount:0};
      });
    } as typeof original;
    try {
      for (const send of [() => seed.send(),() => seed.send(randomUUID()),
        () => https('GET',fPath,undefined,{...proof(seed.form),'If-None-Match':tag(fRead)}),
        () => https('GET',path,undefined,{...staff(),'If-None-Match':tag(staffRead)}),staffCommand]) {
        closedFailure(await send(),503,'NOT_READY');
      }
      expect(reads).toBe(5);
      expect(await captureRequest(target.id)).toEqual(before);
    } finally { Client.prototype.query=original; }
    expect(closed(await seed.send(),200,fReceiptKeys).bytes).toBe(created.bytes);
    expect(await captureRequest(target.id)).toEqual(before);
    closed(await staffCommand(),200,staffReceiptKeys);
    staffEffect(before,await captureRequest(target.id),commandKey,'StartReview',{status:'MANAGER_REVIEW'},[]);
  },60000);

  it('F partial: missing edge and invalid audit or outbox each refuse over HTTPS', async () => {
    const seed=await prepareCallback();
    const created=closed(await seed.send(),201,fReceiptKeys);
    const {rows:[edge]}=await db().db.query<{request_id:string;event_id:string}>(`SELECT request_id,event_id
      FROM foundation.request_session_submits WHERE session_id=$1`,[seed.form.sid]);
    if (!edge) { throw new Error('Missing committed callback edge'); }
    const target={sessionId:seed.form.sid,requestId:edge.request_id,eventId:edge.event_id};
    const fPath=`${pub}/request-session`;
    const staffPath=`/requests/${target.requestId}`;
    const fView=closed(await https('GET',fPath,undefined,proof(seed.form)),200,fReceiptKeys);
    const staffView=closed(await https('GET',staffPath,undefined,staff()),200,staffViewKeys);
    const replay=()=>seed.send();
    const fresh=()=>seed.send(randomUUID());
    const fRead=()=>https('GET',fPath,undefined,{...proof(seed.form),'If-None-Match':tag(fView)});
    const staffRead=()=>https('GET',staffPath,undefined,{...staff(),'If-None-Match':tag(staffView)});
    const staffWrite=()=>https('POST',`${staffPath}/commands/start-review`,{},staffMutation(undefined,tag(staffView)));
    const closePhone=()=>https('POST',`${fPath}/phone-permissions`,{action:'REVOKED'},mutate(seed.form,undefined,tag(fView)));
    await provePartialWire({target,
      sends:{submitEdge:[replay,fresh,fRead,closePhone],good_audit:[replay,fRead,staffRead,staffWrite],good_outbox:[replay,fRead,staffRead,staffWrite]},
      assertClosed503:reply=>{ closedFailure(reply,503,'NOT_READY'); },
      snapshot:({requestId})=>captureRequest(requestId),
      async assertRecovered() {
        expect(closed(await replay(),200,fReceiptKeys).bytes).toBe(created.bytes);
        expect(accepted(await fRead(),304).bytes).toBe('');
        expect(accepted(await staffRead(),304).bytes).toBe('');
      },
    });
  },90000);

  it.runIf(process.env['FIXLEVELUP_P06_LOAD_PROOF'] === '1')('P06 registry measures a multi-page PostgreSQL fixture under runtime role', async () => {
    if (!testApp) { throw new Error('Missing isolated app'); }
    const app = testApp;
    const { rows: [clock] } = await db().db.query<{ instant: string }>(`SELECT
      to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS instant`);
    if (!clock) { throw new Error('Missing fixture clock'); }
    const proof = { kind:'staff-web' as const,token:db().admin.token };
    async function createRepair() {
      const { authorize, key, body } = await manualPrepared(fixture.districtId);
      authorize();
      return (await app.service.submitStaff(proof, { key,bytes:Buffer.from(JSON.stringify(body)) })).receipt.publicNumber;
    }
    const created: string[] = [];
    for (let index = 0; index < 105; index++) { created.push(await createRepair()); }

    const query = parseRegistryQuery(new URLSearchParams({from:clock.instant,limit:'100',categoryId:fixture.categoryId}));
    const first = await app.service.readStaffRegistry(proof, query);
    expect(first.items).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
    const inserted = await createRepair();
    const second = await app.service.readStaffRegistry(proof, { ...query,cursor:first.nextCursor });
    expect(second.nextCursor).toBeNull();
    const numbers = [...first.items,...second.items].map(item => item.publicNumber);
    expect(numbers).toEqual(created.reverse());
    expect(numbers).not.toContain(inserted);

    const { cityId, cityVersionId } = fixture;
    const client = await app.filePool.connect();
    try {
      const { rows: [identity] } = await client.query<{ role: string }>('SELECT current_user AS role');
      expect(identity?.role).toBe('fixlevelup_runtime');
      let executions = 0;
      const explain = new Proxy(client, { get(target, key) {
        if (key !== 'query') { return Reflect.get(target, key, target) as unknown; }
        return async (sql: string, parameters: unknown[]) => {
          executions++;
          const result = await target.query<{ 'QUERY PLAN': readonly { 'Execution Time': number }[] }>(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, parameters);
          const milliseconds = result.rows[0]?.['QUERY PLAN'][0]?.['Execution Time'];
          expect(milliseconds).toBeGreaterThan(0);
          process.stdout.write(`P06 registry PostgreSQL execution ${String(milliseconds)} ms\n`);
          return await target.query(sql, parameters);
        };
      } });
      const page = await readVisibleRegistry(explain, {cityId,cityVersionId,timezone:'UTC'}, query,
        item => evidence.get(item.id)?.procedureRevision === item.procedureRevision);
      expect(page.items).toHaveLength(100);
      expect(executions).toBe(1);

      // Keep the persisted request facts and run the production ordering with a
      // deterministic timestamp projection. This avoids changing P05's clock or schema.
      const tied = new Proxy(client, { get(target, key) {
        if (key !== 'query') { return Reflect.get(target, key, target) as unknown; }
        return async (sql: string, parameters: unknown[]) => {
          const pair = parameters.length + 1;
          const near = pair + 1;
          const fixtureSql = sql.replace('FROM foundation.requests AS request', `FROM (
            SELECT id,city_id,public_number,type,status,row_version,current_appliance_revision_id,
              current_address_revision_id,current_preference_revision_id,
              CASE WHEN public_number = ANY($${String(pair)}::bigint[]) THEN '2090-01-01 00:00:00.123456Z'::timestamptz
                WHEN public_number = $${String(near)}::bigint THEN '2090-01-01 00:00:00.123455Z'::timestamptz
                ELSE created_at END AS created_at
            FROM foundation.requests
          ) AS request`);
          expect(fixtureSql).not.toBe(sql);
          return await target.query(fixtureSql, [...parameters, numbers.slice(1,3), numbers[0]]);
        };
      } });
      const scope = {cityId,cityVersionId,timezone:'UTC'};
      const boundary = parseRegistryQuery(new URLSearchParams({from:'2090-01-01T00:00:00.123455Z',
        to:'2090-01-01T00:00:00.123457Z',limit:'1'}));
      const current = (item: {id: string; procedureRevision: string}) => evidence.get(item.id)?.procedureRevision === item.procedureRevision;
      const a = await readVisibleRegistry(tied, scope, boundary, current);
      const b = await readVisibleRegistry(tied, scope, { ...boundary,cursor:a.nextCursor }, current);
      const c = await readVisibleRegistry(tied, scope, { ...boundary,cursor:b.nextCursor }, current);
      expect([a,b,c].flatMap(result => result.items.map(item => [item.publicNumber,item.createdAt]))).toEqual([
        [numbers[1],'2090-01-01T00:00:00.123456Z'],
        [numbers[2],'2090-01-01T00:00:00.123456Z'],
        [numbers[0],'2090-01-01T00:00:00.123455Z'],
      ]);
      expect(c.nextCursor).toBeNull();
      const exclusive = await readVisibleRegistry(tied, scope, { ...boundary,to:'2090-01-01T00:00:00.123456Z' }, current);
      expect(exclusive.items.map(item => item.publicNumber)).toEqual([numbers[0]]);
      expect(exclusive.nextCursor).toBeNull();
    } finally { client.release(); }
  },180000);

  if (!channelProof) { return; }
  it('P07 readiness resolves the SAVED basis in the channel namespace, not the envelope one', async () => {
    if (!connectionId) { throw new Error('Missing synthetic channel connection'); }
    // A submitted web request whose SAVED channel choice is the basis of record. The
    // composition digests numbers and fences connections in `channelEnvironment`
    // (`SYNTHETIC`, the value `createConnection` writes) while its envelopes stay in
    // `p05-isolated`, so readiness must resolve the very connection the issue path
    // later compares against — an envelope-namespaced lookup finds nothing.
    //
    // The aggregate is written in the CALLER's transaction and rolled back: this case
    // proves a port, and a committed extra request would perturb the counts the later
    // composition cases assert on.
    const holder = await db().db.connect();
    try {
      await holder.query('BEGIN');
      // The unified GEO/CFG writer fence every request/basis write holds (022).
      await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(734305,1)');
      const seed = await seedWaitingRequest({
        basis: (run) => run(holder), cityId: fixture.cityId, cityVersionId: fixture.cityVersionId,
        policyId: fixture.policyId, staffId: db().admin.id,
        consentDocumentId: fixture.consentDocumentId,
        consentDocumentVersionId: fixture.consentDocumentVersionId,
      }, { provider: 'TG' });
      const { rows: [choice] } = await holder.query<{ readiness_basis_id: string }>(`SELECT readiness_basis_id
        FROM foundation.request_channel_choices WHERE request_id=$1`, [seed.requestId]);
      if (!choice) { throw new Error('Missing saved channel choice'); }
      const saved = { provider: 'TG' as const, catalogVersionId: seed.catalogVersionId,
        optionVersionId: seed.optionVersionId, readinessBasisId: choice.readiness_basis_id };
      // The exact saved basis resolves the connection T provisioned for this namespace.
      const readiness = readinessOfSavedBasis(() => connectionId);
      expect(await readiness(holder, saved)).toEqual({ connectionId });
      // A foreign basis id, catalog version or option version is NOT this saved choice.
      expect(await readiness(holder, { ...saved, readinessBasisId: randomUUID() })).toBeUndefined();
      expect(await readiness(holder, { ...saved, catalogVersionId: randomUUID() })).toBeUndefined();
      expect(await readiness(holder, { ...saved, optionVersionId: randomUUID() })).toBeUndefined();
      // A SUSPENDED pinned connection is not a basis: the port answers nothing instead of
      // falling through to whichever other connection happens to be ACTIVE.
      expect(await readinessOfSavedBasis(() => randomUUID())(holder, saved)).toBeUndefined();
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    // The connection really is provisioned in the CHANNEL namespace, and nothing was
    // provisioned under the envelope label the defect used to search for.
    const { rows: [stored] } = await db().db.query<{ environment: string }>(
      'SELECT environment FROM foundation.channel_connections WHERE id=$1', [connectionId]);
    expect(stored?.environment).toBe(T_CHANNEL_ENVIRONMENT);
    expect(await db().count(`SELECT count(*)::int n FROM foundation.channel_connections WHERE environment=$1`,
      ['p05-isolated'])).toBe(0);
  }, 60000);

  if (!channelCrmProof) { return; }
  it('P07 03a composes A1 invitation issue, read, claim and confirmation', async () => {
    if (!connectionId) { throw new Error('Missing synthetic channel connection'); }
    // The other offer cases change readiness and availability on the shared offer.
    const a1Offers = await RequestOfferFixture.attach(db(), { provider: 'TG', schema: 'p05_offer_fixture_a1' });
    const app = await launchWithPolicy(fixture.policyId, undefined, undefined, a1Offers, null);
    try {
      const { service } = app;
      const a1Port = portOf(app);
      const form = await issue(a1Port);
      const fProof = { cookieHeader: form.cookie, selector: form.sid, csrf: form.csrf, source: '127.0.0.1' };
      const documentVersionId = fixture.consentDocumentVersionId;
      const created = accepted(await https('POST', `${pub}/repair-requests`, {
        contact, address, appliance: { categoryId: fixture.categoryId }, fault: { faultIds: [fixture.faultId] },
        channelSelection: a1Offers.ids,
        consent: { documentVersionId, evidenceId: await given(form, a1Port), accepted: true },
      }, mutate(form), a1Port), 201).data();
      const publicNumber = text(created, 'publicNumber');
      expect(created).toMatchObject({ status: 'WAITING_TELEGRAM_LINK', version: 1 });
      const { rows: [request] } = await db().db.query<{ id: string }>(
        'SELECT id FROM foundation.requests WHERE public_number=$1', [publicNumber]);
      if (!request) { throw new Error('Missing A1 request'); }
      const readForm = async () => accepted(await https('GET', `${pub}/request-session`, undefined, proof(form), a1Port), 200);
      const issueInput = { requestId: request.id, key: randomUUID(), ifMatch: tag(await readForm()) };
      const link = await service.issueChannelLink(fProof, issueInput);
      expect(link).toMatchObject({ state: 'PENDING', replayed: false });
      expect(link.token).toBeTruthy();
      const target = { requestId: request.id, linkId: link.linkId };
      expect(await service.readChannelLink({ cookieHeader: form.cookie, selector: form.sid, csrf: '', source: '127.0.0.1' }, target))
        .toMatchObject({ state: 'PENDING', nextAction: 'AWAIT_CLAIM' });

      const admission = syntheticTgAdmission(connectionId, '+15550100938');
      expect(await service.claimChannelLink({
        linkId: link.linkId, token: link.token, ...admission, key: randomUUID(), acceptedTerms: true,
        consentEvidenceRef: randomUUID(), consentDocumentVersionId: documentVersionId,
      })).toEqual({ accepted: true });
      const candidate = await service.readChannelLink(fProof, target);
      expect(candidate).toMatchObject({ state: 'CLAIMED', nextAction: 'CONFIRM', candidateVersion: 1,
        candidateMask: '+1******0938' });
      if (candidate.candidateVersion === null || candidate.pairing === null) { throw new Error('Missing A1 pairing'); }
      const confirmation = { linkId: link.linkId, key: randomUUID(), ifMatch: tag(await readForm()), confirmed: true,
        candidateVersion: candidate.candidateVersion, pairing: candidate.pairing };
      // Foreign F session must get neutral 404 NOT_FOUND on both Read and Confirm while
      // the composition's structured receiver records LINK_SESSION_MISMATCH (even when the sink fails).
      channelLinkAttempts = [];
      failChannelLinkAttemptSink = false;
      const foreign = await issue(a1Port);
      const foreignReadProof = { cookieHeader: foreign.cookie, selector: foreign.sid, csrf: '', source: '127.0.0.1' };
      const foreignConfirmProof = { cookieHeader: foreign.cookie, selector: foreign.sid, csrf: foreign.csrf, source: '127.0.0.1' };
      const expectNotFound404 = async (run: () => Promise<unknown>) => {
        try {
          await run();
          throw new Error('Expected NOT_FOUND refusal');
        } catch (error) {
          expect(error).toMatchObject({ code: 'NOT_FOUND' });
          expect((error as { getStatus(): number }).getStatus()).toBe(404);
        }
      };
      await expectNotFound404(() => service.readChannelLink(foreignReadProof, target));
      await expectNotFound404(() => service.confirmChannelLink(foreignConfirmProof, confirmation));
      expect(channelLinkAttempts).toEqual([
        { operation: 'READ', linkId: link.linkId, actorSessionId: foreign.sid, reason: 'LINK_SESSION_MISMATCH' },
        { operation: 'CONFIRM', linkId: link.linkId, actorSessionId: foreign.sid, reason: 'LINK_SESSION_MISMATCH' },
      ]);
      await expectNotFound404(() => service.readChannelLink(foreignReadProof, { requestId: request.id, linkId: randomUUID() }));
      expect(channelLinkAttempts).toHaveLength(2);
      failChannelLinkAttemptSink = true;
      await expectNotFound404(() => service.readChannelLink(foreignReadProof, target));
      await expectNotFound404(() => service.confirmChannelLink(foreignConfirmProof, confirmation));
      failChannelLinkAttemptSink = false;
      const confirmed = await service.confirmChannelLink(fProof, confirmation);
      expect(confirmed).toEqual({ ...target, publicNumber, state: 'CONFIRMED', status: 'MANAGER_REVIEW', version: 2,
        replayed: false });
      expect(await service.confirmChannelLink(fProof, confirmation)).toEqual({ ...confirmed, replayed: true });
      expect(await service.issueChannelLink(fProof, issueInput)).toEqual({ ...link, token: '', replayed: true });
      expect(await service.readChannelLink(fProof, target)).toMatchObject({ state: 'CONFIRMED', nextAction: 'NONE' });
      expect((await readForm()).data()).toEqual({ publicNumber, status: 'MANAGER_REVIEW', version: 2 });
      expect(await service.readChannelHistory(admission.channel, { cursor: null, limit: 20 })).toEqual({
        items: [{ publicNumber, clientStatus: 'UNDER_REVIEW' }], nextCursor: null,
      });
      expect(await db().count(`SELECT count(*)::int n FROM foundation.request_events
        WHERE request_id=$1 AND command='CompleteChannelLink'`, [request.id])).toBe(1);
    } finally {
      failChannelLinkAttemptSink = false;
      channelLinkAttempts = [];
      await app.app.close();
    }
  }, 60000);

  it('P07 03b composes the F draft, city queue, conversion and STAFF phone commands', async () => {
    if (!testApp || !connectionId) { throw new Error('Missing isolated P07 composition'); }
    const { service } = testApp;
    const managerId = randomUUID();
    const createOnlyRoleId = randomUUID();
    const client = await db().db.connect();
    try {
      await client.query('BEGIN');
      await lockAccessPolicy(client, 'write');
      await client.query('INSERT INTO foundation.roles (id,code,name) VALUES ($1,$2,$3)',
        [createOnlyRoleId, `CUSTOM_P07_CREATE_${createOnlyRoleId.slice(0, 8).toUpperCase()}`, 'P07 create-only manager']);
      await client.query(`INSERT INTO foundation.role_permissions(role_id,permission_code,scope_type)
        VALUES ($1,'requests.create','CITY')`, [createOnlyRoleId]);
      await client.query(`INSERT INTO foundation.staff(id,role,employment_state,auth_version)
        VALUES ($1,'MANAGER','ACTIVE',0)`, [managerId]);
      await client.query('INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id) VALUES ($1,$2,$3)',
        [randomUUID(), managerId, createOnlyRoleId]);
      await client.query('COMMIT');
    } finally { try { await client.query('ROLLBACK'); } finally { client.release(); } }
    const credentials = await db().credentials(managerId);
    await db().db.query(`INSERT INTO foundation.staff_admin_city_assignments(id,staff_id,city_id,granted_by)
      VALUES ($1,$2,$3,$4)`, [randomUUID(), managerId, fixture.cityId, db().admin.id]);
    const manager = await db().login(managerId, credentials.login, credentials.password);
    const managerProof = { kind: 'staff-web' as const, token: manager.token };
    const adminProof = { kind: 'staff-web' as const, token: db().admin.token };
    // A manager without `requests.read` opens the A1.2 queue, but is refused A3 request commands.
    await expect(service.createPhoneIntake(managerProof, { cityId: fixture.cityId, key: randomUUID(), body: {} }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const noCreateManagerId = randomUUID();
    const noCreateRoleId = randomUUID();
    const noCreateClient = await db().db.connect();
    try {
      await noCreateClient.query('BEGIN');
      await lockAccessPolicy(noCreateClient, 'write');
      await noCreateClient.query('INSERT INTO foundation.roles (id,code,name) VALUES ($1,$2,$3)',
        [noCreateRoleId, `CUSTOM_P07_NOCREATE_${noCreateRoleId.slice(0, 8).toUpperCase()}`, 'P07 queue-only manager']);
      await noCreateClient.query(`INSERT INTO foundation.staff(id,role,employment_state,auth_version)
        VALUES ($1,'MANAGER','ACTIVE',0)`, [noCreateManagerId]);
      await noCreateClient.query('INSERT INTO foundation.staff_role_assignments(id,staff_id,role_id) VALUES ($1,$2,$3)',
        [randomUUID(), noCreateManagerId, noCreateRoleId]);
      await noCreateClient.query('COMMIT');
    } finally { try { await noCreateClient.query('ROLLBACK'); } finally { noCreateClient.release(); } }
    const noCreateCreds = await db().credentials(noCreateManagerId);
    await db().db.query(`INSERT INTO foundation.staff_admin_city_assignments(id,staff_id,city_id,granted_by)
      VALUES ($1,$2,$3,$4)`, [randomUUID(), noCreateManagerId, fixture.cityId, db().admin.id]);
    const noCreateLogin = await db().login(noCreateManagerId, noCreateCreds.login, noCreateCreds.password);
    const noCreateProof = { kind: 'staff-web' as const, token: noCreateLogin.token };
    expect(await service.listPreliminary(noCreateProof, { cityId: fixture.cityId, limit: 10 })).toMatchObject({ items: [] });
    await expect(service.redeemPreliminary(noCreateProof, {
      cityId: fixture.cityId, key: randomUUID(), preliminaryId: randomUUID(), code: 'A123',
      ifMatch: 1, evidenceId: randomUUID(),
      contact: { mode: 'PHONE', name: contact.name, phone: contact.phone, phonePermission: true, phoneEvidenceId: randomUUID() },
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const form = await issue();
    const fProof = { cookieHeader: form.cookie, selector: form.sid, csrf: form.csrf, source: '127.0.0.1' };
    const manual = await manualPrepared();
    const { contact: manualContact, evidenceId, address: draftAddress, appliance, fault } = manual.body;
    if (manualContact.mode !== 'PHONE') { throw new Error('Missing phone evidence'); }
    const preferredWindows = [
      { from: '2031-02-03T08:00:00.000Z', to: '2031-02-03T10:00:00.000Z' },
      { from: '2031-02-04T08:00:00.000Z', to: '2031-02-04T10:00:00.000Z' },
    ];
    const draft = await service.createPreliminary(fProof, { key: randomUUID(), draft: {
      address: draftAddress, appliance, fault, noCall: true, preferredWindows,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceId: await given(form) },
    } });
    const city = { cityId: fixture.cityId };
    const queue = await service.listPreliminary(managerProof, { ...city, limit: 10 });
    expect(queue.items.find((item) => item.preliminaryId === draft.preliminaryId)?.version).toBe(1);
    await expect(service.matchPreliminary(managerProof, { ...city, code: 'invalid' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await service.matchPreliminary(managerProof, { ...city, code: draft.code })).toMatchObject({ preliminaryId: draft.preliminaryId });
    expect(await db().count(`SELECT count(*)::int n FROM foundation.intake_preliminary_match_attempts
      WHERE staff_id=$1 AND outcome='NOT_FOUND'`, [managerId])).toBe(1);
    const source = (await db().db.query<{ version: string }>(
      'SELECT current_version_id AS version FROM foundation.reference_entries WHERE id=$1', [fixture.formSourceEntryId])).rows[0];
    if (!source) { throw new Error('Missing synthetic source'); }
    const evidenceTarget = canonicalJson({ ...city, cityVersionId: fixture.cityVersionId, sourceVersionId: source.version,
      operation: 'CreateRepair', key: manual.key });
    for (const [id, purpose] of [[evidenceId, 'MANUAL_INTAKE'], [manualContact.phoneEvidenceId, 'PHONE_GIVE']] as const) {
      evidence.set(id, { id, purpose, staffId: managerId, target: evidenceTarget, canonicalIntent: canonicalJson(manual.body),
        procedureRevision: 'fixture-v1', validUntil: new Date(Date.now() + 300000) });
    }
    const redeem = { ...city, key: manual.key, preliminaryId: draft.preliminaryId, code: draft.code,
      ifMatch: draft.version, evidenceId, contact: manualContact };
    const converted = await service.redeemPreliminary(managerProof, redeem);
    expect(await service.redeemPreliminary(managerProof, redeem)).toEqual({ ...converted, replayed: true });
    expect(await db().count(`SELECT count(*)::int n FROM foundation.request_call_policies
      WHERE request_id=$1 AND mode='DO_NOT_CALL'`, [converted.requestId])).toBe(1);
    expect(await db().count(`SELECT jsonb_array_length(p.preferred_windows) AS n
      FROM foundation.requests r JOIN foundation.request_preference_revisions p
      ON p.id=r.current_preference_revision_id WHERE r.id=$1`, [converted.requestId])).toBe(2);

    const phoneNumber = '+15550100937';
    const phone = await manualPrepared(undefined, { ...contact, phone: phoneNumber });
    phone.authorize();
    const created = await service.createPhoneIntake(adminProof, { ...city, key: phone.key, body: phone.body });
    const row = (await db().db.query<{ revision: string }>(`SELECT current_contact_revision_id AS revision
      FROM foundation.requests WHERE id=$1`, [created.requestId])).rows[0];
    if (!row) { throw new Error('Missing phone request'); }
    const path = `/requests/${created.requestId}`;
    const callback = { requestId: created.requestId, contactRevisionId: row.revision, callRef: 'synthetic-completed-call',
      ifMatch: tag(accepted(await https('GET', path, undefined, staff()), 200)), key: randomUUID() };
    expect(await service.confirmPhoneCallback(adminProof, callback)).toMatchObject({ version: 2, replayed: false });
    await expect(service.issuePhoneLink(adminProof, { ...callback, key: randomUUID() })).rejects
      .toMatchObject({ code: 'PRECONDITION_FAILED' });
    const invite = { ...callback, ifMatch: tag(accepted(await https('GET', path, undefined, staff()), 200)), key: randomUUID() };
    const first = await service.issuePhoneLink(adminProof, invite);
    const second = await service.issuePhoneLink(adminProof, { ...invite, key: randomUUID() });
    expect(second.invitationId).not.toBe(first.invitationId);
    expect(await service.issuePhoneLink(adminProof, invite)).toEqual({ ...first, token: '' });

    const bindingReader = await testApp.filePool.connect();
    let current;
    try { current = await requestRow(bindingReader, created.requestId, false); }
    finally { bindingReader.release(); }
    if (!current) { throw new Error('Missing phone request for binding'); }
    const admission = syntheticTgAdmission(connectionId, phoneNumber);
    const clientHistory = { cursor: null, limit: 20 };
    await expect(service.readChannelHistory(admission.channel, clientHistory)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const binding = { invitationId: second.invitationId, token: second.token, ...admission, key: randomUUID(),
      acceptedTerms: true, consentEvidenceRef: randomUUID(), consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', current, true).etag };
    const bound = await service.bindPhoneRequestEndpoint(binding);
    expect(bound).toMatchObject({ requestId: created.requestId, publicNumber: created.publicNumber, status: current.status,
      version: 3, replayed: false });
    expect(await service.bindPhoneRequestEndpoint(binding)).toEqual({ ...bound, replayed: true });
    await expect(service.bindPhoneRequestEndpoint({ ...binding, token: 'wrong-token' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await service.readChannelHistory(admission.channel, clientHistory)).toEqual({
      items: [{ publicNumber: bound.publicNumber, clientStatus: 'ACCEPTED' }], nextCursor: null,
    });
    expect(await db().count(`SELECT count(*)::int n FROM foundation.request_events
      WHERE request_id=$1 AND command='BindPhoneRequestEndpoint'`, [created.requestId])).toBe(1);
  }, 75000);

  it('P07 A2 reaches own history, CRM and a persisted staff review', async () => {
    if (!testApp || !connectionId) { throw new Error('Missing isolated P07 composition'); }
    const app = testApp;
    const now = Date.now();
    const subject = randomUUID();
    const name = 'Synthetic channel acceptance';
    const input: P07ChannelSubmit = {
      channel: { provider:'TG', connectionId, subject, displayName:name, environment:'SYNTHETIC' },
      proof: { provider:'TG', connectionId, subject, method:'SYNTHETIC_TEST', number:'+15550100939',
        payloadSha256:randomBytes(32).toString('hex'), issuedAt:new Date(now - 1000).toISOString(),
        admission:{ receivedAt:new Date(now).toISOString(), validUntil:new Date(now + 60000).toISOString(), fresh:true },
        senderLink:{ kind:'SYNTHETIC', synthetic:true } },
      idempotencyKey:randomUUID(),
      form: { appliance:{ categoryId:fixture.categoryId }, fault:{ faultIds:[fixture.faultId] },
        address:{ street:'Synthetic channel address', building:'1' }, noCall:true,
        consent:{ documentVersionId:fixture.consentDocumentVersionId, evidenceRef:randomUUID() } },
    };
    const query = { cursor:null, limit:20 };
    const submissions = await Promise.all([app.service.submitChannel(input), app.service.submitChannel(input)]);
    const created = submissions.find(result => !result.replayed);
    if (!created) { throw new Error('Missing first channel result'); }
    expect(submissions.find(result => result.replayed)).toEqual({ ...created,replayed:true });
    expect(created).toMatchObject({ clientStatus:'ACCEPTED', version:1 });
    expect(await app.service.readChannelHistory(input.channel,query)).toEqual({
      items:[{publicNumber:created.publicNumber,clientStatus:'ACCEPTED'}], nextCursor:null,
    });
    await expect(app.service.readChannelHistory({ ...input.channel,subject:randomUUID() },query))
      .rejects.toMatchObject({ code:'NOT_FOUND' });

    const resultItems = (data: Record<string,unknown>) => {
      const value = data['items'];
      if (!Array.isArray(value)) { throw new Error('Missing CRM items'); }
      return value.map(record);
    };
    const registry = accepted(await https('GET','/requests?provider=TG',undefined,staff()),200).data();
    const item = resultItems(registry).find(row => row['publicNumber'] === created.publicNumber);
    if (!item) { throw new Error('Missing channel request in the registry'); }
    const id = text(item,'id');
    const path = `/requests/${id}`;
    await grantContactFixture(db(),db().admin.id,fixture.cityId);
    const search = async (kind: 'name' | 'number' | 'phone', value: string) => resultItems(accepted(
      await https('POST','/requests/search',{kind,query:value},{ ...staff(),'X-Auth-Request':'1' }),200).data());
    expect(await search('number',created.publicNumber)).toEqual([expect.objectContaining({id})]);
    expect(await search('name',name)).toEqual([expect.objectContaining({id})]);
    expect(await search('phone',input.proof.number)).toEqual([]);
    const dashboard = accepted(await https('GET','/crm/dashboard',undefined,staff()),200).data();
    const metric = record(record(dashboard['metrics'])['newRequests']);
    const queue = accepted(await https('GET',text(metric,'href').slice(4),undefined,staff()),200).data();
    expect(queue['refreshed']).toBe(false);
    expect(queue['snapshot']).toEqual(dashboard);
    expect(resultItems(queue)).toContainEqual(expect.objectContaining({id}));
    const card = accepted(await https('GET',`${path}/card`,undefined,staff()),200);
    expect(card.data()).toMatchObject({ id, provider:'TG', channel:{ provider:'TG' }, status:'NEW', canStartReview:true });
    expect(resultItems(accepted(await https('GET',`${path}/events`,undefined,staff()),200).data())).toEqual([
      expect.objectContaining({actorKind:'C',actorChannel:'TG',command:'CreateRepair',version:1}),
    ]);
    const commandTag = card.headers['x-command-etag'];
    if (typeof commandTag !== 'string') { throw new Error('Missing staff command validator'); }
    await withHttpMatrixActors(db(),fixture.cityId,async actors => {
      const wrong = {Cookie:actors.wrong.cookie};
      failure(await https('GET',`${path}/card`,undefined,wrong),404,'NOT_FOUND');
      const csrf = createHmac('sha256',staffCsrf).update('web-auth-csrf\0').update(actors.wrong.token).digest('base64url');
      failure(await https('POST',`${path}/commands/start-review`,{}, {
        ...wrong, 'X-CSRF-Token':csrf, 'Idempotency-Key':randomUUID(), 'If-Match':commandTag,
      }),404,'NOT_FOUND');
    });
    const started = accepted(await https('POST',`${path}/commands/start-review`,{},staffMutation(undefined,commandTag)),200);
    expect(started.data()).toMatchObject({ status:'MANAGER_REVIEW', version:2 });
    expect((await app.service.readChannelHistory(input.channel,query)).items).toEqual([
      { publicNumber:created.publicNumber, clientStatus:'UNDER_REVIEW' },
    ]);
    expect(await app.service.submitChannel(input)).toEqual({ ...created,replayed:true });

    const holder = await db().db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(foundation.p07_connection_lock_key($1))',[connectionId]);
      await holder.query("UPDATE foundation.channel_connections SET state='SUSPENDED' WHERE id=$1",[connectionId]);
      const { rows:[backend] } = await holder.query<{ pid:number }>('SELECT pg_backend_pid() AS pid');
      if (!backend) { throw new Error('Missing suspension backend'); }
      const read = app.service.readChannelHistory(input.channel,query).catch((error: unknown) => error);
      await waitForRequestLock(backend.pid,1);
      await holder.query('COMMIT');
      expect(await read).toMatchObject({ code:'NOT_FOUND' });
    } finally { try { await holder.query('ROLLBACK'); } finally { holder.release(); } }
  },60000);
});
