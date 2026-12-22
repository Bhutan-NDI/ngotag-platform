/* eslint-disable camelcase */
import { RpcException } from '@nestjs/microservices';
import { ClientRegistrationService } from '@credebl/client-registration';
import { InvitedRegistrationService } from '../invited-registration.service';
import { DesignationError, DesignationErrorCode } from '../designations.types';

const USER = 'user-1';
const KEYCLOAK_USER = 'kc-user-1';
const NAME = 'Royal Registry';
const DTO = { invitationId: 'invitation-1', name: NAME, description: 'Registers companies' };

const held = (extra: object = {}): object => ({
  id: 'invitation-1',
  orgName: NAME,
  designationId: 'designation-1',
  designation: { status: 'PENDING' },
  registeredOrg: null,
  ...extra
});

function build(
  invitation: object | null,
  locked = true
): Record<string, jest.Mock> & { register: (invitationId?: string) => Promise<unknown> } {
  const mocks = {
    lock: jest.fn().mockResolvedValue([{ locked }]),
    findInvitation: jest.fn().mockResolvedValue(invitation),
    claim: jest.fn().mockResolvedValue({ count: 1 }),
    otherMembers: jest.fn().mockResolvedValue(0),
    linkOrganisation: jest.fn().mockResolvedValue({}),
    completeRegistration: jest.fn(async (org) => org),
    fetchClientDetails: jest.fn().mockResolvedValue([]),
    deleteClient: jest.fn(),
    deleteOrgRoles: jest.fn(),
    // Runs the link as the repository does, inside the transaction that creates the organisation.
    createOrganization: jest.fn(async (_dto, _user, _keycloakUser, link) => {
      await link({ organisation_invitations: { updateMany: mocks.claim } }, 'org-1');
      return { id: 'org-1' };
    })
  };
  const prisma = {
    $transaction: (work: (tx: object) => Promise<unknown>) => work({ $queryRaw: mocks.lock }),
    organisation_invitations: { findFirst: mocks.findInvitation },
    user_org_roles: { count: mocks.otherMembers }
  };
  const service = new InvitedRegistrationService(
    prisma as never,
    { createOrganization: mocks.createOrganization, completeRegistration: mocks.completeRegistration } as never,
    { getUser: async () => ({ clientId: 'id', clientSecret: 'secret' }) } as never,
    { linkOrganisation: mocks.linkOrganisation } as never,
    {
      getManagementToken: async () => 'token',
      fetchClientDetails: mocks.fetchClientDetails,
      deleteClient: mocks.deleteClient
    } as never,
    { deleteOrgRoles: mocks.deleteOrgRoles } as never
  );
  const register = (invitationId = DTO.invitationId): Promise<unknown> =>
    service.register({ ...DTO, invitationId }, USER, KEYCLOAK_USER);
  return { ...mocks, register } as never;
}

async function refused(work: Promise<unknown>, statusCode: number, message: RegExp): Promise<void> {
  const error = await work.then(
    () => undefined,
    (e) => e
  );
  expect(error).toBeInstanceOf(RpcException);
  expect(error.getError()).toMatchObject({ statusCode, message: expect.stringMatching(message) });
}

