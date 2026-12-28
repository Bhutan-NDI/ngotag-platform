// Organisation member invitations: every send, answer and revoke goes through a repository method that writes the audit record.
import { RpcException } from '@nestjs/microservices';
import { randomUUID } from 'crypto';
import { normaliseEntry } from '@credebl/audit-chain/entry';
import { Invitation } from '@credebl/enum/enum';
import { ResponseMessages } from '@credebl/common/response-messages';
import { OrganizationService } from '../organization.service';
import { MemberInvitationAction, memberInvitationAuditEntry } from '../member-invitation-audit';

const ORG_ID = randomUUID();
const INVITER_ID = randomUUID();
const INVITEE_ID = randomUUID();
const ROLE_ID = randomUUID();

const invitation = (): Record<string, unknown> => ({
  id: randomUUID(),
  orgId: ORG_ID,
  userId: INVITER_ID,
  createdBy: INVITER_ID,
  email: 'member@agency.gov.bt',
  status: Invitation.PENDING,
  orgRoles: [ROLE_ID]
});

function buildService(org: { idpId?: string | null } = {}): {
  service: OrganizationService;
  repo: Record<string, jest.Mock>;
  createUserClientRole: jest.Mock;
  getAllClientRoles: jest.Mock;
  logger: Record<string, jest.Mock>;
  pending: Record<string, unknown>;
  handovers: Record<string, jest.Mock>;
  userOrgRoles: Record<string, jest.Mock>;
} {
  const pending = invitation();
  const repo = {
    getInvitationById: jest.fn(async () => pending),
    getOrganizationDetails: jest.fn(async () => ({ id: ORG_ID, idpId: org.idpId ?? null })),
    userOrganizationCount: jest.fn(async () => 0),
    getMarketplaceMaxOrganizationsByUser: jest.fn(async () => null),
    getMarketplaceMaxUsers: jest.fn(async () => null),
    getUser: jest.fn(async () => ({ clientId: 'client-1', clientSecret: 'secret' })),
    // Like the real transaction: the claim, then the identity-provider grant, then the audit record.
    acceptOrgInvitation: jest.fn(async (_i: unknown, _u: unknown, _r: unknown, grantIdpRoles?: () => Promise<void>) => {
      await grantIdpRoles?.();
    }),
    rejectOrgInvitation: jest.fn(async () => undefined),
    revokeOrgInvitation: jest.fn(async () => undefined),
    isHandoverInvitation: jest.fn(async () => false)
  };
  const createUserClientRole = jest.fn(async () => undefined);
  const getAllClientRoles = jest.fn(async () => [{ id: 'kc-role-1', name: 'member' }]);
  const clientRegistrationService = {
    getManagementToken: jest.fn(async () => 'mgmt-token'),
    getAllClientRoles,
    createUserClientRole
  };
  const orgRoleService = { getOrgRolesByIds: jest.fn(async () => [{ id: ROLE_ID, name: 'member' }]) };
  const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
  const handovers = { accept: jest.fn(async () => []), decline: jest.fn(async () => undefined) };
  const userOrgRoles = { checkUserOrgExist: jest.fn(async () => false) };

  const service = new OrganizationService(
    {} as never,
    {} as never,
    {} as never,
    repo as never,
    orgRoleService as never,
    userOrgRoles as never,
    {} as never,
    {} as never,
    logger as never,
    {} as never,
    clientRegistrationService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    handovers as never,
    {} as never
  );
  return { service, repo, createUserClientRole, getAllClientRoles, logger, pending, handovers, userOrgRoles };
}

const answer = (status: Invitation, pending: Record<string, unknown>): never =>
  ({
    orgId: ORG_ID,
    status,
    invitationId: pending.id,
    userId: INVITEE_ID,
    keycloakUserId: 'kc-user-1',
    email: pending.email
  }) as never;

