import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  ECDH,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { StaffWebPushConfig } from './config.js';
import { assertZeroPiiPushPayload } from './payload.js';
import type { StaffPushPayloadV1 } from './payload.js';

export class PushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushValidationError';
  }
}

export interface NormalizedPushKeys {
  readonly p256dh: string;
  readonly auth: string;
  readonly p256dhBytes: Buffer;
  readonly authBytes: Buffer;
}

const P256DH_RE = /^[A-Za-z0-9_-]{87}$/;
const AUTH_RE = /^[A-Za-z0-9_-]{22}$/;
const ENDPOINT_RE = /^https:\/\/\S{8,2000}$/;
const VAPID_TTL_SECONDS = 12 * 3600;
const PUSH_RECORD_SIZE = 4096;
const DEFAULT_PUSH_TIMEOUT_MS = 5000;

function stripPadding(value: string): string {
  return value.replace(/=+$/u, '');
}

function isDisallowedIpv4(parts: readonly number[], allowLoopback: boolean): boolean {
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  const c = parts[2] ?? 0;
  if (a === 0) { return true; }
  if (a === 127) { return !allowLoopback; }
  if (a === 10) { return true; }
  if (a === 100 && b >= 64 && b <= 127) { return true; } // CGNAT 100.64.0.0/10
  if (a === 172 && b >= 16 && b <= 31) { return true; }
  if (a === 192 && b === 0 && c === 0) { return true; } // IETF protocol 192.0.0.0/24
  if (a === 192 && b === 168) { return true; }
  if (a === 198 && (b === 18 || b === 19)) { return true; } // Benchmark 198.18.0.0/15
  if (a === 169 && b === 254) { return true; }
  if (a >= 224) { return true; } // Multicast 224.0.0.0/4 & Reserved/Broadcast 240.0.0.0/4
  return false;
}

function parseIpv4Parts(ip: string): number[] | null {
  const segments = ip.split('.');
  if (segments.length !== 4) { return null; }
  const nums: number[] = [];
  for (const seg of segments) {
    if (!/^\d{1,3}$/.test(seg)) { return null; }
    const val = Number(seg);
    if (!Number.isInteger(val) || val < 0 || val > 255) { return null; }
    nums.push(val);
  }
  return nums;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  const zoneIdx = lower.indexOf('%');
  const clean = zoneIdx >= 0 ? lower.slice(0, zoneIdx) : lower;
  const parts = clean.split('::');
  if (parts.length > 2) { return null; }

  const parseSide = (side: string): number[] | null => {
    if (side === '') { return []; }
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? '';
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) { return null; }
        const v4 = parseIpv4Parts(tok);
        if (!v4) { return null; }
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) { return null; }
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (parts.length === 1) {
    const full = parseSide(parts[0] ?? '');
    return full && full.length === 8 ? full : null;
  }

  const left = parseSide(parts[0] ?? '');
  const right = parseSide(parts[1] ?? '');
  if (!left || !right) { return null; }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) { return null; }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6(ip: string, allowLoopback: boolean): boolean {
  const hextets = parseIpv6Hextets(ip);
  if (!hextets) { return true; }
  const isAllZeroPrefix = hextets.slice(0, 7).every((h) => h === 0);
  const last = hextets[7] ?? 0;
  // Unspecified ::
  if (isAllZeroPrefix && last === 0) { return true; }
  // Loopback ::1
  if (isAllZeroPrefix && last === 1) { return !allowLoopback; }
  // IPv4-compatible IPv6 ::/96 (e.g. ::127.0.0.1 -> ::7f00:1)
  if (hextets.slice(0, 6).every((h) => h === 0)) { return true; }
  // IPv4-mapped ::ffff:a.b.c.d
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
    const h6 = hextets[6] ?? 0;
    const h7 = hextets[7] ?? 0;
    return isDisallowedIpv4([(h6 >> 8) & 0xff, h6 & 0xff, (h7 >> 8) & 0xff, h7 & 0xff], allowLoopback);
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0xffff && hextets[5] === 0) {
    return true;
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) {
    return true;
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001) {
    return true;
  }
  // Discard prefix 100::/64
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return true;
  }
  const first = hextets[0] ?? 0;
  const second = hextets[1] ?? 0;
  // Teredo 2001::/32, ORCHID/ORCHIDv2 2001:10::/28 & 2001:20::/28, Documentation 2001:db8::/32
  if (
    first === 0x2001
    && (second === 0x0000 || (second & 0xfff0) === 0x0010 || (second & 0xfff0) === 0x0020 || second === 0x0db8)
  ) {
    return true;
  }
  // 6to4 2002::/16 (embeds arbitrary IPv4 including loopback/private/metadata)
  if (first === 0x2002) { return true; }
  // Unique local fc00::/7
  if ((first & 0xfe00) === 0xfc00) { return true; }
  // Link-local fe80::/10
  if ((first & 0xffc0) === 0xfe80) { return true; }
  // Deprecated site-local fec0::/10
  if ((first & 0xffc0) === 0xfec0) { return true; }
  // Multicast ff00::/8
  if ((first & 0xff00) === 0xff00) { return true; }
  return false;
}

