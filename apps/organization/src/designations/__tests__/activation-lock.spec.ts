import { PrismaService } from '@credebl/prisma-service';
import { ActivationLock } from '../activation-lock';

/** A client whose transaction runs the callback and then fails to commit, as an expired one does. */
const expiring = (locked: boolean): PrismaService =>
  ({
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      await callback({ $queryRaw: async () => [{ locked }] });
      throw new Error('Transaction already closed');
    }
  }) as unknown as PrismaService;

const held = (): PrismaService =>
  ({
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({ $queryRaw: async () => [{ locked: true }] })
  }) as unknown as PrismaService;

describe('ActivationLock', () => {
  it('runs one at a time, and a failed run does not stop the next', async () => {
    const lock = new ActivationLock(held());
    const events: string[] = [];
    const work = (name: string) => async (): Promise<string> => {
      events.push(`${name} in`);
      await new Promise((resolve) => setImmediate(resolve));
      events.push(`${name} out`);
      if ('a' === name) {
        throw new Error('a broke');
      }
      return name;
    };

    const [a, b] = await Promise.allSettled(['a', 'b'].map((id) => lock.run(id, work(id), () => 'busy')));

    expect(events).toEqual(['a in', 'a out', 'b in', 'b out']);
    expect(a).toMatchObject({ status: 'rejected' });
    expect(b).toEqual({ status: 'fulfilled', value: 'b' });
  });

  it('keeps the outcome of work that finished when the lock transaction fails afterwards', async () => {
    const lock = new ActivationLock(expiring(true));

    await expect(
      lock.run(
        'id',
        async () => 'done',
        () => 'busy'
      )
    ).resolves.toBe('done');
  });

  it('passes on a failure when the work never ran', async () => {
    const lock = new ActivationLock(expiring(false));

    await expect(
      lock.run(
        'id',
        async () => 'done',
        () => 'busy'
      )
    ).rejects.toThrow('Transaction already closed');
  });
});
