/**
 * P07-STORE · the dedicated S3 witness client factory
 * (docs/P07-STORE-CONTRACT.md §3.1).
 *
 * This module is strictly isolated from `files/storage/`: it never imports
 * `validateConfig`/`createS3Client`, never re-exports them, and never touches
 * `LOOPBACK_ENDPOINT` of the private quarantine adapter. It builds its OWN client with:
 *  - `forcePathStyle: true` and `maxAttempts: 1` (an immutable put is never retried
 *    blindly: a `412` is decided by the store, not by the SDK);
 *  - an explicit TLS 1.2 floor through a plain-object `requestHandler`
 *    (`https.Agent({ minVersion: 'TLSv1.2' })`) — no `@smithy/node-http-handler` import,
 *    which is not a direct dependency of `apps/api`;
 *  - a silent logger, so no raw request detail can reach a log sink;
 *  - the raw response-body cap from `files/storage/response-limiter.ts`, which is a pure
 *    transport utility with no configuration surface of its own.
 */
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { S3Client } from '@aws-sdk/client-s3';
import { installResponseBodyCap } from '../../files/storage/response-limiter.js';
import type { CloudWitnessConfig } from './config.js';

/** Silences SDK logging so no raw request detail can reach a log sink. */
const SILENT_LOGGER = Object.freeze({
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
});

/**
 * The exact transport target of one profile.
 *
 * In `yandex-cloud` mode it is the stored profile endpoint. In the T-only
 * `local-synthetic-witness` mode the stored row keeps its strict
 * `https://storage.yandexcloud.net` value and only the transport is re-routed to the
 * in-process loopback stand — the DB CHECK of migration 043 is never relaxed.
 */
export interface WitnessTransportTarget {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/**
 * Resolves the transport of a profile revision.
 *
 * `secretRef` is an EXTERNAL reference (`env:...` / `vault:...`); this function never
 * resolves it to a live credential. A caller supplies the transport explicitly, so the
 * witness client has no ambient credential chain, no metadata service and no default.
 */
export function transportTarget(config: CloudWitnessConfig, endpoint: string, region: string,
  accessKeyId: string, secretAccessKey: string): WitnessTransportTarget {
  if (config.endpointOverride !== undefined) {
    return Object.freeze({
      endpoint: config.endpointOverride.endpoint,
      region,
      accessKeyId: config.endpointOverride.accessKeyId,
      secretAccessKey: config.endpointOverride.secretAccessKey,
    });
  }
  return Object.freeze({ endpoint, region, accessKeyId, secretAccessKey });
}

/**
 * The transport agent of one endpoint.
 *
 * The TLS floor is a property of the AGENT, so it cannot be downgraded by a request option:
 * a `https:` endpoint always gets `minVersion: 'TLSv1.2'`, and only the T-only loopback
 * stand (a plain `http:` endpoint that the override already validated as `127.0.0.1`) gets
 * an HTTP agent. Exported for the unit proof of that floor.
 */
export function witnessTransportAgent(endpoint: string): HttpsAgent | HttpAgent {
  return endpoint.startsWith('https://')
    ? new HttpsAgent({ minVersion: 'TLSv1.2', keepAlive: false })
    : new HttpAgent({ keepAlive: false });
}

/**
 * Builds the single direct S3 client for one transport.
 *
 * Construction performs no IO. `maxAttempts: 1` is deliberate: an immutable put is never
 * retried blindly, because a `412` is decided by the store (read back and compare), not by
 * the SDK.
 */
export function createWitnessS3Client(config: CloudWitnessConfig, target: WitnessTransportTarget): S3Client {
  const secure = target.endpoint.startsWith('https://');
  const agent = witnessTransportAgent(target.endpoint);
  const client = new S3Client({
    endpoint: target.endpoint,
    region: target.region,
    credentials: { accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey },
    forcePathStyle: true,
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    logger: SILENT_LOGGER,
    requestHandler: {
      ...(secure ? { httpsAgent: agent } : { httpAgent: agent }),
      connectionTimeout: config.connectionTimeoutMs,
      requestTimeout: config.requestTimeoutMs,
      socketTimeout: config.socketTimeoutMs,
      throwOnRequestTimeout: true,
    },
  });
  // `capSuccessfulGet`: a witness GET carries a metadata/manifest object, not a file body, so
  // the success response is capped exactly like an error response.
  installResponseBodyCap(client, config.maxResponseBodyBytes, { capSuccessfulGet: true, cancelBodyOnAbort: true });
  return client;
}

/**
 * A whole-operation deadline (§3.2 `operationTimeoutMs`).
 *
 * The SDK's own timeouts bound one attempt; this bounds the complete put-and-verify
 * sequence, so a slow `GetObject` after a `412` cannot hold a critical write forever.
 */
export function operationSignal(config: CloudWitnessConfig, parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(config.operationTimeoutMs);
  return parent === undefined ? timeout : AbortSignal.any([parent, timeout]);
}