/** Returns `true` if a literal IPv4/IPv6 address falls in any disallowed SSRF range. */
export function isDisallowedPushIp(ip: string, allowLoopback = false): boolean {
  const trimmed = ip.trim().toLowerCase();
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const withoutZone = unwrapped.split('%')[0] ?? '';
  const kind = isIP(withoutZone);
  if (kind === 4) {
    const v4 = parseIpv4Parts(withoutZone);
    return !v4 || isDisallowedIpv4(v4, allowLoopback);
  }
  if (kind === 6) {
    return isDisallowedIpv6(withoutZone, allowLoopback);
  }
  return true;
}

/**
 * Validates a Web Push subscription endpoint URL.
 * Enforces `https://`, length 8..2000, no whitespace, and blocks loopback/private/link-local targets
 * unless `allowTestLoopback === true`.
 */
export function validatePushEndpoint(url: string, allowTestLoopback = false): string {
  if (typeof url !== 'string' || url.length < 8 || url.length > 2000 || /\s/.test(url) || !ENDPOINT_RE.test(url)) {
    throw new PushValidationError('Invalid push endpoint');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PushValidationError('Invalid push endpoint URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new PushValidationError('Push endpoint must use clean HTTPS');
  }
  const rawHost = parsed.hostname.toLowerCase();
  const unwrapped = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const host = unwrapped.replace(/\.+$/u, '');
  if (!host) {
    throw new PushValidationError('Missing push endpoint host');
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!allowTestLoopback) {
      throw new PushValidationError('Loopback push endpoint forbidden');
    }
    return url;
  }
  const ipKind = isIP(host);
  if (ipKind === 4) {
    const v4 = parseIpv4Parts(host);
    if (!v4 || isDisallowedIpv4(v4, allowTestLoopback)) {
      throw new PushValidationError('Private or loopback IPv4 push endpoint forbidden');
    }
  } else if (ipKind === 6) {
    if (isDisallowedIpv6(host, allowTestLoopback)) {
      throw new PushValidationError('Private or loopback IPv6 push endpoint forbidden');
    }
  }
  return url;
}

/** Normalizes and validates Web Push `p256dh` (65B `0x04`-prefixed) and `auth` (16B) base64url keys. */
export function normalizePushKeys(keys: { readonly p256dh: string; readonly auth: string }): NormalizedPushKeys {
  const p256dh = stripPadding(keys.p256dh);
  const auth = stripPadding(keys.auth);
  if (!P256DH_RE.test(p256dh) || !AUTH_RE.test(auth)) {
    throw new PushValidationError('Invalid push subscription key encoding');
  }
  const p256dhBytes = Buffer.from(p256dh, 'base64url');
  const authBytes = Buffer.from(auth, 'base64url');
  if (p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04 || p256dhBytes.toString('base64url') !== p256dh) {
    throw new PushValidationError('Invalid p256dh P-256 uncompressed public key');
  }
  if (authBytes.byteLength !== 16 || authBytes.toString('base64url') !== auth) {
    throw new PushValidationError('Invalid auth secret');
  }
  try {
    ECDH.convertKey(p256dhBytes, 'prime256v1');
  } catch {
    throw new PushValidationError('Invalid p256dh P-256 uncompressed public key');
  }
  return { p256dh, auth, p256dhBytes, authBytes };
}

