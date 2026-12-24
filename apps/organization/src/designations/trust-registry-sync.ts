import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  TRUST_REGISTRY_CLIENT,
  TrustRegistryClient,
  TrustRegistryDidOfAnotherOrganisationError,
  TrustRegistryEntry,
  TrustRegistryEntryStatus,
  TrustRegistryRefusedError,
  TrustRegistryUnavailableError
} from '@credebl/trust-registry';
import {
  Listing,
  ListingBusyError,
  ListingCaller,
  ListingEndingStartedError,
  ListingRecordedConcurrentlyError,
  LockedListing,
  TrustRegistryListings
} from './trust-registry-listings';

/**
 * The organisation an entry is for. The name and credential types are what a create sends; an update sends the name
 * and CURRENT, and leaves the entry's credential entries as they are (FLOW-ORG-02 step 4a, §12 item 8).
 */
export interface ListingSubject {
  orgId: string;
  orgName: string;
  publishingDid: string;
  credentialTypes: string[];
}

/**
 * What a caller's listing came to. Each caller maps it to its own error path: FLOW-ORG-02 `E17`–`E21`, FLOW-ACC-01
 * `E8`, `E9` and `E16`.
 */
export type ListOutcome =
  | { outcome: 'CONFIRMED'; listingId: string; entryId: number | null }
  /** The registry could not be reached, or another call is writing this listing. Try again. */
  | { outcome: 'RETRY'; reason: string }
  /**
   * Not retried; NDI is alerted. DID_OF_ANOTHER_ORGANISATION: the registry holds the DID as another entry's identifier.
   * REFUSED: any other refusal. NOT_TRUSTED: `validate` did not answer true for the DID.
   */
  | { outcome: 'REFUSED'; cause: 'DID_OF_ANOTHER_ORGANISATION' | 'REFUSED' | 'NOT_TRUSTED'; reason: string }
  /** The DID's previous listing is still being ended (held: an NDI Platform Admin must act). The caller waits. */
  | { outcome: 'ENDING_OUTSTANDING'; held: boolean; reason: string };

export type EndOutcome =
  | { outcome: 'ENDED' }
  /** Another claim on the listing is open, so the entry is left as it is (§5.2, FLOW-ORG-02 AC-25). */
  | { outcome: 'KEPT' }
  /** The caller held no open claim, or the listing has no ending outstanding. */
  | { outcome: 'NOTHING_TO_END' }
  | { outcome: 'RETRY'; reason: string }
  /** Not retried until an NDI Platform Admin retries it, or closes it once resolved with NDI core. */
  | { outcome: 'HELD'; reason: string };

/** NDI is alerted when a write or an ending fails for the third time in a row. */
export const ALERT_AFTER_ATTEMPTS = 3;

/** Stable event names, so the log can be searched and alerted on. */
export const TRUST_REGISTRY_ALERTS = {
  WRITE_FAILING: 'TRUST_REGISTRY_WRITE_FAILING',
  WRITE_REFUSED: 'TRUST_REGISTRY_WRITE_REFUSED',
  NOT_TRUSTED: 'TRUST_REGISTRY_NOT_TRUSTED',
  ENDING_FAILING: 'TRUST_REGISTRY_ENDING_FAILING',
  ENDING_HELD: 'TRUST_REGISTRY_ENDING_HELD'
} as const;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * EW-FLOW4-SD §7.2 and §7.3 (D30): the one writer of NDI Trust Registry entries for ngotag organisations. It lists an
 * organisation's DID for a caller (a designation or an accreditation), confirms it the way the citizen wallet reads
 * it, and ends the entry when the last caller relying on it lets go, from what it recorded before its first write.
 *
 * Each method makes one attempt. What was recorded lets a repeat resume where the last one stopped, so a retry never
 * writes twice and never overwrites what was recorded (FLOW-ORG-02 `AC-22`).
 */
@Injectable()
export class TrustRegistrySync {
  private readonly logger = new Logger(TrustRegistrySync.name);

  constructor(
    private readonly listings: TrustRegistryListings,
    @Inject(TRUST_REGISTRY_CLIENT) private readonly registry: TrustRegistryClient
  ) {}

