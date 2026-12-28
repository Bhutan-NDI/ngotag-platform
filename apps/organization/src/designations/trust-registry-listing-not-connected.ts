import { Injectable } from '@nestjs/common';
import { ListingResult, TrustRegistryListing, UndoResult } from './activation-orchestrator';

/** Stands in for step 4a until it is wired to the sync component: it writes nothing, so nothing can activate. */
@Injectable()
export class TrustRegistryListingNotConnected implements TrustRegistryListing {
  list(): Promise<ListingResult> {
    return Promise.resolve({ result: 'RETRY', reason: 'The Trust Registry listing is not connected yet.' });
  }

  undo(): Promise<UndoResult> {
    return Promise.resolve({ result: 'UNDONE' });
  }
}
