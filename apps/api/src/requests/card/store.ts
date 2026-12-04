import type { PoolClient } from 'pg';
import type { P05ChannelProvider, P05CoverageOutcome, P05Urgency } from '@fixlevelup/p03-contracts/p05';
import { REGISTRY } from '../workflow/registry.js';
import type { DispatchBranch } from '../workflow/registry.js';
import type { RequestRow } from '../intake/store.js';
import { deny } from '../intake/errors.js';
import type { CrmContractVersion } from '../registry/store.js';
import {
  listUndeliveredNotifications,
  readStaffUndeliveredNotifications,
  toStaffUndeliveredNotificationItem,
  type StaffUndeliveredNotificationItem,
  type UndeliveredNotificationItem,
} from './notifications.js';

export {
  listUndeliveredNotifications,
  readStaffUndeliveredNotifications,
  toStaffUndeliveredNotificationItem,
  type StaffUndeliveredNotificationItem,
  type UndeliveredNotificationItem,
};

const unavailable = Object.freeze({ appointments:'not_ready', quotes:'not_ready', reports:'not_ready', payments:'not_ready', messages:'not_ready',
  attachments:'not_ready', comments:'not_ready', contactDetails:'not_ready' } as const);

type CallPolicy = 'DO_NOT_CALL' | 'UNSPECIFIED';
type BindingState = 'ACTIVE' | 'INACTIVE';
type ConsentState = 'GIVEN' | 'REVOKED';
type ContactAttestation = 'MANAGER_ENTERED_UNVERIFIED' | 'MANAGER_CONFIRMED_CALLBACK' | 'CLIENT_CONFIRMED';

