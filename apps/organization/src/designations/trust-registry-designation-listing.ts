import { Injectable } from '@nestjs/common';
import { ActivationObservation } from './activation-checks';
import { ListingResult, TrustRegistryListing, UndoResult } from './activation-orchestrator';
import { DesignationsService } from './designations.service';
import { ListingCaller } from './trust-registry-listings';
import { ListOutcome, TrustRegistrySync } from './trust-registry-sync';

/** FLOW-ORG-02's codes for what the sync component refused, and why. */
const REFUSAL_CODES = {
  DID_OF_ANOTHER_ORGANISATION: 'E18',
  REFUSED: 'E19',
  NOT_TRUSTED: 'E21'
} as const;

const designationCaller = (designationId: string): ListingCaller => ({ kind: 'DESIGNATION', id: designationId });

/**
 * FLOW-ORG-02 step 4a and `E20`, through the sync component (EW-FLOW4-SD §7.2, §7.3, `D30`): the designation claims its
 * primary DID's listing, and releases the claim when it does not reach ACTIVE. Each call is one attempt; what the
 * component recorded lets the next submit resume it.
 */
@Injectable()
export class TrustRegistryDesignationListing implements TrustRegistryListing {
  constructor(
    private readonly sync: TrustRegistrySync,
    private readonly designations: DesignationsService
  ) {}

  /**
   * Step 4a: the organisation's name, the primary DID read at step 3, and each distinct credential type in scope, once
   * (`AC-24`). `actorId` is who submitted the activation.
   */
  async list(designationId: string, observation: ActivationObservation, actorId: string): Promise<ListingResult> {
    const orgName = observation.organisationName?.trim();
    if (!orgName) {
      throw new RangeError('The organisation has no name to list in the Trust Registry');
    }
    const { scope } = await this.designations.get(designationId);
    const listed = await this.sync.list(
      designationCaller(designationId),
      {
        orgId: observation.orgId,
        orgName,
        publishingDid: observation.publishingDid,
        credentialTypes: [...new Set(scope.map((item) => item.credentialType))]
      },
      actorId
    );
    return this.asListingResult(listed);
  }

  /**
   * `E20`: the designation's claim is released. Ended, kept for another claim (`AC-25`), or nothing left to end all
   * mean the designation no longer relies on the entry. An ending still outstanding, or held for an NDI Platform
   * Admin, is reported as not yet undone.
   */
  async undo(designationId: string, actorId: string): Promise<UndoResult> {
    const ended = await this.sync.release(designationCaller(designationId), actorId);
    if ('RETRY' === ended.outcome || 'HELD' === ended.outcome) {
      return { result: 'RETRY', reason: ended.reason };
    }
    return { result: 'UNDONE' };
  }

  private asListingResult(listed: ListOutcome): ListingResult {
    switch (listed.outcome) {
      case 'CONFIRMED':
        return null === listed.entryId
          ? { result: 'RETRY', reason: 'The listing is confirmed, but its entry id is not known yet.' }
          : { result: 'CONFIRMED', entryId: listed.entryId };
      case 'REFUSED':
        return { result: 'REFUSED', code: REFUSAL_CODES[listed.cause], reason: listed.reason };
      case 'ENDING_OUTSTANDING':
        // E19 when an earlier ending on the DID's listing is held; E17, retried, while it is still being retried.
        return listed.held
          ? { result: 'REFUSED', code: 'E19', reason: listed.reason }
          : { result: 'RETRY', reason: listed.reason };
      default:
        return { result: 'RETRY', reason: listed.reason };
    }
  }
}
