import { JobOptions } from 'bull';

/** How long a failed bulk-issuance job stays in Redis for someone to look at: one day. */
export const FAILED_JOB_KEEP_SECONDS = 24 * 60 * 60;
/** At most this many failed jobs are kept, however recent. */
export const FAILED_JOB_KEEP_COUNT = 1000;

/**
 * The bulk-issuance queue's default job options. Each row of an uploaded file is one job, and a job's record holds
 * the row's credential data. Without limits Bull keeps every finished job in Redis for good, so Redis grows with every
 * bulk issuance (ElastiCache Serverless bills for stored data) and keeps people's data longer than needed.
 *
 * - A completed job is removed at once: nothing reads it again.
 * - A failed job is kept for a day (at most FAILED_JOB_KEEP_COUNT of them), for debugging.
 *
 * Neither is needed for the work itself: failed rows are retried from the database (getFailedCredentials), and the
 * work coordinator keeps its own keys, not job records.
 */
export const BULK_ISSUANCE_JOB_OPTIONS: JobOptions = {
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: { age: FAILED_JOB_KEEP_SECONDS, count: FAILED_JOB_KEEP_COUNT }
};
