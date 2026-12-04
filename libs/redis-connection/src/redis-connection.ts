import Redis, { Cluster, RedisOptions } from 'ioredis';

export type RedisConnection = Redis | Cluster;

export interface IRedisSettings {
  host?: string;
  port?: number;
  cluster: boolean;
  tls: boolean;
  username?: string;
  password?: string;
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = (env[name] ?? '').trim().toLowerCase();
  if (['', 'false', '0'].includes(value)) {
    return false;
  }
  if (['true', '1'].includes(value)) {
    return true;
  }
  throw new Error(`${name} must be true or false`);
}

/** The Redis settings from the environment. Unset, they describe the single plain node the services use today. */
export function redisSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): IRedisSettings {
  return {
    host: env.REDIS_HOST || undefined,
    port: Number(env.REDIS_PORT) || undefined,
    cluster: flag(env, 'REDIS_CLUSTER'),
    tls: flag(env, 'REDIS_TLS'),
    username: env.REDIS_USERNAME || undefined,
    password: env.REDIS_PASSWORD || undefined
  };
}

/**
 * A new ioredis connection to the platform's Redis: a plain node, or a cluster when REDIS_CLUSTER is set. `options`
 * apply to every node connection; the caller closes the connection.
 */
export function createRedisConnection(
  options: RedisOptions = {},
  env: NodeJS.ProcessEnv = process.env
): RedisConnection {
  const settings = redisSettingsFromEnv(env);
  const nodeOptions: RedisOptions = {
    username: settings.username,
    password: settings.password,
    ...(settings.tls ? { tls: {} } : {}),
    ...options
  };

  if (!settings.cluster) {
    return new Redis({ host: settings.host, port: settings.port, ...nodeOptions });
  }

  return new Redis.Cluster([{ host: settings.host, port: settings.port }], {
    // Connect to the nodes by the hostnames the cluster reports: ElastiCache's TLS certificates name those, not their IPs.
    dnsLookup: (address, callback) => callback(null, address),
    ...(undefined !== options.enableReadyCheck ? { enableReadyCheck: options.enableReadyCheck } : {}),
    ...(undefined !== options.enableOfflineQueue ? { enableOfflineQueue: options.enableOfflineQueue } : {}),
    redisOptions: nodeOptions
  });
}
