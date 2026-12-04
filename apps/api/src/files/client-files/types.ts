/**
 * P07-04c · Shared types and ports for client files & pre-submit intake drafts
 * (docs/P07-04C-CONTRACT.md §4–§11).
 */
import type { KeyringConfig } from '../../requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../../requests/crypto/payload-key-directory.js';
import type { ActivityPolicyPort, OwnershipBasisPort } from '../../requests/identity/continuation.js';
import type { HistoryAuditPort } from '../../history/access/audit.js';
import type { RevocationJournalPort } from '../../history/revocation/port.js';
import type { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';

export interface ClientFilePolicyLimits {
  readonly maxOwnerBytes: number;
  readonly maxOwnerFiles: number;
  readonly maxFileBytes: number;
  readonly maxIdentityConcurrentStreams: number;
  readonly maxPublicationConcurrentStreams: number;
  readonly draftTtlSeconds: number;
  readonly intentTtlSeconds: number;
}

export const DEFAULT_CLIENT_FILE_LIMITS: ClientFilePolicyLimits = Object.freeze({
  maxOwnerBytes: 50 * 1024 * 1024,
  maxOwnerFiles: 25,
  maxFileBytes: 10 * 1024 * 1024,
  maxIdentityConcurrentStreams: 4,
  maxPublicationConcurrentStreams: 8,
  draftTtlSeconds: 24 * 3600,
  intentTtlSeconds: 24 * 3600,
});

export interface ClientFileStoragePort {
  putObject(bucket: string, key: string, bytes: Buffer): Promise<void>;
  getObject(bucket: string, key: string): Promise<Buffer>;
  deleteObject(bucket: string, key: string): Promise<void>;
  objectExists(bucket: string, key: string): Promise<boolean>;
}

export interface ClientFileLedgerHead {
  readonly confirmedGeneration: number;
  readonly headSeq: number;
  readonly headHash: string;
  readonly attestedAfterRestore: boolean;
}

export interface ClientFileLedgerPort {
  currentHead(): Promise<ClientFileLedgerHead>;
  appendDeletionEvent(input: {
    readonly eventId: string;
    readonly intentId: string;
    readonly items: readonly { readonly attemptKind: 'RAW' | 'SANITIZED'; readonly attemptId: string; readonly objectKey: string }[];
  }): Promise<{ readonly seq: number; readonly hash: string }>;
  verifyLineage(): Promise<{ readonly continuous: boolean; readonly headSeq: number; readonly headHash: string }>;
  readDeletionEvents(upToSeq: number): Promise<readonly {
    readonly seq: number;
    readonly hash: string;
    readonly eventId: string;
    readonly intentId: string;
  }[]>;
}

export interface ClientFileSanitizedOutput {
  readonly mime: 'image/jpeg' | 'image/png' | 'image/webp';
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
}

export interface ClientFileSanitizerPort {
  sanitize(declaredMime: string, rawBytes: Buffer): Promise<
    | { readonly kind: 'SANITIZED'; readonly output: ClientFileSanitizedOutput }
    | { readonly kind: 'REJECTED'; readonly reason: string }
  >;
}

export interface ClientFilesServicePorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
  readonly journal: RevocationJournalPort;
  readonly activityPolicy: ActivityPolicyPort;
  readonly ownership?: OwnershipBasisPort;
  readonly storage: ClientFileStoragePort;
  readonly ledger: ClientFileLedgerPort;
  readonly sanitizer: ClientFileSanitizerPort;
  readonly quarantineBucket: string;
  readonly sanitizedBucket: string;
  readonly limits?: Partial<ClientFilePolicyLimits>;
  readonly runtimeEpoch?: () => Promise<number> | number;
  readonly fStorageReader?: (bucket: string, key: string) => Promise<Buffer>;
}

export function resolveClientFileLimits(
  partial?: Partial<ClientFilePolicyLimits>,
): ClientFilePolicyLimits {
  return {
    maxOwnerBytes: partial?.maxOwnerBytes ?? DEFAULT_CLIENT_FILE_LIMITS.maxOwnerBytes,
    maxOwnerFiles: partial?.maxOwnerFiles ?? DEFAULT_CLIENT_FILE_LIMITS.maxOwnerFiles,
    maxFileBytes: partial?.maxFileBytes ?? DEFAULT_CLIENT_FILE_LIMITS.maxFileBytes,
    maxIdentityConcurrentStreams:
      partial?.maxIdentityConcurrentStreams ?? DEFAULT_CLIENT_FILE_LIMITS.maxIdentityConcurrentStreams,
    maxPublicationConcurrentStreams:
      partial?.maxPublicationConcurrentStreams ?? DEFAULT_CLIENT_FILE_LIMITS.maxPublicationConcurrentStreams,
    draftTtlSeconds: partial?.draftTtlSeconds ?? DEFAULT_CLIENT_FILE_LIMITS.draftTtlSeconds,
    intentTtlSeconds: partial?.intentTtlSeconds ?? DEFAULT_CLIENT_FILE_LIMITS.intentTtlSeconds,
  };
}
