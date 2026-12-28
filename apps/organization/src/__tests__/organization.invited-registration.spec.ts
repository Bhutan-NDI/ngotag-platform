// Which path an organisation is created by, and which of the two plan limits each path is held to.
import { RpcException } from '@nestjs/microservices';
import { OrganizationController } from '../organization.controller';
import { OrganizationService } from '../organization.service';

const ORG = { id: 'org-1', name: 'Royal Registry' };
const DTO = { name: ORG.name, description: 'Registers companies' };

describe('Creating an organisation', () => {
  const invited = { register: jest.fn(async () => 'invited') };
  const ordinary = { createOrganization: jest.fn(async () => 'ordinary') };
  const controller = new OrganizationController(ordinary as never, invited as never);

  beforeEach(() => jest.clearAllMocks());

  it('goes through the invitation when the request names one', async () => {
    const createOrgDto = { ...DTO, invitationId: 'invitation-1' } as never;
    await expect(controller.createOrganization({ createOrgDto, userId: 'u', keycloakUserId: 'kc' })).resolves.toBe(
      'invited'
    );
    expect(invited.register).toHaveBeenCalledWith(createOrgDto, 'u', 'kc');
    expect(ordinary.createOrganization).not.toHaveBeenCalled();
  });

  it('is an ordinary registration when it does not', async () => {
    const createOrgDto = { ...DTO } as never;
    await expect(controller.createOrganization({ createOrgDto, userId: 'u', keycloakUserId: 'kc' })).resolves.toBe(
      'ordinary'
    );
    expect(ordinary.createOrganization).toHaveBeenCalledWith(createOrgDto, 'u', 'kc');
    expect(invited.register).not.toHaveBeenCalled();
  });
});

describe('Organisation limits', () => {
  const previousLimit = process.env.MAX_ORG_LIMIT;
  const link = jest.fn();

  beforeEach(() => {
    process.env.MAX_ORG_LIMIT = '10';
  });

  afterAll(() => {
    if (previousLimit === undefined) {
      delete process.env.MAX_ORG_LIMIT;
    } else {
      process.env.MAX_ORG_LIMIT = previousLimit;
    }
  });

  // A user whose marketplace plan allows one organisation.
  function build(owned: number): { service: OrganizationService; create: jest.Mock } {
    const create = jest.fn(async () => ({ ...ORG }));
    const repository = {
      userOrganizationCount: async () => owned,
      getMarketplaceMaxOrganizationsByUser: async () => 1,
      checkOrganizationNameExist: async () => null,
      isReservedOrganisationName: async () => false,
      checkOrganizationSlugExist: async () => null,
      createOrganization: create
    };
    const unused = {} as never;
    const service = new OrganizationService(
      unused,
      unused,
      unused,
      repository as never,
      unused,
      unused,
      unused,
      unused,
      { error: jest.fn() } as never,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused
    );
    jest.spyOn(service, 'completeRegistration').mockImplementation(async (org) => org);
    return { service, create };
  }

  async function refused(work: Promise<unknown>): Promise<unknown> {
    const error = await work.then(
      () => undefined,
      (e) => e
    );
    expect(error).toBeInstanceOf(RpcException);
    return error.getError();
  }

  it('holds an ordinary registration to the marketplace plan', async () => {
    const { service, create } = build(1);
    expect(await refused(service.createOrganization({ ...DTO } as never, 'u', 'kc'))).toMatchObject({
      code: 'marketplace_org_limit_reached'
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('does not hold an invited organisation to it', async () => {
    const { service, create } = build(1);
    await expect(service.createOrganization({ ...DTO } as never, 'u', 'kc', link)).resolves.toMatchObject(ORG);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: ORG.name }), link);
  });

  it('holds both to the platform-wide limit', async () => {
    const { service, create } = build(10);
    expect(await refused(service.createOrganization({ ...DTO } as never, 'u', 'kc', link))).toMatchObject({
      statusCode: 400
    });
    expect(await refused(service.createOrganization({ ...DTO } as never, 'u', 'kc'))).toMatchObject({
      statusCode: 400
    });
    expect(create).not.toHaveBeenCalled();
  });
});
