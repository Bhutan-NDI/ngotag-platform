/**
 * FLOW-ORG-02 AC-01 to AC-05, from the officer's acceptance to the outcome, in a migrated PostgreSQL database. The
 * platform gateway, the marketplace and the registry listing are stand-ins. Skipped unless DESIGNATIONS_TEST_DB_URL is
 * set; it TRUNCATES the tables it uses, so use a throwaway database.
 */
import { ClientProxy } from '@nestjs/microservices';
import { PrismaClient } from '@prisma/client';
import { NATSClient } from '@credebl/common/NATSClient';
import { PrismaService } from '@credebl/prisma-service';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { randomBytes, randomUUID } from 'crypto';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { ActivationChecks } from '../activation-checks';
import { ActivationLock } from '../activation-lock';
import { ActivationOrchestrator, ActivationOutcome, ListingResult } from '../activation-orchestrator';
import { PrismaActivationReadings } from '../activation-readings.repository';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationKind } from '../designations.types';
import { MarketplaceEntitlementReader } from '../marketplace-entitlements';
import { OrganisationRoleHoldings } from '../organisation-role-holdings';
import { PrincipalAcceptance, PrismaPrincipalGrants } from '../principal-acceptance';
import { PrincipalSettings } from '../principal-gateway';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }];
const LEGAL_BASIS = 'Companies Act of Bhutan 2016, section 4';
const PRINCIPAL_EMAIL = 'ndi-service@ndi.bt';
const ALL_FEATURES = { schemaCreate: true, issuance: true, verification: true };

