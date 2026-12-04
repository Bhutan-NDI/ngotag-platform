// Runs against a real Redis only when REDIS_TEST_HOST is set (e.g. REDIS_TEST_HOST=localhost). Uses database 0, the
// only one a cluster or ElastiCache Serverless has, and deletes only the keys it creates (each test uses new random
// ids). REDIS_TEST_CLUSTER, REDIS_TEST_TLS, REDIS_TEST_USERNAME and REDIS_TEST_PASSWORD work like the REDIS_* settings,
// so the same tests run against a cluster: REDIS_TEST_HOST=localhost REDIS_TEST_PORT=7000 REDIS_TEST_CLUSTER=true
import { RedisClient, createRedisClient, readRedisSettings } from '@credebl/common/redis-connection';
import { Cluster } from 'ioredis';
import { randomUUID } from 'crypto';
import {
  DEFAULT_RESULT_TTL_SECONDS,
  ProofResponseCodeService,
  VERIFICATION_KEY_PREFIX
} from '../proof-response-code.service';
import { ResponseCodeStatus } from '../response-code.interface';

const describeWithRedis = process.env.REDIS_TEST_HOST ? describe : describe.skip;
const COMPLETED = { state: 'done', presentationId: 'pres-1' };
const FAILED = { state: 'abandoned' };

