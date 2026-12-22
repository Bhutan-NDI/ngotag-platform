import { Inject, Injectable, Logger } from '@nestjs/common';
import { DesignationsService } from './designations.service';
import {
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationStatus,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal
} from './designations.types';

/** What the authority is shown: the designation, who proposed and approved it, and whether the viewer can decide. */
export interface AuthorityDesignationView extends Designation {
  organisationName: string | null;
  proposedByName: string | null;
  approvedByName: string | null;
  /** NDI's service account holds, or has been offered, VERIFIER in the organisation. */
  ndiAccessGranted: boolean;
  /** Only an OWNER decides; anyone else in the organisation reads it with the decision disabled. */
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
}

/** Scopes the register's accept and decline to the caller's organisation and sends the emails once they commit. */
@Injectable()
export class DesignationDecisionsService {
  constructor(
    private readonly designations: DesignationsService,
    @Inject(DESIGNATION_NOTIFIER) private readonly notifier: DesignationNotifier,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal,
    private readonly logger: Logger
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

  /** Another organisation's designation, or one NDI has not approved, reads as unknown: neither is the caller's to see. */
  private async inOrganisation(orgId: string, designationId: string): Promise<Designation> {
    const found = await this.designations.get(designationId);
    if (found.orgId !== orgId || !found.approvedBy) {
      throw new DesignationError(DesignationErrorCode.NOT_FOUND, 'No such designation.');
    }
    return found;
  }

  private async views(userId: string, items: Designation[]): Promise<AuthorityDesignationView[]> {
    if (!items.length) {
      return [];
    }
    const orgIds = [...new Set(items.map((item) => item.orgId).filter((id): id is string => Boolean(id)))];
    const [names, confirmed, owners, orgNames] = await Promise.all([
      this.designations.namesOf(items.flatMap((item) => [item.createdBy, item.approvedBy])),
      this.designations.isIdentityConfirmed(userId),
      Promise.all(orgIds.map(async (id) => [id, await this.designations.isOwner(userId, id)] as const)),
      Promise.all(orgIds.map(async (id) => [id, await this.designations.organisationName(id)] as const))
    ]);
    const isOwner = new Map(owners);
    const orgName = new Map(orgNames);
    return Promise.all(
      items.map(async (item) => ({
        ...item,
        organisationName: (item.orgId && orgName.get(item.orgId)) || null,
        proposedByName: names.get(item.createdBy) ?? null,
        approvedByName: item.approvedBy ? (names.get(item.approvedBy) ?? null) : null,
        ndiAccessGranted:
          DesignationStatus.WITHDRAWN === item.status ? false : await this.designations.ndiAccessGranted(item),
        viewerIsOwner: Boolean(item.orgId && isOwner.get(item.orgId)),
        viewerIdentityConfirmed: confirmed
      }))
    );
  }
}
