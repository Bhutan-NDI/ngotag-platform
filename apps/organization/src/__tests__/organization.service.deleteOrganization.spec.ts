/**
 * Deleting an organisation that an invitation brought on (FLOW-ONB-02 Annex C): the invitation's rows are
 * permanent control evidence and registeredOrgId is RESTRICT, so deletion is refused with a clear error. The
 * refusal comes before any Keycloak role is removed or member emailed; deleteOrg checks again in its own
 * transaction (see organisation-invitations.db.spec.ts).
 *
 * Constructed directly, as in organization.service.setPrimaryDid.spec.ts: only what deleteOrganization calls
 * before the refusal is mocked.
 */
import { RpcException } from '@nestjs/microservices';
import { ResponseMessages } from '@credebl/common/response-messages';
import { OrganizationService } from '../organization.service';

const ORG_ID = '00000000-0000-0000-0000-000000000002';

function buildService(
  invitationsNamingOrg: number,
  designationsNamingOrg = 0
): {
  service: OrganizationService;
  organizationRepository: Record<string, jest.Mock>;
  clientRegistrationService: Record<string, jest.Mock>;
} {
  const organizationRepository = {
    getUser: jest.fn().mockResolvedValue({ id: 'user-1', clientId: 'client', clientSecret: 'secret' }),
    getOrganizationDetails: jest.fn().mockResolvedValue({ id: ORG_ID, name: 'Department of Revenue', idpId: 'idp' }),
    countInvitationsNamingOrg: jest.fn().mockResolvedValue(invitationsNamingOrg),
    countDesignationsNamingOrg: jest.fn().mockResolvedValue(designationsNamingOrg),
    getOrgInvitationsByOrg: jest.fn().mockResolvedValue([]),
    deleteOrg: jest.fn()
  };
  const clientRegistrationService = {
    getManagementToken: jest.fn().mockResolvedValue('token'),
    deleteUserClientRoles: jest.fn().mockResolvedValue(undefined)
  };

  // Positional constructor args: organizationRepository (4th), logger (9th), clientRegistrationService (11th).
  const service = new OrganizationService(
    {} as never,
    {} as never,
    {} as never,
    organizationRepository as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { error: jest.fn(), warn: jest.fn(), log: jest.fn(), debug: jest.fn() } as never,
    {} as never,
    clientRegistrationService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );

  return { service, organizationRepository, clientRegistrationService };
}

describe('OrganizationService.deleteOrganization — an organisation an invitation brought on', () => {
  it('is refused with 409 and a clear message, before any Keycloak role is removed or the data deleted', async () => {
    const { service, organizationRepository, clientRegistrationService } = buildService(1);

    const error = await service.deleteOrganization(ORG_ID, { id: 'user-1' } as never).catch((e) => e);

    expect(error).toBeInstanceOf(RpcException);
    expect(error.getError()).toMatchObject({
      statusCode: 409,
      message: ResponseMessages.organisation.error.orgNamedByInvitation
    });
    expect(organizationRepository.countInvitationsNamingOrg).toHaveBeenCalledWith(ORG_ID);
    expect(organizationRepository.getOrgInvitationsByOrg).not.toHaveBeenCalled();
    expect(clientRegistrationService.deleteUserClientRoles).not.toHaveBeenCalled();
    expect(organizationRepository.deleteOrg).not.toHaveBeenCalled();
  });

  it('goes on to the usual deletion when no invitation names the organisation', async () => {
    const { service, organizationRepository } = buildService(0);

    await service.deleteOrganization(ORG_ID, { id: 'user-1' } as never).catch(() => undefined);

    expect(organizationRepository.getOrgInvitationsByOrg).toHaveBeenCalledWith(ORG_ID);
  });
});

describe('OrganizationService.deleteOrganization — an organisation named on a designation', () => {
  it('is refused with 409 and a clear message, before any Keycloak role is removed or the data deleted', async () => {
    const { service, organizationRepository, clientRegistrationService } = buildService(0, 1);

    const error = await service.deleteOrganization(ORG_ID, { id: 'user-1' } as never).catch((e) => e);

    expect(error).toBeInstanceOf(RpcException);
    expect(error.getError()).toMatchObject({
      statusCode: 409,
      message: ResponseMessages.organisation.error.orgNamedByDesignation
    });
    expect(organizationRepository.countDesignationsNamingOrg).toHaveBeenCalledWith(ORG_ID);
    expect(organizationRepository.getOrgInvitationsByOrg).not.toHaveBeenCalled();
    expect(clientRegistrationService.deleteUserClientRoles).not.toHaveBeenCalled();
    expect(organizationRepository.deleteOrg).not.toHaveBeenCalled();
  });

  it('goes on to the usual deletion when no designation names the organisation', async () => {
    const { service, organizationRepository } = buildService(0, 0);

    await service.deleteOrganization(ORG_ID, { id: 'user-1' } as never).catch(() => undefined);

    expect(organizationRepository.getOrgInvitationsByOrg).toHaveBeenCalledWith(ORG_ID);
  });
});
