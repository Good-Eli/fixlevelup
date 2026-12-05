/**
 * P07-ADAPTER-CORE · SafeLogger closed channel vocabulary and the release boundary R
 * (docs/P07-ADAPTER-CONTRACT.md §1.4, §3 п.5, §5.2, §8.7; `AC-P0-1`, `CS-3`).
 *
 * This test is deliberately static + unit-only: no database, no Docker, no network. It pins
 *  1. the SIX closed `channel_*` literals of `TechnicalEvent` and the fact that the logger
 *     emits nothing but `{ event, role }` (no payloads, tokens, `file_path`, `initData`,
 *     `peer_id` or personal data) and suppresses arbitrary framework messages;
 *  2. that every synthetic secret used here is Gitleaks-safe (no provider token shapes);
 *  3. the release composition boundary R: `src/channels` stays entirely excluded from the
 *     release build, `'channels'` stays prohibited in the release script,
 *     `p05-release-composition.test.ts` is untouched, and `channels/admin/{ports,
 *     connection-commands}.ts` are untied from `src/requests` and `notifications/handler.ts`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConsoleLogger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestFailure as CommonRequestFailure } from '../src/common/request-failure.js';
import { RequestFailure, deny } from '../src/requests/intake/errors.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import type { TechnicalEvent } from '../src/runtime/safe-logger.js';

const root = resolve(import.meta.dirname, '../../..');
const api = resolve(root, 'apps/api');
const read = (path: string): string => readFileSync(path, 'utf8');

/** §3 п.5: the ONLY `channel_*` events a channel adapter may ever emit. */
const CHANNEL_EVENTS = [
  'channel_webhook_rejected',
  'channel_inbox_accepted',
  'channel_inbox_failed',
  'channel_outbound_blocked',
  'channel_living_card_failed',
  'channel_file_download_failed',
] as const satisfies readonly TechnicalEvent[];

/** Values that must never reach a log line. All are synthetic and Gitleaks-safe. */
const FORBIDDEN_MARKERS = [
  'synthetic-bot-token',
  'synthetic-secret-token',
  'synthetic-init-data',
  'synthetic-file-path',
  'synthetic-peer-id',
  'synthetic-action-token',
  'synthetic-phone-number',
] as const;

describe('SafeLogger closed channel vocabulary (§3 п.5, §8.7)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('declares exactly the six closed channel_* literals in TechnicalEvent', () => {
    const source = read(resolve(api, 'src/runtime/safe-logger.ts'));
    const declared = [...source.matchAll(/'channel_[a-z_]+'/g)].map((match) => match[0].slice(1, -1));
    expect([...new Set(declared)].sort()).toEqual([...CHANNEL_EVENTS].sort());
    expect(declared).toHaveLength(CHANNEL_EVENTS.length);
  });

  it('emits only the closed { event, role } schema for every channel literal', () => {
    const captured: unknown[] = [];
    vi.spyOn(ConsoleLogger.prototype, 'log').mockImplementation((message: unknown) => {
      captured.push(message);
    });

    const logger = new SafeLogger('api');
    for (const event of CHANNEL_EVENTS) {
      logger.event(event);
    }

    expect(captured).toEqual(CHANNEL_EVENTS.map((event) => ({ event, role: 'api' })));
    for (const message of captured) {
      expect(Object.keys(message as Record<string, unknown>).sort()).toEqual(['event', 'role']);
    }
  });

  it('suppresses arbitrary framework messages that could carry secrets or personal data', () => {
    const log = vi.spyOn(ConsoleLogger.prototype, 'log');
    // `SafeLogger` intentionally declares zero-argument sinks: Nest may call them with arbitrary
    // messages, and this view proves such messages are dropped instead of being logged.
    const logger: {
      log(message: string): void;
      error(message: string): void;
      warn(message: string): void;
      debug(message: string): void;
      verbose(message: string): void;
      fatal(message: string): void;
    } = new SafeLogger('worker');
    logger.log('synthetic-bot-token');
    logger.error('synthetic-file-path');
    logger.warn('synthetic-init-data');
    logger.debug('synthetic-peer-id');
    logger.verbose('synthetic-phone-number');
    logger.fatal('synthetic-secret-token');
    expect(log).not.toHaveBeenCalled();
  });

  it('never writes secrets, tokens, file_path, initData, peer_id or personal data', () => {
    const captured: unknown[] = [];
    vi.spyOn(ConsoleLogger.prototype, 'log').mockImplementation((message: unknown) => {
      captured.push(message);
    });

    const logger = new SafeLogger('api');
    for (const event of CHANNEL_EVENTS) {
      logger.event(event);
    }

    const serialized = JSON.stringify(captured);
    for (const marker of FORBIDDEN_MARKERS) {
      expect(serialized).not.toContain(marker);
    }
    for (const key of ['botToken', 'secretToken', 'file_path', 'initData', 'peer_id', 'actionToken']) {
      expect(serialized).not.toContain(key);
    }
  });

  it('uses only Gitleaks-safe synthetic values in this test file', () => {
    const own = read(resolve(api, 'tests/p07-adapter-logs.test.ts'));
    const tokenShapes = [
      /\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b/, // Telegram bot token
      /\bvk1\.[A-Za-z0-9_-]{20,}/, // VK access token
      /\bBearer\s+[A-Za-z0-9._-]{20,}/, // bearer header
      /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/, // GitHub tokens
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // private key block
    ] as const;
    for (const shape of tokenShapes) {
      expect(own).not.toMatch(shape);
    }
  });
});

