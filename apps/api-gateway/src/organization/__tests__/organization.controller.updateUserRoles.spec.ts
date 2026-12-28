import { OrganizationController } from '../organization.controller';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER_ID = '22222222-2222-4222-8222-222222222222';

describe('PUT /orgs/:orgId/user-roles/:userId', () => {
  const updateUserRoles = jest.fn();
  const controller = Object.create(OrganizationController.prototype) as OrganizationController;
  Object.assign(controller, { organizationService: { updateUserRoles } });
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

  const update = (reqUser: object): Promise<unknown> =>
    controller.updateUserRoles(
      { orgId: ORG_ID, userId: MEMBER_ID, orgRoleId: ['role'] },
      ORG_ID,
      MEMBER_ID,
      reqUser as never,
      res as never
    );

  beforeEach(() => updateUserRoles.mockReset());

  it('names the signed-in user as the one who made the change', async () => {
    await update({ id: 'owner' });
    expect(updateUserRoles).toHaveBeenCalledWith(expect.anything(), MEMBER_ID, 'owner');
  });

  it("names nobody for the organisation's client token, which carries its owner's id", async () => {
    // eslint-disable-next-line camelcase
    await update({ id: 'owner', client_id: ORG_ID });
    expect(updateUserRoles).toHaveBeenCalledWith(expect.anything(), MEMBER_ID, undefined);
  });
});
