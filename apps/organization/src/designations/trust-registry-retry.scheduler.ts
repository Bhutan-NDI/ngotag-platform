import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { EndOutcome, TrustRegistrySync } from './trust-registry-sync';

export const TRUST_REGISTRY_RETRY_INTERVAL_NAME = 'trust-registry-retry';
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000;
/** Endings attempted in one run, oldest change first. The rest wait for the next run. */
export const ENDINGS_PER_RUN = 50;

export function retryIntervalMs(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.TRUST_REGISTRY_RETRY_INTERVAL_MS);
  if (!Number.isFinite(configured) || 0 >= configured) {
    return DEFAULT_INTERVAL_MS;
  }
  return Math.max(MIN_INTERVAL_MS, Math.floor(configured));
}

const errorName = (error: unknown): string => {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return String(code ?? name ?? 'unknown error');
};

/**
 * The resume worker of EW-FLOW4-SD §7.3: on a timer, one more attempt at each Trust Registry ending that is
 * outstanding and not held (FLOW-ORG-02 `E20`, FLOW-ACC-01 `E18`). The component records each failure and alerts NDI on
 * the third; a held ending waits for an NDI Platform Admin and is never picked up here.
 *
 * Every replica of the organisation service runs it; that is safe because an ending is attempted under the listing's
 * row lock, taken with NOWAIT, so a second replica is told to try again rather than writing twice.
 *
 * TRUST_REGISTRY_RETRY_ENABLED=false turns it off. TRUST_REGISTRY_RETRY_INTERVAL_MS sets how often it runs (default 5
 * minutes, at least 1 minute).
 */
@Injectable()
export class TrustRegistryRetryScheduler implements OnModuleInit, OnModuleDestroy {
  private running = false;

  constructor(
    private readonly registry: SchedulerRegistry,
    private readonly sync: TrustRegistrySync,
    private readonly logger: Logger
  ) {}

  onModuleInit(): void {
    if ('false' === process.env.TRUST_REGISTRY_RETRY_ENABLED?.trim().toLowerCase()) {
      this.logger.log('[trust-registry-retry] disabled by TRUST_REGISTRY_RETRY_ENABLED');
      return;
    }
    const handle = setInterval(() => void this.tick(), retryIntervalMs(process.env));
    handle.unref();
    this.registry.addInterval(TRUST_REGISTRY_RETRY_INTERVAL_NAME, handle);
  }

  onModuleDestroy(): void {
    try {
      this.registry.deleteInterval(TRUST_REGISTRY_RETRY_INTERVAL_NAME);
    } catch {
      // Never registered (the job was disabled).
    }
  }

  /** One run. Never throws; one listing's failure does not stop the others; a run still in progress makes the next skip. */
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const outstanding = await this.sync.outstandingEndings(ENDINGS_PER_RUN);
      const outcomes: Partial<Record<EndOutcome['outcome'] | 'FAILED', number>> = {};
      for (const listingId of outstanding) {
        let outcome: EndOutcome['outcome'] | 'FAILED';
        try {
          ({ outcome } = await this.sync.end(listingId));
        } catch (error) {
          outcome = 'FAILED';
          this.logger.error(`[trust-registry-retry] ending of listing ${listingId} failed: ${errorName(error)}`);
        }
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
      if (outstanding.length) {
        // Counts only: the listing's own record holds each failure and the registry's answer.
        const summary = Object.entries(outcomes)
          .map(([outcome, count]) => `${outcome}=${count}`)
          .join(' ');
        this.logger.log(`[trust-registry-retry] ${outstanding.length} ending(s) attempted: ${summary}`);
      }
    } catch (error) {
      this.logger.error(`[trust-registry-retry] run failed: ${errorName(error)}`);
    } finally {
      this.running = false;
    }
  }
}
