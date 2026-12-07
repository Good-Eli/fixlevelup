/**
 * P07-MAX-LIVE · Верификация доверия к сертификатам НУЦ Минцифры РФ
 * (`Russian Trusted Root CA` / `Russian Trusted Sub CA`) через Node.js 24
 * `tls.getCACertificates` + `crypto.X509Certificate`, запрет
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` и живая TLS 1.2+ проба
 * (docs/P07-MAX-LIVE-CONTRACT.md §1.1, §1.3, LIVE-01, LIVE-P2-2).
 */
import { X509Certificate } from 'node:crypto';
import * as tls from 'node:tls';

export const RUSSIAN_TRUSTED_CA_SUBJECTS: readonly string[] = Object.freeze([
  'Russian Trusted Root CA',
  'Russian Trusted Sub CA',
]);

export type TlsTrustReasonCode =
  | 'TLS_VERIFICATION_DISABLED'
  | 'RUSSIAN_TRUSTED_CA_MISSING'
  | 'TLS_CA_EXPIRED'
  | 'TLS_HANDSHAKE_FAILED'
  | 'TLS_CERT_UNAUTHORIZED'
  | 'TLS_CERT_SELF_SIGNED'
  | 'TLS_PROTOCOL_UNSUPPORTED'
  | 'TLS_INVALID_URL';

export class TlsTrustError extends Error {
  constructor(readonly reasonCode: TlsTrustReasonCode) {
    super(`TLS trust check failed: ${reasonCode}`);
    this.name = 'TlsTrustError';
  }
}

export type CaCertificatePoolType = 'default' | 'system' | 'bundled' | 'extra';

export interface CaPoolInspectionOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly now?: Date | undefined;
  readonly getCACertificates?: ((type?: CaCertificatePoolType) => readonly string[]) | undefined;
  readonly trustedFingerprints256?: readonly string[] | undefined;
}

export interface CaPoolInspectionResult {
  readonly ok: boolean;
  readonly reasonCode: TlsTrustReasonCode | null;
  readonly inspectedCount: number;
  readonly matchedSubjects: readonly string[];
  readonly matchedFingerprints256: readonly string[];
  readonly expiredMatches: number;
}

function normalizeFingerprint(raw: string): string {
  return raw.replaceAll(':', '').trim().toLowerCase();
}

function extractCommonNames(subject: string): readonly string[] {
  const cns: string[] = [];
  for (const line of subject.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('CN=')) {
      cns.push(trimmed.slice(3).trim());
    }
  }
  return cns;
}

function matchesRussianTrustedCa(cert: X509Certificate, allowFingerprints: ReadonlySet<string>): string | null {
  if (!cert.ca) {
    return null;
  }
  const fp = normalizeFingerprint(cert.fingerprint256);
  const cns = extractCommonNames(cert.subject);
  for (const expected of RUSSIAN_TRUSTED_CA_SUBJECTS) {
    if (cns.some((cn) => cn.toLowerCase() === expected.toLowerCase())) {
      return expected;
    }
  }
  if (allowFingerprints.size > 0 && allowFingerprints.has(fp)) {
    return cns[0] ?? fp;
  }
  return null;
}

function collectActivePoolPems(
  getPool: (type?: CaCertificatePoolType) => readonly string[],
): readonly string[] {
  const deduped = new Set<string>();
  try {
    for (const pem of getPool('default')) {
      if (typeof pem === 'string' && pem.includes('BEGIN CERTIFICATE')) {
        deduped.add(pem);
      }
    }
  } catch {
    // Пул может отсутствовать в изолированном окружении; тогда проверка откажет fail-closed.
  }
  return [...deduped];
}

/**
 * Читает активный CA-пул Node.js 24 (`default`, уже включающий встроенные CA,
 * `NODE_EXTRA_CA_CERTS` и `--use-system-ca` при их активации), разбирает PEM через
 * `new crypto.X509Certificate(pem)` и проверяет наличие непросроченного CA-сертификата НУЦ Минцифры РФ (`cert.ca === true`).
 * При `NODE_TLS_REJECT_UNAUTHORIZED === '0'` всегда отказывает с `TLS_VERIFICATION_DISABLED`.
 */
