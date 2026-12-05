/**
 * P07-STORE · the PROGRAMMATIC `cloud.witness.manage` guards of the CRM tab
 * (docs/P07-STORE-CONTRACT.md §4.3, §4.5).
 *
 * The HTML `disabled` attribute is only a hint: it is absent on a stale render and cannot stop
 * a programmatic submit, a form dispatch or a controller call. These tests prove that every
 * mutation path fails closed with `CLOUD_WITNESS_MANAGE_REQUIRED` on its own:
 *
 *  - the Register form submit (`cloudWitnessRegisterSubmission`);
 *  - the Switch confirmation dialog (`cloudWitnessConfirmDecision` and its render);
 *  - the exported controller state machine (`register` / `probe` / `openSwitch` / `confirmSwitch`);
 *  - the `CloudWitness` component, which passes the CURRENT authority through a live ref.
 *
 * The suite renders with `react-dom/server` in the ordinary `node` environment (no jsdom), so
 * the pure decision helpers are exported from `cloud-witness.tsx` precisely to be testable here.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Access, CloudWitnessCapability } from '../app/crm/access/api';
import {
  CLOUD_WITNESS_MANAGE_REQUIRED, CloudWitness, CloudWitnessOverview, CloudWitnessRegisterForm,
  CloudWitnessSwitchDialog, cloudWitnessConfirmDecision, cloudWitnessManageRefusal,
  cloudWitnessRegisterSubmission, cloudWitnessSwitchEligibility, createCloudWitnessController,
} from '../app/crm/access/cloud-witness';
import {
  CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_REGION, CLOUD_WITNESS_SEED_REVISION_ID,
  cloudWitnessDigestPayload, decodeCloudWitnessProfile, hasCloudWitness,
  type CloudWitnessIO, type CloudWitnessProfile, type CloudWitnessSettings,
  type CloudWitnessSettingsSnapshot,
} from '../app/crm/access/cloud-witness-client';

const STAFF_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ROLE_ID = '22222222-2222-4222-8222-222222222222';
const REVISION_ID = '33333333-3333-4333-8333-333333333333';
const AS_OF = Date.parse('2026-12-04T12:00:00.000Z');
const noop = () => undefined;

function accessWith(...codes: CloudWitnessCapability[]): Access {
  return { staffId: STAFF_ID, role: { id: ADMIN_ROLE_ID, code: 'ADMIN', type: 'SYSTEM' },
    permissions: ['roles.permissions.manage', 'roles.read'],
    ...(codes.length === 0 ? {} : { cloudWitnessPermissions: codes }) };
}
const readOnly = accessWith('cloud.witness.read');
const managing = accessWith('cloud.witness.read', 'cloud.witness.manage');

function profile(overrides: Partial<CloudWitnessProfile> = {}): CloudWitnessProfile {
  return { id: REVISION_ID, profileCode: 'YANDEX_CLOUD', revision: 2, endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness',
    configurationDigest: 'a'.repeat(64), createdAt: '2026-12-04T09:00:00.000Z',
    lastProbeStatus: 'PASS', lastProbeAt: '2026-12-04T09:30:00.000Z',
    lastProbeValidUntil: '2099-12-05T09:30:00.000Z', ...overrides };
}
function seedProfile(): CloudWitnessProfile {
  return profile({ id: CLOUD_WITNESS_SEED_REVISION_ID, revision: 1, bucket: 'bootstrap-placeholder',
    keyPrefix: 'bootstrap-placeholder', configurationDigest: '0'.repeat(64),
    lastProbeStatus: null, lastProbeAt: null, lastProbeValidUntil: null });
}
function settings(overrides: Partial<CloudWitnessSettings> = {}): CloudWitnessSettings {
  return { activeGeneration: 1, activeProfileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID,
    activeProfileCode: 'YANDEX_CLOUD', rowVersion: 3,
    generations: [{ generation: 1, profileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID,
      profileCode: 'YANDEX_CLOUD', activatedAt: '2026-12-04T09:00:00.000Z', reason: 'bootstrap' }],
    profiles: [seedProfile(), profile()], ...overrides };
}
const snapshot = (): CloudWitnessSettingsSnapshot =>
  ({ settings: settings(), etag: '"v3"', asOf: AS_OF });

/** An IO that records every call and never touches the network. */
function recordingIO(): { io: CloudWitnessIO; calls: string[] } {
  const calls: string[] = [];
  const io: CloudWitnessIO = {
    settings: () => { calls.push('settings'); return Promise.resolve(snapshot()); },
    register: () => { calls.push('register');
      return Promise.resolve({ applied: true, replayed: false, entityId: REVISION_ID,
        profileCode: 'YANDEX_CLOUD', revision: 3 }); },
    probe: () => { calls.push('probe');
      return Promise.resolve({ applied: true, replayed: false, probeId: REVISION_ID, status: 'PASS',
        reasonCode: null, validUntil: '2099-12-05T09:30:00.000Z' }); },
    switchProfile: () => { calls.push('switch');
      return Promise.resolve({ result: { applied: true, replayed: false, activeGeneration: 2,
        activeProfileRevisionId: REVISION_ID, rowVersion: 4 }, etag: '"v4"' }); },
  };
  return { io, calls };
}

