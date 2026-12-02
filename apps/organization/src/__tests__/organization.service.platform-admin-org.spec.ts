// The platform finds its admin organisation by name, so the service must refuse to rename or delete it.
import { RpcException } from '@nestjs/microservices';
import { CommonConstants } from '@credebl/common/common.constant';
import { ResponseMessages } from '@credebl/common/response-messages';
import { OrganizationService } from '../organization.service';

const ADMIN_ORG = { id: 'org-admin', name: `${CommonConstants.PLATFORM_ADMIN_ORG}` };
const OTHER_ORG = { id: 'org-other', name: 'Department of Revenue' };

function buildService(org: { id: string; name: string }): {
  service: OrganizationService;
  organizationRepository: Record<string, jest.Mock>;
  getManagementToken: jest.Mock;
} {
  const organizationRepository = {
    getOrganizationDetails: jest.fn(async () => org),
    checkOrganizationNameExist: jest.fn(async () => null),
    getAgentInvitationDetails: jest.fn(async () => null),
    updateOrganization: jest.fn(async (dto: { name?: string }) => ({ ...org, name: dto.name ?? org.name })),
    getUser: jest.fn(async () => ({ clientId: 'client-1', clientSecret: 'secret' }))
  };
  const getManagementToken = jest.fn(async () => 'mgmt-token');
  const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
  const userActivityService = { createActivity: jest.fn() };

  const service = new OrganizationService(
    {} as never,
    {} as never,
    {} as never,
    organizationRepository as never,
    {} as never,
    {} as never,
    {} as never,
    userActivityService as never,
    logger as never,
    {} as never,
    { getManagementToken } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );
  return { service, organizationRepository, getManagementToken };
}

async function expectForbidden(promise: Promise<unknown>, message: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e) => e
  );
  expect(error).toBeInstanceOf(RpcException);
  expect((error as RpcException).getError()).toEqual(expect.objectContaining({ statusCode: 403, message }));
}

describe('Renaming the platform admin organisation', () => {
  it('is refused, and nothing is written', async () => {
    const { service, organizationRepository } = buildService(ADMIN_ORG);

    await expectForbidden(
      service.updateOrganization({ name: 'Renamed' } as never, 'user-1', ADMIN_ORG.id),
      ResponseMessages.organisation.error.platformAdminOrgRename
    );
    expect(organizationRepository.updateOrganization).not.toHaveBeenCalled();
  });

  it('still allows its other details to change', async () => {
    const { service, organizationRepository } = buildService(ADMIN_ORG);

    await service.updateOrganization(
      { name: ADMIN_ORG.name, description: 'NDI platform administration' } as never,
      'user-1',
      ADMIN_ORG.id
    );
    expect(organizationRepository.updateOrganization).toHaveBeenCalledTimes(1);
  });

  it('does not affect renaming any other organisation', async () => {
    const { service, organizationRepository } = buildService(OTHER_ORG);

    await service.updateOrganization({ name: 'Revenue Department' } as never, 'user-1', OTHER_ORG.id);
    expect(organizationRepository.updateOrganization).toHaveBeenCalledTimes(1);
  });
});

describe('Deleting the platform admin organisation', () => {
  it('is refused before anything in Keycloak is touched', async () => {
    const { service, organizationRepository, getManagementToken } = buildService(ADMIN_ORG);

    await expectForbidden(
      service.deleteOrganization(ADMIN_ORG.id, { id: 'user-1' } as never),
      ResponseMessages.organisation.error.platformAdminOrgDelete
    );
    expect(organizationRepository.getUser).not.toHaveBeenCalled();
    expect(getManagementToken).not.toHaveBeenCalled();
  });
});
