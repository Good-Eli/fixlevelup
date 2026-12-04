/**
 * P07-04b · Client request card projection (`ReadClientCard`) and client command
 * boundary (`CancelRequest`, `ConfirmVisitSlot`, `ApproveQuote`, `SendClientMessage`,
 * `BindAdditionalRequestEndpoint` -> `NOT_READY` until P07-05 / P09B / P11A)
 * (docs/P07-04-CONTRACT.md §6.1–§6.6, Q04-6, Q04-7, Q04-14, Q04-17).
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  ClientChannel,
  ClientProjection,
  P07ChannelContext,
  P07VisitWindow,
} from '@fixlevelup/p03-contracts/p07';
import { readTimeline } from '../../requests/card/store.js';
import {
  computeCardCommandETag,
  openClientHandle,
  sealClientHandle,
} from '../../requests/crypto/client-handle.js';
import type { KeyringConfig } from '../../requests/crypto/keyring.js';
import { MANAGED_PAYLOAD_KEY_MARKER, openManagedPayload } from '../../requests/crypto/payload-cipher.js';
import type { PayloadCiphertext, PayloadKind } from '../../requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../../requests/crypto/payload-key-directory.js';
import { clientStatusOf } from '../../requests/history/status.js';
import { touchIdentityActivity } from '../../requests/intake/channel.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import type { HistoryAuditPort } from '../access/audit.js';
import { authorizeClientCommand, authorizeClientRead, peekReaderIdentity } from '../access/authorize.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

export interface ClientCardFilesPort {
  listVisibleFiles(
    client: PoolClient,
    input: {
      readonly requestId: string;
      readonly originConsentId: string | null;
    },
  ): Promise<readonly { readonly id: string; readonly mime: string; readonly bytes: number }[]>;
}

export interface ClientCardMessagesPort {
  listVisibleMessages(
    client: PoolClient,
    input: { readonly context: P07ChannelContext; readonly requestHandle: string },
  ): Promise<readonly { readonly id: string; readonly createdAt: string; readonly body: string }[]>;
}

export interface ClientCardPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
  readonly clientFiles?: ClientCardFilesPort;
  readonly clientMessages?: ClientCardMessagesPort;
}

export interface ClientCardResult {
  readonly projection: ClientProjection;
  readonly etag: string;
}

export const CLIENT_UNREADY_COMMANDS = new Set<string>([
  'CancelRequest',
  'ConfirmVisitSlot',
  'ApproveQuote',
  'SendClientMessage',
  'BindAdditionalRequestEndpoint',
  'CancelAppointment',
  'RequestStop',
  'CancelPaused',
  'CancelWaitingParts',
]);

async function readDecryptedCell(
  client: PoolClient,
  ports: Pick<ClientCardPorts, 'ring' | 'keySlots' | 'environment'>,
  requestId: string,
  cellId: string,
  kind: Extract<PayloadKind, 'CONTACT' | 'ADDRESS' | 'DETAILS'>,
): Promise<Record<string, unknown>> {
  const { rows: [cell] } = await client.query<PayloadCiphertext & { id: string; revision: number }>(`
    SELECT id, revision, nonce, ciphertext, auth_tag AS "authTag", aad_context AS "aadContext"
      FROM foundation.request_payload_cells
     WHERE id = $1::uuid AND request_id = $2::uuid AND kind = $3 AND key_id = $4`,
  [cellId, requestId, kind, MANAGED_PAYLOAD_KEY_MARKER]);
  if (!cell) { return deny('DEPENDENCY_UNAVAILABLE'); }

  const ref = {
    environment: ports.environment,
    requestId,
    cellId: cell.id,
    revision: cell.revision,
    kind,
  };
  const wrap = await ports.keySlots.read(ref).catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  let plaintext: Buffer | undefined;
  try {
    plaintext = openManagedPayload(ref, ports.ring, cell, wrap);
    const decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) as unknown;
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    return decoded as Record<string, unknown>;
  } catch {
    return deny('DEPENDENCY_UNAVAILABLE');
  } finally {
    plaintext?.fill(0);
  }
}

function formatClientAddressLine(cell: Record<string, unknown>): string | null {
  const parts: string[] = [];
  if (typeof cell['street'] === 'string' && cell['street'].length > 0) {
    parts.push(cell['street']);
  }
  if (typeof cell['building'] === 'string' && cell['building'].length > 0) {
    parts.push(cell['building']);
  }
  if (typeof cell['apartment'] === 'string' && cell['apartment'].length > 0) {
    parts.push(`кв. ${cell['apartment']}`);
  }
  if (typeof cell['entrance'] === 'string' && cell['entrance'].length > 0) {
    parts.push(`подъезд ${cell['entrance']}`);
  }
  if (typeof cell['floor'] === 'string' && cell['floor'].length > 0) {
    parts.push(`эт. ${cell['floor']}`);
  }
  // Never include internal `notes` in client projection.
  return parts.length > 0 ? parts.join(', ') : null;
}

export async function readClientCard(
  client: PoolClient,
  ports: ClientCardPorts,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
  },
): Promise<ClientCardResult> {
  await ports.gate.assertRuntimeReady(client);

  const readerHint = await peekReaderIdentity(client, input.context);
  const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
    `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
  );
  const dbNowMs = clockRow?.now_ms ?? Date.now();

  let opened;
  try {
    opened = openClientHandle(
      ports.ring,
      input.requestHandle,
      {
        readerIdentityId: readerHint.identityId,
        readerEndpointId: readerHint.endpointId,
        purpose: 'CARD_READ',
      },
      dbNowMs,
    );
  } catch (error) {
    if (error instanceof RequestFailure) { throw error; }
    return deny('NOT_FOUND');
  }

  const auth = await authorizeClientRead(client, ports.gate, {
    context: input.context,
    requestId: opened.requestId,
    mode: 'READ',
    requestLock: 'SHARE',
    expectedHandle: {
      readerIdentityId: readerHint.identityId,
      readerEndpointId: readerHint.endpointId,
      ownerIdentityId: opened.ownerIdentityId,
      accessEpoch: opened.accessEpoch,
    },
  });

  if (
    auth.reader.endpointId !== readerHint.endpointId
    || auth.reader.identityId !== readerHint.identityId
    || auth.ownerIdentityId !== opened.ownerIdentityId
    || auth.accessEpoch !== opened.accessEpoch
  ) {
    return deny('NOT_FOUND');
  }

  const isOwn = auth.accessBasisKind === 'OWN';
  const contactsVisible = isOwn || auth.settings.contactsVisible;
  const addressVisible = isOwn || auth.settings.addressVisible;
  const detailsFreeTextVisible = isOwn || (contactsVisible && addressVisible);
  const messagesVisible = isOwn || auth.settings.messagesVisible;
  const filesVisible = isOwn || auth.settings.filesVisible;

  const { rows: [reqRow] } = await client.query<{
    id: string;
    public_number: string;
    type: string;
    status: string;
    is_site: boolean;
    origin_created_event_id: string | null;
    city_id: string;
    current_appliance_revision_id: string | null;
    row_version: number;
    created_at_utc: string;
    updated_at_utc: string;
    origin_provider: 'TG' | 'VK' | 'MAX' | null;
    city_name: string | null;
    district_name: string | null;
    urgency: string | null;
    preferred_windows: unknown;
    coverage: string | null;
    category_title: string | null;
    model_title: string | null;
    contact_cell_id: string | null;
    address_cell_id: string | null;
    details_cell_id: string | null;
  }>(`
    SELECT r.id,
           r.public_number::text AS public_number,
           r.type,
           r.status,
           (
             EXISTS (SELECT 1 FROM foundation.request_session_submits rss WHERE rss.request_id = r.id)
             OR EXISTS (SELECT 1 FROM foundation.intake_preliminary_conversions ipc WHERE ipc.request_id = r.id)
           ) AS is_site,
           o.created_event_id AS origin_created_event_id,
           r.city_id,
           r.current_appliance_revision_id,
           r.row_version,
           to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc,
           to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_utc,
           o.provider AS origin_provider,
           cv.display_name AS city_name,
           d.name AS district_name,
           p.urgency,
           p.preferred_windows,
           ca.outcome AS coverage,
           catv.title AS category_title,
           modv.title AS model_title,
           cr.payload_cell_id AS contact_cell_id,
           ar.payload_cell_id AS address_cell_id,
           ap.payload_cell_id AS details_cell_id
      FROM foundation.requests r
      LEFT JOIN foundation.request_channel_origins o
        ON o.request_id = r.id
      LEFT JOIN foundation.service_cities sc
        ON sc.id = r.city_id
      LEFT JOIN foundation.service_city_versions cv
        ON cv.id = COALESCE(r.intake_city_version_id, sc.current_version_id)
      LEFT JOIN foundation.request_preference_revisions p
        ON p.request_id = r.id AND p.id = r.current_preference_revision_id
      LEFT JOIN foundation.request_coverage_assessments ca
        ON ca.request_id = r.id AND ca.id = r.current_assessment_id
      LEFT JOIN foundation.request_contact_revisions cr
        ON cr.request_id = r.id AND cr.id = r.current_contact_revision_id
      LEFT JOIN foundation.request_address_revisions ar
        ON ar.request_id = r.id AND ar.id = r.current_address_revision_id
      LEFT JOIN foundation.administrative_districts d
        ON d.id = ar.district_id AND d.city_id = r.city_id
      LEFT JOIN foundation.request_appliance_revisions ap
        ON ap.request_id = r.id AND ap.id = r.current_appliance_revision_id
      LEFT JOIN foundation.catalog_directory_versions catv
        ON catv.entry_id = ap.category_id AND catv.id = ap.category_version_id
      LEFT JOIN foundation.catalog_directory_versions modv
        ON modv.entry_id = ap.model_id AND modv.id = ap.model_version_id
     WHERE r.id = $1::uuid`,
  [auth.requestId]);
  if (!reqRow) { return deny('NOT_FOUND'); }

  const faultTitles = reqRow.current_appliance_revision_id === null
    ? []
    : (await client.query<{ title: string }>(`
        SELECT v.title
          FROM foundation.request_faults rf
          JOIN foundation.catalog_directory_versions v
            ON v.entry_id = rf.fault_id AND v.id = rf.fault_version_id
         WHERE rf.request_id = $1::uuid
           AND rf.appliance_revision_id = $2::uuid
         ORDER BY v.title ASC, rf.id ASC`,
      [auth.requestId, reqRow.current_appliance_revision_id]))
        .rows.map((row) => row.title).filter((title) => title.length > 0);

  const correlationId = randomUUID();
  const baseAuditDetails = {
    requestId: auth.requestId,
    ownerIdentityId: auth.ownerIdentityId,
    readerIdentityId: auth.reader.identityId,
    endpointId: auth.reader.endpointId,
    basis: auth.accessBasisKind,
    isOwnRequest: isOwn,
  };

  // Synchronous separate-connection PII read audits BEFORE reading/decrypting ciphertext (§6.4, Q04-17).
  const needContactAudit = (contactsVisible && reqRow.contact_cell_id !== null)
    || (!isOwn && detailsFreeTextVisible && reqRow.details_cell_id !== null);
  const needAddressAudit = (addressVisible && reqRow.address_cell_id !== null)
    || (!isOwn && detailsFreeTextVisible && reqRow.details_cell_id !== null);

  if (needContactAudit) {
    await ports.audit.record('P07_READ_CLIENT_CONTACT', correlationId, {
      ...baseAuditDetails,
      category: 'CONTACT',
    });
  }
  if (needAddressAudit) {
    await ports.audit.record('P07_READ_CLIENT_ADDRESS', correlationId, {
      ...baseAuditDetails,
      category: 'ADDRESS',
    });
  }
  const visibleFiles = filesVisible && ports.clientFiles
    ? await ports.clientFiles.listVisibleFiles(client, {
        requestId: auth.requestId,
        originConsentId: auth.originConsentId,
      })
    : null;

  if (visibleFiles !== null && visibleFiles.length > 0) {
    await ports.audit.record('P07_READ_CLIENT_FILE', correlationId, {
      ...baseAuditDetails,
      category: 'FILE',
    });
  }

  const visibleMessages = messagesVisible && ports.clientMessages
    ? await ports.clientMessages.listVisibleMessages(client, {
        context: input.context,
        requestHandle: input.requestHandle,
      })
    : null;

  let contact: ClientProjection['contact'] = null;
  if (contactsVisible && reqRow.contact_cell_id !== null) {
    const cell = await readDecryptedCell(client, ports, auth.requestId, reqRow.contact_cell_id, 'CONTACT');
    if (typeof cell['name'] === 'string' && typeof cell['phone'] === 'string') {
      contact = { name: cell['name'], phone: cell['phone'] };
    }
  }

  let addressLine: string | null = null;
  if (addressVisible && reqRow.address_cell_id !== null) {
    const cell = await readDecryptedCell(client, ports, auth.requestId, reqRow.address_cell_id, 'ADDRESS');
    addressLine = formatClientAddressLine(cell);
  }

  let detailsModelText: string | null = null;
  const problemParts: string[] = [...faultTitles];
  if (detailsFreeTextVisible && reqRow.details_cell_id !== null) {
    const cell = await readDecryptedCell(client, ports, auth.requestId, reqRow.details_cell_id, 'DETAILS');
    if (typeof cell['modelText'] === 'string' && cell['modelText'].length > 0) {
      detailsModelText = cell['modelText'];
    }
    if (typeof cell['description'] === 'string' && cell['description'].length > 0) {
      problemParts.push(cell['description']);
    }
    if (typeof cell['otherDescription'] === 'string' && cell['otherDescription'].length > 0) {
      problemParts.push(cell['otherDescription']);
    }
  }
  const problemDescription = problemParts.length > 0 ? problemParts.join('; ') : null;
  const equipmentModel = detailsFreeTextVisible
    ? (reqRow.model_title && detailsModelText
        ? `${reqRow.model_title} (${detailsModelText})`
        : (detailsModelText ?? reqRow.model_title ?? null))
    : (reqRow.model_title ?? null);

  const timelineResult = await readTimeline(
    client,
    { id: reqRow.id, row_version: reqRow.row_version } as never,
    true,
  );
  const timeline: ClientProjection['timeline'] = timelineResult.items.map((item) => ({
    version: item.version,
    command: item.command,
    actorKind: item.actorKind as 'F' | 'STAFF' | 'C',
    actorChannel: 'actorChannel' in item && item.actorChannel
      ? (item.actorChannel as 'TG' | 'VK' | 'MAX')
      : null,
    createdAt: item.createdAt,
  }));

  const channel: ClientChannel = reqRow.is_site
    ? 'SITE'
    : reqRow.origin_created_event_id !== null
      ? 'PHONE'
      : (reqRow.origin_provider ?? 'PHONE');

  const rawWindows = Array.isArray(reqRow.preferred_windows) ? reqRow.preferred_windows : [];
  const windows: P07VisitWindow[] = rawWindows
    .filter((w): w is { from: string; to: string } =>
      Boolean(w) && typeof w === 'object' && typeof (w as { from?: unknown }).from === 'string'
      && typeof (w as { to?: unknown }).to === 'string')
    .map((w) => ({ from: w.from, to: w.to }));

  const etag = computeCardCommandETag({
    compositionVersion: auth.compositionVersion,
    visibilityVersion: auth.visibilityVersion,
    requestRowVersion: reqRow.row_version,
  });

  const freshHandle = sealClientHandle(
    ports.ring,
    {
      requestId: auth.requestId,
      ownerIdentityId: auth.ownerIdentityId,
      accessEpoch: auth.accessEpoch,
    },
    {
      readerIdentityId: auth.reader.identityId,
      readerEndpointId: auth.reader.endpointId,
      purpose: 'CARD_READ',
    },
  );

  await touchIdentityActivity(client, auth.reader.identityId);

  const canManage = isOwn || (auth.accessBasisKind === 'GROUP' && auth.settings.manageAllowed);
  const allowedCommands: string[] = [];
  if (canManage && ports.clientFiles && reqRow.status !== 'CLOSED' && reqRow.status !== 'CANCELLED') {
    allowedCommands.push('UploadRequestFile', 'DetachRequestFile');
  }
  if (canManage && messagesVisible && ports.clientMessages) {
    allowedCommands.push('SendClientMessage');
  }

  const projection: ClientProjection = {
    requestHandle: freshHandle,
    publicNumber: reqRow.public_number,
    clientStatus: clientStatusOf(reqRow.status),
    createdAt: reqRow.created_at_utc,
    updatedAt: reqRow.updated_at_utc,
    type: reqRow.type,
    facts: {
      urgency: reqRow.urgency,
      coverage: reqRow.coverage,
    },
    equipment: {
      type: reqRow.category_title,
      model: equipmentModel,
    },
    problemDescription,
    desiredTime: {
      windows,
      urgency: reqRow.urgency,
    },
    channel,
    address: {
      city: reqRow.city_name,
      district: addressVisible ? reqRow.district_name : null,
      line: addressVisible ? addressLine : null,
    },
    contact,
    files: visibleFiles ? [...visibleFiles] : null,
    messages: visibleMessages
      ? visibleMessages.map((m) => ({ id: m.id, createdAt: m.createdAt, body: m.body }))
      : (messagesVisible ? [] : null),
    timeline,
    allowedCommands,
    compositionVersion: auth.compositionVersion,
    visibilityVersion: auth.visibilityVersion,
  };

  return { projection, etag };
}

const COMMAND_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function executeClientRequestCommand(
  client: PoolClient,
  ports: Pick<ClientCardPorts, 'ring' | 'gate' | 'clientFiles'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly command: string;
    readonly ifMatch: string | undefined;
    readonly idempotencyKey?: string;
  },
): Promise<never> {
  await ports.gate.assertRuntimeReady(client);

  const readerHint = await peekReaderIdentity(client, input.context);
  const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
    `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
  );
  const dbNowMs = clockRow?.now_ms ?? Date.now();

  let opened;
  try {
    opened = openClientHandle(
      ports.ring,
      input.requestHandle,
      {
        readerIdentityId: readerHint.identityId,
        readerEndpointId: readerHint.endpointId,
        purpose: 'CARD_READ',
      },
      dbNowMs,
    );
  } catch (error) {
    if (error instanceof RequestFailure) { throw error; }
    return deny('NOT_FOUND');
  }

  const auth = await authorizeClientCommand(client, ports.gate, {
    context: input.context,
    requestId: opened.requestId,
    mode: 'COMMAND',
    requestLock: 'SHARE',
    expectedHandle: {
      readerIdentityId: readerHint.identityId,
      readerEndpointId: readerHint.endpointId,
      ownerIdentityId: opened.ownerIdentityId,
      accessEpoch: opened.accessEpoch,
    },
  });

  if (
    auth.reader.endpointId !== readerHint.endpointId
    || auth.reader.identityId !== readerHint.identityId
    || auth.ownerIdentityId !== opened.ownerIdentityId
    || auth.accessEpoch !== opened.accessEpoch
  ) {
    return deny('NOT_FOUND');
  }

  if (input.ifMatch === undefined) {
    return deny('PRECONDITION_REQUIRED');
  }
  if (input.idempotencyKey === undefined || !COMMAND_UUID_PATTERN.test(input.idempotencyKey)) {
    return deny('INVALID_REQUEST');
  }
  const currentETag = computeCardCommandETag({
    compositionVersion: auth.compositionVersion,
    visibilityVersion: auth.visibilityVersion,
    requestRowVersion: auth.requestRowVersion,
  });
  if (input.ifMatch !== currentETag) {
    return deny('PRECONDITION_FAILED');
  }

  if (CLIENT_UNREADY_COMMANDS.has(input.command)
    || ((input.command === 'UploadRequestFile' || input.command === 'DetachRequestFile') && !ports.clientFiles)) {
    return deny('NOT_READY');
  }

  return deny('NOT_FOUND');
}
