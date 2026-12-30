import { Inject, Injectable } from '@nestjs/common';
import { redactLinks } from '@credebl/audit-chain';
import { didLedgerNamespace } from '@credebl/common/common.utils';
import {
  ACTIVATION_READINGS,
  ActivationCheckResult,
  ActivationChecks,
  ActivationObservation,
  ActivationReadings,
  ActivationReport
} from './activation-checks';
import { ActivationLock } from './activation-lock';
import { DesignationsService } from './designations.service';
import {
  ActivationFailure,
  Designation,
  DesignationError,
  DesignationStatus,
  SubmittedVia
} from './designations.types';

export const PRINCIPAL_ACCEPTANCE = 'PRINCIPAL_ACCEPTANCE';
export const TRUST_REGISTRY_LISTING = 'TRUST_REGISTRY_LISTING';

/** Step 4. `PrincipalAcceptance` satisfies it; its errors carry a `code`. */
export interface PrincipalAcceptancePort {
  accept(orgId: string): Promise<'ACCEPTED' | 'ALREADY_ACCEPTED'>;
}

export type ListingResult =
  | { result: 'CONFIRMED'; entryId: number }
  /** E17: the registry could not be reached. */
  | { result: 'RETRY'; reason: string }
  /** E18, E19, E21: the registry refused, or does not trust the DID. Not retried. */
  | { result: 'REFUSED'; code: 'E18' | 'E19' | 'E21'; reason: string };

export type UndoResult = { result: 'UNDONE' } | { result: 'RETRY'; reason: string };

/**
 * Step 4a, one attempt per call. The sync component records what it did, so a repeat resumes it. `actorId` is who
 * submitted the activation, recorded as who made the change.
 */
export interface TrustRegistryListing {
  list(designationId: string, observation: ActivationObservation, actorId: string): Promise<ListingResult>;
  /** E20: put back what `list` recorded before its first write. One attempt; the resume worker retries (not built). */
  undo(designationId: string, actorId: string): Promise<UndoResult>;
}

export type ActivationStep = 'CHECKS' | 'PRINCIPAL' | 'LISTING' | 'DID' | 'ACTIVATION';

export type ActivationOutcome =
  | { outcome: 'ACTIVATED' | 'ALREADY_ACTIVE'; designation: Designation }
  /** Nothing is retried. For NDI to act on, then re-submit. */
  | { outcome: 'REFUSED'; step: ActivationStep; reason: string; code?: string; report?: ActivationReport }
  /** Transient; the designation is still PENDING, and submitting again resumes. */
  | { outcome: 'RETRY'; step: ActivationStep; reason: string }
  /** The designation did not activate and the registry listing could not be put back yet. */
  | { outcome: 'UNDO_PENDING'; step: ActivationStep; reason: string };

const ALREADY_RUNNING = 'This designation is already being activated. Try again in a moment.';
const REFUSED_BY_PRINCIPAL = ['NOT_CONFIGURED', 'NO_GRANT', 'REFUSED'];
const RETRIED_PRINCIPAL = ['SIGN_IN_FAILED', 'UNAVAILABLE'];

const failureOf = (result: ActivationCheckResult): ActivationFailure => ({
  check: result.check,
  code: result.code,
  observed: result.observed
});

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * FLOW-ORG-02 steps 3 to 5: the checks, the principal accepting its grant, the Trust Registry listing, a last read of
 * the primary DID, and the move to ACTIVE. Safe to submit again at any point: it resumes from what the database holds.
 */
@Injectable()
export class ActivationOrchestrator {
  private readonly inFlight = new Map<string, Promise<ActivationOutcome>>();

  constructor(
    private readonly designations: DesignationsService,
    private readonly checks: ActivationChecks,
    @Inject(ACTIVATION_READINGS) private readonly readings: ActivationReadings,
    @Inject(PRINCIPAL_ACCEPTANCE) private readonly principal: PrincipalAcceptancePort,
    @Inject(TRUST_REGISTRY_LISTING) private readonly listing: TrustRegistryListing,
    private readonly lock: ActivationLock
  ) {}

  /**
   * A second submit while one runs waits for it here, and on another instance is told to try again. `submittedVia` is
   * set when no person made this submission (the retry job), and is kept on the attempt's audit entries.
   */
  submit(designationId: string, submittedBy: string, submittedVia?: SubmittedVia): Promise<ActivationOutcome> {
    const running = this.inFlight.get(designationId);
    if (running) {
      return running;
    }
    const work = this.lock
      .run<ActivationOutcome>(
        designationId,
        () => this.run(designationId, submittedBy, submittedVia),
        () => ({ outcome: 'RETRY', step: 'ACTIVATION', reason: ALREADY_RUNNING })
      )
      .finally(() => this.inFlight.delete(designationId));
    this.inFlight.set(designationId, work);
    return work;
  }

