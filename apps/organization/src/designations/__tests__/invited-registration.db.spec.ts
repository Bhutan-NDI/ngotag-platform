/**
 * Registering the organisation an accepted invitation names, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts for one way to make it).
 */
import { PrismaClient } from '@prisma/client';
import { RpcException } from '@nestjs/microservices';
import { PrismaService } from '@credebl/prisma-service';
import { UserOrgRolesService } from '@credebl/user-org-roles';
import { randomBytes, randomUUID } from 'crypto';
import { UserOrgRolesRepository } from '../../../../../libs/user-org-roles/repositories';
import { OrganizationRepository } from '../../../repositories/organization.repository';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { OrganizationService } from '../../organization.service';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationKind, DesignationWithdrawReason } from '../designations.types';
import { InvitedRegistrationService } from '../invited-registration.service';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

(url ? describe : describe.skip)('registering an invited organisation — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: InvitedRegistrationService;
  let designations: DesignationsService;
  let organizations: OrganizationService;
  const previousLimit = process.env.MAX_ORG_LIMIT;
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    official: randomUUID(),
    stranger: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    adminOrg: randomUUID()
  };
  const keycloak = {
    getManagementToken: jest.fn(async () => 'token'),
    createClient: jest.fn(),
    createClientRole: jest.fn(),
    getClientSpecificRoles: jest.fn(async () => ({ id: randomUUID(), name: 'owner' })),
    createUserClientRole: jest.fn(),
    fetchClientDetails: jest.fn(async () => []),
    deleteClient: jest.fn()
  };

  const invite = async (orgName: string): Promise<{ id: string; designationId: string }> => {
    const { id: designationId } = await designations.propose({
      kind: DesignationKind.NEW_ORGANISATION,
      proposedBy: ids.dorji,
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }]
    });
    await designations.approve(designationId, ids.pema);
    await designations.acceptByInvitation(designationId, ids.official);
    const { id } = await prisma.organisation_invitations.create({
      data: {
        createdBy: ids.dorji,
        lastChangedBy: ids.official,
        kind: 'ORGANISATION',
        email: 'official@agency.gov.bt',
        status: 'ACCEPTED',
        orgName,
        purpose: 'FOUNDATIONAL_ISSUER',
        designationId,
        requiresApproval: true,
        approvedBy: ids.pema,
        approvedAt: new Date(),
        acceptedBy: ids.official,
        acceptedAt: new Date()
      }
    });
    return { id, designationId };
  };

  const register = (invitationId: string, name: string, by = ids.official): Promise<{ id: string }> =>
    service.register({ invitationId, name, description: 'Registers companies' }, by, `kc-${by}`);

  const linked = async (invitation: { id: string; designationId: string }): Promise<(string | null)[]> => {
    const row = await prisma.organisation_invitations.findUniqueOrThrow({
      where: { id: invitation.id },
      include: { designation: true }
    });
    return [row.registeredOrgId, row.designation?.orgId ?? null];
  };

  const refused = async (work: Promise<unknown>, statusCode: number): Promise<void> => {
    const error = await work.then(
      () => undefined,
      (e) => e
    );
    expect(error).toBeInstanceOf(RpcException);
    expect(error.getError()).toMatchObject({ statusCode });
  };

  beforeAll(async () => {
    process.env.MAX_ORG_LIMIT = '10';
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "organisation_invitations", "foundational_designation_scopes", "foundational_designations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.root, email: 'root@ndi.bt', isEmailVerified: true, isRootAccount: true },
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true },
        { id: ids.official, email: 'official@agency.gov.bt', isEmailVerified: true },
        { id: ids.stranger, email: 'stranger@example.bt', isEmailVerified: true }
      ]
    });
    await prisma.user_identity_anchor.createMany({
      data: [ids.dorji, ids.pema, ids.official].map((userId) => ({
        userId,
        anchor: randomBytes(32),
        keyVersion: 'test-key',
        verifiedName: 'Test Person'
      }))
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' },
        { id: ids.ownerRole, name: 'owner', description: 'Owner' }
      ]
    });
    await prisma.organisation.create({
      data: { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.root, lastChangedBy: ids.root }
    });
    await prisma.user_org_roles.createMany({
      data: [ids.dorji, ids.pema].map((userId) => ({ userId, orgRoleId: ids.adminRole, orgId: ids.adminOrg }))
    });

    const db = prisma as unknown as PrismaService;
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never;
    const userOrgRoles = new UserOrgRolesService(new UserOrgRolesRepository(db, logger));
    const repository = new OrganizationRepository(db, logger, userOrgRoles);
    designations = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), {
      email: null
    });
    organizations = new OrganizationService(
      db,
      {} as never,
      {} as never,
      repository,
      { getRole: async () => ({ id: ids.ownerRole }) } as never,
      userOrgRoles,
      {} as never,
      { createActivity: jest.fn() } as never,
      logger,
      {} as never,
      keycloak as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    service = new InvitedRegistrationService(
      db,
      organizations,
      repository,
      designations,
      keycloak as never,
      userOrgRoles
    );
  });

  beforeEach(() => {
    keycloak.createClient.mockReset().mockImplementation(async (_name: string, orgId: string) => ({
      clientId: orgId,
      idpId: randomUUID(),
      clientSecret: 'secret'
    }));
  });

  afterAll(async () => {
    if (previousLimit === undefined) {
      delete process.env.MAX_ORG_LIMIT;
    } else {
      process.env.MAX_ORG_LIMIT = previousLimit;
    }
    await prisma?.$disconnect();
  });

  it('makes the official its owner and records it on the invitation and the designation, audited', async () => {
    const invitation = await invite('Royal Registry');
    const org = await register(invitation.id, 'Royal Registry');

    expect(await linked(invitation)).toEqual([org.id, org.id]);
    expect(await prisma.user_org_roles.findMany({ where: { orgId: org.id } })).toEqual([
      expect.objectContaining({ userId: ids.official, orgRoleId: ids.ownerRole })
    ]);
    const audit = await prisma.$queryRaw<{ action: string }[]>`
      SELECT "action" FROM "audit_event" WHERE "subjectId" = ${invitation.designationId} ORDER BY "seq"`;
    expect(audit.map((row) => row.action)).toContain('DESIGNATION_ORGANISATION_LINKED');
  });

  it('registers one organisation when two requests arrive together, and none after that', async () => {
    const invitation = await invite('Business Registry');
    const results = await Promise.allSettled([
      register(invitation.id, 'Business Registry'),
      register(invitation.id, 'Business Registry')
    ]);

    expect(results.filter((result) => 'fulfilled' === result.status)).toHaveLength(1);
    await refused(register(invitation.id, 'Business Registry'), 409);
    expect(await prisma.organisation.count({ where: { name: 'Business Registry' } })).toBe(1);
  });

  it('refuses anyone who did not accept the invitation, and leaves no organisation behind', async () => {
    const invitation = await invite('Land Registry');
    await refused(register(invitation.id, 'Land Registry', ids.stranger), 403);
    await refused(register(invitation.id, 'Some Other Company'), 400);
    expect(await prisma.organisation.count({ where: { name: { in: ['Land Registry', 'Some Other Company'] } } })).toBe(
      0
    );
    expect(await linked(invitation)).toEqual([null, null]);
  });

  it('rolls the organisation back when NDI withdraws the designation as it is registered', async () => {
    const invitation = await invite('Tax Registry');
    const create = jest.spyOn(OrganizationRepository.prototype, 'checkOrganizationSlugExist');
    create.mockImplementationOnce(async () => {
      await designations.withdraw(invitation.designationId, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        reason: 'Wrong agency',
        withdrawnBy: ids.dorji
      });
      return null;
    });
    await refused(register(invitation.id, 'Tax Registry'), 409);
    create.mockRestore();
    expect(await prisma.organisation.count({ where: { name: 'Tax Registry' } })).toBe(0);
    expect(await linked(invitation)).toEqual([null, null]);
  });

  it('keeps the organisation when Keycloak fails, and the next request finishes the same one', async () => {
    const invitation = await invite('Trade Registry');
    keycloak.createClient.mockRejectedValueOnce(new Error('Keycloak is down'));
    await refused(register(invitation.id, 'Trade Registry'), 500);

    const [orgId] = await linked(invitation);
    expect(orgId).toEqual(expect.any(String));
    const org = await register(invitation.id, 'Trade Registry');

    expect(org.id).toBe(orgId);
    expect(await prisma.organisation.count({ where: { name: 'Trade Registry' } })).toBe(1);
    expect(await prisma.organisation.findUnique({ where: { id: org.id }, select: { idpId: true } })).toEqual({
      idpId: expect.any(String)
    });
    expect(await prisma.user_org_roles.count({ where: { orgId: org.id, userId: ids.official } })).toBe(1);
  });

  it('finishes when the failed attempt had already made the official its owner', async () => {
    const invitation = await invite('Labour Registry');
    const ownerRows = async (): Promise<number> =>
      prisma.user_org_roles.count({
        where: { userId: ids.official, organisation: { name: 'Labour Registry' } }
      });
    keycloak.createUserClientRole.mockImplementationOnce(async () => {
      while (0 === (await ownerRows())) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('Keycloak is down');
    });
    await refused(register(invitation.id, 'Labour Registry'), 500);
    expect(await ownerRows()).toBe(1);

    const org = await register(invitation.id, 'Labour Registry');
    expect(await linked(invitation)).toEqual([org.id, org.id]);
    expect(await ownerRows()).toBe(1);
  });

  it('registers another invitation while the first is still being set up', async () => {
    const [first, second] = [await invite('Forest Registry'), await invite('Water Registry')];
    keycloak.createClient.mockImplementationOnce(async (_name: string, orgId: string) => {
      await register(second.id, 'Water Registry');
      return { clientId: orgId, idpId: randomUUID(), clientSecret: 'secret' };
    });
    const org = await register(first.id, 'Forest Registry');

    expect(await linked(first)).toEqual([org.id, org.id]);
    expect(await linked(second)).toEqual([expect.any(String), expect.any(String)]);
  });

  it('keeps the client a retry made when the first attempt ends after it', async () => {
    const invitation = await invite('Mines Registry');
    keycloak.createClient.mockRejectedValueOnce(new Error('Keycloak is down'));
    await refused(register(invitation.id, 'Mines Registry'), 500);
    const [orgId] = await linked(invitation);
    const org = await prisma.organisation.findUniqueOrThrow({ where: { id: orgId } });
    const dto = { name: org.name, description: org.description };

    // The first attempt gets its client, then the retry replaces it before the first attempt can save.
    keycloak.createClient.mockImplementationOnce(async () => {
      await register(invitation.id, 'Mines Registry');
      return { clientId: orgId, idpId: 'deleted-client', clientSecret: 'secret' };
    });
    await expect(
      organizations.completeRegistration({ ...org }, dto, ids.official, `kc-${ids.official}`)
    ).rejects.toThrow('Unable to create client');

    const saved = await prisma.organisation.findUniqueOrThrow({ where: { id: orgId } });
    expect(saved.idpId).toEqual(expect.any(String));
    expect(saved.idpId).not.toBe('deleted-client');
  });

  it('lets a retry replace a client the first attempt saved while the retry was running', async () => {
    const invitation = await invite('Roads Registry');
    keycloak.createClient.mockRejectedValueOnce(new Error('Keycloak is down'));
    await refused(register(invitation.id, 'Roads Registry'), 500);
    const [orgId] = await linked(invitation);

    keycloak.createClient.mockImplementationOnce(async () => {
      await prisma.organisation.update({ where: { id: orgId }, data: { idpId: 'deleted-client' } });
      return { clientId: orgId, idpId: 'current-client', clientSecret: 'secret' };
    });
    await register(invitation.id, 'Roads Registry');
    expect((await prisma.organisation.findUniqueOrThrow({ where: { id: orgId } })).idpId).toBe('current-client');
  });
});
