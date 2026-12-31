/**
 * The Trust Registry sync component (EW-FLOW4-SD §7.2, §7.3) against a migrated PostgreSQL database; the registry is
 * a fake. Skipped unless DESIGNATIONS_TEST_DB_URL is set; it TRUNCATES the listing tables, so use a throwaway database.
 */
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import {
  NewTrustRegistryEntry,
  TrustRegistryClient,
  TrustRegistryDidOfAnotherOrganisationError,
  TrustRegistryEntry,
  TrustRegistryEntryChange,
  TrustRegistryRefusedError,
  TrustRegistryUnavailableError
} from '@credebl/trust-registry';
import { randomUUID } from 'crypto';
import { ListingCaller, TrustRegistryListings } from '../trust-registry-listings';
import { CREATE_SETTLE_MS, ListingSubject, TRUST_REGISTRY_ALERTS, TrustRegistrySync } from '../trust-registry-sync';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

type Operation = 'find' | 'create' | 'update' | 'validate';

/** The registry, in memory. Failures are queued per operation; `landsThenTimesOut` writes the entry, then fails. */
class FakeRegistry implements TrustRegistryClient {
  entries = new Map<number, TrustRegistryEntry>();
  calls: string[] = [];
  failures: Partial<Record<Operation, Error[]>> = {};
  landsThenTimesOut = false;
  /** When set, `validate` answers this for every DID instead of reading the entries. */
  validateAnswer: boolean | null = null;
  /** Runs at the start of a create or update, while the listing's row is locked. */
  onWrite: (() => Promise<void>) | null = null;
  private nextId = 100;

  async currentStatus(dids: string[]): Promise<Record<string, boolean>> {
    this.record('validate');
    return Object.fromEntries(
      dids.map((did) => [
        did,
        this.validateAnswer ?? [...this.entries.values()].some((e) => e.publicDid === did && 'CURRENT' === e.status)
      ])
    );
  }

  async allCurrent(dids: string[]): Promise<boolean> {
    return Object.values(await this.currentStatus(dids)).every(Boolean);
  }

  async hasRegistryRecord(publicDid: string): Promise<boolean> {
    return Boolean(await this.findEntry(publicDid));
  }

  async findEntry(publicDid: string): Promise<TrustRegistryEntry | null> {
    this.record('find');
    const found = [...this.entries.values()].find((entry) => entry.publicDid === publicDid);
    return found ? { ...found } : null;
  }

  async createEntry(entry: NewTrustRegistryEntry): Promise<TrustRegistryEntry> {
    await this.onWrite?.();
    if (this.landsThenTimesOut) {
      this.landsThenTimesOut = false;
      this.calls.push('create');
      this.add(entry.orgName, entry.publicDid, 'CURRENT');
      throw new TrustRegistryUnavailableError('organization: ECONNABORTED', true);
    }
    this.record('create');
    return this.add(entry.orgName, entry.publicDid, 'CURRENT');
  }

  async updateEntry(id: number, change: TrustRegistryEntryChange): Promise<TrustRegistryEntry> {
    await this.onWrite?.();
    this.record('update', `update ${id} ${JSON.stringify(change)}`);
    const entry = this.entries.get(id);
    if (!entry) {
      throw new TrustRegistryRefusedError(404, 'Organization not found');
    }
    Object.assign(entry, change);
    return { ...entry };
  }

  add(orgName: string, publicDid: string, status: 'CURRENT' | 'TERMINATED'): TrustRegistryEntry {
    const entry = { id: this.nextId++, orgName, publicDid, status };
    this.entries.set(entry.id, entry);
    return { ...entry };
  }

  entryFor(publicDid: string): TrustRegistryEntry | undefined {
    return [...this.entries.values()].find((entry) => entry.publicDid === publicDid);
  }

  writes(): string[] {
    return this.calls.filter((call) => call.startsWith('create') || call.startsWith('update'));
  }

  private record(operation: Operation, call: string = operation): void {
    this.calls.push(call);
    const failure = this.failures[operation]?.shift();
    if (failure) {
      throw failure;
    }
  }
}

const unreachable = (): Error => new TrustRegistryUnavailableError('organization answered 503');
/** A create that went out and was answered 503: it may have landed. */
const unanswered = (): Error => new TrustRegistryUnavailableError('organization answered 503', true);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

