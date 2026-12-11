import { Controller, Get, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { RateLimit, RateLimiterGuard, RateLimiterModule } from 'nestjs-rate-limiter';
import * as request from 'supertest';
import {
  DEFAULT_HOSTED_PAGE_IP_RATE_LIMIT_PER_SECOND,
  HOSTED_PAGE_IP_RATE_LIMIT_ENV,
  hostedPageIpRateLimitPerSecond,
  trustLoadBalancer,
  trustedProxyHops
} from './rate-limit.config';
import { HOSTED_PAGE_IP_RATE_LIMIT } from './verification/verification.controller';

describe('trustedProxyHops', () => {
  it('trusts one load balancer unless told otherwise', () => {
    expect(trustedProxyHops({})).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: ' ' })).toBe(1);
  });

  it('takes a whole number of proxies, including 0', () => {
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: '0' })).toBe(0);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: '2' })).toBe(2);
  });

  it.each(['true', '-1', '1.5', 'one'])('refuses %p', (value) => {
    expect(() => trustedProxyHops({ TRUST_PROXY_HOPS: value })).toThrow('TRUST_PROXY_HOPS must be a whole number');
  });
});

describe('hostedPageIpRateLimitPerSecond', () => {
  it('is 500 per second unless told otherwise', () => {
    expect(hostedPageIpRateLimitPerSecond({})).toBe(DEFAULT_HOSTED_PAGE_IP_RATE_LIMIT_PER_SECOND);
    expect(DEFAULT_HOSTED_PAGE_IP_RATE_LIMIT_PER_SECOND).toBe(500);
  });

  it('takes a whole number of at least 1', () => {
    expect(hostedPageIpRateLimitPerSecond({ [HOSTED_PAGE_IP_RATE_LIMIT_ENV]: '2000' })).toBe(2000);
  });

  it.each(['0', '-5', '1.5', 'lots'])('refuses %p', (value) => {
    expect(() => hostedPageIpRateLimitPerSecond({ [HOSTED_PAGE_IP_RATE_LIMIT_ENV]: value })).toThrow(
      `${HOSTED_PAGE_IP_RATE_LIMIT_ENV} must be a whole number`
    );
  });
});

@Controller()
class LimitedController {
  @Get('/global')
  global(): string {
    return 'ok';
  }

  @Get('/hosted')
  @RateLimit(HOSTED_PAGE_IP_RATE_LIMIT)
  hosted(): string {
    return 'ok';
  }
}

// The gateway's own setup in miniature: the app-wide RateLimiterGuard (see GeoLocationModule) and the hosted routes'
// decorator. Requests come from 127.0.0.1, standing in for the load balancer, with the client in X-Forwarded-For.
describe('rate limits behind the load balancer', () => {
  const GLOBAL_LIMIT = 2;
  const HOSTED_LIMIT = 3;
  const CLIENT_A = '203.0.113.10';
  const CLIENT_B = '203.0.113.20';
  const saved = process.env[HOSTED_PAGE_IP_RATE_LIMIT_ENV];
  let app: INestApplication;

  async function start(env: Record<string, string>): Promise<void> {
    const moduleRef = await Test.createTestingModule({
      imports: [RateLimiterModule.register({ points: GLOBAL_LIMIT, duration: 60, keyPrefix: 'rateLimiter' })],
      controllers: [LimitedController],
      providers: [{ provide: APP_GUARD, useClass: RateLimiterGuard }]
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    trustLoadBalancer(app, env);
    await app.init();
  }

  const get = (path: string, forwardedFor: string): request.Test =>
    request(app.getHttpServer()).get(path).set('X-Forwarded-For', forwardedFor);

  async function exhaust(path: string, forwardedFor: string, limit: number): Promise<void> {
    for (let i = 0; i < limit; i++) {
      await get(path, forwardedFor).expect(200);
    }
    await get(path, forwardedFor).expect(429);
  }

  beforeEach(() => {
    process.env[HOSTED_PAGE_IP_RATE_LIMIT_ENV] = String(HOSTED_LIMIT);
  });

  afterEach(async () => {
    await app?.close();
    undefined === saved
      ? delete process.env[HOSTED_PAGE_IP_RATE_LIMIT_ENV]
      : (process.env[HOSTED_PAGE_IP_RATE_LIMIT_ENV] = saved);
  });

  it('gives two clients separate app-wide limits', async () => {
    await start({});

    await exhaust('/global', CLIENT_A, GLOBAL_LIMIT);
    await get('/global', CLIENT_B).expect(200);
  });

  it('gives two clients separate hosted-route limits, at the configured rate', async () => {
    await start({});

    await exhaust('/hosted', CLIENT_A, HOSTED_LIMIT);
    const response = await get('/hosted', CLIENT_B).expect(200);
    expect(response.headers['x-ratelimit-limit']).toBe(String(HOSTED_LIMIT));
  });

  it('keys on the address the load balancer added, not one the client put in front of it', async () => {
    await start({});

    await exhaust('/global', CLIENT_A, GLOBAL_LIMIT);
    await get('/global', `${CLIENT_B}, ${CLIENT_A}`).expect(429);
  });

  it('without trusting the load balancer, every client shares its limit (the problem this fixes)', async () => {
    await start({ TRUST_PROXY_HOPS: '0' });

    await exhaust('/global', CLIENT_A, GLOBAL_LIMIT);
    await get('/global', CLIENT_B).expect(429);
  });
});
