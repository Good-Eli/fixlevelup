import { ConsoleLogger } from '@nestjs/common';
import type { LoggerService } from '@nestjs/common';
import type { ProcessRole } from './config.js';

export type TechnicalEvent =
  | 'started' | 'heartbeat' | 'shutdown_started' | 'shutdown_completed'
  | 'shutdown_failed' | 'shutdown_timeout' | 'startup_failed' | 'request_failed'
  | 'outbox_unavailable' | 'outbox_lease_lost' | 'intake_maintenance_unavailable'
  | 'notification_maintenance_unavailable' | 'admission_missing' | 'admission_denied'
  // P07-STORE: the closed vocabulary of the off-site cloud witness. No key, no URL, no
  // bucket name and no S3 SDK detail ever reaches a log line.
  | 'cloud_witness_unavailable' | 'cloud_witness_integrity_violation'
  | 'cloud_witness_profile_switched' | 'cloud_witness_probe_failed'
  // P07-ADAPTER-CORE §1.4/§3 п.5: the closed channel-adapter vocabulary. Payloads, raw
  // platform updates, tokens, file paths, initData, peer ids and personal data never appear.
  | 'channel_webhook_rejected' | 'channel_inbox_accepted' | 'channel_inbox_failed'
  | 'channel_outbound_blocked' | 'channel_living_card_failed' | 'channel_file_download_failed';

export class SafeLogger implements LoggerService {
  private readonly output: ConsoleLogger;

  constructor(private readonly role: ProcessRole) {
    this.output = new ConsoleLogger({ json: true, colors: false, timestamp: false, logLevels: ['log'] });
  }

  event(event: TechnicalEvent): void {
    this.output.log({ event, role: this.role });
  }

  // Arbitrary Nest/dependency messages can contain configuration or payloads.
  // Only the fixed technical event schema above is emitted at this stage.
  log(): void { /* framework message suppressed */ }
  error(): void { /* arbitrary errors/stacks suppressed */ }
  warn(): void { /* arbitrary warnings suppressed */ }
  debug(): void { /* arbitrary debug messages suppressed */ }
  verbose(): void { /* arbitrary verbose messages suppressed */ }
  fatal(): void { /* arbitrary fatal messages suppressed */ }
}
