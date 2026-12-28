import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { AuditTransaction } from '@credebl/audit-chain';
import { CommonConstants } from '@credebl/common/common.constant';
import { DESIGNATION_STORE, DesignationStore } from './designations.types';
import { FoundationalIssuer } from './foundational-issuer-lookup';

export const ISSUER_ALERTS = 'ISSUER_ALERTS';

/** Tells NDI and the authority that requests in the authority's name have stopped. */
export interface IssuerAlerts {
  issuingIdentityChanged(issuer: FoundationalIssuer): Promise<void>;
}

/** FLOW-ORG-02 E10: the authority's primary DID is no longer the one it was designated with. */
export class IssuingIdentityChangedError extends Error {
  constructor(
    readonly designationId: string,
    readonly orgId: string
  ) {
    super('The issuing identity of the authority has changed since it was designated.');
    this.name = 'IssuingIdentityChangedError';
  }
}

const REFUSED = 'DESIGNATION_REQUESTS_REFUSED';
const RESUMED = 'DESIGNATION_REQUESTS_RESUMED';
const SUBJECT = 'foundational_designation';

/**
 * The check made on every use of an ACTIVE designation, before anything is sent in the authority's name. The
 * designation is never changed: requests succeed again once the DID is put back (EW-FLOW5-SD D17).
 *
 * E9 needs no check here: the database refuses to delete a designated organisation, and none can be suspended.
 */
@Injectable()
export class IssuerStanding {
  private readonly logger = new Logger(IssuerStanding.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(DESIGNATION_STORE) private readonly store: DesignationStore,
    @Inject(ISSUER_ALERTS) private readonly alerts: IssuerAlerts
  ) {}

  async assertUnchanged(issuer: FoundationalIssuer): Promise<void> {
    const agent = await this.prisma.org_agents.findUnique({
      where: { orgId: issuer.orgId },
      select: { orgDid: true }
    });
    const observedDid = agent?.orgDid ?? null;
    const changed = observedDid !== issuer.publishingDid;
    const newlyRecorded = await this.record(issuer, changed, observedDid);
    if (!changed) {
      return;
    }
    if (newlyRecorded) {
      await this.alert(issuer);
    }
    throw new IssuingIdentityChangedError(issuer.designationId, issuer.orgId);
  }

  /** One record when requests stop and one when they resume, so repeated requests can't fill the permanent log. */
  private async record(issuer: FoundationalIssuer, changed: boolean, observedDid: string | null): Promise<boolean> {
    const platform = await this.prisma.organisation.findFirst({
      where: { name: `${CommonConstants.PLATFORM_ADMIN_ORG}` },
      select: { id: true }
    });
    if (!platform) {
      throw new Error('The platform administration organisation is missing');
    }
    const refusedAlready = async (db: Prisma.TransactionClient): Promise<boolean> => {
      const last = await db.audit_event.findFirst({
        where: {
          principalType: 'ORGANISATION',
          principalId: platform.id,
          subjectType: SUBJECT,
          subjectId: issuer.designationId,
          action: { in: [REFUSED, RESUMED] }
        },
        orderBy: { seq: 'desc' },
        select: { action: true }
      });
      return REFUSED === last?.action;
    };
    if (changed === (await refusedAlready(this.prisma))) {
      return false;
    }
    return this.prisma.$transaction(async (tx) => {
      const store = this.store.using(tx as unknown as AuditTransaction);
      await store.lockForDecision(issuer.designationId);
      if (changed === (await refusedAlready(tx))) {
        return false;
      }
      await store.appendAudit({
        actorType: 'SYSTEM',
        action: changed ? REFUSED : RESUMED,
        subjectType: SUBJECT,
        subjectId: issuer.designationId,
        detail: { check: 'E10', orgId: issuer.orgId, observedDid }
      });
      return true;
    });
  }

  /** A failed alert must not replace the refusal. */
  private async alert(issuer: FoundationalIssuer): Promise<void> {
    try {
      await this.alerts.issuingIdentityChanged(issuer);
    } catch (error) {
      this.logger.error(
        `[FLOW-ORG-02 E10] alert for designation ${issuer.designationId} not sent: ${error instanceof Error ? error.name : 'UnknownError'}`
      );
    }
  }
}
