/* eslint-disable camelcase -- access_token and expires_in are the OAuth wire names. */
import {
  DEFAULT_TIMEOUT_MS,
  HttpGetPost,
  HttpTrustRegistryClient,
  TrustRegistrySettings,
  TrustRegistryUnavailableError,
  UnconfiguredTrustRegistryClient,
  createTrustRegistryClient,
  trustRegistrySettings
} from './trust-registry';

const SETTINGS: TrustRegistrySettings = {
  baseUrl: 'https://qa.bhutanndi.com/trust-registry/',
  authUrl: 'https://qa.bhutanndi.com/auth/token',
  clientId: 'ngotag',
  clientSecret: 'secret-value',
  timeoutMs: 10_000
};
const RGOB = 'did:ethr:sepolia:0xrgob';
/** The registry's real envelope (checked against its source by Dev, #162). */
const ok = (data: unknown): object => ({ statusCode: 200, message: 'Success', data });
const OTHER = 'did:ethr:sepolia:0xother';

type Reply = { status: number; data?: unknown } | Error;

/** A fake registry: one queue of replies for the login and one for the registry calls. */
class FakeHttp implements HttpGetPost {
  logins: Reply[] = [];
  gets: Reply[] = [];
  getCalls: { url: string; params: string; auth: string; timeout: number }[] = [];
  postCalls: { url: string; body: string; contentType: string }[] = [];

  async post(url: string, body: string, config): Promise<{ status: number; data: unknown }> {
    this.postCalls.push({ url, body, contentType: config.headers['Content-Type'] });
    return this.reply(this.logins.shift() ?? { status: 200, data: { access_token: 'token-1', expires_in: 3600 } });
  }

  async get(url: string, config): Promise<{ status: number; data: unknown }> {
    this.getCalls.push({
      url,
      params: config.params.toString(),
      auth: config.headers.Authorization,
      timeout: config.timeout
    });
    return this.reply(this.gets.shift() ?? { status: 500 });
  }

  private reply(reply: Reply): { status: number; data: unknown } {
    if (reply instanceof Error) {
      throw reply;
    }
    return { status: reply.status, data: reply.data };
  }
}

const unavailable = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.then(
    () => null,
    (e) => e
  );
  expect(error).toBeInstanceOf(TrustRegistryUnavailableError);
  return error.message;
};

describe('Trust Registry settings', () => {
  it('is off unless the registry, the login and the client id and secret are all set', () => {
    expect(trustRegistrySettings({})).toBeNull();
    expect(
      trustRegistrySettings({
        TRUST_REGISTRY_URL: 'https://r/',
        TRUST_REGISTRY_AUTH_URL: 'https://a',
        TRUST_REGISTRY_CLIENT_ID: 'x'
      })
    ).toBeNull();
    expect(
      trustRegistrySettings({
        TRUST_REGISTRY_URL: ' https://qa.bhutanndi.com/trust-registry ',
        TRUST_REGISTRY_AUTH_URL: 'https://a',
        TRUST_REGISTRY_CLIENT_ID: 'x',
        TRUST_REGISTRY_CLIENT_SECRET: 'y',
        TRUST_REGISTRY_TIMEOUT_MS: 'soon'
      })
    ).toEqual({
      baseUrl: 'https://qa.bhutanndi.com/trust-registry/',
      authUrl: 'https://a',
      clientId: 'x',
      clientSecret: 'y',
      timeoutMs: DEFAULT_TIMEOUT_MS
    });
  });

  it('without settings, every check fails closed instead of answering', async () => {
    const warn = jest.fn();
    const client = createTrustRegistryClient({}, { warn });

    expect(client).toBeInstanceOf(UnconfiguredTrustRegistryClient);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not configured'));
    expect(await unavailable(client.allCurrent([RGOB]))).toContain('not configured');
    await unavailable(client.currentStatus([RGOB]));
    await unavailable(client.hasRegistryRecord(RGOB));
  });
});

