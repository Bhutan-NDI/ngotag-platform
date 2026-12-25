// Protected organisations (platform admin, Studio verifier) must not be renamed or deleted, and their names stay reserved.
import { RpcException } from '@nestjs/microservices';
import { ResponseMessages } from '@credebl/common/response-messages';
import { OrganizationService } from '../organization.service';

type Org = { id: string; name: string; isProtected: boolean };

const PROTECTED_ORG: Org = { id: 'org-protected', name: 'Bhutan NDI Studio', isProtected: true };
const OTHER_ORG: Org = { id: 'org-other', name: 'Department of Revenue', isProtected: false };

function buildService(
  org: Org,
  reservedNames: string[] = []
): {
  service: OrganizationService;
  organizationRepository: Record<string, jest.Mock>;
  getManagementToken: jest.Mock;
} {
  const organizationRepository = {
    getOrganizationDetails: jest.fn(async () => org),
    checkOrganizationNameExist: jest.fn(async () => null),
    isReservedOrganisationName: jest.fn(async (name: string) => reservedNames.includes(name)),
    checkOrganizationSlugExist: jest.fn(async () => null),
    userOrganizationCount: jest.fn(async () => 0),
    getMarketplaceMaxOrganizationsByUser: jest.fn(async () => null),
    getAgentInvitationDetails: jest.fn(async () => null),
    updateOrganization: jest.fn(async (dto: { name?: string }) => ({ ...org, name: dto.name ?? org.name })),
    getUser: jest.fn(async () => ({ clientId: 'client-1', clientSecret: 'secret' })),
    countInvitationsNamingOrg: jest.fn(async () => 0),
    countDesignationsNamingOrg: jest.fn(async () => 0)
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
    {} as never,
    {} as never,
    {} as never
  );
  return { service, organizationRepository, getManagementToken };
}

async function expectRpcError(promise: Promise<unknown>, statusCode: number, message: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e) => e
  );
  expect(error).toBeInstanceOf(RpcException);
  expect((error as RpcException).getError()).toEqual(expect.objectContaining({ statusCode, message }));
}

describe('Renaming a protected organisation', () => {
  it('is refused, and nothing is written', async () => {
    const { service, organizationRepository } = buildService(PROTECTED_ORG);

    await expectRpcError(
      service.updateOrganization({ name: 'Renamed' } as never, 'user-1', PROTECTED_ORG.id),
      403,
      ResponseMessages.organisation.error.protectedOrgRename
    );
    expect(organizationRepository.updateOrganization).not.toHaveBeenCalled();
  });

  it('still allows its other details to change', async () => {
    const { service, organizationRepository } = buildService(PROTECTED_ORG, [PROTECTED_ORG.name]);

    await service.updateOrganization(
      { name: PROTECTED_ORG.name, description: 'Verifies identities for Studio' } as never,
      'user-1',
      PROTECTED_ORG.id
    );
    expect(organizationRepository.updateOrganization).toHaveBeenCalledTimes(1);
  });

  it('does not affect renaming an unprotected organisation', async () => {
    const { service, organizationRepository } = buildService(OTHER_ORG);

    await service.updateOrganization({ name: 'Revenue Department' } as never, 'user-1', OTHER_ORG.id);
    expect(organizationRepository.updateOrganization).toHaveBeenCalledTimes(1);
  });
});

describe('Reserved organisation names', () => {
  it('refuses renaming another organisation to a reserved name', async () => {
    const { service, organizationRepository } = buildService(OTHER_ORG, ['bhutan-ndi studi0']);

    await expectRpcError(
      service.updateOrganization({ name: 'bhutan-ndi studi0' } as never, 'user-1', OTHER_ORG.id),
      409,
      ResponseMessages.organisation.error.reservedOrgName
    );
    expect(organizationRepository.isReservedOrganisationName).toHaveBeenCalledWith('bhutan-ndi studi0', OTHER_ORG.id);
    expect(organizationRepository.updateOrganization).not.toHaveBeenCalled();
  });

  it('refuses creating an organisation with a reserved name', async () => {
    const previousLimit = process.env.MAX_ORG_LIMIT;
    process.env.MAX_ORG_LIMIT = '10';
    try {
      const { service, organizationRepository } = buildService(OTHER_ORG, ['BHUTAN NDI STUDIO']);

      await expectRpcError(
        service.createOrganization({ name: 'BHUTAN NDI STUDIO' } as never, 'user-1', 'kc-user-1'),
        409,
        ResponseMessages.organisation.error.reservedOrgName
      );
      expect(organizationRepository.checkOrganizationSlugExist).not.toHaveBeenCalled();
    } finally {
      if (previousLimit === undefined) {
        delete process.env.MAX_ORG_LIMIT;
      } else {
        process.env.MAX_ORG_LIMIT = previousLimit;
      }
    }
  });
});

describe('Deleting a protected organisation', () => {
  it('is refused before anything in Keycloak is touched, reading the organisation once', async () => {
    const { service, organizationRepository, getManagementToken } = buildService(PROTECTED_ORG);

    await expectRpcError(
      service.deleteOrganization(PROTECTED_ORG.id, { id: 'user-1' } as never),
      403,
      ResponseMessages.organisation.error.protectedOrgDelete
    );
    expect(organizationRepository.getOrganizationDetails).toHaveBeenCalledTimes(1);
    expect(organizationRepository.getUser).not.toHaveBeenCalled();
    expect(getManagementToken).not.toHaveBeenCalled();
  });
});
