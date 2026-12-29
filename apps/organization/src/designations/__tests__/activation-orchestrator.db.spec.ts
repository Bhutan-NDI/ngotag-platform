/**
 * The orchestrator over the real register, checks and readings in a migrated PostgreSQL database; the principal, the
 * entitlements and the registry listing are fakes. Skipped unless DESIGNATIONS_TEST_DB_URL is set; it TRUNCATES the
 * tables it uses, so use a throwaway database.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { randomBytes, randomUUID } from 'crypto';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { ActivationChecks } from '../activation-checks';
import { ActivationLock } from '../activation-lock';
import { ActivationOrchestrator, ListingResult, UndoResult } from '../activation-orchestrator';
import { ActivationRetryCandidates } from '../activation-retry-candidates.repository';
import { ActivationRetryScheduler } from '../activation-retry.scheduler';
import { PrismaActivationReadings } from '../activation-readings.repository';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationKind, DesignationWithdrawReason } from '../designations.types';
import { OrganisationRoleHoldings } from '../organisation-role-holdings';
import { TrustRegistryListingNotConnected } from '../trust-registry-listing-not-connected';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }];
const PRINCIPAL_EMAIL = 'ndi-service@ndi.bt';
const ALL_FEATURES = { schemaCreate: true, issuance: true, verification: true };

(url ? describe : describe.skip)('activation orchestrator — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: DesignationsService;
  let orchestrator: ActivationOrchestrator;
  let lock: ActivationLock;
  let readings: PrismaActivationReadings;
  let checksOverRegister: ActivationChecks;
  let beforeListing: () => Promise<void> = async (): Promise<void> => undefined;
  const listing = { list: jest.fn(), undo: jest.fn() };
  const principal = { accept: jest.fn() };
  let features: Record<string, boolean> = ALL_FEATURES;
  let marketplaceDown = false;
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    officer: randomUUID(),
    principal: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    verifierRole: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID(),
    ethr: randomUUID(),
    notApplicable: randomUUID()
  };

  const accepted = async (orgId: string): Promise<string> => {
    const { id } = await service.propose({
      kind: DesignationKind.EXISTING_ORGANISATION,
      officialEmail: 'officer@agency.bt',
      officialName: 'Karma Wangmo',
      proposedBy: ids.dorji,
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: SCOPE,
      orgId
    });
    await service.approve(id, ids.pema);
    // A1a: the officer, as the named official, accepted the handover first.
    await prisma.org_invitations.updateMany({ where: { handoverOf: { some: { id } } }, data: { status: 'accepted' } });
    await service.accept(id, ids.officer);
    return id;
  };

  const setAgent = async (orgId: string, agent: Record<string, unknown> | null): Promise<void> => {
    await prisma.org_agents.deleteMany({ where: { orgId } });
    if (agent) {
      await prisma.org_agents.create({ data: { orgId, createdBy: ids.officer, lastChangedBy: ids.officer, ...agent } });
    }
  };

  const readyAgent = { agentSpinUpStatus: 2, orgDid: 'did:ethr:0xabc123', ledgerId: ids.ethr };

  const auditOf = async (subjectId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ action: string }[]>`
        SELECT "action" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`
    ).map((row) => row.action);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user", "ledgers" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.root, email: 'root@ndi.bt', isEmailVerified: true, isRootAccount: true },
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true },
        { id: ids.officer, email: 'officer@agency.bt', isEmailVerified: true },
        { id: ids.principal, email: PRINCIPAL_EMAIL, isEmailVerified: true }
      ]
    });
    await prisma.user_identity_anchor.createMany({
      data: [ids.dorji, ids.pema, ids.officer].map((userId) => ({
        userId,
        anchor: randomBytes(32),
        keyVersion: 'test-key',
        verifiedName: 'Test Person'
      }))
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' },
        { id: ids.ownerRole, name: 'owner', description: 'Owner' },
        { id: ids.verifierRole, name: 'verifier', description: 'Verifier' }
      ]
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.root, lastChangedBy: ids.root },
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer },
        { id: ids.other, name: 'Other Registry', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [
        ...[ids.root, ids.dorji, ids.pema].map((userId) => ({ userId, orgRoleId: ids.adminRole, orgId: ids.adminOrg })),
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.other }
      ]
    });
    const ledger = { networkType: 'ethereum', poolConfig: '', isActive: true, networkString: '', nymTxnEndpoint: '' };
    await prisma.ledgers.createMany({
      data: [
        { id: ids.ethr, name: 'Ethereum Mainnet', indyNamespace: 'ethr:mainnet', ...ledger },
        { id: ids.notApplicable, name: 'NA', indyNamespace: null, ...ledger }
      ]
    });
    const db = prisma as unknown as PrismaService;
    service = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), {
      email: PRINCIPAL_EMAIL
    });
    readings = new PrismaActivationReadings(db);
    checksOverRegister = new ActivationChecks(
      service,
      readings,
      {
        features: async (): Promise<Record<string, boolean>> => {
          if (marketplaceDown) {
            throw new Error('marketplace unavailable');
          }
          return features;
        }
      },
      { email: PRINCIPAL_EMAIL },
      // Its organisations have no Keycloak client, so P8 reads the database alone.
      new OrganisationRoleHoldings(db, {} as ClientRegistrationService)
    );
    lock = new ActivationLock(db);
    orchestrator = new ActivationOrchestrator(service, checksOverRegister, readings, principal, listing, lock);
  });

  beforeEach(async () => {
    features = ALL_FEATURES;
    marketplaceDown = false;
    beforeListing = async (): Promise<void> => undefined;
    principal.accept.mockReset().mockResolvedValue('ACCEPTED');
    listing.undo.mockReset().mockResolvedValue({ result: 'UNDONE' } as UndoResult);
    listing.list.mockReset().mockImplementation(async (): Promise<ListingResult> => {
      await beforeListing();
      return { result: 'CONFIRMED', entryId: 7 };
    });
    await prisma.$executeRawUnsafe('TRUNCATE "foundational_designation_scopes", "foundational_designations" CASCADE');
    await prisma.org_invitations.deleteMany({});
    await prisma.user_org_roles.deleteMany({ where: { userId: ids.principal } });
    await setAgent(ids.authority, readyAgent);
    await setAgent(ids.other, null);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const acceptedKindN = async (orgId: string): Promise<string> => {
    const { id } = await service.propose({
      kind: DesignationKind.NEW_ORGANISATION,
      proposedBy: ids.dorji,
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: SCOPE,
      orgId: null
    });
    await service.approve(id, ids.pema);
    await service.linkOrganisation(id, orgId, ids.officer);
    await service.accept(id, ids.officer);
    return id;
  };

  const stateOf = async (id: string): Promise<{ status: string; trustRegistryEntryId: number | null }> =>
    prisma.foundational_designations.findUniqueOrThrow({
      where: { id },
      select: { status: true, trustRegistryEntryId: true }
    });

  const activate = (id: string): Promise<unknown> =>
    service.activate(
      id,
      { publishingDid: 'did:ethr:0xother', didMethodAtActivation: 'ethr', trustRegistryEntryId: 3 },
      ids.dorji
    );

  /** As another replica would be: its own queue, the same database. */
  const secondInstance = (): ActivationOrchestrator =>
    new ActivationOrchestrator(
      service,
      checksOverRegister,
      readings,
      principal,
      listing,
      new ActivationLock(prisma as unknown as PrismaService)
    );

  it('activates a designation that passes, recording the entry and the audit entry, and answers a second submit without listing again', async () => {
    const id = await acceptedKindN(ids.authority);

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'ACTIVATED' });
    expect(await stateOf(id)).toEqual({ status: 'ACTIVE', trustRegistryEntryId: 7 });
    expect(await prisma.foundational_designations.findUniqueOrThrow({ where: { id } })).toMatchObject({
      publishingDid: 'did:ethr:0xabc123',
      didMethodAtActivation: 'ethr'
    });
    expect(await auditOf(id)).toContain('DESIGNATION_ACTIVATED');
    expect(listing.undo).not.toHaveBeenCalled();

    expect(await orchestrator.submit(id, ids.dorji)).toMatchObject({ outcome: 'ALREADY_ACTIVE' });
    expect(listing.list).toHaveBeenCalledTimes(1);
  });

  it('lets only one instance run the activation of a designation at a time', async () => {
    const id = await acceptedKindN(ids.authority);
    const other = secondInstance();
    let entered: () => void;
    let release: () => void;
    const listingReached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    beforeListing = async (): Promise<void> => {
      entered();
      await held;
    };

    const first = orchestrator.submit(id, ids.dorji);
    await listingReached;

    expect(await other.submit(id, ids.dorji)).toMatchObject({ outcome: 'RETRY', step: 'ACTIVATION' });
    release();
    expect(await first).toMatchObject({ outcome: 'ACTIVATED' });
    expect(await other.submit(id, ids.dorji)).toMatchObject({ outcome: 'ALREADY_ACTIVE' });
    expect(listing.list).toHaveBeenCalledTimes(1);
    expect(listing.undo).not.toHaveBeenCalled();
  });

  it('frees the lock when a run throws', async () => {
    const id = await acceptedKindN(ids.authority);
    const other = secondInstance();
    listing.list.mockRejectedValueOnce(new Error('registry client broke'));

    await expect(orchestrator.submit(id, ids.dorji)).rejects.toThrow('registry client broke');

    expect(await other.submit(id, ids.dorji)).toMatchObject({ outcome: 'ACTIVATED' });
  });

  it('leaves a designation that passes PENDING while the registry listing is not connected', async () => {
    const id = await acceptedKindN(ids.authority);
    const unconnected = new ActivationOrchestrator(
      service,
      checksOverRegister,
      readings,
      principal,
      new TrustRegistryListingNotConnected(),
      lock
    );

    expect(await unconnected.submit(id, ids.dorji)).toMatchObject({ outcome: 'RETRY', step: 'LISTING' });
    expect(await stateOf(id)).toEqual({ status: 'PENDING', trustRegistryEntryId: null });
    expect(await auditOf(id)).not.toContain('DESIGNATION_ACTIVATION_REFUSED');
    const [recorded] = await prisma.$queryRaw<{ actorId: string; detail: Record<string, unknown> }[]>`
      SELECT "actorId", "detail" FROM "audit_event"
      WHERE "subjectId" = ${id} AND "action" = 'DESIGNATION_ACTIVATION_RETRY'`;
    expect(recorded).toMatchObject({
      actorId: ids.dorji,
      detail: {
        step: 'LISTING',
        didMethod: 'ethr',
        checks: expect.arrayContaining([{ check: 'P5', status: 'PASSED' }])
      }
    });
  });

  it('refuses with every failed check recorded, and touches neither the principal nor the registry', async () => {
    features = { schemaCreate: true, issuance: false, verification: true };
    const id = await acceptedKindN(ids.authority);

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS', report: { passed: false } });
    expect(principal.accept).not.toHaveBeenCalled();
    expect(listing.list).not.toHaveBeenCalled();
    expect((await stateOf(id)).status).toBe('PENDING');
    expect(await auditOf(id)).toContain('DESIGNATION_ACTIVATION_REFUSED');
  });

  it('refuses while another authority holds the entity type (E5), before anything is listed', async () => {
    await activate(await accepted(ids.other));
    const id = await acceptedKindN(ids.authority);

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS' });
    expect(listing.list).not.toHaveBeenCalled();
  });

  it('puts the listing back when another authority activates first, after the checks (E20)', async () => {
    const id = await acceptedKindN(ids.authority);
    const rival = await accepted(ids.other);
    beforeListing = async (): Promise<void> => {
      await activate(rival);
    };

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'REFUSED', step: 'ACTIVATION', code: 'ALREADY_ACTIVE' });
    expect(listing.undo).toHaveBeenCalledWith(id);
    expect((await stateOf(id)).status).toBe('PENDING');
    expect((await stateOf(rival)).status).toBe('ACTIVE');
    expect(await auditOf(id)).toContain('DESIGNATION_ACTIVATION_REFUSED');
  });

  it('puts the listing back when the designation is withdrawn while it is being listed (E20)', async () => {
    const id = await acceptedKindN(ids.authority);
    beforeListing = async (): Promise<void> => {
      await service.withdraw(id, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'Not needed'
      });
    };

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'REFUSED', step: 'ACTIVATION' });
    expect(listing.undo).toHaveBeenCalledWith(id);
    expect((await stateOf(id)).status).toBe('WITHDRAWN');
  });

  it('puts the listing back when the primary DID is changed while it is being listed', async () => {
    const id = await acceptedKindN(ids.authority);
    beforeListing = async (): Promise<void> => {
      await prisma.org_agents.updateMany({ where: { orgId: ids.authority }, data: { orgDid: 'did:ethr:0xswitched' } });
    };

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'REFUSED', step: 'DID' });
    expect(listing.undo).toHaveBeenCalledWith(id);
    expect(await stateOf(id)).toEqual({ status: 'PENDING', trustRegistryEntryId: null });
  });

  describe('the activation retry job (E17)', () => {
    const MINUTE = 60 * 1000;
    let candidates: ActivationRetryCandidates;
    const unavailable = (): Error =>
      Object.assign(new Error('The service principal could not sign in.'), { code: 'UNAVAILABLE' });
    const job = (minutesLater: number): ActivationRetryScheduler => {
      const scheduler = new ActivationRetryScheduler(
        { addInterval: jest.fn(), deleteInterval: jest.fn() } as never,
        candidates,
        orchestrator,
        { log: jest.fn(), error: jest.fn() } as never
      );
      const later = minutesLater * MINUTE;
      (scheduler as unknown as { clock: () => number }).clock = (): number => Date.now() + later;
      return scheduler;
    };
    const stopped = async (submittedBy = ids.dorji): Promise<string> => {
      const id = await acceptedKindN(ids.authority);
      principal.accept.mockRejectedValueOnce(unavailable());
      expect(await orchestrator.submit(id, submittedBy)).toMatchObject({ outcome: 'RETRY', step: 'PRINCIPAL' });
      return id;
    };

    beforeAll(() => {
      candidates = new ActivationRetryCandidates(prisma as unknown as PrismaService);
    });

    const marketplace = process.env.MARKETPLACE_ENABLED;
    afterEach(() => {
      if (marketplace === undefined) {
        delete process.env.MARKETPLACE_ENABLED;
      } else {
        process.env.MARKETPLACE_ENABLED = marketplace;
      }
    });

    it('submits a stopped designation again, once the wait is over, in the name of whoever submitted it', async () => {
      const id = await stopped(ids.pema);
      expect(await candidates.list(10)).toEqual([
        { designationId: id, submittedBy: ids.pema, lastRetryAt: expect.any(Date), retries: 1 }
      ]);

      await job(4).tick();
      expect((await stateOf(id)).status).toBe('PENDING');

      await job(5).tick();

      expect(await stateOf(id)).toEqual({ status: 'ACTIVE', trustRegistryEntryId: 7 });
      const [activated] = await prisma.$queryRaw<{ actorId: string }[]>`
        SELECT "actorId" FROM "audit_event" WHERE "subjectId" = ${id} AND "action" = 'DESIGNATION_ACTIVATED'`;
      expect(activated.actorId).toBe(ids.pema);
      expect(await candidates.list(10)).toEqual([]);
    });

    it('reads one designation again by its id', async () => {
      const first = await stopped(ids.dorji);
      const second = await stopped(ids.pema);

      expect(await candidates.get(second)).toMatchObject({ designationId: second, submittedBy: ids.pema });
      expect(await candidates.get(first)).toMatchObject({ designationId: first, submittedBy: ids.dorji });
      await service.withdraw(second, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'Not needed'
      });
      expect(await candidates.get(second)).toBeNull();
    });

    it('counts the stopped submissions in a row, from the last refusal', async () => {
      const id = await stopped();
      principal.accept.mockRejectedValueOnce(unavailable());
      await orchestrator.submit(id, ids.dorji);
      expect(await candidates.list(10)).toMatchObject([{ designationId: id, retries: 2 }]);

      features = { schemaCreate: true, issuance: false, verification: true };
      expect(await orchestrator.submit(id, ids.dorji)).toMatchObject({ outcome: 'REFUSED' });
      expect(await candidates.list(10)).toEqual([]);

      features = ALL_FEATURES;
      principal.accept.mockRejectedValueOnce(unavailable());
      await orchestrator.submit(id, ids.dorji);
      expect(await candidates.list(10)).toMatchObject([{ designationId: id, retries: 1 }]);
    });

    it('keeps retrying through a marketplace outage, and marks what the job submitted (Dev, #237)', async () => {
      const id = await stopped(ids.pema);
      process.env.MARKETPLACE_ENABLED = 'true';
      marketplaceDown = true;

      await job(5).tick();

      expect((await stateOf(id)).status).toBe('PENDING');
      expect(await auditOf(id)).not.toContain('DESIGNATION_ACTIVATION_REFUSED');
      expect(await candidates.list(10)).toMatchObject([{ designationId: id, retries: 2 }]);

      marketplaceDown = false;
      await job(10).tick();

      expect((await stateOf(id)).status).toBe('ACTIVE');
      const records = await prisma.$queryRaw<{ action: string; actorId: string; detail: Record<string, unknown> }[]>`
        SELECT "action", "actorId", "detail" FROM "audit_event"
        WHERE "subjectId" = ${id} AND "action" IN ('DESIGNATION_ACTIVATION_RETRY', 'DESIGNATION_ACTIVATED')
        ORDER BY "seq"`;
      expect(records.map(({ action, actorId, detail }) => [action, actorId, detail.submittedVia])).toEqual([
        ['DESIGNATION_ACTIVATION_RETRY', ids.pema, undefined],
        ['DESIGNATION_ACTIVATION_RETRY', ids.pema, 'ACTIVATION_RETRY_JOB'],
        ['DESIGNATION_ACTIVATED', ids.pema, 'ACTIVATION_RETRY_JOB']
      ]);
      expect(records[1].detail).toMatchObject({
        step: 'CHECKS',
        checks: expect.arrayContaining([{ check: 'P5', status: 'FAILED' }])
      });
    });

    it('refuses, and stops retrying, when P5 cannot be read because no marketplace is run (Dev, #237)', async () => {
      const id = await stopped(ids.pema);
      delete process.env.MARKETPLACE_ENABLED;
      marketplaceDown = true;

      await job(5).tick();
      await job(60).tick();

      expect((await stateOf(id)).status).toBe('PENDING');
      const actions = await auditOf(id);
      expect(actions.filter((action) => 'DESIGNATION_ACTIVATION_REFUSED' === action)).toHaveLength(1);
      expect(actions.filter((action) => 'DESIGNATION_ACTIVATION_RETRY' === action)).toHaveLength(1);
      expect(await candidates.list(10)).toEqual([]);
    });

    it('marks the refusal of a submission the job made', async () => {
      const id = await stopped();
      features = { schemaCreate: true, issuance: false, verification: true };

      await job(5).tick();

      const [refusal] = await prisma.$queryRaw<{ detail: Record<string, unknown> }[]>`
        SELECT "detail" FROM "audit_event" WHERE "subjectId" = ${id} AND "action" = 'DESIGNATION_ACTIVATION_REFUSED'`;
      expect(refusal.detail).toMatchObject({ submittedVia: 'ACTIVATION_RETRY_JOB' });
    });

    it('does not submit a designation an admin refused after the list was read (Dev, #237)', async () => {
      const id = await stopped();
      const [stale] = await candidates.list(10);
      features = { schemaCreate: true, issuance: false, verification: true };
      expect(await orchestrator.submit(id, ids.dorji)).toMatchObject({ outcome: 'REFUSED' });
      features = ALL_FEATURES;
      jest.spyOn(candidates, 'list').mockResolvedValueOnce([stale]);
      const submit = jest.spyOn(orchestrator, 'submit');

      await job(60).tick();

      expect(submit).not.toHaveBeenCalled();
      submit.mockRestore();
      expect((await stateOf(id)).status).toBe('PENDING');
    });

    it('stops once the designation is withdrawn', async () => {
      const id = await stopped();
      await service.withdraw(id, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'Not needed'
      });

      const submit = jest.spyOn(orchestrator, 'submit');
      await job(60).tick();

      expect(submit).not.toHaveBeenCalled();
      submit.mockRestore();
      expect(await candidates.list(10)).toEqual([]);
      expect((await stateOf(id)).status).toBe('WITHDRAWN');
    });

    it('leaves alone a designation never submitted, one refused, and one active', async () => {
      await acceptedKindN(ids.authority);
      const active = await accepted(ids.other);
      await activate(active);
      features = { schemaCreate: true, issuance: false, verification: true };
      const refused = await accepted(ids.other);
      expect(await orchestrator.submit(refused, ids.dorji)).toMatchObject({ outcome: 'REFUSED' });

      expect(await candidates.list(10)).toEqual([]);
    });

    it('a stopped designation whose next submission is refused is not submitted again', async () => {
      const id = await stopped();
      features = { schemaCreate: true, issuance: false, verification: true };

      await job(5).tick();
      const submit = jest.spyOn(orchestrator, 'submit');
      await job(60).tick();

      expect(submit).not.toHaveBeenCalled();
      submit.mockRestore();
      expect(await auditOf(id)).toEqual(expect.arrayContaining(['DESIGNATION_ACTIVATION_REFUSED']));
      expect(await candidates.list(10)).toEqual([]);
    });
  });
});