/** Creates an RFC 8292 VAPID ES256 `Authorization` header value using Node crypto. */
export function createVapidAuthorizationHeader(
  endpoint: string,
  config: StaffWebPushConfig,
  nowMs = Date.now(),
): string {
  const origin = new URL(endpoint).origin;
  const pubBytes = Buffer.from(config.vapidPublicKey, 'base64url');
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud: origin,
      exp: Math.floor(nowMs / 1000) + VAPID_TTL_SECONDS,
      sub: config.subject,
    }),
    'utf8',
  ).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pubBytes.subarray(1, 33).toString('base64url'),
      y: pubBytes.subarray(33, 65).toString('base64url'),
      d: config.vapidPrivateKey,
    },
    format: 'jwk',
  });
  const signature = sign('sha256', Buffer.from(signingInput, 'ascii'), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  const jwt = `${signingInput}.${signature.toString('base64url')}`;
  return `vapid t=${jwt}, k=${config.vapidPublicKey}`;
}

/** Encrypts a payload per RFC 8291 (`aes128gcm`) using pure `node:crypto`. */
export function encryptWebPushPayload(
  plaintext: Buffer,
  keys: NormalizedPushKeys,
  salt: Buffer = randomBytes(16),
): Buffer {
  if (salt.byteLength !== 16) {
    throw new PushValidationError('Salt must be 16 bytes');
  }
  const ecdh = createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(keys.p256dhBytes);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), keys.p256dhBytes, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, keys.authBytes, keyInfo, 32));

  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(PUSH_RECORD_SIZE, 0);
  const header = Buffer.concat([salt, rsBuf, Buffer.from([asPublic.byteLength]), asPublic]);
  return Buffer.concat([header, encrypted]);
}

export interface ResolvedPushAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type PushDnsLookup = (hostname: string) => Promise<readonly ResolvedPushAddress[]>;

export interface SendWebPushParams {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly authSecret: string;
  readonly payload: StaffPushPayloadV1;
  readonly config: StaffWebPushConfig;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly lookupImpl?: PushDnsLookup | undefined;
  readonly allowTestLoopback?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export type SendWebPushResult =
  | { readonly outcome: 'SENT'; readonly httpStatus: number }
  | { readonly outcome: 'PERMANENT_FAIL'; readonly httpStatus: number | null; readonly errorCode: string }
  | { readonly outcome: 'RETRYABLE_FAIL'; readonly httpStatus: number | null; readonly errorCode: string };

class PushEndpointDisallowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushEndpointDisallowedError';
  }
}

async function defaultPushDnsLookup(hostname: string): Promise<readonly ResolvedPushAddress[]> {
  const rows = await dnsLookup(hostname, { all: true, order: 'verbatim' });
  return rows.map((row) => ({
    address: row.address,
    family: row.family === 6 ? 6 : 4,
  }));
}

