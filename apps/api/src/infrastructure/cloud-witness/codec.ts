/**
 * P07-STORE · deterministic canonical JSON and SHA-256 (docs/P07-STORE-CONTRACT.md §3.1).
 *
 * Every witness object, manifest payload and request digest is serialized by exactly this
 * function, so a `412 PreconditionFailed` comparison is a byte comparison of two values
 * produced by the same code: object keys sorted recursively, `undefined` members dropped,
 * no insignificant whitespace, and arrays kept in their declared order.
 *
 * `schemaVersion` is always explicit and always the first-class member of an envelope; the
 * codec never invents a default for it.
 */
import { createHash } from 'node:crypto';

export const WITNESS_SCHEMA_VERSION = 1 as const;

/** Canonical JSON: object keys sorted, `undefined` members dropped, arrays in order. */
export function canonicalJson(value: unknown): string {
  if (value === null) { return 'null'; }
  if (typeof value === 'string') { return JSON.stringify(value); }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) { throw new TypeError('Non-finite number'); }
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') { return value ? 'true' : 'false'; }
  if (Array.isArray(value)) { return `[${value.map(canonicalJson).join(',')}]`; }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const member = record[key];
      if (member === undefined) { continue; }
      members.push(`${JSON.stringify(key)}:${canonicalJson(member)}`);
    }
    return `{${members.join(',')}}`;
  }
  // A function, symbol or bigint is never part of a witness payload: refuse rather than
  // silently serialize `undefined` (which would make two different objects collide).
  throw new TypeError('Unsupported canonical JSON value');
}

/** UTF-8 bytes of the canonical form. */
export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8');
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `sha256` of the canonical JSON of `value`. */
export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalBytes(value));
}

/**
 * The canonical digest of a witness envelope.
 *
 * §3.3: every contour object carries `{ v, contour, profileCode, generation, sequence,
 * previousHash, payload, sha256 }`, and `sha256` is computed over the canonical JSON of
 * `payload` PLUS the envelope headers — so a header rewrite (another generation, another
 * contour, another profile) moves the digest even when the payload is unchanged.
 */
export interface WitnessEnvelope<T> {
  readonly v: typeof WITNESS_SCHEMA_VERSION;
  readonly contour: WitnessContour;
  readonly profileCode: string;
  readonly generation: number;
  readonly sequence: number;
  readonly previousHash: string | null;
  readonly payload: T;
  readonly sha256: string;
}
export const WITNESS_CONTOURS = ['revocation', 'file-ledger', 'file-floor', 'client-files'] as const;
export type WitnessContour = (typeof WITNESS_CONTOURS)[number];

/** The digest input of an envelope: headers plus the canonical payload, never `sha256`. */
export function envelopeDigestInput(headers: {
  readonly v: number; readonly contour: string; readonly profileCode: string;
  readonly generation: number; readonly sequence: number; readonly previousHash: string | null;
}, payload: unknown): string {
  return canonicalJson({ ...headers, payload });
}

export function envelopeSha256(headers: {
  readonly v: number; readonly contour: string; readonly profileCode: string;
  readonly generation: number; readonly sequence: number; readonly previousHash: string | null;
}, payload: unknown): string {
  return sha256Hex(Buffer.from(envelopeDigestInput(headers, payload), 'utf8'));
}

/** Builds one envelope and its digest. */
export function witnessEnvelope<T>(contour: WitnessContour, profileCode: string, generation: number,
  sequence: number, previousHash: string | null, payload: T): WitnessEnvelope<T> {
  const headers = { v: WITNESS_SCHEMA_VERSION, contour, profileCode, generation, sequence, previousHash };
  return Object.freeze({ ...headers, payload, sha256: envelopeSha256(headers, payload) });
}

/** Zero-padded S3 key fragments (§3.3). */
export function padded(value: number | bigint, width: number): string {
  const text = String(value);
  if (!/^[0-9]+$/.test(text)) { throw new TypeError('Non-integer key fragment'); }
  return text.padStart(width, '0');
}

/**
 * An exact integer from a SQL `bigint` (always delivered as a string by `pg`).
 *
 * The wire DTO, the ETag and the S3 key all carry these counters as JavaScript numbers, so a
 * value outside `Number.MAX_SAFE_INTEGER` would be silently ROUNDED — the envelope sequence
 * and the key fragment would disagree, and `If-Match` could not faithfully compare versions.
 * An unrepresentable value is therefore a closed refusal, never a rounded one.
 */
export function exactInteger(value: string | number | bigint, what: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new TypeError(`Unrepresentable ${what}`);
  }
  return parsed;
}
