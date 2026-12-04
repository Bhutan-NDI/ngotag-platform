import {
  EXPIRY_INTERVAL_NAME,
  OrganisationInvitationExpiryScheduler,
  expiryIntervalMs
} from '../organisation-invitation-expiry.scheduler';

interface Harness {
  scheduler: OrganisationInvitationExpiryScheduler;
  registry: { addInterval: jest.Mock; deleteInterval: jest.Mock };
  expireOverdue: jest.Mock;
  logs: string[];
}

function setUp(expireOverdue: jest.Mock = jest.fn(async () => 0)): Harness {
  const logs: string[] = [];
  const registry = {
    addInterval: jest.fn((_name: string, handle: NodeJS.Timeout) => clearInterval(handle)),
    deleteInterval: jest.fn()
  };
  const logger = { log: jest.fn((m: string) => logs.push(m)), error: jest.fn((m: string) => logs.push(m)) };
  const scheduler = new OrganisationInvitationExpiryScheduler(
    registry as never,
    { expireOverdue } as never,
    logger as never
  );
  return { scheduler, registry, expireOverdue, logs };
}

describe('OrganisationInvitationExpiryScheduler', () => {
  const previous = process.env.ORGANISATION_INVITATION_EXPIRY_ENABLED;
  afterEach(() => {
    if (undefined === previous) {
      delete process.env.ORGANISATION_INVITATION_EXPIRY_ENABLED;
    } else {
      process.env.ORGANISATION_INVITATION_EXPIRY_ENABLED = previous;
    }
  });

  it('registers the job when the service starts', () => {
    delete process.env.ORGANISATION_INVITATION_EXPIRY_ENABLED;
    const { scheduler, registry } = setUp();

    scheduler.onModuleInit();

    expect(registry.addInterval).toHaveBeenCalledWith(EXPIRY_INTERVAL_NAME, expect.anything());
  });

  it('does not register the job when ORGANISATION_INVITATION_EXPIRY_ENABLED=false', () => {
    process.env.ORGANISATION_INVITATION_EXPIRY_ENABLED = 'false';
    const { scheduler, registry, logs } = setUp();

    scheduler.onModuleInit();
    scheduler.onModuleDestroy();

    expect(registry.addInterval).not.toHaveBeenCalled();
    expect(logs.some((l) => l.includes('disabled'))).toBe(true);
  });

  it('runs the expiry job and logs how many expired', async () => {
    const { scheduler, expireOverdue, logs } = setUp(jest.fn(async () => 2));

    await scheduler.tick();

    expect(expireOverdue).toHaveBeenCalledWith(expect.any(Date));
    expect(logs).toContain('[invitation-expiry] 2 invitation(s) expired');
  });

  it('never throws, logs only the failure code, and runs again next time', async () => {
    const failure = Object.assign(new Error('could not reach db for someone@agency.gov.bt'), { code: 'P1001' });
    const { scheduler, expireOverdue, logs } = setUp(jest.fn().mockRejectedValueOnce(failure).mockResolvedValue(0));

    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(logs).toEqual(['[invitation-expiry] run failed: P1001']);

    await scheduler.tick();
    expect(expireOverdue).toHaveBeenCalledTimes(2);
  });

  it('skips a run while the previous one is still going', async () => {
    let finish: (n: number) => void = () => undefined;
    const { scheduler, expireOverdue } = setUp(jest.fn(() => new Promise<number>((resolve) => (finish = resolve))));

    const first = scheduler.tick();
    await scheduler.tick();
    finish(0);
    await first;

    expect(expireOverdue).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, 15 * 60 * 1000],
    ['', 15 * 60 * 1000],
    ['abc', 15 * 60 * 1000],
    ['-5', 15 * 60 * 1000],
    ['1000', 60 * 1000],
    ['3600000', 3600000]
  ])('reads the interval %p as %p ms', (value, expected) => {
    expect(expiryIntervalMs({ ORGANISATION_INVITATION_EXPIRY_INTERVAL_MS: value })).toBe(expected);
  });
});
