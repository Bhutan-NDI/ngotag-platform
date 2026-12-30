// Sign-up must not be possible with a verified email alone; the set-password token has to be presented.
import { RpcException } from '@nestjs/microservices';
import { OrgRoles } from 'libs/org-roles/enums';
import { ResponseMessages } from '@credebl/common/response-messages';
import { UserService } from '../user.service';
import {
  IIssuedSetPasswordToken,
  ISetPasswordLinkContext,
  SET_PASSWORD_TOKEN_TTL_MS,
  generateSetPasswordToken,
  hashSetPasswordToken
} from '../set-password-token/set-password-token';
import { SignupErrorCode } from '../set-password-token/signup-error';

jest.mock('apps/api-gateway/src/user/utils', () => ({
  getCredentialsByAlias: jest.fn(async () => ({
    clientId: 'client-1',
    clientSecret: 'client-secret',
    domain: 'https://studio.example.test'
  }))
}));

const INVITED = 'invitee@agency.gov.bt';
const OTHER = 'someone-else@agency.gov.bt';
const INVALID = ResponseMessages.user.error.setPasswordLinkInvalid;
const EXPIRED = ResponseMessages.user.error.setPasswordLinkExpired;

interface IFakeUser {
  id: string;
  email: string;
  isEmailVerified: boolean;
  verificationCode: string;
  keycloakUserId: string | null;
  supabaseUserId: string | null;
  clientId: string;
  clientSecret: string;
}

interface IFakeToken {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  linkContext: ISetPasswordLinkContext;
}

// In-memory stand-in for the user and token tables, keyed by hash like the real one.
class FakeUserRepository {
  users = new Map<string, IFakeUser>();
  tokens = new Map<string, IFakeToken>();

  addUser(email: string, overrides: Partial<IFakeUser> = {}): IFakeUser {
    const created: IFakeUser = {
      id: `user-${this.users.size + 1}`,
      email,
      isEmailVerified: true,
      verificationCode: 'verify-code',
      keycloakUserId: null,
      supabaseUserId: null,
      clientId: 'client-1',
      clientSecret: 'client-secret',
      ...overrides
    };
    this.users.set(email, created);
    return created;
  }

  giveToken(userId: string, issued: IIssuedSetPasswordToken, linkContext: ISetPasswordLinkContext = {}): void {
    this.tokens.set(userId, { userId, tokenHash: issued.tokenHash, expiresAt: issued.expiresAt, linkContext });
  }

  byId(userId: string): IFakeUser | undefined {
    return [...this.users.values()].find((u) => u.id === userId);
  }

  checkUserExist = jest.fn(async (email: string) => this.users.get(email) ?? null);
  getUserDetails = jest.fn(async (email: string) => this.users.get(email) ?? null);
  updateUserInfo = jest.fn(async (email: string) => this.users.get(email));
  storeUserRole = jest.fn();
  getUserRole = jest.fn();
  addAccountDetails = jest.fn();

  createInvitedUserWithSetPasswordToken = jest.fn(
    async (
      details: { email: string },
      verifyCode: string,
      issued: IIssuedSetPasswordToken,
      linkContext: ISetPasswordLinkContext
    ) => {
      const created = this.addUser(details.email, { verificationCode: verifyCode, isEmailVerified: false });
      this.giveToken(created.id, issued, linkContext);
      return created;
    }
  );
  verifyUserAndIssueSetPasswordToken = jest.fn(async (email: string, issued: IIssuedSetPasswordToken) => {
    const owner = this.users.get(email);
    owner.isEmailVerified = true;
    this.giveToken(owner.id, issued);
  });
  replaceSetPasswordToken = jest.fn(async (userId: string, issued: IIssuedSetPasswordToken) => {
    this.giveToken(userId, issued, this.tokens.get(userId).linkContext);
  });
  findSetPasswordToken = jest.fn(async (rawToken: string) => {
    const row = rawToken && [...this.tokens.values()].find((t) => t.tokenHash === hashSetPasswordToken(rawToken));
    if (!row) {
      return null;
    }
    const owner = this.byId(row.userId);
    return {
      userId: row.userId,
      expiresAt: row.expiresAt,
      linkContext: row.linkContext,
      user: { email: owner.email, keycloakUserId: owner.keycloakUserId, supabaseUserId: owner.supabaseUserId }
    };
  });
  findSetPasswordTokenByUserId = jest.fn(async (userId: string) => this.tokens.get(userId) ?? null);
  saveSetPasswordToken = jest.fn(
    async (userId: string, issued: IIssuedSetPasswordToken, linkContext: ISetPasswordLinkContext) => {
      this.giveToken(userId, issued, linkContext);
    }
  );
  hasPendingInvitation = jest.fn(async () => false);
  completeSignupWithSetPasswordToken = jest.fn(async (userId: string, keycloakUserId: string) => {
    const owner = this.byId(userId);
    owner.keycloakUserId = keycloakUserId;
    owner.isEmailVerified = true;
    this.tokens.delete(userId);
  });
  deleteUnfinishedInvitedUser = jest.fn(async (userId: string) => {
    const owner = this.byId(userId);
    this.tokens.delete(userId);
    this.users.delete(owner.email);
  });
}

