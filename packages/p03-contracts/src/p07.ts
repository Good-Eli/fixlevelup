/**
 * P07 channel DTOs (docs/P07-01-CONTRACT.md §3, docs/P07-CORE-CONTRACT.md §2).
 *
 * The same discipline as `p05.ts`: closed objects, no `unknown` members, an extra
 * member is `UNKNOWN_FIELD` rather than "ignored". One error vocabulary is shared
 * with P05 (`P05DecodeError`), so a decode failure is mapped by `p05DecodeStatus`
 * exactly once and the transport never invents a second classification.
 *
 * Three things are deliberately NOT part of the wire body:
 *   * `P07ChannelContext` and `P07ChannelProof` are filled by the adapter after it
 *     authenticated the platform event; a body field with either name is refused;
 *   * the phone number exists only inside the proof (`proof.number`), never in the
 *     form, so a client cannot propose a number it did not prove;
 *   * the city, the source label and the request id are server facts.
 *
 * The contact name is not identity evidence: it comes from the platform profile
 * (`context.displayName`) and is only displayed.
 */
import { P05DecodeError } from './p05.js';
import type { P05Address, P05Appliance, P05Fault } from './p05.js';
import { decodeP05Address, decodeP05Appliance, decodeP05Fault } from './p05.js';

// ---------------------------------------------------------------------------
// Vocabularies.
// ---------------------------------------------------------------------------

export const P07_PROVIDERS = Object.freeze(['TG', 'VK', 'MAX'] as const);
export type P07Provider = (typeof P07_PROVIDERS)[number];

export const P07_ENVIRONMENTS = Object.freeze(['SYNTHETIC', 'LIVE'] as const);
export type P07Environment = (typeof P07_ENVIRONMENTS)[number];

/**
 * Number-proof methods. `VK_MINIAPP_CONTACT` stays in the schema vocabulary but is
 * never accepted: the verification flag is not reproducible across VK clients
 * (core §2.5), so VK does not take part in number proof in the first release.
 */
export const P07_PROOF_METHODS = Object.freeze([
  'TG_CONTACT_REQUEST', 'MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT', 'VK_MINIAPP_CONTACT', 'SYNTHETIC_TEST',
] as const);
export type ChannelProofMethod = (typeof P07_PROOF_METHODS)[number];

/** Methods the schema accepts at all (the VK one is refused by a CHECK too). */
export const P07_ACCEPTED_PROOF_METHODS: Readonly<Record<P07Provider, readonly ChannelProofMethod[]>> = Object.freeze({
  TG: Object.freeze(['TG_CONTACT_REQUEST'] as const),
  MAX: Object.freeze(['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT'] as const),
  VK: Object.freeze([] as const),
});

export const P07_SENDER_LINK_KINDS = Object.freeze([
  'TG_USER_ID_MATCH', 'MAX_BOT_HMAC', 'MAX_MINIAPP_HMAC', 'SYNTHETIC',
] as const);
export type SenderLinkKind = (typeof P07_SENDER_LINK_KINDS)[number];

/**
 * The one method each sender-link kind may accompany (§2.2). `VK_MINIAPP_CONTACT`
 * is deliberately absent: the method is refused before this map is consulted, so a
 * mapping for it would read as a permission that does not exist.
 */
const METHOD_SENDER_LINK: Readonly<Record<Exclude<ChannelProofMethod, 'VK_MINIAPP_CONTACT'>, SenderLinkKind>> = Object.freeze({
  TG_CONTACT_REQUEST: 'TG_USER_ID_MATCH',
  MAX_BOT_CONTACT: 'MAX_BOT_HMAC',
  MAX_MINIAPP_CONTACT: 'MAX_MINIAPP_HMAC',
  SYNTHETIC_TEST: 'SYNTHETIC',
});

/**
 * The source label is chosen by the SERVER from the trusted provider. The client
 * and the adapter never name a label, and the id is resolved from the reference
 * book inside the intake transaction (core §9.6).
 */
export const P07_SOURCE_CODES: Readonly<Record<P07Provider, string>> = Object.freeze({
  TG: 'CHANNEL_TG', VK: 'CHANNEL_VK', MAX: 'CHANNEL_MAX',
});

/** Contact name shown to staff when the platform profile carries no name (D17). */
export const P07_CONTACT_NAME_FALLBACK = 'Клиент канала';

/** Bounds of a requested visit window (§3.3): the database allows at most seven. */
export const P07_MAX_VISIT_WINDOWS = 7;
export const P07_MAX_WINDOW_MS = 8 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Client status vocabulary (D6).
// ---------------------------------------------------------------------------

export const P07_CLIENT_STATUSES = Object.freeze([
  'ACCEPTED', 'UNDER_REVIEW', 'IN_PROGRESS', 'CLOSED', 'CANCELLED', 'UNKNOWN',
] as const);
export type ClientStatus = (typeof P07_CLIENT_STATUSES)[number];

// ---------------------------------------------------------------------------
// Trusted context and proof.
// ---------------------------------------------------------------------------