describe('Trust Registry client', () => {
  let http: FakeHttp;
  let clock: number;
  let client: HttpTrustRegistryClient;
  const warn = jest.fn();

  beforeEach(() => {
    http = new FakeHttp();
    clock = 1_000_000;
    warn.mockReset();
    client = new HttpTrustRegistryClient(SETTINGS, http, { warn }, () => clock);
  });

  describe('validate (issuer DIDs)', () => {
    it('asks once for every DID with status CURRENT and maps the registry answer', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: true, [OTHER]: false }) });

      expect(await client.currentStatus([RGOB, OTHER, RGOB])).toEqual({ [RGOB]: true, [OTHER]: false });
      expect(http.getCalls).toEqual([
        {
          url: 'https://qa.bhutanndi.com/trust-registry/organization/validate',
          params: `publicDID=${encodeURIComponent(RGOB)}&publicDID=${encodeURIComponent(OTHER)}&status=CURRENT`,
          auth: 'Bearer token-1',
          timeout: 10_000
        }
      ]);
    });

    it('removes surrounding spaces from DIDs, but otherwise sends and reads them exactly', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: true }) });
      expect(await client.currentStatus([` ${RGOB} `, RGOB, '  '])).toEqual({ [RGOB]: true });
      expect(http.getCalls[0].params).toBe(`publicDID=${encodeURIComponent(RGOB)}&status=CURRENT`);
    });

    it('treats a DID the registry leaves out, or answers with anything but true, as not current', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: 'true' }) });
      expect(await client.currentStatus([RGOB, OTHER])).toEqual({ [RGOB]: false, [OTHER]: false });
    });

    it('allCurrent needs every DID current, and at least one DID', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: true, [OTHER]: false }) });
      expect(await client.allCurrent([RGOB, OTHER])).toBe(false);
      http.gets.push({ status: 200, data: ok({ [RGOB]: true }) });
      expect(await client.allCurrent([RGOB])).toBe(true);
      expect(await client.allCurrent([])).toBe(false);
      expect(http.getCalls).toHaveLength(2);
    });

    it('fails closed on a server error, a timeout or an answer without a DID map', async () => {
      http.gets.push({ status: 503 });
      await unavailable(client.allCurrent([RGOB]));
      http.gets.push(Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }));
      expect(await unavailable(client.allCurrent([RGOB]))).toContain('ECONNABORTED');
      http.gets.push({ status: 200, data: [true] });
      await unavailable(client.allCurrent([RGOB]));
      http.gets.push({ status: 200, data: 'ok' });
      await unavailable(client.allCurrent([RGOB]));
      // The DID map unwrapped, as this client first assumed: refused rather than read as all false.
      http.gets.push({ status: 200, data: { [RGOB]: true } });
      await unavailable(client.allCurrent([RGOB]));
      http.gets.push({ status: 200, data: ok([true]) });
      await unavailable(client.allCurrent([RGOB]));
    });
  });

  describe('organization (does the registry hold a record for this DID?)', () => {
    it('true when the registry answers 200 with statusCode 200, as the NDI wallet reads it', async () => {
      http.gets.push({ status: 200, data: ok({ total: 1, data: [{ name: 'Bhutan NDI Studio' }] }) });
      expect(await client.hasRegistryRecord(RGOB)).toBe(true);
      expect(http.getCalls[0]).toMatchObject({
        url: 'https://qa.bhutanndi.com/trust-registry/organization',
        params: `publicDid=${encodeURIComponent(RGOB)}`
      });
    });

    it('false when the registry answers 404 with no record, and for an empty DID', async () => {
      http.gets.push({ status: 404, data: { statusCode: 404, message: 'Organization not found' } });
      expect(await client.hasRegistryRecord(` ${RGOB} `)).toBe(false);
      expect(http.getCalls[0].params).toBe(`publicDid=${encodeURIComponent(RGOB)}`);
      expect(await client.hasRegistryRecord('  ')).toBe(false);
    });

    it('fails closed on a 404 for the route itself: a wrong base URL is not "not listed"', async () => {
      http.gets.push({
        status: 404,
        data: { statusCode: 404, message: 'Cannot GET /organization', error: 'Not Found' }
      });
      expect(await unavailable(client.hasRegistryRecord(RGOB))).toContain('check TRUST_REGISTRY_URL');
      http.gets.push({ status: 404, data: '<html><body>404 Not Found</body></html>' });
      await unavailable(client.hasRegistryRecord(RGOB));
      http.gets.push({ status: 404 });
      await unavailable(client.hasRegistryRecord(RGOB));
    });

    it('fails closed on a server error, or a 2xx without statusCode 200 (an empty body is not a record)', async () => {
      http.gets.push({ status: 500 });
      await unavailable(client.hasRegistryRecord(RGOB));
      http.gets.push({ status: 200, data: '' });
      await unavailable(client.hasRegistryRecord(RGOB));
      http.gets.push({ status: 200, data: { statusCode: '404' } });
      await unavailable(client.hasRegistryRecord(RGOB));
    });
  });

  describe('the service login', () => {
    it('logs in with client credentials, form-encoded, as the NDI verifier service does', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: true }) });
      await client.allCurrent([RGOB]);

      expect(http.postCalls).toEqual([
        {
          url: SETTINGS.authUrl,
          body: 'client_id=ngotag&client_secret=secret-value&grant_type=client_credentials',
          contentType: 'application/x-www-form-urlencoded'
        }
      ]);
    });

    it('reuses the token until 5 minutes before it expires, then logs in again', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: true }) }, { status: 200, data: ok({ [RGOB]: true }) });
      http.gets.push({ status: 200, data: ok({ [RGOB]: true }) });
      http.logins.push({ status: 200, data: { access_token: 'token-1', expires_in: 3600 } });
      http.logins.push({ status: 200, data: { access_token: 'token-2', expires_in: 3600 } });

      await client.allCurrent([RGOB]);
      clock += 54 * 60 * 1000;
      await client.allCurrent([RGOB]);
      clock += 2 * 60 * 1000;
      await client.allCurrent([RGOB]);

      expect(http.postCalls).toHaveLength(2);
      expect(http.getCalls.map((c) => c.auth)).toEqual(['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
    });

    it('concurrent calls share one login', async () => {
      http.gets.push({ status: 200, data: ok({ [RGOB]: true }) }, { status: 200, data: ok({ [RGOB]: true }) });
      await Promise.all([client.allCurrent([RGOB]), client.allCurrent([RGOB])]);
      expect(http.postCalls).toHaveLength(1);
    });

    it('a token the registry rejects is renewed once; a second rejection fails closed', async () => {
      http.logins.push({ status: 200, data: { access_token: 'stale', expires_in: 3600 } });
      http.logins.push({ status: 200, data: { access_token: 'fresh', expires_in: 3600 } });
      http.gets.push({ status: 401 }, { status: 200, data: ok({ [RGOB]: true }) });
      expect(await client.allCurrent([RGOB])).toBe(true);
      expect(http.getCalls.map((c) => c.auth)).toEqual(['Bearer stale', 'Bearer fresh']);

      http.gets.push({ status: 401 }, { status: 401 });
      expect(await unavailable(client.allCurrent([RGOB]))).toContain('refused the service token');
    });

    it('a refused or broken login fails closed and never logs the secret', async () => {
      http.logins.push({ status: 401, data: { error: 'invalid_client' } });
      await unavailable(client.allCurrent([RGOB]));
      http.logins.push({ status: 200, data: {} });
      await unavailable(client.allCurrent([RGOB]));
      http.logins.push(
        Object.assign(new Error(`connect ECONNREFUSED ${SETTINGS.clientSecret}`), { code: 'ECONNREFUSED' })
      );
      const message = await unavailable(client.allCurrent([RGOB]));

      expect(message).not.toContain(SETTINGS.clientSecret);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SETTINGS.clientSecret);
      expect(http.getCalls).toHaveLength(0);
    });
  });
});

