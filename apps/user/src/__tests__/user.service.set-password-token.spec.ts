// Sign-up must not be possible with a verified email alone; the set-password token has to be presented.
import { RpcException } from '@nestjs/microservices';
import { OrgRoles } from 'libs/org-roles/enums';
import { ResponseMessages } from '@credebl/common/response-messages';
import { UserService } from '../user.service';
import {
  IIssuedSetPasswordToken,
  ISetPasswordLinkContext,
  SET_PASSWORD_TOKEN_TTL_MS,
  SIGNUP_LINK_RESEND_COOLDOWN_MS,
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
  lastChangedDateTime: Date;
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
      lastChangedDateTime: new Date(),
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

  // Moves the last-sent time back past the cooldown, as if the person came back later.
  later(email: string): void {
    this.users.get(email).lastChangedDateTime = new Date(Date.now() - SIGNUP_LINK_RESEND_COOLDOWN_MS - 1000);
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
  completeSignupWithSetPasswordToken = jest.fn(async (userId: string, keycloakUserId: string) => {
    const owner = this.byId(userId);
    owner.keycloakUserId = keycloakUserId;
    owner.isEmailVerified = true;
    this.tokens.delete(userId);
  });
  createUser = jest.fn(async (details: { email: string }, verifyCode: string) =>
    this.addUser(details.email, { verificationCode: verifyCode, isEmailVerified: false })
  );
  claimSignupLinkResend = jest.fn(async (userId: string, cooldownMs: number) => {
    const owner = this.byId(userId);
    if (owner.lastChangedDateTime.getTime() > Date.now() - cooldownMs) {
      return false;
    }
    owner.lastChangedDateTime = new Date();
    return true;
  });
  getSetPasswordLinkContext = jest.fn(async (userId: string) => this.tokens.get(userId)?.linkContext ?? null);
  storeSetPasswordToken = jest.fn(
    async (userId: string, issued: IIssuedSetPasswordToken, linkContext: ISetPasswordLinkContext) => {
      this.giveToken(userId, issued, linkContext);
    }
  );
  replaceVerificationCode = jest.fn(async (userId: string, verificationCode: string) => {
    const owner = this.byId(userId);
    if (!owner.isEmailVerified) {
      owner.verificationCode = verificationCode;
    }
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
    getClientRedirectUrl: jest.fn(async () => [{ redirectUris: ['https://studio.example.test/callback'] }]),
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

    const sent = await service.sendVerificationMail({ ...invitation } as never);

    expect(sent).toEqual({ isEmailVerified: false, setPasswordLinkSent: true });
    const created = repo.users.get(INVITED);
    expect(created.isEmailVerified).toBe(false);
    const { to, url } = linkInLastEmail(sendEmail);
    const token = url.searchParams.get('setPasswordToken');
    expect(to).toBe(INVITED);
    expect(url.searchParams.get('invitationId')).toBe('invitation-1');
    expect(url.searchParams.has('email')).toBe(false);
    expect(repo.tokens.get(created.id).tokenHash).toBe(hashSetPasswordToken(token));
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
    await service.sendVerificationMail({ ...invitation } as never);
    const created = repo.users.get(INVITED);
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
    const old = generateSetPasswordToken();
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
    const old = generateSetPasswordToken();
    repo.giveToken(owner.id, old);
    sendEmail.mockResolvedValueOnce(false);

    await expect(service.requestSetPasswordLink(old.token)).rejects.toBeInstanceOf(RpcException);
    expect(repo.tokens.get(owner.id).tokenHash).toBe(old.tokenHash);
  });
});