/** Platform context. Filled ONLY by the adapter after verifying the event. */
export interface P07ChannelContext {
  readonly provider: P07Provider;
  readonly connectionId: string;
  /** Immutable platform account id; a decimal string for Telegram, never a number. */
  readonly subject: string;
  /** Platform profile name; display only, never identity evidence. */
  readonly displayName?: string;
  readonly environment: P07Environment;
}

/** Proof that the number belongs to the sender, not merely forwarded to us. */
export type SenderLinkEvidence =
  | { readonly kind: 'TG_USER_ID_MATCH'; readonly contactUserId: string; readonly fromId: string }
  | { readonly kind: 'MAX_BOT_HMAC'; readonly hmacVerified: true }
  | { readonly kind: 'MAX_MINIAPP_HMAC'; readonly hmacVerified: true; readonly userId: string }
  | { readonly kind: 'SYNTHETIC'; readonly synthetic: true };

/** Server verdict taken once, at acceptance (D61). */
export interface P07ProofAdmission {
  readonly receivedAt: string;
  readonly validUntil: string;
  readonly fresh: boolean;
}

/**
 * Number proof. The raw platform message is never carried: only its digest.
 * `provider`/`connectionId`/`subject` are part of the proof itself, so the service
 * can prove it was issued for the context it was handed.
 */
export interface P07ChannelProof {
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly subject: string;
  readonly method: ChannelProofMethod;
  /** E.164, normalized by the adapter. */
  readonly number: string;
  /** 64 lowercase hex characters. */
  readonly payloadSha256: string;
  readonly issuedAt: string;
  readonly admission: P07ProofAdmission;
  readonly senderLink: SenderLinkEvidence;
}

// ---------------------------------------------------------------------------
// Form and submission.
// ---------------------------------------------------------------------------

export interface P07Consent {
  /** Version of the CONSENT_FORM document the client actually saw. */
  readonly documentVersionId: string;
  /** Identifier of one consent act; unique together with the endpoint. */
  readonly evidenceRef: string;
}

export interface P07VisitWindow { readonly from: string; readonly to: string }

/** The only decodable part of the request. */
export interface P07ChannelForm {
  readonly appliance: P05Appliance;
  readonly fault: P05Fault;
  readonly address: P05Address;
  /** A wish, not a booking: no visit, slot or appointment is created. */
  readonly preferredWindows?: readonly P07VisitWindow[];
  /** Explicit "do not call". Its absence is NOT a permission to call (D2). */
  readonly noCall: boolean;
  readonly consent: P07Consent;
}

export interface P07ChannelSubmit {
  /** Trusted adapter context, never a body member. */
  readonly channel: P07ChannelContext;
  /** Trusted adapter proof, never a body member. */
  readonly proof: P07ChannelProof;
  /** Command key in the verified account's namespace. */
  readonly idempotencyKey: string;
  readonly form: P07ChannelForm;
  /** Optional 04c pre-submit draft id and selected attachment intent ids. */
  readonly draftId?: string;
  readonly attachmentIntentIds?: readonly string[];
}

// ---------------------------------------------------------------------------
// Results.
// ---------------------------------------------------------------------------

export interface P07SubmitResult {
  readonly applied: true;
  /** `false` — created now; `true` — the original result of this key. */
  readonly replayed: boolean;
  readonly publicNumber: string;
  readonly clientStatus: ClientStatus;
  readonly version: number;
}

/** A history row carries the public number and the client status, nothing else. */
export interface P07HistoryItem {
  readonly publicNumber: string;
  readonly clientStatus: ClientStatus;
}

export interface P07HistoryPage {
  readonly items: readonly P07HistoryItem[];
  readonly nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Primitive helpers (same rules as p05.ts).
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const E164 = /^\+[1-9][0-9]{9,14}$/u;

function fail(kind: 'MALFORMED' | 'SEMANTIC', code: P05DecodeError['code'], path: string): never {
  throw new P05DecodeError(kind, code, path);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) { return false; }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function object(value: unknown, path: string, allowed: readonly string[], required: readonly string[]): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) { return fail('MALFORMED', 'BAD_TYPE', path); }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) { return fail('MALFORMED', 'UNKNOWN_FIELD', `${path}.${key}`); }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) { return fail('MALFORMED', 'MISSING_FIELD', `${path}.${key}`); }
  }
  return value;
}

function hasForbiddenControl(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) { continue; }
    if (codePoint === 0x7f || codePoint < 0x20) { return true; }
  }
  return false;
}

function text(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string') { return fail('MALFORMED', 'BAD_TYPE', path); }
  if (value !== value.normalize('NFC') || value !== value.trim()) { return fail('MALFORMED', 'BAD_FORMAT', path); }
  if (value.length < min || value.length > max) { return fail('MALFORMED', 'OUT_OF_RANGE', path); }
  if (hasForbiddenControl(value)) { return fail('MALFORMED', 'BAD_FORMAT', path); }
  return value;
}

function uuid(value: unknown, path: string): string {
  if (typeof value !== 'string') { return fail('MALFORMED', 'BAD_TYPE', path); }
  if (!UUID.test(value)) { return fail('MALFORMED', 'BAD_FORMAT', path); }
  return value;
}

