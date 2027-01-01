import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { AuditTransaction } from '@credebl/audit-chain';
import { AdoptionVersionView, VERSION_FIELDS, labelOf, versionView } from './adoption-console.service';
import { DESIGNATION_NOTIFIER, DesignationNotifier } from './designation-decisions.service';
import {
  DESIGNATION_STORE,
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationHolderType,
  DesignationStatus,
  DesignationStore
} from './designations.types';

const E = DesignationErrorCode;

export interface AdoptionWithdrawalInput {
  entityType: string;
  /** The authority wants to change what is asked (A1), so NDI is asked for the next draft. */
  prepareNextVersion?: boolean;
}

/** An authority stops one entity type (FLOW-ORG-03 A2). The records are kept, and nothing already verified changes. */
@Injectable()
export class AdoptionWithdrawalService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(DESIGNATION_STORE) private readonly store: DesignationStore,
    @Inject(DESIGNATION_NOTIFIER) private readonly notifier: DesignationNotifier,
    private readonly logger: Logger
  ) {}

  async withdraw(userId: string, orgId: string, input: AdoptionWithdrawalInput): Promise<AdoptionVersionView> {
    const { entityType } = input;
    const prepareNextVersion = true === input.prepareNextVersion;
    const found = await this.store.findActiveFor(DesignationHolderType.ORGANISATION, entityType);
    if (!found || found.orgId !== orgId) {
      throw new DesignationError(E.NOT_FOUND, `The organisation has no active designation for ${entityType}.`);
    }
    const designationId = found.id;

    const withdrawn = await this.prisma.$transaction(async (tx) => {
      const store = this.store.using(tx as unknown as AuditTransaction);
      // Also held while a draft is offered and while NDI's access changes.
      await store.lockForDecision(designationId);
      if (!(await store.isOwner(userId, orgId))) {
        throw new DesignationError(E.NOT_AN_OWNER, 'Only an owner of the organisation can stop an entity type.');
      }
      if (DesignationStatus.ACTIVE !== (await store.findById(designationId))?.status) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      const live = { designationId, entityType, status: 'ACTIVE' };
      const adopted = await tx.adopted_proof_requests.findFirst({ where: live, select: { id: true } });
      if (!adopted) {
        throw new DesignationError(E.WRONG_STATE, `Nothing is adopted for ${entityType} now.`);
      }
      const at = new Date();
      const data = {
        status: 'WITHDRAWN',
        withdrawnBy: userId,
        withdrawnAt: at,
        lastChangedBy: userId,
        lastChangedDateTime: at
      };
      const row = await tx.adopted_proof_requests.update({
        where: { id: adopted.id },
        data,
        select: VERSION_FIELDS
      });
      const templates = await tx.adopted_credential_templates.updateMany({ where: live, data });
      // None while NDI's access is paused.
      const authorisations = await tx.adoption_authorisations.updateMany({ where: live, data });
      await store.appendAudit({
        actorType: 'USER',
        actorId: userId,
        action: 'ADOPTION_WITHDRAWN',
        subjectType: 'foundational_designation',
        subjectId: designationId,
        detail: {
          orgId,
          entityType,
          version: row.version,
          adoptedProofRequestId: adopted.id,
          templates: templates.count,
          authorisations: authorisations.count,
          prepareNextVersion
        }
      });
      return row;
    });

    if (prepareNextVersion) {
      await this.askForNextDraft(found, entityType);
    }
    return versionView(withdrawn, await this.store.namesOf([withdrawn.adoptedBy, userId]));
  }

  private async askForNextDraft(designation: Designation, entityType: string): Promise<void> {
    try {
      const organisationName = await this.store.organisationName(designation.orgId);
      await this.notifier.nextDraftWanted(designation, organisationName, labelOf(entityType));
    } catch (error) {
      this.logger.warn(
        `${entityType} was withdrawn under designation ${designation.id}, but NDI could not be emailed: ${(error as Error)?.name ?? 'unknown error'}`
      );
    }
  }
}
