import { OrganizationService } from '../organization.service';

describe('OrganizationService.updateUserRoles', () => {
  it('forwards who made the change along with the member and the roles', async () => {
    const sendNatsMessage = jest.fn().mockResolvedValue(true);
    const service = Object.create(OrganizationService.prototype) as OrganizationService;
    Object.assign(service, { natsClient: { sendNatsMessage }, serviceProxy: {} });

    await service.updateUserRoles({ orgId: 'o1', userId: 'member', orgRoleId: ['role'] }, 'member', 'owner');

    expect(sendNatsMessage).toHaveBeenCalledWith({}, 'update-user-roles', {
      orgId: 'o1',
      roleIds: ['role'],
      userId: 'member',
      changedBy: 'owner'
    });
  });
});