function instant(value: unknown, path: string): string {
  if (typeof value !== 'string' || !INSTANT.test(value)) { return fail('MALFORMED', 'BAD_FORMAT', path); }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) { return fail('MALFORMED', 'BAD_FORMAT', path); }
  return value;
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string') { return fail('MALFORMED', 'BAD_TYPE', path); }
  const match = allowed.find((entry) => entry === value);
  if (match === undefined) { return fail('MALFORMED', 'BAD_VALUE', path); }
  return match;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') { return fail('MALFORMED', 'BAD_TYPE', path); }
  return value;
}

function freeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) { freeze(entry); }
  } else if (isRecord(value)) {
    for (const key of Object.keys(value)) { freeze(value[key]); }
  }
  return Object.freeze(value);
}

// ---------------------------------------------------------------------------
// Decoders.
// ---------------------------------------------------------------------------

export function decodeP07ChannelContext(value: unknown, path = '$.channel'): P07ChannelContext {
  const record = object(value, path, ['provider', 'connectionId', 'subject', 'displayName', 'environment'],
    ['provider', 'connectionId', 'subject', 'environment']);
  const displayName = record['displayName'] === undefined
    ? undefined
    : text(record['displayName'], `${path}.displayName`, 1, 200);
  return freeze({
    provider: oneOf(record['provider'], `${path}.provider`, P07_PROVIDERS),
    connectionId: uuid(record['connectionId'], `${path}.connectionId`),
    // A decimal string, never a number: Telegram ids do not survive `number`.
    subject: text(record['subject'], `${path}.subject`, 1, 160),
    ...(displayName === undefined ? {} : { displayName }),
    environment: oneOf(record['environment'], `${path}.environment`, P07_ENVIRONMENTS),
  });
}

