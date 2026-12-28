import { Inject, Injectable } from '@nestjs/common';
import { Invitation } from '@credebl/enum/enum';
import { ActivationOrchestrator, ActivationOutcome } from './activation-orchestrator';
import { DesignationsService } from './designations.service';
import {
  DESIGNATION_STORE,
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationFilter,
  DesignationKind,
  DesignationScopeItem,
  DesignationStatus,
  DesignationStore,
  DesignationWithdrawReason,
  HANDOVER_NOTIFIER,
  HandoverNotifier
} from './designations.types';

/** A Kind E proposal as a Platform Admin makes it (FLOW-ORG-02 A1, D24). */
export interface KindEProposal {
  orgId: string;
  officialEmail: string;
  officialName: string;
  legalBasis: string;
  scope: DesignationScopeItem[];
}

/** An approved Kind E designation, and whether the official's handover email went (A1a). */
export type ApprovedDesignation = Designation & { handoverEmailSent: boolean };

/**
 * What the Platform Admins' endpoints may do with the register (FLOW-ORG-02 A1, A3, E12).
 *
 * Every decision is Kind E's: a Kind N designation is proposed, approved, asked about and ended on its Kind O
 * invitation, which calls the register itself, so these calls refuse one. Reading is for Platform Admins, who see
 * both kinds. Who may do each thing is still the register's to decide (S2): this layer only narrows what is offered.
 */
@Injectable()
export class PlatformDesignations {
  constructor(
    private readonly designations: DesignationsService,
    @Inject(DESIGNATION_STORE) private readonly store: DesignationStore,
    @Inject(HANDOVER_NOTIFIER) private readonly notifier: HandoverNotifier,
    private readonly activation: ActivationOrchestrator
  ) {}

  propose(userId: string, proposal: KindEProposal): Promise<Designation> {
    return this.designations.propose({
      kind: DesignationKind.EXISTING_ORGANISATION,
      proposedBy: userId,
      orgId: proposal?.orgId,
      officialEmail: proposal?.officialEmail,
      officialName: proposal?.officialName,
      legalBasis: proposal?.legalBasis,
      scope: proposal?.scope
    });
  }

  /**
   * A1, A1a: the approval creates the official's OWNER invitation; the email follows once it is committed. An email that
   * did not go leaves the invitation PENDING and is reported, so an administrator can send it again.
   */
  async approve(userId: string, id: string): Promise<ApprovedDesignation> {
    await this.requireKindE(id);
    const approved = await this.designations.approve(id, userId);
    return { ...approved, handoverEmailSent: await this.notifier.handoverSent(approved) };
  }

  /** A1a, E15: sends the handover email again, while the designation and its invitation are both PENDING. */
  async resendHandover(userId: string, id: string): Promise<{ emailSent: boolean }> {
    await this.requirePlatformAdmin(userId);
    const found = await this.designations.get(id);
    if (
      DesignationStatus.PENDING !== found.status ||
      !found.handoverInvitationId ||
      Invitation.PENDING !== (await this.store.invitationStatus(found.handoverInvitationId))
    ) {
      throw new DesignationError(
        DesignationErrorCode.WRONG_STATE,
        'No handover invitation to this official is waiting for an answer.'
      );
    }
    return { emailSent: await this.notifier.handoverSent(found) };
  }

  /** E12: the second Platform Admin refuses, with a reason; the proposer is emailed once it is committed. */
  async refuse(userId: string, id: string, reason: string): Promise<Designation> {
    await this.requireKindE(id);
    const refused = await this.designations.withdraw(id, {
      withdrawReason: DesignationWithdrawReason.REFUSED,
      withdrawnBy: userId,
      reason
    });
    // Not awaited: the refusal stands, and the caller is answered, whatever the mail server does. The proposer also
    // sees it on the designation (SCR-DSG-02). The notifier logs a failure and answers false rather than throwing.
    void this.notifier.refused(refused).catch(() => false);
    return refused;
  }

  requestInformation(userId: string, id: string, question: string): Promise<Designation> {
    return this.designations.requestInformation(id, userId, question);
  }

  async respondToInformationRequest(userId: string, id: string, answer: string): Promise<Designation> {
    await this.requireKindE(id);
    return this.designations.respondToInformationRequest(id, userId, answer);
  }

  /** A3: a Platform Admin withdraws a designation that has not activated, with a reason. */
  async withdraw(userId: string, id: string, reason: string): Promise<Designation> {
    await this.requireKindE(id);
    return this.designations.withdraw(id, {
      withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
      withdrawnBy: userId,
      reason
    });
  }

  /** Submits either kind for activation, or submits it again once what refused it is fixed (E2, E4, E16). */
  async activate(userId: string, id: string): Promise<ActivationOutcome> {
    await this.requirePlatformAdmin(userId);
    if (!(await this.designations.isIdentityConfirmed(userId))) {
      throw new DesignationError(
        DesignationErrorCode.IDENTITY_NOT_CONFIRMED,
        'Confirm your identity with your NDI wallet before you continue.'
      );
    }
    return this.activation.submit(id, userId);
  }

  async list(
    userId: string,
    filter: DesignationFilter
  ): Promise<{ items: Designation[]; total: number; page: number; pageSize: number }> {
    await this.requirePlatformAdmin(userId);
    const { status, kind, orgId, page, pageSize } = filter ?? {};
    return this.designations.list({ status, kind, orgId, page, pageSize });
  }

  async read(userId: string, id: string): Promise<Designation> {
    await this.requirePlatformAdmin(userId);
    return this.designations.get(id);
  }

  private async requireKindE(id: string): Promise<void> {
    const found = await this.designations.get(id);
    if (DesignationKind.EXISTING_ORGANISATION !== found.kind) {
      throw new DesignationError(
        DesignationErrorCode.WRONG_STATE,
        'The designation of a new organisation is decided on its invitation.'
      );
    }
  }

  private async requirePlatformAdmin(userId: string): Promise<void> {
    const admin = await this.store.adminStatus(userId);
    if (!admin.exists || !admin.isPlatformAdmin) {
      throw new DesignationError(DesignationErrorCode.NOT_A_PLATFORM_ADMIN, 'Only a Platform Admin can do this.');
    }
  }
}
