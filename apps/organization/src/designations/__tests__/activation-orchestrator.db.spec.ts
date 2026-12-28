/**
 * The orchestrator over the real register, checks and readings in a migrated PostgreSQL database; the principal, the
 * entitlements and the registry listing are fakes, except in the last block, which lists through the real sync component
 * over an in-memory registry. Skipped unless DESIGNATIONS_TEST_DB_URL is set; it TRUNCATES the
 * tables it uses, so use a throwaway database.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { TrustRegistryDidOfAnotherOrganisationError } from '@credebl/trust-registry';
import { randomBytes, randomUUID } from 'crypto';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { ActivationChecks } from '../activation-checks';
import { ActivationOrchestrator, ListingResult, UndoResult } from '../activation-orchestrator';
import { PrismaActivationReadings } from '../activation-readings.repository';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationKind, DesignationWithdrawReason } from '../designations.types';
import { OrganisationRoleHoldings } from '../organisation-role-holdings';
import { TrustRegistryListingNotConnected } from '../trust-registry-listing-not-connected';
import { TrustRegistryDesignationListing } from '../trust-registry-designation-listing';
import { TrustRegistryListings } from '../trust-registry-listings';
import { TrustRegistrySync } from '../trust-registry-sync';
import { FakeRegistry } from './fake-trust-registry';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }];
const PRINCIPAL_EMAIL = 'ndi-service@ndi.bt';
const ALL_FEATURES = { schemaCreate: true, issuance: true, verification: true };

(url ? describe : describe.skip)('activation orchestrator — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: DesignationsService;
  let orchestrator: ActivationOrchestrator;
  let readings: PrismaActivationReadings;
  let checksOverRegister: ActivationChecks;
  let beforeListing: () => Promise<void> = async (): Promise<void> => undefined;
  const listing = { list: jest.fn(), undo: jest.fn() };
  const principal = { accept: jest.fn() };
  let features: Record<string, boolean> = ALL_FEATURES;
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
      { features: async (): Promise<Record<string, boolean>> => features },
      { email: PRINCIPAL_EMAIL },
      // Its organisations have no Keycloak client, so P8 reads the database alone.
      new OrganisationRoleHoldings(db, {} as ClientRegistrationService)
    );
    orchestrator = new ActivationOrchestrator(service, checksOverRegister, readings, principal, listing);
  });

  beforeEach(async () => {
    features = ALL_FEATURES;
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

  it('keeps the listing when two instances activate the same designation at once', async () => {
    const id = await acceptedKindN(ids.authority);
    const other = new ActivationOrchestrator(service, checksOverRegister, readings, principal, listing);
    let arrived = 0;
    let release: () => void;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    beforeListing = async (): Promise<void> => {
      arrived += 1;
      if (2 === arrived) {
        release();
      }
      await both;
    };

    const results = await Promise.all([orchestrator.submit(id, ids.dorji), other.submit(id, ids.dorji)]);

    expect(results.map((result) => result.outcome).sort()).toEqual(['ACTIVATED', 'ALREADY_ACTIVE']);
    expect(listing.undo).not.toHaveBeenCalled();
    expect((await stateOf(id)).status).toBe('ACTIVE');
  });

  it('leaves a designation that passes PENDING while the registry listing is not connected', async () => {
    const id = await acceptedKindN(ids.authority);
    const unconnected = new ActivationOrchestrator(
      service,
      checksOverRegister,
      readings,
      principal,
      new TrustRegistryListingNotConnected()
    );

    expect(await unconnected.submit(id, ids.dorji)).toMatchObject({ outcome: 'RETRY', step: 'LISTING' });
    expect(await stateOf(id)).toEqual({ status: 'PENDING', trustRegistryEntryId: null });
    expect(await auditOf(id)).not.toContain('DESIGNATION_ACTIVATION_REFUSED');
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
    expect(listing.undo).toHaveBeenCalledWith(id, ids.dorji);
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
    expect(listing.undo).toHaveBeenCalledWith(id, ids.dorji);
    expect((await stateOf(id)).status).toBe('WITHDRAWN');
  });

  it('puts the listing back when the primary DID is changed while it is being listed', async () => {
    const id = await acceptedKindN(ids.authority);
    beforeListing = async (): Promise<void> => {
      await prisma.org_agents.updateMany({ where: { orgId: ids.authority }, data: { orgDid: 'did:ethr:0xswitched' } });
    };

    const result = await orchestrator.submit(id, ids.dorji);

    expect(result).toMatchObject({ outcome: 'REFUSED', step: 'DID' });
    expect(listing.undo).toHaveBeenCalledWith(id, ids.dorji);
    expect(await stateOf(id)).toEqual({ status: 'PENDING', trustRegistryEntryId: null });
  });

  describe('step 4a through the sync component (EW-FLOW4-SD §7.2, §7.3)', () => {
    let registry: FakeRegistry;
    let listed: ActivationOrchestrator;

    beforeEach(async () => {
      await prisma.$executeRawUnsafe('TRUNCATE "trust_registry_listing_claims", "trust_registry_listings"');
      registry = new FakeRegistry();
      const db = prisma as unknown as PrismaService;
      listed = new ActivationOrchestrator(
        service,
        checksOverRegister,
        readings,
        principal,
        new TrustRegistryDesignationListing(new TrustRegistrySync(new TrustRegistryListings(db), registry), service)
      );
    });

    const listingOf = (): Promise<{
      action: string;
      endAction: string | null;
      endedAt: Date | null;
      createdBy: string;
    }> =>
      prisma.trust_registry_listings.findFirstOrThrow({
        where: { publishingDid: readyAgent.orgDid },
        select: { action: true, endAction: true, endedAt: true, createdBy: true }
      });

    it('activates with the entry it created, recording the submitter on the claim of the designation', async () => {
      const id = await acceptedKindN(ids.authority);

      expect(await listed.submit(id, ids.dorji)).toMatchObject({ outcome: 'ACTIVATED' });

      const entry = registry.entryFor(readyAgent.orgDid);
      expect(entry).toMatchObject({ orgName: 'Royal Registry', status: 'CURRENT' });
      expect(await stateOf(id)).toEqual({ status: 'ACTIVE', trustRegistryEntryId: entry?.id });
      expect(await listingOf()).toMatchObject({ action: 'CREATE', endAction: null, createdBy: ids.dorji });
      expect(await prisma.trust_registry_listing_claims.findFirstOrThrow({ where: { callerId: id } })).toMatchObject({
        callerKind: 'DESIGNATION',
        createdBy: ids.dorji,
        releasedAt: null
      });
    });

    it('sets the entry it created to TERMINATED when the primary DID changes while it is listed (E20)', async () => {
      const id = await acceptedKindN(ids.authority);
      registry.onWrite = async (): Promise<void> => {
        registry.onWrite = null;
        await prisma.org_agents.updateMany({
          where: { orgId: ids.authority },
          data: { orgDid: 'did:ethr:0xswitched' }
        });
      };

      expect(await listed.submit(id, ids.dorji)).toMatchObject({ outcome: 'REFUSED', step: 'DID' });

      expect(registry.entryFor(readyAgent.orgDid)?.status).toBe('TERMINATED');
      expect(await listingOf()).toMatchObject({ endAction: 'UNDO', endedAt: expect.any(Date) });
      expect(await stateOf(id)).toEqual({ status: 'PENDING', trustRegistryEntryId: null });
    });

    it('refuses with E18 when the registry holds the DID for another organisation, and writes nothing', async () => {
      const id = await acceptedKindN(ids.authority);
      registry.failures.create = [new TrustRegistryDidOfAnotherOrganisationError(400)];

      expect(await listed.submit(id, ids.dorji)).toMatchObject({ outcome: 'REFUSED', step: 'LISTING', code: 'E18' });

      expect(registry.entries.size).toBe(0);
      expect((await stateOf(id)).status).toBe('PENDING');
      expect(await auditOf(id)).toContain('DESIGNATION_ACTIVATION_REFUSED');
    });
  });
});
