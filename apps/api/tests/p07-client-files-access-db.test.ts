/**
 * P07-04c · Dual-branch (F + C) ClientProjection.files, metadata/claim/admit flow,
 * HTTP Cache-Control: no-store, audit failure -> 503, Q04-16 concurrency quota &
 * releaseClientFileReadClaim with immutable issue_generation, STALE_CLAIM vs NOT_FOUND
 * (revocation, leave-and-rejoin new membership_id, fenced_at, uploader owner_consent_id
 * withdrawal), and Q04-15 DetachRequestFile for C and F.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext, P07ChannelProof, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { CLIENT_FILES_SHEET, ClientFilesSheetController } from '../src/channels/shared/files-sheet.js';
import { createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import { createClientFilesHttpPort } from '../src/files/client-files/index.js';
import { createFileReadBudget, openReadyStream, readReadyMetadata } from '../src/files/file-access/index.js';
import { captureReadyPreliminaryFiles, lockAttachmentRuntime } from '../src/files/file-access/ready-attachment.js';
import type { AccessContext } from '../src/files/file-lifecycle/contract.js';
import {
  admitClientFileRead,
  authorizeClientFileMetadata,
  claimClientFileRead,
  fenceClientFileGrantsForConsent,
  releaseClientFileReadClaim,
} from '../src/files/client-files/access.js';
import { detachClientRequestFile } from '../src/files/client-files/detach.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import { openClientIntakeDraft } from '../src/files/client-files/draft.js';
import { updateVisibilitySettings, getVisibilitySettings } from '../src/history/access/settings.js';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { ClientHistoryController, ClientHistoryProblemFilter } from '../src/history/http/client-routes.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { readClientCard } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { sealManagedPayload } from '../src/requests/crypto/payload-cipher.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import {
  claimChannelLink,
  confirmChannelLink,
  issueChannelLink,
  readChannelLink,
  spendClaimAttempt,
  type ChannelLinkPorts,
} from '../src/requests/intake/channel-link.js';
import { requestRepresentation, writeEffect } from '../src/requests/intake/effects.js';
import { createRequestRow, requestRow, writeAddress, writeAppliance, writeContact, writePreference } from '../src/requests/intake/store.js';
import { accessPolicy, seedReadFixture, signal, wireStore } from './file-lifecycle-fixture.js';
import { newConsentedAnchor, proof } from './file-reservations-fixture.js';
import type { FileReservationsFixture } from './file-reservations-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { createCatalog, p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function makeProof(context: P07ChannelContext, phoneE164: string): P07ChannelProof {
  const issuedAt = new Date();
  const receivedAt = new Date(issuedAt.getTime() + 100);
  const validUntil = new Date(issuedAt.getTime() + 600_000);
  const payloadSha256 = createHash('sha256').update(`${context.connectionId}:${context.subject}:${phoneE164}:${issuedAt.toISOString()}`).digest('hex');
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : context.provider === 'MAX' ? 'MAX_BOT_CONTACT' : 'SYNTHETIC_TEST',
    number: phoneE164,
    payloadSha256,
    issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(), fresh: true },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : context.provider === 'MAX'
        ? { kind: 'MAX_BOT_HMAC', hmacVerified: true }
        : { kind: 'SYNTHETIC', synthetic: true },
  };
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return value;
}

async function seedFullChannelRequest(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: ReturnType<typeof createMemoryKeySlots>,
  catalog: Awaited<ReturnType<typeof seedCatalog>>,
  owner: { readonly context: P07ChannelContext; readonly phone: string },
): Promise<{ readonly requestId: string; readonly publicNumber: string }> {
  const out = await fixture.asRuntime((client) => applyChannelSubmit(client, {
    ring,
    keySlots,
    policyId: fixture.policyId,
    activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
    workflow: () => Promise.resolve('wf-r2-p05-v1'),
    target: () => 'NEW',
    aggregate: async (tx, input) => {
      const cfg = { ring, keySlots, environment: keySlots.environment };
      await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contact_rev'), 1, 'MESSENGER', input.contact);
      await writePreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'pref_rev'), 1, 'MESSENGER', input.timezone, undefined, undefined, input.form.preferredWindows);
      await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addr_rev'), 1, input.form.address);
      await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'app_rev'), 1, input.form.appliance, input.form.fault);
    },
  }, {
    channel: owner.context,
    proof: makeProof(owner.context, owner.phone),
    idempotencyKey: randomUUID(),
    form: {
      appliance: { categoryId: catalog.categoryId, modelText: 'WM-1000' },
      fault: { faultIds: [catalog.faultId], description: 'Access test' },
      address: { districtId: catalog.districtId, street: 'ул. Ленина', building: '10', apartment: '5', accessNotes: 'Access test' },
      preferredWindows: [{ from: '2026-12-06T10:00:00.000Z', to: '2026-12-06T12:00:00.000Z' }],
      noCall: false,
      consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
    },
  }));
  const { rows: [r] } = await fixture.migrator.query<{ id: string }>(
    `SELECT id FROM foundation.requests WHERE public_number = $1::bigint`,
    [out.receipt.publicNumber],
  );
  return { requestId: must(r, 'request').id, publicNumber: out.receipt.publicNumber };
}

async function seedAccount(
  fixture: P07Fixture,
  ring: KeyringConfig,
  keySlots: ReturnType<typeof createMemoryKeySlots>,
  options: {
    readonly phone: string;
    readonly provider?: P07Provider;
    readonly connectionId?: string;
    readonly crossMode?: 'ALLOWED' | 'LOCAL_ONLY';
    readonly crossBasis?: 'PLATFORM_UNRESTRICTED' | null;
  },
) {
  const provider = options.provider ?? 'TG';
  const environment = 'SYNTHETIC';
  const connectionId = options.connectionId ?? await seedChannelConnection(fixture, provider, environment);
  const subject = `subj-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = { provider, connectionId, subject, displayName: 'Test Client', environment };
  const e164 = normalizeE164(options.phone);
  const dig = numberDigest(ring, environment, e164);
  const identityId = randomUUID();
  const numberId = randomUUID();
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const rpConsentId = randomUUID();
  await fixture.asRuntime(async (client) => {
    await client.query(`INSERT INTO foundation.phone_identities(id) VALUES ($1)`, [identityId]);
    const ref = { environment: keySlots.environment, requestId: identityId, cellId: numberId, kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ring, Buffer.from(JSON.stringify({ number: e164 }), 'utf8'));
    await keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(`
      INSERT INTO foundation.phone_identity_numbers
        (id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce, number_cipher, number_tag, aad_context)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [numberId, identityId, dig.digest, dig.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext, sealed.authTag, sealed.aadContext]);
    await client.query(`INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject]);
    const crossMode = options.crossMode ?? (provider === 'TG' ? 'ALLOWED' : 'LOCAL_ONLY');
    const crossBasis = options.crossBasis !== undefined ? options.crossBasis : (crossMode === 'ALLOWED' && provider === 'TG' ? 'PLATFORM_UNRESTRICTED' : null);
    await client.query(`
      INSERT INTO foundation.endpoint_bindings
        (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
      VALUES ($1, $2, $3, 1, 'ACTIVE', $4, $5, NULL)`,
    [bindingId, endpointId, identityId, crossMode, crossBasis]);
    await client.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
      SELECT $1, $2, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
        FROM foundation.legal_document_versions v WHERE v.id = $3`,
    [rpConsentId, endpointId, fixture.consentDocumentVersionId, randomUUID()]);
  });
  return { context, identityId, endpointId, bindingId, bindingVersion: 1, requestProcessingConsentId: rpConsentId, crossConsentId: null };
}

async function seedCatalog(fixture: P07Fixture) {
  const { categoryId, faultId } = await createCatalog(fixture);
  const districtId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'Центральный', 1)`,
      [districtId, fixture.cityId, `dist-${districtId.slice(0, 8)}`],
    );
  });
  return {
    districtId,
    categoryId,
    modelId: undefined as unknown as string,
    faultId,
    sourceEntryId: '',
    sourceVersionId: '',
  };
}

const secretHex = (seed: string): string => createHash('sha256').update(seed, 'utf8').digest('hex');

function makeKeyring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-04-kek-2026-01') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-04-hmac-2026-01') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-04-num-2026-01') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-04-code-2026-01') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-04-handle-2026-02') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

p07DatabaseIntegration('P07-04c · client file access, Q04-16 quota, STALE_CLAIM vs NOT_FOUND & Q04-15 detach', () => {
  let fixture: P07Fixture;
  const ring = makeKeyring();
  const keySlots = createMemoryKeySlots();
  const gate = new RevocationRuntimeGate();
  const storage = createTestClientFileStorage();
  const ledger = createTestClientFileLedger();
  const sanitizer = createTestClientFileSanitizer();
  let catalog: Awaited<ReturnType<typeof seedCatalog>>;
  let connectionId: string;
  let wire: Awaited<ReturnType<typeof wireStore>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    await new RevocationReconciler().reconcile(fixture.runtime, createTestRevocationJournal(), gate);
    catalog = await seedCatalog(fixture);
    connectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');
    wire = await wireStore();
  });

  afterAll(async () => {
    await wire.close();
    await fixture.close();
  });

  const makePorts = (overrides?: {
    audit?: ReturnType<typeof createHistoryAudit>;
    limits?: { maxIdentityConcurrentStreams?: number; maxPublicationConcurrentStreams?: number };
    fStorageReader?: (bucket: string, key: string) => Promise<Buffer>;
  }) => ({
    ring,
    keySlots,
    environment: 'SYNTHETIC',
    gate,
    audit: overrides?.audit ?? createHistoryAudit(fixture.runtime),
    journal: createTestRevocationJournal(),
    activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    storage,
    ledger,
    sanitizer,
    quarantineBucket: 'q-bucket',
    sanitizedBucket: 's-bucket',
    ...(overrides?.limits ? { limits: overrides.limits } : {}),
    ...(overrides?.fStorageReader ? { fStorageReader: overrides.fStorageReader } : {}),
  });

  async function getHandle(
    actor: Awaited<ReturnType<typeof seedAccount>>,
  ): Promise<string> {
    const hist = await fixture.asRuntime((c) => readGroupHistory(c, {
      ring, gate,
    }, { context: actor.context, cursor: null, limit: 20 }));
    return must(hist.items[0], 'hist[0]').requestHandle;
  }

  async function attachCFile(
    owner: Awaited<ReturnType<typeof seedAccount>>,
    _requestId: string,
    bytes: Buffer,
  ): Promise<{ intentId: string; fileId: string }> {
    const ports = makePorts();
    const handle = await getHandle(owner);
    const intent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/png',
      declaredBytes: bytes.byteLength,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: intent.intentId,
      rawBytes: bytes,
    });
    const pub = await processAndPublishClientFile(fixture.runtime, ports, intent.intentId);
    expect(pub.state).toBe('READY');
    return { intentId: intent.intentId, fileId: must(pub.fileId, 'fileId') };
  }

  async function seedHybridFCRequest(
    owner: Awaited<ReturnType<typeof seedAccount>>,
    phone: string,
    fBytes: Buffer,
  ): Promise<{ requestId: string; fFileId: string }> {
    const filesDb: FileReservationsFixture = {
      ...fixture,
      reviewer: fixture.staffId,
      city: { cityId: fixture.cityId, cityVersionId: fixture.cityVersionId },
      inTransaction: (run) => fixture.asRuntime(run),
      drainPools: async () => {},
    };
    await fixture.migrator.query(
      `INSERT INTO foundation.file_runtime_epochs(singleton, namespace_id, epoch, mode)
       VALUES (true, $1::uuid, 1, 'ACTIVE')
       ON CONFLICT (singleton) DO NOTHING`,
      [randomUUID()],
    );
    const fBuf = Buffer.alloc(fBytes.length);
    fBytes.copy(fBuf);
    const fSeeded = await seedReadFixture(filesDb, wire, fBuf);
    const sourceEntryId = randomUUID();
    const sourceVersionId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
        VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`, [sourceEntryId, `FORM_${sourceEntryId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.reference_entry_versions
          (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Web Form',clock_timestamp(),'system:p07-04c',NULL)`,
      [sourceVersionId, sourceEntryId]);
      await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1',
        [sourceEntryId, sourceVersionId]);
    });
    const requestId = randomUUID();
    const customerId = randomUUID();
    await fixture.asRuntime(async (tx) => {
      const ids = { contact: randomUUID(), preference: randomUUID(), address: randomUUID(), appliance: randomUUID(), assessment: null };
      const row = await createRequestRow(tx, {
        id: requestId,
        customerId,
        cityId: fixture.cityId,
        cityVersionId: fixture.cityVersionId,
        policyId: fixture.policyId,
        type: 'REPAIR',
        status: 'WAITING_TELEGRAM_LINK',
        revisions: ids,
      });
      const cfg = { ring, keySlots, environment: keySlots.environment };
      await writeContact(tx, cfg, row.id, must(row.current_contact_revision_id, 'contact_rev'), 1, 'MESSENGER', { name: 'F+C Client', phone });
      await writePreference(tx, row.id, must(row.current_preference_revision_id, 'pref_rev'), 1, 'MESSENGER', 'Europe/Moscow', undefined, undefined, []);
      await writeAddress(tx, cfg, row, must(row.current_address_revision_id, 'addr_rev'), 1, {
        districtId: catalog.districtId,
        street: 'ул. Ленина',
        building: '10',
      });
      await writeAppliance(tx, cfg, row.id, must(row.current_appliance_revision_id, 'app_rev'), 1, { categoryId: catalog.categoryId, modelText: 'WM-1000' }, { faultIds: [catalog.faultId], description: 'F+C test' });
      await tx.query(`INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id) VALUES ($1, $2, $3)`,
        [row.id, sourceEntryId, sourceVersionId]);
      await tx.query(`INSERT INTO foundation.request_channel_choices (request_id, provider, catalog_version_id, option_version_id, readiness_basis_id) VALUES ($1, 'TG', $2, $3, $4)`,
        [row.id, randomUUID(), randomUUID(), randomUUID()]);
      const evId = randomUUID();
      await writeEffect(tx, ring, row, {
        actor: { kind: 'F', id: fSeeded.anchor.sessionId },
        command: 'CreateRepair',
        key: randomUUID(),
        target: null,
        match: null,
        body: {},
      }, evId, randomUUID());
      await tx.query(
        `INSERT INTO foundation.request_session_submits
           (request_id, session_id, customer_id, intake_city_id, intake_city_version_id, consent_id, document_id, document_version_id, event_id, submit_command)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid, $8::uuid, $9::uuid, 'CreateRepair')`,
        [row.id, fSeeded.anchor.sessionId, customerId, fixture.cityId, fixture.cityVersionId, fSeeded.anchor.evidenceId, fixture.consentDocumentId, fixture.consentDocumentVersionId, evId],
      );
      await tx.query(
        `INSERT INTO foundation.request_files (request_id, file_id, intent_id, owner_session_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`,
        [row.id, fSeeded.pub, fSeeded.file.intentId, fSeeded.anchor.sessionId],
      );
    });

    const linkPorts: ChannelLinkPorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      policyId: fixture.policyId,
      linkTtlMs: 600_000,
      claimAttempts: 5,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      readiness: () => Promise.resolve({ connectionId }),
      permits: () => Promise.resolve({ platform: true, optIn: true }),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
      syntheticChannel: () => true,
    };
    const linkSession = { sessionId: fSeeded.anchor.sessionId, recheck: () => Promise.resolve(new Date()) };
    const issued = await fixture.asRuntime(async (tx) => {
      const r = await requestRow(tx, requestId, false);
      return issueChannelLink(tx, linkPorts, {
        requestId,
        session: linkSession,
        key: randomUUID(),
        ifMatch: requestRepresentation('F', must(r, 'requestRow'), true).etag,
      });
    });
    const attempt = await fixture.asRuntime((tx) => spendClaimAttempt(tx, linkPorts, {
      linkId: issued.linkId,
      token: issued.token,
      channel: owner.context,
    }));
    await fixture.asRuntime((tx) => claimChannelLink(tx, linkPorts, {
      linkId: issued.linkId,
      token: issued.token,
      channel: owner.context,
      proof: makeProof(owner.context, phone),
      key: randomUUID(),
      acceptedTerms: true,
      consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      attempt,
    }));
    const view = await fixture.asRuntime((tx) => readChannelLink(tx, linkPorts, {
      linkId: issued.linkId,
      requestId,
      session: linkSession,
    }));
    await fixture.asRuntime(async (tx) => {
      const r = await requestRow(tx, requestId, false);
      return confirmChannelLink(tx, linkPorts, {
        linkId: issued.linkId,
        session: linkSession,
        candidateVersion: view.candidateVersion ?? 1,
        pairing: view.pairing ?? '',
        confirmed: true,
        key: randomUUID(),
        ifMatch: requestRepresentation('F', must(r, 'requestRow'), true).etag,
      });
    });
    return { requestId, fFileId: fSeeded.pub };
  }

  it('projects dual-branch (F + C) files in ClientProjection, hides quarantined files, streams with Cache-Control: no-store, and fails closed (503) on audit failure', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030001',
      provider: 'TG',
      connectionId,
    });
    const { requestId, fFileId } = await seedHybridFCRequest(owner, '+79990030001', Buffer.from('synthetic-f-bytes'));

    // C-branch READY file.
    const cBytes = Buffer.from('synthetic-c-image-bytes-1234567890');
    const cFile = await attachCFile(owner, requestId, cBytes);

    // C-branch QUARANTINED (unpublished) file — must NOT appear in ClientProjection.files.
    const ports = makePorts({
      fStorageReader: () => Promise.resolve(Buffer.from('synthetic-f-bytes')),
    });
    const handle = await getHandle(owner);
    const qIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      targetRequestHandle: handle,
      declaredMime: 'image/jpeg',
      declaredBytes: 64,
      consentId: owner.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: qIntent.intentId,
      rawBytes: Buffer.alloc(64, 0x55),
    });

    const clientFilesPort = createClientFilesHttpPort(fixture.runtime, ports);
    const card = await fixture.asRuntime((client) => readClientCard(client, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: clientFilesPort,
    }, { context: owner.context, requestHandle: handle }));

    const fileIds = (card.projection.files ?? []).map((f) => f.id);
    expect(fileIds).toContain(cFile.fileId);
    expect(fileIds).toContain(fFileId);
    expect(fileIds).toHaveLength(2);

    const uiStore = createPgUiActionStore(fixture.runtime);
    const action = await uiStore.issue({
      connectionId, subject: owner.context.subject, actionKind: 'OPEN_FILES_SHEET',
      targetRef: requestId, singleUse: false, ttlSeconds: 900,
    });
    const singleUseAction = await uiStore.issue({
      connectionId, subject: owner.context.subject, actionKind: 'OPEN_FILES_SHEET',
      targetRef: requestId, singleUse: true, ttlSeconds: 900,
    });
    const wrongKindAction = await uiStore.issue({
      connectionId, subject: owner.context.subject, actionKind: 'NAV_MENU',
      targetRef: requestId, singleUse: false, ttlSeconds: 900,
    });
    let attested = true;
    const sheetLedger = {
      ...ports.ledger,
      currentHead: async () => ({ ...(await ports.ledger.currentHead()), attestedAfterRestore: attested }),
    };
    const maxOwner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030009',
      provider: 'MAX',
    });
    let activeSheetContext: P07ChannelContext = owner.context;
    const sheetModule = await Test.createTestingModule({
      controllers: [ClientFilesSheetController],
      providers: [{ provide: CLIENT_FILES_SHEET, useValue: {
        pool: fixture.runtime, ring, gate, audit: ports.audit, ledger: sheetLedger,
        verifyContext: (input: { provider: 'TG' | 'MAX'; connectionId: string; initData: string }) => {
          expect(['TG', 'MAX']).toContain(input.provider);
          return activeSheetContext;
        },
      } }],
    }).compile();
    const sheetApp = sheetModule.createNestApplication();
    try {
      await sheetApp.init();
      const sheetServer = request(sheetApp.getHttpServer() as Server);
      const path = '/api/v1/channels/telegram/miniapp/files/bootstrap';
      const bootstrap = await sheetServer.post(path)
        .set('X-Telegram-Init-Data', 'synthetic-sheet-proof').set('X-Channel-Connection-Id', connectionId)
        .send({ actionToken: action.token }).expect('Cache-Control', 'no-store').expect(200);
      const dto = bootstrap.body as { requestHandle: string; files: unknown };
      expect(typeof dto.requestHandle).toBe('string');
      expect(dto.files).toEqual(card.projection.files);
      await sheetServer.post(`${path}?requestId=${requestId}`)
        .send({ actionToken: action.token }).expect('Cache-Control', 'no-store').expect(400);
      await sheetServer.post(path)
        .set('X-Telegram-Init-Data', 'synthetic-sheet-proof').set('X-Channel-Connection-Id', connectionId)
        .send({ actionToken: singleUseAction.token }).expect('Cache-Control', 'no-store').expect(404);
      await sheetServer.post(path)
        .set('X-Telegram-Init-Data', 'synthetic-sheet-proof').set('X-Channel-Connection-Id', connectionId)
        .send({ actionToken: wrongKindAction.token }).expect('Cache-Control', 'no-store').expect(404);
      // Foreign connectionId / subject mismatch in verifyContext -> 403 CHANNEL_ORIGIN_REQUIRED or 404.
      activeSheetContext = { ...owner.context, subject: 'foreign-subject' };
      await sheetServer.post(path)
        .set('X-Telegram-Init-Data', 'synthetic-sheet-proof').set('X-Channel-Connection-Id', connectionId)
        .send({ actionToken: action.token }).expect('Cache-Control', 'no-store').expect(404);
      // Unattested ledger -> 503 DEPENDENCY_UNAVAILABLE.
      activeSheetContext = owner.context;
      attested = false;
      await sheetServer.post(path)
        .set('X-Telegram-Init-Data', 'synthetic-sheet-proof').set('X-Channel-Connection-Id', connectionId)
        .send({ actionToken: action.token }).expect('Cache-Control', 'no-store').expect(503);
      attested = true;
      // MAX platform with X-Max-Init-Data and foreign/empty request access -> 404 when no grant, or 200 when action belongs to MAX.
      activeSheetContext = maxOwner.context;
      const maxAction = await uiStore.issue({
        connectionId: maxOwner.context.connectionId, subject: maxOwner.context.subject, actionKind: 'OPEN_FILES_SHEET',
        targetRef: requestId, singleUse: false, ttlSeconds: 900,
      });
      // maxOwner has no access to owner's requestId -> 404 NOT_FOUND from authorizeClientRead.
      await sheetServer.post('/api/v1/channels/max/miniapp/files/bootstrap')
        .set('X-Max-Init-Data', 'synthetic-max-proof').set('X-Channel-Connection-Id', maxOwner.context.connectionId)
        .send({ actionToken: maxAction.token }).expect('Cache-Control', 'no-store').expect(404);
      let rejectInitData = false;
      activeSheetContext = owner.context;
      const authProbeModule = await Test.createTestingModule({
        controllers: [ClientFilesSheetController],
        providers: [{ provide: CLIENT_FILES_SHEET, useValue: {
          pool: fixture.runtime, ring, gate, audit: ports.audit, ledger: sheetLedger,
          verifyContext: () => {
            if (rejectInitData) { throw new Error('Telegram initData invalid'); }
            return activeSheetContext;
          },
        } }],
      }).compile();
      const authProbeApp = authProbeModule.createNestApplication();
      authProbeApp.useGlobalFilters(new ClientHistoryProblemFilter());
      try {
        await authProbeApp.init();
        const probeServer = request(authProbeApp.getHttpServer() as Server);
        rejectInitData = true;
        await probeServer.post(path)
          .set('X-Telegram-Init-Data', 'bad-signature').set('X-Channel-Connection-Id', connectionId)
          .send({ actionToken: action.token }).expect('Cache-Control', 'no-store').expect(401);
        await probeServer.post(path)
          .set('Content-Type', 'application/json')
          .set('X-Telegram-Init-Data', 'bad-signature').set('X-Channel-Connection-Id', connectionId)
          .send('{broken-json').expect('Cache-Control', 'no-store').expect(400);
      } finally { await authProbeApp.close(); }
      await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
        context: owner.context, requestHandle: dto.requestHandle, fileId: cFile.fileId,
      })).resolves.toMatchObject({ id: cFile.fileId });
    } finally { await sheetApp.close(); }

    // Metadata -> Claim -> Admit for C-file.
    const meta = await authorizeClientFileMetadata(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
    });
    expect(meta.sourceKind).toBe('C');
    expect(meta.bytes).toBe(cBytes.byteLength);

    const claim = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
    });
    const streamed = await admitClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
      claimId: claim.claimId,
      claimSecret: claim.claimSecret,
    });
    expect(streamed.bytes.equals(cBytes)).toBe(true);

    // HTTP streamFileContent sets Cache-Control: no-store.
    await releaseClientFileReadClaim(fixture.runtime, {
      claimId: claim.claimId,
      issueGeneration: claim.issueGeneration,
      reason: 'CLOSED',
    });
    const claim2 = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
    });
    const controller = new ClientHistoryController({
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientFiles: clientFilesPort,
      resolveChannelContext: () => owner.context,
    });
    const headers: Record<string, string> = {};
    const mockReq = {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(handle)}/files/${cFile.fileId}/content?claimId=${claim2.claimId}`,
      headers: { 'x-file-claim-secret': claim2.claimSecret },
    } as unknown as IncomingMessage;
    const mockResObj = {
      statusCode: 0,
      setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
      writeHead(code: number) { mockResObj.statusCode = code; return mockResObj; },
      end() {},
    };
    await controller.handle(mockReq, mockResObj as unknown as ServerResponse);
    expect(mockResObj.statusCode).toBe(200);
    expect(headers['cache-control']).toBe('no-store');
    await releaseClientFileReadClaim(fixture.runtime, {
      claimId: claim2.claimId,
      issueGeneration: claim2.issueGeneration,
      reason: 'CLOSED',
    });

    // Audit failure -> 503 DEPENDENCY_UNAVAILABLE on authorizeClientFileMetadata & claimClientFileRead.
    const failingAudit = {
      ...ports.audit,
      record() {
        const err = new Error('Audit unavailable') as Error & { code?: string; status?: number };
        err.code = 'DEPENDENCY_UNAVAILABLE';
        err.status = 503;
        return Promise.reject(err);
      },
    };
    const failPorts = makePorts({ audit: failingAudit });
    await expect(authorizeClientFileMetadata(fixture.runtime, failPorts, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
    })).rejects.toMatchObject({ status: 503 });
    await expect(claimClientFileRead(fixture.runtime, failPorts, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
    })).rejects.toMatchObject({ status: 503 });
  });

  it('enforces Q04-16 concurrency quota ACCESS_LIMIT (429) and releaseClientFileReadClaim with immutable issue_generation', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030002',
      provider: 'TG',
      connectionId,
    });
    const { requestId } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990030002',
    });
    const f1 = await attachCFile(owner, requestId, Buffer.from('file-one-bytes'));
    const f2 = await attachCFile(owner, requestId, Buffer.from('file-two-bytes'));
    const handle = await getHandle(owner);
    const ports = makePorts({ limits: { maxIdentityConcurrentStreams: 1 } });

    const c1 = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: f1.fileId,
    });

    // Same (publication_id, reader_identity_id) -> ACCESS_LIMIT (429).
    await expect(claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: f1.fileId,
    })).rejects.toMatchObject({ code: 'ACCESS_LIMIT', status: 429 });

    // Different file but maxIdentityConcurrentStreams = 1 -> ACCESS_LIMIT (429).
    await expect(claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: f2.fileId,
    })).rejects.toMatchObject({ code: 'ACCESS_LIMIT', status: 429 });

    // Wrong issueGeneration does NOT release claim.
    const badRel = await releaseClientFileReadClaim(fixture.runtime, {
      claimId: c1.claimId,
      issueGeneration: c1.issueGeneration + 99,
      reason: 'CLOSED',
    });
    expect(badRel.released).toBe(false);

    // Exact issueGeneration releases claim and frees quota.
    const okRel = await releaseClientFileReadClaim(fixture.runtime, {
      claimId: c1.claimId,
      issueGeneration: c1.issueGeneration,
      reason: 'CLOSED',
    });
    expect(okRel.released).toBe(true);

    const c2 = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: f2.fileId,
    });
    expect(c2.claimId).toBeTruthy();
  });

  it('distinguishes STALE_CLAIM (409) vs NOT_FOUND (404) across forged claims, leave-and-rejoin membership_id, fenced_at, and uploader owner_consent_id withdrawal', async () => {
    const ports = makePorts();
    const invPorts = { ring, keySlots, gate, audit: ports.audit, journal: ports.journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const grpPorts = { ring, keySlots, gate, audit: ports.audit, journal: ports.journal };

    const ownerA = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030003',
      provider: 'TG',
      connectionId,
    });
    const memberB = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030004',
      provider: 'TG',
      connectionId,
    });
    const outsider = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030005',
      provider: 'TG',
      connectionId,
    });

    const inv1 = await inviteToGroup(fixture.runtime, invPorts, {
      context: ownerA.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79990030004',
      idempotencyKey: randomUUID(),
    });
    if (!inv1.replayed) {
      await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: memberB.context, proof: makeProof(memberB.context, '+79990030004') },
        token: inv1.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      });
    }

    const visA0 = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, ownerA.context));
    await updateVisibilitySettings(fixture.runtime, ports.audit, ring, gate, ports.journal, {
      context: ownerA.context,
      ifMatch: visA0.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: false,
      },
    });

    const { requestId: reqA } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...ownerA,
      phone: '+79990030003',
    });
    const fileA = await attachCFile(ownerA, reqA, Buffer.from('owner-file-a'));

    // Member B uploads F_B under B's consent C_B.
    const handleB = await getHandle(memberB);
    const intentB = await createClientFileIntent(fixture.runtime, ports, {
      context: memberB.context,
      targetRequestHandle: handleB,
      declaredMime: 'image/png',
      declaredBytes: 12,
      consentId: memberB.requestProcessingConsentId,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: memberB.context,
      intentId: intentB.intentId,
      rawBytes: Buffer.from('member-fileb'),
    });
    const pubB = await processAndPublishClientFile(fixture.runtime, ports, intentB.intentId);
    expect(pubB.state).toBe('READY');
    const fileBId = must(pubB.fileId, 'pubB.fileId');

    // Claim for F_A by member B before leave-and-rejoin.
    const claimA_oldMembership = await claimClientFileRead(fixture.runtime, ports, {
      context: memberB.context,
      requestHandle: handleB,
      fileId: fileA.fileId,
    });

    // Forged secret or outsider using B's claim -> NOT_FOUND (404).
    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: memberB.context,
      requestHandle: handleB,
      fileId: fileA.fileId,
      claimId: claimA_oldMembership.claimId,
      claimSecret: 'forged-secret-value-at-least-16-chars',
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: outsider.context,
      requestHandle: handleB,
      fileId: fileA.fileId,
      claimId: claimA_oldMembership.claimId,
      claimSecret: claimA_oldMembership.claimSecret,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Leave and rejoin -> new membership_id; old claim -> STALE_CLAIM (409).
    const grpNow = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, ownerA.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: ownerA.context,
      targetIdentityId: memberB.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grpNow.compositionVersion,
      confirm: true,
    });
    const grpAfterRem = await fixture.asRuntime((c) => getMyGroup(c, grpPorts, ownerA.context));
    const inv2 = await inviteToGroup(fixture.runtime, invPorts, {
      context: ownerA.context,
      destinationKind: grpAfterRem.groupId ? 'EXISTING_GROUP' : 'NEW_GROUP',
      ...(grpAfterRem.groupId ? { groupId: grpAfterRem.groupId, ifMatch: grpAfterRem.compositionVersion } : {}),
      targetNumber: '+79990030004',
      idempotencyKey: randomUUID(),
    });
    if (!inv2.replayed) {
      await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: memberB.context, proof: makeProof(memberB.context, '+79990030004') },
        token: inv2.linkToken,
        ifMatch: String(grpAfterRem.stateVersion),
        idempotencyKey: randomUUID(),
      });
    }

    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: memberB.context,
      requestHandle: handleB,
      fileId: fileA.fileId,
      claimId: claimA_oldMembership.claimId,
      claimSecret: claimA_oldMembership.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });

    // Release old claim so B can claim F_B.
    await releaseClientFileReadClaim(fixture.runtime, {
      claimId: claimA_oldMembership.claimId,
      issueGeneration: claimA_oldMembership.issueGeneration,
      reason: 'CLOSED',
    });

    // Owner A claims F_B, then member B withdraws C_B -> F_B claim gets STALE_CLAIM, new metadata/claim gets NOT_FOUND,
    // F_B is hidden from ClientProjection.files, while request A & F_A remain accessible!
    const handleA = await getHandle(ownerA);
    const claimB_byA = await claimClientFileRead(fixture.runtime, ports, {
      context: ownerA.context,
      requestHandle: handleA,
      fileId: fileBId,
    });
    await fixture.migrator.query(`
      INSERT INTO foundation.consent_records
        (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, supersedes_id, evidence_ref)
      SELECT $1::uuid, $2::uuid, document_id, document_version_id, purpose, 'REVOKED', legal_basis, source, id, $4::uuid
        FROM foundation.consent_records WHERE id = $3::uuid`,
    [randomUUID(), memberB.endpointId, memberB.requestProcessingConsentId, randomUUID()]);

    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: ownerA.context,
      requestHandle: handleA,
      fileId: fileBId,
      claimId: claimB_byA.claimId,
      claimSecret: claimB_byA.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });

    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: ownerA.context,
      requestHandle: handleA,
      fileId: fileBId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(claimClientFileRead(fixture.runtime, ports, {
      context: ownerA.context,
      requestHandle: handleA,
      fileId: fileBId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const cardA = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
    }, { context: ownerA.context, requestHandle: handleA }));
    expect((cardA.projection.files ?? []).map((f) => f.id)).toEqual([fileA.fileId]);

    // Test fenced_at -> STALE_CLAIM and FENCED_ACK release.
    const claimA_byA = await claimClientFileRead(fixture.runtime, ports, {
      context: ownerA.context,
      requestHandle: handleA,
      fileId: fileA.fileId,
    });
    await fixture.asRuntime((c) => fenceClientFileGrantsForConsent(c, ownerA.requestProcessingConsentId));
    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: ownerA.context,
      requestHandle: handleA,
      fileId: fileA.fileId,
      claimId: claimA_byA.claimId,
      claimSecret: claimA_byA.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });
    const ack = await releaseClientFileReadClaim(fixture.runtime, {
      claimId: claimA_byA.claimId,
      issueGeneration: claimA_byA.issueGeneration,
      reason: 'FENCED_ACK',
    });
    expect(ack.released).toBe(true);
  });

  it('supports Q04-15 DetachRequestFile for both C and F without touching request_files or requests.row_version', async () => {
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030006',
      provider: 'TG',
      connectionId,
    });
    const { requestId, fFileId } = await seedHybridFCRequest(owner, '+79990030006', Buffer.from('detach-f-bytes'));
    const ports = makePorts();
    const cFile = await attachCFile(owner, requestId, Buffer.from('detach-c-bytes'));

    const { rows: [beforeReq] } = await fixture.migrator.query<{ row_version: number }>(
      `SELECT row_version FROM foundation.requests WHERE id = $1::uuid`,
      [requestId],
    );

    const handle0 = await getHandle(owner);
    const card = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
    }, { context: owner.context, requestHandle: handle0 }));

    const handle = card.projection.requestHandle;

    // Active claim on C-file gets fenced on detach -> STALE_CLAIM.
    const activeClaim = await claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
    });

    const detachJournal = new LocalDurableRevocationJournal();
    const detachCKey = randomUUID();
    const detC = await detachClientRequestFile(fixture.runtime, { ring, gate, journal: detachJournal }, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
      ifMatch: card.etag,
      idempotencyKey: detachCKey,
    });
    expect(detC.replayed).toBe(false);
    expect(detC.sourceKind).toBe('C');

    // Replay detach C.
    const detCReplay = await detachClientRequestFile(fixture.runtime, { ring, gate, journal: detachJournal }, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
      ifMatch: card.etag,
      idempotencyKey: detachCKey,
    });
    expect(detCReplay.replayed).toBe(true);

    // Active claim on detached C-file -> STALE_CLAIM.
    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: handle,
      fileId: cFile.fileId,
      claimId: activeClaim.claimId,
      claimSecret: activeClaim.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });

    // Detach F-file (Q04-15): request_files row stays intact, request_file_client_detachments inserted.
    const detF = await detachClientRequestFile(fixture.runtime, { ring, gate, journal: detachJournal }, {
      context: owner.context,
      requestHandle: handle,
      fileId: fFileId,
      ifMatch: card.etag,
      idempotencyKey: randomUUID(),
    });
    expect(detF.replayed).toBe(false);
    expect(detF.sourceKind).toBe('F');

    const { rows: [fStillThere] } = await fixture.migrator.query<{ file_id: string }>(
      `SELECT file_id FROM foundation.request_files WHERE request_id = $1::uuid AND file_id = $2::uuid`,
      [requestId, fFileId],
    );
    expect(fStillThere?.file_id).toBe(fFileId);

    const { rows: [afterReq] } = await fixture.migrator.query<{ row_version: number }>(
      `SELECT row_version FROM foundation.requests WHERE id = $1::uuid`,
      [requestId],
    );
    expect(afterReq?.row_version).toBe(beforeReq?.row_version);
  });

  it('enforces files_visible=false, LOCAL_ONLY, admit STALE_CLAIM on settings_version/cross_basis/foreign handle, HTTP /metadata /claim /detach confirm(428), and concurrent F-detach', async () => {
    const { Readable } = await import('node:stream');
    const { dispatchClientHttpRequest } = await import('../src/history/http/client-routes.js');
    const { getVisibilitySettings, updateVisibilitySettings } = await import('../src/history/access/settings.js');
    const { sealClientHandle } = await import('../src/requests/crypto/client-handle.js');

    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030010',
      provider: 'TG',
      connectionId,
    });
    const member = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030011',
      provider: 'TG',
      connectionId,
    });
    const localOnlyReader = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030012',
      provider: 'MAX',
      crossMode: 'LOCAL_ONLY',
      crossBasis: null,
    });

    const ports = makePorts();
    const journal = createTestRevocationJournal();
    const invPorts = { ring, keySlots, gate, audit: ports.audit, journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY };
    const { requestId, fFileId } = await seedHybridFCRequest(owner, '+79990030010', Buffer.from('f-edge-bytes', 'utf8'));
    const cFile = await attachCFile(owner, requestId, Buffer.from('access-edge-test', 'utf8'));

    // Form group with TG member.
    const issued = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: '+79990030011',
      idempotencyKey: randomUUID(),
    });
    if (!issued.replayed) {
      await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: member.context, proof: makeProof(member.context, '+79990030011') },
        token: issued.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      });
    }

    // 1. LOCAL_ONLY MAX endpoint cannot read TG owner's request.
    const localOnlyHandle = sealClientHandle(ring, {
      requestId,
      ownerIdentityId: owner.identityId,
      accessEpoch: '1',
    }, {
      readerIdentityId: localOnlyReader.identityId,
      readerEndpointId: localOnlyReader.endpointId,
      purpose: 'CARD_READ',
    });
    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: localOnlyReader.context,
      requestHandle: localOnlyHandle,
      fileId: cFile.fileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // 2. Enable filesVisible=true first, get fresh memberHandle, claim as member, then flip filesVisible=false (changes settings_version!).
    const vis0 = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, ports.audit, ring, gate, journal, {
      context: owner.context,
      ifMatch: vis0.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: false,
      },
    });
    const memberHandle = await getHandle(member);
    const memberClaim = await claimClientFileRead(fixture.runtime, ports, {
      context: member.context,
      requestHandle: memberHandle,
      fileId: cFile.fileId,
    });

    // Foreign requestHandle on admitClientFileRead -> 404 NOT_FOUND.
    const otherOwner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990030019',
      provider: 'TG',
      connectionId,
    });
    const otherReq = await seedHybridFCRequest(otherOwner, '+79990030019', Buffer.from('f-other-bytes', 'utf8'));
    const foreignHandle = sealClientHandle(ring, {
      requestId: otherReq.requestId,
      ownerIdentityId: otherOwner.identityId,
      accessEpoch: '1',
    }, {
      readerIdentityId: member.identityId,
      readerEndpointId: member.endpointId,
      purpose: 'CARD_READ',
    });
    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: member.context,
      requestHandle: foreignHandle,
      fileId: cFile.fileId,
      claimId: memberClaim.claimId,
      claimSecret: memberClaim.claimSecret,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const vis = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, ports.audit, ring, gate, journal, {
      context: owner.context,
      ifMatch: vis.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: false,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: false,
      },
    });

    const hiddenMemberHandle = await getHandle(member);
    const hiddenCard = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
    }, { context: member.context, requestHandle: hiddenMemberHandle }));
    expect(hiddenCard.projection.files).toBeNull();

    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: member.context,
      requestHandle: hiddenMemberHandle,
      fileId: cFile.fileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(claimClientFileRead(fixture.runtime, ports, {
      context: member.context,
      requestHandle: hiddenMemberHandle,
      fileId: cFile.fileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Existing claim fails with 409 STALE_CLAIM on files_visible=false / settings_version change.
    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: member.context,
      requestHandle: memberHandle,
      fileId: cFile.fileId,
      claimId: memberClaim.claimId,
      claimSecret: memberClaim.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });

    // Restore filesVisible=true (settings_version is now 3, while memberClaim was issued at version 1 -> still 409 STALE_CLAIM!).
    const vis2 = await fixture.asRuntime((c) => getVisibilitySettings(c, gate, owner.context));
    await updateVisibilitySettings(fixture.runtime, ports.audit, ring, gate, journal, {
      context: owner.context,
      ifMatch: vis2.settingsETag,
      idempotencyKey: randomUUID(),
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: true,
        notifyOthers: false,
      },
    });
    await expect(admitClientFileRead(fixture.runtime, ports, {
      context: member.context,
      requestHandle: memberHandle,
      fileId: cFile.fileId,
      claimId: memberClaim.claimId,
      claimSecret: memberClaim.claimSecret,
    })).rejects.toMatchObject({ code: 'STALE_CLAIM', status: 409 });

    // 3. HTTP /metadata, /claim, /detach without confirm (428 PRECONDITION_REQUIRED).
    const deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
      resolveChannelContext: () => owner.context,
    };
    const callHttp = async (
      method: string,
      url: string,
      body?: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) => {
      const payload = body ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
      const req = Object.assign(Readable.from(payload), {
        method,
        url,
        headers: {
          'x-channel-provider': owner.context.provider,
          'x-channel-connection-id': owner.context.connectionId,
          'x-channel-subject': owner.context.subject,
          'x-channel-environment': owner.context.environment,
          'idempotency-key': randomUUID(),
          'content-type': 'application/json',
          ...extraHeaders,
        },
      });
      const resObj = {
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: '',
        setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
        end(chunk?: string | Buffer) { if (chunk !== undefined) { this.body += chunk.toString(); } },
      };
      await dispatchClientHttpRequest(
        deps,
        req as never,
        resObj as never,
      );
      const parsed = resObj.body ? JSON.parse(resObj.body) as { data?: Record<string, unknown> } : {};
      return { statusCode: resObj.statusCode, json: parsed.data ?? {} };
    };

    const freshOwnerHandle = await getHandle(owner);
    const metaRes = await callHttp('GET', `/api/v1/client/requests/${encodeURIComponent(freshOwnerHandle)}/files/${cFile.fileId}/metadata`);
    expect(metaRes.statusCode).toBe(200);
    expect(metaRes.json['id']).toBe(cFile.fileId);

    const claimRes = await callHttp('POST', `/api/v1/client/requests/${encodeURIComponent(freshOwnerHandle)}/files/${cFile.fileId}/claim`, {});
    expect(claimRes.statusCode).toBe(200);
    expect(typeof claimRes.json['claimId']).toBe('string');

    const ownerCard = await fixture.asRuntime((c) => readClientCard(c, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: ports.audit,
      clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
    }, { context: owner.context, requestHandle: freshOwnerHandle }));

    await expect(callHttp(
      'POST',
      `/api/v1/client/requests/${encodeURIComponent(freshOwnerHandle)}/files/${cFile.fileId}/detach`,
      {},
      { 'if-match': ownerCard.etag },
    )).rejects.toMatchObject({ code: 'PRECONDITION_REQUIRED', status: 428 });

    // 4. Concurrent DetachRequestFile on F-file -> one succeeds (200), one returns NOT_FOUND (404), no 500.
    const detachJournal = new LocalDurableRevocationJournal();
    const [d1, d2] = await Promise.allSettled([
      detachClientRequestFile(fixture.runtime, { ring, gate, journal: detachJournal }, {
        context: owner.context,
        requestHandle: freshOwnerHandle,
        fileId: fFileId,
        ifMatch: ownerCard.etag,
        idempotencyKey: randomUUID(),
      }),
      detachClientRequestFile(fixture.runtime, { ring, gate, journal: detachJournal }, {
        context: owner.context,
        requestHandle: freshOwnerHandle,
        fileId: fFileId,
        ifMatch: ownerCard.etag,
        idempotencyKey: randomUUID(),
      }),
    ]);
    const statuses = [d1, d2].map((r) => (r.status === 'fulfilled' ? 200 : (r.reason as { status?: number }).status ?? 500));
    expect(statuses.sort()).toEqual([200, 404]);
  });

  it('keeps pre-submit 04c draft/quarantine/ready files invisible (NOT_FOUND) to MANAGER staff file-access reads before submitChannel', async () => {
    const ports = makePorts();
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040001',
      provider: 'TG',
      connectionId,
    });
    const otherReq = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
      ...owner,
      phone: '+79990040001',
    });
    const otherHist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, {
      context: owner.context,
      cursor: null,
      limit: 20,
    }));
    const otherHandle = must(otherHist.items[0], 'otherHist[0]').requestHandle;

    const draft = await openClientIntakeDraft(fixture.runtime, {
      ring,
      keySlots,
      gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    }, {
      context: owner.context,
      proof: makeProof(owner.context, '+79990040001'),
      documentVersionId: fixture.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });

    const draftIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 128,
      idempotencyKey: randomUUID(),
    });
    const quarantineIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: 128,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: quarantineIntent.intentId,
      rawBytes: Buffer.alloc(128, 0x11),
    });
    const readyIntent = await createClientFileIntent(fixture.runtime, ports, {
      context: owner.context,
      draftId: draft.draftId,
      declaredMime: 'image/jpeg',
      declaredBytes: 128,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fixture.runtime, ports, {
      context: owner.context,
      intentId: readyIntent.intentId,
      rawBytes: Buffer.alloc(128, 0x22),
    });
    const readyPub = await processAndPublishClientFile(fixture.runtime, ports, readyIntent.intentId);
    expect(readyPub.state).toBe('READY');
    expect(readyPub.attachedRequestId).toBeNull();
    const readyFileId = must(readyPub.fileId, 'readyPub.fileId');

    // Pre-submit 04c draft/quarantine/ready intents have no request_client_files / request_files / file_publications rows
    // and are invisible (NOT_FOUND 404) to metadata/claim reads before submitChannel.
    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: otherHandle,
      fileId: readyFileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(claimClientFileRead(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: otherHandle,
      fileId: readyFileId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: otherHandle,
      fileId: draftIntent.intentId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(authorizeClientFileMetadata(fixture.runtime, ports, {
      context: owner.context,
      requestHandle: otherHandle,
      fileId: quarantineIntent.intentId,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    const { rows: attachedRows } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.request_client_files WHERE intent_id = ANY($1::uuid[])`,
      [[draftIntent.intentId, quarantineIntent.intentId, readyIntent.intentId]],
    );
    expect(Number(attachedRows[0]?.count ?? 0)).toBe(0);
    const { rows: staffFileRows } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text FROM foundation.request_files WHERE intent_id = ANY($1::uuid[])`,
      [[draftIntent.intentId, quarantineIntent.intentId, readyIntent.intentId]],
    );
    expect(Number(staffFileRows[0]?.count ?? 0)).toBe(0);
    expect(otherReq.requestId).toBeTruthy();

    // R2-P2-10: Exercise real staff/F file-access (readReadyMetadata, openReadyStream) and captureReadyPreliminaryFiles
    // against pre-submit 04c draft/quarantine/ready intentIds and readyFileId -> all reject with NOT_FOUND.
    await fixture.migrator.query(
      `INSERT INTO foundation.file_runtime_epochs (singleton, namespace_id, epoch, mode)
       VALUES (true, $1::uuid, 1, 'ACTIVE')
       ON CONFLICT (singleton) DO NOTHING`,
      [randomUUID()],
    );
    const { rows: [epochRow] } = await fixture.migrator.query<{ namespace_id: string; epoch: string }>(
      `SELECT namespace_id, epoch::text FROM foundation.file_runtime_epochs WHERE singleton = true`,
    );
    const activeEpoch = { namespace: must(epochRow, 'epochRow').namespace_id, epoch: BigInt(must(epochRow, 'epochRow').epoch) };
    const filesFixture: FileReservationsFixture = {
      ...fixture,
      reviewer: fixture.staffId,
      city: { cityId: fixture.cityId, cityVersionId: fixture.cityVersionId },
      inTransaction: (run) => fixture.asRuntime(run),
      drainPools: async () => { await Promise.all([fixture.runtime.end(), fixture.migrator.end()]); },
    };
    const wire = await wireStore();
    try {
      const fOwner = await newConsentedAnchor(filesFixture);
      const policy = accessPolicy();
      const budget = createFileReadBudget({
        mode: 'local-synthetic',
        namespace: activeEpoch.namespace,
        singleProcess: true,
        maxBufferedBytes: policy.maxBufferedBytes,
        maxActiveStreams: policy.maxActiveStreams,
        maxLiveOperationsPerOwner: 4,
      });
      const access: AccessContext = {
        pool: fixture.runtime,
        epoch: activeEpoch,
        storage: wire.storage,
        policy,
        budget,
      };
      const fSession = proof(fOwner);

      for (const targetId of [draftIntent.intentId, quarantineIntent.intentId, readyIntent.intentId, readyFileId]) {
        await expect(readReadyMetadata(access, { session: fSession, intentId: targetId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(openReadyStream(access, { session: fSession, intentId: targetId, signal: signal() })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }

      await expect(fixture.asRuntime(async (client) => {
        const attachmentRuntime = await lockAttachmentRuntime(client, {
          epoch: activeEpoch,
          policy: {
            mode: 'local-synthetic',
            expiresAt: new Date(Date.now() + 120_000),
            maxAccessAgeMs: 120_000,
            maxFiles: 4,
            maxBytes: 65_536,
          },
        });
        return await captureReadyPreliminaryFiles(client, attachmentRuntime, {
          session: fSession,
          consentEvidenceId: fOwner.evidenceId,
          consentDocumentVersionId: fixture.consentDocumentVersionId,
          fileIds: [readyFileId],
        });
      })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await wire.close();
    }
  });

  it('rejects detachClientRequestFile on terminal CLOSED and CANCELLED requests with NOT_FOUND (404)', async () => {
    const ports = makePorts();
    const journal = new LocalDurableRevocationJournal();
    const owner = await seedAccount(fixture, ring, keySlots, {
      phone: '+79990040002',
      provider: 'TG',
      connectionId,
    });

    for (const terminalStatus of ['CLOSED', 'CANCELLED'] as const) {
      const { requestId, publicNumber } = await seedFullChannelRequest(fixture, ring, keySlots, catalog, {
        ...owner,
        phone: '+79990040002',
      });
      const hist = await fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, {
        context: owner.context,
        cursor: null,
        limit: 20,
      }));
      const handle0 = must(hist.items.find((i) => i.publicNumber === publicNumber), 'open item').requestHandle;
      const intent = await createClientFileIntent(fixture.runtime, ports, {
        context: owner.context,
        targetRequestHandle: handle0,
        declaredMime: 'image/jpeg',
        declaredBytes: 128,
        consentId: owner.requestProcessingConsentId,
        idempotencyKey: randomUUID(),
      });
      await uploadClientFileAttempt(fixture.runtime, ports, {
        context: owner.context,
        intentId: intent.intentId,
        rawBytes: Buffer.alloc(128, 0x44),
      });
      const pub = await processAndPublishClientFile(fixture.runtime, ports, intent.intentId);
      const fileId = must(pub.fileId, 'pub.fileId');

      const card = await fixture.asRuntime((c) => readClientCard(c, {
        ring,
        keySlots,
        environment: 'SYNTHETIC',
        gate,
        audit: ports.audit,
        clientFiles: createClientFilesHttpPort(fixture.runtime, ports),
      }, { context: owner.context, requestHandle: handle0 }));

      await fixture.asRuntime(async (tx) => {
        const { rows: [reqRow] } = await tx.query<{
          id: string;
          public_number: string;
          customer_id: string;
          city_id: string;
          intake_city_version_id: string;
          intake_policy_revision_id: string;
          workflow_package_id: string;
          type: string;
          status: string;
          row_version: number;
        }>(
          `UPDATE foundation.requests SET status = $2, row_version = row_version + 1 WHERE id = $1::uuid
           RETURNING id, public_number::text, customer_id, city_id, intake_city_version_id, intake_policy_revision_id, workflow_package_id, type, status, row_version`,
          [requestId, terminalStatus],
        );
        const checkedReq = must(reqRow, 'reqRow');
        await writeEffect(tx, ring, {
          ...checkedReq,
          public_number: checkedReq.public_number,
          type: checkedReq.type as 'REPAIR',
          status: terminalStatus,
          current_contact_revision_id: null,
          current_preference_revision_id: null,
          current_address_revision_id: null,
          current_appliance_revision_id: null,
          current_assessment_id: null,
        }, {
          actor: { kind: 'STAFF', id: fixture.staffId },
          command: 'ReadyForDispatch',
          key: randomUUID(),
          target: requestId,
          match: String(checkedReq.row_version - 1),
          body: {},
        }, randomUUID(), randomUUID());
      });

      await expect(detachClientRequestFile(fixture.runtime, { ring, gate, journal }, {
        context: owner.context,
        requestHandle: card.projection.requestHandle,
        fileId,
        ifMatch: card.etag,
        idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }
  });
});