function buildUserService(): {
  service: UserService;
  repo: FakeUserRepository;
  createKeycloakUser: jest.Mock;
  sendEmail: jest.Mock;
} {
  const repo = new FakeUserRepository();
  const createKeycloakUser = jest.fn(async () => ({ keycloakUserId: 'kc-1' }));
  const sendEmail = jest.fn(async () => true);
  // eslint-disable-next-line camelcase
  const prisma = { platform_config: { findMany: jest.fn(async () => [{ emailFrom: 'noreply@example.test' }]) } };
  const clientRegistrationService = {
    getManagementToken: jest.fn(async () => 'mgmt-token'),
    createUser: createKeycloakUser,
    getAllRealmRoles: jest.fn(async () => [{ id: 'role-holder', name: OrgRoles.HOLDER }]),
    createUserHolderRole: jest.fn()
  };
  const commonService = { decryptPassword: jest.fn(async () => 'plain-password') };
  const orgRoleService = { getRole: jest.fn(async () => ({ id: 'org-role-holder' })) };
  const userOrgRoleService = { createUserOrgRole: jest.fn() };
  const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn() };

  const service = new UserService(
    prisma as never,
    clientRegistrationService as never,
    {} as never,
    commonService as never,
    orgRoleService as never,
    userOrgRoleService as never,
    {} as never,
    repo as never,
    {} as never,
    logger as never,
    {} as never,
    {} as never,
    { sendEmail } as never
  );
  return { service, repo, createKeycloakUser, sendEmail };
}

function signupPayload(email: string | undefined, setPasswordToken?: string): never {
  return {
    email,
    firstName: 'Pema',
    lastName: 'Wangmo',
    password: 'encrypted',
    isPasskey: false,
    setPasswordToken
  } as never;
}

async function expectRefused(
  promise: Promise<unknown>,
  statusCode: number,
  message: string,
  code?: SignupErrorCode
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e) => e
  );
  expect(error).toBeInstanceOf(RpcException);
  expect((error as RpcException).getError()).toEqual(
    expect.objectContaining({ statusCode, message, ...(code ? { code } : {}) })
  );
}

function linkInLastEmail(sendEmail: jest.Mock): { to: string; url: URL } {
  const [emailData] = sendEmail.mock.calls[sendEmail.mock.calls.length - 1];
  const href = /href="([^"]+)"/.exec(emailData.emailHtml)[1].replace(/&amp;/g, '&');
  return { to: emailData.emailTo, url: new URL(href) };
}

beforeAll(() => {
  process.env.FRONT_END_URL = 'https://studio.example.test';
  process.env.ADMIN_CLIENT_ALIAS = 'ADMIN';
  process.env.SELF_SERVICE_SIGNUP_ENABLED = 'true';
});