async function resolveVerifiedPushAddress(
  url: URL,
  allowLoopback: boolean,
  lookupImpl: PushDnsLookup,
): Promise<ResolvedPushAddress> {
  const rawHost = url.hostname.toLowerCase();
  const unwrapped = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const host = unwrapped.replace(/\.+$/u, '');
  const ipKind = isIP(host);
  if (ipKind === 4 || ipKind === 6) {
    if (isDisallowedPushIp(host, allowLoopback)) {
      throw new PushEndpointDisallowedError('Push endpoint IP disallowed');
    }
    return { address: host, family: ipKind };
  }
  const resolved = await lookupImpl(host);
  if (resolved.length === 0) {
    throw new PushEndpointDisallowedError('Push endpoint DNS returned no addresses');
  }
  for (const record of resolved) {
    if (isDisallowedPushIp(record.address, allowLoopback)) {
      throw new PushEndpointDisallowedError('Push endpoint resolved to disallowed IP');
    }
  }
  const first = resolved[0];
  if (!first) {
    throw new PushEndpointDisallowedError('Push endpoint DNS returned no addresses');
  }
  return first;
}

function postWebPushPinnedHttps(
  url: URL,
  pinned: ResolvedPushAddress,
  headers: Readonly<Record<string, string>>,
  body: Buffer,
  signal: AbortSignal,
): Promise<number> {
  const rawHost = url.hostname;
  const connectHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  return new Promise<number>((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: connectHost,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(body.byteLength),
        },
        agent: false,
        signal,
        lookup: (_host, opts, cb) => {
          if (opts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.once('error', reject);
    req.end(body);
  });
}

/** Sends a zero-PII RFC 8291/8292 Web Push request with DNS-pinned SSRF protection and bounded timeout. */
export async function sendWebPush(params: SendWebPushParams): Promise<SendWebPushResult> {
  assertZeroPiiPushPayload(params.payload);
  const allowLoopback = params.allowTestLoopback === true;
  const endpoint = validatePushEndpoint(params.endpoint, allowLoopback);
  const keys = normalizePushKeys({ p256dh: params.p256dh, auth: params.authSecret });
  const body = encryptWebPushPayload(Buffer.from(JSON.stringify(params.payload), 'utf8'), keys);
  const authorization = createVapidAuthorizationHeader(endpoint, params.config);

  const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([timeoutSignal, params.signal]) : timeoutSignal;
  const headers: Readonly<Record<string, string>> = {
    Authorization: authorization,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: '3600',
    Urgency: 'high',
  };

  let status: number;
  try {
    if (params.fetchImpl !== undefined) {
      if (params.lookupImpl !== undefined) {
        await resolveVerifiedPushAddress(new URL(endpoint), allowLoopback, params.lookupImpl);
      }
      const response = await params.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: new Uint8Array(body),
        redirect: 'error',
        signal,
      });
      status = response.status;
    } else {
      const url = new URL(endpoint);
      const pinned = await resolveVerifiedPushAddress(url, allowLoopback, params.lookupImpl ?? defaultPushDnsLookup);
      status = await postWebPushPinnedHttps(url, pinned, headers, body, signal);
    }
  } catch (error) {
    if (error instanceof PushEndpointDisallowedError) {
      return {
        outcome: 'PERMANENT_FAIL',
        httpStatus: null,
        errorCode: 'PUSH_ENDPOINT_DISALLOWED',
      };
    }
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      outcome: 'RETRYABLE_FAIL',
      httpStatus: null,
      errorCode: isTimeout ? 'PUSH_TIMEOUT' : 'PUSH_NETWORK_ERROR',
    };
  }
  if (status === 200 || status === 201 || status === 202) {
    return { outcome: 'SENT', httpStatus: status };
  }
  if (status === 404 || status === 410) {
    return {
      outcome: 'PERMANENT_FAIL',
      httpStatus: status,
      errorCode: status === 410 ? 'ENDPOINT_GONE' : 'ENDPOINT_NOT_FOUND',
    };
  }
  if (status === 429 || status >= 500) {
    return {
      outcome: 'RETRYABLE_FAIL',
      httpStatus: status,
      errorCode: status === 429 ? 'PUSH_RATE_LIMITED' : 'PUSH_UPSTREAM_ERROR',
    };
  }
  return {
    outcome: 'PERMANENT_FAIL',
    httpStatus: status,
    errorCode: 'PUSH_HTTP_REJECTED',
  };
}
