import { RpcException } from '@nestjs/microservices';
import { DesignationError, DesignationErrorCode } from '../designations/designations.types';
import { OrganizationService } from '../organization.service';

const KEYCLOAK_ROLES = [
  { id: 'kc-member', name: 'member' },
  { id: 'kc-verifier', name: 'verifier' }
];
const ORG_ROLES = [
  { id: 'member-role', name: 'member' },
  { id: 'verifier-role', name: 'verifier' }
];

function buildService(idpId: string | null): {
  service: OrganizationService;
  removeMember: jest.Mock;
  userOrgRoles: Record<string, jest.Mock>;
  keycloak: Record<string, jest.Mock>;
} {
  const removeMember = jest.fn(async () => false);
  const userOrgRoles = {
    checkUserOrgExist: jest.fn(async () => true),
    deleteOrgRoles: jest.fn(async () => ({ count: 1 })),
    createUserOrgRole: jest.fn(async () => undefined),
    updateUserOrgRole: jest.fn(async () => true)
  };
  const keycloak = {
    getManagementToken: jest.fn(async () => 'token'),
    getAllClientRoles: jest.fn(async () => KEYCLOAK_ROLES),
    deleteUserClientRoles: jest.fn(async () => undefined),
    createUserClientRole: jest.fn(async () => undefined)
  };
  const service = new OrganizationService(
    {} as never,
    {} as never,
    {} as never,
    {
      getOrganizationDetails: jest.fn(async () => ({ id: 'o1', idpId })),
      getUser: jest.fn(async () => ({ clientId: 'c', clientSecret: 's' }))
    } as never,
    {
      getOrgRoles: jest.fn(async () => ORG_ROLES),
      getOrgRolesByIds: jest.fn(async (ids: string[]) => ORG_ROLES.filter((role) => ids.includes(role.id)))
    } as never,
    userOrgRoles as never,
    {} as never,
    {} as never,
    { error: jest.fn() } as never,
    {} as never,
    keycloak as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { removeMember } as never
  );
  jest.spyOn(service, 'getUserUserId').mockResolvedValue({ keycloakUserId: 'kc-user' } as never);
  return { service, removeMember, userOrgRoles, keycloak };
}

describe.each([
  ['with a Keycloak client', 'idp-1', 'kc-member', 'kc-verifier'],
  ['without a Keycloak client', null, 'member-role', 'verifier-role']
])('OrganizationService.updateUserRoles — an organisation %s', (_name, idpId, memberRole, verifierRole) => {
  it("ends NDI's access instead of leaving its account another role", async () => {
    const { service, removeMember, userOrgRoles, keycloak } = buildService(idpId);
    removeMember.mockResolvedValue(true);

    expect(await service.updateUserRoles('o1', [memberRole], 'ndi', 'owner')).toBe(true);

    expect(removeMember).toHaveBeenCalledWith('owner', 'o1', 'ndi');
    expect(userOrgRoles.deleteOrgRoles).not.toHaveBeenCalled();
    expect(keycloak.deleteUserClientRoles).not.toHaveBeenCalled();
  });

  it('changes the role of any other member as before', async () => {
    const { service, userOrgRoles } = buildService(idpId);
    expect(await service.updateUserRoles('o1', [memberRole], 'someone', 'owner')).toBe(true);
    expect(userOrgRoles.deleteOrgRoles).toHaveBeenCalledWith('someone', 'o1');
  });

  it('does not end the access of an account that keeps VERIFIER', async () => {
    const { service, removeMember, userOrgRoles } = buildService(idpId);
    await service.updateUserRoles('o1', [memberRole, verifierRole], 'ndi', 'owner');
    expect(removeMember).not.toHaveBeenCalled();
    expect(userOrgRoles.deleteOrgRoles).toHaveBeenCalledTimes(1);
  });

  it('reports why the access could not be ended, and changes no role', async () => {
    const { service, removeMember, userOrgRoles } = buildService(idpId);
    removeMember.mockRejectedValue(
      new DesignationError(DesignationErrorCode.IDENTITY_PROVIDER_UNAVAILABLE, 'Try again.')
    );

    const error = await service.updateUserRoles('o1', [memberRole], 'ndi', 'owner').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toEqual({
      statusCode: 503,
      message: 'Try again.',
      error: DesignationErrorCode.IDENTITY_PROVIDER_UNAVAILABLE
    });
    expect(userOrgRoles.deleteOrgRoles).not.toHaveBeenCalled();
  });
});
