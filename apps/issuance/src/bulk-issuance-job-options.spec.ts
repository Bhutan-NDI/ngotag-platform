import { BULK_ISSUANCE_JOB_OPTIONS } from './bulk-issuance-job-options';

describe('BULK_ISSUANCE_JOB_OPTIONS', () => {
  it('still runs each job once', () => {
    expect(BULK_ISSUANCE_JOB_OPTIONS.attempts).toBe(1);
  });

  it('removes a completed job at once', () => {
    expect(BULK_ISSUANCE_JOB_OPTIONS.removeOnComplete).toBe(true);
  });

  it('keeps failed jobs for a day, and at most 1000 of them', () => {
    expect(BULK_ISSUANCE_JOB_OPTIONS.removeOnFail).toEqual({ age: 86400, count: 1000 });
  });
});
