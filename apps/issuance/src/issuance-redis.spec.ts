import * as Queue from 'bull';
import Redis, { Cluster } from 'ioredis';
import { BULK_ISSUANCE_PREFIX, BullClientType, IssuanceRedis } from './issuance-redis';
import { RedisConnection } from '@credebl/redis-connection';

// No Redis server is needed: every connection points at a closed local port and is closed again before it matters.
const ENV_KEYS = ['REDIS_HOST', 'REDIS_PORT', 'REDIS_CLUSTER'] as const;

describe.each([
  ['a plain node', 'false', Redis],
  ['a cluster', 'true', Cluster]
])('issuance Redis on %s', (_mode, cluster, expected) => {
  const saved = ENV_KEYS.map((key) => process.env[key]);
  let redis: IssuanceRedis;
  let queue: Queue.Queue;

  beforeEach(() => {
    Object.assign(process.env, { REDIS_HOST: '127.0.0.1', REDIS_PORT: '1', REDIS_CLUSTER: cluster });
    redis = new IssuanceRedis();
    queue = new Queue('bulk-issuance', {
      prefix: BULK_ISSUANCE_PREFIX,
      createClient: (type: BullClientType): RedisConnection => redis.forBull(type)
    });
    queue.on('error', () => undefined);
  });

  afterEach(async () => {
    await redis.onApplicationShutdown();
    await queue.close(true).catch(() => undefined);
    ENV_KEYS.forEach((key, i) => (undefined === saved[i] ? delete process.env[key] : (process.env[key] = saved[i])));
  });

  it('gives Bull connections it accepts, sharing one with the file cache', () => {
    // Bull checks a subscriber and blocking connection's settings when it first reads them, and throws if they are wrong.
    const { client, eclient, bclient } = queue as Queue.Queue & { eclient: unknown; bclient: unknown };

    expect(client).toBeInstanceOf(expected);
    expect(client).toBe(redis.fileCache.client);
    expect(eclient).not.toBe(client);
    expect(bclient).not.toBe(client);
    expect(bclient).not.toBe(eclient);
  });

  it('keeps every queue key in one cluster slot', () => {
    expect(queue.toKey('offer-capacity-v1')).toBe('{bulk-issuance}:bulk-issuance:offer-capacity-v1');
  });
});
