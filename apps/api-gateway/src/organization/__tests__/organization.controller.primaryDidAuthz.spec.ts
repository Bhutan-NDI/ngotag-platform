import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { OrgRoles } from 'libs/org-roles/enums';
import { OrgRolesGuard } from '../../authz/guards/org-roles.guard';
import { OrganizationController } from '../organization.controller';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

function contextFor(role: string): ExecutionContext {
  const user = { userOrgRoles: [{ orgId: ORG_ID, orgRole: { name: role } }] };
  const request = { user, params: { orgId: ORG_ID }, query: {}, body: {} };
  return {
    getHandler: () => OrganizationController.prototype.setPrimaryDid,
    getClass: () => OrganizationController,
    switchToHttp: () => ({ getRequest: () => request })
  } as unknown as ExecutionContext;
}

describe('PUT /orgs/:orgId/primary-did is for the organisation owner and admins only', () => {
  const guard = new OrgRolesGuard(new Reflector());

  it.each([OrgRoles.OWNER, OrgRoles.ADMIN])('lets a %s change the primary DID', async (role) => {
    await expect(guard.canActivate(contextFor(role))).resolves.toBe(true);
  });

  it.each([OrgRoles.MEMBER, OrgRoles.ISSUER, OrgRoles.VERIFIER])('refuses a %s', async (role) => {
    await expect(guard.canActivate(contextFor(role))).rejects.toThrow(ForbiddenException);
  });
});
