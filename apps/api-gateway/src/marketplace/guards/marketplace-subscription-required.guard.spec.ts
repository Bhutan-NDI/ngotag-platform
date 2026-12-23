import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { OrgRoles } from 'libs/org-roles/enums';
import { AgentController } from '../../agent-service/agent-service.controller';
import { OrgRolesGuard } from '../../authz/guards/org-roles.guard';
import { MarketplaceEntitlementGuard } from './marketplace-entitlement.guard';
import { MarketplaceSubscriptionRequiredGuard } from './marketplace-subscription-required.guard';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const INVITATION_ID = '33333333-3333-4333-8333-333333333333';
const ACCEPTED = { status: 'ACCEPTED', purpose: 'FOUNDATIONAL_ISSUER' };

const previous = { enabled: process.env.MARKETPLACE_ENABLED, required: process.env.MARKETPLACE_REQUIRED };

function enforce(enabled: boolean, required: boolean): void {
  process.env.MARKETPLACE_ENABLED = String(enabled);
  process.env.MARKETPLACE_REQUIRED = String(required);
}

afterAll(() => {
  for (const [name, value] of [
    ['MARKETPLACE_ENABLED', previous.enabled],
    ['MARKETPLACE_REQUIRED', previous.required]
  ]) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

const contextFor = (request: object, handler: unknown = undefined): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => AgentController,
    switchToHttp: () => ({ getRequest: () => request })
  }) as unknown as ExecutionContext;

describe('MarketplaceSubscriptionRequiredGuard on POST /orgs/', () => {
  const readForInvitee = jest.fn();
  const guard = new MarketplaceSubscriptionRequiredGuard({ readForInvitee } as never);
  const create = (body: object, userOrgRoles: object[] = []): Promise<boolean> =>
    guard.canActivate(contextFor({ user: { id: USER_ID, userOrgRoles }, body }));

  beforeEach(() => {
    readForInvitee.mockReset().mockResolvedValue(ACCEPTED);
    enforce(true, true);
  });

  it.each([
    [false, false],
    [true, false],
    [false, true]
  ])('lets anyone through when enforcement is off (enabled %s, required %s)', async (enabled, required) => {
    enforce(enabled, required);
    await expect(create({ name: 'Any organisation' })).resolves.toBe(true);
    expect(readForInvitee).not.toHaveBeenCalled();
  });

  it('lets the holder of an accepted foundational-issuer invitation through', async () => {
    await expect(create({ invitationId: INVITATION_ID })).resolves.toBe(true);
    expect(readForInvitee).toHaveBeenCalledWith(USER_ID, INVITATION_ID);
  });

  it('still lets a platform admin through without an invitation', async () => {
    await expect(create({}, [{ orgRole: { name: OrgRoles.PLATFORM_ADMIN } }])).resolves.toBe(true);
  });

  it.each([undefined, null, '', 'not-an-id', [INVITATION_ID], { id: INVITATION_ID }])(
    'refuses a request whose invitation is %p, without looking it up',
    async (invitationId) => {
      await expect(create({ invitationId })).rejects.toThrow(ForbiddenException);
      expect(readForInvitee).not.toHaveBeenCalled();
    }
  );

  it.each([
    { ...ACCEPTED, status: 'PENDING' },
    { ...ACCEPTED, status: 'REVOKED' },
    { ...ACCEPTED, purpose: 'BUSINESS_REGISTRATION' },
    { status: 'ACCEPTED', purpose: null }
  ])('refuses an invitation that is %p', async (invitation) => {
    readForInvitee.mockResolvedValue(invitation);
    await expect(create({ invitationId: INVITATION_ID })).rejects.toThrow(ForbiddenException);
  });

  it('refuses an invitation meant for someone else', async () => {
    readForInvitee.mockRejectedValue({ statusCode: 403, message: 'This invitation is for a different email address.' });
    await expect(create({ invitationId: INVITATION_ID })).rejects.toThrow(ForbiddenException);
  });
});

describe('Agent, wallet and DID set-up under marketplace enforcement', () => {
  const owner = { userOrgRoles: [{ orgId: ORG_ID, orgRole: { name: OrgRoles.OWNER } }] };

  it.each(['agentSpinup', 'createWallet', 'createDid'] as const)(
    '%s needs the owner role and no subscription',
    async (route) => {
      enforce(true, true);
      const handler = AgentController.prototype[route];
      const guards = Reflect.getMetadata(GUARDS_METADATA, handler);

      expect(guards).toContain(OrgRolesGuard);
      expect(guards).not.toContain(MarketplaceEntitlementGuard);
      expect(guards).not.toContain(MarketplaceSubscriptionRequiredGuard);
      const request = { user: owner, params: { orgId: ORG_ID }, query: {}, body: {} };
      await expect(new OrgRolesGuard(new Reflector()).canActivate(contextFor(request, handler))).resolves.toBe(true);
    }
  );
});
