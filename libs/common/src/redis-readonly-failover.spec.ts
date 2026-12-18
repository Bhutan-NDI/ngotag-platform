import { RedisClient, createRedisClient, readRedisSettings } from './redis-connection';
import { FailoverRedisNode } from './testing/failover-redis-node';

/** The issuance service's offer-capacity release script, the write that failed on PROD. */
const RELEASE_SCRIPT = 'redis.call("HDEL", KEYS[1], ARGV[1]) return 1';

async function attempt(write: () => Promise<unknown>): Promise<'ok' | string> {
  try {
    await write();
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  }
}

const retryStrategy = (times: number): number => Math.min(times * 200, 2000);

/** The options hosted verification's response_code sessions use (ProofResponseCodeService). */
const hostedVerification = {
  redis: { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy },
  cluster: { enableOfflineQueue: false, clusterRetryStrategy: retryStrategy }
};

describe.each([
  ['issuance and Bull, cluster mode (ElastiCache Serverless)', 'true', {}],
  ['issuance and Bull, plain mode', 'false', {}],
  ['hosted verification, cluster mode (ElastiCache Serverless)', 'true', hostedVerification],
  ['hosted verification, plain mode', 'false', hostedVerification]
])('a connection left on a read-only node by a failover: %s', (_case, cluster, extra) => {
  let node: FailoverRedisNode;
  let client: RedisClient;

  beforeEach(async () => {
    node = new FailoverRedisNode();
    const port = await node.start();
    client = createRedisClient(
      extra,
      readRedisSettings({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(port), REDIS_CLUSTER: cluster })
    );
    // As in a running service: connected at startup, before the first request.
    await new Promise<void>((resolve) => client.once('ready', () => resolve()));
  });

  afterEach(async () => {
    client.disconnect();
    await node.stop();
  });

  /** Writes until one succeeds, or gives up after `withinMs`; returns every outcome in order. */
  async function writeUntilOk(withinMs: number): Promise<string[]> {
    const outcomes: string[] = [];
    const deadline = Date.now() + withinMs;
    const release = (): Promise<unknown> => client.eval(RELEASE_SCRIPT, 1, '{bulk-issuance}:capacity', 'job');
    while (Date.now() < deadline) {
      const outcome = await attempt(release);
      outcomes.push(outcome);
      if ('ok' === outcome) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return outcomes;
  }

  it('writes again by itself once the failover has ended, within 3 seconds and without a restart', async () => {
    // During the failover the client is connected and its writes are refused.
    expect(await attempt(() => client.set('{bulk-issuance}:probe', '1'))).toContain('READONLY');

    // The failover ends: new connections reach the primary.
    node.role = 'primary';
    const outcomes = await writeUntilOk(3000);
    expect(outcomes[outcomes.length - 1]).toBe('ok');
    // Until then, only fast errors: READONLY, or "not ready" while a client without an offline queue reconnects.
    outcomes.slice(0, -1).forEach((outcome) => expect(outcome).toMatch(/READONLY|ready|writeable/));
    expect(await attempt(() => client.set('{bulk-issuance}:probe', '2'))).toBe('ok');
    expect(await client.get('{bulk-issuance}:probe')).toBe('2');
  });

  it('while the failover lasts, fails each write fast and keeps opening new connections', async () => {
    const connectionsBefore = node.connections;
    const started = Date.now();
    const outcomes = await writeUntilOk(1500);
    expect(outcomes).not.toContain('ok');
    outcomes.forEach((outcome) => expect(outcome).toMatch(/READONLY|ready|writeable/));
    // Each write returned at once (no write waited out the failover).
    expect(Date.now() - started).toBeLessThan(2500);
    expect(node.connections).toBeGreaterThan(connectionsBefore + 1);

    node.role = 'primary';
    const after = await writeUntilOk(3000);
    expect(after[after.length - 1]).toBe('ok');
  });
});