function decodeSenderLink(value: unknown, path: string): SenderLinkEvidence {
  if (!isRecord(value)) { return fail('MALFORMED', 'BAD_TYPE', path); }
  const kind = oneOf(value['kind'], `${path}.kind`, P07_SENDER_LINK_KINDS);
  if (kind === 'TG_USER_ID_MATCH') {
    const record = object(value, path, ['kind', 'contactUserId', 'fromId'], ['kind', 'contactUserId', 'fromId']);
    return freeze({
      kind,
      contactUserId: text(record['contactUserId'], `${path}.contactUserId`, 1, 160),
      fromId: text(record['fromId'], `${path}.fromId`, 1, 160),
    });
  }
  if (kind === 'MAX_BOT_HMAC') {
    const record = object(value, path, ['kind', 'hmacVerified'], ['kind', 'hmacVerified']);
    const verified = boolean(record['hmacVerified'], `${path}.hmacVerified`);
    // A missing or unverified flag is never treated as verified (§2.4).
    if (!verified) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.hmacVerified`); }
    return freeze({ kind, hmacVerified: true });
  }
  if (kind === 'MAX_MINIAPP_HMAC') {
    const record = object(value, path, ['kind', 'hmacVerified', 'userId'], ['kind', 'hmacVerified', 'userId']);
    const verified = boolean(record['hmacVerified'], `${path}.hmacVerified`);
    if (!verified) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.hmacVerified`); }
    return freeze({ kind, hmacVerified: true, userId: text(record['userId'], `${path}.userId`, 1, 160) });
  }
  const record = object(value, path, ['kind', 'synthetic'], ['kind', 'synthetic']);
  const synthetic = boolean(record['synthetic'], `${path}.synthetic`);
  if (!synthetic) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.synthetic`); }
  return freeze({ kind: 'SYNTHETIC', synthetic: true });
}

/**
 * Decodes the proof and refuses every internally inconsistent combination:
 * a method the provider does not have, a sender-link kind that does not belong to
 * the method, an admission window that cannot exist (`issued >= validUntil`), a
 * `fresh` flag that contradicts its own window, and a number that is not E.164.
 * Refusing here keeps the service free of "is this even a proof" checks.
 *
 * A proof that arrived after `validUntil` (or a negative clock skew) is NOT a decoder
 * error: it is a well-formed proof with `fresh: false`, and the domain answers
 * `409 CHANNEL_PROOF_STALE` (`§2.4`). Rejecting it here would surface `422 BAD_VALUE`
 * and hide the domain verdict.
 */
export function decodeP07ChannelProof(value: unknown, path = '$.proof'): P07ChannelProof {
  const record = object(value, path,
    ['provider', 'connectionId', 'subject', 'method', 'number', 'payloadSha256', 'issuedAt', 'admission', 'senderLink'],
    ['provider', 'connectionId', 'subject', 'method', 'number', 'payloadSha256', 'issuedAt', 'admission', 'senderLink']);
  const provider = oneOf(record['provider'], `${path}.provider`, P07_PROVIDERS);
  const method = oneOf(record['method'], `${path}.method`, P07_PROOF_METHODS);
  if (!P07_ACCEPTED_PROOF_METHODS[provider].includes(method) && method !== 'SYNTHETIC_TEST') {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.method`);
  }
  if (method === 'VK_MINIAPP_CONTACT') { return fail('SEMANTIC', 'BAD_VALUE', `${path}.method`); }
  const number = record['number'];
  if (typeof number !== 'string') { return fail('MALFORMED', 'BAD_TYPE', `${path}.number`); }
  if (!E164.test(number)) { return fail('MALFORMED', 'BAD_FORMAT', `${path}.number`); }
  const sha = record['payloadSha256'];
  if (typeof sha !== 'string') { return fail('MALFORMED', 'BAD_TYPE', `${path}.payloadSha256`); }
  if (!SHA256.test(sha)) { return fail('MALFORMED', 'BAD_FORMAT', `${path}.payloadSha256`); }
  const issuedAt = instant(record['issuedAt'], `${path}.issuedAt`);
  const admissionRecord = object(record['admission'], `${path}.admission`,
    ['receivedAt', 'validUntil', 'fresh'], ['receivedAt', 'validUntil', 'fresh']);
  const receivedAt = instant(admissionRecord['receivedAt'], `${path}.admission.receivedAt`);
  const validUntil = instant(admissionRecord['validUntil'], `${path}.admission.validUntil`);
  const fresh = boolean(admissionRecord['fresh'], `${path}.admission.fresh`);
  const issued = Date.parse(issuedAt);
  const received = Date.parse(receivedAt);
  const until = Date.parse(validUntil);
  // Only the STRUCTURE of the window is decoded here: a proof that arrived after
  // `validUntil` (or a clock skew that puts `receivedAt` before `issuedAt`) is a
  // well-formed proof with `fresh: false`, and refusing it as a decode error would
  // hide the domain's `409 CHANNEL_PROOF_STALE` behind a `422 BAD_VALUE`. What is
  // still refused is a window that cannot exist (`issued >= until`) and a `fresh`
  // flag that contradicts the window it claims to describe (`040:239`).
  if (!(issued < until)) {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.admission`);
  }
  if (fresh !== (issued <= received && received <= until)) {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.admission.fresh`);
  }
  const senderLink = decodeSenderLink(record['senderLink'], `${path}.senderLink`);
  const subject = text(record['subject'], `${path}.subject`, 1, 160);
  // `VK_MINIAPP_CONTACT` was already refused above, so the map is total over the
  // methods that can reach this point.
  if (METHOD_SENDER_LINK[method] !== senderLink.kind) {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.senderLink.kind`);
  }
  // D20: the number must be proven for the SENDER. When the method carries both
  // ids, they must be the same account — otherwise a forwarded contact card would
  // pass as proof of the forwarder's own number.
  if (senderLink.kind === 'TG_USER_ID_MATCH' && senderLink.contactUserId !== senderLink.fromId) {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.senderLink`);
  }
  if (senderLink.kind === 'TG_USER_ID_MATCH' && senderLink.fromId !== subject) {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.senderLink.fromId`);
  }
  if (senderLink.kind === 'MAX_MINIAPP_HMAC' && senderLink.userId !== subject) {
    return fail('SEMANTIC', 'BAD_VALUE', `${path}.senderLink.userId`);
  }
  return freeze({
    provider,
    connectionId: uuid(record['connectionId'], `${path}.connectionId`),
    subject,
    method, number, payloadSha256: sha, issuedAt,
    admission: freeze({ receivedAt, validUntil, fresh }),
    senderLink,
  });
}

/**
 * Why the proof cannot be used for this context, or `null` when it can.
 * Each mismatch is a separate value so the service can refuse before any write
 * and the test can prove every field is really compared.
 */
export type P07ProofBindingRefusal = 'PROVIDER_MISMATCH' | 'CONNECTION_MISMATCH' | 'SUBJECT_MISMATCH';

export function checkP07ProofBinding(context: P07ChannelContext, proof: P07ChannelProof): P07ProofBindingRefusal | null {
  if (proof.provider !== context.provider) { return 'PROVIDER_MISMATCH'; }
  if (proof.connectionId !== context.connectionId) { return 'CONNECTION_MISMATCH'; }
  if (proof.subject !== context.subject) { return 'SUBJECT_MISMATCH'; }
  return null;
}

/**
 * `SYNTHETIC_TEST` is accepted only in a synthetic composition AND only where the
 * provider has no real method yet; in a live environment it is not a proof at all.
 * The provider is part of the answer, so a synthetic proof on a VK connection is
 * not silently treated as "the one method VK has".
 */
export function proofMethodAdmitted(context: P07ChannelContext, proof: P07ChannelProof): boolean {
  if (proof.provider !== context.provider) { return false; }
  if (proof.method === 'MAX_MINIAPP_CONTACT' && (proof.senderLink.kind !== 'MAX_MINIAPP_HMAC'
    || proof.senderLink.userId !== proof.subject || proof.subject !== context.subject)) {
    return false;
  }
  if (proof.method === 'SYNTHETIC_TEST') {
    return context.environment === 'SYNTHETIC' && context.provider === 'TG';
  }
  return P07_ACCEPTED_PROOF_METHODS[context.provider].includes(proof.method);
}

/**
 * Visit windows: at most seven, each at most eight hours, `to > from`, sorted and
 * non-overlapping. Violations are semantic (422), not malformed (400).
 */
export function decodeP07VisitWindows(value: unknown, path = '$.preferredWindows'): readonly P07VisitWindow[] {
  if (!Array.isArray(value)) { return fail('MALFORMED', 'BAD_TYPE', path); }
  if (value.length > P07_MAX_VISIT_WINDOWS) { return fail('SEMANTIC', 'OUT_OF_RANGE', path); }
  const windows: P07VisitWindow[] = [];
  for (const [index, entry] of value.entries()) {
    const record = object(entry, `${path}[${String(index)}]`, ['from', 'to'], ['from', 'to']);
    const from = instant(record['from'], `${path}[${String(index)}].from`);
    const to = instant(record['to'], `${path}[${String(index)}].to`);
    const span = Date.parse(to) - Date.parse(from);
    if (span <= 0) { return fail('SEMANTIC', 'VISIT_WINDOW_INVALID', `${path}[${String(index)}]`); }
    if (span > P07_MAX_WINDOW_MS) { return fail('SEMANTIC', 'VISIT_WINDOW_TOO_WIDE', `${path}[${String(index)}]`); }
    windows.push(freeze({ from, to }));
  }
  const sorted = [...windows].sort((left, right) => Date.parse(left.from) - Date.parse(right.from));
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (previous === undefined || current === undefined) { continue; }
    if (Date.parse(current.from) < Date.parse(previous.to)) {
      return fail('SEMANTIC', 'BAD_VALUE', path);
    }
  }
  return freeze(windows);
}

export function decodeP07Consent(value: unknown, path = '$.form.consent'): P07Consent {
  const record = object(value, path, ['documentVersionId', 'evidenceRef'], ['documentVersionId', 'evidenceRef']);
  const documentVersionId = uuid(record['documentVersionId'], `${path}.documentVersionId`);
  const evidenceRef = uuid(record['evidenceRef'], `${path}.evidenceRef`);
  // The act identifier is a separate fact; it can never be the document version.
  if (documentVersionId === evidenceRef) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.evidenceRef`); }
  return freeze({ documentVersionId, evidenceRef });
}

