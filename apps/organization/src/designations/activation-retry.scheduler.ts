import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ActivationRetryCandidate, ActivationRetryCandidates } from './activation-retry-candidates.repository';
import { ActivationOrchestrator } from './activation-orchestrator';

export const ACTIVATION_RETRY_INTERVAL_NAME = 'designation-activation-retry';
const DEFAULT_INTERVAL_MS = 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000;
const FIRST_DELAY_MS = 5 * 60 * 1000;
const MAX_DELAY_MS = 60 * 60 * 1000;
/** Candidates read in one run, oldest retry first. */
export const CANDIDATES_PER_RUN = 100;
/** Designations submitted again in one run. The rest wait for the next run. */
export const SUBMITS_PER_RUN = 10;

export function activationRetryIntervalMs(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.DESIGNATION_ACTIVATION_RETRY_INTERVAL_MS);
  if (!Number.isFinite(configured) || 0 >= configured) {
    return DEFAULT_INTERVAL_MS;
  }
  return Math.max(MIN_INTERVAL_MS, Math.floor(configured));
}

/** How long after the n-th stopped submission in a row the next is made: 5 minutes, doubling, at most an hour. */
export function retryDelayMs(retries: number): number {
  const doublings = 2 ** Math.max(0, retries - 1);
  return Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * doublings);
}

const errorName = (error: unknown): string => {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return String(code ?? name ?? 'unknown error');
};

/**
 * FLOW-ORG-02 `E17`: "the service retries", until the designation is no longer PENDING. On a timer, each designation
 * whose last activation attempt stopped on a transient failure (#232's `DESIGNATION_ACTIVATION_RETRY` record) is
 * submitted again, in the name of whoever made that submission; its audit entries say the job made it
 * (`submittedVia`). The orchestrator resumes it from what the database holds. A check that could not read what it
 * checks (P5, P8) is such a failure too. A refusal since, an activation or a withdrawal ends the retries, because the latest record is then not a
 * retry, or the designation is not PENDING.
 *
 * Each stopped submission adds a record to the audit chain, so each retry waits longer than the one before it. A
 * submission that throws adds none, so this replica keeps its wait in memory instead.
 *
 * Every replica of the organisation service runs it. Each designation is read again just before it is submitted, so
 * one another replica or an admin has submitted since the list was read is skipped; the activation lock lets one
 * submission of a designation run at a time.
 *
 * DESIGNATION_ACTIVATION_RETRY_ENABLED=false turns it off. DESIGNATION_ACTIVATION_RETRY_INTERVAL_MS sets how often it
 * looks (default 1 minute, at least 1 minute).
 */
@Injectable()
export class ActivationRetryScheduler implements OnModuleInit, OnModuleDestroy {
  private running = false;
  private clock: () => number = Date.now;
  /**
   * Dev's review of #237: a submission that throws writes no audit entry, so its wait is kept here, per designation and
   * per replica, and grows the same way. A submission that answers clears it.
   */
  private readonly thrown = new Map<string, { failures: number; nextAt: number }>();

  constructor(
    private readonly registry: SchedulerRegistry,
    private readonly candidates: ActivationRetryCandidates,
    private readonly activation: ActivationOrchestrator,
    private readonly logger: Logger
  ) {}

  onModuleInit(): void {
    if ('false' === process.env.DESIGNATION_ACTIVATION_RETRY_ENABLED?.trim().toLowerCase()) {
      this.logger.log('[activation-retry] disabled by DESIGNATION_ACTIVATION_RETRY_ENABLED');
      return;
    }
    const handle = setInterval(() => void this.tick(), activationRetryIntervalMs(process.env));
    handle.unref();
    this.registry.addInterval(ACTIVATION_RETRY_INTERVAL_NAME, handle);
  }

  onModuleDestroy(): void {
    try {
      this.registry.deleteInterval(ACTIVATION_RETRY_INTERVAL_NAME);
    } catch {
      // Never registered (the job was disabled).
    }
  }

  /** One run. Never throws; one designation's failure does not stop the others; a run still in progress makes the next skip. */
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const listed = await this.candidates.list(CANDIDATES_PER_RUN);
      this.forgetAllBut(listed);
      const due = listed.filter((candidate) => this.isDue(candidate)).slice(0, SUBMITS_PER_RUN);
      for (const { designationId } of due) {
        await this.submitIfStillDue(designationId);
      }
    } catch (error) {
      this.logger.error(`[activation-retry] run failed: ${errorName(error)}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Dev's review of #237: another replica, or an admin, may have submitted it since the list was read, so it is read
   * again first and skipped unless it is still due.
   */
  private async submitIfStillDue(designationId: string): Promise<void> {
    try {
      const candidate = await this.candidates.get(designationId);
      if (!candidate || !this.isDue(candidate)) {
        return;
      }
      const result = await this.activation.submit(designationId, candidate.submittedBy, 'ACTIVATION_RETRY_JOB');
      this.thrown.delete(designationId);
      // The outcome and step only: a reason can name accounts by email.
      const step = 'step' in result ? ` at ${result.step}` : '';
      this.logger.log(`[activation-retry] designation ${designationId} submitted again: ${result.outcome}${step}`);
    } catch (error) {
      const failures = (this.thrown.get(designationId)?.failures ?? 0) + 1;
      this.thrown.set(designationId, { failures, nextAt: this.clock() + retryDelayMs(failures) });
      this.logger.error(`[activation-retry] designation ${designationId} failed: ${errorName(error)}`);
    }
  }

  private isDue({ designationId, lastRetryAt, retries }: ActivationRetryCandidate): boolean {
    const now = this.clock();
    const thrown = this.thrown.get(designationId);
    return now - lastRetryAt.getTime() >= retryDelayMs(retries) && (!thrown || now >= thrown.nextAt);
  }

  /** A designation that is no longer a candidate needs no remembered wait. */
  private forgetAllBut(listed: ActivationRetryCandidate[]): void {
    const still = new Set(listed.map((candidate) => candidate.designationId));
    for (const designationId of [...this.thrown.keys()].filter((id) => !still.has(id))) {
      this.thrown.delete(designationId);
    }
  }
}
