import { Inject, Injectable, Logger } from '@nestjs/common';
import { ActivationOrchestrator } from './activation-orchestrator';
import { DesignationsService } from './designations.service';
import {
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationStatus,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal
} from './designations.types';

/**
 * The designation's fields SCR-DSG-03 shows the authority. Listed rather than spread, because the register row also
 * holds NDI's own working data: the official's email, the approver's question and the proposer's reply, the trust
 * registry's bookkeeping, and the Platform Admins' account ids. Any member of the organisation can read this view, and
 * a column added to the row later stays out of it until it is listed here.
 */
type AuthorityFields =
  | 'id'
  | 'kind'
  | 'status'
  | 'holderType'
  | 'orgId'
  | 'legalBasis'
  | 'scope'
  | 'approvedAt'
  | 'acceptedBy'
  | 'acceptedAt'
  | 'activatedAt'
  | 'effectiveFrom'
  | 'effectiveTo'
  | 'withdrawnAt'
  | 'withdrawReason'
  | 'reason'
  | 'createDateTime'
  | 'lastChangedDateTime';

function authorityFields(item: Designation): Pick<Designation, AuthorityFields> {
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    holderType: item.holderType,
    orgId: item.orgId,
    legalBasis: item.legalBasis,
    scope: item.scope,
    approvedAt: item.approvedAt,
    acceptedBy: item.acceptedBy,
    acceptedAt: item.acceptedAt,
    activatedAt: item.activatedAt,
    effectiveFrom: item.effectiveFrom,
    effectiveTo: item.effectiveTo,
    withdrawnAt: item.withdrawnAt,
    withdrawReason: item.withdrawReason,
    reason: item.reason,
    createDateTime: item.createDateTime,
    lastChangedDateTime: item.lastChangedDateTime
  };
}

/** What the authority is shown: the designation, who proposed and approved it, and whether the viewer can decide. */
export interface AuthorityDesignationView extends Pick<Designation, AuthorityFields> {
  organisationName: string | null;
  proposedByName: string | null;
  approvedByName: string | null;
  /** NDI's service account holds, or before activation has been offered, VERIFIER in the organisation. */
  ndiAccessGranted: boolean;
  /**
   * Only an OWNER decides, and for Kind E only the official it names, once they own the organisation (A2); anyone else
   * in the organisation reads it with the decision disabled.
   */
  viewerIsOwner: boolean;
  /** False sends the viewer to confirm their identity before they can decide. */
  viewerIdentityConfirmed: boolean;
}

function errorName(error: unknown): string {
  return (error as Error)?.name ?? 'unknown error';
}

export const DESIGNATION_NOTIFIER = 'DESIGNATION_NOTIFIER';

export interface DesignationNotifier {
  /** The principal's mailbox gets the usual member invitation email. */
  ndiAccessGranted(designation: Designation, organisationName: string | null, principalEmail: string): Promise<void>;
  /** NDI is told through the administrators who proposed and approved it. */
  declined(designation: Designation, organisationName: string | null, declinedByName: string | null): Promise<void>;
  /** Tells the administrators of every affected designation that the authority took NDI's access away. */
  ndiAccessRemoved(designations: Designation[], organisationName: string | null): Promise<void>;
  /** Asks the administrators for the next draft, when the authority stopped an entity type to change what is asked (A1). */
  nextDraftWanted(designation: Designation, organisationName: string | null, entityType: string): Promise<void>;
}

/**
 * Scopes the register's accept and decline to the caller's organisation and, once they commit, sends the emails and
 * submits an accepted designation for activation.
 */
@Injectable()
export class DesignationDecisionsService {
  constructor(
    private readonly designations: DesignationsService,
    @Inject(DESIGNATION_NOTIFIER) private readonly notifier: DesignationNotifier,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal,
    private readonly logger: Logger,
    private readonly activation: ActivationOrchestrator
  ) {}

  async list(userId: string, orgId: string): Promise<AuthorityDesignationView[]> {
    const { items } = await this.designations.list({ orgId, approvedOnly: true, pageSize: 100 });
    return this.views(userId, items);
  }

