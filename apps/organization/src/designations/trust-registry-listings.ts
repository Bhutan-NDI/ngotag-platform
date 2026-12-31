import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';

/**
 * EW-FLOW4-SD §7.3 (D30): the Trust Registry sync component's record of each registry entry it writes or adopts, and of
 * every caller relying on one. The tables' own rules (the migration) refuse anything §7.3 forbids; this store checks
 * first, so the component can answer with the right outcome.
 */

export type ListingAction = 'CREATE' | 'UPDATE';
export type ListingEndAction = 'UNDO' | 'TERMINATE';
export type ListingCallerKind = 'DESIGNATION' | 'ACCREDITATION';
export type ListingReleaseReason = 'NOT_ACTIVATED' | 'DELISTED';

export interface ListingCaller {
  kind: ListingCallerKind;
  id: string;
}

export interface Listing {
  id: string;
  createdBy: string;
  orgId: string;
  publishingDid: string;
  entryId: number | null;
  action: ListingAction;
  priorName: string | null;
  priorStatus: string | null;
  confirmedAt: Date | null;
  /** When a create first went unanswered, so it may have landed. Null if every create was refused or none was sent. */
  createUnansweredAt: Date | null;
  attempts: number;
  lastError: string | null;
  endAction: ListingEndAction | null;
  endedAt: Date | null;
  heldAt: Date | null;
}

export interface NewListing {
  orgId: string;
  publishingDid: string;
  action: ListingAction;
  /** For UPDATE, the entry found by the lookup: its id, name and status before the listing changes them. */
  entryId: number | null;
  priorName: string | null;
  priorStatus: string | null;
}

/** The registry's last answer is kept to this many characters. */
const LAST_ERROR_LIMIT = 1_000;

/**
 * A write holds its listing's row for at most this long: one lookup, one write, the confirmation and a token renewal,
 * at 10 s each.
 */
export const LISTING_WRITE_TX_TIMEOUT_MS = 60_000;

/**
 * A release or a delist waits for the listing's row while a write holds it, so it is given the write's full time and
 * then some. Prisma's default of 5 s would end it while it waits, leaving the claim open and nothing to resume.
 */
export const LISTING_RELEASE_TX_TIMEOUT_MS = LISTING_WRITE_TX_TIMEOUT_MS + 10_000;

/** Another call is writing to the registry for this listing (`FOR UPDATE NOWAIT` found the row locked). */
export class ListingBusyError extends Error {
  constructor() {
    super('Another call is writing this listing to the Trust Registry.');
    this.name = 'ListingBusyError';
  }
}

/** The listing's ending started before the claim could be written (§7.3: claimed only before its ending starts). */
export class ListingEndingStartedError extends Error {
  constructor() {
    super('This listing is being ended, so it cannot be claimed.');
    this.name = 'ListingEndingStartedError';
  }
}

/** Another call recorded an open listing for the DID, or a claim for the caller, first. */
export class ListingRecordedConcurrentlyError extends Error {
  constructor() {
    super('A listing for this DID, or a claim for this caller, was recorded at the same time.');
    this.name = 'ListingRecordedConcurrentlyError';
  }
}

type Tx = Prisma.TransactionClient;

const LISTING_SELECT = {
  id: true,
  createdBy: true,
  orgId: true,
  publishingDid: true,
  entryId: true,
  action: true,
  priorName: true,
  priorStatus: true,
  confirmedAt: true,
  createUnansweredAt: true,
  attempts: true,
  lastError: true,
  endAction: true,
  endedAt: true,
  heldAt: true
} as const;

const asListing = (row: Prisma.trust_registry_listingsGetPayload<{ select: typeof LISTING_SELECT }>): Listing => ({
  ...row,
  action: row.action as ListingAction,
  endAction: row.endAction as ListingEndAction | null
});

