import { AGENT_WEBHOOK_KEY_HEADER, AgentWebhookGuard } from './agent-webhook.guard';
import { ExecutionContext, ForbiddenException, Logger, UnauthorizedException } from '@nestjs/common';
import { readFileSync, readdirSync } from 'fs';

import { deriveAgentWebhookKey } from './agent-webhook-key';
import { join } from 'path';

const MASTER = 'a-long-random-master-key-for-tests';
const ORG = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
const OTHER_ORG = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';

const send = (key: unknown, contextCorrelationId: unknown = 'default', params: object = { orgId: ORG }): boolean =>
  new AgentWebhookGuard().canActivate({
    switchToHttp: () => ({
      getRequest: () => ({ headers: { [AGENT_WEBHOOK_KEY_HEADER]: key }, params, body: { contextCorrelationId } })
    })
  } as unknown as ExecutionContext);

describe('AgentWebhookGuard', () => {
  beforeEach(() => {
    process.env.AGENT_WEBHOOK_MASTER_KEY = MASTER;
  });

  afterEach(() => {
    delete process.env.AGENT_WEBHOOK_MASTER_KEY;
    delete process.env.AGENT_WEBHOOK_MIN_VERSIONS;
    delete process.env.AGENT_WEBHOOK_LOG_ONLY;
    jest.restoreAllMocks();
  });

  it.each([undefined, '', '  '])('is optional: master key %p', (key) => {
    delete process.env.AGENT_WEBHOOK_MASTER_KEY;
    if (key !== undefined) {
      process.env.AGENT_WEBHOOK_MASTER_KEY = key;
    }
    expect(send(undefined, 'a-tenant')).toBe(true);
  });

  it.each([{ orgId: ORG }, { id: ORG }])('accepts the own events of an agent on %p', (params) => {
    expect(send(deriveAgentWebhookKey(MASTER, ORG, 'org'), 'default', params)).toBe(true);
  });

  it('refuses a key that is missing, malformed or not for this organization', () => {
    const key = deriveAgentWebhookKey(MASTER, ORG, 'org');
    [
      undefined,
      '',
      MASTER,
      [key],
      `${key}x`,
      key.replace('org.', 'tenants.'),
      key.replace('.1.', '.2.'),
      deriveAgentWebhookKey(MASTER, OTHER_ORG, 'org'),
      deriveAgentWebhookKey(MASTER, OTHER_ORG, 'tenants'),
      deriveAgentWebhookKey('another-master-key', ORG, 'org')
    ].forEach((value) => expect(() => send(value)).toThrow(UnauthorizedException));
  });

  it('lets only a tenants key send events for a tenant', () => {
    const tenantsKey = deriveAgentWebhookKey(MASTER, ORG, 'tenants');
    ['default', 'a-tenant', 'tenant-a-tenant'].forEach((id) => expect(send(tenantsKey, id)).toBe(true));

    const orgKey = deriveAgentWebhookKey(MASTER, ORG, 'org');
    ['a-tenant', 'tenant-default', ['default'], null, ''].forEach((id) =>
      expect(() => send(orgKey, id)).toThrow(ForbiddenException)
    );
  });

  it('refuses the old key of one organization once its minimum version is raised', () => {
    process.env.AGENT_WEBHOOK_MIN_VERSIONS = `${ORG}=2`;

    expect(() => send(deriveAgentWebhookKey(MASTER, ORG, 'org', 1))).toThrow(UnauthorizedException);
    expect(send(deriveAgentWebhookKey(MASTER, ORG, 'org', 2))).toBe(true);
    expect(send(deriveAgentWebhookKey(MASTER, OTHER_ORG, 'org', 1), 'default', { orgId: OTHER_ORG })).toBe(true);
  });

  it.each([
    ['a missing key', undefined, 'default', 'key is missing'],
    ['a wrong key', 'org.1.wrong', 'default', 'key is not valid'],
    ['a tenant event', deriveAgentWebhookKey(MASTER, ORG, 'org'), 'a-tenant', 'org key does not cover tenant wallets']
  ])('logs the organization for %s, and lets the event through only in log-only mode', (_, key, tenant, reason) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const message = `Agent webhook ${reason}, organization ${ORG}`;

    expect(() => send(key, tenant)).toThrow();
    expect(warn).toHaveBeenLastCalledWith(message);

    warn.mockClear();
    process.env.AGENT_WEBHOOK_LOG_ONLY = 'true';
    expect(send(key, tenant)).toBe(true);
    expect(warn).toHaveBeenLastCalledWith(message);
  });

  it('does not log the key or an organization id that is not a UUID', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    expect(() => send('org.1.secret', 'default', { orgId: 'x\nforged line' })).toThrow(UnauthorizedException);
    expect(warn.mock.calls.flat()).toEqual(['Agent webhook key is not valid, organization unknown']);
  });

  it('does not start with unreadable minimum versions', () => {
    process.env.AGENT_WEBHOOK_MIN_VERSIONS = `${ORG}:2`;
    expect(() => new AgentWebhookGuard()).toThrow('AGENT_WEBHOOK_MIN_VERSIONS');
  });

  // Reads the source because these controllers cannot be imported under Jest.
  it('is on every agent event route', () => {
    const source = join(__dirname, '..', '..');
    const routes = readdirSync(source, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.controller.ts'))
      .flatMap((file) => [
        ...readFileSync(join(source, file), 'utf8').matchAll(/@Post\('(\/?wh\/[^']+)'\)\s+(@\w+\(.*)/g)
      ])
      .map(([, path, nextDecorator]) => ({ path, isGuarded: '@UseGuards(AgentWebhookGuard)' === nextDecorator }));

    expect(routes.filter(({ isGuarded }) => isGuarded)).toHaveLength(7);
    expect(routes.filter(({ isGuarded }) => !isGuarded)).toEqual([]);
  });
});
