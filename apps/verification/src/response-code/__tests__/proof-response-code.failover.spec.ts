import { RedisClient } from '@credebl/common/redis-connection';
import { FailoverRedisNode } from '@credebl/common/testing/failover-redis-node';
import { randomUUID } from 'crypto';
import { ProofResponseCodeService } from '../proof-response-code.service';
import { ResponseCodeStatus } from '../response-code.interface';

/**
 * Hosted verification through an ElastiCache failover, with the service connected exactly as in production
 * (onModuleInit, REDIS_* settings, its own connection options), against a node whose connections opened during the
 * failover stay read-only (see FailoverRedisNode). On PROD, 2026-12-17, such a connection failed every write for
 * 23 hours; these tests show the hosted flow writes again by itself once the failover ends.
 */
/** Errors a request may get while the client reconnects: all immediate, none a hang. */
const TRANSIENT = /READONLY|EXECABORT|ready|writeable|Connection is closed/;

describe.each([
  ['cluster mode (ElastiCache Serverless)', 'true'],
  ['plain mode', 'false']
])('hosted verification through a failover, %s', (_mode, cluster) => {
  const savedEnv = { ...process.env };
  let node: FailoverRedisNode;
  let service: ProofResponseCodeService;

  async function connect(): Promise<void> {
    const port = await node.start();
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(port);
    process.env.REDIS_CLUSTER = cluster;
    delete process.env.REDIS_TLS;
    delete process.env.REDIS_USERNAME;
    delete process.env.REDIS_PASSWORD;
    service = new ProofResponseCodeService();
    service.onModuleInit();
    // As in a running service: connected at startup, before the first request.
    const { client } = service as unknown as { client: RedisClient };
    await new Promise<void>((resolve) => client.once('ready', () => resolve()));
  }

  function createHosted(): Promise<string> {
    const ttlSeconds = 600;
    const ttlMs = ttlSeconds * 1000;
    return service.createHostedSession(
      {
        orgId: 'org-1',
        threadId: `thread-${randomUUID()}`,
        outOfBandId: `oob-${randomUUID()}`,
        proofRequestURL: 'https://short.example/abc',
        returnUrl: 'https://rp.example.com/return',
        redirectUri: 'https://rp.example.com/return',
        returnHost: 'rp.example.com',
        expiresAt: new Date(Date.now() + ttlMs).toISOString()
      },
      ttlSeconds,
      randomUUID().replace(/-/g, '')
    );
  }

  /** Retries like the next citizens would, until a hosted session is created or `withinMs` passes. */
  async function createHostedWithin(withinMs: number): Promise<{ hostedId?: string; errors: string[] }> {
    const errors: string[] = [];
    const deadline = Date.now() + withinMs;
    while (Date.now() < deadline) {
      try {
        return { hostedId: await createHosted(), errors };
      } catch (error) {
        errors.push((error as Error).message);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    return { errors };
  }

  /** The rest of the hosted flow on a session: read it, mark it scanned, and a same-device response_code session. */
  async function expectHostedFlowWorks(hostedId: string): Promise<void> {
    const session = await service.getHostedSession(hostedId);
    expect(session?.orgId).toBe('org-1');
    expect(await service.markHostedScannedById(hostedId, 'org-1')).toBe(true);
    expect(await service.isHostedScanned(hostedId)).toBe(true);
    const threadId = `thread-${randomUUID()}`;
    const token = await service.createSession('org-1', threadId, 'https://rp.example.com/return');
    expect((await service.getSession(token))?.status).toBe(ResponseCodeStatus.PENDING);
  }

  beforeEach(() => {
    node = new FailoverRedisNode();
  });

  afterEach(async () => {
    await service?.onModuleDestroy();
    await node.stop();
    process.env = { ...savedEnv };
  });

  it('works end to end on a healthy connection', async () => {
    node.role = 'primary';
    await connect();
    const { hostedId, errors } = await createHostedWithin(1000);
    expect(errors).toEqual([]);
    await expectHostedFlowWorks(hostedId);
  });

  it('creates hosted sessions again by itself once the failover ends, on a connection the failover left read-only', async () => {
    await connect();
    // The failover: this connection now refuses writes, so creating a hosted session fails.
    await expect(createHosted()).rejects.toThrow(TRANSIENT);

    // The failover ends. The next requests succeed within 3 seconds, without a restart.
    node.role = 'primary';
    const started = Date.now();
    const { hostedId, errors } = await createHostedWithin(3000);
    const recoveredMs = Date.now() - started;
    expect(hostedId).toBeDefined();
    errors.forEach((message) => expect(message).toMatch(TRANSIENT));
    // eslint-disable-next-line no-console
    console.log(
      `recovered in ${recoveredMs} ms after ${errors.length} fast errors: ${[...new Set(errors)].join(' | ')}`
    );
    expect(recoveredMs).toBeLessThan(1000);
    await expectHostedFlowWorks(hostedId);
  });

  it('keeps answering reads on a read-only connection, so a read-only check cannot see it', async () => {
    await connect();
    // What the per-minute synthetic check does: a status read of an unknown hosted id. It succeeds.
    await expect(service.getHostedSession('synthetic-check-000000000000000000000000000')).resolves.toBeNull();
    // A real hosted verification needs a write, and that is refused.
    await expect(createHosted()).rejects.toThrow(/READONLY|EXECABORT/);
    expect(node.writesRefused).toBeGreaterThan(0);
  });
});
