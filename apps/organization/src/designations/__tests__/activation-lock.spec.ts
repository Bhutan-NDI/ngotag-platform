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

describe('ActivationLock', () => {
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
