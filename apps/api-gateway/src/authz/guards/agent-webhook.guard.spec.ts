import { AGENT_WEBHOOK_KEY_HEADER, AgentWebhookGuard } from './agent-webhook.guard';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { readFileSync, readdirSync } from 'fs';

import { join } from 'path';

const withHeaders = (headers: Record<string, unknown>): ExecutionContext =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as never;

describe('AgentWebhookGuard', () => {
  const guard = new AgentWebhookGuard();

  afterEach(() => {
    delete process.env.AGENT_WEBHOOK_KEY;
  });

  it.each([undefined, '', '  '])('is optional: key %p', (key) => {
    if (key !== undefined) {
      process.env.AGENT_WEBHOOK_KEY = key;
    }
    expect(guard.canActivate(withHeaders({}))).toBe(true);
  });

  it.each(['a-long-random-key', ' a-long-random-key '])('accepts only the right key once it is %p', (configured) => {
    process.env.AGENT_WEBHOOK_KEY = configured;

    expect(guard.canActivate(withHeaders({ [AGENT_WEBHOOK_KEY_HEADER]: 'a-long-random-key' }))).toBe(true);
    [undefined, '', 'another-key', ['a-long-random-key']].forEach((key) =>
      expect(() => guard.canActivate(withHeaders({ [AGENT_WEBHOOK_KEY_HEADER]: key }))).toThrow(UnauthorizedException)
    );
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

    expect(routes.filter(({ isGuarded }) => isGuarded)).toHaveLength(6);
    // The probe checks its own one-time id.
    expect(routes.filter(({ isGuarded }) => !isGuarded).map(({ path }) => path)).toEqual(['/wh/:orgId/probe']);
  });
});
