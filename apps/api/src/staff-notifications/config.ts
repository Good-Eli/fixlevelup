import { ConfigurationError } from '../runtime/config.js';

export interface StaffWebPushConfig {
  readonly enabled: true;
  readonly vapidPublicKey: string;
  readonly vapidPrivateKey: string;
  readonly subject: string;
}

const BASE64URL_PUBLIC_RE = /^[A-Za-z0-9_-]{87}$/;
const BASE64URL_PRIVATE_RE = /^[A-Za-z0-9_-]{43}$/;

function stripBase64Padding(raw: string): string {
  return raw.replace(/=+$/u, '');
}

function isValidVapidSubject(raw: string): boolean {
  if (raw.length === 0 || /\s/.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') {
      return parsed.username === '' && parsed.password === '' && parsed.origin === raw;
    }
    if (parsed.protocol === 'mailto:') {
      return /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(raw);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Loads and fail-closed validates Web Push VAPID configuration (§3.1).
 *
 * When `STAFF_WEB_PUSH_ENABLED` is `'0'` (or unset), setting `STAFF_WEB_PUSH_VAPID_PRIVATE_KEY`
 * fails closed with `ConfigurationError(['STAFF_WEB_PUSH_VAPID_PRIVATE_KEY'])`.
 */
export function loadStaffWebPushConfig(env: NodeJS.ProcessEnv): StaffWebPushConfig | undefined {
  const enabled = env['STAFF_WEB_PUSH_ENABLED'] ?? '0';
  if (enabled === '0') {
    const privateKey = env['STAFF_WEB_PUSH_VAPID_PRIVATE_KEY'];
    if (privateKey !== undefined && privateKey.length > 0) {
      throw new ConfigurationError(['STAFF_WEB_PUSH_VAPID_PRIVATE_KEY']);
    }
    return undefined;
  }
  if (enabled !== '1') {
    throw new ConfigurationError(['STAFF_WEB_PUSH_ENABLED']);
  }

  const fields: string[] = [];

  const rawPublic = stripBase64Padding(env['STAFF_WEB_PUSH_VAPID_PUBLIC_KEY'] ?? '');
  let vapidPublicKey = '';
  if (!BASE64URL_PUBLIC_RE.test(rawPublic)) {
    fields.push('STAFF_WEB_PUSH_VAPID_PUBLIC_KEY');
  } else {
    const decoded = Buffer.from(rawPublic, 'base64url');
    if (decoded.byteLength !== 65 || decoded[0] !== 0x04 || decoded.toString('base64url') !== rawPublic) {
      fields.push('STAFF_WEB_PUSH_VAPID_PUBLIC_KEY');
    } else {
      vapidPublicKey = rawPublic;
    }
  }

  const rawPrivate = stripBase64Padding(env['STAFF_WEB_PUSH_VAPID_PRIVATE_KEY'] ?? '');
  let vapidPrivateKey = '';
  if (!BASE64URL_PRIVATE_RE.test(rawPrivate)) {
    fields.push('STAFF_WEB_PUSH_VAPID_PRIVATE_KEY');
  } else {
    const decoded = Buffer.from(rawPrivate, 'base64url');
    if (decoded.byteLength !== 32 || decoded.toString('base64url') !== rawPrivate) {
      fields.push('STAFF_WEB_PUSH_VAPID_PRIVATE_KEY');
    } else {
      vapidPrivateKey = rawPrivate;
    }
  }

  const subject = env['STAFF_WEB_PUSH_SUBJECT'] ?? '';
  if (!isValidVapidSubject(subject)) {
    fields.push('STAFF_WEB_PUSH_SUBJECT');
  }

  if (fields.length > 0) {
    throw new ConfigurationError(fields);
  }

  return Object.freeze({
    enabled: true,
    vapidPublicKey,
    vapidPrivateKey,
    subject,
  });
}
