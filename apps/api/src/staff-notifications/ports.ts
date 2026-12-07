import type { PoolClient } from 'pg';
import type { StaffPushPayloadV1 } from './payload.js';

export const ALERT_CHANNEL_BINDING_PORT = Symbol('ALERT_CHANNEL_BINDING_PORT');
export const STAFF_PUSH_CONFIG = Symbol('STAFF_PUSH_CONFIG');
export const STAFF_PUSH_SENDER = Symbol('STAFF_PUSH_SENDER');

export type StaffAlertProvider = 'MAX' | 'VK';

export interface AlertChannelBindingPort {
  isProviderAvailable(provider: StaffAlertProvider): boolean;
  getBotDeepLink(provider: StaffAlertProvider): string | null;
}

export interface StaffMirrorSendResult {
  readonly status: 'SENT' | 'RETRYABLE_FAIL' | 'PERMANENT_FAIL' | 'SKIPPED_INACTIVE';
  readonly httpStatus?: number | null;
  readonly errorCode?: string | null;
  readonly disableLink?: boolean;
}

export interface StaffMirrorSenderPort {
  sendMirror(
    client: PoolClient,
    params: {
      readonly provider: StaffAlertProvider;
      readonly connectionId: string;
      readonly externalSubject: string;
      readonly payload: StaffPushPayloadV1;
    },
  ): Promise<StaffMirrorSendResult>;
}
