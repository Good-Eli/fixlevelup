/**
 * P07-STORE · STORE-20 regression · the CRM settings decoder accepts the ACCUMULATED history.
 *
 * `GET /api/v1/admin/cloud-witness/settings` is not paginated and not element-capped
 * (docs/P07-STORE-CONTRACT.md §4.3:225, §4.5): `admin-service.ts` returns the whole cumulative
 * `generations` journal and every profile revision. The client used to validate
 * `list(..., 256)` / `list(..., 512)`, so the screen broke after the 257th generation or the
 * 513th revision even though the response was perfectly well-formed.
 *
 * The limits are now DERIVED from the response byte budget instead of being an arbitrary
 * element cap: `boundedResponseText` refuses more than `SETTINGS_BYTES` (1 MiB) of body, and
 * every element has a minimum canonical size, so `1_048_576 / 128 = 8192` generations and
 * `1_048_576 / 256 = 4096` profiles are the numbers the byte budget implies.
 *
 * This file lives in `apps/web/tests` because the decoder is a web module: `apps/api`'s
 * `NodeNext` program cannot import it (its own transitive imports are extensionless), and the
 * contract puts the CRM client here anyway. It runs in the shared `node` Vitest environment,
 * so no `jsdom` is added.
 */
import { describe, expect, it } from 'vitest';
import { cloudWitnessReason, decodeCloudWitnessSettings } from '../app/crm/access/cloud-witness-client';
import { FormError } from '../app/crm/access/p0305-client';

const SEED_REVISION = '00000000-0000-4000-8000-000000000431';
/** The documented byte budget of one settings response (mirrors `SETTINGS_BYTES`). */
const SETTINGS_BYTES = 1_048_576;
const GENERATIONS_LIMIT = Math.floor(SETTINGS_BYTES / 128);
const PROFILES_LIMIT = Math.floor(SETTINGS_BYTES / 256);