const cut = (text: string): string =>
  text.length > LAST_ERROR_LIMIT ? `${text.slice(0, LAST_ERROR_LIMIT - 1)}…` : text;

const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && 'P2002' === error.code;

const raised = (error: unknown, text: string): boolean => error instanceof Error && error.message.includes(text);

/** Postgres 55P03, lock_not_available, from FOR UPDATE NOWAIT. */
const isLockNotAvailable = (error: unknown): boolean =>
  error instanceof Error && (/55P03/.test(error.message) || /could not obtain lock/i.test(error.message));

/** The writes the component makes while it holds a listing's row lock. */
export interface LockedListing {
  readonly listing: Listing;
  /** Whether the caller's claim on this listing is still open. */
  claimOpen(caller: ListingCaller): Promise<boolean>;
  setEntryId(entryId: number): Promise<void>;
  /** Confirms the listing, if it is not yet, and resets its attempts and last error. */
  confirmed(): Promise<void>;
  recordFailure(error: string): Promise<number>;
  /** Records, once, that a create went unanswered. */
  createUnanswered(): Promise<void>;
  /** When the ending started: the last release of a claim on the listing, which starts it in the same transaction. */
  endingStartedAt(): Promise<Date | null>;
  markEnded(): Promise<void>;
  hold(error: string): Promise<number>;
}

@Injectable()
export class TrustRegistryListings {
  constructor(private readonly prisma: PrismaService) {}

  /** The listing the caller's open claim is on, if the caller has one. */
  async claimedBy(caller: ListingCaller): Promise<Listing | null> {
    const claim = await this.prisma.trust_registry_listing_claims.findFirst({
      where: { callerKind: caller.kind, callerId: caller.id, releasedAt: null },
      select: { listing: { select: LISTING_SELECT } }
    });
    return claim ? asListing(claim.listing) : null;
  }

  /** The DID's open listing (not ended), if there is one. */
  async openFor(publishingDid: string): Promise<Listing | null> {
    const row = await this.prisma.trust_registry_listings.findFirst({
      where: { publishingDid, endedAt: null },
      select: LISTING_SELECT
    });
    return row ? asListing(row) : null;
  }

  async get(id: string): Promise<Listing | null> {
    const row = await this.prisma.trust_registry_listings.findUnique({ where: { id }, select: LISTING_SELECT });
    return row ? asListing(row) : null;
  }

  /** The listing of the caller's most recently released claim, when the caller holds no open one. */
  async lastReleasedBy(caller: ListingCaller): Promise<Listing | null> {
    const claim = await this.prisma.trust_registry_listing_claims.findFirst({
      where: { callerKind: caller.kind, callerId: caller.id, releasedAt: { not: null } },
      orderBy: { releasedAt: 'desc' },
      select: { listing: { select: LISTING_SELECT } }
    });
    return claim ? asListing(claim.listing) : null;
  }

