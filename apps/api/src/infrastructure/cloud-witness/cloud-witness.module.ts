/**
 * The composition-T registration of the «Настройки → Облачный журнал безопасности» contour.
 *
 * This file lives under `src/infrastructure/cloud-witness/**`, which `tsconfig.build.json`
 * excludes and `scripts/build-release.mjs` prohibits, so it — and therefore the four CRM
 * routes — exists in composition **T** and never in the release artifact **R** (§7.2).
 *
 * A caller in T supplies the runtime dependencies (a real `AuthorizationService`, the web-auth
 * config, the admin service and its state readers) and receives a DynamicModule that registers
 * `CloudWitnessController` together with the exception filter. The controller is not a bare
 * exported class: it is a mounted route of a real Nest module, exactly as the P07-06 channel
 * admin contour is mounted.
 */
import { Module } from '@nestjs/common';
import type { DynamicModule, Provider } from '@nestjs/common';
import { AUTHORIZATION_SERVICE } from '../../authz/authorization.resources.js';
import { WEB_AUTH_HTTP_CONFIG } from '../../auth/web-auth.controller.js';
import {
  CLOUD_WITNESS_ADMIN_SERVICE, CLOUD_WITNESS_ROUTE_POLICY, CLOUD_WITNESS_STATE_READER, CloudWitnessController,
} from './http.js';
import type { CloudWitnessControllerDeps } from './http.js';
import type { CloudWitnessAdminService } from './admin-service.js';
import { registerRouteFamilyPolicy, unregisterRouteFamilyPolicy } from '../../runtime/route-family.js';

/** The concrete dependencies a T composition must supply for the four routes. */
export interface CloudWitnessCompositionDeps {
  readonly authorizationService: unknown;
  readonly webAuthConfig: { readonly origin: string; readonly csrfSecret: string };
  readonly adminService: CloudWitnessAdminService;
  readonly stateReader: CloudWitnessControllerDeps;
}

@Module({})
export class CloudWitnessModule {
  static register(deps: CloudWitnessCompositionDeps): DynamicModule {
    // §4.3–4.4: the family owns its parser-boundary responses too, so a malformed wire body
    // cannot escape the closed problem vocabulary. Registration is idempotent by prefix.
    registerRouteFamilyPolicy(CLOUD_WITNESS_ROUTE_POLICY);
    const providers: Provider[] = [
      { provide: AUTHORIZATION_SERVICE, useValue: deps.authorizationService },
      { provide: WEB_AUTH_HTTP_CONFIG, useValue: deps.webAuthConfig },
      { provide: CLOUD_WITNESS_ADMIN_SERVICE, useValue: deps.adminService },
      { provide: CLOUD_WITNESS_STATE_READER, useValue: deps.stateReader },
    ];
    return {
      module: CloudWitnessModule,
      controllers: [CloudWitnessController],
      providers,
    };
  }

  /** Removes the family policy (operator shutdown and test teardown). */
  static unregister(): void {
    unregisterRouteFamilyPolicy(CLOUD_WITNESS_ROUTE_POLICY.prefix);
  }
}