  private async run(id: string, submittedBy: string, via?: SubmittedVia): Promise<ActivationOutcome> {
    const current = await this.designations.get(id);
    if (DesignationStatus.ACTIVE === current.status) {
      return { outcome: 'ALREADY_ACTIVE', designation: current };
    }

    const report = await this.checks.evaluate(id);
    const { observation } = report;
    if (!report.passed || !observation) {
      const failed = report.results.filter((result) => 'PASSED' !== result.status);
      // Dev's review of #237: a check that could not read what it checks says nothing about the designation, so a
      // submission stopped by nothing else is retried (E17), not refused.
      if (failed.length && failed.every((result) => result.unreadable)) {
        return this.retry(id, submittedBy, via, report, observation, {
          outcome: 'RETRY',
          step: 'CHECKS',
          reason: failed[0].message
        });
      }
      await this.refuse(id, submittedBy, via, failed.map(failureOf));
      return { outcome: 'REFUSED', step: 'CHECKS', reason: failed[0]?.message ?? 'A check did not pass.', report };
    }

    const stoppedAtPrincipal = await this.acceptPrincipal(id, submittedBy, via, observation.orgId);
    if (stoppedAtPrincipal) {
      return 'RETRY' === stoppedAtPrincipal.outcome
        ? this.retry(id, submittedBy, via, report, observation, stoppedAtPrincipal)
        : stoppedAtPrincipal;
    }

    const listed = await this.listing.list(id, observation, submittedBy);
    if ('RETRY' === listed.result) {
      return this.retry(id, submittedBy, via, report, observation, {
        outcome: 'RETRY',
        step: 'LISTING',
        reason: listed.reason
      });
    }
    if ('REFUSED' === listed.result) {
      await this.refuse(id, submittedBy, via, [
        { check: 'LISTING', code: listed.code, observed: { reason: listed.reason } }
      ]);
      return { outcome: 'REFUSED', step: 'LISTING', code: listed.code, reason: listed.reason };
    }

    const moved = await this.didMoved(observation);
    if (moved) {
      return this.undo(id, submittedBy, via, 'DID', moved);
    }

    try {
      const designation = await this.designations.activate(
        id,
        {
          publishingDid: observation.publishingDid,
          didMethodAtActivation: observation.didMethod,
          trustRegistryEntryId: listed.entryId,
          checksPassed: report.results.map((result) => result.check),
          ...(via ? { submittedVia: via } : {})
        },
        submittedBy
      );
      return { outcome: 'ACTIVATED', designation };
    } catch (error) {
      if (!(error instanceof DesignationError)) {
        throw error;
      }
      return this.undo(id, submittedBy, via, 'ACTIVATION', error.message, error.code);
    }
  }

  private async acceptPrincipal(
    id: string,
    submittedBy: string,
    via: SubmittedVia | undefined,
    orgId: string
  ): Promise<ActivationOutcome | null> {
    try {
      await this.principal.accept(orgId);
      return null;
    } catch (error) {
      const code = (error as { code?: string })?.code ?? '';
      const reason = reasonOf(error);
      if (RETRIED_PRINCIPAL.includes(code)) {
        return { outcome: 'RETRY', step: 'PRINCIPAL', reason };
      }
      if (!REFUSED_BY_PRINCIPAL.includes(code)) {
        throw error;
      }
      await this.refuse(id, submittedBy, via, [{ check: 'PRINCIPAL', code, observed: { reason } }]);
      return { outcome: 'REFUSED', step: 'PRINCIPAL', code, reason };
    }
  }

  /** A transient failure changes nothing on the designation, so the attempt is kept on the audit chain. */
  private async retry(
    id: string,
    submittedBy: string,
    via: SubmittedVia | undefined,
    { results }: ActivationReport,
    observation: ActivationObservation | null,
    stopped: Extract<ActivationOutcome, { outcome: 'RETRY' }>
  ): Promise<ActivationOutcome> {
    await this.designations.recordActivationRetry(
      id,
      submittedBy,
      redactLinks({
        step: stopped.step,
        reason: stopped.reason,
        checks: results.map(({ check, status }) => ({ check, status })),
        ...(observation
          ? { didMethod: observation.didMethod, ledgerNamespace: didLedgerNamespace(observation.publishingDid) }
          : {}),
        ...(via ? { submittedVia: via } : {})
      })
    );
    return stopped;
  }

  /** The primary DID can be changed by any member, so it is read once more before the designation is switched on. */
  private async didMoved(observation: ActivationObservation): Promise<string | null> {
    const agent = await this.readings.agentOf(observation.orgId);
    return agent?.orgDid === observation.publishingDid && agent.ledgerId === observation.ledgerId
      ? null
      : 'The primary DID changed while the designation was being activated.';
  }

  /** E20: the listing is written but the designation will not activate, so the listing is put back. */
  private async undo(
    id: string,
    submittedBy: string,
    via: SubmittedVia | undefined,
    step: ActivationStep,
    reason: string,
    code?: string
  ): Promise<ActivationOutcome> {
    // Another instance may have activated it, and the listing is then the live one.
    const current = await this.designations.get(id);
    if (DesignationStatus.ACTIVE === current.status) {
      return { outcome: 'ALREADY_ACTIVE', designation: current };
    }
    let unrecorded: { error: unknown } | null = null;
    try {
      await this.refuse(id, submittedBy, via, [{ check: step, code, observed: { reason } }]);
    } catch (error) {
      unrecorded = { error };
    }
    let undone: UndoResult;
    try {
      undone = await this.listing.undo(id, submittedBy);
    } catch (error) {
      undone = { result: 'RETRY', reason: reasonOf(error) };
    }
    if (unrecorded) {
      throw unrecorded.error;
    }
    return 'UNDONE' === undone.result
      ? { outcome: 'REFUSED', step, code, reason }
      : { outcome: 'UNDO_PENDING', step, reason: undone.reason };
  }

  private refuse(
    id: string,
    submittedBy: string,
    via: SubmittedVia | undefined,
    failed: ActivationFailure[]
  ): Promise<void> {
    return this.designations.recordActivationRefusal(id, submittedBy, redactLinks(failed), via);
  }
}