  /** §7.3: a new listing, with what the component is doing, and the caller's claim, in one transaction. */
  async recordWithClaim(listing: NewListing, caller: ListingCaller, actorId: string): Promise<Listing> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.trust_registry_listings.create({
          data: { ...listing, createdBy: actorId, lastChangedBy: actorId },
          select: LISTING_SELECT
        });
        await tx.trust_registry_listing_claims.create({
          data: {
            listingId: row.id,
            callerKind: caller.kind,
            callerId: caller.id,
            createdBy: actorId,
            lastChangedBy: actorId
          }
        });
        return asListing(row);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ListingRecordedConcurrentlyError();
      }
      throw error;
    }
  }

  /** §7.3: the caller claims an open listing. Refused, by the table's rule, once the listing's ending has started. */
  async claim(listingId: string, caller: ListingCaller, actorId: string): Promise<void> {
    try {
      await this.prisma.trust_registry_listing_claims.create({
        data: { listingId, callerKind: caller.kind, callerId: caller.id, createdBy: actorId, lastChangedBy: actorId }
      });
    } catch (error) {
      if (raised(error, 'a listing is claimed only before its ending starts')) {
        throw new ListingEndingStartedError();
      }
      if (isUniqueViolation(error)) {
        throw new ListingRecordedConcurrentlyError();
      }
      throw error;
    }
  }

  /**
   * Runs `work` holding the listing's row lock, so two calls never write the same entry at once. A row another call
   * holds is not waited for: the call is told to try again (`ListingBusyError`).
   */
  async withLock<T>(id: string, actorId: string | null, work: (locked: LockedListing) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "trust_registry_listings" WHERE "id" = ${id}::uuid FOR UPDATE NOWAIT`;
          const row = await tx.trust_registry_listings.findUnique({ where: { id }, select: LISTING_SELECT });
          if (!row) {
            throw new Error(`Trust Registry listing ${id} does not exist`);
          }
          const listing = asListing(row);
          return work(this.locked(tx, listing, actorId ?? listing.createdBy));
        },
        { timeout: LISTING_WRITE_TX_TIMEOUT_MS }
      );
    } catch (error) {
      if (isLockNotAvailable(error)) {
        throw new ListingBusyError();
      }
      throw error;
    }
  }

  /**
   * §7.3 Releasing: the caller's open claim is released with its reason, and if no other claim on the listing is
   * open, the ending starts (`endAction`, attempts and last error reset) in the same transaction. Answers the listing,
   * whether the ending started, or null when the caller held no open claim.
   */
  async release(
    caller: ListingCaller,
    reason: ListingReleaseReason,
    actorId: string | null
  ): Promise<{ listing: Listing; endingStarted: boolean } | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const claim = await tx.trust_registry_listing_claims.findFirst({
          where: { callerKind: caller.kind, callerId: caller.id, releasedAt: null },
          select: { id: true, listingId: true, createdBy: true }
        });
        if (!claim) {
          return null;
        }
        // The listing's row is locked before the claim's, the order Delist takes them in, so the two never deadlock. The
        // claim's rule locks it again, so two releases, or a release and a new claim, never pass each other.
        await tx.$queryRaw`SELECT 1 FROM "trust_registry_listings" WHERE "id" = ${claim.listingId}::uuid FOR UPDATE`;
        const by = actorId ?? claim.createdBy;
        const at = new Date();
        const released = await tx.trust_registry_listing_claims.updateMany({
          where: { id: claim.id, releasedAt: null },
          data: { releasedAt: at, releaseReason: reason, lastChangedBy: by, lastChangedDateTime: at }
        });
        if (!released.count) {
          return null;
        }
        const stillClaimed = await tx.trust_registry_listing_claims.count({
          where: { listingId: claim.listingId, releasedAt: null }
        });
        if (stillClaimed) {
          const listing = await tx.trust_registry_listings.findUniqueOrThrow({
            where: { id: claim.listingId },
            select: LISTING_SELECT
          });
          return { listing: asListing(listing), endingStarted: false };
        }
        const listing = await this.startEnding(
          tx,
          claim.listingId,
          'DELISTED' === reason ? 'TERMINATE' : 'UNDO',
          by,
          at
        );
        return { listing, endingStarted: true };
      },
      { timeout: LISTING_RELEASE_TX_TIMEOUT_MS }
    );
  }

  /**
   * §7.3 Delist: every open claim on the listing is released as DELISTED and the ending starts as TERMINATE, in one
   * transaction, so no new claim arrives between them. Answers null when the ending had already started.
   */
  async delist(id: string, actorId: string): Promise<Listing | null> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "trust_registry_listings" WHERE "id" = ${id}::uuid FOR UPDATE`;
        const row = await tx.trust_registry_listings.findUniqueOrThrow({ where: { id }, select: LISTING_SELECT });
        if (row.endAction) {
          return null;
        }
        const at = new Date();
        await tx.trust_registry_listing_claims.updateMany({
          where: { listingId: id, releasedAt: null },
          data: { releasedAt: at, releaseReason: 'DELISTED', lastChangedBy: actorId, lastChangedDateTime: at }
        });
        return this.startEnding(tx, id, 'TERMINATE', actorId, at);
      },
      { timeout: LISTING_RELEASE_TX_TIMEOUT_MS }
    );
  }

  /** An NDI Platform Admin retries a held ending: the hold is cleared and attempts and last error reset. */
  async clearHold(id: string, adminId: string): Promise<boolean> {
    const cleared = await this.prisma.trust_registry_listings.updateMany({
      where: { id, endedAt: null, heldAt: { not: null } },
      data: { heldAt: null, attempts: 0, lastError: null, lastChangedBy: adminId, lastChangedDateTime: new Date() }
    });
    return 1 === cleared.count;
  }

  /** An NDI Platform Admin closes a held ending, once the entry is resolved with NDI core, saying why. */
  async closeHeld(id: string, adminId: string, reason: string): Promise<boolean> {
    const at = new Date();
    const closed = await this.prisma.trust_registry_listings.updateMany({
      where: { id, endedAt: null, heldAt: { not: null } },
      data: {
        endedAt: at,
        endClosedBy: adminId,
        endClosedReason: reason,
        lastChangedBy: adminId,
        lastChangedDateTime: at
      }
    });
    return 1 === closed.count;
  }

  /** Endings outstanding and not held, oldest change first: what the resume worker retries. */
  async outstandingEndings(limit: number): Promise<string[]> {
    const rows = await this.prisma.trust_registry_listings.findMany({
      where: { endAction: { not: null }, endedAt: null, heldAt: null },
      orderBy: { lastChangedDateTime: 'asc' },
      take: limit,
      select: { id: true }
    });
    return rows.map((row) => row.id);
  }

  private async startEnding(tx: Tx, id: string, endAction: ListingEndAction, by: string, at: Date): Promise<Listing> {
    const row = await tx.trust_registry_listings.update({
      where: { id },
      data: { endAction, attempts: 0, lastError: null, lastChangedBy: by, lastChangedDateTime: at },
      select: LISTING_SELECT
    });
    return asListing(row);
  }

  private locked(tx: Tx, listing: Listing, by: string): LockedListing {
    const update = (data: Prisma.trust_registry_listingsUpdateInput): Promise<{ attempts: number }> =>
      tx.trust_registry_listings.update({
        where: { id: listing.id },
        data: { ...data, lastChangedBy: by, lastChangedDateTime: new Date() },
        select: { attempts: true }
      });
    return {
      listing,
      claimOpen: async (caller): Promise<boolean> =>
        0 <
        (await tx.trust_registry_listing_claims.count({
          where: { listingId: listing.id, callerKind: caller.kind, callerId: caller.id, releasedAt: null }
        })),
      setEntryId: async (entryId): Promise<void> => {
        await update({ entryId });
      },
      confirmed: async (): Promise<void> => {
        await update({ ...(listing.confirmedAt ? {} : { confirmedAt: new Date() }), attempts: 0, lastError: null });
      },
      recordFailure: async (error) => (await update({ attempts: { increment: 1 }, lastError: cut(error) })).attempts,
      createUnanswered: async (): Promise<void> => {
        if (!listing.createUnansweredAt) {
          await update({ createUnansweredAt: new Date() });
        }
      },
      endingStartedAt: async (): Promise<Date | null> =>
        (
          await tx.trust_registry_listing_claims.aggregate({
            where: { listingId: listing.id },
            _max: { releasedAt: true }
          })
        )._max.releasedAt,
      markEnded: async (): Promise<void> => {
        await update({ endedAt: new Date() });
      },
      hold: async (error) =>
        (await update({ heldAt: new Date(), attempts: { increment: 1 }, lastError: cut(error) })).attempts
    };
  }
}