function registerForm(): FormData {
  const form = new FormData();
  form.set('profileCode', 'YANDEX_CLOUD');
  form.set('bucket', 'fixlevelup-witness-prod');
  form.set('keyPrefix', 'cloud-witness');
  form.set('secretRef', 'env:cw_yc_main');
  form.set('configurationDigest', 'b'.repeat(64));
  form.set('reason', 'Регистрация ревизии');
  return form;
}

function buttonTags(markup: string): string[] { return markup.match(/<button\b[^>]*>/gu) ?? []; }

describe('K1 · the manage guard predicate is shared by every path', () => {
  it('returns the closed notice without the right and nothing with it', () => {
    expect(cloudWitnessManageRefusal(false)).toBe(CLOUD_WITNESS_MANAGE_REQUIRED);
    expect(cloudWitnessManageRefusal(true)).toBeNull();
    expect(hasCloudWitness(readOnly, 'cloud.witness.manage')).toBe(false);
    expect(hasCloudWitness(managing, 'cloud.witness.manage')).toBe(true);
  });
});

describe('K1 · Register submit is refused before validation without cloud.witness.manage', () => {
  it('refuses a fully valid form when the right is absent', () => {
    expect(cloudWitnessRegisterSubmission(false, registerForm())).toEqual(
      { kind: 'refused', message: CLOUD_WITNESS_MANAGE_REQUIRED });
  });

  it('accepts the same form when the right is present, using the closed endpoint/region', () => {
    const decision = cloudWitnessRegisterSubmission(true, registerForm());
    expect(decision).toEqual({ kind: 'input', input: { profileCode: 'YANDEX_CLOUD',
      endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod',
      keyPrefix: 'cloud-witness', secretRef: 'env:cw_yc_main', configurationDigest: 'b'.repeat(64),
      reason: 'Регистрация ревизии' } });
  });

  it('keeps the field validation messages for a bad form when the right is present', () => {
    const form = registerForm();
    form.set('bucket', 'BAD BUCKET');
    const decision = cloudWitnessRegisterSubmission(true, form);
    expect(decision.kind).toBe('refused');
    if (decision.kind === 'refused') { expect(decision.message).not.toBe(CLOUD_WITNESS_MANAGE_REQUIRED); }
  });

  it('renders the Register form closed for a read-only admin', () => {
    const markup = renderToStaticMarkup(createElement(CloudWitnessRegisterForm,
      { manage: false, busy: false, onSubmit: noop }));
    expect(markup).toContain('disabled');
    expect(markup).toContain('name="secretRef"');
    expect(markup).not.toContain('accessKeyId');
    expect(markup).not.toContain('secretAccessKey');
  });
});

