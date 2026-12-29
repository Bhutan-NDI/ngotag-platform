/* eslint-disable camelcase */
import { InviteType } from '@credebl/enum/enum';
import { ResponseMessages } from '@credebl/common/response-messages';
import { SELF_SERVICE_SIGNUP_ENV, isSelfServiceSignupEnabled } from '../self-service-signup';
import { UserRepository } from '../../repositories/user.repository';
import { UserService } from '../user.service';

jest.mock('apps/api-gateway/src/user/utils', () => ({
  getCredentialsByAlias: jest.fn(async () => ({
    clientId: 'client-1',
    clientSecret: 'client-secret',
    domain: 'https://studio.example.test'
  }))
}));

const INVITED = 'colleague@business.bt';
const UNINVITED = 'stranger@example.bt';

function build(): { service: UserService; repo: Record<string, jest.Mock>; sendEmail: jest.Mock } {
  const repo = {
    checkUserExist: jest.fn(async () => null),
    hasPendingInvitation: jest.fn(async (email: string) => INVITED === email),
    createUser: jest.fn(async (details: { email: string }) => ({ id: 'user-1', email: details.email })),
    createInvitedUserWithSetPasswordToken: jest.fn(async (details: { email: string }) => ({
      id: 'user-2',
      email: details.email
    })),
    findSetPasswordToken: jest.fn(async (token: string) => ({
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60_000),
      user: { email: token }
    })),
    getUserDetails: jest.fn(async () => null),
    updateUserInfo: jest.fn()
  };
  const sendEmail = jest.fn(async () => true);
  const prisma = { platform_config: { findMany: jest.fn(async () => [{ emailFrom: 'noreply@example.test' }]) } };
  const clientRegistrationService = {
    getManagementToken: jest.fn(async () => 'token'),
    getClientRedirectUrl: jest.fn(async () => [{ redirectUris: ['https://studio.example.test/verify'] }])
  };
  const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };
  const none = {} as never;
  const service = new UserService(
    prisma as never,
    clientRegistrationService as never,
    none,
    none,
    none,
    none,
    none,
    repo as never,
    none,
    logger as never,
    none,
    none,
    { sendEmail } as never
  );
  return { service, repo, sendEmail };
}

const request = (email: string, invitationId?: string): never =>
  ({ email, clientAlias: 'STUDIO', platformName: 'NDI', invitationId }) as never;
// The repository mock takes the address itself as that address's valid token.
const finish = (email: string): never => ({ email, setPasswordToken: email }) as never;
const forbidden = { error: { statusCode: 403, message: ResponseMessages.user.error.signUpByInvitation } };

beforeAll(() => {
  process.env.FRONT_END_URL = 'https://studio.example.test';
  process.env.ADMIN_CLIENT_ALIAS = 'ADMIN';
});

beforeEach(() => {
  process.env[SELF_SERVICE_SIGNUP_ENV] = 'false';
});

afterAll(() => {
  delete process.env[SELF_SERVICE_SIGNUP_ENV];
});

describe('SELF_SERVICE_SIGNUP_ENABLED', () => {
  it('reads true and false in any case and refuses anything else', () => {
    expect(isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: 'true' })).toBe(true);
    expect(isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: ' FALSE ' })).toBe(false);
    expect(() => isSelfServiceSignupEnabled({})).toThrow();
    expect(() => isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: 'yes' })).toThrow();
  });
});

