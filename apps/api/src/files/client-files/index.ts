/**
 * P07-04c · Barrel exports & HTTP port factory for client files & intake drafts.
 */
import type { Pool } from 'pg';
import type { ClientFilesHttpPort } from '../../history/http/client-routes.js';
import {
  admitClientFileRead,
  authorizeClientFileMetadata,
  claimClientFileRead,
  drainPriorEpochClientGrants,
  fenceClientFileGrantsForConsent,
  listVisibleClientFilesForCard,
  releaseClientFileReadClaim,
  releaseClientFileReadClaimForClient,
  revokeClientProcessingConsent,
} from './access.js';
import { detachClientRequestFile } from './detach.js';
import { cancelClientIntakeDraft, expireStaleIntakeDrafts, openClientIntakeDraft } from './draft.js';
import { createClientFileIntent, processAndPublishClientFile, uploadClientFileAttempt } from './lifecycle.js';
import { runClientFileRetentionPass } from './retention.js';
import type { ClientFilesServicePorts } from './types.js';

export * from './types.js';
export * from './draft.js';
export * from './lifecycle.js';
export * from './access.js';
export * from './detach.js';
export * from './retention.js';

export function createClientFilesHttpPort(
  pool: Pick<Pool, 'connect'>,
  ports: ClientFilesServicePorts,
): ClientFilesHttpPort {
  return {
    listVisibleFiles: (client, input) => listVisibleClientFilesForCard(client, input),
    openIntakeDraft: (input) =>
      openClientIntakeDraft(pool, ports, {
        context: input.context,
        proof: input.proof,
        documentVersionId: input.documentVersionId,
        evidenceRef: input.evidenceRef,
        idempotencyKey: input.idempotencyKey,
      }),
    cancelIntakeDraft: (input) => cancelClientIntakeDraft(pool, ports, input),
    createFileIntent: (input) =>
      createClientFileIntent(pool, ports, {
        context: input.context,
        ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
        ...(input.targetRequestHandle !== undefined ? { targetRequestHandle: input.targetRequestHandle } : {}),
        declaredMime: input.declaredMime,
        declaredBytes: input.declaredBytes,
        ...(input.consentId !== undefined ? { consentId: input.consentId } : {}),
        ...(input.documentVersionId !== undefined ? { documentVersionId: input.documentVersionId } : {}),
        ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef } : {}),
        idempotencyKey: input.idempotencyKey,
      }),
    uploadFileAttempt: (input) => uploadClientFileAttempt(pool, ports, input),
    readFileMetadata: (input) => authorizeClientFileMetadata(pool, ports, input),
    claimFileRead: (input) => claimClientFileRead(pool, ports, input),
    streamFileContent: (input) => admitClientFileRead(pool, ports, input),
    releaseFileReadClaim: (input) => ('context' in input
      ? releaseClientFileReadClaimForClient(pool, ports, input)
      : releaseClientFileReadClaim(pool, input)),
    detachFile: (input) => detachClientRequestFile(pool, ports, input),
    revokeProcessingConsent: (input) => revokeClientProcessingConsent(pool, ports, input),
  };
}

export const P07_04C_OPERATIONS = {
  openClientIntakeDraft,
  cancelClientIntakeDraft,
  expireStaleIntakeDrafts,
  createClientFileIntent,
  uploadClientFileAttempt,
  processAndPublishClientFile,
  authorizeClientFileMetadata,
  claimClientFileRead,
  admitClientFileRead,
  releaseClientFileReadClaim,
  drainPriorEpochClientGrants,
  fenceClientFileGrantsForConsent,
  revokeClientProcessingConsent,
  detachClientRequestFile,
  runClientFileRetentionPass,
} as const;
