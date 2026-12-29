// With public sign-up off, only invitees may start or finish a sign-up; everyone else is refused before anything is written or sent.
/* eslint-disable camelcase */
import { RpcException } from '@nestjs/microservices';
import { ResponseMessages } from '@credebl/common/response-messages';
import { UserService } from '../user.service';
import { UserRepository } from '../../repositories/user.repository';
import { SignupErrorCode } from '../set-password-token/signup-error';
import { SELF_SERVICE_SIGNUP_ENV, isSelfServiceSignupEnabled } from '../self-service-signup';
import { Invitation } from '@credebl/enum/enum';
import { InvitationStatus } from 'apps/organization/src/organisation-invitations/organisation-invitations.types';

jest.mock('apps/api-gateway/src/user/utils', () => ({
  getCredentialsByAlias: jest.fn(async () => ({
    clientId: 'client-1',
    clientSecret: 'client-secret',
    domain: 'https://studio.example.test'
  }))
}));

const UNINVITED = 'stranger@example.bt';
const AGENCY_INVITEE = 'official@agency.gov.bt';
const COLLEAGUE_INVITEE = 'colleague@business.bt';

function buildUserService(pendingInvitees: string[] = []): {
  service: UserService;
  repo: Record<string, jest.Mock>;
  sendEmail: jest.Mock;
} {
  const repo = {
    checkUserExist: jest.fn(async () => null),
    hasPendingInvitation: jest.fn(async (email: string) => pendingInvitees.includes(email)),
    findSetPasswordToken: jest.fn(async (token: string) => ({
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60_000),
      user: { email: token }
    })),
    getUserDetails: jest.fn(async () => null),
    updateUserInfo: jest.fn(),
    createUser: jest.fn(async (details: { email: string }) => ({ id: 'user-1', email: details.email })),
    createInvitedUserWithSetPasswordToken: jest.fn(async (details: { email: string }) => ({
      id: 'user-2',
      email: details.email,
      isEmailVerified: false
    })),
    deleteUnfinishedInvitedUser: jest.fn()
  };
  const sendEmail = jest.fn(async () => true);
  const prisma = { platform_config: { findMany: jest.fn(async () => [{ emailFrom: 'noreply@example.test' }]) } };
  const clientRegistrationService = {
    getManagementToken: jest.fn(async () => 'mgmt-token'),
    getClientRedirectUrl: jest.fn(async () => [{ redirectUris: ['https://studio.example.test/verify'] }])
  };
  const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };

  const service = new UserService(
    prisma as never,
    clientRegistrationService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    repo as never,
    {} as never,
    logger as never,
    {} as never,
    {} as never,
    { sendEmail } as never
  );
  return { service, repo, sendEmail };
}

function signupRequest(email: string, invitationId?: string): never {
  return { email, clientAlias: 'STUDIO', platformName: 'NDI', invitationId } as never;
}

beforeAll(() => {
  process.env.FRONT_END_URL = 'https://studio.example.test';
  process.env.ADMIN_CLIENT_ALIAS = 'ADMIN';
});

afterEach(() => {
  delete process.env[SELF_SERVICE_SIGNUP_ENV];
});

describe('SELF_SERVICE_SIGNUP_ENABLED', () => {
  it('reads true and false in any case', () => {
    expect(isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: 'true' })).toBe(true);
    expect(isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: ' FALSE ' })).toBe(false);
  });

  it('refuses a missing or unclear value, so the service does not start without a deliberate choice', () => {
    expect(() => isSelfServiceSignupEnabled({})).toThrow(`${SELF_SERVICE_SIGNUP_ENV} must be set to true or false`);
    expect(() => isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: '' })).toThrow();
    expect(() => isSelfServiceSignupEnabled({ [SELF_SERVICE_SIGNUP_ENV]: 'yes' })).toThrow();
  });
});