describe('Trust Registry routes, as the registry serves them', () => {
  /**
   * Serves only the registry's real routes under https://qa.bhutanndi.com/trust-registry/ (global prefix
   * `trust-registry`, both handlers in `@Controller('organization')`); anything else is NestJS's 404.
   */
  class RegistryRoutes extends FakeHttp {
    async get(url: string, config): Promise<{ status: number; data: unknown }> {
      await super.get(url, config);
      const path = new URL(url).pathname;
      if ('/trust-registry/organization/validate' === path) {
        return { status: 200, data: ok({ [RGOB]: true }) };
      }
      if ('/trust-registry/organization' === path) {
        return { status: 200, data: ok({ total: 1, data: [{ name: 'Bhutan NDI Studio' }] }) };
      }
      return { status: 404, data: { statusCode: 404, message: `Cannot GET ${path}`, error: 'Not Found' } };
    }
  }

  it('both calls reach a real route from the documented base URL', async () => {
    const client = new HttpTrustRegistryClient(SETTINGS, new RegistryRoutes());

    expect(await client.allCurrent([RGOB])).toBe(true);
    expect(await client.hasRegistryRecord(RGOB)).toBe(true);
  });

  it('a wrong base URL fails closed on both calls instead of reading as untrusted or not listed', async () => {
    const client = new HttpTrustRegistryClient(
      { ...SETTINGS, baseUrl: 'https://qa.bhutanndi.com/trust-registry/organization/' },
      new RegistryRoutes()
    );

    await unavailable(client.allCurrent([RGOB]));
    await unavailable(client.hasRegistryRecord(RGOB));
  });
});
