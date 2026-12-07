/**
 * P07-ADM-UI · CRM «Настройки и справочники → Клиентские каналы» (docs/P07-ADM-UI-SPEC.md).
 * Rendered with `react-dom/server` `renderToStaticMarkup` in Vitest `environment: 'node'`.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Access, ChannelAdminCapability, Identity } from '../app/crm/access/api';
import {
  ChannelCatalogSection,
  ChannelConnectionCreateForm,
  ChannelConnectionDetailPanel,
  ChannelOptionCard,
  ChannelPolicySection,
  CustomerChannels,
  CustomerChannelsModalDialog,
  MAINTENANCE_A_OFF_NOTICE,
  MAINTENANCE_MODE_NOTE,
  SUSPEND_NOTE,
  TG_FROZEN_BADGE,
  canEnableMaintenance,
  channelOptionFreezeGuard,
  connectionReadinessStatus,
  createCustomerChannelsController,
  liveAcceptanceStartEligibility,
  modalKey,
  resolveLiveBindingAnchor,
  validateCatalogDraftFreeze,
} from '../app/crm/access/customer-channels';
import {
  CHANNEL_PAYLOAD_BYTES,
  CHANNEL_PROBLEM_BYTES,
  CustomerChannelsProblem,
  channelDisplayLabel,
  channelExternalConnectionId,
  channelHex64,
  channelIsoUtc,
  channelReason,
  channelSecretRef,
  createCustomerChannelsIO,
  decodeAppliedOutcome,
  decodeChannelConnectionDetail,
  decodeChannelConnectionList,
  decodeChannelOptionsCatalog,
  decodeChannelOptionsHistory,
  decodeChannelPolicy,
  decodeReadinessBlocker,
  decodeValidateChannelPublication,
  hasChannelAdmin,
  parseChannelEtag,
  validateCapabilityEvidenceInput,
  validatePolicyInput,
  type ChannelCapabilityEvidenceDTO,
  type ChannelConnectionDetailDTO,
  type ChannelConnectionSummaryDTO,
  type ChannelOptionsCatalogDTO,
  type ChannelOptionsHistoryDTO,
  type ChannelPolicyDTO,
  type CustomerChannelsIO,
  type StartChannelLiveAcceptanceBody,
  type UpdateChannelOptionDraftBody,
} from '../app/crm/access/customer-channels-client';
import { P03Desk, p03Tabs } from '../app/crm/access/management';
import type { Read, WriteCommand } from '../app/crm/access/management-ui';
import type { Snapshot } from '../app/crm/access/workspace';

const STAFF_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ROLE_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
const CONN_VK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN_TG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REV_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EV_SERVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const EV_INTERACTIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const EV_BINDING_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const EV_BINDING_NEW_ID = '99999999-9999-4999-8999-999999999999';
const RUN_ID = '12121212-1212-4121-8121-121212121212';
const ACC_ID = '13131313-1313-4131-8131-131313131313';
const CATALOG_ID = '14141414-1414-4141-8141-141414141414';
const OPT_TG_ID = '7f0a0601-0000-4000-8000-000000000001';
const OPT_VK_ID = '7f0a0602-0000-4000-8000-000000000002';
const OPT_MAX_ID = '7f0a0603-0000-4000-8000-000000000003';
const VER_TG_ID = '21212121-2121-4212-8212-212121212121';
const VER_VK_PUB_ID = '22222222-2121-4212-8212-212121212121';
const VER_VK_DRAFT_ID = '23232323-2121-4212-8212-212121212121';
const POLICY_VER_ID = '24242424-2424-4242-8242-242424242424';
const AS_OF = Date.parse('2026-12-06T12:00:00.000Z');
const CSRF = 'y'.repeat(43);
const actor: Identity = { staffId: STAFF_ID, csrf: CSRF, authVersion: 1 };
const adminRole = { id: ADMIN_ROLE_ID, code: 'ADMIN', type: 'SYSTEM' as const };
const noRead: Read = () => { throw new Error('unexpected P03 read'); };
const noWrite: WriteCommand = () => { throw new Error('unexpected P03 write'); };
const noop = () => undefined;

const ALL_CHANNEL_CAPS: readonly ChannelAdminCapability[] = [
  'channels.connections.read',
  'channels.connections.manage',
  'channels.options.read',
  'channels.options.manage',
  'channels.options.publish',
  'channels.maintenance.manage',
  'channels.evidence.attest',
  'channels.readiness.run',
  'channels.live.acceptance.run',
  'channels.settings.manage',
];

function accessWith(...codes: ChannelAdminCapability[]): Access {
  return {
    staffId: STAFF_ID,
    role: adminRole,
    permissions: ['roles.permissions.manage', 'roles.read'],
    ...(codes.length === 0 ? {} : { channelPermissions: codes }),
  };
}

const fullAccess = accessWith(...ALL_CHANNEL_CAPS);
const readOnlyAccess = accessWith('channels.options.read', 'channels.connections.read');
const noChannelAccess = accessWith();
const snapshotOf = (access: Access): Snapshot => ({ access, roles: [], catalog: [], people: [], self: null });

function makeConnectionSummary(overrides: Partial<ChannelConnectionSummaryDTO> = {}): ChannelConnectionSummaryDTO {
  return {
    id: CONN_VK_ID,
    provider: 'VK',
    externalConnectionId: 'vk-group-1',
    environment: 'SYNTHETIC',
    state: 'ACTIVE',
    maintenance: false,
    maintenanceReason: null,
    rowVersion: 3,
    currentRevision: {
      id: REV_ID,
      revision: 1,
      credentialKeyVersion: 'k1',
      protocolRef: 'vk-bot-v2',
      secretRef: 'env:vk_main_token',
      configurationDigest: 'a'.repeat(64),
      reason: 'Первичная конфигурация',
      createdBy: STAFF_ID,
      createdAt: '2026-12-06T10:00:00.000Z',
    },
    readiness: {
      ready: false,
      validUntil: null,
      blockers: [{ layer: 'C-live', code: 'CHANNEL_EVIDENCE_MISSING' }],
    },
    ...overrides,
  };
}

function makeEvidence(overrides: Partial<ChannelCapabilityEvidenceDTO> = {}): ChannelCapabilityEvidenceDTO {
  return {
    id: EV_BINDING_ID,
    capability: 'BINDING',
    protocolRef: 'vk-bot-v2',
    sourceType: 'PLATFORM_CONFIG',
    sourceRef: 'https://vk.test/spec',
    sourceChecksum: 'b'.repeat(64),
    status: 'VERIFIED',
    effectiveFrom: '2026-12-06T09:00:00.000Z',
    validUntil: '2099-12-06T09:00:00.000Z',
    reviewerStaffId: STAFF_ID,
    reason: 'Проверено по документации',
    supersedesId: null,
    createdAt: '2026-12-06T09:05:00.000Z',
    ...overrides,
  };
}

function makeConnectionDetail(overrides: Partial<ChannelConnectionDetailDTO> = {}): ChannelConnectionDetailDTO {
  const base = makeConnectionSummary();
  return {
    ...base,
    revisions: base.currentRevision ? [base.currentRevision] : [],
    checkRuns: [
      {
        id: RUN_ID,
        checkKind: 'CONFIG',
        configurationRevision: 1,
        credentialKeyVersion: 'k1',
        protocolRef: 'vk-bot-v2',
        state: 'DONE',
        attemptCount: 1,
        dueAt: '2026-12-06T10:01:00.000Z',
        createdAt: '2026-12-06T10:00:00.000Z',
      },
    ],
    readinessChecks: [
      {
        id: '31313131-3131-4313-8313-313131313131',
        runId: RUN_ID,
        checkKind: 'CONFIG',
        result: 'PASS',
        configurationRevision: 1,
        credentialKeyVersion: 'k1',
        protocolRef: 'vk-bot-v2',
        checkedAt: '2026-12-06T10:02:00.000Z',
        validUntil: '2099-12-06T10:02:00.000Z',
        reasonCode: null,
        evidenceRef: '32323232-3232-4323-8323-323232323232',
      },
    ],
    capabilityEvidence: [
      makeEvidence({ id: EV_SERVICE_ID, capability: 'SERVICE' }),
      makeEvidence({ id: EV_INTERACTIVE_ID, capability: 'INTERACTIVE' }),
      makeEvidence({ id: EV_BINDING_ID, capability: 'BINDING' }),
    ],
    liveAcceptanceRuns: [
      {
        id: RUN_ID,
        configurationRevision: 1,
        credentialKeyVersion: 'k1',
        protocolRef: 'vk-bot-v2',
        capabilityEvidenceId: EV_BINDING_ID,
        state: 'PENDING',
        startedAt: null,
        completedAt: null,
        createdAt: '2026-12-06T11:00:00.000Z',
      },
    ],
    liveAcceptances: [
      {
        id: ACC_ID,
        runId: RUN_ID,
        status: 'PASS',
        configurationRevision: 1,
        credentialKeyVersion: 'k1',
        protocolRef: 'vk-bot-v2',
        capabilityEvidenceId: EV_BINDING_ID,
        reportRef: 's3://reports/live-1',
        reportChecksum: 'c'.repeat(64),
        completedAt: '2026-12-06T11:30:00.000Z',
        validUntil: '2099-12-06T11:30:00.000Z',
        reviewerStaffId: STAFF_ID,
        revokesId: null,
        revokeReason: null,
        createdAt: '2026-12-06T11:30:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<ChannelOptionsCatalogDTO> = {}): ChannelOptionsCatalogDTO {
  return {
    catalogVersionId: CATALOG_ID,
    catalogRevision: 1,
    rowVersion: 4,
    purpose: 'REQUEST_CONFIRMATION',
    options: [
      {
        optionId: OPT_TG_ID,
        provider: 'TG',
        purposeBundle: 'REQUEST_CONFIRMATION',
        published: {
          optionVersionId: VER_TG_ID,
          revision: 1,
          offerEnabled: false,
          connectionId: null,
          displayLabel: 'Telegram',
          displayOrder: 30,
        },
        draft: null,
        effectiveOfferable: false,
        blockers: [],
        affects: 'NEW_REQUESTS_ONLY',
      },
      {
        optionId: OPT_VK_ID,
        provider: 'VK',
        purposeBundle: 'REQUEST_CONFIRMATION',
        published: {
          optionVersionId: VER_VK_PUB_ID,
          revision: 1,
          offerEnabled: true,
          connectionId: CONN_VK_ID,
          displayLabel: 'ВКонтакте',
          displayOrder: 10,
        },
        draft: {
          optionVersionId: VER_VK_DRAFT_ID,
          revision: 2,
          rowVersion: 2,
          offerEnabled: true,
          connectionId: CONN_VK_ID,
          displayLabel: 'ВК (новый)',
          displayOrder: 10,
        },
        effectiveOfferable: false,
        blockers: [{ layer: 'C-live', code: 'CHANNEL_EVIDENCE_MISSING' }],
        affects: 'NEW_REQUESTS_ONLY',
      },
      {
        optionId: OPT_MAX_ID,
        provider: 'MAX',
        purposeBundle: 'REQUEST_CONFIRMATION',
        published: null,
        draft: null,
        effectiveOfferable: false,
        blockers: [],
        affects: 'NEW_REQUESTS_ONLY',
      },
    ],
    ...overrides,
  };
}

function makePolicy(overrides: Partial<ChannelPolicyDTO> = {}): ChannelPolicyDTO {
  return {
    versionId: POLICY_VER_ID,
    revision: 1,
    rowVersion: 2,
    inactivityMonths: 6,
    proofTtlMinutes: 15,
    callbackDailyLimit: 3,
    ctechTtlHours: 24,
    cliveTtlDays: 90,
    dTtlDays: 365,
    reason: 'Initial policy',
    createdAt: '2026-12-06T08:00:00.000Z',
    ...overrides,
  };
}

const offlineIO: CustomerChannelsIO = {
  catalog: () => Promise.reject(new Error('offline')),
  history: () => Promise.reject(new Error('offline')),
  connections: () => Promise.reject(new Error('offline')),
  connection: () => Promise.reject(new Error('offline')),
  policy: () => Promise.reject(new Error('offline')),
  validatePublication: () => Promise.reject(new Error('offline')),
  createConnection: () => Promise.reject(new Error('offline')),
  reviseConfiguration: () => Promise.reject(new Error('offline')),
  requestCheckRuns: () => Promise.reject(new Error('offline')),
  recordCapabilityEvidence: () => Promise.reject(new Error('offline')),
  revokeCapabilityEvidence: () => Promise.reject(new Error('offline')),
  startLiveAcceptance: () => Promise.reject(new Error('offline')),
  abortLiveAcceptanceRun: () => Promise.reject(new Error('offline')),
  revokeLiveAcceptance: () => Promise.reject(new Error('offline')),
  setMaintenance: () => Promise.reject(new Error('offline')),
  suspendConnection: () => Promise.reject(new Error('offline')),
  resumeConnection: () => Promise.reject(new Error('offline')),
  createOptionDraft: () => Promise.reject(new Error('offline')),
  updateOptionDraft: () => Promise.reject(new Error('offline')),
  publishCatalog: () => Promise.reject(new Error('offline')),
  updatePolicy: () => Promise.reject(new Error('offline')),
};

describe('P07-ADM-UI RBAC, p03Tabs and Settings integration', () => {
  it('enforces SYSTEM ADMIN + channelPermissions in hasChannelAdmin and keeps pre-042 p03Tabs unchanged', () => {
    expect(p03Tabs(noChannelAccess)).toEqual([]);
    expect(hasChannelAdmin(noChannelAccess, 'channels.options.read')).toBe(false);
    expect(hasChannelAdmin(readOnlyAccess, 'channels.options.read')).toBe(true);
    expect(hasChannelAdmin(readOnlyAccess, 'channels.connections.read')).toBe(true);
    expect(hasChannelAdmin(readOnlyAccess, 'channels.options.publish')).toBe(false);
    expect(hasChannelAdmin(readOnlyAccess, 'channels.readiness.record')).toBe(false);

    const manager = { ...fullAccess, role: { ...adminRole, code: 'MANAGER' } };
    const custom = { ...fullAccess, role: { ...adminRole, type: 'CUSTOM' as const } };
    expect(hasChannelAdmin(manager, 'channels.options.read')).toBe(false);
    expect(hasChannelAdmin(custom, 'channels.options.read')).toBe(false);

    expect(p03Tabs(accessWith('channels.options.read')).map((t) => t.id)).toEqual(['settings']);
    expect(p03Tabs(accessWith('channels.connections.read')).map((t) => t.id)).toEqual(['settings']);
    // Only write permission without read does not expose the settings tab.
    expect(p03Tabs(accessWith('channels.options.manage'))).toEqual([]);
  });

  it('renders CustomerChannels tab and closed fallback when customerChannels prop is omitted', () => {
    const withIo = renderToStaticMarkup(createElement(P03Desk, {
      data: snapshotOf(readOnlyAccess),
      section: 'settings',
      read: noRead,
      write: noWrite,
      customerChannels: offlineIO,
    }));
    expect(withIo).toContain('Настройки и справочники');
    expect(withIo).toContain('Клиентские каналы');
    expect(withIo).toContain('Загрузить состояние');

    const withoutIo = renderToStaticMarkup(createElement(P03Desk, {
      data: snapshotOf(readOnlyAccess),
      section: 'settings',
      read: noRead,
      write: noWrite,
    }));
    expect(withoutIo).toContain('Клиентские каналы');
    expect(withoutIo).toContain('Раздел «Клиентские каналы» недоступен: загрузка состояния не подключена.');

    // Tab order: company -> refs -> cloud-witness -> customer-channels (cloud-witness opens before customer-channels when both exist).
    const bothAccess: Access = { ...readOnlyAccess, cloudWitnessPermissions: ['cloud.witness.read'] };
    const bothMarkup = renderToStaticMarkup(createElement(P03Desk, {
      data: snapshotOf(bothAccess),
      section: 'settings',
      read: noRead,
      write: noWrite,
      customerChannels: offlineIO,
    }));
    const cloudPos = bothMarkup.indexOf('Облачный журнал безопасности');
    const channelPos = bothMarkup.indexOf('Клиентские каналы');
    expect(cloudPos).toBeGreaterThan(-1);
    expect(channelPos).toBeGreaterThan(cloudPos);
  });
});

describe('P07-ADM-UI closed-key runtime decoders and validators', () => {
  it('accepts allowed optional keys and rejects unknown or secret-like keys', () => {
    expect(decodeReadinessBlocker({ layer: 'B', code: 'CHANNEL_EVIDENCE_MISSING' })).toEqual({
      layer: 'B',
      code: 'CHANNEL_EVIDENCE_MISSING',
    });
    expect(decodeReadinessBlocker({ layer: 'C-tech', code: 'CHANNEL_EVIDENCE_STALE', detail: 'TLS' })).toEqual({
      layer: 'C-tech',
      code: 'CHANNEL_EVIDENCE_STALE',
      detail: 'TLS',
    });
    expect(() => decodeReadinessBlocker({ layer: 'B', code: 'CHANNEL_EVIDENCE_MISSING', extra: 1 })).toThrow();

    const history: ChannelOptionsHistoryDTO = {
      items: [{
        catalogVersionId: CATALOG_ID,
        catalogRevision: 1,
        previousCatalogVersionId: null,
        reason: 'Init',
        actorStaffId: null,
        createdAt: '2026-12-06T08:00:00.000Z',
        entries: [{ provider: 'TG', optionVersionId: VER_TG_ID, offerEnabled: false, connectionId: null }],
      }],
    };
    expect(decodeChannelOptionsHistory(history)).toEqual(history);
    expect(decodeChannelOptionsHistory({ ...history, nextCursor: '10' }).nextCursor).toBe('10');
    expect(() => decodeChannelOptionsHistory({ ...history, botToken: 'secret' })).toThrow();

    expect(decodeAppliedOutcome({ applied: true, entityId: CONN_VK_ID, replayed: false })).toMatchObject({ applied: true });
    expect(decodeAppliedOutcome({ applied: true, entityId: CONN_VK_ID, runIds: [RUN_ID], rowVersion: 2, replayed: true }))
      .toMatchObject({ runIds: [RUN_ID], rowVersion: 2, replayed: true });
    expect(() => decodeAppliedOutcome({ applied: true, entityId: CONN_VK_ID, replayed: false, webhookSecret: 'x' })).toThrow();

    expect(decodeChannelOptionsCatalog(makeCatalog()).rowVersion).toBe(4);
    expect(() => decodeChannelOptionsCatalog({ ...makeCatalog(), accessToken: 'secret' })).toThrow();
    expect(decodeChannelConnectionList({ items: [makeConnectionSummary()] }).items).toHaveLength(1);
    expect(() => decodeChannelConnectionList({ items: [{ ...makeConnectionSummary(), botToken: 'x' }] })).toThrow();
    expect(decodeChannelConnectionDetail(makeConnectionDetail()).revisions).toHaveLength(1);
    expect(() => decodeChannelConnectionDetail({ ...makeConnectionDetail(), rowVersion: 0 })).toThrow();
    expect(decodeChannelPolicy(makePolicy()).dTtlDays).toBe(365);
    expect(() => decodeChannelPolicy({ ...makePolicy(), rowVersion: 0 })).toThrow();
    expect(decodeValidateChannelPublication({
      valid: true,
      currentCatalogVersion: 4,
      items: [{ provider: 'VK', optionVersionId: VER_VK_DRAFT_ID, publishable: true, blockers: [] }],
    }).valid).toBe(true);
    expect(parseChannelEtag('"v4"')).toBe('"v4"');
    expect(() => parseChannelEtag('"v0"')).toThrow();
  });

  it('validates UTF-16 .trim() bounds, policy ranges and OWNER_ASSUMPTION + VERIFIED guard', () => {
    expect(channelReason('  Причина  ')).toBe('Причина');
    expect(() => channelReason('   ')).toThrow();
    expect(() => channelReason('x'.repeat(1001))).toThrow();
    // 501 surrogate-pair emojis = 1002 UTF-16 code units -> rejected per dto.ts `.length <= 1000`.
    expect(() => channelReason('😀'.repeat(501))).toThrow();
    expect(channelDisplayLabel('  Макс  ')).toBe('Макс');
    expect(() => channelDisplayLabel('a'.repeat(81))).toThrow();
    expect(() => channelExternalConnectionId('a'.repeat(161))).toThrow();
    expect(channelSecretRef('env:vk_main_token')).toBe('env:vk_main_token');
    expect(() => channelSecretRef('ENV:BAD')).toThrow();
    expect(channelHex64('a'.repeat(64))).toBe('a'.repeat(64));
    expect(() => channelHex64('A'.repeat(64))).toThrow();
    expect(channelIsoUtc(' 2026-12-06T12:00:00.000Z ')).toBe('2026-12-06T12:00:00.000Z');
    expect(() => channelIsoUtc('2026-12-06T12:00:00+03:00')).toThrow();

    expect(() => validateCapabilityEvidenceInput({
      environment: 'SYNTHETIC',
      platform: 'MAX',
      purpose: 'REQUEST_CONFIRMATION',
      capability: 'BINDING',
      protocolRef: 'max-v1',
      sourceType: 'OWNER_ASSUMPTION',
      sourceRef: 'owner-note',
      sourceChecksum: 'a'.repeat(64),
      status: 'VERIFIED',
      effectiveFrom: '2026-12-06T12:00:00Z',
      reason: 'Попытка обхода',
    })).toThrow(/OWNER_ASSUMPTION \+ VERIFIED/u);

    expect(validatePolicyInput({
      inactivityMonths: 1,
      proofTtlMinutes: 60,
      callbackDailyLimit: 20,
      ctechTtlHours: 168,
      cliveTtlDays: 365,
      dTtlDays: 730,
      reason: 'Граничные значения',
    }).dTtlDays).toBe(730);
    expect(() => validatePolicyInput({
      inactivityMonths: 0,
      proofTtlMinutes: 60,
      callbackDailyLimit: 3,
      ctechTtlHours: 24,
      cliveTtlDays: 90,
      dTtlDays: 365,
      reason: 'Некорректный минимум',
    })).toThrow();
  });
});

describe('P07-ADM-UI HTTP header matrix, ETag rules and problem decoding', () => {
  const envelope = (data: unknown) => ({ data, meta: { requestId: REQUEST_ID } });
  const json = (data: unknown, status = 200, etag?: string) => new Response(
    JSON.stringify(envelope(data)),
    { status, headers: { 'content-type': 'application/json', ...(etag === undefined ? {} : { etag }) } },
  );
  const problem = (status: number, code: string, blockers?: unknown[]) => new Response(
    JSON.stringify({ type: 'about:blank', title: code, status, code, ...(blockers ? { blockers } : {}), requestId: REQUEST_ID }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
  const stub = () => { const fn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fn); return fn; };
  const io = () => createCustomerChannelsIO(new AbortController().signal, actor);
  const header = (init: RequestInit | undefined, name: string) =>
    init?.headers === undefined ? null : new Headers(init.headers).get(name);
  const bodyJson = (init: RequestInit | undefined): Record<string, unknown> => {
    if (typeof init?.body !== 'string') { throw new Error('expected JSON body'); }
    return JSON.parse(init.body) as Record<string, unknown>;
  };

  afterEach(() => { vi.unstubAllGlobals(); });

  it('enforces exact GET/POST/PATCH headers, purposeBundle, 3-field C-live and non-ETag routes', async () => {
    expect(CHANNEL_PAYLOAD_BYTES).toBe(1_048_576);
    expect(CHANNEL_PROBLEM_BYTES).toBe(8_192);
    const fn = stub();
    fn.mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json({ items: [] }))
      .mockResolvedValueOnce(json({ valid: true, currentCatalogVersion: 4, items: [] }))
      .mockResolvedValueOnce(json({ applied: true, entityId: VER_VK_DRAFT_ID, rowVersion: 1, replayed: false }, 201, '"v1"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: VER_VK_DRAFT_ID, rowVersion: 2, replayed: false }, 200, '"v2"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: CATALOG_ID, rowVersion: 5, replayed: false }, 201, '"v5"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: RUN_ID, runIds: [RUN_ID], rowVersion: 3, replayed: false }, 201, '"v3"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: EV_BINDING_ID, replayed: false }, 201))
      .mockResolvedValueOnce(json({ applied: true, entityId: RUN_ID, replayed: false }, 200))
      .mockResolvedValueOnce(json({ applied: true, entityId: ACC_ID, replayed: false }, 201));

    const client = io();

    // 1. Non-ETag GET /channel-connections
    const listSnap = await client.connections();
    expect(listSnap.asOf).toBeGreaterThan(0);
    expect(header(fn.mock.calls[0]?.[1], 'x-auth-request')).toBe('1');
    expect(header(fn.mock.calls[0]?.[1], 'x-csrf-token')).toBeNull();
    expect(header(fn.mock.calls[0]?.[1], 'idempotency-key')).toBeNull();
    expect(header(fn.mock.calls[0]?.[1], 'if-match')).toBeNull();

    // 2. Non-ETag GET .../history
    await client.history({ limit: 10 });
    expect(fn.mock.calls[1]?.[0]).toBe('/api/v1/settings/customer-channel-options/history?limit=10');

    // 3. ValidateChannelPublication: X-CSRF-Token ONLY, strictly NO Idempotency-Key and NO If-Match, no ETag
    await client.validatePublication({ expectedCatalogVersion: 4, draftIds: [VER_VK_DRAFT_ID] });
    expect(fn.mock.calls[2]?.[0]).toBe('/api/v1/settings/customer-channel-options/publications/validate');
    expect(header(fn.mock.calls[2]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[2]?.[1], 'idempotency-key')).toBeNull();
    expect(header(fn.mock.calls[2]?.[1], 'if-match')).toBeNull();

    // 4. CreateChannelOptionDraft: MUST include purposeBundle, NO If-Match
    await client.createOptionDraft('VK', {
      offerEnabled: true,
      connectionId: CONN_VK_ID,
      purposeBundle: 'REQUEST_CONFIRMATION',
      displayLabel: 'ВК',
      displayOrder: 10,
      reason: 'Создать черновик',
    });
    expect(header(fn.mock.calls[3]?.[1], 'if-match')).toBeNull();
    expect(header(fn.mock.calls[3]?.[1], 'idempotency-key')).toBeTruthy();
    expect(bodyJson(fn.mock.calls[3]?.[1])).toMatchObject({ purposeBundle: 'REQUEST_CONFIRMATION' });

    // 5. UpdateChannelOptionDraft: MUST NOT include purposeBundle, requires If-Match
    await client.updateOptionDraft('VK', VER_VK_DRAFT_ID, { displayLabel: 'ВК 2', reason: 'Обновить' }, '"v1"');
    expect(fn.mock.calls[4]?.[1]?.method).toBe('PATCH');
    expect(header(fn.mock.calls[4]?.[1], 'if-match')).toBe('"v1"');
    expect(bodyJson(fn.mock.calls[4]?.[1])).not.toHaveProperty('purposeBundle');

    // 6. PublishChannelCatalog: Idempotency-Key + If-Match + { draftIds, expectedDraftVersions, reason }
    await client.publishCatalog({
      draftIds: [VER_VK_DRAFT_ID],
      expectedDraftVersions: { [VER_VK_DRAFT_ID]: 2 },
      reason: 'Публикация',
    }, '"v4"');
    expect(header(fn.mock.calls[5]?.[1], 'if-match')).toBe('"v4"');
    expect(bodyJson(fn.mock.calls[5]?.[1])).toEqual({
      draftIds: [VER_VK_DRAFT_ID],
      expectedDraftVersions: { [VER_VK_DRAFT_ID]: 2 },
      reason: 'Публикация',
    });

    // 7. StartChannelLiveAcceptance: strictly 3 fields, NO reason, requires If-Match
    await client.startLiveAcceptance(CONN_VK_ID, {
      capabilityEvidenceId: EV_BINDING_ID,
      participantRef: 'staff-participant-1',
      authorizationRef: 'auth-ticket-1',
    }, '"v3"');
    expect(header(fn.mock.calls[6]?.[1], 'if-match')).toBe('"v3"');
    expect(bodyJson(fn.mock.calls[6]?.[1])).toEqual({
      capabilityEvidenceId: EV_BINDING_ID,
      participantRef: 'staff-participant-1',
      authorizationRef: 'auth-ticket-1',
    });

    // 8. Revoke / Abort: Idempotency-Key, NO If-Match, succeed without ETag
    await client.revokeCapabilityEvidence(EV_BINDING_ID, { reason: 'Отозвано' });
    expect(header(fn.mock.calls[7]?.[1], 'if-match')).toBeNull();
    expect(header(fn.mock.calls[7]?.[1], 'idempotency-key')).toBeTruthy();

    await client.abortLiveAcceptanceRun(RUN_ID, { reason: 'Прервано' });
    expect(header(fn.mock.calls[8]?.[1], 'if-match')).toBeNull();

    await client.revokeLiveAcceptance(ACC_ID, { reason: 'MANUAL' });
    expect(header(fn.mock.calls[9]?.[1], 'if-match')).toBeNull();

    // 9. Runtime payload guards reject forbidden extra fields before fetch.
    const callsBeforeGuards = fn.mock.calls.length;
    await expect(client.startLiveAcceptance(
      CONN_VK_ID,
      {
        capabilityEvidenceId: EV_BINDING_ID,
        participantRef: 'staff-participant-1',
        authorizationRef: 'auth-ticket-1',
        reason: 'forbidden',
      } as unknown as StartChannelLiveAcceptanceBody,
      '"v3"',
    )).rejects.toThrow(/без поля reason/u);
    await expect(client.updateOptionDraft(
      'VK',
      VER_VK_DRAFT_ID,
      {
        displayLabel: 'ВК 2',
        purposeBundle: 'REQUEST_CONFIRMATION',
        reason: 'forbidden',
      } as unknown as UpdateChannelOptionDraftBody,
      '"v1"',
    )).rejects.toThrow(/purposeBundle/u);
    expect(fn.mock.calls).toHaveLength(callsBeforeGuards);
  });

  it('enforces exact headers, methods and ETag rules for remaining connection and policy routes', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(makeConnectionDetail(), 200, '"v3"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 1, replayed: false }, 201, '"v1"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: REV_ID, rowVersion: 2, replayed: false }, 201, '"v2"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: RUN_ID, runIds: [RUN_ID], rowVersion: 3, replayed: false }, 201, '"v3"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: EV_BINDING_ID, rowVersion: 4, replayed: false }, 201, '"v4"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 5, replayed: false }, 200, '"v5"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 6, replayed: false }, 200, '"v6"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 7, replayed: false }, 200, '"v7"'))
      .mockResolvedValueOnce(json({ applied: true, entityId: POLICY_VER_ID, rowVersion: 3, replayed: false }, 201, '"v3"'))
      .mockResolvedValueOnce(json(makeConnectionDetail(), 200))
      .mockResolvedValueOnce(json(makePolicy(), 200));

    const client = io();

    const detailSnap = await client.connection(CONN_VK_ID);
    expect(detailSnap.etag).toBe('"v3"');
    expect(fn.mock.calls[0]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}`);
    expect(fn.mock.calls[0]?.[1]?.method).toBe('GET');
    expect(header(fn.mock.calls[0]?.[1], 'x-csrf-token')).toBeNull();
    expect(header(fn.mock.calls[0]?.[1], 'idempotency-key')).toBeNull();
    expect(header(fn.mock.calls[0]?.[1], 'if-match')).toBeNull();

    const policySnap = await client.policy();
    expect(policySnap.etag).toBe('"v2"');
    expect(fn.mock.calls[1]?.[0]).toBe('/api/v1/settings/customer-channels/policy');
    expect(fn.mock.calls[1]?.[1]?.method).toBe('GET');
    expect(header(fn.mock.calls[1]?.[1], 'x-csrf-token')).toBeNull();
    expect(header(fn.mock.calls[1]?.[1], 'idempotency-key')).toBeNull();
    expect(header(fn.mock.calls[1]?.[1], 'if-match')).toBeNull();

    const created = await client.createConnection({
      provider: 'VK',
      externalConnectionId: 'vk-group-1',
      environment: 'SYNTHETIC',
      reason: 'Создание подключения',
    });
    expect(created.etag).toBe('"v1"');
    expect(fn.mock.calls[2]?.[0]).toBe('/api/v1/channel-connections');
    expect(fn.mock.calls[2]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[2]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[2]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[2]?.[1], 'if-match')).toBeNull();

    const revised = await client.reviseConfiguration(CONN_VK_ID, {
      credentialKeyVersion: 'k2',
      protocolRef: 'vk-bot-v2',
      secretRef: 'env:vk_main_token',
      configurationDigest: 'a'.repeat(64),
      reason: 'Ротация ключа',
    }, '"v1"');
    expect(revised.etag).toBe('"v2"');
    expect(fn.mock.calls[3]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}/configurations`);
    expect(fn.mock.calls[3]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[3]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[3]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[3]?.[1], 'if-match')).toBe('"v1"');

    const checked = await client.requestCheckRuns(CONN_VK_ID, { kinds: ['CONFIG', 'CREDENTIAL'] }, '"v2"');
    expect(checked.etag).toBe('"v3"');
    expect(fn.mock.calls[4]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}/check-runs`);
    expect(fn.mock.calls[4]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[4]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[4]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[4]?.[1], 'if-match')).toBe('"v2"');

    const attested = await client.recordCapabilityEvidence(CONN_VK_ID, {
      environment: 'SYNTHETIC',
      platform: 'VK',
      purpose: 'REQUEST_CONFIRMATION',
      capability: 'BINDING',
      protocolRef: 'vk-bot-v2',
      sourceType: 'PLATFORM_CONFIG',
      sourceRef: 'https://vk.test/spec',
      sourceChecksum: 'b'.repeat(64),
      status: 'VERIFIED',
      effectiveFrom: '2026-12-06T09:00:00.000Z',
      reason: 'Аттестация D',
    }, '"v3"');
    expect(attested.etag).toBe('"v4"');
    expect(fn.mock.calls[5]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}/capability-evidence`);
    expect(fn.mock.calls[5]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[5]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[5]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[5]?.[1], 'if-match')).toBe('"v3"');

    const maint = await client.setMaintenance(CONN_VK_ID, { mode: 'ON', reason: 'Плановое ТО' }, '"v4"');
    expect(maint.etag).toBe('"v5"');
    expect(fn.mock.calls[6]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}/maintenance`);
    expect(fn.mock.calls[6]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[6]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[6]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[6]?.[1], 'if-match')).toBe('"v4"');

    const suspended = await client.suspendConnection(CONN_VK_ID, { reason: 'Аварийная остановка' }, '"v5"');
    expect(suspended.etag).toBe('"v6"');
    expect(fn.mock.calls[7]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}/suspensions`);
    expect(fn.mock.calls[7]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[7]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[7]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[7]?.[1], 'if-match')).toBe('"v5"');

    const resumed = await client.resumeConnection(CONN_VK_ID, { reason: 'Восстановление работы' }, '"v6"');
    expect(resumed.etag).toBe('"v7"');
    expect(fn.mock.calls[8]?.[0]).toBe(`/api/v1/channel-connections/${CONN_VK_ID}/resumptions`);
    expect(fn.mock.calls[8]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[8]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[8]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[8]?.[1], 'if-match')).toBe('"v6"');

    const updatedPolicy = await client.updatePolicy({
      inactivityMonths: 6,
      proofTtlMinutes: 15,
      callbackDailyLimit: 3,
      ctechTtlHours: 24,
      cliveTtlDays: 90,
      dTtlDays: 365,
      reason: 'Обновление политики',
    }, '"v2"');
    expect(updatedPolicy.etag).toBe('"v3"');
    expect(fn.mock.calls[9]?.[0]).toBe('/api/v1/settings/customer-channels/policy-versions');
    expect(fn.mock.calls[9]?.[1]?.method).toBe('POST');
    expect(header(fn.mock.calls[9]?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(fn.mock.calls[9]?.[1], 'idempotency-key')).toBeTruthy();
    expect(header(fn.mock.calls[9]?.[1], 'if-match')).toBe('"v2"');

    await expect(client.connection(CONN_VK_ID)).rejects.toThrow(/ETag/u);
    await expect(client.policy()).rejects.toThrow(/ETag/u);
  });

  it('requires ETag on versioned reads and preserves code/blockers in CustomerChannelsProblem', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(makeCatalog(), 200)) // missing ETag -> throw
      .mockResolvedValueOnce(problem(409, 'CHANNEL_EVIDENCE_MISSING', [{ layer: 'C-live', code: 'CHANNEL_EVIDENCE_MISSING' }]));

    await expect(io().catalog()).rejects.toThrow(/ETag/u);
    const err = await io().publishCatalog({
      draftIds: [VER_VK_DRAFT_ID],
      expectedDraftVersions: { [VER_VK_DRAFT_ID]: 2 },
      reason: 'Публикация',
    }, '"v4"').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CustomerChannelsProblem);
    expect(err).toMatchObject({
      status: 409,
      code: 'CHANNEL_EVIDENCE_MISSING',
      blockers: [{ layer: 'C-live', code: 'CHANNEL_EVIDENCE_MISSING' }],
    });
  });
});

describe('P07-ADM-UI pure domain predicates (D115 freeze, maintenance, freshness, LIMIT 200)', () => {
  it('enforces channelOptionFreezeGuard across TG offerEnabled=true while allowing A-off and VK/MAX', () => {
    expect(channelOptionFreezeGuard('TG', true).allowed).toBe(false);
    expect(channelOptionFreezeGuard('TG', false).allowed).toBe(true);
    expect(channelOptionFreezeGuard('VK', true).allowed).toBe(true);
    expect(channelOptionFreezeGuard('MAX', true).allowed).toBe(true);

    const tgDraftCatalog = makeCatalog({
      options: makeCatalog().options.map((o) => o.provider === 'TG'
        ? {
            ...o,
            draft: {
              optionVersionId: VER_TG_ID,
              revision: 2,
              rowVersion: 1,
              offerEnabled: true,
              connectionId: CONN_TG_ID,
              displayLabel: 'TG',
              displayOrder: 30,
            },
          }
        : o),
    });
    expect(validateCatalogDraftFreeze(tgDraftCatalog, [VER_TG_ID]).allowed).toBe(false);
  });

  it('enforces canEnableMaintenance and connectionReadinessStatus', () => {
    const vkConn = makeConnectionSummary();
    const blocked = canEnableMaintenance(vkConn, makeCatalog());
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe(MAINTENANCE_A_OFF_NOTICE);

    const aOffCatalog = makeCatalog({
      options: makeCatalog().options.map((o) => o.provider === 'VK' && o.published
        ? { ...o, published: { ...o.published, offerEnabled: false } }
        : o),
    });
    expect(canEnableMaintenance(vkConn, aOffCatalog).allowed).toBe(true);

    expect(connectionReadinessStatus(vkConn, AS_OF, AS_OF).status).toBe('NOT_READY_YET');
    const readyConn = makeConnectionSummary({
      readiness: { ready: true, validUntil: '2026-12-06T12:01:00.000Z', blockers: [] },
    });
    expect(connectionReadinessStatus(readyConn, AS_OF, AS_OF).status).toBe('FRESH');
    expect(connectionReadinessStatus(readyConn, AS_OF, Date.parse('2026-12-06T12:02:00.000Z')).status).toBe('EXPIRED');
  });

  it('resolves BINDING anchor in exact readiness order and handles newer DENIED / LIMIT 200', () => {
    const detail = makeConnectionDetail();
    expect(resolveLiveBindingAnchor(detail, AS_OF, AS_OF)).toMatchObject({
      kind: 'FOUND',
      capabilityEvidenceId: EV_BINDING_ID,
    });
    expect(liveAcceptanceStartEligibility(detail, AS_OF, AS_OF).allowed).toBe(true);

    // Newer DENIED supersedes older VERIFIED!
    const supersededDetail = makeConnectionDetail({
      capabilityEvidence: [
        makeEvidence({ id: EV_SERVICE_ID, capability: 'SERVICE' }),
        makeEvidence({ id: EV_INTERACTIVE_ID, capability: 'INTERACTIVE' }),
        makeEvidence({ id: EV_BINDING_ID, capability: 'BINDING', effectiveFrom: '2026-12-06T09:00:00.000Z', status: 'VERIFIED' }),
        makeEvidence({ id: EV_BINDING_NEW_ID, capability: 'BINDING', effectiveFrom: '2026-12-06T10:00:00.000Z', status: 'DENIED' }),
      ],
    });
    expect(resolveLiveBindingAnchor(supersededDetail, AS_OF, AS_OF)).toMatchObject({ kind: 'INVALID_ANCHOR' });
    expect(liveAcceptanceStartEligibility(supersededDetail, AS_OF, AS_OF).allowed).toBe(false);

    // Expired readinessCheck in snapshot blocks C-live start.
    const baseCheck = makeConnectionDetail().readinessChecks[0];
    if (!baseCheck) { throw new Error('missing readiness check fixture'); }
    const staleTechDetail = makeConnectionDetail({
      readinessChecks: [
        {
          ...baseCheck,
          validUntil: '2026-12-06T11:59:59.000Z',
        },
      ],
    });
    expect(liveAcceptanceStartEligibility(staleTechDetail, AS_OF, AS_OF).allowed).toBe(false);

    // LIMIT 200 window truncation shows warning and allows manual UUID entry.
    const twoHundred = Array.from({ length: 200 }, (_unused, idx) => makeEvidence({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      capability: 'SERVICE',
    }));
    const truncatedDetail = makeConnectionDetail({ capabilityEvidence: twoHundred });
    expect(resolveLiveBindingAnchor(truncatedDetail, AS_OF, AS_OF)).toMatchObject({ kind: 'TRUNCATED_WINDOW' });
    expect(liveAcceptanceStartEligibility(truncatedDetail, AS_OF, AS_OF).allowed).toBe(true);
  });

  it('liveAcceptanceStartEligibility evaluates unsorted readinessChecks by (checkedAt DESC, id DESC)', () => {
    const baseCheck = makeConnectionDetail().readinessChecks[0];
    if (!baseCheck) { throw new Error('missing readiness check fixture'); }

    // Older PASS appearing before newer FAIL for the same checkKind still blocks start.
    const olderPassFirst = [
      {
        ...baseCheck,
        id: '11111111-1111-4111-8111-111111111111',
        result: 'PASS' as const,
        checkedAt: '2026-12-06T10:00:00.000Z',
        validUntil: '2099-12-06T10:00:00.000Z',
      },
      {
        ...baseCheck,
        id: '22222222-2222-4222-8222-222222222222',
        result: 'FAIL' as const,
        checkedAt: '2026-12-06T11:00:00.000Z',
        validUntil: '2099-12-06T11:00:00.000Z',
      },
    ];
    const snapshotCopy = [...olderPassFirst];
    const blockedByNewerFail = liveAcceptanceStartEligibility(
      makeConnectionDetail({ readinessChecks: olderPassFirst }),
      AS_OF,
      AS_OF,
    );
    expect(blockedByNewerFail.allowed).toBe(false);
    // Input array is not mutated.
    expect(olderPassFirst).toEqual(snapshotCopy);

    // Equal checkedAt breaks ties by id DESC: larger id FAIL beats smaller id PASS even when listed second.
    const tieBreakFail = makeConnectionDetail({
      readinessChecks: [
        {
          ...baseCheck,
          id: '11111111-1111-4111-8111-111111111111',
          result: 'PASS',
          checkedAt: '2026-12-06T10:30:00.000Z',
          validUntil: '2099-12-06T10:30:00.000Z',
        },
        {
          ...baseCheck,
          id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          result: 'FAIL',
          checkedAt: '2026-12-06T10:30:00.000Z',
          validUntil: '2099-12-06T10:30:00.000Z',
        },
      ],
    });
    expect(liveAcceptanceStartEligibility(tieBreakFail, AS_OF, AS_OF).allowed).toBe(false);

    // Older FAIL appearing before newer PASS allows start.
    const newerPassBeatsOlderFail = makeConnectionDetail({
      readinessChecks: [
        {
          ...baseCheck,
          id: '11111111-1111-4111-8111-111111111111',
          result: 'FAIL',
          checkedAt: '2026-12-06T10:00:00.000Z',
          validUntil: '2099-12-06T10:00:00.000Z',
        },
        {
          ...baseCheck,
          id: '22222222-2222-4222-8222-222222222222',
          result: 'PASS',
          checkedAt: '2026-12-06T11:00:00.000Z',
          validUntil: '2099-12-06T11:00:00.000Z',
        },
      ],
    });
    expect(liveAcceptanceStartEligibility(newerPassBeatsOlderFail, AS_OF, AS_OF).allowed).toBe(true);
  });
});

describe('P07-ADM-UI controller state machine (RBAC-first, TG freeze on PATCH, conflict handling)', () => {
  const envelope = (data: unknown) => ({ data, meta: { requestId: REQUEST_ID } });
  const json = (data: unknown, status = 200, etag?: string) => new Response(
    JSON.stringify(envelope(data)),
    { status, headers: { 'content-type': 'application/json', ...(etag === undefined ? {} : { etag }) } },
  );
  const problem = (status: number, code: string, blockers?: unknown[]) => new Response(
    JSON.stringify({ type: 'about:blank', title: code, status, code, ...(blockers ? { blockers } : {}), requestId: REQUEST_ID }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
  const stub = () => { const fn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fn); return fn; };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('checks programmatic RBAC capability first before validation, ETag or fetch', async () => {
    const fn = stub();
    const ctrl = createCustomerChannelsController(createCustomerChannelsIO(new AbortController().signal, actor), readOnlyAccess);
    await ctrl.createOptionDraft('VK', {
      offerEnabled: true,
      connectionId: null,
      displayLabel: '',
      displayOrder: 10,
      reason: '',
    });
    await ctrl.updatePolicy({
      inactivityMonths: 6,
      proofTtlMinutes: 15,
      callbackDailyLimit: 3,
      ctechTtlHours: 24,
      cliveTtlDays: 90,
      dTtlDays: 365,
      reason: 'test',
    });
    expect(ctrl.openPublishModal()).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    expect(ctrl.getState().note).toContain('channels.');
  });

  it('blocks TG PATCH when offerEnabled is omitted on an existing offerEnabled=true draft', async () => {
    const fn = stub();
    const tgEnabledCatalog = makeCatalog({
      options: makeCatalog().options.map((o) => o.provider === 'TG'
        ? {
            ...o,
            draft: {
              optionVersionId: VER_TG_ID,
              revision: 2,
              rowVersion: 1,
              offerEnabled: true,
              connectionId: null,
              displayLabel: 'TG',
              displayOrder: 30,
            },
          }
        : o),
    });
    fn.mockResolvedValueOnce(json(tgEnabledCatalog, 200, '"v4"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }));
    const ctrl = createCustomerChannelsController(createCustomerChannelsIO(new AbortController().signal, actor), fullAccess);
    await ctrl.load();
    await ctrl.updateOptionDraft('TG', VER_TG_ID, { displayLabel: 'Telegram new', reason: 'Обновить label' });
    expect(ctrl.getState().note).toContain(TG_FROZEN_BADGE);
    // Only the 3 initial GETs ran; no PATCH was sent.
    expect(fn.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);

    // ADM-01: Switching an existing offerEnabled=true TG draft back to A-off (offerEnabled: false) MUST succeed.
    fn.mockResolvedValueOnce(json({ applied: true, entityId: VER_TG_ID, rowVersion: 2, replayed: false }, 200, '"v2"'))
      .mockResolvedValueOnce(json(makeCatalog({ rowVersion: 5 }), 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json({ applied: true, entityId: VER_TG_ID, rowVersion: 3, replayed: false }, 201, '"v3"'))
      .mockResolvedValueOnce(json(makeCatalog({ rowVersion: 6 }), 200, '"v6"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }));
    await ctrl.updateOptionDraft('TG', VER_TG_ID, { offerEnabled: false, reason: 'Аварийное закрытие TG (A-off)' });
    const patchCall = fn.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    const patchBody = typeof patchCall?.[1]?.body === 'string' ? patchCall[1].body : '';
    expect(JSON.parse(patchBody)).toEqual({
      offerEnabled: false,
      reason: 'Аварийное закрытие TG (A-off)',
    });
    await ctrl.createOptionDraft('TG', {
      offerEnabled: false,
      connectionId: null,
      displayLabel: 'Telegram',
      displayOrder: 30,
      reason: 'Создание A-off черновика TG',
    });
    expect(ctrl.getState().catalog?.etag).toBe('"v6"');
  });

  it('blocks TG offerEnabled=true at controller level across createOptionDraft, validatePublication, and openPublishModal', async () => {
    const fn = stub();
    const tgEnabledCatalog = makeCatalog({
      options: makeCatalog().options.map((o) => o.provider === 'TG'
        ? {
            ...o,
            draft: {
              optionVersionId: VER_TG_ID,
              revision: 2,
              rowVersion: 1,
              offerEnabled: true,
              connectionId: null,
              displayLabel: 'TG',
              displayOrder: 30,
            },
          }
        : o),
    });
    fn.mockResolvedValueOnce(json(tgEnabledCatalog, 200, '"v4"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }));

    const ctrl = createCustomerChannelsController(createCustomerChannelsIO(new AbortController().signal, actor), fullAccess);

    await ctrl.createOptionDraft('TG', {
      offerEnabled: true,
      connectionId: null,
      displayLabel: 'Telegram',
      displayOrder: 30,
      reason: 'Попытка включить TG',
    });
    expect(ctrl.getState().note).toContain(TG_FROZEN_BADGE);
    expect(fn).not.toHaveBeenCalled();

    await ctrl.load();
    await ctrl.validatePublication();
    expect(ctrl.getState().note).toContain(TG_FROZEN_BADGE);
    expect(ctrl.getState().lastValidation).toBeNull();

    expect(ctrl.openPublishModal()).toBe(false);
    expect(ctrl.getState().modal).toBeNull();
    expect(ctrl.getState().note).toContain(TG_FROZEN_BADGE);
    expect(fn.mock.calls.filter(([, init]) => init?.method !== undefined && init.method !== 'GET')).toHaveLength(0);

    // ADM-03/05/06/07: Full controller lifecycle (busy-guarded open*Modal, history, connection CRUD,
    // C-tech, D, C-live, maintenance, suspend/resume, policy, optimistic publish clearing, lastValidation reset, dispose).
    const ctrl2 = createCustomerChannelsController(createCustomerChannelsIO(new AbortController().signal, actor), fullAccess);
    const aOffCatalog = makeCatalog({
      options: makeCatalog().options.map((o) => o.provider === 'VK' && o.published
        ? { ...o, published: { ...o.published, offerEnabled: false } }
        : o),
    });
    const detail = makeConnectionDetail();
    const suspendedDetail = makeConnectionDetail({ state: 'SUSPENDED', rowVersion: 7 });

    let resolvePendingLoad: ((res: Response) => void) | undefined;
    fn.mockReset();
    fn.mockImplementationOnce(() => new Promise<Response>((res) => { resolvePendingLoad = res; }))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }));
    const loadingPromise = ctrl2.load();
    expect(ctrl2.getState().busy).toBe(true);
    // All open*Modal methods return false while busy === true.
    expect(ctrl2.openPublishModal()).toBe(false);
    expect(ctrl2.openRevokeEvidenceModal(EV_BINDING_ID)).toBe(false);
    expect(ctrl2.openAbortLiveRunModal(RUN_ID)).toBe(false);
    expect(ctrl2.openRevokeLiveAcceptanceModal(ACC_ID)).toBe(false);
    expect(ctrl2.openMaintenanceModal(CONN_VK_ID, 'ON')).toBe(false);
    expect(ctrl2.openConnectionStateModal(CONN_VK_ID, 'SUSPEND')).toBe(false);
    resolvePendingLoad?.(json(aOffCatalog, 200, '"v4"'));
    await loadingPromise;
    expect(ctrl2.getState().busy).toBe(false);

    // History toggle + loadMore + close
    const historyPage1: ChannelOptionsHistoryDTO = {
      items: [{
        catalogVersionId: CATALOG_ID,
        catalogRevision: 1,
        previousCatalogVersionId: null,
        reason: 'Init',
        actorStaffId: null,
        createdAt: '2026-12-06T08:00:00.000Z',
        entries: [{ provider: 'VK', optionVersionId: VER_VK_PUB_ID, offerEnabled: true, connectionId: CONN_VK_ID }],
      }],
      nextCursor: '1',
    };
    const historyPage2: ChannelOptionsHistoryDTO = {
      items: [{
        catalogVersionId: '15151515-1515-4151-8151-151515151515',
        catalogRevision: 2,
        previousCatalogVersionId: CATALOG_ID,
        reason: 'Second',
        actorStaffId: STAFF_ID,
        createdAt: '2026-12-06T09:00:00.000Z',
        entries: [{ provider: 'VK', optionVersionId: VER_VK_DRAFT_ID, offerEnabled: false, connectionId: CONN_VK_ID }],
      }],
    };
    fn.mockResolvedValueOnce(json(historyPage1))
      .mockResolvedValueOnce(json(historyPage2));
    await ctrl2.toggleHistory();
    expect(ctrl2.getState().historyOpen).toBe(true);
    expect(ctrl2.getState().history?.history.items).toHaveLength(1);
    await ctrl2.loadMoreHistory();
    expect(ctrl2.getState().history?.history.items).toHaveLength(2);
    expect(ctrl2.getState().history?.history.nextCursor).toBeUndefined();
    await ctrl2.toggleHistory();
    expect(ctrl2.getState().historyOpen).toBe(false);

    // selectConnection + validatePublication + optimistic publish clearing draft: null & lastValidation: null
    fn.mockResolvedValueOnce(json(detail, 200, '"v3"'))
      .mockResolvedValueOnce(json({ valid: true, currentCatalogVersion: 4, items: [] }))
      .mockResolvedValueOnce(json({ applied: true, entityId: CATALOG_ID, rowVersion: 5, replayed: false }, 201, '"v5"'))
      .mockRejectedValueOnce(new Error('offline-after-publish'));
    await ctrl2.selectConnection(CONN_VK_ID);
    expect(ctrl2.getState().selectedConnectionId).toBe(CONN_VK_ID);
    await ctrl2.validatePublication([VER_VK_DRAFT_ID]);
    expect(ctrl2.getState().lastValidation?.valid).toBe(true);
    expect(ctrl2.openPublishModal([VER_VK_DRAFT_ID])).toBe(true);
    await ctrl2.confirmModal({ reason: 'Публикация каталога' });
    expect(ctrl2.getState().lastValidation).toBeNull();
    expect(ctrl2.getState().catalog?.catalog.options.find((o) => o.provider === 'VK')?.draft).toBeNull();

    // createConnection returns false on failure, true on success
    fn.mockRejectedValueOnce(new Error('network-fail'));
    await expect(ctrl2.createConnection({
      provider: 'VK',
      externalConnectionId: 'vk-new',
      environment: 'SYNTHETIC',
      reason: 'Ошибка сети',
    })).resolves.toBe(false);

    fn.mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 1, replayed: false }, 201, '"v1"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(detail, 200, '"v3"'));
    await expect(ctrl2.createConnection({
      provider: 'VK',
      externalConnectionId: 'vk-new',
      environment: 'SYNTHETIC',
      reason: 'Создание подключения',
    })).resolves.toBe(true);

    // validatePublication again, then reviseConfiguration resets lastValidation and returns true
    fn.mockResolvedValueOnce(json({ valid: true, currentCatalogVersion: 5, items: [] }))
      .mockResolvedValueOnce(json({ applied: true, entityId: REV_ID, rowVersion: 4, replayed: false }, 201, '"v4"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(makeConnectionDetail({ rowVersion: 4 }), 200, '"v4"'));
    await ctrl2.validatePublication([]);
    expect(ctrl2.getState().lastValidation).not.toBeNull();
    await expect(ctrl2.reviseConfiguration(CONN_VK_ID, {
      credentialKeyVersion: 'k2',
      protocolRef: 'vk-bot-v2',
      secretRef: 'env:vk_main_token',
      configurationDigest: 'a'.repeat(64),
      reason: 'Новая ревизия',
    })).resolves.toBe(true);
    expect(ctrl2.getState().lastValidation).toBeNull();

    // requestCheckRuns + recordCapabilityEvidence + startLiveAcceptance
    fn.mockResolvedValueOnce(json({ applied: true, entityId: RUN_ID, runIds: [RUN_ID], rowVersion: 4, replayed: false }, 201, '"v4"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(makeConnectionDetail({ rowVersion: 4 }), 200, '"v4"'));
    await ctrl2.requestCheckRuns(CONN_VK_ID, ['CONFIG']);
    expect(ctrl2.getState().note).toContain('Запущены проверки C-tech');

    // Invalid OWNER_ASSUMPTION + VERIFIED returns false without fetch
    await expect(ctrl2.recordCapabilityEvidence(CONN_VK_ID, {
      environment: 'SYNTHETIC',
      platform: 'VK',
      purpose: 'REQUEST_CONFIRMATION',
      capability: 'BINDING',
      protocolRef: 'vk-bot-v2',
      sourceType: 'OWNER_ASSUMPTION',
      sourceRef: 'note',
      sourceChecksum: 'b'.repeat(64),
      status: 'VERIFIED',
      effectiveFrom: '2026-12-06T09:00:00Z',
      reason: 'invalid',
    })).resolves.toBe(false);

    fn.mockResolvedValueOnce(json({ applied: true, entityId: EV_BINDING_ID, rowVersion: 5, replayed: false }, 201, '"v5"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(makeConnectionDetail({ rowVersion: 5 }), 200, '"v5"'));
    await expect(ctrl2.recordCapabilityEvidence(CONN_VK_ID, {
      environment: 'SYNTHETIC',
      platform: 'VK',
      purpose: 'REQUEST_CONFIRMATION',
      capability: 'BINDING',
      protocolRef: 'vk-bot-v2',
      sourceType: 'PLATFORM_CONFIG',
      sourceRef: 'https://vk.test/spec',
      sourceChecksum: 'b'.repeat(64),
      status: 'VERIFIED',
      effectiveFrom: '2026-12-06T09:00:00Z',
      reason: 'Аттестация D',
    })).resolves.toBe(true);

    fn.mockResolvedValueOnce(json({ applied: true, entityId: RUN_ID, runIds: [RUN_ID], rowVersion: 6, replayed: false }, 201, '"v6"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(makeConnectionDetail({ rowVersion: 6 }), 200, '"v6"'));
    await expect(ctrl2.startLiveAcceptance(CONN_VK_ID, {
      capabilityEvidenceId: EV_BINDING_ID,
      participantRef: 'staff-1',
      authorizationRef: 'ticket-1',
    })).resolves.toBe(true);

    // All non-publish confirmModal branches: maintenance, connectionState, revokeEvidence, abortLiveRun, revokeLiveAcceptance
    fn.mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 7, replayed: false }, 200, '"v7"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(makeConnectionDetail({ rowVersion: 7, maintenance: true }), 200, '"v7"'));
    expect(ctrl2.openMaintenanceModal(CONN_VK_ID, 'ON')).toBe(true);
    await ctrl2.confirmModal({ reason: 'Плановое ТО' });
    expect(ctrl2.getState().connectionDetail?.detail.maintenance).toBe(true);

    fn.mockResolvedValueOnce(json({ applied: true, entityId: CONN_VK_ID, rowVersion: 8, replayed: false }, 200, '"v8"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(suspendedDetail, 200, '"v7"'));
    expect(ctrl2.openConnectionStateModal(CONN_VK_ID, 'SUSPEND')).toBe(true);
    await ctrl2.confirmModal({ reason: 'Стоп' });
    expect(ctrl2.getState().connectionDetail?.detail.state).toBe('SUSPENDED');

    fn.mockResolvedValueOnce(json({ applied: true, entityId: EV_BINDING_ID, replayed: false }, 201))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(suspendedDetail, 200, '"v7"'));
    expect(ctrl2.openRevokeEvidenceModal(EV_BINDING_ID)).toBe(true);
    await ctrl2.confirmModal({ reason: 'Отзыв D' });
    expect(ctrl2.getState().modal).toBeNull();

    fn.mockResolvedValueOnce(json({ applied: true, entityId: RUN_ID, replayed: false }, 200))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(suspendedDetail, 200, '"v7"'));
    expect(ctrl2.openAbortLiveRunModal(RUN_ID)).toBe(true);
    await ctrl2.confirmModal({ reason: 'Прервать' });
    expect(ctrl2.getState().modal).toBeNull();

    expect(ctrl2.openRevokeLiveAcceptanceModal(ACC_ID)).toBe(true);
    await ctrl2.confirmModal({ reason: 'INVALID_REASON' });
    expect(ctrl2.getState().modal?.kind).toBe('revokeLiveAcceptance');
    fn.mockResolvedValueOnce(json({ applied: true, entityId: ACC_ID, replayed: false }, 201))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(suspendedDetail, 200, '"v7"'));
    await ctrl2.confirmModal({ reason: 'MANUAL' });
    expect(ctrl2.getState().modal).toBeNull();

    // updatePolicy
    fn.mockResolvedValueOnce(json({ applied: true, entityId: POLICY_VER_ID, rowVersion: 3, replayed: false }, 201, '"v3"'))
      .mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy({ rowVersion: 3 }), 200, '"v3"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(json(suspendedDetail, 200, '"v7"'));
    await ctrl2.updatePolicy({
      inactivityMonths: 6,
      proofTtlMinutes: 15,
      callbackDailyLimit: 3,
      ctechTtlHours: 24,
      cliveTtlDays: 90,
      dTtlDays: 365,
      reason: 'Обновить политику',
    });
    expect(ctrl2.getState().policy?.etag).toBe('"v3"');

    // dispose() prevents post-unmount state updates and subscriber notifications.
    const listener = vi.fn();
    ctrl2.subscribe(listener);
    ctrl2.dispose();
    const stateAfterDispose = ctrl2.getState();
    await ctrl2.load();
    ctrl2.closeModal();
    expect(ctrl2.openPublishModal()).toBe(false);
    expect(ctrl2.getState()).toBe(stateAfterDispose);
    expect(listener).not.toHaveBeenCalled();

    // React StrictMode remount: subscribe() before mount() still receives notifications once mount() re-arms controller.
    const remountListener = vi.fn();
    const unsubscribeRemount = ctrl2.subscribe(remountListener);
    ctrl2.mount();
    fn.mockResolvedValueOnce(json(aOffCatalog, 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy({ rowVersion: 3 }), 200, '"v3"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }));
    await ctrl2.load();
    expect(remountListener).toHaveBeenCalled();
    expect(ctrl2.getState().catalog?.etag).toBe('"v5"');
    unsubscribeRemount();
  });

  it.each([
    [409, 'CHANNEL_EVIDENCE_MISSING', 'CHANNEL_EVIDENCE_MISSING'],
    [412, 'PRECONDITION_FAILED', 'Версия объекта изменилась'],
    [428, 'PRECONDITION_REQUIRED', 'Не указан заголовок If-Match'],
  ] as const)('closes open modal without blind retry on %i (%s) and refreshes snapshots', async (status, code, expectedNote) => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(makeCatalog(), 200, '"v4"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(problem(
        status,
        code,
        status === 409 ? [{ layer: 'C-live', code: 'CHANNEL_EVIDENCE_MISSING' }] : undefined,
      ))
      .mockResolvedValueOnce(json(makeCatalog({ rowVersion: 5 }), 200, '"v5"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }));

    const ctrl = createCustomerChannelsController(createCustomerChannelsIO(new AbortController().signal, actor), fullAccess);
    await ctrl.load();
    expect(ctrl.openPublishModal([VER_VK_DRAFT_ID])).toBe(true);
    expect(ctrl.getState().modal?.kind).toBe('publish');
    await ctrl.confirmModal({ reason: 'Публикация' });
    expect(ctrl.getState().modal).toBeNull();
    expect(ctrl.getState().note).toContain('Конфликт состояния');
    expect(ctrl.getState().note).toContain(expectedNote);
    expect(ctrl.getState().catalog?.etag).toBe('"v5"');
    expect(fn.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('keeps modal open on non-conflict HTTP error, populates modalError and renders it inside role="alert"', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(makeCatalog(), 200, '"v4"'))
      .mockResolvedValueOnce(json(makePolicy(), 200, '"v2"'))
      .mockResolvedValueOnce(json({ items: [makeConnectionSummary()] }))
      .mockResolvedValueOnce(problem(503, 'REQUEST_REJECTED'));

    const ctrl = createCustomerChannelsController(createCustomerChannelsIO(new AbortController().signal, actor), fullAccess);
    await ctrl.load();
    expect(ctrl.openPublishModal([VER_VK_DRAFT_ID])).toBe(true);
    expect(ctrl.getState().modalError).toBe('');

    await ctrl.confirmModal({ reason: 'Публикация при 503' });

    const failedState = ctrl.getState();
    expect(failedState.modal?.kind).toBe('publish');
    expect(failedState.modalError).not.toBe('');
    expect(failedState.modalError).toBe(failedState.note);
    if (failedState.modal === null) { throw new Error('expected modal to remain open'); }

    const dialogMarkup = renderToStaticMarkup(createElement(CustomerChannelsModalDialog, {
      modal: failedState.modal,
      busy: failedState.busy,
      serverError: failedState.modalError,
      onCancel: noop,
      onConfirm: noop,
    }));
    expect(dialogMarkup).toContain('role="alert"');
    expect(dialogMarkup).toContain(failedState.modalError);

    ctrl.closeModal();
    expect(ctrl.getState().modal).toBeNull();
    expect(ctrl.getState().modalError).toBe('');
  });
});

describe('P07-ADM-UI SSR markup invariants', () => {
  it('renders A-E cards, TG frozen banner & static TELEGRAM_AUTH_ENABLED=0 note, and zero secrets/manual ready flags', () => {
    const catalog = makeCatalog();
    const ACC_ACTIVE_ID = '16161616-1616-4161-8161-161616161616';
    const ACC_REVOKED_ROW_ID = '17171717-1717-4171-8171-171717171717';
    const ACC_FAIL_ID = '18181818-1818-4181-8181-181818181818';
    const EV_SERVICE_REVOKED_ID = '19191919-1919-4191-8191-191919191919';
    const detail = makeConnectionDetail({
      capabilityEvidence: [
        makeEvidence({ id: EV_SERVICE_ID, capability: 'SERVICE', status: 'VERIFIED' }),
        makeEvidence({
          id: EV_SERVICE_REVOKED_ID,
          capability: 'SERVICE',
          status: 'REVOKED',
          supersedesId: EV_SERVICE_ID,
          createdAt: '2026-12-06T09:10:00.000Z',
        }),
        makeEvidence({ id: EV_BINDING_ID, capability: 'BINDING', status: 'VERIFIED' }),
      ],
      liveAcceptances: [
        ...makeConnectionDetail().liveAcceptances,
        {
          id: ACC_REVOKED_ROW_ID,
          runId: RUN_ID,
          status: 'REVOKED',
          configurationRevision: 1,
          credentialKeyVersion: 'k1',
          protocolRef: 'vk-bot-v2',
          capabilityEvidenceId: EV_BINDING_ID,
          reportRef: 's3://reports/live-rev',
          reportChecksum: 'd'.repeat(64),
          completedAt: '2026-12-06T11:31:00.000Z',
          validUntil: '2099-12-06T11:31:00.000Z',
          reviewerStaffId: STAFF_ID,
          revokesId: ACC_ID,
          revokeReason: 'MANUAL',
          createdAt: '2026-12-06T11:32:00.000Z',
        },
        {
          id: ACC_ACTIVE_ID,
          runId: RUN_ID,
          status: 'PASS',
          configurationRevision: 1,
          credentialKeyVersion: 'k1',
          protocolRef: 'vk-bot-v2',
          capabilityEvidenceId: EV_BINDING_ID,
          reportRef: 's3://reports/live-2',
          reportChecksum: 'e'.repeat(64),
          completedAt: '2026-12-06T11:40:00.000Z',
          validUntil: '2099-12-06T11:40:00.000Z',
          reviewerStaffId: STAFF_ID,
          revokesId: null,
          revokeReason: null,
          createdAt: '2026-12-06T11:40:00.000Z',
        },
        {
          id: ACC_FAIL_ID,
          runId: RUN_ID,
          status: 'FAIL',
          configurationRevision: 1,
          credentialKeyVersion: 'k1',
          protocolRef: 'vk-bot-v2',
          capabilityEvidenceId: EV_BINDING_ID,
          reportRef: 's3://reports/live-fail',
          reportChecksum: 'f'.repeat(64),
          completedAt: '2026-12-06T11:45:00.000Z',
          validUntil: '2099-12-06T11:45:00.000Z',
          reviewerStaffId: STAFF_ID,
          revokesId: null,
          revokeReason: null,
          createdAt: '2026-12-06T11:45:00.000Z',
        },
      ],
    });
    const policy = makePolicy();
    const detailMarkup = renderToStaticMarkup(createElement(ChannelConnectionDetailPanel, {
      access: fullAccess,
      detailSnapshot: { detail, etag: '"v3"', asOf: AS_OF },
      catalog,
      busy: false,
      onRevise: noop,
      onRequestChecks: noop,
      onRecordEvidence: noop,
      onOpenRevokeEvidence: noop,
      onStartLive: noop,
      onOpenAbortLiveRun: noop,
      onOpenRevokeLiveAcceptance: noop,
      onOpenMaintenance: noop,
      onOpenConnectionState: noop,
    }));
    const markup = [
      renderToStaticMarkup(createElement(ChannelCatalogSection, {
        access: fullAccess,
        catalogSnapshot: { catalog, etag: '"v4"', asOf: AS_OF },
        connections: [makeConnectionSummary()],
        historySnapshot: null,
        historyOpen: false,
        lastValidation: null,
        busy: false,
        onSaveDraft: noop,
        onValidate: noop,
        onOpenPublish: noop,
        onToggleHistory: noop,
        onLoadMoreHistory: noop,
      })),
      renderToStaticMarkup(createElement(ChannelConnectionCreateForm, {
        manage: true,
        busy: false,
        onSubmit: noop,
      })),
      detailMarkup,
      renderToStaticMarkup(createElement(ChannelPolicySection, {
        access: fullAccess,
        policySnapshot: { policy, etag: '"v2"', asOf: AS_OF },
        busy: false,
        onSubmit: noop,
      })),
      renderToStaticMarkup(createElement(CustomerChannels, { access: fullAccess, io: offlineIO })),
    ].join('\n');

    expect(markup).toContain(TG_FROZEN_BADGE);
    expect(markup).toContain('TELEGRAM_AUTH_ENABLED=0');
    expect(markup).toContain('NEW_REQUESTS_ONLY');
    expect(markup).toContain('consent_records');
    expect(markup).toContain('OBSOLETE');
    expect(markup).toContain('ABORTED');
    expect(markup).toContain(MAINTENANCE_A_OFF_NOTICE);
    expect(markup).toContain('class="danger"');
    expect(markup).toContain('forward-only');
    expect(markup).toContain('<option value="SYNTHETIC" selected=""');
    expect(markup).toContain('<option value="LIVE"');
    expect(markup).toContain('name="capabilityEvidenceId"');
    expect(markup).toContain('name="participantRef"');
    expect(markup).toContain('name="authorizationRef"');
    // Zero raw secret inputs and zero external CDNs.
    expect(markup).not.toContain('name="botToken"');
    expect(markup).not.toContain('name="accessToken"');
    expect(markup).not.toContain('name="webhookSecret"');
    expect(markup).not.toContain('https://fonts.');
    expect(markup).not.toContain('cdn.');

    // ADM-04: Superseded/revoked evidence & live acceptance rows render «Отозвано», not «Отозвать» buttons.
    const revokeMatches = detailMarkup.match(/Отозвано/gu) ?? [];
    expect(revokeMatches).toHaveLength(4); // EV_SERVICE_ID + EV_SERVICE_REVOKED_ID + ACC_ID + ACC_REVOKED_ROW_ID
    const revokeButtons = detailMarkup.match(/>Отозвать<\/button>/gu) ?? [];
    expect(revokeButtons).toHaveLength(2); // EV_BINDING_ID + ACC_ACTIVE_ID
    expect(detailMarkup).toContain('<td>FAIL</td>');

    // ADM-01: TG offerEnabled=true allows unchecking to A-off while disabling submit; TG offerEnabled=false disables checkbox and allows A-off submit.
    const tgBase = catalog.options[0];
    if (!tgBase) { throw new Error('missing TG option fixture'); }
    const tgEnabledCard = renderToStaticMarkup(createElement(ChannelOptionCard, {
      option: {
        ...tgBase,
        draft: {
          optionVersionId: VER_TG_ID,
          revision: 2,
          rowVersion: 1,
          offerEnabled: true,
          connectionId: null,
          displayLabel: 'Telegram',
          displayOrder: 30,
        },
      },
      connections: [],
      asOf: AS_OF,
      canManageOptions: true,
      busy: false,
      onSaveDraft: noop,
    }));
    expect(tgEnabledCard).toContain('<input type="checkbox" name="offerEnabled" checked=""/>');
    expect(tgEnabledCard).toContain('<button disabled="">Сохранить черновик</button>');

    const tgDisabledCard = renderToStaticMarkup(createElement(ChannelOptionCard, {
      option: tgBase,
      connections: [],
      asOf: AS_OF,
      canManageOptions: true,
      busy: false,
      onSaveDraft: noop,
    }));
    expect(tgDisabledCard).toContain('<input type="checkbox" disabled="" name="offerEnabled"/>');
    expect(tgDisabledCard).toContain('<button>Создать черновик</button>');

    // ADM-03: CustomerChannelsModalDialog rendering & modalKey uniqueness across modal kinds/IDs/modes.
    const revokeLiveMarkup = renderToStaticMarkup(createElement(CustomerChannelsModalDialog, {
      modal: { kind: 'revokeLiveAcceptance', acceptanceId: ACC_ID },
      busy: false,
      onCancel: noop,
      onConfirm: noop,
    }));
    expect(revokeLiveMarkup).toContain('<select name="reason">');
    expect(revokeLiveMarkup).toContain('CREDENTIAL_COMPROMISE');
    expect(revokeLiveMarkup).toContain('PROTOCOL_CHANGE');
    expect(revokeLiveMarkup).toContain('<option value="MANUAL" selected="">MANUAL</option>');

    const maintModalMarkup = renderToStaticMarkup(createElement(CustomerChannelsModalDialog, {
      modal: { kind: 'maintenance', connectionId: CONN_VK_ID, mode: 'ON' },
      busy: true,
      onCancel: noop,
      onConfirm: noop,
    }));
    expect(maintModalMarkup).toContain(MAINTENANCE_MODE_NOTE);
    expect(maintModalMarkup).toContain('<input maxLength="1000" required="" name="reason" value=""/>');
    expect(maintModalMarkup).toContain('<button disabled="">Подтвердить</button>');
    expect(maintModalMarkup).toContain('<button type="button" disabled="">Отмена</button>');

    const stateModalMarkup = renderToStaticMarkup(createElement(CustomerChannelsModalDialog, {
      modal: { kind: 'connectionState', connectionId: CONN_VK_ID, mode: 'SUSPEND' },
      busy: false,
      onCancel: noop,
      onConfirm: noop,
    }));
    expect(stateModalMarkup).toContain(SUSPEND_NOTE);

    expect(modalKey({ kind: 'maintenance', connectionId: CONN_VK_ID, mode: 'ON' }))
      .not.toBe(modalKey({ kind: 'maintenance', connectionId: CONN_VK_ID, mode: 'OFF' }));
    expect(modalKey({ kind: 'revokeEvidence', evidenceId: EV_BINDING_ID }))
      .not.toBe(modalKey({ kind: 'revokeEvidence', evidenceId: EV_SERVICE_ID }));
    expect(modalKey({ kind: 'publish', draftIds: [VER_VK_DRAFT_ID], expectedDraftVersions: { [VER_VK_DRAFT_ID]: 2 } }))
      .not.toBe(modalKey({ kind: 'abortLiveRun', runId: RUN_ID }));
  });

  it('renders Layer B bound connection ID fallback when boundConnectionId !== null and connections is empty', () => {
    const markup = renderToStaticMarkup(createElement(ChannelCatalogSection, {
      access: fullAccess,
      catalogSnapshot: { catalog: makeCatalog(), etag: '"v4"', asOf: AS_OF },
      connections: [],
      historySnapshot: null,
      historyOpen: false,
      lastValidation: null,
      busy: false,
      onSaveDraft: noop,
      onValidate: noop,
      onOpenPublish: noop,
      onToggleHistory: noop,
      onLoadMoreHistory: noop,
    }));

    expect(markup).toContain('Подключение не выбрано (<code>connectionId: null</code>).');
    expect(markup).toContain(`Привязано подключение ${CONN_VK_ID} (данные списка подключений недоступны).`);
    // ADM-02: Preserve active.connectionId inside <select name="connectionId"> when connections list is unavailable.
    expect(markup).toContain(`<option value="${CONN_VK_ID}" selected="">${CONN_VK_ID} (текущее подключение)</option>`);

    const withConnectionsMarkup = renderToStaticMarkup(createElement(ChannelCatalogSection, {
      access: fullAccess,
      catalogSnapshot: { catalog: makeCatalog(), etag: '"v4"', asOf: AS_OF },
      connections: [makeConnectionSummary()],
      historySnapshot: null,
      historyOpen: false,
      lastValidation: null,
      busy: false,
      onSaveDraft: noop,
      onValidate: noop,
      onOpenPublish: noop,
      onToggleHistory: noop,
      onLoadMoreHistory: noop,
    }));
    expect(withConnectionsMarkup).toContain(`<option value="${CONN_VK_ID}" selected="">vk-group-1 (SYNTHETIC, ACTIVE)</option>`);
    expect(withConnectionsMarkup).not.toContain('(текущее подключение)');
  });
});
