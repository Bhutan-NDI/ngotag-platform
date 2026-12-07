import { EventEmitter } from 'events';
import { Queue } from 'bull';
import { BulkIssuanceDrain, DRAIN_RECORD_GRACE_MS } from './bulk-issuance-drain';

// No Redis: a stand-in queue that emits Bull's local job events and records pause calls.
function fakeQueue(pause: jest.Mock = jest.fn().mockResolvedValue(undefined)): EventEmitter & { pause: jest.Mock } {
  return Object.assign(new EventEmitter(), { pause });
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve: () => void;
  let reject: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('BulkIssuanceDrain', () => {
  afterEach(() => jest.useRealTimers());

  it('pauses this worker without waiting inside Bull, then returns at once when nothing is running', async () => {
    const queue = fakeQueue();
    const drain = new BulkIssuanceDrain(queue as unknown as Queue);

    await drain.beforeApplicationShutdown();

    expect(queue.pause).toHaveBeenCalledWith(true, true);
  });

  it('waits until a running job is recorded as completed', async () => {
    const queue = fakeQueue();
    const drain = new BulkIssuanceDrain(queue as unknown as Queue);
    const handler = deferred();
    const job = { id: '7' };
    queue.emit('active', job, handler.promise);

    let finished = false;
    const shutdown = drain.beforeApplicationShutdown().then(() => (finished = true));
    handler.resolve();
    await settle();
    expect(finished).toBe(false);

    queue.emit('completed', job);
    await shutdown;
    expect(finished).toBe(true);
  });

  it('also ends the wait when the job is recorded as failed', async () => {
    const queue = fakeQueue();
    const drain = new BulkIssuanceDrain(queue as unknown as Queue);
    const handler = deferred();
    const job = { id: '8' };
    queue.emit('active', job, handler.promise);

    const shutdown = drain.beforeApplicationShutdown();
    handler.reject(new Error('row failed'));
    queue.emit('failed', job, new Error('row failed'));

    await expect(shutdown).resolves.toBeUndefined();
  });

  it('stops waiting for a settled job that is never recorded once the grace period ends', async () => {
    jest.useFakeTimers();
    const queue = fakeQueue();
    const drain = new BulkIssuanceDrain(queue as unknown as Queue);
    queue.emit('active', { id: '9' }, Promise.resolve());

    let finished = false;
    const shutdown = drain.beforeApplicationShutdown().then(() => (finished = true));
    await jest.advanceTimersByTimeAsync(DRAIN_RECORD_GRACE_MS - 1);
    expect(finished).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(finished).toBe(true);
  });

  it('still waits for running jobs when the pause fails', async () => {
    const queue = fakeQueue(jest.fn().mockRejectedValue(new Error('None of startup nodes is available')));
    const drain = new BulkIssuanceDrain(queue as unknown as Queue);
    const job = { id: '10' };
    queue.emit('active', job, new Promise(() => undefined));

    let finished = false;
    const shutdown = drain.beforeApplicationShutdown().then(() => (finished = true));
    await settle();
    expect(finished).toBe(false);

    queue.emit('completed', job);
    await shutdown;
    expect(finished).toBe(true);
  });
});
