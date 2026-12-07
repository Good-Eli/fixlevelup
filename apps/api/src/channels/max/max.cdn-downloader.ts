/**
 * P07-MAX · безопасный потоковый загрузчик вложений с CDN MAX
 * (docs/P07-MAX-CONTRACT.md §6.1; MAX-04, MAX-P1-1, MAX-P2-4).
 *
 * Реализован строго на встроенных модулях `node:https` + `node:dns/promises`:
 *   * без заголовка `Authorization` и `Cookie`;
 *   * без переопределения TLS-опции `ca` (сохраняется доверие НУЦ Минцифры РФ);
 *   * только `https:` порт 443 и allowlist CDN-доменов MAX;
 *   * custom `lookup` с привязкой к проверенным публичным IP (защита от SSRF и DNS rebinding);
 *   * не более 1 контролируемого HTTPS CDN-редиректа;
 *   * потоковый обрыв `> maxBytes` (`10 * 1024 * 1024` Б) через `req.destroy()`.
 */
import type { LookupAddress } from 'node:dns';
import { lookup as nodeDnsLookup } from 'node:dns/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as nodeHttpsRequest, type RequestOptions } from 'node:https';
import { isIPv4, isIPv6 } from 'node:net';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import type { DownloadedAttachment } from '../shared/ports.js';
import { MAX_DOWNLOAD_LIMIT_BYTES } from './max.types.js';

export type MaxCdnDownloadErrorCode =
  | 'URL_NOT_ALLOWED'
  | 'SSRF_BLOCKED'
  | 'TOO_MANY_REDIRECTS'
  | 'FILE_TOO_LARGE'
  | 'DOWNLOAD_FAILED';

export class MaxCdnDownloadError extends Error {
  constructor(readonly code: MaxCdnDownloadErrorCode) {
    super(`MAX CDN download error: ${code}`);
    this.name = 'MaxCdnDownloadError';
  }
}

export type DnsLookupAll = (
  hostname: string,
  options: { readonly all: true; readonly verbatim: true },
) => Promise<readonly LookupAddress[]>;

