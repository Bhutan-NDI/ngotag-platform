/**
 * Removing and restoring NDI's access against a real, migrated PostgreSQL database, with Keycloak and email replaced.
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set; it truncates tables, so use only a throwaway database.
 */
import { HttpException, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { randomUUID } from 'crypto';
import { ActivationOrchestrator } from '../activation-orchestrator';
import { DesignationDecisionsService } from '../designation-decisions.service';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationErrorCode, DesignationStatus } from '../designations.types';
import { NdiAccessService } from '../ndi-access.service';
import { PrincipalAcceptance, PrismaPrincipalGrants } from '../principal-acceptance';
import { PrincipalGatewayRefusedError, PrincipalGatewayUnavailableError } from '../principal-gateway';

const url = process.env.DESIGNATIONS_TEST_DB_URL;
const PRINCIPAL = 'ndi-service@ndi.bt';

(url ? describe : describe.skip)("removing and restoring NDI's access — PostgreSQL", () => {
  let prisma: PrismaClient;
  let access: NdiAccessService;
  let register: DesignationsService;
  let decisions: DesignationDecisionsService;
  const keycloak = { getManagementToken: jest.fn(), getUserClientRoles: jest.fn(), removeUserClientRoles: jest.fn() };
  const gateway = { acceptInvitation: jest.fn(), sendProofRequest: jest.fn() };
  const notifier = {
    ndiAccessGranted: jest.fn(),
    declined: jest.fn(),
    ndiAccessRemoved: jest.fn(),
    nextDraftWanted: jest.fn()
  };
  const ids = {
    dorji: randomUUID(),
    pema: randomUUID(),
    officer: randomUUID(),
    principal: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    verifierRole: randomUUID(),
    memberRole: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID()
  };
  let designationId: string;

  const TRUNCATE =
    'TRUNCATE "adoption_authorisations", "adopted_proof_requests", "proof_request_drafts", "foundational_designation_scopes", "foundational_designations", "org_invitations", "user_org_roles" CASCADE';

  const ACTIVATION = { publishingDid: 'did:ethr:0x1234', didMethodAtActivation: 'ethr', trustRegistryEntryId: 7 };

  /** Accepted by the authority and waiting to be activated, one step at a time as the database's trigger requires. */
  const acceptedDesignation = async (entityType: string): Promise<string> => {
    const now = new Date();
    const { id } = await prisma.foundational_designations.create({
      data: {
        kind: 'NEW_ORGANISATION',
        createdBy: ids.dorji,
        lastChangedBy: ids.dorji,
        legalBasis: 'Act 12, section 3',
        scope: { create: [{ entityType, credentialType: `${entityType}-registration`, createdBy: ids.dorji }] }
      }
    });
    const steps = [
      { approvedBy: ids.pema, approvedAt: now },
      { acceptedBy: ids.officer, acceptedAt: now },
      { orgId: ids.authority }
    ];
    for (const data of steps) {
      await prisma.foundational_designations.update({ where: { id }, data });
    }
    return id;
  };

  const activeDesignation = async (entityType: string): Promise<string> => {
    const id = await acceptedDesignation(entityType);
    const now = new Date();
    await prisma.foundational_designations.update({
      where: { id },
      data: { ...ACTIVATION, status: 'ACTIVE', activatedAt: now, effectiveFrom: now }
    });
    return id;
  };

  const adopt = async (designation: string, entityType: string): Promise<void> => {
    const by = { createdBy: ids.officer, designationId: designation, entityType };
    const draft = await prisma.proof_request_drafts.create({
      data: {
        ...by,
        createdBy: ids.dorji,
        requestDefinition: { id: 'request' },
        purpose: 'To confirm who represents the company.',
        agreementReference: 'AGR-1',
        reviewedBy: 'Tech Lead',
        reviewedAt: new Date('2027-01-04')
      }
    });
    await prisma.adopted_proof_requests.create({
      data: {
        ...by,
        lastChangedBy: ids.officer,
        version: 1,
        requestDefinition: { id: 'request' },
        purpose: 'To confirm who represents the company.',
        draftId: draft.id,
        adoptedBy: ids.officer,
        adoptedAt: new Date()
      }
    });
    await prisma.adoption_authorisations.create({
      data: {
        ...by,
        lastChangedBy: ids.officer,
        principalUserId: ids.principal,
        permittedPurpose: 'Entity onboarding',
        grantedBy: ids.officer,
        grantedAt: new Date()
      }
    });
  };

  /** What the platform does when a member invitation is accepted, without the gateway and Keycloak. */
  const acceptInvitation = (orgId: string, id: string): Promise<void> =>
    prisma.$transaction(async (tx) => {
      const { count } = await tx.org_invitations.updateMany({
        where: { id, status: 'pending' },
        data: { status: 'accepted' }
      });
      if (!count) {
        throw new PrincipalGatewayRefusedError(409, 'already accepted');
      }
      await tx.user_org_roles.create({ data: { userId: ids.principal, orgRoleId: ids.verifierRole, orgId } });
    });

  const principalRoles = (orgId: string): Promise<number> =>
    prisma.user_org_roles.count({ where: { orgId, userId: ids.principal } });

  const actionsOn = async (subjectId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ action: string }[]>`
        SELECT "action" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`
    ).map((row) => row.action);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(TRUNCATE);
    await prisma.$executeRawUnsafe('TRUNCATE "org_roles", "organisation", "user" CASCADE');
    await prisma.user.createMany({
      data: [
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true },
        { id: ids.officer, email: 'officer@agency.bt', isEmailVerified: true },
        { id: ids.principal, email: PRINCIPAL, isEmailVerified: true, keycloakUserId: 'kc-principal' }
      ]
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' },
        { id: ids.ownerRole, name: 'owner', description: 'Owner' },
        { id: ids.verifierRole, name: 'verifier', description: 'Verifier' },
        { id: ids.memberRole, name: 'member', description: 'Member' }
      ]
    });
    const by = { createdBy: ids.dorji, lastChangedBy: ids.dorji };
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', ...by },
        { id: ids.authority, name: 'Royal Registry', idpId: 'idp-1', ...by },
        { id: ids.other, name: 'Other Registry', ...by }
      ]
    });
    const db = prisma as unknown as PrismaService;
    const principal = { email: PRINCIPAL };
    const store = new PrismaDesignationStore(db);
    const logger = new Logger('test');
    const identity = { isConfirmed: async (): Promise<boolean> => true };
    register = new DesignationsService(store, identity, principal);
    // These tests activate by hand, so acceptance submits to nothing.
    const activation = { submit: async (): Promise<unknown> => ({ outcome: 'RETRY', step: 'LISTING' }) };
    decisions = new DesignationDecisionsService(
      register,
      notifier,
      principal,
      logger,
      activation as unknown as ActivationOrchestrator
    );
    const settings = { email: PRINCIPAL, password: 'unused', gatewayUrl: 'http://gateway', timeoutMs: 1000 };
    const acceptance = new PrincipalAcceptance(settings, new PrismaPrincipalGrants(db), gateway);
    acceptance.wait = async (): Promise<void> => undefined;
    access = new NdiAccessService(
      db,
      store,
      decisions,
      keycloak as never,
      notifier,
      principal,
      logger,
      identity,
      acceptance
    );
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    keycloak.getManagementToken.mockResolvedValue('token');
    keycloak.getUserClientRoles.mockResolvedValue([{ id: 'kc-verifier', name: 'verifier' }]);
    gateway.acceptInvitation.mockImplementation(acceptInvitation);
    await prisma.$executeRawUnsafe(TRUNCATE);
    await prisma.user_org_roles.createMany({
      data: [
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.principal, orgRoleId: ids.verifierRole, orgId: ids.authority },
        { userId: ids.principal, orgRoleId: ids.memberRole, orgId: ids.authority },
        { userId: ids.principal, orgRoleId: ids.verifierRole, orgId: ids.other }
      ]
    });
    designationId = await activeDesignation('company');
    await adopt(designationId, 'company');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('ends the membership and the authorisation, and keeps the designation and what was adopted', async () => {
    const view = await access.remove(ids.officer, ids.authority, designationId);

    expect(view).toMatchObject({ status: 'ACTIVE', ndiAccessGranted: false });
    expect(await principalRoles(ids.authority)).toBe(0);
    expect(await principalRoles(ids.other)).toBe(1);
    expect(await prisma.adoption_authorisations.findMany()).toEqual([
      expect.objectContaining({ status: 'WITHDRAWN', withdrawnBy: ids.officer, withdrawnAt: expect.any(Date) })
    ]);
    expect(await prisma.adopted_proof_requests.findMany()).toEqual([expect.objectContaining({ status: 'ACTIVE' })]);
    expect(await actionsOn(designationId)).toEqual(['DESIGNATION_NDI_ACCESS_REMOVED']);
    const [{ detail }] = await prisma.$queryRaw<{ detail: Record<string, unknown> }[]>`
      SELECT "detail" FROM "audit_event" WHERE "subjectId" = ${designationId}`;
    expect(detail).toMatchObject({ withdrawn: [{ entityType: 'company', version: 1 }] });
  });

  it('ends in the same state through the members list', async () => {
    expect(await access.removeMember(ids.officer, ids.authority, ids.principal)).toBe(true);

    expect(await principalRoles(ids.authority)).toBe(0);
    expect(await prisma.adoption_authorisations.findMany()).toEqual([
      expect.objectContaining({ status: 'WITHDRAWN', withdrawnBy: ids.officer })
    ]);
    expect(await prisma.adopted_proof_requests.count({ where: { status: 'ACTIVE' } })).toBe(1);
    expect(await actionsOn(designationId)).toEqual(['DESIGNATION_NDI_ACCESS_REMOVED']);
  });

  it('leaves other members, and organisations without an active designation, to the ordinary role change', async () => {
    expect(await access.removeMember(ids.officer, ids.authority, ids.officer)).toBe(false);
    expect(await access.removeMember(ids.officer, ids.other, ids.principal)).toBe(false);
    expect(await principalRoles(ids.other)).toBe(1);
  });

  it('ends the authorisations of the other designation of the organisation too', async () => {
    const second = await activeDesignation('partnership');
    await adopt(second, 'partnership');

    await access.remove(ids.officer, ids.authority, designationId);

    expect(await prisma.adoption_authorisations.count({ where: { status: 'ACTIVE' } })).toBe(0);
    expect(await actionsOn(second)).toEqual(['DESIGNATION_NDI_ACCESS_REMOVED']);
  });

  it('records the removal on an accepted designation that is not active yet, and leaves it pending', async () => {
    const waiting = await acceptedDesignation('partnership');

    await access.remove(ids.officer, ids.authority, designationId);

    expect(await actionsOn(waiting)).toEqual(['DESIGNATION_NDI_ACCESS_REMOVED']);
    expect((await register.get(waiting)).status).toBe(DesignationStatus.PENDING);
    const [[told]] = notifier.ndiAccessRemoved.mock.calls;
    expect(told.map(({ id }: { id: string }) => id).sort()).toEqual([designationId, waiting].sort());
  });

  it('refuses an activation that was submitted while the removal was running', async () => {
    const waiting = await acceptedDesignation('partnership');
    let activation: Promise<unknown>;
    keycloak.removeUserClientRoles.mockImplementationOnce(async () => {
      activation = register.activate(waiting, ACTIVATION, ids.dorji).catch((error: unknown) => error);
      // Long enough for the activation to reach the lock this removal holds.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    await access.remove(ids.officer, ids.authority, designationId);

    expect(await activation).toMatchObject({ code: DesignationErrorCode.NOT_ACCEPTED });
    expect((await register.get(waiting)).status).toBe(DesignationStatus.PENDING);
  });

  it('revokes an invitation the service account has not answered', async () => {
    const invitation = await prisma.org_invitations.create({
      data: {
        email: PRINCIPAL,
        userId: ids.officer,
        orgId: ids.authority,
        orgRoles: [ids.verifierRole],
        status: 'pending',
        createdBy: ids.officer,
        lastChangedBy: ids.officer
      }
    });

    await access.remove(ids.officer, ids.authority, designationId);

    expect(await prisma.org_invitations.count()).toBe(0);
    expect(await actionsOn(invitation.id)).toEqual(['ORG_MEMBER_INVITATION_REVOKED']);
  });

  it('changes nothing when Keycloak fails, and succeeds when tried again', async () => {
    keycloak.removeUserClientRoles.mockRejectedValueOnce(new Error('down'));

    await expect(access.remove(ids.officer, ids.authority, designationId)).rejects.toMatchObject({
      code: DesignationErrorCode.IDENTITY_PROVIDER_UNAVAILABLE
    });
    expect(await principalRoles(ids.authority)).toBe(2);
    expect(await prisma.adoption_authorisations.count({ where: { status: 'ACTIVE' } })).toBe(1);
    expect(await actionsOn(designationId)).toEqual([]);

    await access.remove(ids.officer, ids.authority, designationId);
    expect(await principalRoles(ids.authority)).toBe(0);
  });

  it('succeeds when the account is no longer in Keycloak', async () => {
    keycloak.getUserClientRoles.mockRejectedValue(
      new HttpException({ statusCode: 404, error: { error: 'User not found' } }, 404)
    );

    await access.remove(ids.officer, ids.authority, designationId);

    expect(await principalRoles(ids.authority)).toBe(0);
    expect(await prisma.adoption_authorisations.count({ where: { status: 'ACTIVE' } })).toBe(0);
  });

  describe('restoring it', () => {
    const authorisations = (): Promise<{ status: string; grantedBy: string; permittedPurpose: string }[]> =>
      prisma.adoption_authorisations.findMany({
        select: { status: true, grantedBy: true, permittedPurpose: true },
        orderBy: { grantedAt: 'asc' }
      });

    it.each([
      ['its own control', (): Promise<unknown> => access.remove(ids.officer, ids.authority, designationId)],
      ['the members list', (): Promise<unknown> => access.removeMember(ids.officer, ids.authority, ids.principal)]
    ])('undoes a removal made through %s, and keeps the withdrawn row (AC-11)', async (_name, remove) => {
      await remove();

      const view = await access.restore(ids.officer, ids.authority, designationId);

      expect(view).toMatchObject({ status: 'ACTIVE', ndiAccessGranted: true });
      expect(await prisma.user_org_roles.findMany({ where: { orgId: ids.authority, userId: ids.principal } })).toEqual([
        expect.objectContaining({ orgRoleId: ids.verifierRole })
      ]);
      const kept = { grantedBy: ids.officer, permittedPurpose: 'Entity onboarding' };
      expect(await authorisations()).toEqual([
        { ...kept, status: 'WITHDRAWN' },
        { ...kept, status: 'ACTIVE' }
      ]);
      expect(await prisma.adopted_proof_requests.findMany()).toEqual([
        expect.objectContaining({ status: 'ACTIVE', version: 1 })
      ]);
      expect(await actionsOn(designationId)).toEqual([
        'DESIGNATION_NDI_ACCESS_REMOVED',
        'DESIGNATION_NDI_ACCESS_RESTORED'
      ]);
    });

    it('authorises the other designation of the organisation too, but nothing that is no longer adopted', async () => {
      const second = await activeDesignation('partnership');
      await adopt(second, 'partnership');
      await access.remove(ids.officer, ids.authority, designationId);
      await prisma.adopted_proof_requests.updateMany({
        where: { designationId },
        data: { status: 'WITHDRAWN', withdrawnBy: ids.officer, withdrawnAt: new Date() }
      });

      await access.restore(ids.officer, ids.authority, designationId);

      const active = await prisma.adoption_authorisations.findMany({ where: { status: 'ACTIVE' } });
      expect(active.map((row) => row.designationId)).toEqual([second]);
    });

    it('shows the access as missing while NDI has not accepted, and finishes when submitted again', async () => {
      await access.remove(ids.officer, ids.authority, designationId);
      gateway.acceptInvitation.mockRejectedValueOnce(new PrincipalGatewayUnavailableError('503'));
      gateway.acceptInvitation.mockRejectedValueOnce(new PrincipalGatewayUnavailableError('503'));
      gateway.acceptInvitation.mockRejectedValueOnce(new PrincipalGatewayUnavailableError('503'));

      await expect(access.restore(ids.officer, ids.authority, designationId)).rejects.toMatchObject({
        code: DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED
      });
      const [view] = await decisions.list(ids.officer, ids.authority);
      expect(view.ndiAccessGranted).toBe(false);
      expect(await prisma.adoption_authorisations.count({ where: { status: 'ACTIVE' } })).toBe(0);

      await access.restore(ids.officer, ids.authority, designationId);
      expect(await prisma.org_invitations.count()).toBe(1);
      expect(await prisma.adoption_authorisations.count({ where: { status: 'ACTIVE' } })).toBe(1);
    });

    it('records the restore on the next submit when NDI joined too late for the first, with nothing adopted', async () => {
      await access.remove(ids.officer, ids.authority, designationId);
      await prisma.adopted_proof_requests.updateMany({
        where: { designationId },
        data: { status: 'WITHDRAWN', withdrawnBy: ids.officer, withdrawnAt: new Date() }
      });
      gateway.acceptInvitation.mockRejectedValue(new PrincipalGatewayUnavailableError('timeout'));
      await expect(access.restore(ids.officer, ids.authority, designationId)).rejects.toMatchObject({
        code: DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED
      });
      const invitation = await prisma.org_invitations.findFirstOrThrow({ where: { orgId: ids.authority } });
      await acceptInvitation(ids.authority, invitation.id);

      await access.restore(ids.officer, ids.authority, designationId);

      const recorded = ['DESIGNATION_NDI_ACCESS_REMOVED', 'DESIGNATION_NDI_ACCESS_RESTORED'];
      expect(await actionsOn(designationId)).toEqual(recorded);
      await expect(access.restore(ids.officer, ids.authority, designationId)).rejects.toMatchObject({
        code: DesignationErrorCode.WRONG_STATE
      });
      expect(await actionsOn(designationId)).toEqual(recorded);
    });

    it('records two restores at once only once', async () => {
      await access.remove(ids.officer, ids.authority, designationId);

      const results = await Promise.allSettled([
        access.restore(ids.officer, ids.authority, designationId),
        access.restore(ids.officer, ids.authority, designationId)
      ]);

      expect(results.map((result) => result.status)).toContain('fulfilled');
      expect(await actionsOn(designationId)).toEqual([
        'DESIGNATION_NDI_ACCESS_REMOVED',
        'DESIGNATION_NDI_ACCESS_RESTORED'
      ]);
      expect(await prisma.adoption_authorisations.count({ where: { status: 'ACTIVE' } })).toBe(1);
      expect(await principalRoles(ids.authority)).toBe(1);
    });

    it('records the restore on a designation that is accepted but not yet active too', async () => {
      const waiting = await acceptedDesignation('partnership');
      await access.remove(ids.officer, ids.authority, designationId);
      await access.restore(ids.officer, ids.authority, designationId);
      expect(await actionsOn(waiting)).toEqual(['DESIGNATION_NDI_ACCESS_REMOVED', 'DESIGNATION_NDI_ACCESS_RESTORED']);
    });

    it('is refused while NDI has its access', async () => {
      await expect(access.restore(ids.officer, ids.authority, designationId)).rejects.toMatchObject({
        code: DesignationErrorCode.WRONG_STATE
      });
      expect(await prisma.org_invitations.count()).toBe(0);
    });

    it('can be removed again afterwards', async () => {
      await access.remove(ids.officer, ids.authority, designationId);
      await access.restore(ids.officer, ids.authority, designationId);
      await access.remove(ids.officer, ids.authority, designationId);
      expect((await authorisations()).map((row) => row.status)).toEqual(['WITHDRAWN', 'WITHDRAWN']);
      expect(await principalRoles(ids.authority)).toBe(0);
    });
  });

  it('lets only one of two removals at once through', async () => {
    const results = await Promise.allSettled([
      access.remove(ids.officer, ids.authority, designationId),
      access.remove(ids.officer, ids.authority, designationId)
    ]);

    expect(results.filter((result) => 'fulfilled' === result.status)).toHaveLength(1);
    expect(await actionsOn(designationId)).toEqual(['DESIGNATION_NDI_ACCESS_REMOVED']);
  });
});