export async function readCard(
  client: PoolClient,
  row: RequestRow,
  hasChannelRequests = false,
  options?: { readonly includeUndeliveredNotifications?: boolean; readonly contractVersion?: CrmContractVersion },
) {
  const isP07 = options?.contractVersion === 'p07-v1';
  const queryP07 = isP07 && hasChannelRequests;
  const provider = hasChannelRequests ? 'coalesce(choice.provider,origin.provider)' : 'choice.provider';
  const { rows: [facts] } = await client.query<{
    createdAt: string; branch: DispatchBranch | null; provider: P05ChannelProvider | null;
    originProvider: P05ChannelProvider | null;
    source: string | null; category: string | null; district: string | null;
    urgency: P05Urgency | null; coverage: P05CoverageOutcome | null;
    proofMethod?: string | null; proofAt?: string | null;
    bindingState?: BindingState | null; consentState?: ConsentState | null;
    callPolicy?: CallPolicy | null;
    activeInvitationId?: string | null; contactAttestation?: ContactAttestation | null;
  }>(`
    SELECT to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
      preference.contact_mode AS branch, ${provider} AS provider, preference.urgency,
      ${hasChannelRequests ? 'origin.provider' : 'NULL::text'} AS "originProvider",
      source.label AS source, category.title AS category, district.name AS district, assessment.outcome AS coverage
      ${queryP07 ? `, proof.method AS "proofMethod",
      to_char(proof.issued_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "proofAt",
      CASE WHEN origin.request_id IS NULL THEN NULL
        WHEN EXISTS (
          SELECT 1 FROM foundation.endpoint_bindings b
          JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id
          WHERE b.endpoint_id = origin.endpoint_id AND b.identity_id = origin.identity_id
            AND b.state = 'ACTIVE' AND e.state = 'ACTIVE'
        ) THEN 'ACTIVE' ELSE 'INACTIVE' END AS "bindingState",
      CASE WHEN origin.request_id IS NULL THEN NULL
        WHEN NOT EXISTS (
          SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = origin.consent_id
        ) THEN 'GIVEN' ELSE 'REVOKED' END AS "consentState",
      call_policy.mode AS "callPolicy",
      (SELECT id FROM foundation.request_phone_link_challenges
        WHERE request_id = q.id AND contact_revision_id = q.current_contact_revision_id
          AND state = 'ISSUED' AND expires_at > clock_timestamp()
        LIMIT 1) AS "activeInvitationId",
      attestation.state AS "contactAttestation"` : ''}
    FROM foundation.requests q
    LEFT JOIN foundation.request_preference_revisions preference
      ON preference.request_id=q.id AND preference.id=q.current_preference_revision_id
    LEFT JOIN foundation.request_channel_choices choice ON choice.request_id=q.id
    ${hasChannelRequests ? 'LEFT JOIN foundation.request_channel_origins origin ON origin.request_id=q.id' : ''}
    ${queryP07 ? `LEFT JOIN foundation.channel_proofs proof ON proof.id=origin.proof_id
    LEFT JOIN foundation.request_call_policies call_policy ON call_policy.request_id=q.id
    LEFT JOIN LATERAL (
      SELECT state FROM foundation.request_contact_attestations
      WHERE request_id = q.id AND contact_revision_id = q.current_contact_revision_id
      ORDER BY CASE state
        WHEN 'CLIENT_CONFIRMED' THEN 1
        WHEN 'MANAGER_CONFIRMED_CALLBACK' THEN 2
        WHEN 'MANAGER_ENTERED_UNVERIFIED' THEN 3
        ELSE 4 END ASC, occurred_at DESC
      LIMIT 1
    ) attestation ON q.current_contact_revision_id IS NOT NULL` : ''}
    LEFT JOIN foundation.request_intake_provenance provenance ON provenance.request_id=q.id
    LEFT JOIN foundation.reference_entry_versions source
      ON source.entry_id=provenance.source_entry_id AND source.id=provenance.source_version_id
    LEFT JOIN foundation.request_appliance_revisions appliance
      ON appliance.request_id=q.id AND appliance.id=q.current_appliance_revision_id
    LEFT JOIN foundation.catalog_directory_versions category
      ON category.entry_id=appliance.category_id AND category.id=appliance.category_version_id
    LEFT JOIN foundation.request_address_revisions address
      ON address.request_id=q.id AND address.id=q.current_address_revision_id
    LEFT JOIN foundation.administrative_districts district
      ON district.id=address.district_id AND district.city_id=q.city_id
    LEFT JOIN foundation.request_coverage_assessments assessment
      ON assessment.request_id=q.id AND assessment.id=q.current_assessment_id
    WHERE q.id=$1 AND q.row_version=$2`, [row.id,row.row_version]);
  if (!facts) { return deny('NOT_READY'); }
  const undeliveredNotifications = hasChannelRequests && options?.includeUndeliveredNotifications
    ? (await listUndeliveredNotifications(client, row.id)).map(toStaffUndeliveredNotificationItem)
    : undefined;
  const p07Fields = isP07 ? (hasChannelRequests ? {
    channel: facts.originProvider === null ? null : {
      provider: facts.originProvider,
      proofMethod: facts.proofMethod ?? '',
      proofAt: facts.proofAt ?? '',
      bindingState: facts.bindingState ?? 'INACTIVE',
      consentState: facts.consentState ?? 'REVOKED',
    },
    callPolicy: facts.callPolicy ?? null,
    contactRevisionId: row.current_contact_revision_id ?? null,
    phoneLink: facts.branch !== 'PHONE' || row.current_contact_revision_id === null ? null : {
      activeInvitationId: facts.activeInvitationId ?? null,
      contactAttestation: facts.contactAttestation ?? null,
    },
  } : {
    channel: null,
    callPolicy: null,
    contactRevisionId: null,
    phoneLink: null,
  }) : (hasChannelRequests ? { channel: facts.originProvider === null ? null : { provider: facts.originProvider } } : {});
  return {
    id:row.id, publicNumber:row.public_number, type:row.type, status:row.status, version:row.row_version,
    createdAt:facts.createdAt, branch:facts.branch, contactMode:facts.branch === 'MESSENGER' ? 'CHANNEL' as const : facts.branch,
    provider:facts.branch === 'MESSENGER' ? facts.provider : null,
    ...p07Fields,
    facts:{source:facts.source,category:facts.category,district:facts.district,urgency:facts.urgency,coverage:facts.coverage},
    unavailable: queryP07 ? { ...unavailable, messages: 'available' as const } : unavailable,
    ...(undeliveredNotifications === undefined ? {} : { undeliveredNotifications }),
  };
}

interface TimelineEventRow {
  readonly version: number;
  readonly command: string;
  readonly actorKind: string;
  readonly createdAt: string;
  readonly actorChannel: string | null;
}

const timelineCommands = new Set<string>(REGISTRY.filter(spec => spec.decision === 'EXECUTABLE').map(spec => spec.command));

/** Last 100 committed events, newest first by immutable resulting version. */
export async function readTimeline(client: PoolClient, row: RequestRow, hasChannelRequests = false) {
  const { rows } = await client.query<TimelineEventRow>(`SELECT e.resulting_version AS version,e.command,e.actor_type AS "actorKind",
      to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
      ${hasChannelRequests ? 'connection.provider' : 'NULL::text'} AS "actorChannel"
    FROM foundation.request_events AS e
    ${hasChannelRequests ? `LEFT JOIN foundation.channel_endpoints AS endpoint ON e.actor_type='C' AND endpoint.id=e.actor_channel_endpoint_id
    LEFT JOIN foundation.channel_connections AS connection ON connection.id=endpoint.connection_id` : ''}
    WHERE e.request_id=$1 AND e.resulting_version <= $2
    ORDER BY e.resulting_version DESC LIMIT 100`, [row.id,row.row_version]);
  return { items: rows.map(({ version, command, actorKind, createdAt, actorChannel }) => {
    if (!timelineCommands.has(command)) { return deny('NOT_READY'); }
    const event = { version, command, createdAt };
    if (actorKind === 'F' || actorKind === 'STAFF') { return { ...event, actorKind }; }
    if (
      actorKind === 'C'
      && (actorChannel === 'TG' || actorChannel === 'VK' || actorChannel === 'MAX')
      && (
        (command === 'CreateRepair' && version === 1)
        || (command === 'BindPhoneRequestEndpoint' && version > 1)
      )
    ) {
      return { ...event, actorKind, actorChannel };
    }
    return deny('NOT_READY');
  }) };
}