export type HttpsRequestFn = (
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

export interface MaxCdnDownloaderDeps {
  readonly dnsLookup?: DnsLookupAll | undefined;
  readonly httpsRequest?: HttpsRequestFn | undefined;
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
}

export interface MaxCdnDownloadOptions {
  readonly allowedCdnHostSuffixes: readonly string[];
  readonly maxBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly declaredMime?: string | null | undefined;
  readonly signal?: AbortSignal | undefined;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 1;

function parseIpv4ToUint32(ip: string): number | null {
  if (!isIPv4(ip)) { return null; }
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  const [a = 0, b = 0, c = 0, d = 0] = parts;
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function isBlockedIpv4(ip: string): boolean {
  const num = parseIpv4ToUint32(ip);
  if (num === null) { return true; }
  const first = (num >>> 24) & 0xff;
  const second = (num >>> 16) & 0xff;
  const third = (num >>> 8) & 0xff;

  if (first === 0) { return true; } // 0.0.0.0/8 unspecified
  if (first === 10) { return true; } // 10.0.0.0/8 private
  if (first === 100 && second >= 64 && second <= 127) { return true; } // 100.64.0.0/10 CGNAT
  if (first === 127) { return true; } // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) { return true; } // 169.254.0.0/16 link-local / cloud metadata
  if (first === 172 && second >= 16 && second <= 31) { return true; } // 172.16.0.0/12 private
  if (first === 192 && second === 168) { return true; } // 192.168.0.0/16 private
  if (first === 192 && second === 0 && third === 0) { return true; } // 192.0.0.0/24 IETF protocol
  if (first === 192 && second === 0 && third === 2) { return true; } // 192.0.2.0/24 TEST-NET-1
  if (first === 192 && second === 88 && third === 99) { return true; } // 192.88.99.0/24 6to4 relay
  if (first === 198 && (second === 18 || second === 19)) { return true; } // 198.18.0.0/15 benchmark
  if (first === 198 && second === 51 && third === 100) { return true; } // 198.51.100.0/24 TEST-NET-2
  if (first === 203 && second === 0 && third === 113) { return true; } // 203.0.113.0/24 TEST-NET-3
  if (first >= 224) { return true; } // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function expandIpv6Words(ip: string): number[] | null {
  if (ip.includes('%')) { return null; }
  const bare = ip;
  if (!isIPv6(bare)) { return null; }

  // Поддержка embedded IPv4 (например `::ffff:127.0.0.1`, `64:ff9b::127.0.0.1`).
  const lastColon = bare.lastIndexOf(':');
  let working = bare;
  let embeddedV4Words: [number, number] | null = null;
  if (lastColon >= 0 && bare.slice(lastColon + 1).includes('.')) {
    const v4 = bare.slice(lastColon + 1);
    const num = parseIpv4ToUint32(v4);
    if (num === null) { return null; }
    embeddedV4Words = [(num >>> 16) & 0xffff, num & 0xffff];
    // Если перед IPv4 стоит `::` (например `::127.0.0.1` или `64:ff9b::127.0.0.1`), сохраняем `::`.
    working = lastColon > 0 && bare[lastColon - 1] === ':'
      ? bare.slice(0, lastColon + 1)
      : bare.slice(0, lastColon);
  }

  const sides = working.split('::');
  if (sides.length > 2) { return null; }
  const left = sides[0] ? sides[0].split(':').filter((p) => p.length > 0) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':').filter((p) => p.length > 0) : [];
  const targetLen = embeddedV4Words !== null ? 6 : 8;
  const missing = targetLen - (left.length + right.length);
  if (sides.length === 1 && missing !== 0) { return null; }
  if (sides.length === 2 && missing < 1) { return null; }

  const hexToWord = (h: string): number => Number.parseInt(h, 16);
  const words: number[] = [
    ...left.map(hexToWord),
    ...(sides.length === 2 ? new Array<number>(missing).fill(0) : []),
    ...right.map(hexToWord),
    ...(embeddedV4Words ?? []),
  ];
  return words.length === 8 ? words : null;
}

function wordsToIpv4(high: number, low: number): string {
  return `${String((high >>> 8) & 0xff)}.${String(high & 0xff)}.${String((low >>> 8) & 0xff)}.${String(low & 0xff)}`;
}

/** Проверка публичности IPv4/IPv6 адреса (отсекает loopback/private/link-local/CGNAT/multicast/ULA/NAT64/6to4/Teredo). */
export function isBlockedIpAddress(address: string): boolean {
  if (isIPv4(address)) {
    return isBlockedIpv4(address);
  }
  const words = expandIpv6Words(address);
  if (words === null) { return true; }

  const w0 = words[0] ?? 0;
  const w1 = words[1] ?? 0;
  const w2 = words[2] ?? 0;
  const w3 = words[3] ?? 0;
  const w4 = words[4] ?? 0;
  const w5 = words[5] ?? 0;
  const w6 = words[6] ?? 0;
  const w7 = words[7] ?? 0;

  // ::/96 (unspecified, ::1 loopback, deprecated IPv4-compatible ::a.b.c.d)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return true;
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return isBlockedIpv4(wordsToIpv4(w6, w7));
  }
  // ::ffff:0:0:0/96 IPv4-translated (SIIT)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
    return true;
  }
  // 64:ff9b::/96 (well-known NAT64) and 64:ff9b:1::/48 (local-use NAT64)
  if (w0 === 0x0064 && w1 === 0xff9b && (w2 === 1 || (w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0))) {
    return true;
  }
  // 100::/64 discard-only
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) {
    return true;
  }
  // 2001:0000::/32 Teredo, 2001:2::/48 benchmarking, 2001:db8::/32 documentation
  if (w0 === 0x2001 && (w1 === 0 || (w1 === 2 && w2 === 0) || w1 === 0x0db8)) {
    return true;
  }
  // 2002::/16 6to4 (может инкапсулировать приватный/loopback/metadata IPv4 в w1..w2)
  if (w0 === 0x2002) {
    return true;
  }
  // fc00::/7 unique local (ULA)
  if ((w0 & 0xfe00) === 0xfc00) { return true; }
  // fe80::/10 link-local
  if ((w0 & 0xffc0) === 0xfe80) { return true; }
  // fec0::/10 deprecated site-local
  if ((w0 & 0xffc0) === 0xfec0) { return true; }
  // ff00::/8 multicast
  if ((w0 & 0xff00) === 0xff00) { return true; }
  return false;
}