/**
 * The form is closed: `provider`, `connectionId`, `subject`, `displayName`,
 * `phone`, `cityId`, `sourceEntryId`, `noCallReason` and `requestId` are absent by
 * construction, so sending any of them is `UNKNOWN_FIELD` instead of "ignored".
 */
export function decodeP07ChannelForm(value: unknown, path = '$.form'): P07ChannelForm {
  const record = object(value, path,
    ['appliance', 'fault', 'address', 'preferredWindows', 'noCall', 'consent'],
    ['appliance', 'fault', 'address', 'noCall', 'consent']);
  const preferredWindows = record['preferredWindows'] === undefined
    ? undefined
    : decodeP07VisitWindows(record['preferredWindows'], `${path}.preferredWindows`);
  return freeze({
    appliance: decodeP05Appliance(record['appliance'], `${path}.appliance`),
    fault: decodeP05Fault(record['fault'], `${path}.fault`),
    address: decodeP05Address(record['address'], `${path}.address`),
    ...(preferredWindows === undefined ? {} : { preferredWindows }),
    noCall: boolean(record['noCall'], `${path}.noCall`),
    consent: decodeP07Consent(record['consent'], `${path}.consent`),
  });
}

/**
 * The complete submission: trusted context and proof plus the decoded form.
 * This is the only entry point the application service accepts, so a caller
 * cannot hand it a half-decoded body.
 */
export function decodeP07ChannelSubmit(value: unknown, path = '$'): P07ChannelSubmit {
  const record = object(value, path, ['channel', 'proof', 'idempotencyKey', 'form', 'draftId', 'attachmentIntentIds'],
    ['channel', 'proof', 'idempotencyKey', 'form']);
  const channel = decodeP07ChannelContext(record['channel'], `${path}.channel`);
  const proof = decodeP07ChannelProof(record['proof'], `${path}.proof`);
  const draftId = record['draftId'] === undefined ? undefined : uuid(record['draftId'], `${path}.draftId`);
  let attachmentIntentIds: readonly string[] | undefined;
  if (record['attachmentIntentIds'] !== undefined) {
    if (draftId === undefined) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.attachmentIntentIds`); }
    if (!Array.isArray(record['attachmentIntentIds'])) {
      return fail('MALFORMED', 'BAD_TYPE', `${path}.attachmentIntentIds`);
    }
    if (record['attachmentIntentIds'].length > 32) {
      return fail('SEMANTIC', 'OUT_OF_RANGE', `${path}.attachmentIntentIds`);
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const [index, entry] of record['attachmentIntentIds'].entries()) {
      const id = uuid(entry, `${path}.attachmentIntentIds[${String(index)}]`);
      if (seen.has(id)) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.attachmentIntentIds[${String(index)}]`); }
      seen.add(id);
      ids.push(id);
    }
    attachmentIntentIds = freeze(ids);
  }
  return freeze({
    channel,
    proof,
    idempotencyKey: uuid(record['idempotencyKey'], `${path}.idempotencyKey`),
    form: decodeP07ChannelForm(record['form'], `${path}.form`),
    ...(draftId === undefined ? {} : { draftId }),
    ...(attachmentIntentIds === undefined ? {} : { attachmentIntentIds }),
  });
}

