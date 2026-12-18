import Redis from 'ioredis';
import {
  clusterOptions,
  createRedisClient,
  readRedisSettings,
  reconnectOnReadOnly,
  redisConnectionOptions
} from './redis-connection';

jest.mock('ioredis', () => {
  const RedisMock = jest.fn();
  const ClusterMock = jest.fn();
  Object.assign(RedisMock, { Cluster: ClusterMock });
  return { __esModule: true, default: RedisMock, Cluster: ClusterMock };
});

const RedisMock = Redis as unknown as jest.Mock;
const ClusterMock = (Redis as unknown as { Cluster: jest.Mock }).Cluster;

// The options the verification service passes today, beside host, port and password.
const verificationExtras = {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  retryStrategy: (times: number): number => Math.min(times * 200, 2000)
};

beforeEach(() => {
  RedisMock.mockClear();
  ClusterMock.mockClear();
});

describe('readRedisSettings', () => {
  it('reads nothing new when only the current settings are set', () => {
    expect(readRedisSettings({ REDIS_HOST: 'redis.local', REDIS_PORT: '6380', REDIS_PASSWORD: 'pw' })).toEqual({
      host: 'redis.local',
      port: 6380,
      cluster: false,
      tls: false,
      username: undefined,
      password: 'pw'
    });
  });

  it('treats unset and blank as not set, and defaults the port to 6379', () => {
    const settings = readRedisSettings({ REDIS_CLUSTER: '', REDIS_TLS: '  ', REDIS_USERNAME: '', REDIS_PASSWORD: '' });
    expect(settings).toEqual({
      host: undefined,
      port: 6379,
      cluster: false,
      tls: false,
      username: undefined,
      password: undefined
    });
  });

  it('accepts true and false in any case', () => {
    const settings = readRedisSettings({ REDIS_HOST: 'h', REDIS_CLUSTER: 'TRUE', REDIS_TLS: 'True' });
    expect(settings.cluster).toBe(true);
    expect(settings.tls).toBe(true);
    expect(readRedisSettings({ REDIS_HOST: 'h', REDIS_TLS: 'false' }).tls).toBe(false);
  });

  it('refuses a flag that is neither true nor false', () => {
    expect(() => readRedisSettings({ REDIS_TLS: 'yes' })).toThrow('REDIS_TLS must be "true" or "false", got: "yes"');
    expect(() => readRedisSettings({ REDIS_CLUSTER: '1' })).toThrow('REDIS_CLUSTER');
  });

  it('refuses a port that is not a port number', () => {
    expect(() => readRedisSettings({ REDIS_PORT: 'abc' })).toThrow('REDIS_PORT must be a port number');
    expect(() => readRedisSettings({ REDIS_PORT: '0' })).toThrow('REDIS_PORT');
    expect(() => readRedisSettings({ REDIS_PORT: '70000' })).toThrow('REDIS_PORT');
  });
});

describe('redisConnectionOptions', () => {
  it('with the new settings unset, is the plain host, port and password connection used today', () => {
    const settings = readRedisSettings({ REDIS_HOST: 'redis.local', REDIS_PORT: '6379', REDIS_PASSWORD: 'pw' });
    expect(redisConnectionOptions(settings)).toEqual({
      host: 'redis.local',
      port: 6379,
      password: 'pw',
      reconnectOnError: reconnectOnReadOnly
    });
  });

  it('adds no keys for settings that are unset', () => {
    const options = redisConnectionOptions(readRedisSettings({ REDIS_HOST: 'redis.local' }));
    expect(Object.keys(options).sort()).toEqual(['host', 'port', 'reconnectOnError']);
  });

  it('leaves the host out when REDIS_HOST is unset, so ioredis uses localhost as today', () => {
    expect(redisConnectionOptions(readRedisSettings({}))).toEqual({
      port: 6379,
      reconnectOnError: reconnectOnReadOnly
    });
  });

  it('adds the username and TLS when set', () => {
    const settings = readRedisSettings({
      REDIS_HOST: 'h',
      REDIS_TLS: 'true',
      REDIS_USERNAME: 'verification',
      REDIS_PASSWORD: 'pw'
    });
    expect(redisConnectionOptions(settings)).toEqual({
      host: 'h',
      port: 6379,
      username: 'verification',
      password: 'pw',
      tls: {},
      reconnectOnError: reconnectOnReadOnly
    });
  });

  it('adds the options the caller passes', () => {
    const options = redisConnectionOptions(readRedisSettings({ REDIS_HOST: 'h' }), { keyPrefix: 'x:' });
    expect(options).toEqual({ host: 'h', port: 6379, keyPrefix: 'x:', reconnectOnError: reconnectOnReadOnly });
  });
});

