/* eslint-disable camelcase */
// The PostgreSQL part runs only with STORED_CREDENTIALS_TEST_DB_URL set to a migrated, otherwise empty local database.
import * as CryptoJS from 'crypto-js';
import * as jwt from 'jsonwebtoken';
import {
  Keys,
  createWalletAgent,
  openText,
  reencrypt,
  reencryptPresentations,
  replaceWalletTokens
} from './stored-credentials';
import { AddressInfo } from 'node:net';
import { AgentRole } from '../libs/enum/src/enum';
import { PrismaClient } from '@prisma/client';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const KEYS: Keys = { current: 'new-test-key', previous: 'old-test-key' };
const seal = (text: string, key: string): string => CryptoJS.AES.encrypt(text, key).toString();
const sealJson = (value: unknown, key: string): string => seal(JSON.stringify(value), key);

describe('opening a stored value', () => {
  it.each(['"text"', 'plain text', '12345678', '"ཀ"', 'sixteen bytes ok'])('returns %s as it was encrypted', (text) => {
    expect(openText(seal(text, 'a'), 'a')).toBe(text);
  });

  it('never takes a wrong key for the right one', () => {
    const opened = Array.from({ length: 5000 }, (_, i) => openText(seal(`${i}`, 'a'), 'b'));
    expect(opened.filter((text) => text !== undefined)).toEqual([]);
  });

  it('does not open a damaged value', () => {
    expect(openText('U2FsdGVkX1', 'a')).toBeUndefined();
    expect(openText(seal('text', 'a').slice(0, 20), 'a')).toBeUndefined();
  });
});

