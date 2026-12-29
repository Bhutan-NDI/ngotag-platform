import {
  ACTIVATION_RETRY_INTERVAL_NAME,
  ActivationRetryScheduler,
  CANDIDATES_PER_RUN,
  SUBMITS_PER_RUN,
  activationRetryIntervalMs,
  retryDelayMs
} from '../activation-retry.scheduler';
import { ActivationRetryCandidate } from '../activation-retry-candidates.repository';

const NOW = Date.parse('2026-12-29T06:00:00Z');
const MINUTE = 60 * 1000;

const minutes = (count: number): number => count * MINUTE;

const candidate = (designationId: string, minutesAgo: number, retries = 1): ActivationRetryCandidate => ({
  designationId,
  submittedBy: `user-of-${designationId}`,
  lastRetryAt: new Date(NOW - minutes(minutesAgo)),
  retries
});

interface Harness {
  scheduler: ActivationRetryScheduler;
  registry: { addInterval: jest.Mock; deleteInterval: jest.Mock };
  candidates: { list: jest.Mock; get: jest.Mock };
  activation: { submit: jest.Mock };
  logs: string[];
  at: (time: number) => void;
}

/** `get` answers from the rows `list` last gave, unless a test replaces it. */
function setUp(
  list: jest.Mock = jest.fn(async () => []),
  submit: jest.Mock = jest.fn(async () => ({ outcome: 'ACTIVATED' }))
): Harness {
  const logs: string[] = [];
  const registry = {
    addInterval: jest.fn((_name: string, handle: NodeJS.Timeout) => clearInterval(handle)),
    deleteInterval: jest.fn()
  };
  let lastRows: ActivationRetryCandidate[] = [];
  const candidates = {
    list: jest.fn(async (limit: number) => {
      lastRows = await list(limit);
      return lastRows;
    }),
    get: jest.fn(async (id: string) => lastRows.find((row) => row.designationId === id) ?? null)
  };
  const activation = { submit };
  const logger = { log: jest.fn((m: string) => logs.push(m)), error: jest.fn((m: string) => logs.push(m)) };
  const scheduler = new ActivationRetryScheduler(
    registry as never,
    candidates as never,
    activation as never,
    logger as never
  );
  let now = NOW;
  (scheduler as unknown as { clock: () => number }).clock = (): number => now;
  return {
    scheduler,
    registry,
    candidates,
    activation,
    logs,
    at: (time: number): void => {
      now = time;
    }
  };
}

