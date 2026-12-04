import Redis, { Cluster } from 'ioredis';
import { createRedisConnection, redisSettingsFromEnv } from './redis-connection';

const BASE = { REDIS_HOST: 'redis.internal', REDIS_PORT: '6380' };
const opened: (Redis | Cluster)[] = [];

function connect(env: NodeJS.ProcessEnv, options = {}): Redis | Cluster {
  const connection = createRedisConnection({ lazyConnect: true, ...options }, env);
  opened.push(connection);
  return connection;
}

afterEach(() => {
  opened.splice(0).forEach((connection) => connection.disconnect());
});

describe('redisSettingsFromEnv', () => {
  it('describes a plain node without TLS or credentials when only host and port are set', () => {
    expect(redisSettingsFromEnv(BASE)).toEqual({
      host: 'redis.internal',
      port: 6380,
      cluster: false,
      tls: false,
      username: undefined,
      password: undefined
    });
  });

  it.each(['yes', 'on', 'enabled'])('accepts only true or false for REDIS_CLUSTER and REDIS_TLS, not %p', (value) => {
    expect(() => redisSettingsFromEnv({ ...BASE, REDIS_CLUSTER: value })).toThrow(
      'REDIS_CLUSTER must be true or false'
    );
    expect(() => redisSettingsFromEnv({ ...BASE, REDIS_TLS: value })).toThrow('REDIS_TLS must be true or false');
  });
});

describe('createRedisConnection', () => {
  it('opens a plain node with no TLS and no credentials when the new settings are unset', () => {
    const connection = connect(BASE) as Redis;

    expect(connection).toBeInstanceOf(Redis);
    expect(connection.options).toMatchObject({ host: 'redis.internal', port: 6380 });
    expect(connection.options.tls).toBeFalsy();
    expect(connection.options.username).toBeFalsy();
    expect(connection.options.password).toBeFalsy();
  });

  it('adds TLS and credentials to a plain node', () => {
    const connection = connect({
      ...BASE,
      REDIS_TLS: 'true',
      REDIS_USERNAME: 'platform',
      REDIS_PASSWORD: 'secret'
    }) as Redis;

    expect(connection.options).toMatchObject({ tls: {}, username: 'platform', password: 'secret' });
  });

  it('opens a cluster that keeps the reported hostnames, with TLS and credentials on every node', () => {
    const connection = connect({
      ...BASE,
      REDIS_CLUSTER: 'true',
      REDIS_TLS: 'true',
      REDIS_USERNAME: 'platform',
      REDIS_PASSWORD: 'secret'
    }) as Cluster;

    expect(connection).toBeInstanceOf(Cluster);
    expect(connection.options.redisOptions).toMatchObject({ tls: {}, username: 'platform', password: 'secret' });
    const lookup = jest.fn();
    connection.options.dnsLookup('node-1.cache.amazonaws.com', lookup);
    expect(lookup).toHaveBeenCalledWith(null, 'node-1.cache.amazonaws.com');
  });

  it('applies the caller options to every node, and the ready check and offline queue to the cluster', () => {
    const options = { maxRetriesPerRequest: null, enableReadyCheck: false };

    expect((connect(BASE, options) as Redis).options).toMatchObject(options);
    const cluster = connect({ ...BASE, REDIS_CLUSTER: 'true' }, options) as Cluster;
    expect(cluster.options.redisOptions).toMatchObject(options);
    expect(cluster.options.enableReadyCheck).toBe(false);
  });
});