// ---------------------------------------------------------------------------
// P07-04 · history groups, invitations, client projection and client files.
// ---------------------------------------------------------------------------

export const P07_MEMBERSHIP_STATES = Object.freeze(['ACTIVE', 'LEFT'] as const);
export type MembershipState = (typeof P07_MEMBERSHIP_STATES)[number];

export const P07_INVITATION_STATES = Object.freeze([
  'PENDING', 'ACCEPTED', 'DECLINED', 'REVOKED', 'EXPIRED', 'SUPERSEDED',
] as const);
export type InvitationState = (typeof P07_INVITATION_STATES)[number];

export const P07_NOTICE_STATES = Object.freeze(['PENDING', 'SENT', 'FAILED', 'UNDELIVERABLE'] as const);
export type NoticeState = (typeof P07_NOTICE_STATES)[number];

export type RequestHandle = string;

export interface HistoryGroup {
  readonly id: string;
  readonly createdAt: string;
  readonly originIdentityId: string;
  readonly stateVersion: number;
}

export interface GroupMembership {
  readonly id: string;
  readonly groupId: string;
  readonly identityId: string;
  readonly joinedAt: string;
  readonly leftAt: string | null;
  readonly membershipVersion: number;
  readonly state: MembershipState;
}

export interface GroupInvitation {
  readonly id: string;
  readonly destinationKind: 'EXISTING_GROUP' | 'NEW_GROUP';
  readonly destinationVersion: number;
  readonly inviterIdentityId: string;
  readonly inviterEndpointId: string;
  readonly targetNumberDigest: Uint8Array;
  readonly expectedIdentityId: string | null;
  readonly state: InvitationState;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export type InvitationIssued =
  | {
    readonly replayed: false;
    readonly invitationId: string;
    readonly expiresAt: string;
    readonly linkToken: string;
  }
  | {
    readonly replayed: true;
    readonly invitationId: string;
    readonly expiresAt: string;
    readonly linkToken: null;
    readonly tokenNotReplayable: true;
  };

export interface VisibilitySettings {
  readonly addressVisible: boolean;
  readonly contactsVisible: boolean;
  readonly filesVisible: boolean;
  readonly messagesVisible: boolean;
  readonly manageAllowed: boolean;
  readonly notifyOthers: boolean;
  readonly version: number;
}

export interface PendingGroupInvitationItem {
  readonly invitationId: string;
  readonly targetNumberMasked: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly isInitiator: boolean;
}

export interface MyGroupResponse {
  readonly groupId: string | null;
  readonly compositionVersion: string;
  readonly stateVersion: number;
  readonly members: readonly {
    readonly targetIdentityId: string;
    readonly maskedNumber: string;
    readonly joinedAt: string;
  }[];
  readonly pendingInvitations: readonly PendingGroupInvitationItem[];
  readonly allowedCommands: readonly string[];
  readonly manageAllowed: boolean;
}

export interface GroupHistoryItem {
  readonly publicNumber: string;
  readonly clientStatus: ClientStatus;
  readonly createdAt: string;
  readonly isOwnRequest: boolean;
  readonly requestHandle: RequestHandle;
}

export interface GroupHistoryPage {
  readonly items: readonly GroupHistoryItem[];
  readonly nextCursor: string | null;
}

export const P07_CLIENT_CHANNELS = Object.freeze(['SITE', 'PHONE', 'TG', 'VK', 'MAX'] as const);
export type ClientChannel = (typeof P07_CLIENT_CHANNELS)[number];

export interface ClientProjection {
  readonly requestHandle: RequestHandle;
  readonly publicNumber: string;
  readonly clientStatus: ClientStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly type: string;
  readonly facts: {
    readonly urgency: string | null;
    readonly coverage: string | null;
  };
  readonly equipment: {
    readonly type: string | null;
    readonly model: string | null;
  };
  readonly problemDescription: string | null;
  readonly desiredTime: {
    readonly windows: readonly P07VisitWindow[];
    readonly urgency: string | null;
  };
  readonly channel: ClientChannel;
  readonly address: {
    readonly city: string | null;
    readonly district: string | null;
    readonly line: string | null;
  };
  readonly contact: {
    readonly name: string;
    readonly phone: string;
  } | null;
  readonly files: readonly {
    readonly id: string;
    readonly mime: string;
    readonly bytes: number;
  }[] | null;
  readonly messages: readonly {
    readonly id: string;
    readonly createdAt: string;
    readonly body: string;
  }[] | null;
  readonly timeline: readonly {
    readonly version: number;
    readonly command: string;
    readonly actorKind: 'F' | 'STAFF' | 'C';
    readonly actorChannel: P07Provider | null;
    readonly createdAt: string;
  }[];
  readonly allowedCommands: readonly string[];
  readonly compositionVersion: string;
  readonly visibilityVersion: string;
}

export interface InvitationPreview {
  readonly destinationKind: 'EXISTING_GROUP' | 'NEW_GROUP';
  readonly inviter: {
    readonly maskedNumber: string;
    readonly provider: P07Provider;
  };
  readonly destinationVersion: number;
  readonly visibleRequestCount: number;
  readonly ownSettings: VisibilitySettings;
  readonly settingsETag: string;
  readonly canAccept: boolean;
  readonly blockingReason: 'GROUP_CONFLICT' | 'ALREADY_IN_GROUP' | null;
}

export interface InvitationPreviewForInviter {
  readonly invitationId: string;
  readonly maskedTargetNumber: string;
  readonly destinationKind: 'EXISTING_GROUP' | 'NEW_GROUP';
  readonly destinationVersion: number;
  readonly expiresAt: string;
  readonly visibleRequestCount: number;
  readonly settingsETag: string;
  readonly blockingReason: 'ALREADY_IN_GROUP' | null;
}

export interface RemovalPreview {
  readonly maskedTargetNumber: string;
  readonly compositionVersion: string;
  readonly hiddenFromReaderCount: number;
  readonly hiddenFromOthersCount: number;
  readonly noticeDeliverable: boolean;
}

export interface P07IntakeDraftResult {
  readonly draftId: string;
  readonly expiresAt: string;
  readonly bindingVersion: number;
}

export interface ClientFileIntentDto {
  readonly intentId: string;
  readonly state: 'REGISTERED' | 'QUARANTINED' | 'SANITIZING' | 'READY' | 'REJECTED';
  readonly expiresAt: string;
  readonly fileId: string | null;
}

export interface ClientFileMetadataDto {
  readonly id: string;
  readonly mime: string;
  readonly bytes: number;
  readonly sourceKind: 'F' | 'C';
}

export interface ClientFileReadClaimDto {
  readonly claimId: string;
  readonly issueGeneration: number;
  readonly expiresAt: string;
  readonly mime: string;
  readonly bytes: number;
}

export interface DetachRequestFileDto {
  readonly requestHandle: RequestHandle;
  readonly fileId: string;
  readonly confirm: true;
}

export function decodeVisibilitySettingsPatch(value: unknown, path = '$'): Omit<VisibilitySettings, 'version'> {
  const record = object(value, path,
    ['addressVisible', 'contactsVisible', 'filesVisible', 'messagesVisible', 'manageAllowed', 'notifyOthers'],
    ['addressVisible', 'contactsVisible', 'filesVisible', 'messagesVisible', 'manageAllowed', 'notifyOthers']);
  return freeze({
    addressVisible: boolean(record['addressVisible'], `${path}.addressVisible`),
    contactsVisible: boolean(record['contactsVisible'], `${path}.contactsVisible`),
    filesVisible: boolean(record['filesVisible'], `${path}.filesVisible`),
    messagesVisible: boolean(record['messagesVisible'], `${path}.messagesVisible`),
    manageAllowed: boolean(record['manageAllowed'], `${path}.manageAllowed`),
    notifyOthers: boolean(record['notifyOthers'], `${path}.notifyOthers`),
  });
}

export function decodeDetachRequestFile(value: unknown, path = '$'): DetachRequestFileDto {
  const record = object(value, path, ['requestHandle', 'fileId', 'confirm'], ['requestHandle', 'fileId', 'confirm']);
  const confirm = boolean(record['confirm'], `${path}.confirm`);
  if (!confirm) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.confirm`); }
  return freeze({
    requestHandle: text(record['requestHandle'], `${path}.requestHandle`, 10, 2048),
    fileId: uuid(record['fileId'], `${path}.fileId`),
    confirm: true as const,
  });
}

// ---------------------------------------------------------------------------
// Presentation helpers.
// ---------------------------------------------------------------------------

/** The source label for a trusted provider. Never taken from the request. */
export function p07SourceCode(provider: P07Provider): string {
  return P07_SOURCE_CODES[provider];
}

/**
 * Contact name for the first contact revision: the platform profile name, or the
 * documented fallback. It is sanitized by the same rules as every other text and
 * is never used for identity resolution, authorization or matching (Q3/Q4).
 */
export function p07ContactName(displayName: string | undefined): string {
  if (displayName === undefined) { return P07_CONTACT_NAME_FALLBACK; }
  const normalized = displayName.normalize('NFC').trim();
  if (normalized.length < 1 || normalized.length > 200 || hasForbiddenControl(normalized)) {
    return P07_CONTACT_NAME_FALLBACK;
  }
  return normalized;
}


// ---------------------------------------------------------------------------
// P07-05 · Adapter & Notification / Contact Task contracts (docs/P07-05-CONTRACT.md §7, P07-ADAPTER-CONTRACT.md §2)
// ---------------------------------------------------------------------------

export type SendOutcome = 'SENT' | 'FAILED' | 'UNKNOWN';
export type SendFailureKind = 'RATE_LIMIT' | 'TEMPORARY' | 'PERMANENT' | 'BLOCKED' | 'UNKNOWN_OUTCOME';
export type DeliveryStatus = 'DELIVERED' | 'NOT_DELIVERED' | 'UNKNOWN';

export interface SendRoute {
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly endpointId: string;
  readonly address: string;
  readonly purpose: 'SERVICE' | 'AUTH' | 'INTERACTIVE';
  readonly routingGeneration: number;
  readonly idempotencyRef: string;
}

export interface OutboundMessage {
  readonly templateCode: string;
  readonly templateVersion: number;
  readonly body: Uint8Array;
  readonly actionTokens: readonly string[];
  readonly reconciliationKey: string;
}

export interface SendResult {
  readonly outcome: SendOutcome;
  readonly externalMessageId: string | null;
  readonly retryAfterMs: number | null;
  readonly failureKind: SendFailureKind | null;
}

export interface DeliveryQuery {
  readonly reconciliationKey: string;
  readonly externalMessageId: string | null;
}

export interface AdapterCapabilities {
  readonly provider: P07Provider;
  readonly contactProof: {
    readonly available: boolean;
    /** Every proof method the provider can carry; empty when it has none (VK). */
    readonly methods: readonly ChannelProofMethod[];
    readonly requiresPrivateChat: boolean;
    readonly requiresUserAction: boolean;
    readonly requiresSignedLaunchParams: boolean;
  };
  readonly dedupe: {
    readonly key: readonly string[];
    readonly monotonic: false;
    readonly scope: 'CONNECTION';
  };
  readonly answer: {
    readonly supported: boolean;
    readonly tokenTtlSeconds: number | null;
  };
  readonly send: {
    readonly maxBytes: number;
    readonly idempotency: 'PLATFORM_ID' | 'NONE';
  };
  readonly deliveryStatusQuery: boolean;
  readonly reconciliationKeySupport: boolean;
  readonly rateLimitHints: boolean;
}

export type AttemptKind = 'PRIMARY' | 'RESERVE';
export type AttemptState = 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
export type NotificationPurpose =
  | 'REQUEST_ACCEPTED'
  | 'STATUS_CHANGED'
  | 'STAFF_MESSAGE'
  | 'INQUIRY_REPLY'
  | 'REMOVED_FROM_GROUP';
export type AttemptFailureCode =
  | 'PERMANENT'
  | 'BLOCKED'
  | 'RETRY_EXHAUSTED'
  | 'NO_ENDPOINT'
  | 'REVOKED'
  | 'CHANNEL_NOT_READY'
  | 'CONSENT_REVOKED'
  | 'QUEUE_EXHAUSTED'
  | 'NOT_DELIVERED'
  | 'NOTICE_EXPIRED';
export type SettledBy = 'SEND' | 'RECONCILE' | 'PRECHECK' | 'RECOVERY' | 'SWEEPER';

export interface DeliveryKey {
  readonly sourceId: string;
  readonly recipientIdentityId: string;
  readonly purpose: NotificationPurpose;
  readonly attemptKind: AttemptKind;
}

export interface NotificationAttempt extends DeliveryKey {
  readonly id: string;
  readonly requestId: string | null;
  readonly endpointId: string | null;
  readonly connectionId: string | null;
  readonly state: AttemptState;
  readonly inFlight: boolean;
  readonly externalMessageId: string | null;
  readonly failureCode: AttemptFailureCode | null;
  readonly settledBy: SettledBy | null;
  readonly correlationId: string;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

export type DeliveryOutcome =
  | { readonly kind: 'SENT'; readonly externalMessageId: string }
  | { readonly kind: 'FAILED'; readonly failureCode: AttemptFailureCode }
  | { readonly kind: 'RETRY' }
  | { readonly kind: 'UNKNOWN'; readonly externalMessageId: string | null };

export interface NotificationSettings {
  readonly reserveOptIn: boolean;
  readonly available: boolean;
  readonly effective: boolean;
  readonly version: number;
}

export type MessageVisibility = 'CLIENT' | 'INTERNAL';
export type MessageAuthorKind = 'C' | 'STAFF';

export interface RequestMessage {
  readonly id: string;
  readonly requestId: string;
  readonly visibility: MessageVisibility;
  readonly authorKind: MessageAuthorKind;
  readonly requestVersion: number;
  readonly createdAt: string;
  readonly body: string;
}

export type ContactTaskState = 'OPEN' | 'ASSIGNED' | 'CLOSED' | 'CANCELLED';
export type CityRoutingSource = 'REQUEST' | 'LAST_REQUEST' | 'CLIENT_CHOICE';
export type CallbackOutcome = 'REACHED' | 'NOT_REACHED' | 'DUPLICATE';
export type InquiryOutcome = 'ANSWERED' | 'DUPLICATE';

interface ContactTaskFields {
  readonly id: string;
  readonly identityId: string;
  readonly endpointId: string;
  readonly cityId: string;
  readonly citySource: CityRoutingSource;
  readonly state: ContactTaskState;
  readonly assigneeStaffId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export type ContactTask = ContactTaskFields & (
  | { readonly kind: 'CALLBACK'; readonly requestId: string | null; readonly callPolicyOverride: boolean }
  | { readonly kind: 'GENERAL_INQUIRY'; readonly requestId: null }
  | { readonly kind: 'REQUEST_INQUIRY'; readonly requestId: string }
);
