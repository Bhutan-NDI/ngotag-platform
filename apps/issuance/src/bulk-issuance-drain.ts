import { BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Job, Queue } from 'bull';

/** How long a job whose handler has settled may take to be recorded as completed or failed before shutdown goes on. */
export const DRAIN_RECORD_GRACE_MS = 5000;

/**
 * Lets the bulk-issuance jobs this worker is running finish before the queue is closed on SIGTERM.
 *
 * Bull's close() would wait for them too, but on a Redis cluster it often cannot: whenCurrentJobsFinished starts the
 * blocking connection's reconnect at once and handles its rejection only after the running jobs finish, so a reconnect
 * that fails first is an unhandled rejection and the process exits with code 1 mid-job. This runs before close(), in
 * beforeApplicationShutdown: it stops this worker taking new jobs (a local pause that awaits its own reconnect) and
 * waits until each running job is recorded as completed or failed. close() then finds nothing running, so its
 * reconnect's rejection is handled at once.
 */
@Injectable()
export class BulkIssuanceDrain implements BeforeApplicationShutdown {
  private readonly logger = new Logger(BulkIssuanceDrain.name);
  private readonly running = new Set<Promise<void>>();
  private readonly recorded = new Map<Job['id'], () => void>();

  constructor(@InjectQueue('bulk-issuance') private readonly queue: Queue) {
    // Local events: only this worker's jobs. 'active' comes with the handler's promise.
    queue.on('active', (job: Job, jobPromise: Promise<unknown>) => this.track(job, jobPromise));
    queue.on('completed', (job: Job) => this.recorded.get(job.id)?.());
    queue.on('failed', (job: Job) => this.recorded.get(job.id)?.());
  }

  private track(job: Job, jobPromise: Promise<unknown>): void {
    const recorded = new Promise<void>((resolve) => this.recorded.set(job.id, resolve));
    // If Redis is gone, a settled job may never be recorded; do not hold shutdown for it past the grace period.
    const settled = Promise.resolve(jobPromise)
      .catch(() => undefined)
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, DRAIN_RECORD_GRACE_MS).unref()));
    const done = Promise.race([recorded, settled]).finally(() => {
      this.recorded.delete(job.id);
      this.running.delete(done);
    });
    this.running.add(done);
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.queue.pause(true, true).catch((error: Error) => {
      this.logger.warn(`Pausing the bulk-issuance queue for shutdown failed: ${error?.message}`);
    });
    if (this.running.size) {
      this.logger.log(`Waiting for ${this.running.size} running bulk-issuance job(s) before closing the queue`);
    }
    // A job taken between the pause and now is tracked too, so wait until none is left.
    while (this.running.size) {
      await Promise.all([...this.running]);
    }
  }
}