(url ? describe : describe.skip)('Trust Registry sync component — PostgreSQL', () => {
  let prisma: PrismaClient;
  let registry: FakeRegistry;
  let listings: TrustRegistryListings;
  let sync: TrustRegistrySync;
  let alerts: jest.SpyInstance;
  const ids = { admin: randomUUID(), officer: randomUUID(), authority: randomUUID(), other: randomUUID() };
  const designation = (): ListingCaller => ({ kind: 'DESIGNATION', id: randomUUID() });
  const accreditation = (): ListingCaller => ({ kind: 'ACCREDITATION', id: randomUUID() });
  let did: string;
  const subject = (overrides: Partial<ListingSubject> = {}): ListingSubject => ({
    orgId: ids.authority,
    orgName: 'Royal Registry',
    publishingDid: did,
    credentialTypes: ['CompanyRegistration'],
    ...overrides
  });
  type ListingWithClaims = Prisma.trust_registry_listingsGetPayload<{ include: { claims: true } }>;
  const listingOf = (publishingDid = did): Promise<ListingWithClaims> =>
    prisma.trust_registry_listings.findFirstOrThrow({
      where: { publishingDid },
      orderBy: { createDateTime: 'desc' },
      include: { claims: { orderBy: { createDateTime: 'asc' } } }
    });
  const alerted = (event: string): number =>
    alerts.mock.calls.filter(([message]) => String(message).includes(event)).length;
  /** Moves the component's clock past the time a create that timed out may still land in. */
  const afterCreatesSettle = (): void => {
    (sync as unknown as { clock: () => number }).clock = (): number => Date.now() + CREATE_SETTLE_MS + 1_000;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.user.createMany({
      data: [
        { id: ids.admin, email: `admin-${ids.admin}@ndi.bt`, isEmailVerified: true },
        { id: ids.officer, email: `officer-${ids.officer}@agency.bt`, isEmailVerified: true }
      ]
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer },
        { id: ids.other, name: 'Other Registry', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "trust_registry_listing_claims", "trust_registry_listings"');
    registry = new FakeRegistry();
    listings = new TrustRegistryListings(prisma as unknown as PrismaService);
    sync = new TrustRegistrySync(listings, registry);
    did = `did:ethr:sepolia:0x${randomUUID().replace(/-/g, '')}`;
    alerts = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => alerts.mockRestore());

  afterAll(async () => {
    await prisma?.$executeRawUnsafe('TRUNCATE "trust_registry_listing_claims", "trust_registry_listings"');
    await prisma?.organisation.deleteMany({ where: { id: { in: [ids.authority, ids.other] } } });
    await prisma?.user.deleteMany({ where: { id: { in: [ids.admin, ids.officer] } } });
    await prisma?.$disconnect();
  });

  /** A delist of the listing finishes after the caller's claim is read and before its lock is taken. */
  const delistBeforeTheLock = (listingId: string): void => {
    const withLock = listings.withLock.bind(listings);
    jest.spyOn(listings, 'withLock').mockImplementationOnce(async (id, actorId, work) => {
      await sync.delist(listingId, ids.admin);
      return withLock(id, actorId, work);
    });
  };

  describe('listing', () => {
    it('creates an entry for a DID the registry does not hold, recording CREATE and the claim before the write', async () => {
      const caller = designation();
      registry.onWrite = async (): Promise<void> => {
        const recorded = await listingOf();
        expect(recorded).toMatchObject({ action: 'CREATE', entryId: null, confirmedAt: null });
        expect(recorded.claims).toEqual([expect.objectContaining({ callerId: caller.id, releasedAt: null })]);
      };

      const listed = await sync.list(caller, subject(), ids.admin);

      const entry = registry.entryFor(did);
      expect(entry).toMatchObject({ orgName: 'Royal Registry', status: 'CURRENT' });
      expect(listed).toEqual({ outcome: 'CONFIRMED', listingId: expect.any(String), entryId: entry?.id });
      expect(await listingOf()).toMatchObject({
        orgId: ids.authority,
        entryId: entry?.id,
        priorName: null,
        priorStatus: null,
        attempts: 0,
        createdBy: ids.admin,
        confirmedAt: expect.any(Date)
      });
      expect(registry.calls).toEqual(['find', 'find', 'create', 'validate']);
    });

    it('adopts an entry listed by hand: UPDATE with its prior name and status, then its name and CURRENT', async () => {
      const hand = registry.add('Royal Registry (old)', did, 'TERMINATED');

      const listed = await sync.list(designation(), subject(), ids.admin);

      expect(listed).toMatchObject({ outcome: 'CONFIRMED', entryId: hand.id });
      expect(await listingOf()).toMatchObject({
        action: 'UPDATE',
        entryId: hand.id,
        priorName: 'Royal Registry (old)',
        priorStatus: 'TERMINATED'
      });
      expect(registry.entryFor(did)).toMatchObject({ orgName: 'Royal Registry', status: 'CURRENT' });
      expect(registry.writes()).toEqual([`update ${hand.id} {"orgName":"Royal Registry","status":"CURRENT"}`]);
    });

    it('AC-22: finds a create that timed out but landed, rather than creating it again', async () => {
      const caller = designation();
      registry.landsThenTimesOut = true;

      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });
      expect(await listingOf()).toMatchObject({ action: 'CREATE', entryId: null, attempts: 1 });

      const listed = await sync.list(caller, subject(), ids.admin);

      expect(listed).toMatchObject({ outcome: 'CONFIRMED', entryId: registry.entryFor(did)?.id });
      expect(registry.entries.size).toBe(1);
      expect(registry.writes()).toEqual(['create']);
      expect(await listingOf()).toMatchObject({ action: 'CREATE', entryId: registry.entryFor(did)?.id });
    });

    it.each([
      ['refused', (): Error => new TrustRegistryRefusedError(400, 'orgName must be a string')],
      ['never sent', unreachable]
    ])(
      'does not take as ours an entry a retry finds after a create that was %s, and holds its ending (Dev, #217)',
      async (_, failure) => {
        const caller = designation();
        registry.failures.create = [failure()];
        await sync.list(caller, subject(), ids.admin);
        expect(await listingOf()).toMatchObject({ action: 'CREATE', entryId: null, createUnansweredAt: null });
        // NDI core then puts the DID on another organisation's entry, before the retry.
        const theirs = registry.add('Other Registry', did, 'CURRENT');

        expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({
          outcome: 'CONFIRMED',
          entryId: theirs.id
        });
        expect(await listingOf()).toMatchObject({ entryId: null, confirmedAt: expect.any(Date) });

        // A caller that comes back after the confirmation still gets the entry's id, which is still not recorded (Kinzang).
        registry.calls = [];
        expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({
          outcome: 'CONFIRMED',
          entryId: theirs.id
        });
        expect(registry.calls).toEqual(['find', 'validate']);
        expect(await listingOf()).toMatchObject({ entryId: null });
        registry.calls = [];

        expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'HELD' });

        expect(registry.writes()).toEqual([]);
        expect(registry.entryFor(did)).toEqual(theirs);
        expect(await listingOf()).toMatchObject({ entryId: null, heldAt: expect.any(Date), endedAt: null });
        expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(1);
      }
    );

    it('answers the entry id of a listing confirmed without one to a second designation of the DID, still not recording it (Dev, #217)', async () => {
      const first = designation();
      registry.failures.create = [new TrustRegistryRefusedError(400, 'orgName must be a string')];
      await sync.list(first, subject(), ids.admin);
      const theirs = registry.add('Other Registry', did, 'CURRENT');
      expect(await sync.list(first, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED', entryId: theirs.id });
      registry.calls = [];

      const second = designation();
      expect(await sync.list(second, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED', entryId: theirs.id });

      expect(registry.writes()).toEqual([]);
      const listing = await listingOf();
      expect(listing).toMatchObject({ entryId: null });
      expect(listing.claims.map((claim) => claim.callerId).sort()).toEqual([first.id, second.id].sort());
    });

    it('retries the lookup for a confirmed listing with no recorded id when the registry cannot be reached (Kinzang, #217)', async () => {
      const caller = designation();
      registry.failures.create = [new TrustRegistryRefusedError(400, 'orgName must be a string')];
      await sync.list(caller, subject(), ids.admin);
      const theirs = registry.add('Other Registry', did, 'CURRENT');
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED', entryId: theirs.id });
      const { attempts } = await listingOf();
      registry.calls = [];

      registry.failures.find = [unreachable()];
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });
      expect(await listingOf()).toMatchObject({ entryId: null, attempts: attempts + 1 });

      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED', entryId: theirs.id });
      expect(registry.writes()).toEqual([]);
      expect(await listingOf()).toMatchObject({ entryId: null });
    });

    it('records, once, that a create went unanswered, and not a create the registry refused (docs #33)', async () => {
      const caller = designation();
      registry.failures.create = [unanswered(), unanswered()];
      await sync.list(caller, subject(), ids.admin);
      const { createUnansweredAt: first } = await listingOf();
      expect(first).toEqual(expect.any(Date));

      await sync.list(caller, subject(), ids.admin);
      expect(await listingOf()).toMatchObject({ createUnansweredAt: first, attempts: 2 });

      did = `${did}1`;
      registry.failures.create = [new TrustRegistryDidOfAnotherOrganisationError(400)];
      await sync.list(designation(), subject(), ids.admin);
      expect(await listingOf()).toMatchObject({ createUnansweredAt: null, attempts: 1 });
    });

    it('records no unanswered create for one that cannot have landed, or for a failed lookup (Dev, docs #33)', async () => {
      const caller = designation();
      registry.failures.create = [
        new TrustRegistryUnavailableError('organization answered 429'),
        new TrustRegistryUnavailableError('login answered 503')
      ];
      await sync.list(caller, subject(), ids.admin);
      await sync.list(caller, subject(), ids.admin);
      registry.failures.find = [unreachable()];
      await sync.list(caller, subject(), ids.admin);

      expect(registry.calls).toEqual(['find', 'find', 'create', 'find', 'create', 'find']);
      expect(await listingOf()).toMatchObject({ action: 'CREATE', createUnansweredAt: null, attempts: 3 });
    });

    it('retries an unreachable registry, and alerts NDI on the third failure', async () => {
      const caller = designation();
      registry.failures.create = [unanswered(), unanswered(), unanswered(), unanswered()];

      // NDI hears of it on the third failure, and once.
      for (const [attempt, alerts] of [
        [1, 0],
        [2, 0],
        [3, 1],
        [4, 1]
      ]) {
        expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });
        expect((await listingOf()).attempts).toBe(attempt);
        expect(alerted(TRUST_REGISTRY_ALERTS.WRITE_FAILING)).toBe(alerts);
      }

      expect((await listingOf()).lastError).toContain('503');
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });
      expect(await listingOf()).toMatchObject({ attempts: 0, lastError: null });
    });

    it('counts a new run of failures from nought after a confirmation, so NDI hears of it again', async () => {
      registry.failures.create = [unanswered(), unanswered(), unanswered()];
      for (let attempt = 0; 4 > attempt; attempt++) {
        await sync.list(designation(), subject(), ids.admin);
      }
      expect(alerted(TRUST_REGISTRY_ALERTS.WRITE_FAILING)).toBe(1);

      const second = accreditation();
      registry.failures.validate = [unreachable(), unreachable(), unreachable()];
      for (const expected of [0, 0, 1]) {
        expect(await sync.list(second, subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });
        expect(alerted(TRUST_REGISTRY_ALERTS.WRITE_FAILING)).toBe(1 + expected);
      }
      expect(await sync.list(second, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });
    });

    it('alerts NDI on the third failed first lookup, before any listing is recorded', async () => {
      const caller = designation();
      registry.failures.find = [unreachable(), unreachable(), unreachable()];

      for (const expected of [0, 0, 1]) {
        expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });
        expect(alerted(TRUST_REGISTRY_ALERTS.WRITE_FAILING)).toBe(expected);
      }

      expect(await prisma.trust_registry_listings.count()).toBe(0);
      expect(alerts.mock.calls.flat().join(' ')).not.toContain(did);
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });
    });

    it('lists the new DID when the caller comes back after the primary DID changed, ending the old one', async () => {
      const caller = designation();
      const oldDid = did;
      registry.validateAnswer = false;
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'REFUSED', cause: 'NOT_TRUSTED' });
      registry.validateAnswer = null;

      did = `${oldDid}2`;
      const listed = await sync.list(caller, subject(), ids.admin);

      const listing = await listingOf(did);
      expect(listed).toEqual({ outcome: 'CONFIRMED', listingId: listing.id, entryId: registry.entryFor(did)?.id });
      expect(listing.claims).toEqual([expect.objectContaining({ callerId: caller.id, releasedAt: null })]);
      expect(registry.entryFor(did)?.status).toBe('CURRENT');
      const old = await listingOf(oldDid);
      expect(old).toMatchObject({ endAction: 'UNDO', endedAt: expect.any(Date) });
      expect(old.claims).toEqual([expect.objectContaining({ callerId: caller.id, releaseReason: 'NOT_ACTIVATED' })]);
      expect(registry.entryFor(oldDid)?.status).toBe('TERMINATED');
    });

    it('keeps the old DID listed for the other record relying on it, when the primary DID changed', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      await sync.list(accreditation(), subject(), ids.admin);
      const oldDid = did;

      did = `${oldDid}2`;
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });

      expect(await listingOf(oldDid)).toMatchObject({ endAction: null, endedAt: null });
      expect(registry.entryFor(oldDid)?.status).toBe('CURRENT');
    });

    it('refuses without retrying a DID held as another entry identifier (E18) and any other refusal (E19)', async () => {
      registry.failures.create = [new TrustRegistryDidOfAnotherOrganisationError(400)];
      expect(await sync.list(designation(), subject(), ids.admin)).toMatchObject({
        outcome: 'REFUSED',
        cause: 'DID_OF_ANOTHER_ORGANISATION'
      });

      did = `${did}1`;
      registry.failures.create = [new TrustRegistryRefusedError(400, 'orgName must be a string')];
      expect(await sync.list(designation(), subject(), ids.admin)).toMatchObject({
        outcome: 'REFUSED',
        cause: 'REFUSED',
        reason: expect.stringContaining('orgName must be a string')
      });
      expect((await listingOf()).attempts).toBe(1);
      expect(alerted(TRUST_REGISTRY_ALERTS.WRITE_REFUSED)).toBe(2);
    });

    it('E21: refuses a listing that validate does not answer CURRENT for, and leaves it unconfirmed', async () => {
      registry.validateAnswer = false;

      expect(await sync.list(designation(), subject(), ids.admin)).toMatchObject({
        outcome: 'REFUSED',
        cause: 'NOT_TRUSTED'
      });

      expect(await listingOf()).toMatchObject({ confirmedAt: null, attempts: 1, entryId: expect.any(Number) });
      expect(alerted(TRUST_REGISTRY_ALERTS.NOT_TRUSTED)).toBe(1);
    });

    it('a second caller claims the confirmed listing and goes straight to the confirmation', async () => {
      const first = await sync.list(designation(), subject(), ids.admin);
      registry.calls = [];

      const second = await sync.list(accreditation(), subject(), ids.admin);

      expect(second).toEqual(first);
      expect(registry.calls).toEqual(['validate']);
      expect((await listingOf()).claims.map((claim) => [claim.callerKind, claim.releasedAt])).toEqual([
        ['DESIGNATION', null],
        ['ACCREDITATION', null]
      ]);
    });

    it('a listing claimed but not written yet is written by whichever caller comes next, once', async () => {
      registry.failures.create = [unanswered()];
      expect(await sync.list(designation(), subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });

      expect(await sync.list(accreditation(), subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });

      expect(registry.entries.size).toBe(1);
      expect(await prisma.trust_registry_listings.count({ where: { publishingDid: did } })).toBe(1);
      expect((await listingOf()).claims).toHaveLength(2);
    });

    it('two callers listing a new DID at the same moment record one listing and write one entry', async () => {
      const outcomes = await Promise.all([
        sync.list(designation(), subject(), ids.admin),
        sync.list(accreditation(), subject(), ids.admin)
      ]);

      expect(outcomes.map((listed) => listed.outcome)).toContain('CONFIRMED');
      expect(outcomes.every((listed) => ['CONFIRMED', 'RETRY'].includes(listed.outcome))).toBe(true);
      expect(registry.writes()).toEqual(['create']);
      expect(await prisma.trust_registry_listings.count({ where: { publishingDid: did } })).toBe(1);
      expect((await listingOf()).claims).toHaveLength(2);
    });

    it('tells a caller to try again, rather than waiting, while another call is writing the listing', async () => {
      const caller = designation();
      registry.failures.create = [unanswered()];
      await sync.list(caller, subject(), ids.admin);
      const { id } = await listingOf();
      registry.calls = [];

      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "trust_registry_listings" WHERE "id" = ${id}::uuid FOR UPDATE`;
        expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({
          outcome: 'RETRY',
          reason: expect.stringContaining('Another call is writing')
        });
      });

      expect(registry.writes()).toEqual([]);
    });

    it('does not answer CONFIRMED once a delist has released the caller claim', async () => {
      const caller = designation();
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });
      const { id } = await listingOf();
      delistBeforeTheLock(id);

      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({
        outcome: 'ENDING_OUTSTANDING',
        held: false
      });
      expect(registry.entryFor(did)?.status).toBe('TERMINATED');
    });

    it('does not write a listing a delist has started to end, and says so rather than failing', async () => {
      const caller = designation();
      registry.failures.create = [unanswered()];
      await sync.list(caller, subject(), ids.admin);
      const { id } = await listingOf();
      afterCreatesSettle();
      registry.calls = [];
      delistBeforeTheLock(id);

      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'ENDING_OUTSTANDING' });
      expect(registry.writes()).toEqual([]);
    });

    it('refuses a DID the platform has listed for another organisation', async () => {
      await sync.list(designation(), subject(), ids.admin);

      expect(await sync.list(designation(), subject({ orgId: ids.other }), ids.admin)).toMatchObject({
        outcome: 'REFUSED',
        cause: 'REFUSED'
      });
    });
  });

  describe('releasing and ending (E20, AC-25)', () => {
    it('leaves the entry as it is while another claim on it is open (AC-25)', async () => {
      const first = designation();
      await sync.list(first, subject(), ids.admin);
      await sync.list(accreditation(), subject(), ids.admin);
      registry.calls = [];

      expect(await sync.release(first, ids.admin)).toEqual({ outcome: 'KEPT' });

      expect(registry.calls).toEqual([]);
      expect(registry.entryFor(did)?.status).toBe('CURRENT');
      const listing = await listingOf();
      expect(listing.endAction).toBeNull();
      expect(listing.claims[0]).toMatchObject({ releaseReason: 'NOT_ACTIVATED', releasedAt: expect.any(Date) });
      expect(listing.claims[1]).toMatchObject({ releaseReason: null, releasedAt: null });
    });

    it('undoes a CREATE when the last claim is released: the entry is set to TERMINATED', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.entryFor(did)?.status).toBe('TERMINATED');
      expect(await listingOf()).toMatchObject({ endAction: 'UNDO', endedAt: expect.any(Date), heldAt: null });
    });

    it('undoes an UPDATE: the entry gets back its prior name and status', async () => {
      const hand = registry.add('Royal Registry (old)', did, 'TERMINATED');
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.entryFor(did)).toEqual({ ...hand, orgName: 'Royal Registry (old)', status: 'TERMINATED' });
      expect(registry.writes()[1]).toBe(`update ${hand.id} {"orgName":"Royal Registry (old)","status":"TERMINATED"}`);
    });

    it('holds the undo of an UPDATE when NDI core has ended the entry since, rather than trusting the DID again', async () => {
      registry.add('Royal Registry', did, 'CURRENT');
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      (registry.entryFor(did) as TrustRegistryEntry).status = 'TERMINATED';
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'HELD' });

      expect(registry.writes()).toEqual([]);
      expect(await listingOf()).toMatchObject({ heldAt: expect.any(Date), endedAt: null, attempts: 1 });
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(1);
    });

    it('undoes an UPDATE that never landed on an entry that was TERMINATED, rather than holding it', async () => {
      const hand = registry.add('Royal Registry (old)', did, 'TERMINATED');
      const caller = designation();
      registry.failures.update = [unreachable()];
      expect(await sync.list(caller, subject(), ids.admin)).toMatchObject({ outcome: 'RETRY' });

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.entryFor(did)).toEqual({ ...hand, orgName: 'Royal Registry (old)', status: 'TERMINATED' });
      expect(await listingOf()).toMatchObject({ heldAt: null, endedAt: expect.any(Date) });
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(0);
    });

    it('ends without writing when the create never landed, once a create that timed out would have landed', async () => {
      const caller = designation();
      registry.failures.create = [unanswered()];
      await sync.list(caller, subject(), ids.admin);
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'RETRY' });
      const { id } = await listingOf();
      expect(await sync.outstandingEndings()).toEqual([id]);
      afterCreatesSettle();

      expect(await sync.end(id)).toEqual({ outcome: 'ENDED' });

      // The create went unanswered, so the DID is checked before the listing counts as ended (Dev, docs #33).
      expect(registry.calls).toEqual(['find', 'find', 'validate']);
      expect(await listingOf()).toMatchObject({
        entryId: null,
        createUnansweredAt: expect.any(Date),
        endedAt: expect.any(Date)
      });
    });

    it('ends a create that lands after the caller let go (E20), rather than closing the listing too soon', async () => {
      const caller = designation();
      registry.failures.create = [unanswered()];
      await sync.list(caller, subject(), ids.admin);
      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'RETRY' });
      const landed = registry.add('Royal Registry', did, 'CURRENT');
      const { id } = await listingOf();

      expect(await sync.end(id)).toEqual({ outcome: 'ENDED' });

      expect(registry.entryFor(did)?.status).toBe('TERMINATED');
      expect(await listingOf()).toMatchObject({ entryId: landed.id, endedAt: expect.any(Date) });
    });

    it('holds, rather than terminating, an entry found for a DID whose create was refused (Dev, docs #33)', async () => {
      const caller = designation();
      registry.failures.create = [new TrustRegistryDidOfAnotherOrganisationError(400)];
      await sync.list(caller, subject(), ids.admin);
      // NDI core then puts the DID on another organisation's entry.
      const theirs = registry.add('Other Registry', did, 'CURRENT');
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'HELD' });

      expect(registry.calls).toEqual(['find']);
      expect(registry.entryFor(did)).toEqual(theirs);
      expect(await listingOf()).toMatchObject({ entryId: null, heldAt: expect.any(Date), endedAt: null });
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(1);
    });

    it('holds a create that landed when the database lost the record of it (Dev, docs #33)', async () => {
      const caller = designation();
      const withLock = listings.withLock.bind(listings);
      // The create lands and is recorded, then the connection drops before the commit, so nothing is kept.
      jest.spyOn(listings, 'withLock').mockImplementationOnce(async (id, actorId, work) =>
        withLock(id, actorId, async (locked) => {
          await work(locked);
          throw new Error('Connection terminated unexpectedly');
        })
      );
      await expect(sync.list(caller, subject(), ids.admin)).rejects.toThrow('Connection terminated unexpectedly');
      expect(await listingOf()).toMatchObject({ entryId: null, createUnansweredAt: null, attempts: 0 });
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'HELD' });

      expect(registry.writes()).toEqual([]);
      expect(registry.entryFor(did)?.status).toBe('CURRENT');
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(1);
    });

    it('ends a listing whose create was refused once nothing is found, while the DID validates through another entry', async () => {
      const caller = designation();
      registry.failures.create = [new TrustRegistryDidOfAnotherOrganisationError(400)];
      await sync.list(caller, subject(), ids.admin);
      registry.validateAnswer = true;
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'RETRY' });
      afterCreatesSettle();
      const { id } = await listingOf();
      expect(await sync.end(id)).toEqual({ outcome: 'ENDED' });

      expect(registry.calls).toEqual(['find', 'find']);
      expect(await listingOf()).toMatchObject({ heldAt: null, endedAt: expect.any(Date) });
    });

    it('holds a listing whose create went unanswered when nothing is found but the DID still validates', async () => {
      const caller = designation();
      registry.failures.create = [unanswered()];
      await sync.list(caller, subject(), ids.admin);
      registry.validateAnswer = true;
      afterCreatesSettle();
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'HELD' });

      expect(registry.calls).toEqual(['find', 'validate']);
      expect(await listingOf()).toMatchObject({ heldAt: expect.any(Date), endedAt: null });
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(1);
    });

    it('a release waits out a registry write longer than 5 s, then ends the entry', async () => {
      const caller = designation();
      let entered: () => void = () => undefined;
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      registry.onWrite = async (): Promise<void> => {
        registry.onWrite = null;
        entered();
        await sleep(6_000);
      };

      const listed = sync.list(caller, subject(), ids.admin);
      await writing;
      const released = await sync.release(caller, ids.admin);

      expect(await listed).toMatchObject({ outcome: 'CONFIRMED' });
      expect(released).toEqual({ outcome: 'ENDED' });
      expect(registry.entryFor(did)?.status).toBe('TERMINATED');
      expect(await listingOf()).toMatchObject({ endAction: 'UNDO', endedAt: expect.any(Date) });
    }, 30_000);

    it('retries an ending the registry cannot be reached for, counting only the ending failures', async () => {
      const caller = designation();
      registry.failures.validate = [unreachable()];
      await sync.list(caller, subject(), ids.admin);
      expect((await listingOf()).attempts).toBe(1);
      registry.failures.update = [unreachable(), unreachable(), unreachable()];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'RETRY' });
      const { id } = await listingOf();
      expect(await listingOf()).toMatchObject({ endAction: 'UNDO', attempts: 1, endedAt: null });
      expect(await sync.outstandingEndings()).toEqual([id]);
      await sync.end(id);
      await sync.end(id);
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_FAILING)).toBe(1);

      expect(await sync.end(id)).toEqual({ outcome: 'ENDED' });
      expect(await sync.outstandingEndings()).toEqual([]);
      expect(await sync.end(id)).toEqual({ outcome: 'NOTHING_TO_END' });
    });

    it('holds an ending the registry refuses, until an NDI Platform Admin retries it', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      registry.failures.update = [new TrustRegistryRefusedError(403, 'organization refused the service token')];

      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'HELD' });
      const { id } = await listingOf();
      expect(await sync.outstandingEndings()).toEqual([]);
      registry.calls = [];
      expect(await sync.end(id)).toMatchObject({ outcome: 'HELD' });
      expect(registry.calls).toEqual([]);

      expect(await sync.retryHeldEnding(id, ids.admin)).toEqual({ outcome: 'ENDED' });
      expect(await listingOf()).toMatchObject({
        heldAt: null,
        attempts: 0,
        lastError: null,
        endedAt: expect.any(Date)
      });
      expect(registry.entryFor(did)?.status).toBe('TERMINATED');
    });

    it('an NDI Platform Admin closes a held ending, saying why, and the DID can then be listed afresh', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      registry.failures.update = [new TrustRegistryRefusedError(404, 'Organization not found')];
      await sync.release(caller, ids.admin);
      const { id } = await listingOf();

      const next = designation();
      expect(await sync.list(next, subject(), ids.admin)).toMatchObject({ outcome: 'ENDING_OUTSTANDING', held: true });
      await expect(sync.closeHeldEnding(id, ids.admin, '  ')).rejects.toThrow(RangeError);
      expect(await sync.closeHeldEnding(id, ids.admin, 'NDI core removed the entry on 24 Dec')).toBe(true);
      expect(await prisma.trust_registry_listings.findUniqueOrThrow({ where: { id } })).toMatchObject({
        endedAt: expect.any(Date),
        endClosedBy: ids.admin,
        endClosedReason: 'NDI core removed the entry on 24 Dec'
      });

      expect(await sync.list(next, subject(), ids.admin)).toMatchObject({ outcome: 'CONFIRMED' });
      expect(await prisma.trust_registry_listings.count({ where: { publishingDid: did } })).toBe(2);
    });

    it('a new caller waits while the previous listing of the DID is still being ended', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      registry.failures.update = [unreachable()];
      await sync.release(caller, ids.admin);

      expect(await sync.list(designation(), subject(), ids.admin)).toMatchObject({
        outcome: 'ENDING_OUTSTANDING',
        held: false
      });
    });

    it('Delist releases every claim and terminates the entry, even one adopted with UPDATE', async () => {
      registry.add('Royal Registry (old)', did, 'CURRENT');
      await sync.list(designation(), subject(), ids.admin);
      await sync.list(accreditation(), subject(), ids.admin);
      const { id } = await listingOf();

      expect(await sync.delist(id, ids.admin)).toEqual({ outcome: 'ENDED' });

      const listing = await listingOf();
      expect(listing).toMatchObject({ endAction: 'TERMINATE', endedAt: expect.any(Date) });
      expect(listing.claims.map((claim) => claim.releaseReason)).toEqual(['DELISTED', 'DELISTED']);
      expect(registry.entryFor(did)).toMatchObject({ orgName: 'Royal Registry', status: 'TERMINATED' });
    });

    it('a release and a Delist of the same listing at the same moment both finish, without a deadlock', async () => {
      for (let round = 0; 20 > round; round++) {
        did = `did:ethr:sepolia:0x${randomUUID().replace(/-/g, '')}`;
        const caller = designation();
        await sync.list(caller, subject(), ids.admin);
        await sync.list(accreditation(), subject(), ids.admin);
        const { id } = await listingOf();

        const settled = await Promise.allSettled([
          listings.release(caller, 'NOT_ACTIVATED', ids.admin),
          listings.delist(id, ids.admin)
        ]);

        expect(settled.filter((outcome) => 'rejected' === outcome.status)).toEqual([]);
        const listing = await listingOf();
        expect(listing.endAction).toBe('TERMINATE');
        expect(listing.claims.every((claim) => null !== claim.releasedAt)).toBe(true);
      }
    }, 60_000);

    it('a caller with no open claim has nothing to release', async () => {
      expect(await sync.release(designation(), ids.admin)).toEqual({ outcome: 'NOTHING_TO_END' });
    });

    it('a repeated release makes another attempt at an ending still outstanding, rather than answering done', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      registry.failures.update = [unreachable()];
      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'RETRY' });

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.entryFor(did)?.status).toBe('TERMINATED');
      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'NOTHING_TO_END' });
    });

    it('a repeated release answers for the listing of the latest claim, after the primary DID changed', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      const newDid = `did:ethr:sepolia:0x${randomUUID().replace(/-/g, '')}`;
      await sync.list(caller, subject({ publishingDid: newDid }), ids.admin);
      registry.failures.update = [unreachable()];
      expect(await sync.release(caller, ids.admin)).toMatchObject({ outcome: 'RETRY' });

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.entryFor(newDid)?.status).toBe('TERMINATED');
      expect(await listingOf(newDid)).toMatchObject({ endedAt: expect.any(Date) });
    });

    it('a repeated release answers HELD while the ending is held, and KEPT while another claim is open', async () => {
      const held = designation();
      await sync.list(held, subject(), ids.admin);
      registry.failures.update = [new TrustRegistryRefusedError(403, 'organization refused the service token')];
      expect(await sync.release(held, ids.admin)).toMatchObject({ outcome: 'HELD' });
      registry.calls = [];
      expect(await sync.release(held, ids.admin)).toMatchObject({ outcome: 'HELD' });
      expect(registry.calls).toEqual([]);

      did = `did:ethr:sepolia:0x${randomUUID().replace(/-/g, '')}`;
      const kept = designation();
      await sync.list(kept, subject(), ids.admin);
      await sync.list(accreditation(), subject(), ids.admin);
      expect(await sync.release(kept, ids.admin)).toEqual({ outcome: 'KEPT' });
      expect(await sync.release(kept, ids.admin)).toEqual({ outcome: 'KEPT' });
    });

    it('ends without writing an entry NDI core has already set to TERMINATED', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      (registry.entryFor(did) as TrustRegistryEntry).status = 'TERMINATED';
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.calls).toEqual(['find', 'validate']);
      expect(await listingOf()).toMatchObject({ endAction: 'UNDO', endedAt: expect.any(Date), heldAt: null });
    });

    it('sets an entry already TERMINATED to TERMINATED again while its DID still validates', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      const entry = registry.entryFor(did) as TrustRegistryEntry;
      entry.status = 'TERMINATED';
      registry.validateAnswer = true;
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.calls).toEqual(['find', 'validate', `update ${entry.id} {"status":"TERMINATED"}`]);
      expect(await listingOf()).toMatchObject({ endedAt: expect.any(Date), heldAt: null });
    });

    it('ends without writing an entry NDI core has removed, rather than holding it for an administrator', async () => {
      registry.add('Royal Registry (old)', did, 'CURRENT');
      await sync.list(designation(), subject(), ids.admin);
      const { id, entryId } = await listingOf();
      registry.entries.delete(entryId as number);
      registry.calls = [];

      expect(await sync.delist(id, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.calls).toEqual(['find', 'validate']);
      expect(await listingOf()).toMatchObject({ endAction: 'TERMINATE', endedAt: expect.any(Date), heldAt: null });
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(0);
    });

    it('holds an ending whose entry is no longer found while the DID still validates, after a release or a Delist', async () => {
      const released = designation();
      await sync.list(released, subject(), ids.admin);
      (registry.entryFor(did) as TrustRegistryEntry).publicDid = 'did:ethr:sepolia:0xmoved';
      registry.validateAnswer = true;
      registry.calls = [];

      expect(await sync.release(released, ids.admin)).toMatchObject({ outcome: 'HELD' });
      expect(registry.calls).toEqual(['find', 'validate']);
      expect(await listingOf()).toMatchObject({ heldAt: expect.any(Date), endedAt: null });

      did = `did:ethr:sepolia:0x${randomUUID().replace(/-/g, '')}`;
      await sync.list(designation(), subject(), ids.admin);
      const { id } = await listingOf();
      (registry.entryFor(did) as TrustRegistryEntry).publicDid = 'did:ethr:sepolia:0xmoved-too';

      expect(await sync.delist(id, ids.admin)).toMatchObject({ outcome: 'HELD' });
      expect(await listingOf()).toMatchObject({ heldAt: expect.any(Date), endedAt: null });
      expect(registry.writes()).toEqual(['create']);
      expect(alerted(TRUST_REGISTRY_ALERTS.ENDING_HELD)).toBe(2);
    });

    it('leaves alone an entry NDI core has since made for the DID, and ends the listing', async () => {
      const caller = designation();
      await sync.list(caller, subject(), ids.admin);
      const { entryId } = await listingOf();
      registry.entries.delete(entryId as number);
      const theirs = registry.add('Royal Registry', did, 'CURRENT');
      registry.calls = [];

      expect(await sync.release(caller, ids.admin)).toEqual({ outcome: 'ENDED' });

      expect(registry.calls).toEqual(['find']);
      expect(registry.entryFor(did)).toEqual(theirs);
      expect(await listingOf()).toMatchObject({ entryId, endedAt: expect.any(Date) });
    });
  });

  describe('the rules the tables enforce (EW-FLOW4-SD §7.3)', () => {
    const newListing = (publishingDid = did): Promise<{ id: string }> =>
      prisma.trust_registry_listings.create({
        data: { orgId: ids.authority, publishingDid, action: 'CREATE', createdBy: ids.admin, lastChangedBy: ids.admin }
      });
    const claimOn = (listingId: string): Promise<{ id: string }> =>
      prisma.trust_registry_listing_claims.create({
        data: {
          listingId,
          callerKind: 'DESIGNATION',
          callerId: randomUUID(),
          createdBy: ids.admin,
          lastChangedBy: ids.admin
        }
      });

    it('allows one open listing per DID', async () => {
      await newListing();
      await expect(newListing()).rejects.toThrow(/Unique constraint/);
    });

    it('starts an ending only when no claim is open, and refuses a claim once it has started', async () => {
      const { id } = await newListing();
      const claim = await claimOn(id);
      await expect(
        prisma.trust_registry_listings.update({ where: { id }, data: { endAction: 'UNDO' } })
      ).rejects.toThrow(/an ending starts only when no claim on the listing is open/);
      await prisma.trust_registry_listing_claims.update({
        where: { id: claim.id },
        data: { releasedAt: new Date(), releaseReason: 'NOT_ACTIVATED' }
      });
      await prisma.trust_registry_listings.update({ where: { id }, data: { endAction: 'UNDO' } });
      await expect(claimOn(id)).rejects.toThrow(/a listing is claimed only before its ending starts/);
    });

    it('never overwrites what was recorded before the first write, and freezes an ended listing', async () => {
      const { id } = await newListing();
      await expect(
        prisma.trust_registry_listings.update({ where: { id }, data: { action: 'UPDATE', priorStatus: 'CURRENT' } })
      ).rejects.toThrow(/never overwritten/);
      await prisma.trust_registry_listings.update({
        where: { id },
        data: { endAction: 'UNDO', endedAt: new Date() }
      });
      await expect(prisma.trust_registry_listings.update({ where: { id }, data: { attempts: 1 } })).rejects.toThrow(
        /an ended listing does not change/
      );
    });

    it('records an unanswered create only after the listing is recorded, only under CREATE, and only once', async () => {
      await expect(
        prisma.trust_registry_listings.create({
          data: {
            orgId: ids.authority,
            publishingDid: did,
            action: 'CREATE',
            createdBy: ids.admin,
            lastChangedBy: ids.admin,
            createUnansweredAt: new Date()
          }
        })
      ).rejects.toThrow(/a listing is created unconfirmed and open/);
      const { id } = await newListing();
      await prisma.trust_registry_listings.update({ where: { id }, data: { createUnansweredAt: new Date() } });
      await expect(
        prisma.trust_registry_listings.update({ where: { id }, data: { createUnansweredAt: null } })
      ).rejects.toThrow(/unanswered create and end action are set once/);
      const adopted = await prisma.trust_registry_listings.create({
        data: {
          orgId: ids.authority,
          publishingDid: `${did}2`,
          action: 'UPDATE',
          entryId: 7,
          priorStatus: 'CURRENT',
          createdBy: ids.admin,
          lastChangedBy: ids.admin
        }
      });
      await expect(
        prisma.trust_registry_listings.update({ where: { id: adopted.id }, data: { createUnansweredAt: new Date() } })
      ).rejects.toThrow(/trust_registry_listings_action_check/);
    });

    it('releases a claim only with a reason, and only once', async () => {
      const { id } = await newListing();
      const claim = await claimOn(id);
      await expect(
        prisma.trust_registry_listing_claims.update({ where: { id: claim.id }, data: { releasedAt: new Date() } })
      ).rejects.toThrow(/trust_registry_listing_claims_release_check/);
      await prisma.trust_registry_listing_claims.update({
        where: { id: claim.id },
        data: { releasedAt: new Date(), releaseReason: 'NOT_ACTIVATED' }
      });
      await expect(
        prisma.trust_registry_listing_claims.update({ where: { id: claim.id }, data: { releaseReason: 'DELISTED' } })
      ).rejects.toThrow(/a claim changes only once/);
    });
  });
});