const url = process.env.STORED_CREDENTIALS_TEST_DB_URL;
(url ? describe : describe.skip)('stored credentials — PostgreSQL', () => {
  const actor = randomUUID();
  let prisma: PrismaClient;

  const clear = async (): Promise<void> => {
    await prisma.presentations.deleteMany({ where: { createdBy: actor } });
    await prisma.org_agent_migrations.deleteMany({ where: { startedBy: actor } });
    await prisma.org_agents.deleteMany({ where: { createdBy: actor } });
    await prisma.cloud_wallet_user_info.deleteMany({ where: { createdBy: actor } });
    await prisma.mobile_verifier_webhook_config.deleteMany({ where: { orgId: actor } });
    await prisma.user.deleteMany({ where: { firstName: actor } });
  };

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
      throw new Error('Use a local test database');
    }
    prisma = new PrismaClient({ datasources: { db: { url } } });
  });
  afterEach(clear);
  afterAll(() => prisma.$disconnect());

  describe('reencrypt', () => {
    const agentRow = (apiKey: string, webhookSecret?: string): Promise<{ id: string }> =>
      prisma.org_agents.create({ data: { createdBy: actor, lastChangedBy: actor, apiKey, webhookSecret } });
    const apiKeyOf = async (id: string): Promise<string> =>
      (await prisma.org_agents.findUniqueOrThrow({ where: { id } })).apiKey;

    it('moves every column to the current key, keeps each format, and changes nothing the second time', async () => {
      const by = { createdBy: actor, lastChangedBy: actor };
      const old = (value: unknown): string => sealJson(value, KEYS.previous);
      const agent = await agentRow(old('api'), old('hook'));
      const plain = await agentRow(seal('no quotes', KEYS.previous), 'never encrypted');
      const done = sealJson('done', KEYS.current);
      const current = await agentRow(done);
      const wallet = await prisma.cloud_wallet_user_info.create({
        data: { ...by, type: 'CLOUD_SUB_WALLET', agentApiKey: old('token'), key: old('token') }
      });
      const user = await prisma.user.create({
        data: { firstName: actor, clientId: old('id'), clientSecret: old('secret'), password: old(12345678) }
      });
      const migration = await prisma.org_agent_migrations.create({
        data: { orgId: randomUUID(), startedBy: actor, targetTokenEncrypted: old('target') }
      });
      const webhook = await prisma.mobile_verifier_webhook_config.create({
        data: {
          orgId: actor,
          webhookId: 'w',
          webhookUrl: 'https://example.test',
          authType: 'OAuth2',
          authVersion: 'v1',
          authData: { url: old('u'), grantType: 'client_credentials', clientId: 'plain', clientSecret: old('s') }
        }
      });

      const dry = await reencrypt(prisma, KEYS, false);
      expect(dry.columns['org_agents.apiKey']).toEqual({ current: 1, previous: 2, unreadable: [] });
      expect(dry.written).toBe(0);
      expect(await apiKeyOf(agent.id)).toBe(agent['apiKey']);

      expect((await reencrypt(prisma, KEYS, true)).written).toBe(6);
      const open = (value: string): string => openText(value, KEYS.current);
      const agentNow = await prisma.org_agents.findUniqueOrThrow({ where: { id: agent.id } });
      expect([open(agentNow.apiKey), open(agentNow.webhookSecret)]).toEqual(['"api"', '"hook"']);
      const plainNow = await prisma.org_agents.findUniqueOrThrow({ where: { id: plain.id } });
      expect([open(plainNow.apiKey), plainNow.webhookSecret]).toEqual(['no quotes', 'never encrypted']);
      expect(await apiKeyOf(current.id)).toBe(done);
      const walletNow = await prisma.cloud_wallet_user_info.findUniqueOrThrow({ where: { id: wallet.id } });
      expect([open(walletNow.agentApiKey), open(walletNow.key)]).toEqual(['"token"', '"token"']);
      const userNow = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect([userNow.clientId, userNow.clientSecret, userNow.password].map(open)).toEqual([
        '"id"',
        '"secret"',
        '12345678'
      ]);
      const migrationNow = await prisma.org_agent_migrations.findUniqueOrThrow({ where: { id: migration.id } });
      expect(open(migrationNow.targetTokenEncrypted)).toBe('"target"');
      const { authData } = await prisma.mobile_verifier_webhook_config.findUniqueOrThrow({ where: { id: webhook.id } });
      expect(authData).toMatchObject({ grantType: 'client_credentials', clientId: 'plain' });
      expect([open(authData['url']), open(authData['clientSecret'])]).toEqual(['"u"', '"s"']);

      const again = await reencrypt(prisma, { current: KEYS.current }, true);
      expect(again.written).toBe(0);
      expect(Object.values(again.columns).every(({ previous, unreadable }) => 0 === previous + unreadable.length)).toBe(
        true
      );
    });

    it('writes nothing when a value opens with neither key, and names its row', async () => {
      const good = await agentRow(sealJson('good', KEYS.previous));
      const bad = await agentRow(sealJson('bad', 'another-key'));
      const report = await reencrypt(prisma, KEYS, true);
      expect(report.columns['org_agents.apiKey']).toEqual({ current: 0, previous: 1, unreadable: [bad.id] });
      expect(report.written).toBe(0);
      expect(await apiKeyOf(good.id)).toBe(good['apiKey']);
    });

    it('leaves a value that a service stored meanwhile, and covers more than one page', async () => {
      const ids = Array.from({ length: 1201 }, () => randomUUID());
      const apiKey = sealJson('many', KEYS.previous);
      await prisma.org_agents.createMany({
        data: ids.map((id) => ({ id, createdBy: actor, lastChangedBy: actor, apiKey }))
      });
      const newer = sealJson('newer', KEYS.current);
      const racing = prisma.$extends({
        query: {
          org_agents: {
            async updateMany({ args, query }) {
              if (args.where.id === ids[7]) {
                await prisma.org_agents.update({ where: { id: ids[7] }, data: { apiKey: newer } });
              }
              return query(args);
            }
          }
        }
      }) as unknown as PrismaClient;

      const report = await reencrypt(racing, KEYS, true);
      expect(report.written).toBe(1200);
      expect(report.changedMeanwhile).toEqual([`org_agents ${ids[7]}`]);
      expect(await apiKeyOf(ids[7])).toBe(newer);
    });
  });

  describe('reencrypt --presentations', () => {
    const add = async (count: number, emailId: string): Promise<string[]> => {
      const ids = Array.from({ length: count }, () => randomUUID());
      const by = { createdBy: actor, lastChangedBy: actor };
      await prisma.presentations.createMany({ data: ids.map((id) => ({ id, ...by, threadId: id, emailId })) });
      return ids;
    };
    const run = (write: boolean): ReturnType<typeof reencrypt> => reencryptPresentations(prisma, KEYS, write, 0);

    it('is a separate step that goes through every page and leaves what no key opens', async () => {
      const ids = await add(1100, sealJson('a@example.test', KEYS.previous));
      await add(5, 'Not Available');
      const [bad] = await add(1, sealJson('x', 'another-key'));

      const other = await reencrypt(prisma, KEYS, true);
      expect(other.written).toBe(0);
      expect(other.columns).not.toHaveProperty(['presentations.emailId']);

      expect((await run(false)).written).toBe(0);
      const report = await run(true);
      expect(report.written).toBe(1100);
      expect(report.columns['presentations.emailId']).toEqual({ current: 0, previous: 1100, unreadable: [bad] });
      const rows = await prisma.presentations.findMany({ where: { id: { in: ids } } });
      expect(rows.every(({ emailId }) => '"a@example.test"' === openText(emailId, KEYS.current))).toBe(true);
      expect((await run(true)).written).toBe(0);
    });

    it('checks only a sample in a dry run', async () => {
      await add(5200, sealJson('a@example.test', KEYS.previous));
      expect((await run(false)).columns['presentations.emailId'].previous).toBe(5000);
    });
  });

  describe('replace-wallet-tokens', () => {
    const SECRET = 'agent-secret';
    const sign = (claims: object, secret = SECRET): string => jwt.sign(claims, secret);
    const baseToken = sign({ role: AgentRole.RestRootAgentWithTenants });
    const calls: string[] = [];
    const unavailable = new Set<string>();
    let endpoint: string;

    // Answers as the agent does: 401 for a token it did not sign, a signed tenant token for the base wallet.
    const server = createServer((request, response) => {
      calls.push(`${request.method} ${request.url}`);
      const reply = (status: number, body: object = {}): void => {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      try {
        const { role, tenantId } = jwt.verify(request.headers.authorization, SECRET) as jwt.JwtPayload;
        const [, asked] = request.url.split('/multi-tenancy/get-token/');
        if (unavailable.has(asked ?? tenantId)) {
          reply(503);
        } else if (asked && 'POST' === request.method && AgentRole.RestRootAgentWithTenants === role) {
          reply(200, { token: sign({ role: AgentRole.RestTenantAgent, tenantId: asked }) });
        } else {
          reply('/agent' === request.url ? 200 : 401, { isInitialized: true });
        }
      } catch {
        reply(401);
      }
    });

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => server.close());
    afterEach(() => {
      calls.length = 0;
      unavailable.clear();
    });

    const wallet = (
      type: 'CLOUD_BASE_WALLET' | 'CLOUD_SUB_WALLET',
      token: string,
      more = {}
    ): Promise<{ id: string }> => {
      const sealed = sealJson(token, KEYS.previous);
      const data = {
        type,
        agentEndpoint: endpoint,
        agentApiKey: sealed,
        key: sealed,
        createdBy: actor,
        lastChangedBy: actor
      };
      return prisma.cloud_wallet_user_info.create({ data: { ...data, ...more } });
    };
    const stale = (tenantId: string): string => sign({ role: AgentRole.RestTenantAgent, tenantId }, 'old-agent-secret');
    const stored = async (id: string, column: 'agentApiKey' | 'key' = 'agentApiKey'): Promise<jwt.JwtPayload> => {
      const row = await prisma.cloud_wallet_user_info.findUniqueOrThrow({ where: { id } });
      return jwt.verify(JSON.parse(openText(row[column], KEYS.current)), SECRET) as jwt.JwtPayload;
    };
    const run = (write: boolean, token = baseToken): ReturnType<typeof replaceWalletTokens> =>
      replaceWalletTokens(prisma, createWalletAgent(), {
        agentEndpoint: endpoint,
        baseToken: token,
        keys: KEYS,
        write
      });

    it('replaces only tokens the agent refuses, on this agent only, and can be run again', async () => {
      const base = await wallet('CLOUD_BASE_WALLET', 'old base token');
      const one = await wallet('CLOUD_SUB_WALLET', stale('one'), { tenantId: 'one' });
      const valid = await wallet('CLOUD_SUB_WALLET', sign({ role: AgentRole.RestTenantAgent, tenantId: 'two' }), {
        tenantId: 'two'
      });
      const elsewhere = await wallet('CLOUD_SUB_WALLET', stale('x'), {
        tenantId: 'x',
        agentEndpoint: 'https://other.test'
      });
      const all = { where: { createdBy: actor }, orderBy: { id: 'asc' } } as const;
      const before = await prisma.cloud_wallet_user_info.findMany(all);

      expect(await run(false)).toEqual({ baseWallets: 1, stillValid: 1, replaced: 1, failed: [] });
      expect(await prisma.cloud_wallet_user_info.findMany(all)).toEqual(before);

      expect(await run(true)).toEqual({ baseWallets: 1, stillValid: 1, replaced: 1, failed: [] });
      expect((await stored(base.id)).role).toBe(AgentRole.RestRootAgentWithTenants);
      expect(await stored(one.id)).toMatchObject({ role: AgentRole.RestTenantAgent, tenantId: 'one' });
      expect(await stored(one.id, 'key')).toMatchObject({ tenantId: 'one' });
      const after = await prisma.cloud_wallet_user_info.findMany(all);
      const untouched = [valid.id, elsewhere.id];
      expect(after.filter(({ id }) => untouched.includes(id))).toEqual(
        before.filter(({ id }) => untouched.includes(id))
      );
      // The base wallet's `key` is its wallet key, not a token
      expect(after.find(({ id }) => id === base.id).key).toBe(before.find(({ id }) => id === base.id).key);

      expect(await run(true)).toEqual({ baseWallets: 1, stillValid: 2, replaced: 0, failed: [] });
    });

    it.each([
      ['has another role', sign({ role: AgentRole.RestTenantAgent, tenantId: 'one' }), 'not a base wallet token'],
      ['is not a token', 'text', 'not a base wallet token'],
      ['is refused by the agent', sign({ role: AgentRole.RestRootAgentWithTenants }, 'x'), 'did not accept']
    ])('changes nothing when the base token %s', async (_label, token, message) => {
      await wallet('CLOUD_BASE_WALLET', 'old base token');
      const one = await wallet('CLOUD_SUB_WALLET', stale('one'), { tenantId: 'one' });
      await expect(run(true, token)).rejects.toThrow(message);
      const row = await prisma.cloud_wallet_user_info.findUniqueOrThrow({ where: { id: one.id } });
      expect(row.agentApiKey).toBe(one['agentApiKey']);
      expect(calls.filter((call) => call.startsWith('POST'))).toEqual([]);
    });

    it('reports a wallet it cannot fix, keeps its token and goes on with the others', async () => {
      await wallet('CLOUD_BASE_WALLET', baseToken);
      const down = await wallet('CLOUD_SUB_WALLET', stale('down'), { tenantId: 'down' });
      const noTenant = await wallet('CLOUD_SUB_WALLET', stale('none'));
      const one = await wallet('CLOUD_SUB_WALLET', stale('one'), { tenantId: 'one' });
      unavailable.add('down');
      const report = await run(true);
      expect(report.replaced).toBe(1);
      expect([...report.failed].sort()).toEqual([down.id, noTenant.id].sort());
      expect(await stored(one.id)).toMatchObject({ tenantId: 'one' });
      const row = await prisma.cloud_wallet_user_info.findUniqueOrThrow({ where: { id: down.id } });
      expect(row.agentApiKey).toBe(down['agentApiKey']);
    });
  });
});
