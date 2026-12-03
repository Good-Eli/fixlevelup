import type { PoolClient } from 'pg';
import type { P05ChannelProvider, P05CoverageOutcome, P05Urgency } from '@fixlevelup/p03-contracts/p05';
import { REGISTRY } from '../workflow/registry.js';
import type { DispatchBranch } from '../workflow/registry.js';
import type { RequestRow } from '../intake/store.js';
import { deny } from '../intake/errors.js';

const unavailable = Object.freeze({ appointments:'not_ready', quotes:'not_ready', reports:'not_ready', payments:'not_ready', messages:'not_ready',
  attachments:'not_ready', comments:'not_ready', contactDetails:'not_ready' } as const);

export async function readCard(client: PoolClient, row: RequestRow, hasChannelRequests = false) {
  const provider = hasChannelRequests ? 'coalesce(choice.provider,origin.provider)' : 'choice.provider';
  const { rows: [facts] } = await client.query<{
    createdAt: string; branch: DispatchBranch | null; provider: P05ChannelProvider | null;
    originProvider: P05ChannelProvider | null;
    source: string | null; category: string | null; district: string | null;
    urgency: P05Urgency | null; coverage: P05CoverageOutcome | null;
  }>(`
    SELECT to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
      preference.contact_mode AS branch, ${provider} AS provider, preference.urgency,
      ${hasChannelRequests ? 'origin.provider' : 'NULL::text'} AS "originProvider",
      source.label AS source, category.title AS category, district.name AS district, assessment.outcome AS coverage
    FROM foundation.requests q
    LEFT JOIN foundation.request_preference_revisions preference
      ON preference.request_id=q.id AND preference.id=q.current_preference_revision_id
    LEFT JOIN foundation.request_channel_choices choice ON choice.request_id=q.id
    ${hasChannelRequests ? 'LEFT JOIN foundation.request_channel_origins origin ON origin.request_id=q.id' : ''}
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
  return {
    id:row.id, publicNumber:row.public_number, type:row.type, status:row.status, version:row.row_version,
    createdAt:facts.createdAt, branch:facts.branch, contactMode:facts.branch === 'MESSENGER' ? 'CHANNEL' as const : facts.branch,
    provider:facts.branch === 'MESSENGER' ? facts.provider : null,
    ...(hasChannelRequests ? { channel: facts.originProvider === null ? null : { provider: facts.originProvider } } : {}),
    facts:{source:facts.source,category:facts.category,district:facts.district,urgency:facts.urgency,coverage:facts.coverage},
    unavailable,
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
    if (actorKind === 'C' && command === 'CreateRepair' && version === 1
      && (actorChannel === 'TG' || actorChannel === 'VK' || actorChannel === 'MAX')) {
      return { ...event, actorKind, actorChannel };
    }
    return deny('NOT_READY');
  }) };
}