describe('reconnectOnReadOnly', () => {
  it('reconnects and fails the command on a READONLY reply, as after an ElastiCache failover', () => {
    expect(reconnectOnReadOnly(new Error('READONLY You cannot write against a read only replica.'))).toBe(1);
  });

  it('leaves every other error to ioredis', () => {
    expect(reconnectOnReadOnly(new Error('MOVED 3999 127.0.0.1:6381'))).toBe(false);
    expect(reconnectOnReadOnly(new Error('ERR unknown command'))).toBe(false);
    expect(reconnectOnReadOnly(new Error('LOADING Redis is loading the dataset in memory'))).toBe(false);
    expect(reconnectOnReadOnly(new Error(''))).toBe(false);
  });

  it('is on every connection, in plain and cluster mode, unless the caller passes its own', () => {
    const settings = readRedisSettings({ REDIS_HOST: 'h', REDIS_CLUSTER: 'true' });
    expect(redisConnectionOptions(settings).reconnectOnError).toBe(reconnectOnReadOnly);
    expect(clusterOptions(settings).redisOptions.reconnectOnError).toBe(reconnectOnReadOnly);
    const own = (): boolean => false;
    expect(redisConnectionOptions(settings, { reconnectOnError: own }).reconnectOnError).toBe(own);
  });
});

describe('clusterOptions', () => {
  const serverless = readRedisSettings({
    REDIS_HOST: 'cache.serverless.apse1.cache.amazonaws.com',
    REDIS_CLUSTER: 'true',
    REDIS_TLS: 'true',
    REDIS_USERNAME: 'platform',
    REDIS_PASSWORD: 'pw'
  });

  it('gives every node the credentials and TLS, but not the seed host and port', () => {
    const options = clusterOptions(serverless, { redis: { maxRetriesPerRequest: 1 } });
    expect(options.redisOptions).toEqual({
      username: 'platform',
      password: 'pw',
      tls: {},
      maxRetriesPerRequest: 1,
      reconnectOnError: reconnectOnReadOnly
    });
  });

  it('with TLS, passes hostnames through unresolved so the certificate check works', () => {
    const { dnsLookup } = clusterOptions(serverless);
    expect(dnsLookup).toBeDefined();
    const callback = jest.fn();
    dnsLookup('cache.serverless.apse1.cache.amazonaws.com', callback);
    expect(callback).toHaveBeenCalledWith(null, 'cache.serverless.apse1.cache.amazonaws.com');
  });

  it('without TLS, leaves the DNS lookup to ioredis', () => {
    const plainCluster = readRedisSettings({ REDIS_HOST: 'h', REDIS_CLUSTER: 'true' });
    expect(clusterOptions(plainCluster).dnsLookup).toBeUndefined();
  });

  it('keeps the cluster-only options', () => {
    expect(clusterOptions(serverless, { cluster: { scaleReads: 'slave' } }).scaleReads).toBe('slave');
  });
});

describe('createRedisClient', () => {
  it('opens the same single connection as today when the new settings are unset', () => {
    const settings = readRedisSettings({ REDIS_HOST: 'redis.local', REDIS_PORT: '6379', REDIS_PASSWORD: 'pw' });
    createRedisClient({ redis: verificationExtras }, settings);
    expect(ClusterMock).not.toHaveBeenCalled();
    expect(RedisMock).toHaveBeenCalledWith({
      host: 'redis.local',
      port: 6379,
      password: 'pw',
      reconnectOnError: reconnectOnReadOnly,
      ...verificationExtras
    });
  });

  it('ignores cluster-only options in plain mode', () => {
    createRedisClient({ cluster: { scaleReads: 'slave' } }, readRedisSettings({ REDIS_HOST: 'h' }));
    expect(RedisMock).toHaveBeenCalledWith({ host: 'h', port: 6379, reconnectOnError: reconnectOnReadOnly });
  });

  it('opens a cluster client seeded with the configured endpoint when REDIS_CLUSTER is true', () => {
    const settings = readRedisSettings({ REDIS_HOST: 'cfg.cache', REDIS_PORT: '6379', REDIS_CLUSTER: 'true' });
    createRedisClient({ redis: verificationExtras }, settings);
    expect(RedisMock).not.toHaveBeenCalled();
    expect(ClusterMock).toHaveBeenCalledWith([{ host: 'cfg.cache', port: 6379 }], {
      redisOptions: { reconnectOnError: reconnectOnReadOnly, ...verificationExtras }
    });
  });

  it('refuses cluster mode without a host to seed it', () => {
    expect(() => createRedisClient({}, readRedisSettings({ REDIS_CLUSTER: 'true' }))).toThrow(
      'REDIS_HOST must be set when REDIS_CLUSTER is true'
    );
    expect(ClusterMock).not.toHaveBeenCalled();
  });

  it('reads the environment when no settings are given', () => {
    const saved = { ...process.env };
    try {
      process.env.REDIS_HOST = 'from-env';
      process.env.REDIS_PORT = '6390';
      delete process.env.REDIS_CLUSTER;
      delete process.env.REDIS_TLS;
      delete process.env.REDIS_USERNAME;
      delete process.env.REDIS_PASSWORD;
      createRedisClient();
      expect(RedisMock).toHaveBeenCalledWith({ host: 'from-env', port: 6390, reconnectOnError: reconnectOnReadOnly });
    } finally {
      process.env = saved;
    }
  });
});
