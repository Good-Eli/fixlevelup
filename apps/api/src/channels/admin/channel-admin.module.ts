/**
 * P07-ADM-UI · T-композиционный модуль `ChannelAdminModule` (docs/P07-ADM-UI-SPEC.md §1, §5).
 *
 * Монтирует уже принятые в `P07-06a` контроллеры `ChannelAdminController` и
 * `PublicCustomerChannelsController` в композицию `T` (`bootstrap/t-main.ts`),
 * регистрирует ref-counted политики `RouteFamilyPolicy` по 7 префиксам
 * (`bodyLimit: 32_768`, `Cache-Control: no-store`, закрытый `application/problem+json`)
 * и связывает `AUTHORIZATION_SERVICE` через fail-closed отложенный прокси
 * `createDeferredChannelAdminAuthorization()`.
 *
 * Релизная сборка `R` (`tsconfig.build.json`) исключает весь каталог `src/channels/**`.
 */
import { randomUUID } from 'node:crypto';
import {
  Module,
  ServiceUnavailableException,
  type DynamicModule,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Pool } from 'pg';
import type { WebAuthHttpConfig } from '../../auth/web-auth.controller.js';
import { WEB_AUTH_HTTP_CONFIG } from '../../auth/web-auth.controller.js';
import { AUTHORIZATION_SERVICE } from '../../authz/authorization.resources.js';
import type {
  ChannelAdminAuthorizationApi,
  ChannelAdminContext,
  SessionProof,
} from '../../authz/authorization.service.js';
import type { ChannelAdminCapability } from '../../authz/capability.js';
import {
  registerRouteFamilyPolicy,
  unregisterRouteFamilyPolicy,
  type RouteFamilyPolicy,
} from '../../runtime/route-family.js';
import {
  CHANNEL_ADMIN_CONFIG,
  CHANNEL_ADMIN_POOL,
  ChannelAdminController,
  PublicCustomerChannelsController,
} from './http.js';
import type { ChannelAdminConfig } from './journal.js';

/** Body size cap (32 KiB) for P07-ADM JSON payloads (overrides default 4 KiB P03 limit). */
export const CHANNEL_ADMIN_BODY_LIMIT_BYTES = 32_768;

/** All 7 segment prefixes owned by the P07-ADM HTTP contour. */
export const CHANNEL_ADMIN_ROUTE_PREFIXES = Object.freeze([
  '/api/v1/channel-connections',
  '/api/v1/channel-capability-evidence',
  '/api/v1/channel-live-acceptance-runs',
  '/api/v1/channel-live-acceptances',
  '/api/v1/settings/customer-channel-options',
  '/api/v1/settings/customer-channels',
  '/api/v1/public/customer-channels',
] as const);

function problemCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'CHANNEL_EVIDENCE_INVALID';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 412:
      return 'PRECONDITION_FAILED';
    case 428:
      return 'PRECONDITION_REQUIRED';
    default:
      return status >= 400 && status <= 599 ? 'REQUEST_REJECTED' : 'INTERNAL_ERROR';
  }
}

function createChannelAdminRoutePolicy(prefix: string): RouteFamilyPolicy {
  return Object.freeze({
    prefix,
    bodyLimit: CHANNEL_ADMIN_BODY_LIMIT_BYTES,
    rawBody: false,
    decorate(res: { setHeader(name: string, value: string): void }): void {
      res.setHeader('Cache-Control', 'no-store');
    },
    problem(
      status: number,
      res: { setHeader(name: string, value: string): void; end(body?: string): void; statusCode: number },
    ): void {
      const normalizedStatus = status >= 400 && status <= 599 ? status : 500;
      const code = problemCodeForStatus(normalizedStatus);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
      res.statusCode = normalizedStatus;
      res.end(JSON.stringify({
        type: 'about:blank',
        title: code,
        status: normalizedStatus,
        code,
        requestId: randomUUID(),
      }));
    },
  });
}

/** Pre-controller `RouteFamilyPolicy` entries for all 7 P07-ADM route prefixes. */
export const CHANNEL_ADMIN_ROUTE_FAMILY_POLICIES: readonly RouteFamilyPolicy[] = Object.freeze(
  CHANNEL_ADMIN_ROUTE_PREFIXES.map((prefix) => createChannelAdminRoutePolicy(prefix)),
);

