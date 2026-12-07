import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { WebAuthConfig } from '../auth/web-auth.config.js';
import type { TelegramAuthConfig } from '../auth/telegram-auth.config.js';
import { AppModule } from '../app.module.js';
import type { DatabaseConfig } from '../infrastructure/database/runtime-database.js';
import { loadPreliminaryKeyAvailability } from '../infrastructure/database/preliminary-maintenance.js';
import { WorkerModule } from '../worker.module.js';
import type { OutboxNotificationPort } from '../infrastructure/outbox/outbox-worker.js';
import { createStaffNotificationPort, loadStaffWebPushConfig } from '../staff-notifications/index.js';
import { ConfigurationError } from '../runtime/config.js';
import type { RuntimeConfig } from '../runtime/config.js';
import { SafeLogger } from '../runtime/safe-logger.js';
import { ProblemFilter } from '../runtime/problem.filter.js';
import { boundedJson } from '../settings/management/body-parser.js';
import type { ProcessAuthorization } from '../infrastructure/admission/process-admission.js';
import type { DynamicModule } from '@nestjs/common';

/**
 * @param extraModules T-only modules to mount (the operator/test composition).
 *
 * This parameter is a GENERIC seam: this file is shared with the release artifact, so it
 * must not import a T-only subtree. The T bootstrap passes the cloud witness module through
 * here; the release build compiles this file unchanged and mounts nothing extra.
 */
export async function createApi(config: RuntimeConfig, logger: SafeLogger, database?: DatabaseConfig, webAuth?: WebAuthConfig, telegramAuth?: TelegramAuthConfig, admission?: ProcessAuthorization,
  extraModules: readonly DynamicModule[] = []) {
  // P05-01 §7: no runtime DB consumer may be constructed without the launch
  // admission; the application never composes it from environment variables here.
  if (database && !admission) { throw new ConfigurationError(['LAUNCH_PROOF_TOKEN']); }
  // Nest's public options contract uses a structural class with no methods.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  const app = await NestFactory.create(AppModule.register(database, webAuth, telegramAuth, admission, extraModules), {
    logger,
    abortOnError: false,
    bodyParser: false,
  });
  if (webAuth || telegramAuth) {
    app.use(boundedJson);
  }
  app.useGlobalFilters(new ProblemFilter(logger));
  const server = app.getHttpAdapter().getInstance() as { disable: (name: string) => void };
  server.disable('x-powered-by');
  try {
    await app.listen(config.port, config.host);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function createWorker(logger: SafeLogger, database?: DatabaseConfig, admission?: ProcessAuthorization,
  extraPorts: readonly OutboxNotificationPort[] = []) {
  // P05-01 §7: the worker's DB consumers exist only behind the launch admission.
  if (database && !admission) { throw new ConfigurationError(['LAUNCH_PROOF_TOKEN']); }
  const preliminaryKeys = admission?.admission.binding.profile === 'P07'
    ? loadPreliminaryKeyAvailability(process.env) : undefined;
  let notificationPorts: readonly OutboxNotificationPort[] = extraPorts;
  if (database) {
    const pushConfig = loadStaffWebPushConfig(process.env);
    const allowTestLoopback = process.env['NODE_ENV'] === 'test' && process.env['STAFF_WEB_PUSH_TEST_LOOPBACK'] === '1';
    const staffPort = createStaffNotificationPort({ pushConfig, allowTestLoopback });
    notificationPorts = [staffPort, ...extraPorts];
  }
  // Same structural Nest options contract as create() above.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  return NestFactory.createApplicationContext(WorkerModule.register(database, admission, preliminaryKeys, notificationPorts), { logger, abortOnError: false });
}