  async read(userId: string, orgId: string, designationId: string): Promise<AuthorityDesignationView> {
    return (await this.views(userId, [await this.inOrganisation(orgId, designationId)]))[0];
  }

  async accept(userId: string, orgId: string, designationId: string): Promise<AuthorityDesignationView> {
    await this.inOrganisation(orgId, designationId);
    const { designation: accepted, invitationId } = await this.designations.accept(designationId, userId);
    const [view] = await this.views(userId, [accepted]);
    if (invitationId && this.principal.email) {
      try {
        await this.notifier.ndiAccessGranted(accepted, view.organisationName, this.principal.email);
      } catch (error) {
        // The invitation is recorded and the principal finds it by listing its invitations, so the email is a courtesy.
        this.logger.warn(`Designation ${designationId} accepted, but the invitation email failed: ${errorName(error)}`);
      }
    }
    // Not awaited: activation calls other services, and the acceptance stands whatever it comes to (step 2).
    void this.submitForActivation(designationId, userId);
    return view;
  }

  async decline(
    userId: string,
    orgId: string,
    designationId: string,
    reason: string
  ): Promise<AuthorityDesignationView> {
    await this.inOrganisation(orgId, designationId);
    const declined = await this.designations.decline(designationId, userId, reason);
    const [view] = await this.views(userId, [declined]);
    try {
      const names = await this.designations.namesOf([userId]);
      await this.notifier.declined(declined, view.organisationName, names.get(userId) ?? null);
    } catch (error) {
      this.logger.warn(`Designation ${designationId} declined, but NDI could not be emailed: ${errorName(error)}`);
    }
    return view;
  }

  private async submitForActivation(designationId: string, userId: string): Promise<void> {
    try {
      const result = await this.activation.submit(designationId, userId);
      // The outcome and step only: a reason can name accounts by email.
      const step = 'step' in result ? ` at ${result.step}` : '';
      this.logger.log(`Designation ${designationId} submitted on acceptance: ${result.outcome}${step}`);
    } catch (error) {
      this.logger.error(`Designation ${designationId} could not be submitted for activation: ${errorName(error)}`);
    }
  }

  /** Another organisation's designation, or one NDI has not approved, reads as unknown: neither is the caller's to see. */
  private async inOrganisation(orgId: string, designationId: string): Promise<Designation> {
    const found = await this.designations.get(designationId);
    if (found.orgId !== orgId || !found.approvedBy) {
      throw new DesignationError(DesignationErrorCode.NOT_FOUND, 'No such designation.');
    }
    return found;
  }

  private async ndiAccess(item: Designation): Promise<boolean> {
    if (DesignationStatus.WITHDRAWN === item.status) {
      return false;
    }
    return DesignationStatus.ACTIVE === item.status
      ? this.designations.ndiAccessInForce(item)
      : this.designations.ndiAccessGranted(item);
  }

  private async views(userId: string, items: Designation[]): Promise<AuthorityDesignationView[]> {
    if (!items.length) {
      return [];
    }
    const orgIds = [...new Set(items.map((item) => item.orgId).filter((id): id is string => Boolean(id)))];
    const [names, confirmed, orgNames] = await Promise.all([
      this.designations.namesOf(items.flatMap((item) => [item.createdBy, item.approvedBy])),
      this.designations.isIdentityConfirmed(userId),
      Promise.all(orgIds.map(async (id) => [id, await this.designations.organisationName(id)] as const))
    ]);
    const orgName = new Map(orgNames);
    return Promise.all(
      items.map(async (item) => ({
        ...authorityFields(item),
        organisationName: (item.orgId && orgName.get(item.orgId)) || null,
        proposedByName: names.get(item.createdBy) ?? null,
        approvedByName: item.approvedBy ? (names.get(item.approvedBy) ?? null) : null,
        ndiAccessGranted: await this.ndiAccess(item),
        viewerIsOwner: await this.designations.canDecide(userId, item),
        viewerIdentityConfirmed: confirmed
      }))
    );
  }
}
