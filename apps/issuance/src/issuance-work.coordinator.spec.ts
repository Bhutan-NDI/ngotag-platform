import { IssuanceWorkCoordinator, positiveIntegerSetting } from './issuance-work.coordinator';
import * as Queue from 'bull';
import { randomUUID } from 'crypto';
import { localRedis } from '../test/local-redis';

const integration = '1' === process.env.RUN_ISSUANCE_REDIS_TESTS ? describe : describe.skip;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('issuance budget configuration', () => {
  afterEach(() => {
    delete process.env.TEST_ISSUANCE_LIMIT;
  });
  it('uses the finite default only when omitted', () => {
    expect(positiveIntegerSetting('TEST_ISSUANCE_LIMIT', 8, 128)).toBe(8);
  });
  it.each(['0', '-1', '1.5', '', 'Infinity', '129', ' 8 ', 'secret-value'])(
    'rejects malformed setting %s without echoing it',
    (value) => {
      process.env.TEST_ISSUANCE_LIMIT = value;
      expect(() => positiveIntegerSetting('TEST_ISSUANCE_LIMIT', 8, 128)).toThrow(
        'TEST_ISSUANCE_LIMIT must be a positive integer no greater than 128'
      );
    }
  );
});

integration('distributed issuance budget with local Redis', () => {
  let queues: Queue.Queue[];
  let workers: IssuanceWorkCoordinator[];
  let prefix: string;
  beforeEach(async () => {
    process.env.ISSUANCE_GLOBAL_CONCURRENCY = '2';
    process.env.ISSUANCE_CAPACITY_WAIT_MS = '1000';
    // A hash-tagged prefix, as BULK_ISSUANCE_PREFIX in production.
    prefix = `{issuance-test-${randomUUID()}}`;
    const redis = localRedis();
    queues = Array.from({ length: 3 }, () => new Queue('bulk-issuance', { redis, prefix }));
    workers = queues.map((queue) => new IssuanceWorkCoordinator(queue));
    await Promise.all(queues.map((queue) => queue.isReady()));
  });
  afterEach(async () => {
    // Only keys belonging to this unique prefix in the guarded disposable fixture.
    const keys = await queues[0].client.keys(`${prefix}:*`);
    if (keys.length) {
      await queues[0].client.del(...keys);
    }
    await Promise.all(queues.map((queue) => queue.close()));
    delete process.env.ISSUANCE_GLOBAL_CONCURRENCY;
    delete process.env.ISSUANCE_CAPACITY_WAIT_MS;
  });

  it('bounds real overlapping work across clients, batches and direct offers', async () => {
    let active = 0;
    let peak = 0;
    const work = async (): Promise<boolean> => {
      active++;
      peak = Math.max(peak, active);
      await sleep(10);
      active--;
      return true;
    };
    const calls = Array.from({ length: 36 }, (_, index) => {
      const worker = workers[index % workers.length];
      return 0 === index % 2
        ? worker.offer(work)
        : worker.bulkRow('org', 'file', String(index), () => worker.offer(work));
    });
    await Promise.all(calls);
    expect(peak).toBe(2);
    expect(active).toBe(0);
    expect(await queues[0].client.exists(queues[0].toKey('offer-capacity-v1'))).toBe(0);
  });

  it('does not release a slot when work remains pending', async () => {
    let finish: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const work = workers[0].offer(() => pending);
    await sleep(30);
    expect(await queues[1].client.hlen(queues[1].toKey('offer-capacity-v1'))).toBe(2);
    finish();
    await work;
  });

  it('releases ordinary failed offers but blocks bulk replay after dispatch', async () => {
    await expect(
      workers[0].offer(async () => {
        throw new Error('synthetic');
      })
    ).rejects.toThrow('synthetic');
    await expect(workers[0].bulkRow('org', 'file', 'row', () => workers[0].offer(async () => false))).resolves.toBe(
      false
    );
    const replay = jest.fn(async () => true);
    await expect(workers[1].bulkRow('org', 'file', 'row', replay)).rejects.toThrow('uncertain outcome');
    expect(replay).not.toHaveBeenCalled();
  });

  it('allows retry after a failure before dispatch and isolates tenants', async () => {
    await expect(
      workers[0].bulkRow('org', 'file', 'row', async () => {
        throw new Error('validation');
      })
    ).rejects.toThrow('validation');
    await expect(workers[1].bulkRow('org', 'file', 'row', async () => true)).resolves.toBe(true);
    await workers[0].bulkRow('org', 'file', 'row', () => workers[0].offer(async () => false));
    await expect(workers[1].bulkRow('different-org', 'file', 'row', async () => true)).resolves.toBe(true);
  });

  it('retains a guard after successful dispatch followed by persistence failure', async () => {
    await expect(
      workers[0].bulkRow('org', 'file', 'row', async () => {
        await workers[0].offer(async () => true);
        throw new Error('persistence');
      })
    ).rejects.toThrow('persistence');
    await expect(workers[1].bulkRow('org', 'file', 'row', async () => true)).rejects.toThrow('reconcile');
  });

  it('fails closed when capacity is occupied and never starts timed-out work', async () => {
    const key = queues[0].toKey('offer-capacity-v1');
    await queues[0].client.hset(key, 'capacity', 2, 'owner-a', 1, 'owner-b', 1);
    process.env.ISSUANCE_CAPACITY_WAIT_MS = '20';
    const worker = new IssuanceWorkCoordinator(queues[0]);
    const work = jest.fn(async () => true);
    await expect(worker.offer(work)).rejects.toThrow('no offer was dispatched');
    expect(work).not.toHaveBeenCalled();
    expect(await queues[0].client.hlen(key)).toBe(3);
    expect(await queues[0].client.ttl(key)).toBe(-1);
  });

  it('does not time out an operation after it has actually started', async () => {
    process.env.ISSUANCE_CAPACITY_WAIT_MS = '20';
    const worker = new IssuanceWorkCoordinator(queues[0]);
    await expect(
      worker.offer(async () => {
        await sleep(80);
        return true;
      })
    ).resolves.toBe(true);
  });

  it('never dispatches queued work after its admission timeout', async () => {
    process.env.ISSUANCE_GLOBAL_CONCURRENCY = '8';
    process.env.ISSUANCE_CAPACITY_WAIT_MS = '50';
    const worker = new IssuanceWorkCoordinator(queues[0]);
    let finish: () => void;
    let started = 0;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const active = Array.from({ length: 8 }, () => {
      return worker.offer(async () => {
        started++;
        await pending;
      });
    });
    for (let i = 0; 8 > started && 100 > i; i++) {
      await sleep(1);
    }
    expect(started).toBe(8);
    const late = jest.fn(async () => true);
    await expect(worker.offer(late)).rejects.toThrow('no offer was dispatched');
    finish();
    await Promise.all(active);
    await sleep(20);
    expect(late).not.toHaveBeenCalled();
  });

  it('rejects inconsistent worker budgets without stealing existing slots', async () => {
    const key = queues[0].toKey('offer-capacity-v1');
    await queues[0].client.hset(key, 'capacity', 2, 'owner-a', 1);
    process.env.ISSUANCE_GLOBAL_CONCURRENCY = '3';
    await expect(new IssuanceWorkCoordinator(queues[1]).offer(async () => true)).rejects.toThrow('inconsistent');
    expect(await queues[0].client.hget(key, 'owner-a')).toBe('1');
  });

  it('rejects explicit retries of uncertain or still-active rows before enqueue', async () => {
    await workers[0].bulkRow('org', 'file', 'row', () => workers[0].offer(async () => false));
    await expect(workers[1].assertRetryable('org', 'file', ['row'])).rejects.toThrow('reconcile');
    await expect(workers[1].assertRetryable('ORG', 'FILE', ['ROW'])).rejects.toThrow('reconcile');
    await expect(workers[1].assertRetryable('org', 'file', ['different-row'])).resolves.toBeUndefined();
  });

  it('does not occupy global permits during row preparation or post-offer persistence', async () => {
    let finish: () => void;
    let prepared = 0;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const jobs = [0, 1].map((index) => {
      return workers[index].bulkRow('org', 'file', String(index), async () => {
        prepared++;
        await gate;
        await workers[index].offer(async () => true);
        return true;
      });
    });
    for (let i = 0; 2 !== prepared && 100 > i; i++) {
      await sleep(2);
    }
    expect(prepared).toBe(2);
    expect(await queues[0].client.hlen(queues[0].toKey('offer-capacity-v1'))).toBe(0);
    await expect(workers[2].offer(async () => true)).resolves.toBe(true);
    finish();
    await Promise.all(jobs);

    let persist: () => void;
    let offered = false;
    const persistence = new Promise<void>((resolve) => {
      persist = resolve;
    });
    const row = workers[0].bulkRow('org', 'file', 'post-offer', async () => {
      await workers[0].offer(async () => true);
      offered = true;
      await persistence;
      return true;
    });
    for (let i = 0; !offered && 100 > i; i++) {
      await sleep(2);
    }
    expect(offered).toBe(true);
    expect(await queues[0].client.hlen(queues[0].toKey('offer-capacity-v1'))).toBe(0);
    await expect(workers[1].assertRetryable('org', 'file', ['post-offer'])).rejects.toThrow('reconcile');
    persist();
    await row;
  });

  it('reclaims expired unactivated reservations but never expires active owners', async () => {
    const key = queues[0].toKey('offer-capacity-v1');
    await queues[0].client.hset(key, 'capacity', 2, 'abandoned', 'r:0', 'active-owner', 'active:0');
    await expect(workers[1].offer(async () => true)).resolves.toBe(true);
    expect(await queues[0].client.hget(key, 'abandoned')).toBeNull();
    expect(await queues[0].client.hget(key, 'active-owner')).toBe('active:0');
  });

  it('fences a stale reservation before allowing remote dispatch', async () => {
    const [{ client }] = queues;
    const original = client.eval.bind(client);
    const spy = jest.spyOn(client, 'eval').mockImplementation(async (...args: Parameters<typeof client.eval>) => {
      const result = await original(...args);
      if (String(args[0]).includes("'r:' .. (ms")) {
        await client.hset(String(args[2]), String(args[4]), 'r:0');
      }
      return result;
    });
    const operation = jest.fn(async () => true);
    try {
      await expect(workers[0].offer(operation)).rejects.toThrow('reservation expired');
      expect(operation).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('retries owner-safe release after transient Redis failures without rerunning the offer', async () => {
    const [{ client }] = queues;
    const original = client.eval.bind(client);
    let failures = 0;
    const spy = jest.spyOn(client, 'eval').mockImplementation(async (...args: Parameters<typeof client.eval>) => {
      if (String(args[0]).startsWith("\nredis.call('HDEL'") && 2 > failures++) {
        throw new Error('transient');
      }
      return original(...args);
    });
    const operation = jest.fn(async () => true);
    try {
      await expect(workers[0].offer(operation)).resolves.toBe(true);
      expect(operation).toHaveBeenCalledTimes(1);
      expect(await client.exists(queues[0].toKey('offer-capacity-v1'))).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects expired requests before preparation and after slow preparation', async () => {
    const prepare = jest.fn(async () => true);
    await expect(workers[0].interactive(Date.now() - 1, prepare)).rejects.toThrow('expired');
    expect(prepare).not.toHaveBeenCalled();
    const dispatch = jest.fn(async () => true);
    await expect(
      workers[0].interactive(Date.now() + 15, async () => {
        await sleep(25);
        return workers[0].offer(dispatch);
      })
    ).rejects.toThrow('no offer was dispatched');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('expires an interactive waiter without cancelling an already dispatched offer', async () => {
    let finish: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started = 0;
    const active = [0, 1].map((index) => {
      return workers[index].interactive(Date.now() + 100, () => {
        return workers[index].offer(async () => {
          started++;
          await gate;
          return true;
        });
      });
    });
    for (let i = 0; 2 > started && 100 > i; i++) {
      await sleep(1);
    }
    expect(started).toBe(2);
    const late = jest.fn(async () => true);
    await expect(workers[2].interactive(Date.now() + 20, () => workers[2].offer(late))).rejects.toThrow(
      'no offer was dispatched'
    );
    await sleep(110);
    expect(await queues[0].client.hlen(queues[0].toKey('offer-capacity-v1'))).toBe(3);
    finish();
    await Promise.all(active);
    expect(late).not.toHaveBeenCalled();
  });

  it('continues an admitted request after execution passes its deadline, without admitting a new request', async () => {
    const later = jest.fn(async () => true);
    await expect(
      workers[0].interactive(Date.now() + 100, async () => {
        await workers[0].offer(async () => {
          await sleep(120);
        });
        return workers[0].offer(later);
      })
    ).resolves.toBe(true);
    expect(later).toHaveBeenCalledTimes(1);
    const separate = jest.fn(async () => true);
    await expect(
      workers[0].interactive(Date.now() + 20, async () => {
        await sleep(30);
        return workers[0].offer(separate);
      })
    ).rejects.toThrow('no offer was dispatched');
    expect(separate).not.toHaveBeenCalled();
  });

  it('still bounds capacity waits for later recipients in an admitted request', async () => {
    process.env.ISSUANCE_CAPACITY_WAIT_MS = '20';
    const worker = new IssuanceWorkCoordinator(queues[0]);
    const later = jest.fn(async () => true);
    await expect(
      worker.interactive(Date.now() + 100, async () => {
        await worker.offer(async () => true);
        await queues[0].client.hset(
          queues[0].toKey('offer-capacity-v1'),
          'capacity',
          2,
          'owner-a',
          'active:1',
          'owner-b',
          'active:1'
        );
        return worker.offer(later);
      })
    ).rejects.toThrow('no offer was dispatched');
    expect(later).not.toHaveBeenCalled();
  });

  it('counts completed rows across replicas only once, not rows that merely started', async () => {
    await expect(workers[0].completedRow('batch', 'row-2', 3)).resolves.toBe(false);
    await expect(workers[1].completedRow('BATCH', 'ROW-2', 3)).resolves.toBe(false);
    await expect(workers[2].completedRow('batch', 'row-1', 3)).resolves.toBe(false);
    await expect(workers[0].completedRow('batch', 'row-3', 3)).resolves.toBe(true);
    await expect(workers[1].completedRow('batch', 'row-3', 3)).resolves.toBe(false);
  });
});