function hostnameAllowed(hostname: string, suffixes: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  if (lower.length < 1 || lower.endsWith('.') || lower.startsWith('.') || lower.includes('..')
    || isIPv4(unbracketed) || isIPv6(unbracketed)) {
    return false;
  }
  for (const suffix of suffixes) {
    const clean = suffix.toLowerCase().trim();
    if (clean.length < 2) { continue; }
    if (clean.startsWith('.')) {
      if (lower.endsWith(clean) && lower.length > clean.length) { return true; }
    } else if (lower === clean || lower.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

function parseAndValidateCdnUrl(rawUrl: string, allowedSuffixes: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new MaxCdnDownloadError('URL_NOT_ALLOWED');
  }
  if (parsed.protocol !== 'https:' || (parsed.port !== '' && parsed.port !== '443')) {
    throw new MaxCdnDownloadError('URL_NOT_ALLOWED');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new MaxCdnDownloadError('URL_NOT_ALLOWED');
  }
  if (!hostnameAllowed(parsed.hostname, allowedSuffixes)) {
    throw new MaxCdnDownloadError('URL_NOT_ALLOWED');
  }
  return parsed;
}

async function resolvePinnedAddress(
  hostname: string,
  dnsLookup: DnsLookupAll,
): Promise<LookupAddress> {
  let resolved: readonly LookupAddress[];
  try {
    resolved = await dnsLookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new MaxCdnDownloadError('DOWNLOAD_FAILED');
  }
  if (resolved.length < 1) {
    throw new MaxCdnDownloadError('SSRF_BLOCKED');
  }
  for (const entry of resolved) {
    if (isBlockedIpAddress(entry.address)) {
      throw new MaxCdnDownloadError('SSRF_BLOCKED');
    }
  }
  const first = resolved[0];
  if (first === undefined) {
    throw new MaxCdnDownloadError('SSRF_BLOCKED');
  }
  return first;
}

function headerSingle(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') { return value; }
  if (Array.isArray(value) && typeof value[0] === 'string') { return value[0]; }
  return null;
}

async function raceWithTimeoutAndSignal<T>(
  work: Promise<T>,
  remainingMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted || remainingMs <= 0) {
    throw new MaxCdnDownloadError('DOWNLOAD_FAILED');
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      cleanup();
      reject(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
    }, remainingMs);
    const cleanup = (): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    };
    externalSignal?.addEventListener('abort', onAbort, { once: true });
    void work.then(
      (val) => {
        if (!settled) {
          cleanup();
          resolve(val);
        }
      },
      (err: unknown) => {
        if (!settled) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    );
  });
}

