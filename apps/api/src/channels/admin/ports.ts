import type { PoolClient } from 'pg';
import type { P05ChannelSelection } from '@fixlevelup/p03-contracts/p05';
// P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`): the offer port contract and the shared
// `RequestFailure` live in the R-safe `common/` layer — this module never imports
// `src/requests/*`, so the administrative contour stays release-composable.
import type { OfferBasis, RequestOffers } from '../../common/request-offers.js';
import { deny } from '../../common/request-failure.js';
import { evaluateReadiness } from './readiness.js';
import type { ChannelEnvironment, ChannelProvider } from './types.js';

/**
 * Working `RequestOffers` and `ChannelLinkPorts.readiness` / `peekChoiceConnection` over the
 * catalog 040 and `evaluateReadiness` (docs/P07-06-CONTRACT.md §4.6, DAG §4.4).
 *
 * `validateNewOffer` and `readiness` never take node (1) `channel_offer_catalog_current` or
 * node (2) `p07_connection_lock_key`: they lock (5) and then (6) with two SEPARATE
 * statements so the order never depends on a join plan. `peekChoiceConnection` takes no
 * lock at all — it only reads immutable catalog rows.
 */
export interface SavedChoiceInput {
  readonly provider: ChannelProvider;
  readonly catalogVersionId: string;
  readonly optionVersionId: string;
  readonly readinessBasisId: string;
}

export interface ChannelOfferPorts {
  readonly requestOffers: RequestOffers;
  readonly readiness: (client: PoolClient, input: SavedChoiceInput) => Promise<{ readonly connectionId: string } | undefined>;
  readonly peekChoiceConnection: (client: PoolClient, input: SavedChoiceInput) => Promise<{ readonly connectionId: string } | undefined>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EntryRow { option_version_id: string; provider: ChannelProvider; offer_enabled: boolean; connection_id: string | null }

/** The immutable catalog entry `(catalogVersionId, optionVersionId)` with its FINALIZED option version. */
async function catalogEntry(client: Pick<PoolClient, 'query'>, catalogId: string, optionVersionId: string,
  provider: string): Promise<EntryRow | undefined> {
  if (!UUID.test(catalogId) || !UUID.test(optionVersionId)) { return undefined; }
  return (await client.query<EntryRow>(`SELECT e.option_version_id, e.provider, v.offer_enabled, v.connection_id
    FROM foundation.channel_offer_catalog_entries e
    JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id AND v.provider = e.provider
    WHERE e.catalog_id = $1 AND e.option_version_id = $2 AND e.provider = $3
      AND v.lifecycle = 'FINALIZED' AND v.purpose_bundle = 'REQUEST_CONFIRMATION'`, [catalogId, optionVersionId, provider])).rows[0];
}

/** (5) FOR SHARE, then (6) FOR SHARE — two sequential statements. */
async function lockConnectionRows(client: PoolClient, connectionId: string): Promise<boolean> {
  const connection = await client.query(`SELECT id, provider, environment, state FROM foundation.channel_connections
    WHERE id = $1 FOR SHARE`, [connectionId]);
  if (connection.rowCount !== 1) { return false; }
  const controls = await client.query(`SELECT current_revision, maintenance FROM foundation.channel_connection_controls
    WHERE connection_id = $1 FOR SHARE`, [connectionId]);
  return controls.rowCount === 1;
}

export function createChannelOfferPorts(config: { readonly environment: ChannelEnvironment }): ChannelOfferPorts {
  const requestOffers: RequestOffers = {
    async lock(client: PoolClient): Promise<void> {
      // Node (1) of the DAG, taken by submitForm BEFORE legal_documents FOR UPDATE.
      await client.query('SELECT catalog_id FROM foundation.channel_offer_catalog_current WHERE singleton FOR SHARE');
    },
    async validateNewOffer(client: PoolClient, choice: P05ChannelSelection): Promise<OfferBasis> {
      const current = (await client.query<{ catalog_id: string }>(
        'SELECT catalog_id FROM foundation.channel_offer_catalog_current WHERE singleton')).rows[0];
      if (!current || current.catalog_id !== choice.catalogVersionId.toLowerCase()) { return deny('CHANNEL_OPTIONS_CHANGED'); }
      if ((choice.purpose as string) !== 'REQUEST_CONFIRMATION') { return deny('CHANNEL_OPTIONS_CHANGED'); }
      const entry = await catalogEntry(client, current.catalog_id, choice.optionVersionId, choice.provider);
      if (!entry) { return deny('CHANNEL_OPTIONS_CHANGED'); }
      if (!entry.offer_enabled) { return deny('CHANNEL_OFFER_DISABLED'); }
      if (entry.connection_id === null || !await lockConnectionRows(client, entry.connection_id)) { return deny('CHANNEL_NOT_READY'); }
      const verdict = await evaluateReadiness(client, { connectionId: entry.connection_id }, config.environment);
      if (!verdict.ready || verdict.validUntil === null) { return deny('CHANNEL_NOT_READY'); }
      return Object.freeze({ provider: choice.provider, catalogVersionId: choice.catalogVersionId,
        optionVersionId: choice.optionVersionId, purpose: 'REQUEST_CONFIRMATION' as const,
        basisId: entry.option_version_id, validUntil: verdict.validUntil });
    },
  };

  const savedEntry = async (client: Pick<PoolClient, 'query'>, input: SavedChoiceInput): Promise<EntryRow | undefined> => {
    const entry = await catalogEntry(client, input.catalogVersionId, input.optionVersionId, input.provider);
    if (!entry || !entry.offer_enabled || entry.connection_id === null
      || entry.option_version_id !== input.readinessBasisId.toLowerCase()) { return undefined; }
    return entry;
  };

  return Object.freeze({
    requestOffers,
    // A-off does not break a started link: the SAVED catalog version need not be current.
    async readiness(client: PoolClient, input: SavedChoiceInput) {
      const entry = await savedEntry(client, input);
      if (!entry?.connection_id || !await lockConnectionRows(client, entry.connection_id)) { return undefined; }
      const verdict = await evaluateReadiness(client, { connectionId: entry.connection_id }, config.environment);
      return verdict.ready ? Object.freeze({ connectionId: entry.connection_id }) : undefined;
    },
    async peekChoiceConnection(client: PoolClient, input: SavedChoiceInput) {
      const entry = await savedEntry(client, input);
      return entry?.connection_id ? Object.freeze({ connectionId: entry.connection_id }) : undefined;
    },
  });
}