describe('POST /auth/signup needs a valid set-password token', () => {
  it('refuses a verified address with no token, and creates no Keycloak user', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    repo.addUser(INVITED);

    await expectRefused(
      service.createUserForToken(signupPayload(INVITED)),
      400,
      INVALID,
      SignupErrorCode.SET_PASSWORD_LINK_INVALID
    );
    expect(createKeycloakUser).not.toHaveBeenCalled();
  });

  it('refuses a wrong token', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    const owner = repo.addUser(INVITED);
    repo.giveToken(owner.id, generateSetPasswordToken());

    await expectRefused(service.createUserForToken(signupPayload(INVITED, 'not-the-token')), 400, INVALID);
    expect(createKeycloakUser).not.toHaveBeenCalled();
  });

  it('refuses a token issued for another address, with the same answer as an unknown token', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(repo.addUser(OTHER).id, issued);

    await expectRefused(service.createUserForToken(signupPayload(INVITED, issued.token)), 400, INVALID);
    expect(createKeycloakUser).not.toHaveBeenCalled();
  });

  it('refuses an expired token with 410, so the client can offer "Send me a new link"', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken(new Date(Date.now() - SET_PASSWORD_TOKEN_TTL_MS - 1000));
    repo.giveToken(owner.id, issued);

    await expectRefused(
      service.createUserForToken(signupPayload(INVITED, issued.token)),
      410,
      EXPIRED,
      SignupErrorCode.SET_PASSWORD_LINK_EXPIRED
    );
    expect(createKeycloakUser).not.toHaveBeenCalled();
  });

  it('works once with a valid token, then the same token is refused', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);

    await expect(service.createUserForToken(signupPayload(INVITED, issued.token))).resolves.toEqual({
      userId: owner.id
    });
    expect(createKeycloakUser).toHaveBeenCalledTimes(1);
    expect(repo.completeSignupWithSetPasswordToken).toHaveBeenCalledWith(owner.id, 'kc-1');

    await expectRefused(service.createUserForToken(signupPayload(INVITED, issued.token)), 400, INVALID);
    expect(createKeycloakUser).toHaveBeenCalledTimes(1);
  });

  it('accepts the address in any case', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);

    await expect(service.createUserForToken(signupPayload('Invitee@Agency.gov.bt', issued.token))).resolves.toEqual({
      userId: owner.id
    });
  });

  it('takes the address from the token when the client sends none', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);

    await expect(service.createUserForToken(signupPayload(undefined, issued.token))).resolves.toEqual({
      userId: owner.id
    });
    expect(createKeycloakUser.mock.calls[0][0]).toEqual(expect.objectContaining({ email: INVITED }));
  });

  it('refuses an existing account with ACCOUNT_EXISTS', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    const owner = repo.addUser(INVITED, { keycloakUserId: 'kc-old' });
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);

    await expectRefused(
      service.createUserForToken(signupPayload(undefined, issued.token)),
      409,
      ResponseMessages.user.error.exists,
      SignupErrorCode.ACCOUNT_EXISTS
    );
    expect(createKeycloakUser).not.toHaveBeenCalled();
  });

  it('keeps the token usable when Keycloak fails, so the person can retry', async () => {
    const { service, repo, createKeycloakUser } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);
    createKeycloakUser.mockRejectedValueOnce(new Error('keycloak down'));

    await expect(service.createUserForToken(signupPayload(INVITED, issued.token))).rejects.toBeInstanceOf(RpcException);
    expect(repo.tokens.get(owner.id)?.tokenHash).toBe(issued.tokenHash);

    await expect(service.createUserForToken(signupPayload(INVITED, issued.token))).resolves.toEqual({
      userId: owner.id
    });
  });
});

describe('Opening the verification link issues the set-password token', () => {
  it('verifies and issues the token in one call, and stores only its hash', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED, { isEmailVerified: false, verificationCode: 'code-123' });

    const verified = await service.verifyEmail({ email: INVITED, verificationCode: 'code-123' } as never);

    expect(repo.verifyUserAndIssueSetPasswordToken).toHaveBeenCalledTimes(1);
    expect(repo.tokens.get(owner.id).tokenHash).toBe(hashSetPasswordToken(verified.setPasswordToken));
    await expect(service.createUserForToken(signupPayload(INVITED, verified.setPasswordToken))).resolves.toEqual({
      userId: owner.id
    });
  });

  it('issues nothing for a wrong verification code', async () => {
    const { service, repo } = buildUserService();
    repo.addUser(INVITED, { isEmailVerified: false, verificationCode: 'code-123' });

    await expect(service.verifyEmail({ email: INVITED, verificationCode: 'guess' } as never)).rejects.toBeInstanceOf(
      RpcException
    );
    expect(repo.tokens.size).toBe(0);
  });
});