describe('Recovering a lost or unfinished sign-up through POST /auth/verification-mail', () => {
  const request = { email: INVITED, clientAlias: 'STUDIO', platformName: 'NDI' };

  it('emails a verified address with no account a fresh set-password link; the old token stops working', async () => {
    const { service, repo, sendEmail } = buildUserService();
    const owner = repo.addUser(INVITED);
    const old = generateSetPasswordToken();
    repo.giveToken(owner.id, old);
    repo.later(INVITED);

    await expect(service.sendVerificationMail({ ...request } as never)).resolves.toEqual({
      isEmailVerified: true,
      setPasswordLinkSent: true
    });

    const { to, url } = linkInLastEmail(sendEmail);
    expect(to).toBe(INVITED);
    expect(url.pathname).toBe('/sign-up');
    expect(url.searchParams.has('email')).toBe(false);
    await expectRefused(service.createUserForToken(signupPayload(INVITED, old.token)), 400, INVALID);
    await expect(
      service.createUserForToken(signupPayload(undefined, url.searchParams.get('setPasswordToken')))
    ).resolves.toEqual({ userId: owner.id });
  });

  it('emails an invitee who lost the link a new one, keeping the invitation', async () => {
    const { service, repo, sendEmail } = buildUserService();
    await service.sendVerificationMail({ ...request, invitationId: 'invitation-1' } as never);
    const firstToken = linkInLastEmail(sendEmail).url.searchParams.get('setPasswordToken');
    repo.later(INVITED);

    await expect(service.sendVerificationMail({ ...request } as never)).resolves.toEqual({
      isEmailVerified: false,
      setPasswordLinkSent: true
    });

    const { url } = linkInLastEmail(sendEmail);
    expect(url.searchParams.get('invitationId')).toBe('invitation-1');
    await expectRefused(service.createUserForToken(signupPayload(INVITED, firstToken)), 400, INVALID);
    await expect(
      service.createUserForToken(signupPayload(INVITED, url.searchParams.get('setPasswordToken')))
    ).resolves.toEqual({ userId: repo.users.get(INVITED).id });
  });

  it('sends an unverified address a new verification link; only the new one works', async () => {
    const { service, repo, sendEmail } = buildUserService();
    await service.sendVerificationMail({ ...request } as never);
    const oldCode = repo.users.get(INVITED).verificationCode;
    repo.later(INVITED);

    await expect(service.sendVerificationMail({ ...request } as never)).resolves.toEqual({
      isEmailVerified: false,
      setPasswordLinkSent: false
    });

    const { to, url } = linkInLastEmail(sendEmail);
    const newCode = url.searchParams.get('verificationCode');
    expect(to).toBe(INVITED);
    expect(newCode).not.toBe(oldCode);
    await expect(service.verifyEmail({ email: INVITED, verificationCode: oldCode } as never)).rejects.toBeInstanceOf(
      RpcException
    );
    await expect(service.verifyEmail({ email: INVITED, verificationCode: newCode } as never)).resolves.toEqual(
      expect.objectContaining({ setPasswordToken: expect.any(String) })
    );
  });

  it('refuses a second request within the cooldown and sends nothing', async () => {
    const { service, repo, sendEmail } = buildUserService();
    repo.addUser(INVITED);

    await expectRefused(
      service.sendVerificationMail({ ...request } as never),
      429,
      ResponseMessages.user.error.signupLinkResendTooSoon,
      SignupErrorCode.RESEND_TOO_SOON
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('refuses an address that already has an account with ACCOUNT_EXISTS', async () => {
    const { service, repo, sendEmail } = buildUserService();
    repo.addUser(INVITED, { keycloakUserId: 'kc-1' });
    repo.later(INVITED);

    await expectRefused(
      service.sendVerificationMail({ ...request } as never),
      409,
      ResponseMessages.user.error.exists,
      SignupErrorCode.ACCOUNT_EXISTS
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('GET /auth/verify on an address that is already verified says whether sign-up finished', () => {
  it('answers EMAIL_ALREADY_VERIFIED when there is no account yet', async () => {
    const { service, repo } = buildUserService();
    repo.addUser(INVITED, { verificationCode: 'code-123' });

    await expectRefused(
      service.verifyEmail({ email: INVITED, verificationCode: 'code-123' } as never),
      409,
      ResponseMessages.user.error.verifiedEmail,
      SignupErrorCode.EMAIL_ALREADY_VERIFIED
    );
  });

  it('answers ACCOUNT_EXISTS when sign-up is complete', async () => {
    const { service, repo } = buildUserService();
    repo.addUser(INVITED, { verificationCode: 'code-123', keycloakUserId: 'kc-1' });

    await expectRefused(
      service.verifyEmail({ email: INVITED, verificationCode: 'code-123' } as never),
      409,
      ResponseMessages.user.error.exists,
      SignupErrorCode.ACCOUNT_EXISTS
    );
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
  it('reports a valid token with its address, and does not use it up', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken();
    repo.giveToken(owner.id, issued);

    await expect(service.checkSetPasswordToken(issued.token)).resolves.toEqual({
      status: 'valid',
      email: INVITED,
      expiresAt: issued.expiresAt
    });
    await expect(service.createUserForToken(signupPayload(undefined, issued.token))).resolves.toEqual({
      userId: owner.id
    });
  });

  it('reports an expired token', async () => {
    const { service, repo } = buildUserService();
    const owner = repo.addUser(INVITED);
    const issued = generateSetPasswordToken(new Date(Date.now() - SET_PASSWORD_TOKEN_TTL_MS - 1000));
    repo.giveToken(owner.id, issued);

    await expect(service.checkSetPasswordToken(issued.token)).resolves.toEqual(
      expect.objectContaining({ status: 'expired', email: INVITED })
    );
  });

  it('reports unknown, missing and used tokens as invalid, with no address', async () => {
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
