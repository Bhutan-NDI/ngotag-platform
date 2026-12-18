import { Inject, Injectable } from '@nestjs/common';
import {
  DesignationScopeItem as InvitationScopeItem,
  DesignationSummary,
  DesignationWithdrawalReason,
  InvitationDesignations,
  OrganisationInvitationStore
} from '../organisation-invitations/organisation-invitations.types';
import { DesignationsService } from './designations.service';
import {
  DesignationError,
  DesignationErrorCode,
  DesignationKind,
  DesignationWithdrawReason
} from './designations.types';

/** The register has moved on since the invitation read it: what the invitation flow treats as "no longer PENDING". */
const GONE: ReadonlySet<DesignationErrorCode> = new Set([
  DesignationErrorCode.WRONG_STATE,
  DesignationErrorCode.NOT_FOUND
]);

const gone = (error: unknown): boolean => error instanceof DesignationError && GONE.has(error.code);

/** The register service, as a Kind O invitation calls it; every write joins the invitation change's transaction. */
@Injectable()
export class RegisterInvitationDesignations implements InvitationDesignations {
  constructor(@Inject(DesignationsService) private readonly designations: DesignationsService) {}

  async propose(
    store: OrganisationInvitationStore,
    proposal: { proposedBy: string; legalBasis: string; scope: InvitationScopeItem[] }
  ): Promise<string> {
    const { id } = await this.designations.propose(
      { kind: DesignationKind.NEW_ORGANISATION, ...proposal },
      { tx: store.transactionClient() }
    );
    return id;
  }

  async recordApproval(store: OrganisationInvitationStore, id: string, approvedBy: string): Promise<boolean> {
    return this.settled(() => this.designations.approve(id, approvedBy, { tx: store.transactionClient() }));
  }

  async recordAcceptance(store: OrganisationInvitationStore, id: string, acceptedBy: string): Promise<boolean> {
    return this.settled(() => this.designations.acceptByInvitation(id, acceptedBy, { tx: store.transactionClient() }));
  }

  async withdraw(
    store: OrganisationInvitationStore,
    id: string,
    withdrawal: {
      withdrawReason: DesignationWithdrawalReason;
      reason: string | null;
      withdrawnBy: string | null;
      changedBy: string;
    }
  ): Promise<void> {
    await this.settled(() =>
      this.designations.withdraw(
        id,
        { ...withdrawal, withdrawReason: withdrawal.withdrawReason as unknown as DesignationWithdrawReason },
        { tx: store.transactionClient() }
      )
    );
  }

  async describe(store: OrganisationInvitationStore | null, ids: string[]): Promise<Map<string, DesignationSummary>> {
    const found = await this.designations.describe(ids, store ? { tx: store.transactionClient() } : {});
    return new Map([...found].map(([id, { status, legalBasis, scope }]) => [id, { id, status, legalBasis, scope }]));
  }

  /** True when the change was made; false when the designation is no longer PENDING. Other refusals propagate. */
  private async settled(change: () => Promise<unknown>): Promise<boolean> {
    try {
      await change();
      return true;
    } catch (error) {
      if (gone(error)) {
        return false;
      }
      throw error;
    }
  }
}
