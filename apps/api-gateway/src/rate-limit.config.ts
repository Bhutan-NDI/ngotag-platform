import type { INestApplication } from '@nestjs/common';

type Env = Record<string, string | undefined>;

export const TRUST_PROXY_HOPS_ENV = 'TRUST_PROXY_HOPS';
export const HOSTED_PAGE_IP_RATE_LIMIT_ENV = 'HOSTED_PAGE_IP_RATE_LIMIT_PER_SECOND';
export const DEFAULT_TRUST_PROXY_HOPS = 1;
export const DEFAULT_HOSTED_PAGE_IP_RATE_LIMIT_PER_SECOND = 500;

function setting(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * How many reverse proxies in front of the api-gateway Express trusts to report the client address in
 * X-Forwarded-For. The rate limiter keys on request.ip: without this it is the load balancer's address, and every
 * client behind it shares one limit.
 *
 * Defaults to 1, one load balancer, as in every current deployment. Revisit it if another proxy (CloudFront, a WAF)
 * is put in front: too low keys on that proxy's address again; too high lets clients choose their own limiter key.
 * Set 0 when clients connect directly.
 *
 * The load balancer must stay IPv4-only: nestjs-rate-limiter 3.1.0 takes the key from an IPv4 match of request.ip, so
 * every IPv6 client would get the same undefined key and share one limit.
 */
export function trustedProxyHops(env: Env = process.env): number {
  const raw = setting(env, TRUST_PROXY_HOPS_ENV);
  if (undefined === raw) {
    return DEFAULT_TRUST_PROXY_HOPS;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${TRUST_PROXY_HOPS_ENV} must be a whole number of proxies, got: "${env[TRUST_PROXY_HOPS_ENV]}"`);
  }
  return Number(raw);
}

/** Requests per second per client address on the hosted verification page routes. */
export function hostedPageIpRateLimitPerSecond(env: Env = process.env): number {
  const raw = setting(env, HOSTED_PAGE_IP_RATE_LIMIT_ENV);
  if (undefined === raw) {
    return DEFAULT_HOSTED_PAGE_IP_RATE_LIMIT_PER_SECOND;
  }
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || 1 > value) {
    throw new Error(
      `${HOSTED_PAGE_IP_RATE_LIMIT_ENV} must be a whole number of requests per second, at least 1, got: "${env[HOSTED_PAGE_IP_RATE_LIMIT_ENV]}"`
    );
  }
  return value;
}

/** Makes request.ip the client's address, as the load balancer reports it. Call before the app serves requests. */
export function trustLoadBalancer(app: INestApplication, env: Env = process.env): void {
  app.getHttpAdapter().getInstance().set('trust proxy', trustedProxyHops(env));
}
