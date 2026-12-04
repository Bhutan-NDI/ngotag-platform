import { ExecutionContext, ForbiddenException } from '@nestjs/common';

import { OrgRoles } from 'libs/org-roles/enums';
import { OrgRolesGuard } from './org-roles.guard';
import { Reflector } from '@nestjs/core';

const ORG_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const OTHER_ORG_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const platformAdminRole = { orgId: OTHER_ORG_ID, orgRole: { name: OrgRoles.PLATFORM_ADMIN } };

function contextFor(user: object, requiredRoles: OrgRoles[]): { guard: OrgRolesGuard; context: ExecutionContext } {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(requiredRoles) } as unknown as Reflector;
  const request = { user, params: { orgId: ORG_ID }, query: {}, body: {} };
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request })
  } as unknown as ExecutionContext;
  return { guard: new OrgRolesGuard(reflector), context };
}

describe('OrgRolesGuard and platform admins', () => {
  it('refuses a platform admin on an organisation they hold no role in', async () => {
    const { guard, context } = contextFor({ userOrgRoles: [platformAdminRole] }, [OrgRoles.OWNER, OrgRoles.ADMIN]);

    await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
  });

  it('refuses a platform admin on an owner-only route of an organisation they are only a member of', async () => {
    const { guard, context } = contextFor(
      { userOrgRoles: [platformAdminRole, { orgId: ORG_ID, orgRole: { name: OrgRoles.MEMBER } }] },
      [OrgRoles.OWNER]
    );

    await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
  });
});
