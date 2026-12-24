/* eslint-disable camelcase -- the gateway's wire names. */
import {
  HttpPost,
  HttpPrincipalGateway,
  PRINCIPAL_TIMEOUT_MS,
  PROOF_REQUEST_TIMEOUT_MS,
  PrincipalGatewayRefusedError,
  PrincipalGatewayUnavailableError,
  PrincipalSettings,
  PrincipalSignInError,
  principalSettings
} from '../principal-gateway';

const SETTINGS: PrincipalSettings = {
  email: 'principal@ndi.bt',
  password: 'S3cret-pass',
  gatewayUrl: 'https://gw.example',
  timeoutMs: 10_000
};
const ORG = '11111111-1111-4111-8111-111111111111';
const INVITATION = '22222222-2222-4222-8222-222222222222';

type Reply = { status: number; data: unknown } | Error;
const tokens = (n: number, expiresIn = 300): Reply => ({
  status: 200,
  data: { data: { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: expiresIn } }
});

/** A gateway that answers each path from a queue, and remembers what it was asked. */
function fake(answers: Record<string, Reply[]>): {
  http: HttpPost;
  calls: { url: string; body: unknown; headers?: Record<string, string>; timeout?: number }[];
} {
  const calls: { url: string; body: unknown; headers?: Record<string, string>; timeout?: number }[] = [];
  const http: HttpPost = {
    post: async (url, body, config) => {
      calls.push({ url, body, headers: config.headers, timeout: config.timeout });
      const path = url.replace(SETTINGS.gatewayUrl, '');
      const key = path.startsWith('/users/org-invitations/') ? 'accept' : path.startsWith('/orgs/') ? 'oob' : path;
      const next = answers[key]?.shift();
      if (!next) {
        throw new Error(`unexpected call to ${path}`);
      }
      if (next instanceof Error) {
        throw next;
      }
      return next;
    }
  };
  return { http, calls };
}

const paths = (calls: { url: string }[]): string[] => calls.map((call) => call.url.replace(SETTINGS.gatewayUrl, ''));

describe('principalSettings', () => {
  const env = {
    NDI_SERVICE_PRINCIPAL_EMAIL: ' Principal@NDI.bt ',
    NDI_SERVICE_PRINCIPAL_PASSWORD: 'pw',
    NDI_SERVICE_PRINCIPAL_GATEWAY_URL: 'https://gw.example///'
  };

  it('reads the account, lower-casing the email and trimming the URL', () => {
    expect(principalSettings(env)).toEqual({
      email: 'principal@ndi.bt',
      password: 'pw',
      gatewayUrl: 'https://gw.example',
      timeoutMs: PRINCIPAL_TIMEOUT_MS
    });
  });

  it.each(['NDI_SERVICE_PRINCIPAL_EMAIL', 'NDI_SERVICE_PRINCIPAL_PASSWORD', 'NDI_SERVICE_PRINCIPAL_GATEWAY_URL'])(
    'is null without %s',
    (name) => {
      expect(principalSettings({ ...env, [name]: '' })).toBeNull();
    }
  );

  it('takes a whole positive timeout, and ignores anything else', () => {
    expect(principalSettings({ ...env, NDI_SERVICE_PRINCIPAL_TIMEOUT_MS: '2500' })?.timeoutMs).toBe(2500);
    expect(principalSettings({ ...env, NDI_SERVICE_PRINCIPAL_TIMEOUT_MS: '-1' })?.timeoutMs).toBe(PRINCIPAL_TIMEOUT_MS);
    expect(principalSettings({ ...env, NDI_SERVICE_PRINCIPAL_TIMEOUT_MS: '1.5' })?.timeoutMs).toBe(
      PRINCIPAL_TIMEOUT_MS
    );
  });
});