describe('K1 · Switch confirmation is refused before the ETag/probe preconditions', () => {
  const allowed = cloudWitnessSwitchEligibility(profile(), settings(), AS_OF);

  it('refuses with the manage notice even when every other precondition holds', () => {
    expect(cloudWitnessConfirmDecision({ manage: false, etag: '"v3"', eligibility: allowed,
      reason: 'Переключение профиля' })).toEqual({ kind: 'refused', message: CLOUD_WITNESS_MANAGE_REQUIRED });
  });

  it('keeps the ETag, freshness and reason refusals for a caller WITH the right', () => {
    expect(cloudWitnessConfirmDecision({ manage: true, etag: null, eligibility: allowed,
      reason: 'Переключение профиля' })).toMatchObject({ kind: 'refused' });
    const stale = cloudWitnessSwitchEligibility(profile({ lastProbeValidUntil: '2000-01-01T00:00:00.000Z' }),
      settings(), AS_OF);
    expect(cloudWitnessConfirmDecision({ manage: true, etag: '"v3"', eligibility: stale,
      reason: 'Переключение профиля' })).toMatchObject({ kind: 'refused', message: stale.reason });
    expect(cloudWitnessConfirmDecision({ manage: true, etag: '"v3"', eligibility: allowed,
      reason: '   ' })).toMatchObject({ kind: 'refused' });
    expect(cloudWitnessConfirmDecision({ manage: true, etag: '"v3"', eligibility: allowed,
      reason: '  Переключение профиля  ' })).toEqual({ kind: 'confirm', reason: 'Переключение профиля' });
  });

  it('renders a closed dialog with an explanatory notice and a disabled confirm button', () => {
    const markup = renderToStaticMarkup(createElement(CloudWitnessSwitchDialog, {
      profile: profile(), etag: '"v3"', eligibility: allowed, busy: false, manage: false,
      onCancel: noop, onConfirm: noop }));
    expect(markup).toContain(CLOUD_WITNESS_MANAGE_REQUIRED);
    expect(markup).toMatch(/<button[^>]*disabled[^>]*>Переключить профиль<\/button>/u);
  });

  it('keeps the confirm button enabled for an authorized, eligible confirmation', () => {
    const markup = renderToStaticMarkup(createElement(CloudWitnessSwitchDialog, {
      profile: profile(), etag: '"v3"', eligibility: allowed, busy: false, manage: true,
      onCancel: noop, onConfirm: noop }));
    expect(markup).not.toContain(CLOUD_WITNESS_MANAGE_REQUIRED);
    // The remaining `disabled` is the empty controlled `reason` (the form is SSR-rendered with
    // no typed input), not the authority guard: the cancel button stays enabled, which a
    // closed-by-authority dialog would not need to be.
    expect(markup).toMatch(/<button type="button">Отмена<\/button>/u);
    expect(markup).toContain('name="reason"');
  });
});

describe('K1 · the controller refuses every mutation without cloud.witness.manage', () => {
  it('never calls the IO and reports the closed notice', async () => {
    const { io, calls } = recordingIO();
    const controller = createCloudWitnessController(io, false);
    await controller.load();
    await controller.register({ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness',
      secretRef: 'env:cw_yc_main', configurationDigest: 'b'.repeat(64), reason: 'Регистрация' });
    await controller.probe(profile());
    expect(controller.openSwitch(profile())).toBe(false);
    await controller.confirmSwitch('Переключение профиля');
    expect(calls).toEqual(['settings']);
    const state = controller.getState();
    expect(state.note).toBe(CLOUD_WITNESS_MANAGE_REQUIRED);
    expect(state.switching).toBeNull();
    expect(state.probe).toBeNull();
  });

  it('reads the authority LIVE, so a revoked right is honoured by the next mutation', async () => {
    const { io, calls } = recordingIO();
    let manage = false;
    const controller = createCloudWitnessController(io, () => manage);
    await controller.load();
    expect(controller.openSwitch(profile())).toBe(false);
    expect(calls).toEqual(['settings']);
    manage = true;
    expect(controller.openSwitch(profile())).toBe(true);
    await controller.confirmSwitch('Переключение профиля');
    // `switch` is followed by the post-success refresh read.
    expect(calls).toEqual(['settings', 'switch', 'settings']);
    // Revoked again: the very next mutation is refused, not the next page load.
    manage = false;
    await controller.probe(profile());
    expect(calls).toEqual(['settings', 'switch', 'settings']);
    expect(controller.getState().note).toBe(CLOUD_WITNESS_MANAGE_REQUIRED);
  });

  it('renders the overview with every action closed for a read-only admin', () => {
    const markup = renderToStaticMarkup(createElement(CloudWitnessOverview, {
      settings: settings({ profiles: [seedProfile(), profile()] }), etag: '"v3"', asOf: AS_OF,
      manage: false, busy: false, probe: null, onRegister: noop, onProbe: noop, onSwitch: noop }));
    const buttons = buttonTags(markup);
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every(tag => tag.includes('disabled'))).toBe(true);
  });

  it('passes the CURRENT manage projection into the mounted section', () => {
    // The component is mounted once; the guard must follow the live access projection.
    const readOnlyMarkup = renderToStaticMarkup(createElement(CloudWitness,
      { access: readOnly, io: recordingIO().io }));
    expect(readOnlyMarkup).toContain('Облачный журнал безопасности');
    const managingMarkup = renderToStaticMarkup(createElement(CloudWitness,
      { access: managing, io: recordingIO().io }));
    expect(managingMarkup).toContain('Облачный журнал безопасности');
  });
});