describeWithRedis('ProofResponseCodeService against Redis', () => {
  let client: RedisClient;
  let settings: ReturnType<typeof readRedisSettings>;
  let service: ProofResponseCodeService;
  const createdKeys: string[] = [];

  const tokenKey = (token: string): string => `verification:{rc}:response-code:${token}`;
  const indexKey = (threadId: string): string => `verification:{rc}:idx:thread:${threadId}`;
  const hostedKeys = (hostedId: string, threadId: string, outOfBandId: string, scanToken: string): string[] => [
    `${VERIFICATION_KEY_PREFIX}hosted:${hostedId}`,
    `${VERIFICATION_KEY_PREFIX}idx:hosted-thread:${threadId}`,
    `${VERIFICATION_KEY_PREFIX}idx:hosted-oob:${outOfBandId}`,
    `${VERIFICATION_KEY_PREFIX}hosted-scan:${scanToken}`,
    `${VERIFICATION_KEY_PREFIX}hosted-scanned:${hostedId}`,
    `${VERIFICATION_KEY_PREFIX}rate:hosted:${hostedId}`
  ];

  async function newHostedSession(
    ttlSeconds = 600
  ): Promise<{ hostedId: string; threadId: string; outOfBandId: string; scanToken: string }> {
    const threadId = `test-${randomUUID()}`;
    const outOfBandId = `oob-${randomUUID()}`;
    const scanToken = randomUUID().replace(/-/g, '');
    const ttlMs = ttlSeconds * 1000;
    const hostedId = await service.createHostedSession(
      {
        orgId: 'org-1',
        threadId,
        outOfBandId,
        proofRequestURL: 'https://short.example/abc',
        returnUrl: 'https://rp.example.com/return',
        redirectUri: 'https://rp.example.com/return',
        returnHost: 'rp.example.com',
        expiresAt: new Date(Date.now() + ttlMs).toISOString()
      },
      ttlSeconds,
      scanToken
    );
    createdKeys.push(...hostedKeys(hostedId, threadId, outOfBandId, scanToken));
    return { hostedId, threadId, outOfBandId, scanToken };
  }

  async function newSession(): Promise<{ token: string; threadId: string }> {
    const threadId = `test-${randomUUID()}`;
    const token = await service.createSession('org-1', threadId, 'https://rp.example.com/return');
    createdKeys.push(tokenKey(token), indexKey(threadId));
    return { token, threadId };
  }

  /** Runs `hook` right before the next write (SET ... EX / EVAL) that targets `key`. */
  function beforeNextWriteTo(key: string, hook: () => Promise<void>): void {
    const target = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const method of ['set', 'eval']) {
      const original = target[method].bind(client);
      target[method] = async (...args: unknown[]): Promise<unknown> => {
        if (args.includes(key)) {
          delete target.set;
          delete target.eval;
          await hook();
        }
        return original(...args);
      };
    }
  }

  beforeAll(async () => {
    settings = readRedisSettings({
      REDIS_HOST: process.env.REDIS_TEST_HOST,
      REDIS_PORT: process.env.REDIS_TEST_PORT,
      REDIS_CLUSTER: process.env.REDIS_TEST_CLUSTER,
      REDIS_TLS: process.env.REDIS_TEST_TLS,
      REDIS_USERNAME: process.env.REDIS_TEST_USERNAME,
      REDIS_PASSWORD: process.env.REDIS_TEST_PASSWORD
    });
    client = createRedisClient(
      {
        redis: { enableOfflineQueue: false, maxRetriesPerRequest: 1, lazyConnect: true },
        cluster: { enableOfflineQueue: false, lazyConnect: true }
      },
      settings
    );
    await client.connect();
  });

  beforeEach(() => {
    service = new ProofResponseCodeService();
    (service as unknown as { client: RedisClient }).client = client;
  });

  afterAll(async () => {
    if (createdKeys.length) {
      await client.del(...createdKeys);
    }
    await client.quit();
  });

  it('creates the session and thread index together with the pending TTL', async () => {
    const { token, threadId } = await newSession();

    expect(await client.get(indexKey(threadId))).toBe(token);
    expect(await client.ttl(tokenKey(token))).toBeGreaterThan(DEFAULT_RESULT_TTL_SECONDS);
    expect(await client.ttl(indexKey(threadId))).toBeGreaterThan(DEFAULT_RESULT_TTL_SECONDS);
  });

  it('never resurrects a session consumed while a concurrent terminal webhook is in flight', async () => {
    const { token, threadId } = await newSession();

    // Webhook A has read the pending session; before it writes, webhook B completes it and the
    // browser consumes the result.
    beforeNextWriteTo(tokenKey(token), async () => {
      await service.markTerminalByThreadId(threadId, ResponseCodeStatus.COMPLETED, COMPLETED);
      expect(await service.consume(token, threadId)).toBe(true);
    });
    await service.markTerminalByThreadId(threadId, ResponseCodeStatus.FAILED, FAILED);

    expect(await service.getSession(token)).toBeNull();
    expect(await client.exists(indexKey(threadId))).toBe(0);
    expect(await service.consume(token, threadId)).toBe(false);
  });

  it('does not overwrite or re-extend an already terminal result', async () => {
    const { token, threadId } = await newSession();
    await service.markTerminalByThreadId(threadId, ResponseCodeStatus.COMPLETED, COMPLETED);
    await client.pexpire(tokenKey(token), 5_000);

    await service.markTerminalByThreadId(threadId, ResponseCodeStatus.FAILED, FAILED);

    expect(await service.getSession(token)).toMatchObject({ status: ResponseCodeStatus.COMPLETED, result: COMPLETED });
    expect(await client.pttl(tokenKey(token))).toBeLessThanOrEqual(5_000);
  });

  it('lets exactly one of several concurrent readers consume a terminal result', async () => {
    const { token, threadId } = await newSession();
    await service.markTerminalByThreadId(threadId, ResponseCodeStatus.COMPLETED, COMPLETED);

    const outcomes = await Promise.all([1, 2, 3, 4, 5].map(() => service.consume(token, threadId)));

    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  it('shares state across replicas: a webhook on one instance is visible to a read on another', async () => {
    const replicaClient = client.duplicate();
    await replicaClient.connect();
    try {
      const replica = new ProofResponseCodeService();
      (replica as unknown as { client: RedisClient }).client = replicaClient;
      const { token, threadId } = await newSession();

      await replica.markTerminalByThreadId(threadId, ResponseCodeStatus.COMPLETED, COMPLETED);

      expect(await service.getSession(token)).toMatchObject({
        status: ResponseCodeStatus.COMPLETED,
        result: COMPLETED
      });
      expect(await replica.consume(token, threadId)).toBe(true);
      expect(await service.consume(token, threadId)).toBe(false);
    } finally {
      await replicaClient.quit();
    }
  });

  it('fails while disconnected and serves the same state after reconnecting', async () => {
    const { token } = await newSession();
    // A cluster client's node connections end a little after the client itself does. Reconnecting before they have
    // ended lets their late `end` events drop the new connections to the same nodes (ioredis), so wait for them.
    const nodeConnections = client instanceof Cluster ? client.nodes('all') : [];

    client.disconnect();
    await expect(service.getSession(token)).rejects.toThrow();
    await expect(
      service.createSession('org-1', `test-${randomUUID()}`, 'https://rp.example.com/return')
    ).rejects.toThrow();

    if ('end' !== client.status) {
      await new Promise((resolve) => client.once('end', resolve));
    }
    await Promise.all(
      nodeConnections.map((node) =>
        'end' === node.status ? undefined : new Promise((resolve) => node.once('end', resolve))
      )
    );
    await client.connect();
    expect(await service.getSession(token)).toMatchObject({ status: ResponseCodeStatus.PENDING });
    await expect(newSession()).resolves.toBeDefined();
  });

  it('runs every hosted-page flow: create, scan link, scanned flag, outcome and status-read limit', async () => {
    const { hostedId, threadId, outOfBandId, scanToken } = await newHostedSession();

    expect(await service.resolveHostedScan(scanToken)).toBe(hostedId);
    expect(await service.markHostedScanned(outOfBandId, 'org-1')).toBe(true);
    expect(await service.isHostedScanned(hostedId)).toBe(true);
    await service.recordHostedOutcome(threadId, ResponseCodeStatus.COMPLETED);
    expect(await service.getHostedSession(hostedId)).toMatchObject({ outcome: ResponseCodeStatus.COMPLETED });
    expect(await service.countHostedStatusRead(hostedId)).toBe(1);
    expect(await service.countHostedStatusRead(hostedId)).toBe(2);
  });

  it('lets the sessions expire', async () => {
    const { token, threadId } = await newSession();
    const { hostedId, scanToken } = await newHostedSession(1);
    await client.pexpire(tokenKey(token), 100);
    await client.pexpire(indexKey(threadId), 100);

    await new Promise((resolve) => setTimeout(resolve, 1_300));

    expect(await service.getSession(token)).toBeNull();
    expect(await service.responseCodeRemainingMs(token)).toBe(0);
    await service.markTerminalByThreadId(threadId, ResponseCodeStatus.COMPLETED, COMPLETED);
    expect(await client.exists(tokenKey(token))).toBe(0);
    expect(await service.getHostedSession(hostedId)).toBeNull();
    expect(await service.resolveHostedScan(scanToken)).toBeNull();
  });

  it('in cluster mode, keeps every key in the one slot of the {rc} hash tag', async () => {
    if (!settings.cluster) {
      return;
    }
    const { token, threadId } = await newSession();
    const { hostedId, outOfBandId, scanToken } = await newHostedSession();
    const keys = [tokenKey(token), indexKey(threadId), ...hostedKeys(hostedId, threadId, outOfBandId, scanToken)];
    const slots = await Promise.all(keys.map((key) => client.call('CLUSTER', 'KEYSLOT', key)));
    expect(new Set(slots).size).toBe(1);
    expect(slots[0]).toBe(await client.call('CLUSTER', 'KEYSLOT', '{rc}'));
  });
});