describe('release boundary R (AC-P0-1, CS-3)', () => {
  it('keeps the whole src/channels subtree excluded from the release build', () => {
    const config = JSON.parse(read(resolve(api, 'tsconfig.build.json'))) as { exclude?: readonly string[] };
    expect(config.exclude).toContain('src/channels');
    // The channels/admin contour may only depend on the R-safe common/ layer.
    expect(config.exclude).toContain('src/requests');
    expect(config.exclude).toContain('src/notifications');
  });

  it("keeps 'channels' prohibited in the release composition script", () => {
    const source = read(resolve(api, 'scripts/build-release.mjs'));
    expect(source).toContain("'channels'");
    expect(source).toMatch(/const prohibited = \[/);
  });

  it('leaves p05-release-composition.test.ts as the untouched static gate', () => {
    const source = read(resolve(api, 'tests/p05-release-composition.test.ts'));
    expect(source).toContain("'channels', // P07 admin / channel control surface (isolated T only) — whole subtree");
    expect(source).toContain('const EXCLUDED_DIRECTORIES');
    expect(source).toContain("'requests'");
    expect(source).toContain("'notifications'");
  });

  it('unties channels/admin/ports.ts and connection-commands.ts from R-prohibited subtrees', () => {
    for (const file of ['ports.ts', 'connection-commands.ts'] as const) {
      const source = read(resolve(api, 'src/channels/admin', file));
      expect(source).not.toMatch(/from\s+'[^']*\/requests\//);
      expect(source).not.toMatch(/from\s+'[^']*\/notifications\//);
      expect(source).not.toMatch(/from\s+'[^']*notifications\/handler/);
    }
    const ports = read(resolve(api, 'src/channels/admin/ports.ts'));
    expect(ports).toContain("from '../../common/request-offers.js'");
    expect(ports).toContain("from '../../common/request-failure.js'");
    const commands = read(resolve(api, 'src/channels/admin/connection-commands.ts'));
    expect(commands).toContain('DeferredNotificationWakeupPort');
    expect(commands).toContain("from '../../common/deferred-notification-wakeup.js'");
  });

  it('keeps one RequestFailure class identity across the request and admin contours', () => {
    expect(CommonRequestFailure).toBe(RequestFailure);
    try {
      deny('NOT_FOUND');
      throw new Error('deny must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(RequestFailure);
      expect(error).toBeInstanceOf(CommonRequestFailure);
      expect(error).toMatchObject({ code: 'NOT_FOUND', status: 404, name: 'RequestFailure' });
    }
  });

  it('keeps the shared RequestFailure re-export and its instanceof guards in place', () => {
    const errors = read(resolve(api, 'src/requests/intake/errors.ts'));
    expect(errors).toContain("export { RequestFailure, deny } from '../../common/request-failure.js'");
    for (const file of ['src/requests/intake/http.ts', 'src/requests/intake/service.ts'] as const) {
      expect(read(resolve(api, file))).toContain('instanceof RequestFailure');
    }
    expect(read(resolve(api, 'tests/p07-06-request-offers.test.ts')))
      .toContain("import { RequestFailure } from '../src/requests/intake/errors.js'");
  });

  it('keeps the admin wakeup seam behind the optional R-safe port', () => {
    const common = read(resolve(api, 'src/common/deferred-notification-wakeup.ts'));
    expect(common).toContain('export interface DeferredNotificationWakeupPort');
    expect(common).toContain('export const DEFAULT_DEFERRED_NOTIFICATION_WAKEUP');
    const handler = read(resolve(api, 'src/notifications/handler.ts'));
    expect(handler).toContain("from '../common/deferred-notification-wakeup.js'");
  });
});

describe('channel_endpoint_permissions and retryAfterMs wiring (§5.2 п.3, static)', () => {
  it('guards every permission read with to_regclass for pre-044 databases', () => {
    const routing = read(resolve(api, 'src/notifications/routing.ts'));
    expect(routing).toContain("to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL");
    expect(routing).toContain("export type PrimaryCommunicationRightResult");
    expect(routing).toMatch(/\|\s*'BLOCKED'/);
    // Query 1 attaches permission_state via LEFT JOIN; both list paths filter per channel.
    expect(routing).toContain('LEFT JOIN foundation.channel_endpoint_permissions cep');
    expect(routing).toContain('permission_state');
    expect(routing).toContain("cep.permission_state = 'DENIED'");
    expect(routing).toContain("cep.permission_state = 'ALLOWED'");
    const settings = read(resolve(api, 'src/notifications/settings.ts'));
    expect(settings).toContain('permissionFilterSql');
    expect(settings).toContain('hasChannelEndpointPermissions');
  });

  it('settles an explicit BLOCKED precheck with reserve failover in both phase-A handlers', () => {
    const handler = read(resolve(api, 'src/notifications/handler.ts'));
    expect(handler).toContain("failure_code = 'BLOCKED'");
    expect(handler).toContain('endpointPermissionBlocks');
    // BLOCKED prechecks sit next to the existing REVOKED/NO_ENDPOINT reserve failover.
    expect(handler).toContain('enqueueReserveOutbox');
  });

  it('forwards sendResult.retryAfterMs into the outbox RETRY_SQL clamp', () => {
    const handler = read(resolve(api, 'src/notifications/handler.ts'));
    expect(handler).toContain('retryAfterMs: sendResult.retryAfterMs');
    const store = read(resolve(api, 'src/infrastructure/outbox/outbox-store.ts'));
    expect(store).toContain('OUTBOX_MAX_RETRY_AFTER_MS = 300_000');
    // delay = max(defaultBackoffMs, min(retryAfterMs ?? 0, 300_000))
    expect(store).toContain('next_attempt_at=clock_timestamp()+GREATEST(');
    expect(store).toContain('$5::int)*interval');
    expect(store).toContain('function retryAfterOf(');
  });
});