describe('POST /auth/verification-mail with public sign-up off', () => {
  beforeEach(() => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'false';
  });

  it('refuses an uninvited address with 403 SIGN_UP_DISABLED, creating no record and sending no email', async () => {
    const { service, repo, sendEmail } = buildUserService();

    const error = await service.sendVerificationMail(signupRequest(UNINVITED)).then(
      () => undefined,
      (e) => e
    );

    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toEqual({
      statusCode: 403,
      message: ResponseMessages.user.error.signUpByInvitation,
      error: 'Forbidden',
      code: SignupErrorCode.SIGN_UP_DISABLED
    });
    expect(repo.createUser).not.toHaveBeenCalled();
    expect(repo.createInvitedUserWithSetPasswordToken).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('lets an invitee start the normal sign-up', async () => {
    const { service, repo, sendEmail } = buildUserService([AGENCY_INVITEE]);

    await service.sendVerificationMail(signupRequest(AGENCY_INVITEE));

    expect(repo.hasPendingInvitation).toHaveBeenCalledWith(AGENCY_INVITEE);
    expect(repo.createUser).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].emailTo).toBe(AGENCY_INVITEE);
  });

  it('lets a colleague invitee through on the invitation id, which the gateway has already checked', async () => {
    const { service, repo, sendEmail } = buildUserService();

    await service.sendVerificationMail(signupRequest(COLLEAGUE_INVITEE, 'invitation-1'));

    expect(repo.hasPendingInvitation).not.toHaveBeenCalled();
    expect(repo.createInvitedUserWithSetPasswordToken).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].emailTo).toBe(COLLEAGUE_INVITEE);
  });
});

// The fake repository reads the address straight from the token, and has no user row, so an allowed request stops at 404.
function finishSignup(service: UserService, email: string): Promise<unknown> {
  return service.createUserForToken({ setPasswordToken: email } as never).then(
    () => undefined,
    (e) => (e as RpcException).getError()
  );
}

describe('POST /auth/signup', () => {
  it('refuses an uninvited address with 403 SIGN_UP_DISABLED when public sign-up is off, before the account is read', async () => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'false';
    const { service, repo } = buildUserService();

    await expect(finishSignup(service, UNINVITED)).resolves.toMatchObject({
      statusCode: 403,
      code: SignupErrorCode.SIGN_UP_DISABLED
    });
    expect(repo.getUserDetails).not.toHaveBeenCalled();
    expect(repo.updateUserInfo).not.toHaveBeenCalled();
  });

  it('lets an invitee past the check when public sign-up is off', async () => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'false';
    const { service, repo } = buildUserService([AGENCY_INVITEE]);

    await expect(finishSignup(service, AGENCY_INVITEE)).resolves.toMatchObject({
      message: ResponseMessages.user.error.emailIsNotVerified
    });
    expect(repo.getUserDetails).toHaveBeenCalledWith(AGENCY_INVITEE);
  });

  it('asks for no invitation when public sign-up is on', async () => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'true';
    const { service, repo } = buildUserService();

    await finishSignup(service, UNINVITED);

    expect(repo.hasPendingInvitation).not.toHaveBeenCalled();
    expect(repo.getUserDetails).toHaveBeenCalledWith(UNINVITED);
  });
});