/** Deferred `ChannelAdminAuthorizationApi` seam bound after `createApi(...)` creates the container. */
export interface DeferredChannelAdminAuthorization extends ChannelAdminAuthorizationApi {
  /**
   * Binds the real container `AuthorizationService`.
   *
   * A second bind is rejected so no parallel authority can be substituted at runtime.
   */
  bind(service: ChannelAdminAuthorizationApi): void;
}

/**
 * Fail-closed proxy for `ChannelAdminAuthorizationApi` in composition `T`.
 *
 * Before `.bind(...)` is called, every `withChannelAdmin` call rejects with
 * `ServiceUnavailableException('CHANNEL_ADMIN_UNAVAILABLE')`, which `ChannelAdminProblemFilter`
 * maps to HTTP `503`, `code: 'REQUEST_REJECTED'`, and `Cache-Control: no-store`.
 */
export function createDeferredChannelAdminAuthorization(): DeferredChannelAdminAuthorization {
  let target: ChannelAdminAuthorizationApi | undefined;
  return Object.freeze({
    bind(service: ChannelAdminAuthorizationApi): void {
      if (target !== undefined) {
        throw new Error('Channel admin authorization is already bound');
      }
      target = service;
    },
    withChannelAdmin<T>(
      proof: SessionProof,
      requiredCapabilities: readonly ChannelAdminCapability[],
      fn: (ctx: ChannelAdminContext) => Promise<T>,
    ): Promise<T> {
      const service = target;
      if (service === undefined) {
        return Promise.reject(new ServiceUnavailableException('CHANNEL_ADMIN_UNAVAILABLE'));
      }
      return service.withChannelAdmin(proof, requiredCapabilities, fn);
    },
  });
}

/** Resolves `ChannelAdminConfig` for composition `T` from operator environment. */
export function resolveChannelAdminConfig(env: NodeJS.ProcessEnv = process.env): ChannelAdminConfig {
  const rawEnvironment = env['FIXLEVELUP_CHANNEL_ENVIRONMENT']?.trim();
  let environment: ChannelAdminConfig['environment'] = 'SYNTHETIC';
  if (rawEnvironment !== undefined && rawEnvironment.length > 0) {
    if (rawEnvironment !== 'LIVE' && rawEnvironment !== 'SYNTHETIC') {
      throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT must be LIVE or SYNTHETIC');
    }
    environment = rawEnvironment;
  } else if (env['NODE_ENV'] === 'production') {
    throw new Error('FIXLEVELUP_CHANNEL_ENVIRONMENT is required in production');
  }
  return Object.freeze({
    environment,
    composition: 'T',
  });
}

export interface ChannelAdminModuleDeps {
  readonly authorizationService: ChannelAdminAuthorizationApi;
  readonly webAuthConfig: WebAuthHttpConfig;
  readonly pool: Pick<Pool, 'connect'>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly config?: ChannelAdminConfig | undefined;
}

let registeredModuleCount = 0;

@Module({})
export class ChannelAdminModule implements OnModuleDestroy {
  static register(deps: ChannelAdminModuleDeps): DynamicModule {
    const config: ChannelAdminConfig = deps.config ?? resolveChannelAdminConfig(deps.env);
    registeredModuleCount += 1;
    for (const policy of CHANNEL_ADMIN_ROUTE_FAMILY_POLICIES) {
      registerRouteFamilyPolicy(policy);
    }
    return {
      module: ChannelAdminModule,
      controllers: [ChannelAdminController, PublicCustomerChannelsController],
      providers: [
        { provide: AUTHORIZATION_SERVICE, useValue: deps.authorizationService },
        { provide: WEB_AUTH_HTTP_CONFIG, useValue: deps.webAuthConfig },
        { provide: CHANNEL_ADMIN_POOL, useValue: deps.pool },
        { provide: CHANNEL_ADMIN_CONFIG, useValue: config },
      ],
    };
  }

  static unregister(): void {
    registeredModuleCount = 0;
    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      unregisterRouteFamilyPolicy(prefix);
    }
  }

  onModuleDestroy(): void {
    registeredModuleCount = Math.max(0, registeredModuleCount - 1);
    if (registeredModuleCount === 0) {
      ChannelAdminModule.unregister();
    }
  }
}