describe('InvitedRegistrationService', () => {
  it('registers the organisation and records it on the invitation and the designation', async () => {
    const ctx = build(held());

    await expect(ctx.register()).resolves.toEqual({ id: 'org-1' });
    expect(ctx.findInvitation.mock.calls[0][0].where).toEqual({
      id: 'invitation-1',
      kind: 'ORGANISATION',
      purpose: 'FOUNDATIONAL_ISSUER',
      status: 'ACCEPTED',
      acceptedBy: USER
    });
    expect(ctx.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ registeredOrgId: null, acceptedBy: USER }),
        data: expect.objectContaining({ registeredOrgId: 'org-1' })
      })
    );
    expect(ctx.linkOrganisation).toHaveBeenCalledWith('designation-1', 'org-1', USER, { tx: expect.anything() });
  });

  it('refuses someone who has not accepted such an invitation', async () => {
    const ctx = build(null);
    await refused(ctx.register(), 403, /do not have an accepted invitation/);
    expect(ctx.createOrganization).not.toHaveBeenCalled();
  });

  it('refuses any organisation other than the one the invitation names', async () => {
    const ctx = build(held({ orgName: 'Another Registry' }));
    await refused(ctx.register(), 400, /"Another Registry"/);
    expect(ctx.createOrganization).not.toHaveBeenCalled();
  });

  it.each([{ status: 'WITHDRAWN' }, null])('refuses when the designation is %p', async (designation) => {
    const ctx = build(held({ designation }));
    await refused(ctx.register(), 409, /no longer open/);
    expect(ctx.createOrganization).not.toHaveBeenCalled();
  });

  it('refuses when another request used the invitation first', async () => {
    const ctx = build(held());
    ctx.claim.mockResolvedValue({ count: 0 });
    await refused(ctx.register(), 409, /already been used/);
    expect(ctx.linkOrganisation).not.toHaveBeenCalled();
  });

  it('answers a designation withdrawn meanwhile as a conflict, not a server error', async () => {
    const ctx = build(held());
    ctx.linkOrganisation.mockRejectedValue(new DesignationError(DesignationErrorCode.WRONG_STATE, 'It has changed.'));
    await refused(ctx.register(), 409, /It has changed/);
  });

  it('refuses a second request while the first is still running', async () => {
    const ctx = build(held(), false);
    await refused(ctx.register(), 409, /already being registered/);
    expect(ctx.findInvitation).not.toHaveBeenCalled();
  });

  it('locks each invitation separately, so officials do not hold each other up', async () => {
    const ctx = build(held());
    await ctx.register('invitation-1');
    await ctx.register('invitation-2');
    const [first, second] = ctx.lock.mock.calls.map(([, key]) => key);
    expect(first).toContain('invitation-1');
    expect(second).toContain('invitation-2');
  });

  describe('once the invitation has an organisation', () => {
    const org = { id: 'org-1', name: NAME, idpId: null };

    it('refuses to register another when it is set up', async () => {
      const ctx = build(held({ registeredOrg: { ...org, idpId: 'idp-1' } }));
      await refused(ctx.register(), 409, /already been used/);
      expect(ctx.completeRegistration).not.toHaveBeenCalled();
    });

    it('finishes the same organisation when its set-up failed, even after a withdrawal', async () => {
      const ctx = build(held({ registeredOrg: { ...org }, designation: { status: 'WITHDRAWN' } }));
      ctx.fetchClientDetails.mockResolvedValue([{ id: 'half-made-client' }]);

      await expect(ctx.register()).resolves.toMatchObject({ id: 'org-1' });
      // Only other people count as members: the failed attempt may have left the official's own owner role.
      expect(ctx.otherMembers).toHaveBeenCalledWith({ where: { orgId: 'org-1', userId: { not: USER } } });
      expect(ctx.deleteClient).toHaveBeenCalledWith('half-made-client', 'token');
      expect(ctx.deleteOrgRoles).toHaveBeenCalledWith(USER, 'org-1');
      expect(ctx.completeRegistration).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'org-1' }),
        expect.objectContaining({ name: NAME }),
        USER,
        KEYCLOAK_USER,
        true
      );
      expect(ctx.createOrganization).not.toHaveBeenCalled();
    });

    it('finishes on the first retry with the real deleteClient, whose response refers to itself', async () => {
      const ctx = build(held({ registeredOrg: { ...org } }));
      const response: Record<string, unknown> = { status: 204 };
      response.request = { res: response };
      const real = new ClientRegistrationService(
        { httpDelete: async () => response } as never,
        { GetClientIdpURL: async () => 'https://keycloak.example.com/clients/half-made-client' } as never
      );
      ctx.fetchClientDetails.mockResolvedValue([{ id: 'half-made-client' }]);
      ctx.deleteClient.mockImplementation((id: string, token: string) => real.deleteClient(id, token));

      await expect(ctx.register()).resolves.toMatchObject({ id: 'org-1' });
    });

    it('never gives it back to someone other people have since joined or replaced', async () => {
      const ctx = build(held({ registeredOrg: { ...org } }));
      ctx.otherMembers.mockResolvedValue(1);
      await refused(ctx.register(), 409, /already been used/);
      expect(ctx.deleteOrgRoles).not.toHaveBeenCalled();
      expect(ctx.completeRegistration).not.toHaveBeenCalled();
    });

    it('leaves it to be tried again when Keycloak is still unavailable', async () => {
      const ctx = build(held({ registeredOrg: { ...org } }));
      ctx.fetchClientDetails.mockRejectedValue(new Error('down'));
      await refused(ctx.register(), 500, /Unable to create client/);
      expect(ctx.deleteOrgRoles).not.toHaveBeenCalled();
    });
  });
});