describe('sign-up by invitation', () => {
  it('refuses to start for an address without an invitation, and writes and sends nothing', async () => {
    const { service, repo, sendEmail } = build();
    await expect(service.sendVerificationMail(request(UNINVITED))).rejects.toMatchObject(forbidden);
    expect(repo.createUser).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('starts for an address with a pending invitation', async () => {
    const { service, repo, sendEmail } = build();
    await service.sendVerificationMail(request(INVITED));
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(repo.createUser).toHaveBeenCalledTimes(1);
  });

  it('starts from an invitation link, without a second lookup', async () => {
    const { service, repo } = build();
    await service.sendVerificationMail(request(INVITED, 'invitation-1'));
    expect(repo.hasPendingInvitation).not.toHaveBeenCalled();
    expect(repo.createInvitedUserWithSetPasswordToken).toHaveBeenCalledTimes(1);
  });

  it('refuses to finish an account that was started without an invitation', async () => {
    const { service, repo } = build();
    await expect(service.createUserForToken(finish(UNINVITED))).rejects.toMatchObject(forbidden);
    expect(repo.getUserDetails).not.toHaveBeenCalled();
    expect(repo.updateUserInfo).not.toHaveBeenCalled();
  });

  it('lets an invited address go on to finish the account', async () => {
    const { service, repo } = build();
    await expect(service.createUserForToken(finish(INVITED))).rejects.toMatchObject({
      error: { message: ResponseMessages.user.error.emailIsNotVerified }
    });
    expect(repo.getUserDetails).toHaveBeenCalledWith(INVITED);
  });

  it('changes nothing while public sign-up is on', async () => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'true';
    const { service, repo } = build();
    await service.sendVerificationMail(request(UNINVITED));
    expect(repo.createUser).toHaveBeenCalledTimes(1);
    expect(repo.hasPendingInvitation).not.toHaveBeenCalled();
  });
});

describe('hasPendingInvitation', () => {
  type Row = { email: string; status: string; type?: string; ecosystemId?: string | null };
  type Condition = Partial<Omit<Row, 'email'>> & { OR?: Condition[] };

  // Answers the real conditions, so a row the query would miss in the database is missed here too.
  const matches = (row: Row, { OR, ...fields }: Condition): boolean =>
    Object.entries(fields).every(([field, value]) => row[field as keyof Row] === value) &&
    (!OR || OR.some((condition) => matches(row, condition)));
  const table = (rows: Row[]): { findMany: jest.Mock } => ({
    findMany: jest.fn(async ({ where: { email, ...rest } }: { where: Condition & { email: unknown } }) => {
      expect(email).toMatchObject({ mode: 'insensitive' });
      return rows.filter((row) => matches(row, rest));
    })
  });
  const lookup = (org: Row[], ecosystem: Row[] = []): UserRepository =>
    new UserRepository(
      { org_invitations: table(org), ecosystem_invitations: table(ecosystem) } as never,
      { error: jest.fn() } as never
    );
  const pending = (email: string): Row => ({ email, status: 'pending' });

  it('finds organisation and ecosystem invitations in any letter case', async () => {
    expect(await lookup([pending('Colleague@Business.bt')]).hasPendingInvitation(INVITED)).toBe(true);
    expect(await lookup([], [pending(INVITED)]).hasPendingInvitation(' COLLEAGUE@business.bt ')).toBe(true);
    expect(await lookup([]).hasPendingInvitation(INVITED)).toBe(false);
  });

  it('counts an invitation to create an ecosystem until the ecosystem exists', async () => {
    const toCreate: Row = { email: INVITED, status: 'accepted', type: InviteType.ECOSYSTEM, ecosystemId: null };
    expect(await lookup([], [toCreate]).hasPendingInvitation(INVITED)).toBe(true);
    expect(await lookup([], [{ ...toCreate, ecosystemId: 'ecosystem-1' }]).hasPendingInvitation(INVITED)).toBe(false);
  });

  it('does not count invitations that were already answered', async () => {
    const member: Row = { email: INVITED, status: 'accepted', type: InviteType.MEMBER, ecosystemId: null };
    const answered: Row = { email: INVITED, status: 'accepted' };
    expect(await lookup([answered], [member]).hasPendingInvitation(INVITED)).toBe(false);
  });

  it('does not take another address that only matches as a pattern', async () => {
    expect(await lookup([pending('ab@example.bt')]).hasPendingInvitation('a_@example.bt')).toBe(false);
  });
});