describe('Answering an organisation member invitation', () => {
  it('a rejection saves the status and its audit record together', async () => {
    const { service, repo, pending } = buildService();

    await service.updateOrgInvitation(answer(Invitation.REJECTED, pending));

    expect(repo.rejectOrgInvitation).toHaveBeenCalledWith(pending, INVITEE_ID);
    expect(repo.acceptOrgInvitation).not.toHaveBeenCalled();
  });

  it('an acceptance saves the status, the member roles and its audit record together', async () => {
    const { service, repo, pending } = buildService();

    await service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending));

    expect(repo.acceptOrgInvitation).toHaveBeenCalledWith(pending, INVITEE_ID, [{ roleId: ROLE_ID }]);
  });

  it('for a Keycloak organisation, Keycloak is given the roles inside the acceptance, with a timeout', async () => {
    const { service, repo, createUserClientRole, pending } = buildService({ idpId: 'idp-1' });

    await service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending));

    expect(repo.acceptOrgInvitation).toHaveBeenCalledWith(
      pending,
      INVITEE_ID,
      [{ roleId: ROLE_ID, idpRoleId: 'kc-role-1' }],
      expect.any(Function)
    );
    expect(createUserClientRole).toHaveBeenCalledWith(
      'idp-1',
      'mgmt-token',
      'kc-user-1',
      [{ id: 'kc-role-1', name: 'member' }],
      10_000
    );
  });

  it('a revoked or already answered invitation never reaches Keycloak', async () => {
    const { service, repo, createUserClientRole, logger, pending } = buildService({ idpId: 'idp-1' });
    repo.acceptOrgInvitation.mockRejectedValue(
      Object.assign(new Error('already answered'), { name: 'ConflictException' })
    );

    await expect(service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending))).rejects.toBeInstanceOf(
      RpcException
    );

    expect(createUserClientRole).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      `Accepting org invitation failed: invitationId=${pending.id} userId=${INVITEE_ID} error=ConflictException keycloakRoles=none`
    );
  });

  it('when Keycloak refuses, the acceptance fails and is logged by error name only, not audited', async () => {
    const { service, createUserClientRole, logger, pending } = buildService({ idpId: 'idp-1' });
    createUserClientRole.mockRejectedValue(
      Object.assign(new Error('POST https://keycloak.internal/admin failed'), { name: 'KeycloakError' })
    );

    await expect(service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending))).rejects.toBeInstanceOf(
      RpcException
    );

    expect(logger.error).toHaveBeenCalledWith(
      `Accepting org invitation failed: invitationId=${pending.id} userId=${INVITEE_ID} error=KeycloakError keycloakRoles=requested`
    );
  });

  it('when the transaction fails after Keycloak granted the roles, the leftover roles are logged', async () => {
    const { service, repo, logger, pending } = buildService({ idpId: 'idp-1' });
    repo.acceptOrgInvitation.mockImplementation(
      async (_i: unknown, _u: unknown, _r: unknown, grantIdpRoles: () => Promise<void>) => {
        await grantIdpRoles();
        throw Object.assign(new Error('commit failed'), { name: 'PrismaClientKnownRequestError' });
      }
    );

    await expect(service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending))).rejects.toBeInstanceOf(
      RpcException
    );

    expect(logger.error).toHaveBeenCalledWith(
      `Accepting org invitation failed: invitationId=${pending.id} userId=${INVITEE_ID} error=PrismaClientKnownRequestError keycloakRoles=granted`
    );
  });

  it('is refused before anything is saved when an invitation role has no Keycloak role of the same name', async () => {
    const { service, repo, createUserClientRole, pending, getAllClientRoles } = buildService({ idpId: 'idp-1' });
    getAllClientRoles.mockResolvedValue([{ id: 'kc-role-2', name: 'admin' }]);

    const error = await service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending)).catch((e) => e);

    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toEqual(
      expect.objectContaining({ message: ResponseMessages.organisation.error.invitationRoleNotInIdp })
    );
    expect(repo.acceptOrgInvitation).not.toHaveBeenCalled();
    expect(createUserClientRole).not.toHaveBeenCalled();
  });
});