export async function downloadMaxCdnAttachment(
  rawUrl: string,
  options: MaxCdnDownloadOptions,
  deps?: MaxCdnDownloaderDeps,
): Promise<DownloadedAttachment> {
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_LIMIT_BYTES;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const deadlineMs = Date.now() + timeoutMs;
  const dnsLookup = deps?.dnsLookup ?? ((host, opts) => nodeDnsLookup(host, opts));
  const httpsRequest = deps?.httpsRequest ?? ((reqOpts, cb) => nodeHttpsRequest(reqOpts, cb));

  const logFailure = (): void => {
    deps?.logger?.event('channel_file_download_failed');
  };

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let parsed: URL;
    let pinned: LookupAddress;
    try {
      parsed = parseAndValidateCdnUrl(currentUrl, options.allowedCdnHostSuffixes);
      const remainingBeforeDns = deadlineMs - Date.now();
      pinned = await raceWithTimeoutAndSignal(
        resolvePinnedAddress(parsed.hostname, dnsLookup),
        remainingBeforeDns,
        options.signal,
      );
    } catch (error) {
      logFailure();
      throw error;
    }

    const remainingForRequest = deadlineMs - Date.now();
    if (remainingForRequest <= 0 || options.signal?.aborted) {
      logFailure();
      throw new MaxCdnDownloadError('DOWNLOAD_FAILED');
    }

    const result = await new Promise<
      | { readonly kind: 'REDIRECT'; readonly location: string }
      | { readonly kind: 'FILE'; readonly data: DownloadedAttachment }
    >((resolve, reject) => {
      let settled = false;
      const fail = (err: MaxCdnDownloadError): void => {
        if (settled) { return; }
        settled = true;
        logFailure();
        reject(err);
      };

      const timeoutSignal = AbortSignal.timeout(Math.max(1, remainingForRequest));
      const signal = options.signal === undefined
        ? timeoutSignal
        : AbortSignal.any([timeoutSignal, options.signal]);

      // ВАЖНО (MAX-P2-4): опция `ca` намеренно НЕ передаётся, чтобы сохранялось
      // процессное доверие к сертификатам НУЦ Минцифры РФ.
      const requestOptions: RequestOptions = {
        protocol: 'https:',
        hostname: parsed.hostname,
        port: 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          Accept: 'image/jpeg, image/png, image/webp, application/octet-stream, */*',
        },
        servername: parsed.hostname,
        minVersion: 'TLSv1.2',
        signal,
        lookup: (_host, lookupOpts, cb) => {
          const rawOpts: unknown = lookupOpts;
          if (typeof rawOpts === 'function') {
            (rawOpts as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
              null,
              pinned.address,
              pinned.family,
            );
            return;
          }
          const all = typeof rawOpts === 'object' && rawOpts !== null
            && (rawOpts as { readonly all?: unknown }).all === true;
          if (all) {
            (cb as unknown as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
              null,
              [pinned],
            );
            return;
          }
          cb(null, pinned.address, pinned.family);
        },
      };

      let req: ClientRequest;
      try {
        req = httpsRequest(requestOptions, (res) => {
          const status = res.statusCode ?? 0;
          if (REDIRECT_STATUSES.has(status)) {
            const location = headerSingle(res.headers['location']);
            if (hop >= MAX_REDIRECTS) {
              fail(new MaxCdnDownloadError('TOO_MANY_REDIRECTS'));
              res.destroy();
              req.destroy();
              return;
            }
            if (location === null || location.length < 1) {
              fail(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
              res.destroy();
              req.destroy();
              return;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(location, parsed).toString();
            } catch {
              fail(new MaxCdnDownloadError('URL_NOT_ALLOWED'));
              res.destroy();
              req.destroy();
              return;
            }
            settled = true;
            res.destroy();
            req.destroy();
            resolve({ kind: 'REDIRECT', location: nextUrl });
            return;
          }

          if (status < 200 || status >= 300) {
            res.destroy();
            req.destroy();
            fail(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
            return;
          }

          const contentLengthRaw = headerSingle(res.headers['content-length']);
          if (contentLengthRaw !== null) {
            const declaredLen = Number(contentLengthRaw);
            if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
              fail(new MaxCdnDownloadError('FILE_TOO_LARGE'));
              req.destroy();
              res.destroy();
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer | string) => {
            if (settled) { return; }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.byteLength;
            if (totalBytes > maxBytes) {
              chunks.length = 0;
              fail(new MaxCdnDownloadError('FILE_TOO_LARGE'));
              req.destroy();
              res.destroy();
              return;
            }
            chunks.push(buf);
          });

          res.on('end', () => {
            if (settled) { return; }
            settled = true;
            const bytes = Buffer.concat(chunks, totalBytes);
            const contentTypeHeader = headerSingle(res.headers['content-type']);
            const rawHeaderMime = contentTypeHeader?.split(';')[0]?.trim().toLowerCase() ?? '';
            const headerMime = rawHeaderMime.length > 0 ? rawHeaderMime : null;
            const specificHeaderMime = headerMime !== null
              && headerMime !== 'application/octet-stream'
              && headerMime !== 'binary/octet-stream'
              ? headerMime
              : null;
            resolve({
              kind: 'FILE',
              data: {
                bytes,
                declaredMime: specificHeaderMime ?? options.declaredMime ?? headerMime,
                byteSize: bytes.byteLength,
              },
            });
          });

          res.on('error', () => {
            chunks.length = 0;
            fail(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
          });

          res.on('close', () => {
            if (!settled && !res.complete) {
              chunks.length = 0;
              fail(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
            }
          });
        });
      } catch {
        fail(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
        return;
      }

      req.on('error', () => {
        fail(new MaxCdnDownloadError('DOWNLOAD_FAILED'));
      });
      req.end();
    });

    if (result.kind === 'FILE') {
      return result.data;
    }
    currentUrl = result.location;
  }

  logFailure();
  throw new MaxCdnDownloadError('TOO_MANY_REDIRECTS');
}