  /**
   * §7.3 Listing: the caller claims the DID's open listing, or a new one is recorded with the caller's claim before
   * its first write; the entry is created or updated if it is not confirmed yet; and the listing is confirmed through
   * `validate`. `actorId` is recorded as who made the change.
   */
  async list(caller: ListingCaller, subject: ListingSubject, actorId: string): Promise<ListOutcome> {
    const did = subject.publishingDid?.trim();
    if (!did) {
      throw new RangeError('A Trust Registry listing needs the DID to list');
    }
    const claimed = await this.claimFor(caller, { ...subject, publishingDid: did }, actorId);
    if ('outcome' in claimed) {
      return claimed;
    }
    let listing = claimed;
    if (!listing.confirmedAt) {
      let written: ListOutcome | null;
      try {
        written = await this.listings.withLock(listing.id, actorId, (locked) => this.write(locked, subject));
      } catch (error) {
        if (error instanceof ListingBusyError) {
          return { outcome: 'RETRY', reason: error.message };
        }
        throw error;
      }
      if (written) {
        return written;
      }
      listing = (await this.listings.get(listing.id)) ?? listing;
    }
    return this.confirm(listing, actorId);
  }

  /**
   * §7.3 Releasing, for a caller that did not reach ACTIVE (FLOW-ORG-02 `E20`): the claim is released, and if no other
   * claim on the listing is open, the entry is ended from what was recorded, one attempt. A *Stop*, or withdrawing a
   * record that reached ACTIVE, releases nothing (§5.2): the caller does not call this.
   */
  async release(caller: ListingCaller, actorId: string | null): Promise<EndOutcome> {
    const released = await this.listings.release(caller, 'NOT_ACTIVATED', actorId);
    if (!released) {
      return { outcome: 'NOTHING_TO_END' };
    }
    if (!released.endingStarted) {
      return { outcome: 'KEPT' };
    }
    return this.end(released.listing.id, actorId);
  }

  /**
   * §7.3 Delist: every claim on the listing is released and the entry set to TERMINATED, whatever was recorded. The
   * calling service first checks that no claim belongs to a record that still relies on the entry (§5.2).
   */
  async delist(listingId: string, actorId: string): Promise<EndOutcome> {
    await this.listings.delist(listingId, actorId);
    return this.end(listingId, actorId);
  }

  /** One attempt at a listing's outstanding ending. The resume worker calls this for each outstanding ending. */
  async end(listingId: string, actorId: string | null = null): Promise<EndOutcome> {
    try {
      return await this.listings.withLock(listingId, actorId, (locked) => this.endLocked(locked));
    } catch (error) {
      if (error instanceof ListingBusyError) {
        return { outcome: 'RETRY', reason: error.message };
      }
      throw error;
    }
  }

  /**
   * An NDI Platform Admin retries a held ending once its cause is fixed. The caller checks that `adminId` is an NDI
   * Platform Admin; the component never retries a held ending by itself.
   */
  async retryHeldEnding(listingId: string, adminId: string): Promise<EndOutcome> {
    if (!(await this.listings.clearHold(listingId, adminId))) {
      return { outcome: 'NOTHING_TO_END' };
    }
    return this.end(listingId, adminId);
  }

  /**
   * An NDI Platform Admin closes a held ending once the entry is resolved with NDI core, saying why. The caller checks
   * that `adminId` is an NDI Platform Admin.
   */
  async closeHeldEnding(listingId: string, adminId: string, reason: string): Promise<boolean> {
    const why = reason?.trim();
    if (!why) {
      throw new RangeError('Closing a held ending needs a reason');
    }
    return this.listings.closeHeld(listingId, adminId, why);
  }

  /** The endings the resume worker retries: outstanding and not held, oldest first. */
  outstandingEndings(limit = 50): Promise<string[]> {
    return this.listings.outstandingEndings(limit);
  }