describe('POST /auth/verification-mail with public sign-up on', () => {
  it('lets anyone start a sign-up, as before', async () => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'true';
    const { service, repo, sendEmail } = buildUserService();

    await service.sendVerificationMail(signupRequest(UNINVITED));

    expect(repo.hasPendingInvitation).not.toHaveBeenCalled();
    expect(repo.createUser).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('UserRepository.hasPendingOrganisationInvitation', () => {
  it('counts only PENDING invitations for the address that have not passed their expiry', async () => {
    const count = jest.fn(async () => 1);
    const repository = new UserRepository({ organisation_invitations: { count } } as never, {} as never);

    await expect(repository.hasPendingOrganisationInvitation(' Official@Agency.gov.bt ')).resolves.toBe(true);

    const [[{ where }]] = count.mock.calls as unknown as [[{ where: Record<string, unknown> }]];
    expect(where.email).toBe(AGENCY_INVITEE);
    expect(where.status).toBe(InvitationStatus.PENDING);
    expect(where.OR).toEqual([{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }]);
  });

  it('answers false when there is none', async () => {
    const count = jest.fn(async () => 0);
    const repository = new UserRepository({ organisation_invitations: { count } } as never, {} as never);

    await expect(repository.hasPendingOrganisationInvitation(UNINVITED)).resolves.toBe(false);
  });
});

type Row = Record<string, unknown>;

// Answers the query from stored rows the way the database does, for the filters used here; anything else fails the test.
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([field, wanted]) => {
    if ('OR' === field) {
      return (wanted as Row[]).some((option) => matches(row, option));
    }
    if (null === wanted || 'object' !== typeof wanted) {
      return row[field] === wanted;
    }
    const { equals, mode, ...rest } = wanted as { equals: string; mode: string };
    expect({ mode, rest }).toEqual({ mode: 'insensitive', rest: {} });
    const pattern = equals
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/_/g, '.')
      .replace(/%/g, '.*');
    return new RegExp(`^${pattern}$`, 'i').test(String(row[field]));
  });
}

describe('UserRepository.hasPendingInvitation', () => {
  const PENDING = Invitation.PENDING as string;
  const toCreate = { email: AGENCY_INVITEE, status: 'accepted', type: 'ecosystem', ecosystemId: null };
  const asMember = { email: AGENCY_INVITEE, status: PENDING, type: 'member', ecosystemId: 'ecosystem-1' };

  function repositoryWith(stored: { organisation?: number; member?: Row[]; ecosystem?: Row[] }): UserRepository {
    const table = (rows: Row[] = []): { findMany: jest.Mock } => ({
      findMany: jest.fn(async ({ where }: { where: Row }) => rows.filter((row) => matches(row, where)))
    });
    const prisma = {
      organisation_invitations: { count: jest.fn(async () => stored.organisation ?? 0) },
      org_invitations: table(stored.member),
      ecosystem_invitations: table(stored.ecosystem)
    };
    return new UserRepository(prisma as never, {} as never);
  }

  it.each([
    ['to register an organisation', { organisation: 1 }, true],
    ['to join an organisation', { member: [{ email: AGENCY_INVITEE, status: PENDING }] }, true],
    ['to join an organisation, already accepted', { member: [{ email: AGENCY_INVITEE, status: 'accepted' }] }, false],
    ['to create an ecosystem', { ecosystem: [toCreate] }, true],
    ['to create an ecosystem that exists by now', { ecosystem: [{ ...toCreate, ecosystemId: 'ecosystem-1' }] }, false],
    ['to join an ecosystem', { ecosystem: [asMember] }, true],
    ['to join an ecosystem, already accepted', { ecosystem: [{ ...asMember, status: 'accepted' }] }, false],
    ['to join an ecosystem, rejected', { ecosystem: [{ ...asMember, status: 'rejected' }] }, false],
    ['stored in another case', { ecosystem: [{ ...asMember, email: 'OFFICIAL@Agency.gov.bt' }] }, true],
    ['for somebody else', { ecosystem: [{ ...toCreate, email: COLLEAGUE_INVITEE }] }, false]
  ])('an invitation %s', async (_kind, stored, counts) => {
    await expect(repositoryWith(stored).hasPendingInvitation(' Official@agency.gov.bt ')).resolves.toBe(counts);
  });

  it('does not take a similar address for the invited one', async () => {
    const repository = repositoryWith({ ecosystem: [{ ...toCreate, email: 'firstXlast@agency.gov.bt' }] });

    await expect(repository.hasPendingInvitation('first_last@agency.gov.bt')).resolves.toBe(false);
  });
});
