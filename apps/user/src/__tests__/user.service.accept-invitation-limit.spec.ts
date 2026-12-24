// Accepting an invitation at the organisation limit: refused here for a new organisation, and left to the
// organisation service for one the user already belongs to, where a designation's handover is exempt (FLOW-ORG-02 A1a).
import { Invitation } from '@credebl/enum/enum';
import { ResponseMessages } from '@credebl/common/response-messages';
import { UserService } from '../user.service';

jest.mock('apps/api-gateway/src/user/utils', () => ({ getCredentialsByAlias: jest.fn() }));

const LIMIT = '10';

function build(memberOf: string[]): {
  service: UserService;
  natsSend: jest.Mock;
  checkUserOrgExist: jest.Mock;
} {
  const checkUserOrgExist = jest.fn(async (_userId: string, orgId: string) => memberOf.includes(orgId));
  // get-organizations-count answers the limit; update-invitation-status answers the organisation service's result.
  const natsSend = jest.fn(async (_proxy: unknown, pattern: { cmd: string }) =>
    'get-organizations-count' === pattern.cmd ? Number(LIMIT) : { status: 'accepted' }
  );
  const repo = { getUserById: jest.fn(async () => ({ keycloakUserId: 'kc-1', email: 'official@agency.bt' })) };
  const service = new UserService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { checkUserOrgExist } as never,
    {} as never,
    repo as never,
    {} as never,
    { error: jest.fn(), log: jest.fn() } as never,
    {} as never,
    { send: natsSend } as never,
    {} as never
  );
  return { service, natsSend, checkUserOrgExist };
}

const accept = (orgId: string): never =>
  ({ invitationId: 'invitation-1', orgId, status: Invitation.ACCEPTED }) as never;

describe('UserService.acceptRejectInvitations at the organisation limit', () => {
  const previous = process.env.MAX_ORG_LIMIT;
  beforeAll(() => {
    process.env.MAX_ORG_LIMIT = LIMIT;
  });
  afterAll(() => {
    process.env.MAX_ORG_LIMIT = previous;
  });

  it('refuses joining a new organisation, without asking the organisation service', async () => {
    const { service, natsSend } = build([]);

    await expect(service.acceptRejectInvitations(accept('org-new'), 'user-1')).rejects.toMatchObject({
      message: ResponseMessages.user.error.userOrgsLimit
    });
    expect(natsSend.mock.calls.map(([, pattern]) => pattern.cmd)).not.toContain('update-invitation-status');
  });

  it('passes an invitation to an organisation the user already belongs to on to the organisation service', async () => {
    const { service, natsSend, checkUserOrgExist } = build(['org-authority']);

    await expect(service.acceptRejectInvitations(accept('org-authority'), 'user-1')).resolves.toEqual({
      status: 'accepted'
    });
    expect(checkUserOrgExist).toHaveBeenCalledWith('user-1', 'org-authority');
    expect(natsSend.mock.calls.map(([, pattern]) => pattern.cmd)).toEqual(['update-invitation-status']);
  });

  it('still counts the organisations when the invitation names none', async () => {
    const { service, checkUserOrgExist } = build(['org-authority']);

    await expect(service.acceptRejectInvitations(accept(undefined as never), 'user-1')).rejects.toMatchObject({
      message: ResponseMessages.user.error.userOrgsLimit
    });
    expect(checkUserOrgExist).not.toHaveBeenCalled();
  });

  it('does not check membership for a decline', async () => {
    const { service, checkUserOrgExist } = build([]);

    await service.acceptRejectInvitations(
      { invitationId: 'invitation-1', orgId: 'org-new', status: Invitation.REJECTED } as never,
      'user-1'
    );
    expect(checkUserOrgExist).not.toHaveBeenCalled();
  });
});