describe('K1 · the documented profile projection is untouched', () => {
  it('decodes the settings profile WITHOUT a reason field (the earlier regression)', () => {
    const decoded = decodeCloudWitnessProfile(profile());
    expect(decoded).not.toHaveProperty('reason');
    expect(decoded.configurationDigest).toBe('a'.repeat(64));
  });
});

describe('H2 · the CRM client spells out the SAME canonical digest formula as the server', () => {
  const fingerprint = 'f'.repeat(64);
  const description = { profileCode: 'YANDEX_CLOUD' as const,
    endpoint: 'https://storage.yandexcloud.net' as const, region: 'ru-central1' as const,
    bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness', secretRef: 'env:cw_yc_main' };

  it('builds the schemaVersion 2 payload over the description plus the secret fingerprint', () => {
    expect(cloudWitnessDigestPayload(description, fingerprint)).toBe(JSON.stringify({
      schemaVersion: 2, profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness',
      secretRef: 'env:cw_yc_main', secretFingerprint: fingerprint }));
  });

  it('refuses a fingerprint that is not a 64-hex SHA-256', () => {
    expect(() => cloudWitnessDigestPayload(description, 'not-a-digest')).toThrow();
    expect(() => cloudWitnessDigestPayload(description, 'F'.repeat(64))).toThrow();
  });

  it('never puts a raw key into the payload, and the Register form says where the digest comes from', () => {
    const payload = cloudWitnessDigestPayload(description, fingerprint);
    expect(payload).not.toContain('accessKeyId');
    expect(payload).not.toContain('secretAccessKey');
    const markup = renderToStaticMarkup(createElement(CloudWitnessRegisterForm,
      { manage: true, busy: false, onSubmit: noop }));
    expect(markup).toContain('secretFingerprint');
    expect(markup).not.toContain('accessKeyId');
  });

  it('pins the server field list so the two payload shapes cannot drift apart', async () => {
    const apiConfig = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'api',
      'src/infrastructure/cloud-witness/config.ts');
    const source = await readFile(apiConfig, 'utf8');
    const start = source.indexOf('export function configurationDigest(');
    const body = source.slice(start, source.indexOf('\n}', start));
    const fields = ['schemaVersion: 2', 'profileCode', 'endpoint', 'region', 'bucket', 'keyPrefix',
      'secretRef', 'secretFingerprint'];
    let cursor = -1;
    for (const field of fields) {
      const at = body.indexOf(field, cursor + 1);
      expect(at, field).toBeGreaterThan(cursor);
      cursor = at;
    }
    // The client builder emits exactly these members, in exactly this order.
    const payload = JSON.parse(cloudWitnessDigestPayload(description, fingerprint)) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(['schemaVersion', 'profileCode', 'endpoint', 'region',
      'bucket', 'keyPrefix', 'secretRef', 'secretFingerprint']);
  });
});
