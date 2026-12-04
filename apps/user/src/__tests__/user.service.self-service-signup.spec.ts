// With public sign-up off, only invitees may start a sign-up; everyone else is refused before anything is written or sent.
/* eslint-disable camelcase */
import { RpcException } from '@nestjs/microservices';
import { ResponseMessages } from '@credebl/common/response-messages';
import { UserService } from '../user.service';
import { UserRepository } from '../../repositories/user.repository';
import { SignupErrorCode } from '../set-password-token/signup-error';
import { SELF_SERVICE_SIGNUP_ENV, isSelfServiceSignupEnabled } from '../self-service-signup';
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

function buildUserService(pendingOrganisationInvitees: string[] = []): {
  service: UserService;
  repo: Record<string, jest.Mock>;
  sendEmail: jest.Mock;
} {
  const repo = {
    checkUserExist: jest.fn(async () => null),
    hasPendingOrganisationInvitation: jest.fn(async (email: string) => pendingOrganisationInvitees.includes(email)),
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

  it('lets an agency or admin invitee start the normal sign-up', async () => {
    const { service, repo, sendEmail } = buildUserService([AGENCY_INVITEE]);

    await service.sendVerificationMail(signupRequest(AGENCY_INVITEE));

    expect(repo.hasPendingOrganisationInvitation).toHaveBeenCalledWith(AGENCY_INVITEE);
    expect(repo.createUser).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].emailTo).toBe(AGENCY_INVITEE);
  });

  it('lets a colleague invitee through on the invitation id, which the gateway has already checked', async () => {
    const { service, repo, sendEmail } = buildUserService();

    await service.sendVerificationMail(signupRequest(COLLEAGUE_INVITEE, 'invitation-1'));

    expect(repo.hasPendingOrganisationInvitation).not.toHaveBeenCalled();
    expect(repo.createInvitedUserWithSetPasswordToken).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].emailTo).toBe(COLLEAGUE_INVITEE);
  });
});

describe('POST /auth/verification-mail with public sign-up on', () => {
  it('lets anyone start a sign-up, as before', async () => {
    process.env[SELF_SERVICE_SIGNUP_ENV] = 'true';
    const { service, repo, sendEmail } = buildUserService();

    await service.sendVerificationMail(signupRequest(UNINVITED));

    expect(repo.hasPendingOrganisationInvitation).not.toHaveBeenCalled();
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
