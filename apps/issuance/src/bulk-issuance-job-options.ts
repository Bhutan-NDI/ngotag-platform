import { JobOptions } from 'bull';

/** How long a failed bulk-issuance job stays in Redis for someone to look at: one day. */
export const FAILED_JOB_KEEP_SECONDS = 24 * 60 * 60;
/** At most this many failed jobs are kept, however recent. */
export const FAILED_JOB_KEEP_COUNT = 1000;

/** Caps how long finished jobs, which hold rows' credential data, stay in Redis. */
export const BULK_ISSUANCE_JOB_OPTIONS: JobOptions = {
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: { age: FAILED_JOB_KEEP_SECONDS, count: FAILED_JOB_KEEP_COUNT }
};