(url ? describe : describe.skip)('FLOW-ORG-02 activation acceptance criteria — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: DesignationsService;
  let orchestrator: ActivationOrchestrator;
  let features: Record<string, boolean>;
  let duringListing: () => Promise<void>;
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
    ethr: randomUUID(),
    polygon: randomUUID(),
    notApplicable: randomUUID()
  };

  /** What the platform gateway does with an acceptance: the invitation's roles go to the principal. */
  const gateway = {
    acceptInvitation: jest.fn(async (orgId: string, invitationId: string): Promise<void> => {
      const invitation = await prisma.org_invitations.findFirstOrThrow({
        where: { id: invitationId, orgId, email: PRINCIPAL_EMAIL, status: 'pending' }
      });
      await prisma.org_invitations.update({ where: { id: invitationId }, data: { status: 'accepted' } });
      await prisma.user_org_roles.createMany({
        data: invitation.orgRoles.map((orgRoleId) => ({ userId: ids.principal, orgId, orgRoleId }))
      });
    }),
    sendProofRequest: jest.fn()
  };
  const listing = {
    list: jest.fn(async (): Promise<ListingResult> => {
      await duringListing();
      return { result: 'CONFIRMED', entryId: 7 };
    }),
    undo: jest.fn()
  };

  const setWallet = async (did: string, ledgerId: string): Promise<void> => {
    const by = { createdBy: ids.officer, lastChangedBy: ids.officer };
    await prisma.org_dids.deleteMany({ where: { orgId: ids.authority } });
    await prisma.org_agents.deleteMany({ where: { orgId: ids.authority } });
    const agent = await prisma.org_agents.create({
      data: { orgId: ids.authority, agentSpinUpStatus: 2, orgDid: did, ledgerId, ...by }
    });
    await prisma.org_dids.create({
      data: { orgId: ids.authority, orgAgentId: agent.id, did, isPrimaryDid: true, didDocument: {}, ...by }
    });
  };

  const wallet = async (): Promise<unknown> => ({
    agents: await prisma.org_agents.findMany({ orderBy: { id: 'asc' } }),
    dids: await prisma.org_dids.findMany({ orderBy: { id: 'asc' } })
  });

  /** A new authority, registered and waiting for its officer to accept. */
  const proposedToNew = async (): Promise<string> => {
    const { id } = await service.propose({
      kind: DesignationKind.NEW_ORGANISATION,
      proposedBy: ids.dorji,
      legalBasis: LEGAL_BASIS,
      scope: SCOPE,
      orgId: null
    });
    await service.approve(id, ids.pema);
    await service.linkOrganisation(id, ids.authority, ids.officer);
    return id;
  };

  /** An organisation already on the platform, its handover taken up by the official. */
  const proposedToExisting = async (): Promise<string> => {
    const { id } = await service.propose({
      kind: DesignationKind.EXISTING_ORGANISATION,
      officialEmail: 'officer@agency.bt',
      officialName: 'Karma Wangmo',
      proposedBy: ids.dorji,
      legalBasis: LEGAL_BASIS,
      scope: SCOPE,
      orgId: ids.authority
    });
    await service.approve(id, ids.pema);
    await prisma.org_invitations.updateMany({ where: { handoverOf: { some: { id } } }, data: { status: 'accepted' } });
    return id;
  };

  /** Step 1: the officer accepts, which records the invitation to NDI's principal. */
  const accepted = async (): Promise<string> => {
    const id = await proposedToNew();
    await service.accept(id, ids.officer);
    return id;
  };

  const statusOf = async (id: string): Promise<string> =>
    (await prisma.foundational_designations.findUniqueOrThrow({ where: { id } })).status;

  const principalRoles = async (): Promise<string[]> =>
    (await prisma.user_org_roles.findMany({ where: { userId: ids.principal, orgId: ids.authority } })).map(
      (row) => row.orgRoleId
    );

  const expectRefused = async (id: string, outcome: ActivationOutcome, check: string, code: string): Promise<void> => {
    expect(outcome).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS' });
    const failed = 'report' in outcome ? outcome.report.results.filter((result) => 'PASSED' !== result.status) : [];
    expect(failed.map((result) => [result.check, result.code])).toEqual([[check, code]]);
    expect(await statusOf(id)).toBe('PENDING');
    expect(await principalRoles()).toEqual([]);
    expect(gateway.acceptInvitation).not.toHaveBeenCalled();
    expect(listing.list).not.toHaveBeenCalled();
  };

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
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [
        ...[ids.root, ids.dorji, ids.pema].map((userId) => ({ userId, orgRoleId: ids.adminRole, orgId: ids.adminOrg })),
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority }
      ]
    });
    const ledger = { networkType: 'ethereum', poolConfig: '', isActive: true, networkString: '', nymTxnEndpoint: '' };
    await prisma.ledgers.createMany({
      data: [
        { id: ids.ethr, name: 'Ethereum Mainnet', indyNamespace: 'ethr:mainnet', ...ledger },
        { id: ids.polygon, name: 'Polygon Mainnet', indyNamespace: 'polygon:mainnet', ...ledger },
        { id: ids.notApplicable, name: 'NA', indyNamespace: null, ...ledger }
      ]
    });

    const db = prisma as unknown as PrismaService;
    const settings = { email: PRINCIPAL_EMAIL } as PrincipalSettings;
    service = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), settings);
    const readings = new PrismaActivationReadings(db);
    const marketplace = new MarketplaceEntitlementReader(
      {} as ClientProxy,
      { send: async () => ({ features }) } as unknown as NATSClient
    );
    // Its organisations have no Keycloak client, so P8 reads the database alone.
    const holdings = new OrganisationRoleHoldings(db, {} as ClientRegistrationService);
    orchestrator = new ActivationOrchestrator(
      service,
      new ActivationChecks(service, readings, marketplace, settings, holdings),
      readings,
      new PrincipalAcceptance(settings, new PrismaPrincipalGrants(db), gateway),
      listing,
      new ActivationLock(db)
    );
  });

  beforeEach(async () => {
    process.env.MARKETPLACE_ENABLED = 'true';
    features = ALL_FEATURES;
    duringListing = async (): Promise<void> => undefined;
    gateway.acceptInvitation.mockClear();
    listing.list.mockClear();
    await prisma.$executeRawUnsafe('TRUNCATE "foundational_designation_scopes", "foundational_designations" CASCADE');
    await prisma.org_invitations.deleteMany({});
    await prisma.user_org_roles.deleteMany({ where: { userId: ids.principal } });
    await setWallet('did:ethr:0xabc123', ids.ethr);
  });

  afterAll(async () => {
    delete process.env.MARKETPLACE_ENABLED;
    await prisma?.$disconnect();
  });

  it('AC-01: a ready designation becomes ACTIVE and the principal is a VERIFIER in the organisation', async () => {
    const id = await accepted();
    expect(await principalRoles()).toEqual([]);

    expect(await orchestrator.submit(id, ids.officer)).toMatchObject({ outcome: 'ACTIVATED' });

    expect(await statusOf(id)).toBe('ACTIVE');
    expect(await principalRoles()).toEqual([ids.verifierRole]);
  });

  it('AC-02: a did:polygon primary DID is refused with E3, and no member is added', async () => {
    await setWallet('did:polygon:0xabc123', ids.polygon);
    const id = await accepted();

    await expectRefused(id, await orchestrator.submit(id, ids.officer), 'P4', 'E3');
  });

  it('AC-03: a did:ethr on an unseeded ledger namespace is refused with E3, naming the namespace', async () => {
    await setWallet('did:ethr:sepolia:0xabc123', ids.notApplicable);
    const id = await accepted();

    const outcome = await orchestrator.submit(id, ids.officer);

    await expectRefused(id, outcome, 'P4', 'E3');
    expect(outcome).toMatchObject({ reason: expect.stringContaining('ethr:sepolia') });
  });

  it('AC-04: a missing verification entitlement is refused with E4, naming it', async () => {
    features = { ...ALL_FEATURES, verification: false };
    const id = await accepted();

    const outcome = await orchestrator.submit(id, ids.officer);

    await expectRefused(id, outcome, 'P5', 'E4');
    expect('report' in outcome && outcome.report.results.find((result) => 'P5' === result.check)).toMatchObject({
      observed: { missing: ['verification'] }
    });
  });

  it.each([
    ['a new authority, from the officer accepting', proposedToNew, false],
    ['an existing organisation, from NDI proposing', proposedToExisting, true]
  ])('AC-05: activation changes no wallet or DID row (%s)', async (_name, propose, fromProposal) => {
    const atProposal = await wallet();
    const id = await propose();
    const before = fromProposal ? atProposal : await wallet();
    duringListing = async (): Promise<void> => expect(await wallet()).toEqual(before);

    await service.accept(id, ids.officer);
    expect(await orchestrator.submit(id, ids.officer)).toMatchObject({ outcome: 'ACTIVATED' });

    expect(listing.list).toHaveBeenCalledTimes(1);
    expect(await wallet()).toEqual(before);
  });
});
