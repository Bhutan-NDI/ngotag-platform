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
  /** The caller has never claimed, or the listing has no ending outstanding: it has ended, or none has started. */
  | { outcome: 'NOTHING_TO_END' }
  | { outcome: 'RETRY'; reason: string }
  /** Not retried until an NDI Platform Admin retries it, or closes it once resolved with NDI core. */
  | { outcome: 'HELD'; reason: string };

/** NDI is alerted when a write or an ending fails for the third time in a row. */
export const ALERT_AFTER_ATTEMPTS = 3;

/**
 * A create that timed out can still land in the registry a little later. An ending that finds no entry for such a
 * listing closes it only once this long has passed since the ending started: twelve times the client's 10 s timeout.
 */
export const CREATE_SETTLE_MS = 2 * 60_000;

/** Callers whose first lookups have failed, counted in this service only: there is no listing yet to count them on. */
const LOOKUP_FAILURES_KEPT = 10_000;

/** Stable event names, so the log can be searched and alerted on. */
export const TRUST_REGISTRY_ALERTS = {
  WRITE_FAILING: 'TRUST_REGISTRY_WRITE_FAILING',
  WRITE_REFUSED: 'TRUST_REGISTRY_WRITE_REFUSED',
  NOT_TRUSTED: 'TRUST_REGISTRY_NOT_TRUSTED',
  ENDING_FAILING: 'TRUST_REGISTRY_ENDING_FAILING',
  ENDING_HELD: 'TRUST_REGISTRY_ENDING_HELD'
} as const;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const callerKey = (caller: ListingCaller): string => `${caller.kind}:${caller.id}`;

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
  private readonly lookupFailures = new Map<string, number>();
  /** The time now, in ms; a test moves it on. */
  private clock: () => number = () => Date.now();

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
    const listed = { ...subject, publishingDid: did };
    const claimed = await this.claimFor(caller, listed, actorId);
    if ('outcome' in claimed) {
      return claimed;
    }
    try {
      return await this.listings.withLock(claimed.id, actorId, (locked) =>
        this.writeAndConfirm(locked, caller, listed)
      );
    } catch (error) {
      if (error instanceof ListingBusyError) {
        return { outcome: 'RETRY', reason: error.message };
      }
      throw error;
    }
  }

  /**
   * §7.3 Releasing, for a caller that did not reach ACTIVE (FLOW-ORG-02 `E20`): the claim is released, and if no other
   * claim on the listing is open, the entry is ended from what was recorded, one attempt. A *Stop*, or withdrawing a
   * record that reached ACTIVE, releases nothing (§5.2): the caller does not call this.
   *
   * A repeat, once the claim is released, answers for the listing it was on (Tashi's review of #217): another attempt
   * at an ending still outstanding, HELD while it is held, KEPT while another claim is open, and NOTHING_TO_END only
   * once it has ended.
   */
  async release(caller: ListingCaller, actorId: string | null): Promise<EndOutcome> {
    const released = await this.listings.release(caller, 'NOT_ACTIVATED', actorId);
    if (!released) {
      const last = await this.listings.lastReleasedBy(caller);
      if (!last || last.endedAt) {
        return { outcome: 'NOTHING_TO_END' };
      }
      return last.endAction ? this.end(last.id, actorId) : { outcome: 'KEPT' };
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
    if (own && own.publishingDid === subject.publishingDid) {
      return own;
    }
    if (own) {
      // Dev's review of #217: the primary DID changed after an attempt that did not reach ACTIVE. The old DID's claim is
      // released, and its entry ended if nothing else relies on it, before the new DID is listed. An ending that does
      // not finish now stays outstanding for the resume worker, or held for an NDI Platform Admin.
      await this.release(caller, actorId);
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
        return this.classifyWriteFailure(error, `listing=none caller=${callerKey(caller)}`, this.lookupFailed(caller));
      }
      this.lookupFailures.delete(callerKey(caller));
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

  /**
   * The write, if the entry is not written yet, and the confirmation, holding the listing's lock. Dev's review of #217:
   * a delist, or the caller's own release, may have finished since the claim was read, so neither is answered for a
   * claim that is no longer open.
   */
  private async writeAndConfirm(
    locked: LockedListing,
    caller: ListingCaller,
    subject: ListingSubject
  ): Promise<ListOutcome> {
    const { listing } = locked;
    if (!(await locked.claimOpen(caller))) {
      return listing.endAction
        ? this.endingOutstanding(listing)
        : { outcome: 'RETRY', reason: 'The claim on this listing was released meanwhile.' };
    }
    let { entryId } = listing;
    if (!listing.confirmedAt) {
      const written = await this.write(locked, subject);
      if ('outcome' in written) {
        return written;
      }
      ({ entryId } = written);
    } else if (null === entryId) {
      const found = await this.lookUpUnrecorded(locked);
      if ('outcome' in found) {
        return found;
      }
      ({ entryId } = found);
    }
    return this.confirm(locked, entryId);
  }

  /**
   * A listing confirmed with no recorded id found an entry it does not take as ours (`write`). Kinzang's review of #217:
   * each later caller still needs the entry's id, so it is looked up again and answered, but not recorded, so an
   * ending still holds rather than terminating it.
   */
  private async lookUpUnrecorded(locked: LockedListing): Promise<ListOutcome | { entryId: number | null }> {
    try {
      const entry = await this.registry.findEntry(locked.listing.publishingDid);
      return { entryId: entry?.id ?? null };
    } catch (error) {
      const attempts = await locked.recordFailure(reasonOf(error));
      return this.classifyWriteFailure(error, `listing=${locked.listing.id}`, attempts);
    }
  }

  /** The create or update; answers the entry's id once it is written. */
  private async write(locked: LockedListing, subject: ListingSubject): Promise<ListOutcome | { entryId: number }> {
    const { listing } = locked;
    try {
      if ('CREATE' === listing.action) {
        if (null !== listing.entryId) {
          return { entryId: listing.entryId };
        }
        // AC-22: after a create that went unanswered, the entry may still have been written, so one found is ours. After
        // a create that was refused or never sent, an entry found is someone else's: its id is not recorded, so an
        // ending holds rather than terminating it (Dev's review of #217).
        const landed = await this.registry.findEntry(listing.publishingDid);
        const entry = landed ?? (await this.create(locked, subject));
        if (!landed || listing.createUnansweredAt) {
          await locked.setEntryId(entry.id);
        }
        return { entryId: entry.id };
      }
      if (null === listing.entryId) {
        throw new RangeError('An update listing has no entry id');
      }
      await this.registry.updateEntry(listing.entryId, { orgName: subject.orgName, status: 'CURRENT' });
      return { entryId: listing.entryId };
    } catch (error) {
      const attempts = await locked.recordFailure(reasonOf(error));
      return this.classifyWriteFailure(error, `listing=${listing.id}`, attempts);
    }
  }

  /**
   * The create. One the client says may have landed (it went out, and no readable answer came back) is recorded, once,
   * in the same transaction as the failure: an ending then counts an entry it finds for the DID as ours (docs #33).
   * A refusal, a 429, a failed login or a request never sent cannot have landed, so they are not (Dev, docs #33).
   */
  private async create(locked: LockedListing, subject: ListingSubject): Promise<TrustRegistryEntry> {
    try {
      return await this.registry.createEntry({
        orgName: subject.orgName,
        publicDid: locked.listing.publishingDid,
        credentialTypes: subject.credentialTypes
      });
    } catch (error) {
      if (error instanceof TrustRegistryUnavailableError && error.writeMayHaveLanded) {
        await locked.createUnanswered();
      }
      throw error;
    }
  }

  /**
   * §7.2: the listing is confirmed the way the citizen wallet reads it; `false` is not retried. A confirmation resets
   * the attempts, so the next run of failures alerts NDI on its own third.
   */
  private async confirm(locked: LockedListing, entryId: number | null): Promise<ListOutcome> {
    const { listing } = locked;
    let trusted: boolean;
    try {
      trusted = await this.stillTrusted(listing.publishingDid);
    } catch (error) {
      const attempts = await locked.recordFailure(reasonOf(error));
      return this.classifyWriteFailure(error, `listing=${listing.id}`, attempts);
    }
    if (!trusted) {
      const reason = 'The Trust Registry does not answer CURRENT for the DID.';
      const attempts = await locked.recordFailure(reason);
      this.alert(TRUST_REGISTRY_ALERTS.NOT_TRUSTED, `listing=${listing.id}`, reason, attempts);
      return { outcome: 'REFUSED', cause: 'NOT_TRUSTED', reason };
    }
    await locked.confirmed();
    return { outcome: 'CONFIRMED', listingId: listing.id, entryId };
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
        // Dev's reviews of docs #33 and #217: if NDI core has ended or removed the entry since we updated it, putting
        // back CURRENT would make the DID trusted again, so that undo is held for NDI. Putting back TERMINATED trusts no
        // one, so an entry found TERMINATED then is expected: our update may never have landed, or the undo did.
        const current = await this.registry.findEntry(listing.publishingDid);
        const changed = 'CURRENT' === listing.priorStatus && 'CURRENT' !== current?.status;
        if (!current || current.id !== listing.entryId || changed) {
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
        // TERMINATE, or the undo of a CREATE: the entry is set to TERMINATED. §7.3 (docs #33): it is looked up first,
        // and one already TERMINATED, or gone, counts as ended with no write.
        const found = await this.registry.findEntry(listing.publishingDid);
        if (null === listing.entryId) {
          if (found && !listing.createUnansweredAt) {
            // Dev's review of docs #33: no create went unanswered, so an entry found for the DID may be another
            // organisation's, or ours from a create whose answer was lost with the database. NDI decides which.
            return this.hold(locked, 'An entry is found for the DID, but no create of this listing went unanswered.');
          }
          if (!found) {
            // Dev's review of #217: a create that timed out can land a little later. A write in progress holds the
            // ending back, so the listing is closed only once a lookup this long after the ending started is empty.
            const startedAt = await locked.endingStartedAt();
            if (startedAt && this.clock() - startedAt.getTime() < CREATE_SETTLE_MS) {
              return {
                outcome: 'RETRY',
                reason: 'A create that timed out may still land, so it is looked up again later.'
              };
            }
            // A create that went unanswered may have landed and had its publicDid changed by NDI core since, which
            // leaves the DID trusted, so that is held. With none unanswered, the DID is trusted through another entry.
            if (listing.createUnansweredAt && (await this.stillTrusted(listing.publishingDid))) {
              return this.hold(
                locked,
                'No entry is found for the DID, but a create went unanswered and it still validates.'
              );
            }
            await locked.markEnded();
            return { outcome: 'ENDED' };
          }
          await locked.setEntryId(found.id);
        } else if (!found) {
          // Dev's review of #217: an entry no longer found counts as ended only once the DID no longer validates.
          // Otherwise the ending is held for an NDI Platform Admin.
          if (await this.stillTrusted(listing.publishingDid)) {
            return this.hold(locked, 'The entry is no longer found for the DID, but the DID still validates.');
          }
          await locked.markEnded();
          return { outcome: 'ENDED' };
        } else if (found.id !== listing.entryId) {
          // Another entry made since for the DID by NDI core is not ours to end.
          await locked.markEnded();
          return { outcome: 'ENDED' };
        }
        // An entry already TERMINATED is written only while its DID still validates.
        if ('TERMINATED' !== found.status || (await this.stillTrusted(listing.publishingDid))) {
          await this.registry.updateEntry(found.id, { status: 'TERMINATED' });
        }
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
          this.alert(TRUST_REGISTRY_ALERTS.ENDING_FAILING, `listing=${listing.id}`, reasonOf(error), attempts);
        }
        return { outcome: 'RETRY', reason: reasonOf(error) };
      }
      // Any other 4xx, or a token still refused after renewal: a retry would be refused again.
      return this.hold(locked, reasonOf(error));
    }
  }

  /** Whether `validate` still answers true for the DID, as the citizen wallet reads it. */
  private async stillTrusted(did: string): Promise<boolean> {
    return true === (await this.registry.currentStatus([did]))[did];
  }

  private async hold(locked: LockedListing, reason: string): Promise<EndOutcome> {
    const attempts = await locked.hold(reason);
    this.alert(TRUST_REGISTRY_ALERTS.ENDING_HELD, `listing=${locked.listing.id}`, reason, attempts);
    return { outcome: 'HELD', reason };
  }

  /**
   * A first lookup that failed, before any listing exists to count it on (Dev's review of #217): counted per caller in
   * this service, so a registry that is down from the start still alerts NDI on the caller's third try. A restart
   * starts the count again. Answers the failures so far.
   */
  private lookupFailed(caller: ListingCaller): number {
    const key = callerKey(caller);
    const failures = (this.lookupFailures.get(key) ?? 0) + 1;
    this.lookupFailures.delete(key);
    if (this.lookupFailures.size >= LOOKUP_FAILURES_KEPT) {
      this.lookupFailures.delete(this.lookupFailures.keys().next().value as string);
    }
    this.lookupFailures.set(key, failures);
    return failures;
  }

  /** §7.2 Failures: unreachable or a server error is retried, alerting on the third; any other refusal is not. */
  private classifyWriteFailure(error: unknown, where: string, attempts: number): ListOutcome {
    const reason = reasonOf(error);
    if (error instanceof TrustRegistryDidOfAnotherOrganisationError) {
      this.alert(TRUST_REGISTRY_ALERTS.WRITE_REFUSED, where, reason, attempts);
      return { outcome: 'REFUSED', cause: 'DID_OF_ANOTHER_ORGANISATION', reason };
    }
    if (error instanceof TrustRegistryRefusedError || error instanceof RangeError) {
      this.alert(TRUST_REGISTRY_ALERTS.WRITE_REFUSED, where, reason, attempts);
      return { outcome: 'REFUSED', cause: 'REFUSED', reason };
    }
    if (ALERT_AFTER_ATTEMPTS === attempts) {
      this.alert(TRUST_REGISTRY_ALERTS.WRITE_FAILING, where, reason, attempts);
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

  /** The listing's id (or, before there is one, the caller's) and the registry's answer only: no DID, name or token. */
  private alert(event: string, where: string, reason: string, attempts?: number): void {
    this.logger.error(`[alert] ${event} ${where}${undefined === attempts ? '' : ` attempts=${attempts}`}: ${reason}`);
  }
}
