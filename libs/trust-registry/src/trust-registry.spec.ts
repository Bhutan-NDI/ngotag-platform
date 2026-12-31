/* eslint-disable camelcase -- access_token and expires_in are the OAuth wire names. */
import {
  DEFAULT_TIMEOUT_MS,
  DID_OF_ANOTHER_ORGANIZATION,
  HttpGetPost,
  HttpTrustRegistryClient,
  TrustRegistryClient,
  TrustRegistryDidOfAnotherOrganisationError,
  TrustRegistryRefusedError,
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

/** A fake registry: one queue of replies for the login, one for the reads and one for the writes. */
class FakeHttp implements HttpGetPost {
  logins: Reply[] = [];
  gets: Reply[] = [];
  writes: Reply[] = [];
  getCalls: { url: string; params: string; auth: string; timeout: number }[] = [];
  postCalls: { url: string; body: string; contentType: string }[] = [];
  writeCalls: { method: string; url: string; body: unknown; auth: string; contentType: string; timeout: number }[] = [];

  async post(url: string, body: string, config): Promise<{ status: number; data: unknown }> {
    if (url !== SETTINGS.authUrl) {
      return this.write('POST', url, body, config);
    }
    this.postCalls.push({ url, body, contentType: config.headers['Content-Type'] });
    return this.reply(this.logins.shift() ?? { status: 200, data: { access_token: 'token-1', expires_in: 3600 } });
  }

  async patch(url: string, body: string, config): Promise<{ status: number; data: unknown }> {
    return this.write('PATCH', url, body, config);
  }

  protected write(method: string, url: string, body: string, config): { status: number; data: unknown } {
    this.writeCalls.push({
      method,
      url,
      body: JSON.parse(body),
      auth: config.headers.Authorization,
      contentType: config.headers['Content-Type'],
      timeout: config.timeout
    });
    return this.reply(this.writes.shift() ?? { status: 500 });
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

  protected reply(reply: Reply): { status: number; data: unknown } {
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

const refused = async (promise: Promise<unknown>): Promise<TrustRegistryRefusedError> => {
  const error = await promise.then(
    () => null,
    (e) => e
  );
  expect(error).toBeInstanceOf(TrustRegistryRefusedError);
  return error;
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
    await unavailable(client.findEntry(RGOB));
    await unavailable(client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] }));
    await unavailable(client.updateEntry(7, { status: 'TERMINATED' }));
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

  describe('the writes for FLOW-ORG-02 step 4a and E20', () => {
    /** An entry as the registry stores it (its Prisma model), with the fields ngotag does not read. */
    const stored = (fields: object = {}): object => ({
      id: 7,
      orgName: 'Royal Government of Bhutan',
      orgLogo: null,
      publicDid: RGOB,
      vLEI: '',
      validFrom: '2026-12-16T00:00:00.000Z',
      status: 'CURRENT',
      ...fields
    });
    const ENTRY = { id: 7, orgName: 'Royal Government of Bhutan', publicDid: RGOB, status: 'CURRENT' };
    const registryError = (statusCode: number, message: unknown): Reply => ({
      status: statusCode,
      data: { statusCode, timestamp: '2026-12-16T00:00:00.000Z', message }
    });

    describe('findEntry', () => {
      it('reads the entry whose publicDid is the DID, whatever its status', async () => {
        http.gets.push({ status: 200, data: ok({ total: 1, data: stored({ status: 'TERMINATED' }) }) });
        expect(await client.findEntry(` ${RGOB} `)).toEqual({ ...ENTRY, status: 'TERMINATED' });
        expect(http.getCalls[0]).toMatchObject({
          url: 'https://qa.bhutanndi.com/trust-registry/organization',
          params: `publicDid=${encodeURIComponent(RGOB)}`
        });
      });

      it('accepts the entry in a list of one', async () => {
        http.gets.push({ status: 200, data: ok({ total: 1, data: [stored()] }) });
        expect(await client.findEntry(RGOB)).toEqual(ENTRY);
      });

      it('is null only for the 404 the registry itself sends', async () => {
        http.gets.push(registryError(404, 'Organization not found'));
        expect(await client.findEntry(RGOB)).toBeNull();
        http.gets.push({ status: 404, data: { statusCode: 404, message: 'Cannot GET /organization' } });
        expect(await unavailable(client.findEntry(RGOB))).toContain('check TRUST_REGISTRY_URL');
      });

      it('is unavailable (E17) on a server error, a timeout, or an answer that is not the entry for that DID', async () => {
        for (const reply of [
          { status: 503 },
          Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }),
          { status: 200, data: ok({ total: 1, data: stored({ publicDid: OTHER }) }) },
          { status: 200, data: ok({ total: 2, data: [stored(), stored({ id: 8 })] }) },
          { status: 200, data: ok({ total: 1, data: stored({ status: 'REVOKED' }) }) },
          { status: 200, data: ok({ total: 1, data: stored({ id: '7' }) }) },
          { status: 200, data: { statusCode: 201, data: { total: 1, data: stored() } } }
        ]) {
          http.gets.push(reply);
          await unavailable(client.findEntry(RGOB));
        }
      });

      it('needs a DID, and asks nothing without one', async () => {
        await expect(client.findEntry('  ')).rejects.toThrow(RangeError);
        expect(http.getCalls).toHaveLength(0);
      });
    });

    describe('createEntry', () => {
      it('creates a CURRENT entry with no vLEI and one credential entry per distinct type, able to issue and verify', async () => {
        http.writes.push({
          status: 201,
          data: { statusCode: 201, message: 'Organization created successfully', data: stored() }
        });

        const entry = await client.createEntry({
          orgName: ' Royal Government of Bhutan ',
          publicDid: RGOB,
          credentialTypes: ['CID', ' Passport ', 'CID', '']
        });

        expect(entry).toEqual(ENTRY);
        expect(http.writeCalls).toEqual([
          {
            method: 'POST',
            url: 'https://qa.bhutanndi.com/trust-registry/organization',
            body: {
              orgName: 'Royal Government of Bhutan',
              publicDid: RGOB,
              status: 'CURRENT',
              CredentialMap: [
                { credentialType: 'CID', canIssue: true, canVerify: true },
                { credentialType: 'Passport', canIssue: true, canVerify: true }
              ]
            },
            auth: 'Bearer token-1',
            contentType: 'application/json',
            timeout: 10_000
          }
        ]);
      });

      it('names at most 10 credential types, counting a repeated type once (AC-24), and sends nothing otherwise', async () => {
        const twenty = Array.from({ length: 20 }, (_, i) => `Credential${i % 10}`);
        http.writes.push({ status: 201, data: { statusCode: 201, data: stored() } });
        await client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: twenty });
        expect((http.writeCalls[0].body as { CredentialMap: unknown[] }).CredentialMap).toHaveLength(10);

        const eleven = Array.from({ length: 11 }, (_, i) => `Credential${i}`);
        for (const credentialTypes of [eleven, [], ['  ']]) {
          await expect(client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes })).rejects.toThrow(
            RangeError
          );
        }
        await expect(client.createEntry({ orgName: ' ', publicDid: RGOB, credentialTypes: ['CID'] })).rejects.toThrow(
          RangeError
        );
        expect(http.writeCalls).toHaveLength(1);
      });

      it('a DID held as an identifier of another entry is E18, matched on the message, and not retried', async () => {
        http.writes.push(registryError(400, DID_OF_ANOTHER_ORGANIZATION));
        const error = await refused(client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] }));
        expect(error).toBeInstanceOf(TrustRegistryDidOfAnotherOrganisationError);
        expect(http.writeCalls).toHaveLength(1);
      });

      it('any other 4xx is a refusal (E19) carrying the reason the registry gave', async () => {
        http.writes.push(registryError(400, 'Record already exists'));
        const exists = await refused(
          client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] })
        );
        expect(exists).not.toBeInstanceOf(TrustRegistryDidOfAnotherOrganisationError);
        expect([exists.status, exists.reason]).toEqual([400, 'Record already exists']);

        http.writes.push(registryError(400, ['vLEI must be unique', 'publicDid should be a string']));
        const invalid = await refused(
          client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] })
        );
        expect(invalid.reason).toBe('vLEI must be unique; publicDid should be a string');
      });

      it('is unavailable (E17), so the caller looks the entry up before trying again, on a timeout, 5xx, 408, 429 or an odd 2xx', async () => {
        for (const reply of [
          Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }),
          { status: 502, data: '<html>Bad Gateway</html>' },
          { status: 408 },
          { status: 429, data: { statusCode: 429, message: 'Too Many Requests' } },
          { status: 201, data: { statusCode: 201, data: stored({ publicDid: OTHER }) } },
          { status: 201, data: stored() }
        ]) {
          http.writes.push(reply);
          await unavailable(client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] }));
        }
      });

      it('says a create may have landed only when it went out and no readable answer came back', async () => {
        const cases: [string, Reply, boolean][] = [
          ['timeout', Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }), true],
          ['dropped connection', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), true],
          ['5xx', { status: 502, data: '<html>Bad Gateway</html>' }, true],
          ['408', { status: 408 }, true],
          ['unreadable 2xx', { status: 201, data: stored() }, true],
          ['429', { status: 429, data: { statusCode: 429, message: 'Too Many Requests' } }, false],
          ['route 404', { status: 404, data: { statusCode: 404, message: 'Cannot POST /organization' } }, false],
          ['refused connection', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), false],
          ['unknown host', Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), false],
          ['failed DNS lookup', Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }), false],
          ['connect timeout', Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), true],
          ['unreachable host', Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }), true],
          ['unreachable network', Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }), true],
          ['error without a code', new Error('something else'), true]
        ];
        for (const [name, reply, landed] of cases) {
          http.writes.push(reply);
          const error = await client
            .createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] })
            .catch((e) => e);
          expect(error).toBeInstanceOf(TrustRegistryUnavailableError);
          expect([name, error.writeMayHaveLanded]).toEqual([name, landed]);
        }
      });

      it('a create whose login fails was never sent, so it cannot have landed, and nor can a read or an unset registry', async () => {
        const failures: unknown[] = [];
        const create = (target: TrustRegistryClient = client): Promise<void> =>
          target.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] }).then(
            () => undefined,
            (e) => void failures.push(e)
          );
        http.logins.push({ status: 503 });
        await create();
        http.logins.push(Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }));
        await create();
        // The token is rejected, and its renewal fails before the create is sent again.
        http.logins.push({ status: 200, data: { access_token: 'stale', expires_in: 3600 } }, { status: 500 });
        http.writes.push({ status: 401 });
        await create();
        http.gets.push({ status: 503 }, Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
        await client.findEntry(RGOB).catch((e) => void failures.push(e));
        await client.findEntry(RGOB).catch((e) => void failures.push(e));
        await create(new UnconfiguredTrustRegistryClient());

        expect(failures).toHaveLength(6);
        for (const error of failures) {
          expect(error).toBeInstanceOf(TrustRegistryUnavailableError);
          expect((error as TrustRegistryUnavailableError).writeMayHaveLanded).toBe(false);
        }
        expect(http.writeCalls).toHaveLength(1);
      });

      it('renews a rejected token and writes once more; a 403 is a refusal', async () => {
        http.logins.push({ status: 200, data: { access_token: 'stale', expires_in: 3600 } });
        http.logins.push({ status: 200, data: { access_token: 'fresh', expires_in: 3600 } });
        http.writes.push({ status: 401 }, { status: 201, data: { statusCode: 201, data: stored() } });
        expect(await client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] })).toEqual(ENTRY);
        expect(http.writeCalls.map((c) => c.auth)).toEqual(['Bearer stale', 'Bearer fresh']);

        http.writes.push({ status: 403 });
        expect(
          (await refused(client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] }))).status
        ).toBe(403);
      });
    });

    describe('updateEntry', () => {
      it('sends only what changes, and reads the entry PATCH answers with, unwrapped or in the usual envelope', async () => {
        http.writes.push({ status: 200, data: stored() });
        expect(await client.updateEntry(7, { orgName: ' Royal Government of Bhutan ', status: 'CURRENT' })).toEqual(
          ENTRY
        );
        http.writes.push({ status: 200, data: ok(stored({ status: 'TERMINATED' })) });
        expect(await client.updateEntry(7, { status: 'TERMINATED' })).toEqual({ ...ENTRY, status: 'TERMINATED' });

        expect(
          http.writeCalls.map(({ method, url, body, contentType }) => ({ method, url, body, contentType }))
        ).toEqual([
          {
            method: 'PATCH',
            url: 'https://qa.bhutanndi.com/trust-registry/organization/7',
            body: { orgName: 'Royal Government of Bhutan', status: 'CURRENT' },
            contentType: 'application/json'
          },
          {
            method: 'PATCH',
            url: 'https://qa.bhutanndi.com/trust-registry/organization/7',
            body: { status: 'TERMINATED' },
            contentType: 'application/json'
          }
        ]);
      });

      it('an entry the registry does not hold is a refusal (E19); a 404 for the route is unavailable (E17)', async () => {
        http.writes.push({ status: 404, data: { statusCode: 404, message: 'Organization with id 7 not found' } });
        expect((await refused(client.updateEntry(7, { status: 'TERMINATED' }))).status).toBe(404);
        http.writes.push({ status: 404, data: { statusCode: 404, message: 'Cannot PATCH /organization/7' } });
        await unavailable(client.updateEntry(7, { status: 'TERMINATED' }));
      });

      it('a DID held as an identifier of another entry is E18 here too', async () => {
        http.writes.push(registryError(400, DID_OF_ANOTHER_ORGANIZATION));
        await expect(client.updateEntry(7, { status: 'CURRENT' })).rejects.toBeInstanceOf(
          TrustRegistryDidOfAnotherOrganisationError
        );
      });

      it('is unavailable (E17) on a server error, or an answer for another entry', async () => {
        for (const reply of [{ status: 500 }, { status: 200, data: stored({ id: 8 }) }, { status: 200, data: {} }]) {
          http.writes.push(reply);
          await unavailable(client.updateEntry(7, { status: 'TERMINATED' }));
        }
      });

      it('says an update may have landed on the same terms as a create', async () => {
        const cases: [Reply, boolean][] = [
          [{ status: 500 }, true],
          [{ status: 200, data: {} }, true],
          [Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), true],
          [{ status: 429 }, false]
        ];
        for (const [reply, landed] of cases) {
          http.writes.push(reply);
          const error = await client.updateEntry(7, { status: 'TERMINATED' }).catch((e) => e);
          expect(error).toBeInstanceOf(TrustRegistryUnavailableError);
          expect(error.writeMayHaveLanded).toBe(landed);
        }
      });

      it('needs a positive id and something valid to change, and sends nothing otherwise', async () => {
        for (const [id, change] of [
          [0, { status: 'TERMINATED' }],
          [7.5, { status: 'TERMINATED' }],
          [7, {}],
          [7, { orgName: '  ' }],
          [7, { status: 'REVOKED' }]
        ] as [number, object][]) {
          await expect(client.updateEntry(id, change)).rejects.toThrow(RangeError);
        }
        expect(http.writeCalls).toHaveLength(0);
      });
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

    it('a token the registry rejects is renewed once; a second rejection, or a 403, is a refusal (E19)', async () => {
      http.logins.push({ status: 200, data: { access_token: 'stale', expires_in: 3600 } });
      http.logins.push({ status: 200, data: { access_token: 'fresh', expires_in: 3600 } });
      http.gets.push({ status: 401 }, { status: 200, data: ok({ [RGOB]: true }) });
      expect(await client.allCurrent([RGOB])).toBe(true);
      expect(http.getCalls.map((c) => c.auth)).toEqual(['Bearer stale', 'Bearer fresh']);

      http.gets.push({ status: 401 }, { status: 401 });
      const twice = await refused(client.allCurrent([RGOB]));
      expect([twice.status, twice.message]).toEqual([401, expect.stringContaining('refused the service token')]);
      http.gets.push({ status: 403 });
      expect((await refused(client.hasRegistryRecord(RGOB))).status).toBe(403);
      expect(http.postCalls).toHaveLength(3);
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

    /** POST organization and PATCH organization/:id, as the registry's controller declares them. */
    protected write(method: string, url: string, body: string, config): { status: number; data: unknown } {
      super.write(method, url, body, config);
      const path = new URL(url).pathname;
      const entry = { id: 7, orgName: 'RGOB', publicDid: RGOB, status: 'CURRENT' };
      if ('POST' === method && '/trust-registry/organization' === path) {
        return { status: 201, data: { statusCode: 201, message: 'Organization created successfully', data: entry } };
      }
      if ('PATCH' === method && '/trust-registry/organization/7' === path) {
        return { status: 200, data: { ...entry, status: 'TERMINATED' } };
      }
      return { status: 404, data: { statusCode: 404, message: `Cannot ${method} ${path}`, error: 'Not Found' } };
    }
  }

  it('every call reaches a real route from the documented base URL', async () => {
    const client = new HttpTrustRegistryClient(SETTINGS, new RegistryRoutes());

    expect(await client.allCurrent([RGOB])).toBe(true);
    expect(await client.hasRegistryRecord(RGOB)).toBe(true);
    expect((await client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] })).id).toBe(7);
    expect((await client.updateEntry(7, { status: 'TERMINATED' })).status).toBe('TERMINATED');
  });

  it('a wrong base URL fails closed on every call instead of reading as untrusted, not listed or refused', async () => {
    const client = new HttpTrustRegistryClient(
      { ...SETTINGS, baseUrl: 'https://qa.bhutanndi.com/trust-registry/organization/' },
      new RegistryRoutes()
    );

    await unavailable(client.allCurrent([RGOB]));
    await unavailable(client.hasRegistryRecord(RGOB));
    await unavailable(client.findEntry(RGOB));
    await unavailable(client.createEntry({ orgName: 'RGOB', publicDid: RGOB, credentialTypes: ['CID'] }));
    await unavailable(client.updateEntry(7, { status: 'TERMINATED' }));
  });
});