  /** The caller's listing, claimed or newly recorded; or why it cannot be listed now. */
  private async claimFor(
    caller: ListingCaller,
    subject: ListingSubject,
    actorId: string,
    again = true
  ): Promise<Listing | ListOutcome> {
    const own = await this.listings.claimedBy(caller);
    if (own) {
      return own;
    }
    const open = await this.listings.openFor(subject.publishingDid);
    try {
      if (open) {
        if (open.endAction) {
          return this.endingOutstanding(open);
        }
        if (open.orgId !== subject.orgId) {
          // The platform binds a DID to one organisation (org_dids), so this means the platform's own data disagree.
          return { outcome: 'REFUSED', cause: 'REFUSED', reason: 'The DID is listed for another organisation here.' };
        }
        await this.listings.claim(open.id, caller, actorId);
        return open;
      }
      // FLOW-ORG-02 step 4a: an entry whose publicDid is the DID is this organisation's, and is updated.
      let entry: TrustRegistryEntry | null;
      try {
        entry = await this.registry.findEntry(subject.publishingDid);
      } catch (error) {
        return this.writeFailed(null, error, null);
      }
      return await this.listings.recordWithClaim(
        {
          orgId: subject.orgId,
          publishingDid: subject.publishingDid,
          action: entry ? 'UPDATE' : 'CREATE',
          entryId: entry?.id ?? null,
          priorName: entry?.orgName ?? null,
          priorStatus: entry?.status ?? null
        },
        caller,
        actorId
      );
    } catch (error) {
      if (again && (error instanceof ListingRecordedConcurrentlyError || error instanceof ListingEndingStartedError)) {
        // Another call recorded the listing or started its ending first: read again, once.
        return this.claimFor(caller, subject, actorId, false);
      }
      throw error;
    }
  }

  /** The create or update, holding the listing's lock. Null once the entry is written. */
  private async write(locked: LockedListing, subject: ListingSubject): Promise<ListOutcome | null> {
    const { listing } = locked;
    if (listing.confirmedAt) {
      return null;
    }
    try {
      if ('CREATE' === listing.action) {
        if (null === listing.entryId) {
          // AC-22: after a create that timed out, the entry may still have been written. It is the one we created.
          const landed = await this.registry.findEntry(listing.publishingDid);
          const entry =
            landed ??
            (await this.registry.createEntry({
              orgName: subject.orgName,
              publicDid: listing.publishingDid,
              credentialTypes: subject.credentialTypes
            }));
          await locked.setEntryId(entry.id);
        }
      } else {
        if (null === listing.entryId) {
          throw new RangeError('An update listing has no entry id');
        }
        await this.registry.updateEntry(listing.entryId, { orgName: subject.orgName, status: 'CURRENT' });
      }
      return null;
    } catch (error) {
      return this.writeFailed(locked, error, listing.id);
    }
  }

  /** §7.2: the listing is confirmed the way the citizen wallet reads it; `false` is not retried. */
  private async confirm(listing: Listing, actorId: string): Promise<ListOutcome> {
    let trusted: boolean;
    try {
      trusted = true === (await this.registry.currentStatus([listing.publishingDid]))[listing.publishingDid];
    } catch (error) {
      const attempts = await this.listings.recordFailure(listing.id, reasonOf(error), actorId);
      return this.classifyWriteFailure(error, listing.id, attempts);
    }
    if (!trusted) {
      const reason = 'The Trust Registry does not answer CURRENT for the DID.';
      await this.listings.recordFailure(listing.id, reason, actorId);
      this.alert(TRUST_REGISTRY_ALERTS.NOT_TRUSTED, listing.id, reason);
      return { outcome: 'REFUSED', cause: 'NOT_TRUSTED', reason };
    }
    if (!listing.confirmedAt) {
      await this.listings.confirm(listing.id, actorId);
    }
    return { outcome: 'CONFIRMED', listingId: listing.id, entryId: listing.entryId };
  }