describe('Invitation link: the token goes to the invited inbox only', () => {
  const invitation = { email: INVITED, clientAlias: 'STUDIO', invitationId: 'invitation-1', platformName: 'NDI' };

  it('creates the account unverified and emails the link, returning no token to the caller', async () => {
    const { service, repo, sendEmail } = buildUserService();

    const created = await service.sendVerificationMail({ ...invitation } as never);

    expect(created.isEmailVerified).toBe(false);
    const { to, url } = linkInLastEmail(sendEmail);
    const token = url.searchParams.get('setPasswordToken');
    expect(to).toBe(INVITED);
    expect(url.searchParams.get('invitationId')).toBe('invitation-1');
    expect(url.searchParams.has('email')).toBe(false);
    expect(repo.tokens.get(created.id).tokenHash).toBe(hashSetPasswordToken(token));
    expect(JSON.stringify(created)).not.toContain(token);
  });

  it('closes the takeover: knowing the address and the invitation is not enough to set the password', async () => {
    const { service, createKeycloakUser } = buildUserService();
    await service.sendVerificationMail({ ...invitation } as never);

    await expectRefused(service.createUserForToken(signupPayload(INVITED)), 400, INVALID);
    await expectRefused(service.createUserForToken(signupPayload(INVITED, 'guessed')), 400, INVALID);
    expect(createKeycloakUser).not.toHaveBeenCalled();
  });

  it('marks the email verified only when the emailed token is used', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const created = await service.sendVerificationMail({ ...invitation } as never);
    const token = linkInLastEmail(sendEmail).url.searchParams.get('setPasswordToken');

    await expect(service.createUserForToken(signupPayload(INVITED, token))).resolves.toEqual({ userId: created.id });
    expect(repo.users.get(INVITED).isEmailVerified).toBe(true);
  });

  it('escapes request-supplied branding, so it cannot add markup around the real link', async () => {
    const { service, sendEmail } = buildUserService();

    await service.sendVerificationMail({
      ...invitation,
      platformName: '<a href="https://evil.test">NDI</a>',
      brandLogoUrl: 'https://logo.test/x.png" onerror="alert(1)'
    } as never);

    const [[emailData]] = sendEmail.mock.calls;
    expect(emailData.emailHtml).not.toContain('<a href="https://evil.test">');
    expect(emailData.emailHtml).toContain('&lt;a href=&quot;https://evil.test&quot;&gt;NDI&lt;/a&gt;');
    expect(emailData.emailHtml).not.toContain('" onerror="');
    expect(linkInLastEmail(sendEmail).url.origin).toBe('https://studio.example.test');
  });

  it('removes the new account if the email cannot be sent, so the invitee can retry', async () => {
    const { service, repo, sendEmail } = buildUserService();
    sendEmail.mockResolvedValueOnce(false);

    await expect(service.sendVerificationMail({ ...invitation } as never)).rejects.toBeInstanceOf(RpcException);
    expect(repo.deleteUnfinishedInvitedUser).toHaveBeenCalledTimes(1);
    expect(repo.users.size).toBe(0);
  });
});