describe('Answering a designation handover invitation (FLOW-ORG-02 A1a, E14)', () => {
  it('an acceptance is the handover: the official becomes the only OWNER, not an ordinary member acceptance', async () => {
    const { service, repo, handovers, pending } = buildService({ idpId: 'idp-1' });
    repo.isHandoverInvitation.mockResolvedValue(true);

    await service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending));

    expect(handovers.accept).toHaveBeenCalledWith(
      pending,
      { userId: INVITEE_ID, keycloakUserId: 'kc-user-1' },
      'idp-1'
    );
    expect(repo.acceptOrgInvitation).not.toHaveBeenCalled();
  });

  it('a rejection is the official declining, which ends the designation', async () => {
    const { service, repo, handovers, pending } = buildService();
    repo.isHandoverInvitation.mockResolvedValue(true);

    await service.updateOrgInvitation(answer(Invitation.REJECTED, pending));

    expect(handovers.decline).toHaveBeenCalledWith(pending, INVITEE_ID);
    expect(repo.rejectOrgInvitation).not.toHaveBeenCalled();
  });

  it('an official already a member gains no organisation, so the organisation limit does not refuse them', async () => {
    const { service, repo, handovers, userOrgRoles, pending } = buildService();
    repo.isHandoverInvitation.mockResolvedValue(true);
    repo.userOrganizationCount.mockResolvedValue(Number.MAX_SAFE_INTEGER);
    userOrgRoles.checkUserOrgExist.mockResolvedValue(true);

    await service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending));

    expect(repo.userOrganizationCount).not.toHaveBeenCalled();
    expect(handovers.accept).toHaveBeenCalled();
  });

  it('an official joining as a new member is held to the organisation limit, as anyone is', async () => {
    const { service, repo, handovers, pending } = buildService();
    repo.isHandoverInvitation.mockResolvedValue(true);
    repo.userOrganizationCount.mockResolvedValue(10);
    const limit = process.env.MAX_ORG_LIMIT;
    process.env.MAX_ORG_LIMIT = '10';
    try {
      await expect(service.updateOrgInvitation(answer(Invitation.ACCEPTED, pending))).rejects.toBeInstanceOf(
        RpcException
      );
    } finally {
      process.env.MAX_ORG_LIMIT = limit;
    }
    expect(handovers.accept).not.toHaveBeenCalled();
  });

  it('is answered only by the invited email, as any invitation is', async () => {
    const { service, repo, handovers, pending } = buildService();
    repo.isHandoverInvitation.mockResolvedValue(true);

    await expect(
      service.updateOrgInvitation({
        ...(answer(Invitation.ACCEPTED, pending) as object),
        email: 'staff@ndi.bt'
      } as never)
    ).rejects.toBeInstanceOf(RpcException);
    expect(handovers.accept).not.toHaveBeenCalled();
  });
});

describe('Revoking an organisation member invitation', () => {
  it('deletes it with an audit record naming who revoked it', async () => {
    const { service, repo, pending } = buildService();

    await service.deleteOrganizationInvitation(ORG_ID, pending.id as string, INVITER_ID);

    expect(repo.revokeOrgInvitation).toHaveBeenCalledWith(pending, INVITER_ID);
  });

  it('is refused when the request does not say who is revoking', async () => {
    const { service, repo, pending } = buildService();

    const error = await service
      .deleteOrganizationInvitation(ORG_ID, pending.id as string, undefined as never)
      .catch((e) => e);

    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toEqual(
      expect.objectContaining({ message: ResponseMessages.organisation.error.invitationActorRequired })
    );
    expect(repo.revokeOrgInvitation).not.toHaveBeenCalled();
  });

  it('is refused for a designation handover, which only NDI cancels by withdrawing the designation (A1a)', async () => {
    const { service, repo, pending } = buildService();
    repo.isHandoverInvitation.mockResolvedValueOnce(true);

    const error = await service.deleteOrganizationInvitation(ORG_ID, pending.id as string, INVITER_ID).catch((e) => e);

    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toEqual(
      expect.objectContaining({ message: ResponseMessages.organisation.error.handoverInvitationRevoke })
    );
    expect(repo.isHandoverInvitation).toHaveBeenCalledWith(pending.id);
    expect(repo.revokeOrgInvitation).not.toHaveBeenCalled();
  });
});

describe('memberInvitationAuditEntry', () => {
  const actions: MemberInvitationAction[] = ['SENT', 'ACCEPTED', 'REJECTED', 'REVOKED'];

  it.each(actions)("builds a %s record the audit store accepts, on the organisation's own chain", (action) => {
    const pending = invitation() as { id: string; orgId: string };
    const entry = normaliseEntry(memberInvitationAuditEntry(action, pending, INVITER_ID, { orgRoleIds: [ROLE_ID] }));

    expect(entry).toMatchObject({
      principalType: 'ORGANISATION',
      principalId: ORG_ID,
      actorType: 'USER',
      actorId: INVITER_ID,
      action: `ORG_MEMBER_INVITATION_${action}`,
      subjectType: 'org_invitation',
      subjectId: pending.id
    });
    expect(JSON.stringify(entry)).not.toContain('member@agency.gov.bt');
  });
});
