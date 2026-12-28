import { FailoverRedisNode } from '@credebl/common/testing/failover-redis-node';
import { ProofResponseCodeService } from '../proof-response-code.service';

/**
 * Startup, with the service connected exactly as in production. Commands fail at once while Redis is connecting
 * (enableOfflineQueue: false), so onModuleInit must not resolve before Redis is ready: Nest starts taking NATS
 * requests right after it. On QA, 2026-12-11, a starting task answered 503 in that window.
 */
describe.each([
  ['cluster mode (ElastiCache Serverless)', 'true'],
  ['plain mode', 'false']
])('ProofResponseCodeService startup, %s', (_mode, cluster) => {
  const savedEnv = { ...process.env };
  let node: FailoverRedisNode;
  let service: ProofResponseCodeService;

  const createSession = (): Promise<string> =>
    service.createSession('org-1', 'thread-1', 'https://rp.example.com/return');

  function setTimeoutMs(ms: number): void {
    (service as unknown as { redisReadyTimeoutMs: number }).redisReadyTimeoutMs = ms;
  }

  beforeEach(async () => {
    node = new FailoverRedisNode();
    node.role = 'primary';
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(await node.start());
    process.env.REDIS_CLUSTER = cluster;
    delete process.env.REDIS_TLS;
    delete process.env.REDIS_USERNAME;
    delete process.env.REDIS_PASSWORD;
    service = new ProofResponseCodeService();
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    await node.stop();
    process.env = { ...savedEnv };
  });

  it('serves the first request as soon as onModuleInit resolves', async () => {
    await service.onModuleInit();
    await expect(createSession()).resolves.toEqual(expect.any(String));
  });

  it('waits for a Redis that comes up late', async () => {
    await node.stop();
    let started = false;
    const init = service.onModuleInit().then(() => {
      started = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(started).toBe(false);

    node = new FailoverRedisNode();
    node.role = 'primary';
    await node.start(Number(process.env.REDIS_PORT));
    await init;
    await expect(createSession()).resolves.toEqual(expect.any(String));
  });

  it('fails startup and stops reconnecting when Redis is not ready in time', async () => {
    await node.stop();
    setTimeoutMs(300);
    await expect(service.onModuleInit()).rejects.toThrow('Redis was not ready within 300 ms');

    // Redis comes back, but the failed service must not connect to it any more.
    node = new FailoverRedisNode();
    await node.start(Number(process.env.REDIS_PORT));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(node.connections).toBe(0);
  });
});