describe('HttpPrincipalGateway', () => {
  it('signs in with the plain password and accepts with the session', async () => {
    const { http, calls } = fake({ '/auth/signin': [tokens(1)], accept: [{ status: 201, data: {} }] });
    await new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION);

    expect(paths(calls)).toEqual(['/auth/signin', `/users/org-invitations/${INVITATION}`]);
    expect(calls[0].body).toEqual({ email: 'principal@ndi.bt', password: 'S3cret-pass', isPasswordEncrypted: false });
    expect(calls[1].body).toEqual({ orgId: ORG, status: 'accepted' });
    expect(calls[1].headers).toEqual({ Authorization: 'Bearer access-1' });
    expect(calls.every((call) => 10_000 === call.timeout)).toBe(true);
  });

  it('keeps an odd invitation id inside its path segment', async () => {
    const { http, calls } = fake({ '/auth/signin': [tokens(1)], accept: [{ status: 201, data: {} }] });
    await new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, 'a/b?c');

    expect(calls[1].url).toBe('https://gw.example/users/org-invitations/a%2Fb%3Fc');
  });

  it('signs in once and reuses the session', async () => {
    const { http, calls } = fake({
      '/auth/signin': [tokens(1)],
      accept: [
        { status: 201, data: {} },
        { status: 201, data: {} }
      ]
    });
    const gateway = new HttpPrincipalGateway(SETTINGS, http);
    await gateway.acceptInvitation(ORG, INVITATION);
    await gateway.acceptInvitation(ORG, INVITATION);

    expect(paths(calls).filter((path) => '/auth/signin' === path)).toHaveLength(1);
  });

  it('refreshes a session about to end, and signs in again only when the refresh is refused', async () => {
    let now = 0;
    const { http, calls } = fake({
      '/auth/signin': [tokens(1, 100), tokens(3, 100)],
      '/auth/refresh-token': [tokens(2, 100), { status: 401, data: {} }],
      accept: [
        { status: 201, data: {} },
        { status: 201, data: {} },
        { status: 201, data: {} }
      ]
    });
    const gateway = new HttpPrincipalGateway(SETTINGS, http, () => now);
    await gateway.acceptInvitation(ORG, INVITATION);
    now = 80_000;
    await gateway.acceptInvitation(ORG, INVITATION);
    now = 160_000;
    await gateway.acceptInvitation(ORG, INVITATION);

    expect(paths(calls).filter((path) => '/auth/refresh-token' === path)).toHaveLength(2);
    expect(calls.find((call) => call.url.endsWith('/auth/refresh-token'))?.body).toEqual({ refreshToken: 'refresh-1' });
    expect(paths(calls).filter((path) => '/auth/signin' === path)).toHaveLength(2);
    expect(calls[calls.length - 1].headers).toEqual({ Authorization: 'Bearer access-3' });
  });

  it('keeps its session when the gateway is unreachable during a refresh', async () => {
    let now = 0;
    const { http, calls } = fake({
      '/auth/signin': [tokens(1, 100)],
      '/auth/refresh-token': [new Error('ECONNRESET'), tokens(2, 100)],
      accept: [
        { status: 201, data: {} },
        { status: 201, data: {} }
      ]
    });
    const gateway = new HttpPrincipalGateway(SETTINGS, http, () => now);
    await gateway.acceptInvitation(ORG, INVITATION);
    now = 90_000;
    await expect(gateway.acceptInvitation(ORG, INVITATION)).rejects.toBeInstanceOf(PrincipalGatewayUnavailableError);
    await expect(gateway.acceptInvitation(ORG, INVITATION)).resolves.toBeUndefined();

    expect(paths(calls).filter((path) => '/auth/signin' === path)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith('/auth/refresh-token')).map((call) => call.body)).toEqual([
      { refreshToken: 'refresh-1' },
      { refreshToken: 'refresh-1' }
    ]);
  });

  it('renews the session and tries once more after a 401', async () => {
    const { http, calls } = fake({
      '/auth/signin': [tokens(1), tokens(2)],
      '/auth/refresh-token': [{ status: 401, data: {} }],
      accept: [
        { status: 401, data: {} },
        { status: 201, data: {} }
      ]
    });
    await new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION);

    expect(calls[calls.length - 1].headers).toEqual({ Authorization: 'Bearer access-2' });
  });

  it('gives up when a 401 persists after the session is renewed', async () => {
    const { http } = fake({
      '/auth/signin': [tokens(1), tokens(2)],
      '/auth/refresh-token': [tokens(3)],
      accept: [
        { status: 401, data: {} },
        { status: 401, data: {} }
      ]
    });
    await expect(new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION)).rejects.toBeInstanceOf(
      PrincipalSignInError
    );
  });

  it.each([
    ['a refused sign-in', { status: 401, data: { message: 'Invalid credentials' } }],
    ['an answer without tokens', { status: 200, data: { data: { access_token: 'a' } } }],
    ['an answer that is not JSON', { status: 200, data: '<html>' }],
    ['a session that is already over', tokens(1, 0)]
  ] as [string, Reply][])('fails with %s', async (_name, answer) => {
    const { http } = fake({ '/auth/signin': [answer] });
    await expect(new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION)).rejects.toBeInstanceOf(
      PrincipalSignInError
    );
  });

  it.each([
    ['a wrong password', 401, 'Invalid credentials'],
    ['a reached session limit', 400, 'Session limit reached'],
    ['the gateway failing', 500, 'Internal server error']
  ])("carries the gateway's words when sign-in fails with %s", async (_name, status, message) => {
    const { http } = fake({ '/auth/signin': [{ status, data: { message } }] });
    const error = await new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION).catch((e) => e);

    expect(error).toBeInstanceOf(500 === status ? PrincipalGatewayUnavailableError : PrincipalSignInError);
    expect(error.message).toContain(message);
    expect(error.message).not.toContain(SETTINGS.password);
  });

  it("carries the gateway's words when it answers an acceptance with a 5xx", async () => {
    const { http } = fake({
      '/auth/signin': [tokens(1)],
      accept: [
        {
          status: 500,
          data: { code: 'marketplace_user_limit_reached', message: 'Marketplace plan allows 1 Studio user' }
        }
      ]
    });
    const error = await new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION).catch((e) => e);

    expect(error).toBeInstanceOf(PrincipalGatewayUnavailableError);
    expect(error.message).toContain('500: Marketplace plan allows 1 Studio user');
  });

  it('treats a sign-in the gateway cannot serve as unavailable, not as a bad password', async () => {
    const { http } = fake({ '/auth/signin': [{ status: 503, data: {} }] });
    await expect(new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION)).rejects.toBeInstanceOf(
      PrincipalGatewayUnavailableError
    );
  });

  it.each([
    ['a timeout', new Error('timeout of 10000ms exceeded')],
    ['a 500', { status: 500, data: {} }],
    ['a 503', { status: 503, data: {} }],
    ['a 429', { status: 429, data: {} }],
    ['a 408', { status: 408, data: {} }]
  ] as [string, Reply][])('treats %s on the acceptance as unavailable', async (_name, answer) => {
    const { http } = fake({ '/auth/signin': [tokens(1)], accept: [answer] });
    await expect(new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION)).rejects.toBeInstanceOf(
      PrincipalGatewayUnavailableError
    );
  });

  it.each([400, 403, 404, 409])(
    "treats a %i on the acceptance as a refusal, with the gateway's words",
    async (status) => {
      const { http } = fake({
        '/auth/signin': [tokens(1)],
        accept: [{ status, data: { message: 'Maximum organisations reached' } }]
      });
      await expect(new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION)).rejects.toMatchObject({
        constructor: PrincipalGatewayRefusedError,
        status,
        reason: 'Maximum organisations reached'
      });
    }
  );

  it('opens one session when calls arrive together', async () => {
    const { http, calls } = fake({
      '/auth/signin': [tokens(1)],
      accept: [
        { status: 201, data: {} },
        { status: 201, data: {} },
        { status: 201, data: {} }
      ]
    });
    const gateway = new HttpPrincipalGateway(SETTINGS, http);
    await Promise.all([1, 2, 3].map(() => gateway.acceptInvitation(ORG, INVITATION)));

    expect(paths(calls).filter((path) => '/auth/signin' === path)).toHaveLength(1);
  });

  it('never carries the password or a token in an error', async () => {
    const leaky = Object.assign(new Error(`connect failed for ${SETTINGS.password} access-1`), {
      code: 'ECONNREFUSED'
    });
    const { http } = fake({ '/auth/signin': [leaky] });
    const error = await new HttpPrincipalGateway(SETTINGS, http).acceptInvitation(ORG, INVITATION).catch((e) => e);

    expect(error).toBeInstanceOf(PrincipalGatewayUnavailableError);
    expect(String(error.message) + String(error.stack)).not.toContain(SETTINGS.password);
    expect(error.message).toContain('ECONNREFUSED');
  });

  describe('sendProofRequest (FLOW-ORG-01 step 4)', () => {
    const REQUEST = {
      presentationDefinition: { id: 'request', input_descriptors: [{ id: 'citizen' }] },
      comment: 'To confirm who represents the company.',
      goalCode: 'did:ethr:sepolia:0xabc',
      expiresInSeconds: 300
    };
    const invitation = (data: Record<string, unknown>): Reply => ({ status: 201, data: { statusCode: 201, data } });

    it('posts the request as it is to the out-of-band route of the authority, as the principal, within 15 s', async () => {
      const { http, calls } = fake({
        '/auth/signin': [tokens(1)],
        oob: [invitation({ invitationUrl: 'https://agent/oob', deepLinkURL: 'ndi://oob', proofRecordThId: 'th-1' })]
      });

      const sent = await new HttpPrincipalGateway(SETTINGS, http).sendProofRequest(ORG, REQUEST);

      expect(sent).toEqual({ invitationUrl: 'https://agent/oob', deepLinkUrl: 'ndi://oob', threadId: 'th-1' });
      expect(paths(calls)).toEqual(['/auth/signin', `/orgs/${ORG}/proofs/oob?requestType=presentationExchange`]);
      expect(calls[1].body).toBe(REQUEST);
      expect(calls[1].headers).toEqual({ Authorization: 'Bearer access-1' });
      expect(calls[1].timeout).toBe(PROOF_REQUEST_TIMEOUT_MS);
    });

    it('renews the session and tries once more after a 401', async () => {
      const { http, calls } = fake({
        '/auth/signin': [tokens(1)],
        '/auth/refresh-token': [tokens(2)],
        oob: [{ status: 401, data: {} }, invitation({ invitationUrl: 'https://agent/oob' })]
      });

      expect(await new HttpPrincipalGateway(SETTINGS, http).sendProofRequest(ORG, REQUEST)).toEqual({
        invitationUrl: 'https://agent/oob',
        deepLinkUrl: null,
        threadId: null
      });
      expect(calls[3].headers).toEqual({ Authorization: 'Bearer access-2' });
    });

    it('refuses an answer without an invitation, and a 4xx; a 5xx is unavailable', async () => {
      const { http } = fake({
        '/auth/signin': [tokens(1)],
        oob: [
          invitation({}),
          { status: 403, data: { message: 'Organization does not have access to verification' } },
          { status: 503, data: {} }
        ]
      });
      const gateway = new HttpPrincipalGateway(SETTINGS, http);

      await expect(gateway.sendProofRequest(ORG, REQUEST)).rejects.toMatchObject({
        name: 'PrincipalGatewayRefusedError',
        reason: 'the gateway answered without an invitation'
      });
      await expect(gateway.sendProofRequest(ORG, REQUEST)).rejects.toMatchObject({
        status: 403,
        reason: 'Organization does not have access to verification'
      });
      await expect(gateway.sendProofRequest(ORG, REQUEST)).rejects.toBeInstanceOf(PrincipalGatewayUnavailableError);
    });
  });
});
