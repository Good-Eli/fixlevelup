/**
 * P07-04 · Opaque client request handles, access epochs, and version ETags
 * (docs/P07-04-CONTRACT.md §6.2–§6.3).
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { KeyringConfig } from './keyring.js';
import { activeKey, keyById, KeyringError } from './keyring.js';
import { deny } from '../intake/errors.js';

const HANDLE_VERSION = 'v1';
const HANDLE_DOMAIN = 'p07/handle/v1';
const HANDLE_SUBKEY_INFO = 'p07/handle/v1:aead';
const EPOCH_DOMAIN = 'p07/epoch/v2';
const HANDLE_PURPOSE = 'CARD_READ';
const ROTATION_WINDOW_MS = 72 * 3600 * 1000;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface ClientHandlePayload {
  readonly requestId: string;
  readonly ownerIdentityId: string;
  readonly accessEpoch: string;
}

export interface ClientHandleContext {
  readonly readerIdentityId: string;
  readonly readerEndpointId: string;
  readonly purpose?: 'CARD_READ';
}

export function lenPrefixed(parts: readonly string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length, 0);
    chunks.push(len, bytes);
  }
  return Buffer.concat(chunks);
}

function sha256Base64Url(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('base64url');
}

function deriveHandleKey(material: Buffer): Buffer {
  const derived = hkdfSync('sha256', material, Buffer.alloc(0), HANDLE_SUBKEY_INFO, 32);
  return Buffer.from(derived);
}

function handleAad(keyId: string, context: ClientHandleContext): Buffer {
  return lenPrefixed([
    HANDLE_DOMAIN,
    keyId,
    context.readerIdentityId,
    context.readerEndpointId,
    context.purpose ?? HANDLE_PURPOSE,
  ]);
}

export function sealClientHandle(
  ring: KeyringConfig,
  payload: ClientHandlePayload,
  context: ClientHandleContext,
): string {
  let key;
  try {
    key = activeKey(ring, 'CLIENT_HANDLE_AEAD');
  } catch (error) {
    if (error instanceof KeyringError) { return deny('DEPENDENCY_UNAVAILABLE'); }
    throw error;
  }
  const subkey = deriveHandleKey(key.material);
  const nonce = randomBytes(12);
  const aad = handleAad(key.keyId, context);
  const cipher = createCipheriv('aes-256-gcm', subkey, nonce);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify({
    requestId: payload.requestId,
    ownerIdentityId: payload.ownerIdentityId,
    accessEpoch: payload.accessEpoch,
  }), 'utf8');
  try {
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([encrypted, tag]);
    return `${HANDLE_VERSION}.${key.keyId}.${nonce.toString('base64url')}.${combined.toString('base64url')}`;
  } finally {
    plaintext.fill(0);
    subkey.fill(0);
  }
}

export function openClientHandle(
  ring: KeyringConfig,
  handle: string,
  context: ClientHandleContext,
  dbNowMs: number,
): ClientHandlePayload {
  try {
    activeKey(ring, 'CLIENT_HANDLE_AEAD');
  } catch (error) {
    if (error instanceof KeyringError) { return deny('DEPENDENCY_UNAVAILABLE'); }
    throw error;
  }
  if (typeof handle !== 'string' || handle.length < 16 || handle.length > 2048) {
    return deny('NOT_FOUND');
  }
  const parts = handle.split('.');
  if (parts.length !== 4) { return deny('NOT_FOUND'); }
  const [version, keyId, nonceStr, bodyStr] = parts;
  if (version !== HANDLE_VERSION || keyId === undefined || nonceStr === undefined || bodyStr === undefined) {
    return deny('NOT_FOUND');
  }
  if (!KEY_ID_PATTERN.test(keyId) || !BASE64URL_PATTERN.test(nonceStr) || !BASE64URL_PATTERN.test(bodyStr)) {
    return deny('NOT_FOUND');
  }
  let key;
  try {
    key = keyById(ring, 'CLIENT_HANDLE_AEAD', keyId);
  } catch {
    return deny('NOT_FOUND');
  }
  if (ring.activeClientHandleKeyId !== keyId) {
    if (key.retiredAt === undefined) { return deny('NOT_FOUND'); }
    const ageMs = dbNowMs - key.retiredAt.getTime();
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > ROTATION_WINDOW_MS) {
      return deny('NOT_FOUND');
    }
  }
  const nonce = Buffer.from(nonceStr, 'base64url');
  const combined = Buffer.from(bodyStr, 'base64url');
  if (nonce.length !== 12 || combined.length < 17) {
    return deny('NOT_FOUND');
  }
  const ciphertext = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  const subkey = deriveHandleKey(key.material);
  try {
    const decipher = createDecipheriv('aes-256-gcm', subkey, nonce);
    decipher.setAAD(handleAad(keyId, context));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      const parsed = JSON.parse(plaintext.toString('utf8')) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return deny('NOT_FOUND');
      }
      const record = parsed as Record<string, unknown>;
      if (Object.keys(record).length !== 3) { return deny('NOT_FOUND'); }
      const requestId = record['requestId'];
      const ownerIdentityId = record['ownerIdentityId'];
      const accessEpoch = record['accessEpoch'];
      if (typeof requestId !== 'string' || !UUID_PATTERN.test(requestId)
        || typeof ownerIdentityId !== 'string' || !UUID_PATTERN.test(ownerIdentityId)
        || typeof accessEpoch !== 'string' || accessEpoch.length < 10) {
        return deny('NOT_FOUND');
      }
      return { requestId, ownerIdentityId, accessEpoch };
    } finally {
      plaintext.fill(0);
    }
  } catch {
    return deny('NOT_FOUND');
  } finally {
    subkey.fill(0);
  }
}

export function computeCompositionVersion(
  group: {
    readonly groupId: string;
    readonly stateVersion: number;
    readonly members: readonly { readonly membershipId: string; readonly identityId: string; readonly joinedAtUtc: string }[];
  } | null,
): string {
  if (group === null) {
    return sha256Base64Url(Buffer.from('NO_GROUP', 'utf8'));
  }
  const memberParts = group.members
    .map((member) => `${member.membershipId}:${member.identityId}:${member.joinedAtUtc}`)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return sha256Base64Url(lenPrefixed([group.groupId, String(group.stateVersion), ...memberParts]));
}

export function computeVisibilityVersion(input: {
  readonly ownerIdentityId: string;
  readonly settingsVersion: number | null;
  readonly settingsUnresolved?: boolean;
  readonly bindings: readonly { readonly bindingId: string; readonly bindingVersion: number }[];
  readonly consentBasis: string;
}): string {
  const settingsPart = input.settingsUnresolved
    ? `UNRESOLVED:${String(input.settingsVersion ?? 0)}`
    : input.settingsVersion === null
      ? 'NO_SETTINGS'
      : String(input.settingsVersion);
  const bindingParts = input.bindings
    .map((binding) => `${binding.bindingId}:${String(binding.bindingVersion)}`)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return sha256Base64Url(lenPrefixed([input.ownerIdentityId, settingsPart, ...bindingParts, input.consentBasis]));
}

export function computeCardCommandETag(input: {
  readonly compositionVersion: string;
  readonly visibilityVersion: string;
  readonly requestRowVersion: number;
}): string {
  const digest = sha256Base64Url(lenPrefixed([
    input.compositionVersion,
    input.visibilityVersion,
    String(input.requestRowVersion),
  ]));
  return `"p07-${digest}"`;
}

export function computeSettingsETag(ownerIdentityId: string, settingsVersion: number | null): string {
  const digest = sha256Base64Url(lenPrefixed([
    ownerIdentityId,
    String(settingsVersion ?? 0),
  ]));
  return `"p07s-${digest}"`;
}

export function computeAccessEpoch(input: {
  readonly readerBindingId: string;
  readonly readerBindingVersion: number;
  readonly readerCrossBasis: string | null;
  readonly ownerAccessKind: 'OWN' | 'D25_LOCAL' | 'D25_CROSS' | 'GROUP';
  readonly membershipOrEdgeId: string;
  readonly membershipVersion: number;
  readonly ownerChainBindingId: string | null;
  readonly ownerChainBindingVersion: number | null;
  readonly ownerEffectiveCrossBasis: string | null;
  readonly originConsentId: string;
  readonly contactRevisionId: string | null;
  readonly settingsVersion: number | null;
  readonly settingsUnresolved?: boolean;
  readonly compositionVersion: string;
}): string {
  const settingsEpochPart = input.settingsUnresolved
    ? `UNRESOLVED:${String(input.settingsVersion ?? 0)}`
    : String(input.settingsVersion ?? 0);
  return sha256Base64Url(lenPrefixed([
    EPOCH_DOMAIN,
    input.readerBindingId,
    String(input.readerBindingVersion),
    input.readerCrossBasis ?? '',
    input.ownerAccessKind,
    input.membershipOrEdgeId,
    String(input.membershipVersion),
    input.ownerChainBindingId ?? '',
    String(input.ownerChainBindingVersion ?? 0),
    input.ownerEffectiveCrossBasis ?? '',
    input.originConsentId,
    input.contactRevisionId ?? '',
    settingsEpochPart,
    input.compositionVersion,
  ]));
}