describe('"Send me a new link"', () => {
  it('emails a fresh link for an expired token; the old one stops working and the new one works', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const owner = repo.addUser(INVITED);
    const old = generateSetPasswordToken(new Date(Date.now() - SET_PASSWORD_TOKEN_TTL_MS - 1000));
    repo.giveToken(owner.id, old);

    await service.requestSetPasswordLink(old.token);

    const { to, url } = linkInLastEmail(sendEmail);
    const token = url.searchParams.get('setPasswordToken');
    expect(to).toBe(INVITED);
    expect(token).not.toBe(old.token);
    await expectRefused(service.createUserForToken(signupPayload(INVITED, old.token)), 400, INVALID);
    await expect(service.createUserForToken(signupPayload(INVITED, token))).resolves.toEqual({ userId: owner.id });
  });

  it('keeps the invitation and branding on the new link', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const owner = repo.addUser(INVITED, { isEmailVerified: false });
    const old = generateSetPasswordToken(new Date(Date.now() - 61_000));
    repo.giveToken(owner.id, old, { invitationId: 'invitation-1', clientAlias: 'STUDIO', platformName: 'NDI' });

    await service.requestSetPasswordLink(old.token);

    const { url } = linkInLastEmail(sendEmail);
    expect(url.searchParams.get('invitationId')).toBe('invitation-1');
    expect(url.searchParams.get('clientAlias')).toBe('STUDIO');
  });

  it('refuses an unknown or missing token and sends nothing', async () => {
    const { service, sendEmail } = buildUserService();

    await expectRefused(service.requestSetPasswordLink('unknown'), 400, INVALID);
    await expectRefused(service.requestSetPasswordLink(''), 400, INVALID);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the old token if the email fails', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const owner = repo.addUser(INVITED);
    const old = generateSetPasswordToken(new Date(Date.now() - 61_000));
    repo.giveToken(owner.id, old);
    sendEmail.mockResolvedValueOnce(false);

    await expect(service.requestSetPasswordLink(old.token)).rejects.toBeInstanceOf(RpcException);
    expect(repo.tokens.get(owner.id).tokenHash).toBe(old.tokenHash);
  });

  it('refuses with 409 within a minute of the last link, sending nothing and leaving the token valid', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const owner = repo.addUser(INVITED);
    const recent = generateSetPasswordToken(new Date(Date.now() - 50_000));
    repo.giveToken(owner.id, recent);

    await expectRefused(
      service.requestSetPasswordLink(recent.token),
      409,
      ResponseMessages.user.error.verificationAlreadySent
    );

    expect(sendEmail).not.toHaveBeenCalled();
    expect(repo.tokens.get(owner.id).tokenHash).toBe(recent.tokenHash);
  });
});

describe('Opening a verification link that was already used', () => {
  it('answers VERIFICATION_LINK_USED and issues no new token', async () => {
    const { service, repo } = buildUserService();
    repo.addUser(INVITED, { verificationCode: 'code-123' });

    await expectRefused(
      service.verifyEmail({ email: INVITED, verificationCode: 'code-123' } as never),
      409,
      ResponseMessages.user.error.verifiedEmail,
      SignupErrorCode.VERIFICATION_LINK_USED
    );
    expect(repo.tokens.size).toBe(0);
  });

  it('answers VERIFICATION_LINK_INVALID for a wrong code, without saying anything about the address', async () => {
    const { service, repo } = buildUserService();
    repo.addUser(INVITED, { verificationCode: 'code-123', keycloakUserId: 'kc-1' });

    await expectRefused(
      service.verifyEmail({ email: INVITED, verificationCode: 'guess' } as never),
      401,
      ResponseMessages.user.error.invalidEmailUrl,
      SignupErrorCode.VERIFICATION_LINK_INVALID
    );
  });
});

describe('POST /auth/set-password-token/check', () => {
  it('reports a valid token without its address, and does not use it up', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);

    await expect(service.checkSetPasswordToken(issued.token)).resolves.toEqual({ status: 'valid' });
    await expect(service.createUserForToken(signupPayload(undefined, issued.token))).resolves.toEqual({
      userId: owner.id
    });
  });

  it('reports an expired token', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken(new Date(Date.now() - SET_PASSWORD_TOKEN_TTL_MS - 1000));
    repo.giveToken(owner.id, issued);

    await expect(service.checkSetPasswordToken(issued.token)).resolves.toEqual({ status: 'expired' });
  });

  it('reports unknown, missing and used tokens as invalid', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);
    await service.createUserForToken(signupPayload(INVITED, issued.token));

    await expect(service.checkSetPasswordToken('unknown')).resolves.toEqual({ status: 'invalid' });
    await expect(service.checkSetPasswordToken('')).resolves.toEqual({ status: 'invalid' });
    await expect(service.checkSetPasswordToken(issued.token)).resolves.toEqual({ status: 'invalid' });
  });
});

