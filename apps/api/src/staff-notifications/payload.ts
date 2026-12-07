export type StaffNotificationEventType =
  | 'NEW_ASSIGNMENT'
  | 'ASSIGNMENT_REASSIGNED'
  | 'VISIT_CONFIRMED'
  | 'QUOTE_DECISION'
  | 'PRELIMINARY_CALL_QUEUE'
  | 'REFERRAL_PAYOUT_TASK'
  | 'SYSTEM_TEST';

export const STAFF_NOTIFICATION_EVENT_TYPES: ReadonlySet<string> = new Set<StaffNotificationEventType>([
  'NEW_ASSIGNMENT',
  'ASSIGNMENT_REASSIGNED',
  'VISIT_CONFIRMED',
  'QUOTE_DECISION',
  'PRELIMINARY_CALL_QUEUE',
  'REFERRAL_PAYOUT_TASK',
  'SYSTEM_TEST',
]);

export interface StaffPushPayloadV1 {
  readonly schemaVersion: 1;
  readonly eventType: StaffNotificationEventType;
  /** Anonymized short ref or entity UUID, strictly without PII. */
  readonly entityRef: string;
  /** Strictly relative PWA route. */
  readonly targetPath: string;
  /** UTC ISO-8601 timestamp. */
  readonly issuedAt: string;
}

export interface StaffNotificationDispatchPayload {
  readonly recipientStaffId: string;
  readonly eventType: StaffNotificationEventType;
  readonly entityRef: string;
  readonly targetPath: string;
  readonly mirrorToMessenger: boolean;
}

export class StaffPushPolicyError extends Error {
  readonly code = 'PUSH_PAYLOAD_POLICY_VIOLATION' as const;

  constructor(message = 'PUSH_PAYLOAD_POLICY_VIOLATION') {
    super(message);
    this.name = 'StaffPushPolicyError';
  }
}

const PUSH_PAYLOAD_KEYS: readonly (keyof StaffPushPayloadV1)[] = Object.freeze([
  'schemaVersion',
  'eventType',
  'entityRef',
  'targetPath',
  'issuedAt',
]);

export const ENTITY_REF_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const TARGET_PATH_RE = /^\/(staff|crm)\/[a-zA-Z0-9/_-]{0,120}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/**
 * Enforces the closed 5-key zero-PII schema (`StaffPushPayloadV1`, 152-FZ).
 * Rejects any missing, malformed, or extra key with `StaffPushPolicyError` (`PUSH_PAYLOAD_POLICY_VIOLATION`).
 */
export function assertZeroPiiPushPayload(payload: unknown): asserts payload is StaffPushPayloadV1 {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  const obj = payload as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== PUSH_PAYLOAD_KEYS.length) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  for (const key of PUSH_PAYLOAD_KEYS) {
    if (!Object.hasOwn(obj, key)) {
      throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
    }
  }
  if (obj['schemaVersion'] !== 1) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  const eventType = obj['eventType'];
  if (typeof eventType !== 'string' || !STAFF_NOTIFICATION_EVENT_TYPES.has(eventType)) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  const entityRef = obj['entityRef'];
  if (typeof entityRef !== 'string' || !ENTITY_REF_RE.test(entityRef)) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  const targetPath = obj['targetPath'];
  if (typeof targetPath !== 'string' || !TARGET_PATH_RE.test(targetPath)) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  const issuedAt = obj['issuedAt'];
  if (typeof issuedAt !== 'string' || !ISO_UTC_RE.test(issuedAt) || !Number.isFinite(Date.parse(issuedAt))) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
}