describe('ActivationRetryScheduler', () => {
  const previous = process.env.DESIGNATION_ACTIVATION_RETRY_ENABLED;
  afterEach(() => {
    if (undefined === previous) {
      delete process.env.DESIGNATION_ACTIVATION_RETRY_ENABLED;
    } else {
      process.env.DESIGNATION_ACTIVATION_RETRY_ENABLED = previous;
    }
  });

  it('registers the job when the service starts, and removes it when the service stops', () => {
    delete process.env.DESIGNATION_ACTIVATION_RETRY_ENABLED;
    const { scheduler, registry } = setUp();

    scheduler.onModuleInit();
    scheduler.onModuleDestroy();

    expect(registry.addInterval).toHaveBeenCalledWith(ACTIVATION_RETRY_INTERVAL_NAME, expect.anything());
    expect(registry.deleteInterval).toHaveBeenCalledWith(ACTIVATION_RETRY_INTERVAL_NAME);
  });

  it.each(['false', ' FALSE '])('does not register the job when DESIGNATION_ACTIVATION_RETRY_ENABLED=%p', (value) => {
    process.env.DESIGNATION_ACTIVATION_RETRY_ENABLED = value;
    const { scheduler, registry, logs } = setUp();
    registry.deleteInterval.mockImplementation(() => {
      throw new Error('No Interval was found with the given name');
    });

    scheduler.onModuleInit();
    expect(() => scheduler.onModuleDestroy()).not.toThrow();

    expect(registry.addInterval).not.toHaveBeenCalled();
    expect(logs).toEqual(['[activation-retry] disabled by DESIGNATION_ACTIVATION_RETRY_ENABLED']);
  });

  it('submits each due designation again in the name of whoever made the stopped submission, and logs only outcome and step', async () => {
    const { scheduler, candidates, activation, logs } = setUp(
      jest.fn(async () => [candidate('d1', 6), candidate('d2', 5)]),
      jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'ACTIVATED', designation: {} })
        .mockResolvedValueOnce({ outcome: 'RETRY', step: 'LISTING', reason: 'mail for officer@agency.bt' })
    );

    await scheduler.tick();

    expect(candidates.list).toHaveBeenCalledWith(CANDIDATES_PER_RUN);
    expect(activation.submit.mock.calls).toEqual([
      ['d1', 'user-of-d1', 'ACTIVATION_RETRY_JOB'],
      ['d2', 'user-of-d2', 'ACTIVATION_RETRY_JOB']
    ]);
    expect(logs).toEqual([
      '[activation-retry] designation d1 submitted again: ACTIVATED',
      '[activation-retry] designation d2 submitted again: RETRY at LISTING'
    ]);
  });

  it('waits longer after each stopped submission in a row', async () => {
    const { scheduler, activation } = setUp(
      jest.fn(async () => [
        candidate('first-not-yet', 4, 1),
        candidate('first-due', 5, 1),
        candidate('third-not-yet', 19, 3),
        candidate('third-due', 20, 3),
        candidate('tenth-not-yet', 59, 10),
        candidate('tenth-due', 60, 10)
      ])
    );

    await scheduler.tick();

    expect(activation.submit.mock.calls.map(([id]) => id)).toEqual(['first-due', 'third-due', 'tenth-due']);
  });

  it.each([
    [1, 5],
    [2, 10],
    [3, 20],
    [4, 40],
    [5, 60],
    [40, 60]
  ])('waits after %p stopped submission(s) in a row %p minutes', (retries, delay) => {
    expect(retryDelayMs(retries)).toBe(minutes(delay));
  });

  it('submits at most SUBMITS_PER_RUN designations in one run', async () => {
    const due = Array.from({ length: SUBMITS_PER_RUN + 3 }, (_, i) => candidate(`d${i}`, 30));
    const { scheduler, activation } = setUp(jest.fn(async () => due));

    await scheduler.tick();

    expect(activation.submit).toHaveBeenCalledTimes(SUBMITS_PER_RUN);
    expect(activation.submit.mock.calls[0][0]).toBe('d0');
  });

  it('goes on to the next designation when one fails, and logs only the failure code', async () => {
    const failure = Object.assign(new Error('could not reach db for officer@agency.bt'), { code: 'P1001' });
    const { scheduler, activation, logs } = setUp(
      jest.fn(async () => [candidate('d1', 30), candidate('d2', 30)]),
      jest.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce({ outcome: 'ALREADY_ACTIVE', designation: {} })
    );

    await expect(scheduler.tick()).resolves.toBeUndefined();

    expect(activation.submit).toHaveBeenCalledTimes(2);
    expect(logs).toEqual([
      '[activation-retry] designation d1 failed: P1001',
      '[activation-retry] designation d2 submitted again: ALREADY_ACTIVE'
    ]);
  });

  describe('reading each designation again just before it is submitted (Dev, #237)', () => {
    it('skips one that is no longer a candidate, as when an admin submission refused it since', async () => {
      const { scheduler, candidates, activation } = setUp(
        jest.fn(async () => [candidate('d1', 30), candidate('d2', 30)])
      );
      candidates.get.mockImplementation(async (id: string) => ('d1' === id ? null : candidate('d2', 30)));

      await scheduler.tick();

      expect(activation.submit.mock.calls.map(([id]) => id)).toEqual(['d2']);
    });

    it('skips one another replica has just submitted, and submits as whoever the fresh read names', async () => {
      const { scheduler, candidates, activation } = setUp(
        jest.fn(async () => [candidate('d1', 30), candidate('d2', 30)])
      );
      candidates.get.mockImplementation(async (id: string) =>
        'd1' === id ? candidate('d1', 0, 2) : { ...candidate('d2', 30), submittedBy: 'someone-newer' }
      );

      await scheduler.tick();

      expect(activation.submit.mock.calls).toEqual([['d2', 'someone-newer', 'ACTIVATION_RETRY_JOB']]);
    });
  });

  describe('a submission that throws (Dev, #237)', () => {
    const throwing = (): jest.Mock => jest.fn().mockRejectedValue(Object.assign(new Error('x'), { code: 'P1001' }));

    it('waits 5 minutes, then 10, before the next attempt, though no audit entry was written', async () => {
      const { scheduler, activation, at } = setUp(
        jest.fn(async () => [candidate('d1', 30)]),
        throwing()
      );

      await scheduler.tick();
      at(NOW + minutes(4));
      await scheduler.tick();
      expect(activation.submit).toHaveBeenCalledTimes(1);

      at(NOW + minutes(5));
      await scheduler.tick();
      expect(activation.submit).toHaveBeenCalledTimes(2);

      at(NOW + minutes(14));
      await scheduler.tick();
      expect(activation.submit).toHaveBeenCalledTimes(2);
      at(NOW + minutes(15));
      await scheduler.tick();
      expect(activation.submit).toHaveBeenCalledTimes(3);
    });

    it('does not hold up the designations behind it', async () => {
      const stuck = Array.from({ length: SUBMITS_PER_RUN }, (_, i) => candidate(`stuck${i}`, 40));
      const { scheduler, activation } = setUp(
        jest.fn(async () => [...stuck, candidate('healthy', 30)]),
        jest.fn(async (id: string) => {
          if (id.startsWith('stuck')) {
            throw new Error('boom');
          }
          return { outcome: 'ACTIVATED' };
        })
      );

      await scheduler.tick();
      await scheduler.tick();

      expect(activation.submit.mock.calls.map(([id]) => id)).toContain('healthy');
    });

    it('starts the wait again once a submission answers', async () => {
      const submit = jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ outcome: 'RETRY', step: 'LISTING' })
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue({ outcome: 'RETRY', step: 'LISTING' });
      const { scheduler, activation, at } = setUp(
        jest.fn(async () => [candidate('d1', 30)]),
        submit
      );

      await scheduler.tick();
      at(NOW + minutes(5));
      await scheduler.tick();
      at(NOW + minutes(10));
      await scheduler.tick();
      at(NOW + minutes(15));
      await scheduler.tick();

      expect(activation.submit).toHaveBeenCalledTimes(4);
    });

    it('forgets the wait of a designation that is no longer a candidate', async () => {
      const list = jest
        .fn()
        .mockResolvedValueOnce([candidate('d1', 30)])
        .mockResolvedValueOnce([])
        .mockResolvedValue([candidate('d1', 30)]);
      const { scheduler, activation } = setUp(list, throwing());

      await scheduler.tick();
      await scheduler.tick();
      await scheduler.tick();

      expect(activation.submit).toHaveBeenCalledTimes(2);
    });
  });

  it('never throws when the candidates cannot be read, and runs again next time', async () => {
    const failure = Object.assign(new Error('timeout'), { name: 'PrismaClientInitializationError' });
    const { scheduler, candidates, logs } = setUp(jest.fn().mockRejectedValueOnce(failure).mockResolvedValue([]));

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(logs).toEqual(['[activation-retry] run failed: PrismaClientInitializationError']);

    await scheduler.tick();
    expect(candidates.list).toHaveBeenCalledTimes(2);
  });

  it('skips a run while the previous one is still going', async () => {
    let finish: (rows: ActivationRetryCandidate[]) => void = () => undefined;
    const { scheduler, candidates } = setUp(
      jest
        .fn(async () => [])
        .mockImplementationOnce(() => new Promise<ActivationRetryCandidate[]>((resolve) => (finish = resolve)))
    );

    const first = scheduler.tick();
    await scheduler.tick();
    finish([]);
    await first;
    await scheduler.tick();

    expect(candidates.list).toHaveBeenCalledTimes(2);
  });

  it.each([
    [undefined, 60000],
    ['', 60000],
    ['abc', 60000],
    ['-5', 60000],
    ['1000', 60000],
    ['90000.7', 90000],
    ['3600000', 3600000]
  ])('reads the interval %p as %p ms', (value, expected) => {
    expect(activationRetryIntervalMs({ DESIGNATION_ACTIVATION_RETRY_INTERVAL_MS: value })).toBe(expected);
  });
});