describe('Asking again for an address that is verified but has no password yet', () => {
  const { verificationAlreadySent, exists, signUpByInvitation } = ResponseMessages.user.error;
  const request = (extra: Record<string, unknown> = {}): never =>
    ({ email: INVITED, clientAlias: 'STUDIO', platformName: 'NDI', ...extra }) as never;
  const issuedAgo = (ms: number): IIssuedSetPasswordToken => generateSetPasswordToken(new Date(Date.now() - ms));

  afterEach(() => {
    process.env.SELF_SERVICE_SIGNUP_ENABLED = 'true';
  });

  it('emails a set-password link when there was never a token, and the link finishes the sign-up', async () => {
    const { service, repo, sendEmail } = buildUserService();
    repo.addUser(INVITED);

    const answer = await service.sendVerificationMail(request());

    const { to, url } = linkInLastEmail(sendEmail);
    const token = url.searchParams.get('setPasswordToken');
    expect(to).toBe(INVITED);
    expect(token).toBeTruthy();
    expect(answer).toMatchObject({ isEmailVerified: true, setPasswordLinkSent: true });
    expect(JSON.stringify(answer)).not.toContain(token);
    expect(JSON.stringify(answer)).not.toContain(hashSetPasswordToken(token));
    await expect(service.createUserForToken(signupPayload(INVITED, token))).resolves.toEqual({ userId: 'user-1' });
  });

  it('helps someone who verified, left without setting a password, and whose token has expired', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const { id } = repo.addUser(INVITED, { isEmailVerified: false });
    const verified = await service.verifyEmail({ email: INVITED, verificationCode: 'verify-code' } as never);
    repo.tokens.get(id).expiresAt = new Date(Date.now() - 1000);
    await expectRefused(service.createUserForToken(signupPayload(INVITED, verified.setPasswordToken)), 410, EXPIRED);

    await service.sendVerificationMail(request());

    const { to, url } = linkInLastEmail(sendEmail);
    expect(to).toBe(INVITED);
    await expectRefused(service.createUserForToken(signupPayload(INVITED, verified.setPasswordToken)), 400, INVALID);
    await expect(
      service.createUserForToken(signupPayload(INVITED, url.searchParams.get('setPasswordToken')))
    ).resolves.toEqual({ userId: id });
  });

  it('replaces an older token and keeps its invitation and branding', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const old = issuedAgo(61 * 1000);
    const { id } = repo.addUser(INVITED);
    repo.giveToken(id, old, { invitationId: 'invitation-1', platformName: 'Agency' });

    await service.sendVerificationMail(request());

    expect(repo.tokens.get(id).linkContext).toMatchObject({
      invitationId: 'invitation-1',
      platformName: 'Agency',
      clientAlias: 'STUDIO'
    });
    expect(linkInLastEmail(sendEmail).url.searchParams.get('invitationId')).toBe('invitation-1');
    await expectRefused(service.createUserForToken(signupPayload(INVITED, old.token)), 400, INVALID);
  });

  it('uses the new invitation when the person was invited again', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const { id } = repo.addUser(INVITED);
    repo.giveToken(id, issuedAgo(61 * 1000), {
      invitationId: 'invitation-1',
      redirectTo: '/invitations/1',
      platformName: 'Agency'
    });

    await service.sendVerificationMail(request({ invitationId: 'invitation-2', redirectTo: '/invitations/2' }));

    const { url } = linkInLastEmail(sendEmail);
    expect(url.searchParams.get('invitationId')).toBe('invitation-2');
    expect(url.searchParams.get('redirectTo')).toBe('/invitations/2');
    expect(repo.tokens.get(id).linkContext).not.toHaveProperty('platformName');
  });

  it.each([
    ['without an invitation', {}],
    ['with a new invitation', { invitationId: 'invitation-2' }]
  ])('does not keep the front end an earlier request picked, %s', async (_kind, extra) => {
    process.env.MOBILE_VERIFIER_PLATFORM_NAME = 'MobileVerifier';
    process.env.MOBILE_VERIFIER_FRONT_END_URL = 'https://verifier.example.test';
    try {
      const { service, repo, sendEmail } = buildUserService();
      const { id } = repo.addUser(INVITED);
      repo.giveToken(id, issuedAgo(61 * 1000), { platformName: 'MobileVerifier', clientAlias: 'VERIFIER' });

      await service.sendVerificationMail(request(extra));

      const { url } = linkInLastEmail(sendEmail);
      expect(url.origin).toBe(new URL(process.env.FRONT_END_URL).origin);
      expect(url.searchParams.get('clientAlias')).toBe('STUDIO');
    } finally {
      delete process.env.MOBILE_VERIFIER_PLATFORM_NAME;
      delete process.env.MOBILE_VERIFIER_FRONT_END_URL;
    }
  });

  it('returns people to the page they asked from this time', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const { id } = repo.addUser(INVITED);
    repo.giveToken(id, issuedAgo(61 * 1000), { redirectTo: 'https://studio.example.test', clientAlias: 'STUDIO' });

    await service.sendVerificationMail(request({ redirectTo: '/marketplace?token=abc' }));

    expect(linkInLastEmail(sendEmail).url.searchParams.get('redirectTo')).toBe('/marketplace?token=abc');
    expect(repo.tokens.get(id).linkContext.redirectTo).toBe('/marketplace?token=abc');
  });

  it('ignores a requested name and logo', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const { id } = repo.addUser(INVITED);

    await service.sendVerificationMail(
      request({ platformName: 'Not NDI', brandLogoUrl: 'https://logo.example.test/other.png' })
    );

    const [[{ emailHtml, emailSubject }]] = sendEmail.mock.calls;
    expect(`${emailSubject}${emailHtml}`).not.toMatch(/Not NDI|logo\.example\.test/);
    expect(repo.tokens.get(id).linkContext).not.toHaveProperty('platformName');
    expect(repo.tokens.get(id).linkContext).not.toHaveProperty('brandLogoUrl');
  });

  it('still sends mobile-verifier users to their own front end', async () => {
    process.env.MOBILE_VERIFIER_PLATFORM_NAME = 'MobileVerifier';
    process.env.MOBILE_VERIFIER_FRONT_END_URL = 'https://verifier.example.test';
    try {
      const { service, repo, sendEmail } = buildUserService();
      repo.addUser(INVITED);

      await service.sendVerificationMail(request({ platformName: 'mobileverifier' }));

      expect(linkInLastEmail(sendEmail).url.origin).toBe('https://verifier.example.test');
    } finally {
      delete process.env.MOBILE_VERIFIER_PLATFORM_NAME;
      delete process.env.MOBILE_VERIFIER_FRONT_END_URL;
    }
  });

  it('refuses with 409 within a minute of the last token, sending nothing and leaving it valid', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const recent = issuedAgo(50 * 1000);
    repo.giveToken(repo.addUser(INVITED).id, recent);

    await expectRefused(service.sendVerificationMail(request()), 409, verificationAlreadySent);

    expect(sendEmail).not.toHaveBeenCalled();
    await expect(service.createUserForToken(signupPayload(INVITED, recent.token))).resolves.toEqual({
      userId: 'user-1'
    });
  });

  it('keeps the old token if the email fails', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const old = issuedAgo(61 * 1000);
    repo.giveToken(repo.addUser(INVITED).id, old);
    sendEmail.mockResolvedValueOnce(false);

    await expect(service.sendVerificationMail(request())).rejects.toBeInstanceOf(RpcException);

    expect(repo.saveSetPasswordToken).not.toHaveBeenCalled();
    await expect(service.createUserForToken(signupPayload(INVITED, old.token))).resolves.toEqual({ userId: 'user-1' });
  });

  it.each([
    ['a finished Keycloak account', { keycloakUserId: 'kc-9' }, exists],
    ['a finished Supabase account', { supabaseUserId: 'sb-9' }, exists],
    ['an address that is not verified', { isEmailVerified: false }, verificationAlreadySent]
  ])('still answers 409 for %s and sends nothing', async (_case, overrides, message) => {
    const { service, repo, sendEmail } = buildUserService();
    repo.addUser(INVITED, overrides);

    await expectRefused(service.sendVerificationMail(request({ invitationId: 'invitation-1' })), 409, message);

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('with public sign-up off, needs an invitation first', async () => {
    process.env.SELF_SERVICE_SIGNUP_ENABLED = 'false';
    const { service, repo, sendEmail } = buildUserService();
    repo.addUser(INVITED);

    await expectRefused(service.sendVerificationMail(request()), 403, signUpByInvitation);
    expect(sendEmail).not.toHaveBeenCalled();

    // The gateway passes an invitationId on only when it is pending for this address.
    await service.sendVerificationMail(request({ invitationId: 'invitation-1' }));
    expect(linkInLastEmail(sendEmail).to).toBe(INVITED);

    repo.tokens.clear();
    repo.hasPendingInvitation.mockResolvedValueOnce(true);
    await service.sendVerificationMail(request());
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });
});