export function inspectRussianTrustedCaPool(options?: CaPoolInspectionOptions): CaPoolInspectionResult {
  const env = options?.env ?? process.env;
  if (env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    return Object.freeze({
      ok: false,
      reasonCode: 'TLS_VERIFICATION_DISABLED',
      inspectedCount: 0,
      matchedSubjects: Object.freeze([]),
      matchedFingerprints256: Object.freeze([]),
      expiredMatches: 0,
    });
  }

  const getPool = options?.getCACertificates ?? ((type?: CaCertificatePoolType) => tls.getCACertificates(type));
  const pems = collectActivePoolPems(getPool);
  const nowMs = (options?.now ?? new Date()).getTime();
  const allowFingerprints = new Set((options?.trustedFingerprints256 ?? []).map(normalizeFingerprint));

  const matchedSubjects: string[] = [];
  const matchedFingerprints256: string[] = [];
  let expiredMatches = 0;

  for (const pem of pems) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(pem);
    } catch {
      continue;
    }
    const matched = matchesRussianTrustedCa(cert, allowFingerprints);
    if (matched === null) {
      continue;
    }
    const validFromMs = Date.parse(cert.validFrom);
    const validToMs = Date.parse(cert.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs) || nowMs < validFromMs || nowMs >= validToMs) {
      expiredMatches += 1;
      continue;
    }
    if (!matchedSubjects.includes(matched)) {
      matchedSubjects.push(matched);
    }
    const normalizedFp = normalizeFingerprint(cert.fingerprint256);
    if (!matchedFingerprints256.includes(normalizedFp)) {
      matchedFingerprints256.push(normalizedFp);
    }
  }

  if (matchedSubjects.length > 0) {
    return Object.freeze({
      ok: true,
      reasonCode: null,
      inspectedCount: pems.length,
      matchedSubjects: Object.freeze(matchedSubjects),
      matchedFingerprints256: Object.freeze(matchedFingerprints256),
      expiredMatches,
    });
  }

  return Object.freeze({
    ok: false,
    reasonCode: expiredMatches > 0 ? 'TLS_CA_EXPIRED' : 'RUSSIAN_TRUSTED_CA_MISSING',
    inspectedCount: pems.length,
    matchedSubjects: Object.freeze([]),
    matchedFingerprints256: Object.freeze([]),
    expiredMatches,
  });
}

/** Fail-closed префлайт для старта `LIVE`-процессов (`t-main`, `t-worker`, `checker`, `recorder`). */
export function assertLiveTlsPreflight(options?: CaPoolInspectionOptions): CaPoolInspectionResult {
  const res = inspectRussianTrustedCaPool(options);
  if (!res.ok) {
    throw new TlsTrustError(res.reasonCode ?? 'RUSSIAN_TRUSTED_CA_MISSING');
  }
  return res;
}

export interface TlsHandshakeProbeOutcome {
  readonly authorized: boolean;
  readonly protocol: string | null;
  readonly selfSigned?: boolean | undefined;
  readonly authorizationError?: string | undefined;
}

export type TlsConnectProbeFn = (input: {
  readonly host: string;
  readonly port: number;
  readonly servername: string;
  readonly timeoutMs: number;
}) => Promise<TlsHandshakeProbeOutcome>;

export interface TlsEndpointProbeResult {
  readonly ok: boolean;
  readonly reasonCode: TlsTrustReasonCode | null;
  readonly authorized: boolean;
  readonly protocol: string | null;
}

const SUPPORTED_TLS_PROTOCOLS = new Set(['TLSv1.2', 'TLSv1.3']);

function normalizeCertificateName(record: unknown): string | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return null;
  }
  const entries = Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return null;
  }
  return JSON.stringify(entries);
}

export function isSelfSignedPeerCertificate(peer: tls.PeerCertificate): boolean {
  if (Buffer.isBuffer(peer.raw) && peer.raw.length > 0) {
    try {
      const cert = new X509Certificate(peer.raw);
      return cert.subject.length > 0 && cert.subject === cert.issuer;
    } catch {
      return false;
    }
  }
  const issuer = normalizeCertificateName(peer.issuer);
  const subject = normalizeCertificateName(peer.subject);
  return issuer !== null && subject !== null && issuer === subject;
}

