import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';

/** Longer than one activation's outbound calls take together. */
const LOCK_TIMEOUT_MS = 120_000;

/** One activation of a designation at a time, across instances. The transaction only holds the lock. */
@Injectable()
export class ActivationLock {
  private readonly logger = new Logger('ActivationLock');
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly prisma: PrismaService) {}

  /** Runs `work`, or answers `busy()` without running it while the designation is locked elsewhere. */
  run<T>(designationId: string, work: () => Promise<T>, busy: () => T): Promise<T> {
    // One at a time: each run keeps a pooled connection for the lock while its work needs more.
    const turn = this.queue.then(() => this.locked(designationId, work, busy));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async locked<T>(designationId: string, work: () => Promise<T>, busy: () => T): Promise<T> {
    let finished: { value: T } | undefined;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(hashtext(${`designation-activation:${designationId}`})) AS "locked"`;
          if (!locked) {
            return busy();
          }
          finished = { value: await work() };
          return finished.value;
        },
        { timeout: LOCK_TIMEOUT_MS }
      );
    } catch (error) {
      // `work` commits on its own connections, so losing the lock transaction must not hide what it did.
      if (!finished) {
        throw error;
      }
      this.logger.warn(`The activation lock of ${designationId} was lost during the run: ${error?.name ?? 'unknown'}`);
      return finished.value;
    }
  }
}
