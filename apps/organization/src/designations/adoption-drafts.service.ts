import { Inject, Injectable } from '@nestjs/common';
// eslint-disable-next-line camelcase -- the Prisma model name
import { Prisma, proof_request_drafts } from '@prisma/client';
import { AuditTransaction, redactLinks } from '@credebl/audit-chain';
import { PrismaService } from '@credebl/prisma-service';
import {
  IDENTITY_CONFIRMATION_CHECK,
  IdentityConfirmationCheck
} from '../organisation-invitations/organisation-invitations.types';
import { cleanText } from './designations.service';
import {
  DESIGNATION_STORE,
  DesignationError,
  DesignationErrorCode,
  DesignationStatus,
  DesignationStore,
  MAX_SCOPE_TEXT
} from './designations.types';
import { checkProofRequest } from './proof-request-form';

const MAX_AGREEMENT_REFERENCE = 500;
const MAX_REVIEWER = 500;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const BHUTAN_UTC_OFFSET_MS = 6 * 60 * 60 * 1000;
const E = DesignationErrorCode;

export interface ProofRequestDraftInput {
  entityType: string;
  requestDefinition: unknown;
  agreementReference: string;
  reviewedBy: string;
  reviewedAt: string;
}

function reviewDate(value: unknown): Date {
  const date = 'string' === typeof value && DAY.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  // The round trip refuses a day the month does not have, which Date would roll over.
  if (!date || Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value as string)) {
    throw new DesignationError(E.INVALID_REQUEST, 'The review date must be a date, as YYYY-MM-DD.');
  }
  if (date.getTime() > Date.now() + BHUTAN_UTC_OFFSET_MS) {
    throw new DesignationError(E.INVALID_REQUEST, 'The review date cannot be after today.');
  }
  return date;
}

/**
 * The proof requests NDI drafts for an authority's officer to adopt (FLOW-ORG-03 step 3, EW-FLOW5-SD Annex A.3, D22).
 * One draft per entity type is OFFERED at a time; a new one supersedes it. Adopting is never NDI's (D7).
 */
@Injectable()
export class AdoptionDraftsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(DESIGNATION_STORE) private readonly store: DesignationStore,
    @Inject(IDENTITY_CONFIRMATION_CHECK) private readonly identity: IdentityConfirmationCheck
  ) {}

  // eslint-disable-next-line camelcase
  async offer(userId: string, designationId: string, input: ProofRequestDraftInput): Promise<proof_request_drafts> {
    const admin = await this.store.adminStatus(userId);
    if (!admin.exists || !admin.isPlatformAdmin) {
      throw new DesignationError(E.NOT_A_PLATFORM_ADMIN, 'Only a Platform Admin can do this.');
    }
    if (!(await this.identity.isConfirmed(userId))) {
      throw new DesignationError(
        E.IDENTITY_NOT_CONFIRMED,
        'Confirm your identity with your NDI wallet before you continue.'
      );
    }
    const entityType = cleanText(input?.entityType, 'The entity type', MAX_SCOPE_TEXT);
    const agreementReference = cleanText(
      input.agreementReference,
      'The artefact agreement reference',
      MAX_AGREEMENT_REFERENCE
    );
    const reviewedBy = cleanText(input.reviewedBy, "The reviewer's name", MAX_REVIEWER);
    const reviewedAt = reviewDate(input.reviewedAt);
    const { definition, purpose } = checkProofRequest(input.requestDefinition);

    return this.prisma.$transaction(async (tx) => {
      const store = this.store.using(tx as unknown as AuditTransaction);
      // Holds off a withdrawal, and a second draft for the same entity type, until this one is written.
      await store.lockForDecision(designationId);
      const designation = await store.findById(designationId);
      if (!designation) {
        throw new DesignationError(E.NOT_FOUND, 'No such designation.');
      }
      if (DesignationStatus.WITHDRAWN === designation.status) {
        throw new DesignationError(E.WRONG_STATE, 'This designation is WITHDRAWN.');
      }
      if (!designation.scope.some((item) => item.entityType === entityType)) {
        throw new DesignationError(E.INVALID_REQUEST, `The designation does not cover ${entityType}.`);
      }
      const { count: superseded } = await tx.proof_request_drafts.updateMany({
        where: { designationId, entityType, status: 'OFFERED' },
        data: { status: 'SUPERSEDED' }
      });
      const draft = await tx.proof_request_drafts.create({
        data: {
          createdBy: userId,
          designationId,
          entityType,
          requestDefinition: definition as Prisma.InputJsonObject,
          purpose,
          agreementReference,
          reviewedBy,
          reviewedAt
        }
      });
      // The reviewer's name stays off the audit chain, which is never erased.
      await store.appendAudit({
        actorType: 'USER',
        actorId: userId,
        action: 'PROOF_REQUEST_DRAFT_OFFERED',
        subjectType: 'proof_request_draft',
        subjectId: draft.id,
        detail: redactLinks({ designationId, entityType, agreementReference, superseded })
      });
      return draft;
    });
  }
}