  /** One attempt at the ending, holding the listing's lock. */
  private async endLocked(locked: LockedListing): Promise<EndOutcome> {
    const { listing } = locked;
    if (!listing.endAction || listing.endedAt) {
      return { outcome: 'NOTHING_TO_END' };
    }
    if (listing.heldAt) {
      return { outcome: 'HELD', reason: listing.lastError ?? 'The ending is held for an NDI Platform Admin.' };
    }
    try {
      if ('UNDO' === listing.endAction && 'UPDATE' === listing.action) {
        // Dev's review of docs #33: if NDI core has ended or removed the entry since we updated it, putting back its
        // prior status could make the DID trusted again. Hold it for NDI instead.
        const current = await this.registry.findEntry(listing.publishingDid);
        if (!current || current.id !== listing.entryId || 'CURRENT' !== current.status) {
          return this.hold(
            locked,
            'The entry changed in the Trust Registry since it was updated, so it is not put back.'
          );
        }
        await this.registry.updateEntry(listing.entryId, {
          ...(listing.priorName ? { orgName: listing.priorName } : {}),
          status: listing.priorStatus as TrustRegistryEntryStatus
        });
      } else {
        // TERMINATE, or the undo of a CREATE: the entry is set to TERMINATED.
        let { entryId } = listing;
        if (null === entryId) {
          const landed = await this.registry.findEntry(listing.publishingDid);
          if (!landed) {
            // The create never landed, so there is nothing to end.
            await locked.markEnded();
            return { outcome: 'ENDED' };
          }
          entryId = landed.id;
          await locked.setEntryId(entryId);
        }
        await this.registry.updateEntry(entryId, { status: 'TERMINATED' });
      }
      await locked.markEnded();
      return { outcome: 'ENDED' };
    } catch (error) {
      if (
        error instanceof TrustRegistryUnavailableError ||
        !(error instanceof TrustRegistryRefusedError || error instanceof RangeError)
      ) {
        const attempts = await locked.recordFailure(reasonOf(error));
        if (ALERT_AFTER_ATTEMPTS === attempts) {
          this.alert(TRUST_REGISTRY_ALERTS.ENDING_FAILING, listing.id, reasonOf(error), attempts);
        }
        return { outcome: 'RETRY', reason: reasonOf(error) };
      }
      // Any other 4xx, or a token still refused after renewal: a retry would be refused again.
      return this.hold(locked, reasonOf(error));
    }
  }

  private async hold(locked: LockedListing, reason: string): Promise<EndOutcome> {
    const attempts = await locked.hold(reason);
    this.alert(TRUST_REGISTRY_ALERTS.ENDING_HELD, locked.listing.id, reason, attempts);
    return { outcome: 'HELD', reason };
  }

  private async writeFailed(
    locked: LockedListing | null,
    error: unknown,
    listingId: string | null
  ): Promise<ListOutcome> {
    const attempts = locked ? await locked.recordFailure(reasonOf(error)) : 0;
    return this.classifyWriteFailure(error, listingId, attempts);
  }

  /** §7.2 Failures: unreachable or a server error is retried, alerting on the third; any other refusal is not. */
  private classifyWriteFailure(error: unknown, listingId: string | null, attempts: number): ListOutcome {
    const reason = reasonOf(error);
    if (error instanceof TrustRegistryDidOfAnotherOrganisationError) {
      this.alert(TRUST_REGISTRY_ALERTS.WRITE_REFUSED, listingId, reason, attempts);
      return { outcome: 'REFUSED', cause: 'DID_OF_ANOTHER_ORGANISATION', reason };
    }
    if (error instanceof TrustRegistryRefusedError || error instanceof RangeError) {
      this.alert(TRUST_REGISTRY_ALERTS.WRITE_REFUSED, listingId, reason, attempts);
      return { outcome: 'REFUSED', cause: 'REFUSED', reason };
    }
    if (ALERT_AFTER_ATTEMPTS === attempts) {
      this.alert(TRUST_REGISTRY_ALERTS.WRITE_FAILING, listingId, reason, attempts);
    }
    return { outcome: 'RETRY', reason };
  }

  private endingOutstanding(listing: Listing): ListOutcome {
    const held = Boolean(listing.heldAt);
    return {
      outcome: 'ENDING_OUTSTANDING',
      held,
      reason: held
        ? 'The previous Trust Registry listing for this DID is held for an NDI Platform Admin.'
        : 'The previous Trust Registry listing for this DID is still being ended.'
    };
  }

  /** The listing's id and the registry's answer only: no DID, name or token. */
  private alert(event: string, listingId: string | null, reason: string, attempts?: number): void {
    this.logger.error(
      `[alert] ${event} listing=${listingId ?? 'none'}${undefined === attempts ? '' : ` attempts=${attempts}`}: ${reason}`
    );
  }
}
