import {
  ENDINGS_PER_RUN,
  TRUST_REGISTRY_RETRY_INTERVAL_NAME,
  TrustRegistryRetryScheduler,
  retryIntervalMs
} from '../trust-registry-retry.scheduler';

interface Harness {
  scheduler: TrustRegistryRetryScheduler;
  registry: { addInterval: jest.Mock; deleteInterval: jest.Mock };
  sync: { outstandingEndings: jest.Mock; end: jest.Mock };
  logs: string[];
}

function setUp(
  outstandingEndings: jest.Mock = jest.fn(async () => []),
  end: jest.Mock = jest.fn(async () => ({ outcome: 'ENDED' }))
): Harness {
  const logs: string[] = [];
  const registry = {
    addInterval: jest.fn((_name: string, handle: NodeJS.Timeout) => clearInterval(handle)),
    deleteInterval: jest.fn()
  };
  const sync = { outstandingEndings, end };
  const logger = { log: jest.fn((m: string) => logs.push(m)), error: jest.fn((m: string) => logs.push(m)) };
  const scheduler = new TrustRegistryRetryScheduler(registry as never, sync as never, logger as never);
  return { scheduler, registry, sync, logs };
}

describe('TrustRegistryRetryScheduler', () => {
  const previous = process.env.TRUST_REGISTRY_RETRY_ENABLED;
  afterEach(() => {
    if (undefined === previous) {
      delete process.env.TRUST_REGISTRY_RETRY_ENABLED;
    } else {
      process.env.TRUST_REGISTRY_RETRY_ENABLED = previous;
    }
  });

  it('registers the job when the service starts, and removes it when the service stops', () => {
    delete process.env.TRUST_REGISTRY_RETRY_ENABLED;
    const { scheduler, registry } = setUp();

    scheduler.onModuleInit();
    scheduler.onModuleDestroy();

    expect(registry.addInterval).toHaveBeenCalledWith(TRUST_REGISTRY_RETRY_INTERVAL_NAME, expect.anything());
    expect(registry.deleteInterval).toHaveBeenCalledWith(TRUST_REGISTRY_RETRY_INTERVAL_NAME);
  });

  it.each(['false', ' FALSE '])('does not register the job when TRUST_REGISTRY_RETRY_ENABLED=%p', (value) => {
    process.env.TRUST_REGISTRY_RETRY_ENABLED = value;
    const { scheduler, registry, logs } = setUp();
    registry.deleteInterval.mockImplementation(() => {
      throw new Error('No Interval was found with the given name');
    });

    scheduler.onModuleInit();
    expect(() => scheduler.onModuleDestroy()).not.toThrow();

    expect(registry.addInterval).not.toHaveBeenCalled();
    expect(logs).toEqual(['[trust-registry-retry] disabled by TRUST_REGISTRY_RETRY_ENABLED']);
  });

  it('attempts each outstanding ending once, as the service, and logs the count of each outcome', async () => {
    const { scheduler, sync, logs } = setUp(
      jest.fn(async () => ['l1', 'l2', 'l3', 'l4']),
      jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'ENDED' })
        .mockResolvedValueOnce({ outcome: 'RETRY', reason: 'unreachable' })
        .mockResolvedValueOnce({ outcome: 'ENDED' })
        .mockResolvedValueOnce({ outcome: 'HELD', reason: 'refused' })
    );

    await scheduler.tick();

    expect(sync.outstandingEndings).toHaveBeenCalledWith(ENDINGS_PER_RUN);
    expect(sync.end.mock.calls).toEqual([['l1'], ['l2'], ['l3'], ['l4']]);
    expect(logs).toEqual(['[trust-registry-retry] 4 ending(s) attempted: ENDED=2 RETRY=1 HELD=1']);
  });

  it('logs nothing when no ending is outstanding', async () => {
    const { scheduler, sync, logs } = setUp();

    await scheduler.tick();

    expect(sync.end).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });

  it('goes on to the next listing when one fails, and logs only the failure code', async () => {
    const failure = Object.assign(new Error('could not reach db for did:ethr:sepolia:0xabc'), { code: 'P1001' });
    const { scheduler, sync, logs } = setUp(
      jest.fn(async () => ['l1', 'l2']),
      jest.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce({ outcome: 'ENDED' })
    );

    await expect(scheduler.tick()).resolves.toBeUndefined();

    expect(sync.end).toHaveBeenCalledTimes(2);
    expect(logs).toEqual([
      '[trust-registry-retry] ending of listing l1 failed: P1001',
      '[trust-registry-retry] 2 ending(s) attempted: FAILED=1 ENDED=1'
    ]);
  });

  it('never throws when the outstanding endings cannot be read, and runs again next time', async () => {
    const failure = Object.assign(new Error('timeout'), { name: 'PrismaClientInitializationError' });
    const { scheduler, sync, logs } = setUp(jest.fn().mockRejectedValueOnce(failure).mockResolvedValue([]));

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(logs).toEqual(['[trust-registry-retry] run failed: PrismaClientInitializationError']);

    await scheduler.tick();
    expect(sync.outstandingEndings).toHaveBeenCalledTimes(2);
  });

  it('skips a run while the previous one is still going', async () => {
    let finish: (ids: string[]) => void = () => undefined;
    const { scheduler, sync } = setUp(
      jest.fn(async () => []).mockImplementationOnce(() => new Promise<string[]>((resolve) => (finish = resolve)))
    );

    const first = scheduler.tick();
    await scheduler.tick();
    finish([]);
    await first;
    await scheduler.tick();

    expect(sync.outstandingEndings).toHaveBeenCalledTimes(2);
  });

  it.each([
    [undefined, 5 * 60 * 1000],
    ['', 5 * 60 * 1000],
    ['abc', 5 * 60 * 1000],
    ['-5', 5 * 60 * 1000],
    ['0', 5 * 60 * 1000],
    ['1000', 60 * 1000],
    ['90000.7', 90000],
    ['3600000', 3600000]
  ])('reads the interval %p as %p ms', (value, expected) => {
    expect(retryIntervalMs({ TRUST_REGISTRY_RETRY_INTERVAL_MS: value })).toBe(expected);
  });
});
