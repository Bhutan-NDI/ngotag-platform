import { Logger } from '@nestjs/common';
import Redis, { Cluster, ClusterOptions, RedisOptions } from 'ioredis';

/**
 * The platform's one way to connect to Redis, chosen by environment settings so the same code runs on a plain Redis
 * (local development), a normal ElastiCache cluster, or ElastiCache Serverless (always cluster mode with TLS):
 *
 *   REDIS_HOST, REDIS_PORT   where to connect (port defaults to 6379)
 *   REDIS_CLUSTER=true       connect with Redis.Cluster instead of a single Redis
 *   REDIS_TLS=true           connect over TLS
 *   REDIS_USERNAME           ACL / ElastiCache RBAC user (optional)
 *   REDIS_PASSWORD           password for that user, or the plain AUTH password (optional)
 *
 * With REDIS_CLUSTER, REDIS_TLS and REDIS_USERNAME unset, the connection is the plain host, port and password one the
 * services open today. Settings are read when a connection is made, not at import, because the api-gateway loads
 * .env after its modules are imported.
 */
export const REDIS_ENV = {
  host: 'REDIS_HOST',
  port: 'REDIS_PORT',
  cluster: 'REDIS_CLUSTER',
  tls: 'REDIS_TLS',
  username: 'REDIS_USERNAME',
  password: 'REDIS_PASSWORD'
} as const;

const DEFAULT_REDIS_PORT = 6379;

export interface RedisSettings {
  host?: string;
  port: number;
  cluster: boolean;
  tls: boolean;
  username?: string;
  password?: string;
}

type Env = Record<string, string | undefined>;

/** Unset or empty counts as not set, so a blank line in an env file keeps today's behaviour. */
function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/** Only "true" or "false" (any case), or unset. A typo fails loudly instead of silently connecting without TLS. */
function flag(env: Env, name: string): boolean {
  const value = optional(env, name);
  if (undefined === value) {
    return false;
  }
  switch (value.toLowerCase()) {
    case 'true':
      return true;
    case 'false':
      return false;
    default:
      throw new Error(`${name} must be "true" or "false", got: "${env[name]}"`);
  }
}

function port(env: Env): number {
  const value = optional(env, REDIS_ENV.port);
  if (undefined === value) {
    return DEFAULT_REDIS_PORT;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || 1 > parsed || 65535 < parsed) {
    throw new Error(`${REDIS_ENV.port} must be a port number, got: "${env[REDIS_ENV.port]}"`);
  }
  return parsed;
}

export function readRedisSettings(env: Env = process.env): RedisSettings {
  return {
    host: optional(env, REDIS_ENV.host),
    port: port(env),
    cluster: flag(env, REDIS_ENV.cluster),
    tls: flag(env, REDIS_ENV.tls),
    username: optional(env, REDIS_ENV.username),
    password: optional(env, REDIS_ENV.password)
  };
}

const readOnlyLogger = new Logger('RedisConnection');
const READONLY_LOG_INTERVAL_MS = 10_000;
let lastReadOnlyLog = 0;

/**
 * reconnectOnError for every connection: a READONLY reply means this connection reached a node that no longer takes
 * writes, as happens when ElastiCache fails over. ioredis does nothing about it by default, so the connection keeps
 * failing every write for as long as it stays open (PROD, 2026-12-17: 23 hours, until a restart). Returning 1 closes
 * the connection and fails this command with the READONLY error, so callers get an error at once instead of waiting
 * out the failover; the next command goes over a new connection. A plain client reconnects itself; in cluster mode
 * ioredis drops the node and opens a new connection to the endpoint. A READONLY reply on the new connection repeats
 * this until a connection reaches the primary.
 */
export function reconnectOnReadOnly(error: Error): 1 | false {
  if (!error?.message?.startsWith('READONLY')) {
    return false;
  }
  const now = Date.now();
  if (now - lastReadOnlyLog >= READONLY_LOG_INTERVAL_MS) {
    lastReadOnlyLog = now;
    readOnlyLogger.warn(`Redis READONLY reply, reconnecting to reach the primary: ${error.message}`);
  }
  return 1;
}

/**
 * Options for one Redis connection: host, port, credentials and TLS. On their own they suit libraries that open
 * their own connections from options (Bull, cache stores) in plain mode; in cluster mode the same options, minus host
 * and port, go to every node (see clusterOptions). Unset settings add nothing; with no REDIS_HOST, ioredis connects
 * to localhost, as today. Every connection reconnects on a READONLY reply (see reconnectOnReadOnly).
 */
export function redisConnectionOptions(
  settings: RedisSettings = readRedisSettings(),
  extra: RedisOptions = {}
): RedisOptions {
  const options: RedisOptions = { port: settings.port, reconnectOnError: reconnectOnReadOnly };
  if (settings.host) {
    options.host = settings.host;
  }
  if (settings.username) {
    options.username = settings.username;
  }
  if (settings.password) {
    options.password = settings.password;
  }
  if (settings.tls) {
    options.tls = {};
  }
  return { ...options, ...extra };
}

/**
 * Cluster-mode options. With TLS, dnsLookup passes the hostname through unchanged: by default ioredis resolves each
 * node's hostname to an IP address first, and the TLS check against ElastiCache's certificate then fails.
 */
export function clusterOptions(
  settings: RedisSettings = readRedisSettings(),
  extra: { redis?: RedisOptions; cluster?: ClusterOptions } = {}
): ClusterOptions {
  // The seed host and port go to the Cluster constructor; each node's own address comes from the cluster.
  const nodeOptions = redisConnectionOptions(settings, extra.redis);
  delete nodeOptions.host;
  delete nodeOptions.port;
  const options: ClusterOptions = { ...extra.cluster, redisOptions: nodeOptions };
  if (settings.tls) {
    options.dnsLookup = (address, callback): void => callback(null, address);
  }
  return options;
}

export type RedisClient = Redis | Cluster;

/**
 * A connected client for the current settings. `redis` holds per-connection options (retries, offline queue, key
 * prefix, ...), applied to the single connection or, in cluster mode, to every node; `cluster` holds options only a
 * cluster client takes (clusterRetryStrategy, scaleReads, ...) and is ignored in plain mode.
 */
export function createRedisClient(
  extra: { redis?: RedisOptions; cluster?: ClusterOptions } = {},
  settings: RedisSettings = readRedisSettings()
): RedisClient {
  if (settings.cluster) {
    if (!settings.host) {
      throw new Error(`${REDIS_ENV.host} must be set when ${REDIS_ENV.cluster} is true`);
    }
    return new Redis.Cluster([{ host: settings.host, port: settings.port }], clusterOptions(settings, extra));
  }
  return new Redis(redisConnectionOptions(settings, extra.redis));
}
