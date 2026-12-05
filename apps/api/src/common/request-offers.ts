/**
 * P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`) · the request-offer basis contract.
 *
 * `OfferBasis` and `RequestOffers` are the contract between the request intake (which
 * validates an offer during `submitForm`) and the administrative channel contour (which
 * implements the port). They live in the R-safe `common/` layer so `src/channels/admin/ports.ts`
 * never imports the release-prohibited `src/requests` subtree; `src/requests/intake/basis.ts`
 * re-exports them unchanged.
 */
import type { PoolClient } from 'pg';
import type { P05ChannelSelection } from '@fixlevelup/p03-contracts/p05';

export interface OfferBasis {
  readonly provider: P05ChannelSelection['provider'];
  readonly catalogVersionId: string;
  readonly optionVersionId: string;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly basisId: string;
  readonly validUntil: Date;
}

/** Only composition T supplies this port. Writers and this read share the
 * source's transaction fence, acquired separately from the authoritative read. */
export interface RequestOffers {
  lock(client: PoolClient): Promise<void>;
  validateNewOffer(client: PoolClient, choice: P05ChannelSelection): Promise<OfferBasis>;
}
