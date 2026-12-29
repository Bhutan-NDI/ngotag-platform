/* eslint-disable camelcase */
import { AddressInfo } from 'net';
import { JwtStrategy } from './jwt.strategy';
import { MobileJwtStrategy } from './mobile-jwt.strategy';
import { Server, createServer } from 'http';
import { generateKeyPairSync } from 'crypto';
import { getKeycloakIssuer } from './keycloak-token.config';
import { sign } from 'jsonwebtoken';

const REALM = 'platform';
const ORG_ID = '11111111-2222-4333-8444-555555555555';
const ORIGINAL_ENV = { ...process.env };
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

let server: Server;
let base: string;
let keyRequests: string[];

const token = (claims: object, issuer?: string, keyid = 'k1'): string =>
  sign(claims, keys.privateKey, { algorithm: 'RS256', keyid, expiresIn: '5m', ...(issuer && { issuer }) });

type Outcome = { user?: Record<string, unknown>; refused?: true };

// Runs the strategy the way passport does: on a per-request copy with the outcome callbacks attached.
const authenticate = (strategy: object, bearer: string): Promise<Outcome> =>
  new Promise((resolve, reject) => {
    const request = Object.assign(Object.create(strategy), {
      success: (user: Record<string, unknown>) => resolve({ user }),
      fail: () => resolve({ refused: true }),
      error: reject
    });
    request.authenticate({ headers: { authorization: `Bearer ${bearer}` } }, {});
  });

const makeJwtStrategy = (): JwtStrategy =>
  new JwtStrategy(
    { findUserinKeycloak: async (id: string) => ({ id: 'user-1', keycloakUserId: id }) } as never,
    {
      findOrganizationOwner: async (orgId: string) => ({
        userOrgRoles: [{ id: 'r1', userId: 'owner-1', orgId, orgRole: { name: 'owner' }, user: { id: 'owner-1' } }]
      })
    } as never,
    {} as never
  );

beforeAll(async () => {
  server = createServer((req, res) => {
    keyRequests.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  process.env = ORIGINAL_ENV;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  keyRequests = [];
  process.env.KEYCLOAK_DOMAIN = `${base}/`;
  process.env.KEYCLOAK_REALM = REALM;
});

describe('getKeycloakIssuer', () => {
  it.each(['https://idp.example.com', 'https://idp.example.com/'])('builds the realm issuer from %s', (domain) => {
    process.env.KEYCLOAK_DOMAIN = domain;
    expect(getKeycloakIssuer()).toBe('https://idp.example.com/realms/platform');
  });

  it.each(['KEYCLOAK_DOMAIN', 'KEYCLOAK_REALM'])('needs %s', (name) => {
    delete process.env[name];
    expect(() => makeJwtStrategy()).toThrow('KEYCLOAK_DOMAIN and KEYCLOAK_REALM must be set');
    expect(() => new MobileJwtStrategy()).toThrow('KEYCLOAK_DOMAIN and KEYCLOAK_REALM must be set');
  });
});

describe.each([
  ['JwtStrategy', makeJwtStrategy, { sub: 'keycloak-1' }],
  ['MobileJwtStrategy', (): MobileJwtStrategy => new MobileJwtStrategy(), { azp: 'adeyaClient' }]
])('%s', (_name, makeStrategy: () => object, claims) => {
  it('accepts a token of the platform realm', async () => {
    const result = await authenticate(makeStrategy(), token(claims, `${base}/realms/${REALM}`));

    expect(result.user).toMatchObject(claims);
    expect(keyRequests).toEqual([`/realms/${REALM}/protocol/openid-connect/certs`]);
  });

  it.each([
    ['another realm', '/realms/other'],
    ['a longer path', `/realms/${REALM}/x`],
    ['a trailing slash', `/realms/${REALM}/`],
    ['no issuer', undefined]
  ])('refuses %s without requesting keys', async (_case, path) => {
    const result = await authenticate(makeStrategy(), token(claims, path && `${base}${path}`));

    expect(result).toEqual({ refused: true });
    expect(keyRequests).toEqual([]);
  });

  it('refuses a malformed token', async () => {
    expect(await authenticate(makeStrategy(), 'not-a-token')).toEqual({ refused: true });
    expect(keyRequests).toEqual([]);
  });

  it('refuses a key id the realm does not have', async () => {
    const result = await authenticate(makeStrategy(), token(claims, `${base}/realms/${REALM}`, 'unknown'));

    expect(result).toEqual({ refused: true });
  });

  it('refuses the token when the keys cannot be read', async () => {
    process.env.KEYCLOAK_DOMAIN = 'http://127.0.0.1:1';
    const result = await authenticate(makeStrategy(), token(claims, `http://127.0.0.1:1/realms/${REALM}`));

    expect(result).toEqual({ refused: true });
  });

  it('requests the keys once for several tokens, also after unknown key ids', async () => {
    const strategy = makeStrategy();
    const issuer = `${base}/realms/${REALM}`;
    await authenticate(strategy, token(claims, issuer));
    const first = keyRequests.length;
    expect((await authenticate(strategy, token(claims, issuer))).user).toBeDefined();
    expect(keyRequests).toHaveLength(first);

    for (let i = 0; 8 > i; i++) {
      await authenticate(strategy, token(claims, issuer, `unknown-${i}`));
    }
    expect((await authenticate(strategy, token(claims, issuer))).user).toBeDefined();
  });
});

it('accepts an organisation token of the platform realm', async () => {
  const result = await authenticate(makeJwtStrategy(), token({ client_id: ORG_ID }, `${base}/realms/${REALM}`));

  expect(result.user).toMatchObject({ id: 'owner-1', client_id: ORG_ID });
});