/** A revision id that is valid, unique and stable for one revision number. */
function revisionId(index: number): string {
  // Version 4 / variant `10xx` (what the decoder's strict UUID accepts) and a hex-encoded
  // tail, so the id stays 36 characters for any index and is unique per revision.
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function generation(index: number): Record<string, unknown> {
  return {
    generation: index,
    // Generation 1 must stay the seed revision: the decoder does not require it, but keeping it
    // faithful to the real projection makes the fixture an honest one.
    profileRevisionId: index === 1 ? SEED_REVISION : revisionId(index),
    profileCode: 'YANDEX_CLOUD',
    activatedAt: '2026-12-04T09:00:00.000Z',
    reason: `Поколение ${String(index)}`,
  };
}

function profile(index: number): Record<string, unknown> {
  // EXACTLY the documented `GET /settings` profile projection (docs/API.md §12.4): the
  // registration `reason` is NOT part of it. A fixture that invented the field would make the
  // decoder look compatible with a server that never sends it.
  return {
    id: revisionId(index),
    profileCode: index % 2 === 1 ? 'YANDEX_CLOUD' : 'YANDEX_OBJECT_STORAGE',
    revision: index,
    endpoint: 'https://storage.yandexcloud.net',
    region: 'ru-central1',
    bucket: 'fixlevelup-witness-prod',
    keyPrefix: 'cloud-witness',
    configurationDigest: 'a'.repeat(64),
    createdAt: '2026-12-04T09:00:00.000Z',
    lastProbeStatus: null,
    lastProbeAt: null,
    lastProbeValidUntil: null,
  };
}

function settings(generations: number, profiles: number): Record<string, unknown> {
  return {
    activeGeneration: generations,
    activeProfileRevisionId: generations === 0 ? SEED_REVISION : revisionId(generations),
    activeProfileCode: 'YANDEX_CLOUD',
    rowVersion: 3,
    generations: Array.from({ length: generations }, (_unused, index) => generation(index + 1)),
    profiles: Array.from({ length: profiles }, (_unused, index) => profile(index + 1)),
  };
}

describe('P07-STORE settings decoder accepts the accumulated history (STORE-20)', () => {
  it('accepts histories far beyond the removed 256/512 element caps', () => {
    // The exact sizes the old caps rejected.
    expect(decodeCloudWitnessSettings(settings(300, 600)).generations).toHaveLength(300);
    expect(decodeCloudWitnessSettings(settings(300, 600)).profiles).toHaveLength(600);
    // The documented, byte-budget-derived maxima are accepted in full.
    expect(decodeCloudWitnessSettings(settings(GENERATIONS_LIMIT, 1)).generations)
      .toHaveLength(GENERATIONS_LIMIT);
    expect(decodeCloudWitnessSettings(settings(1, PROFILES_LIMIT)).profiles).toHaveLength(PROFILES_LIMIT);
  });

  it('still refuses an unbounded array one element above the derived maximum', () => {
    // The guard is a defence-in-depth bound, not a ceiling on legitimate growth: it only
    // triggers for a history the 1 MiB transport budget could not carry anyway.
    expect(() => decodeCloudWitnessSettings(settings(GENERATIONS_LIMIT + 1, 1))).toThrow();
    expect(() => decodeCloudWitnessSettings(settings(1, PROFILES_LIMIT + 1))).toThrow();
  });

  it('keeps every uniqueness and active-generation check on a long history', () => {
    // A duplicated generation, a duplicated revision id and a duplicated
    // `(profileCode, revision)` pair are all still refused at any length.
    const duplicatedGeneration = settings(300, 1);
    const generations = duplicatedGeneration['generations'] as Record<string, unknown>[];
    generations[299] = { ...(generations[298] ?? {}) };
    expect(() => decodeCloudWitnessSettings(duplicatedGeneration)).toThrow();

    const duplicatedId = settings(1, 600);
    const profiles = duplicatedId['profiles'] as Record<string, unknown>[];
    profiles[599] = { ...(profiles[598] ?? {}) };
    expect(() => decodeCloudWitnessSettings(duplicatedId)).toThrow();

    const duplicatedRevision = settings(1, 600);
    const sameRevision = duplicatedRevision['profiles'] as Record<string, unknown>[];
    const twin = sameRevision[598] ?? {};
    // A different id but the same `(profileCode, revision)`: still a protocol violation.
    sameRevision[599] = { ...twin, id: revisionId(4242) };
    expect(() => decodeCloudWitnessSettings(duplicatedRevision)).toThrow();

    // The active generation must exist in the journal, however long it is.
    const missingActive = settings(300, 1);
    missingActive['activeGeneration'] = 301;
    expect(() => decodeCloudWitnessSettings(missingActive)).toThrow();
  });

  it('still refuses a non-positive or non-integer active generation and rowVersion', () => {
    expect(() => decodeCloudWitnessSettings({ ...settings(2, 1), activeGeneration: 0 })).toThrow();
    expect(() => decodeCloudWitnessSettings({ ...settings(2, 1), activeGeneration: 1.5 })).toThrow();
    expect(() => decodeCloudWitnessSettings({ ...settings(2, 1), rowVersion: 0 })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// §4.3:228/§4.5 · P2-N1 · the `reason` bound counts CODE POINTS, not UTF-16 units
// ---------------------------------------------------------------------------

describe('P2-N1 · the reason bound is counted in code points', () => {
  const REASON_MAX = 500;
  /**
   * One emoji is ONE code point but TWO UTF-16 units, so `'😀'.repeat(300).length === 600`.
   * The server (`http.ts` `reason()` → `Array.from(value).length`) and the `043` CHECK
   * (`char_length(reason) <= 500`, which counts characters) both accept it.
   */
  const EMOJI = '😀';
  const reasonOf = (count: number): string => EMOJI.repeat(count);

  it('decodes a generation reason the server accepted (300 emoji = 600 UTF-16 units)', () => {
    const payload = settings(2, 1);
    const generations = payload['generations'] as Record<string, unknown>[];
    // Sanity: the fixture really is over the old `.length` bound.
    expect(reasonOf(300).length).toBe(600);
    expect(Array.from(reasonOf(300))).toHaveLength(300);
    generations[1] = { ...(generations[1] ?? {}), reason: reasonOf(300) };
    const decoded = decodeCloudWitnessSettings(payload);
    // A `.length`-based decoder threw here and failed the whole CRM tab closed on a VALID
    // response — that is exactly the P2-N1 defect.
    expect(decoded.generations[1]?.reason).toBe(reasonOf(300));
  });

  it('still refuses a generation reason of 501 code points', () => {
    const payload = settings(2, 1);
    const generations = payload['generations'] as Record<string, unknown>[];
    generations[1] = { ...(generations[1] ?? {}), reason: reasonOf(REASON_MAX + 1) };
    expect(() => decodeCloudWitnessSettings(payload)).toThrow();
  });

  it('accepts exactly 500 code points and refuses 501 in the reason form field', () => {
    // The form and the server must agree on the SAME bound, or the UI refuses input the API
    // would have taken (and vice versa).
    expect(cloudWitnessReason(reasonOf(REASON_MAX))).toBe(reasonOf(REASON_MAX));
    expect(cloudWitnessReason(reasonOf(300))).toBe(reasonOf(300));
    expect(Array.from(cloudWitnessReason(reasonOf(300)))).toHaveLength(300);
    expect(() => cloudWitnessReason(reasonOf(REASON_MAX + 1))).toThrow(FormError);
  });

  it('still refuses an empty or whitespace-only reason', () => {
    for (const empty of ['', '   ', '\t\n ', ' \u00a0 ', '\u0085', 'rotate\u0000key', 'bad\uD800surrogate']) {
      expect(() => cloudWitnessReason(empty)).toThrow(FormError);
    }
  });
});