/** Живая TLS 1.2+ проба через `tls.connect` без переопределения `ca`. */
export function defaultTlsConnectProbe(input: {
  readonly host: string;
  readonly port: number;
  readonly servername: string;
  readonly timeoutMs: number;
}): Promise<TlsHandshakeProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: TlsHandshakeProbeOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(outcome);
    };

    // Опция `ca` намеренно НЕ передаётся: используется активный пул Node.js 24 (default + extra + system).
    const socket = tls.connect({
      host: input.host,
      port: input.port,
      servername: input.servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });

    socket.setTimeout(input.timeoutMs, () => {
      finish({ authorized: false, protocol: null, authorizationError: 'TLS_TIMEOUT' });
    });

    socket.once('secureConnect', () => {
      const protocol = socket.getProtocol() ?? null;
      const peer = socket.getPeerCertificate(false);
      const selfSigned = isSelfSignedPeerCertificate(peer);
      const rawAuthErr: unknown = socket.authorizationError;
      const authError = rawAuthErr instanceof Error
        ? rawAuthErr.message
        : typeof rawAuthErr === 'string'
          ? rawAuthErr
          : undefined;
      finish({
        authorized: socket.authorized,
        protocol,
        selfSigned,
        ...(authError !== undefined ? { authorizationError: authError } : {}),
      });
    });

    socket.once('error', (err: NodeJS.ErrnoException) => {
      const code = typeof err.code === 'string' ? err.code : err.message;
      const selfSigned = /SELF_SIGNED/iu.test(code);
      finish({
        authorized: false,
        protocol: null,
        selfSigned,
        authorizationError: code,
      });
    });
  });
}

/**
 * Выполняет TLS 1.2+ рукопожатие к целевому `https://` эндпоинту, проверяет
 * `authorized === true`, протокол `TLSv1.2`/`TLSv1.3` и отсутствие self-signed сертификата.
 */
export async function probeTlsEndpoint(input: {
  readonly url: string;
  readonly timeoutMs?: number | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly tlsConnect?: TlsConnectProbeFn | undefined;
}): Promise<TlsEndpointProbeResult> {
  const env = input.env ?? process.env;
  if (env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    return Object.freeze({
      ok: false,
      reasonCode: 'TLS_VERIFICATION_DISABLED',
      authorized: false,
      protocol: null,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return Object.freeze({ ok: false, reasonCode: 'TLS_INVALID_URL', authorized: false, protocol: null });
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.hostname.length === 0
    || parsed.username.length > 0
    || parsed.password.length > 0
    || (parsed.port !== '' && parsed.port !== '443')
  ) {
    return Object.freeze({ ok: false, reasonCode: 'TLS_INVALID_URL', authorized: false, protocol: null });
  }

  const port = 443;

  const connect = input.tlsConnect ?? defaultTlsConnectProbe;
  const outcome = await connect({
    host: parsed.hostname,
    port,
    servername: parsed.hostname,
    timeoutMs: input.timeoutMs ?? 5_000,
  });

  if (outcome.selfSigned === true || (outcome.authorizationError && /SELF_SIGNED/iu.test(outcome.authorizationError))) {
    return Object.freeze({
      ok: false,
      reasonCode: 'TLS_CERT_SELF_SIGNED',
      authorized: outcome.authorized,
      protocol: outcome.protocol,
    });
  }
  if (!outcome.authorized) {
    return Object.freeze({
      ok: false,
      reasonCode: outcome.protocol === null ? 'TLS_HANDSHAKE_FAILED' : 'TLS_CERT_UNAUTHORIZED',
      authorized: false,
      protocol: outcome.protocol,
    });
  }
  if (outcome.protocol === null || !SUPPORTED_TLS_PROTOCOLS.has(outcome.protocol)) {
    return Object.freeze({
      ok: false,
      reasonCode: 'TLS_PROTOCOL_UNSUPPORTED',
      authorized: outcome.authorized,
      protocol: outcome.protocol,
    });
  }
  return Object.freeze({
    ok: true,
    reasonCode: null,
    authorized: true,
    protocol: outcome.protocol,
  });
}
