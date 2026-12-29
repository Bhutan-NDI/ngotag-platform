import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';

/** What `DesignationsService` records each activation attempt as, on the audit chain. */
export const ACTIVATION_RETRIED = 'DESIGNATION_ACTIVATION_RETRY';
const ACTIVATION_REFUSED = 'DESIGNATION_ACTIVATION_REFUSED';
const ACTIVATED = 'DESIGNATION_ACTIVATED';
const SUBJECT = 'foundational_designation';

export interface ActivationRetryCandidate {
  designationId: string;
  /** Who made the submission that stopped; the retry resumes it in their name. */
  submittedBy: string;
  lastRetryAt: Date;
  /** Submissions stopped by a transient failure since the designation was last refused or activated. */
  retries: number;
}

/**
 * FLOW-ORG-02 `E17`: designations whose last activation attempt stopped on a transient failure. A designation is one
 * while it is PENDING and its latest attempt on the audit chain is a retry: one refused since, or activated, or
 * withdrawn, is not.
 */
@Injectable()
export class ActivationRetryCandidates {
  constructor(private readonly prisma: PrismaService) {}

  /** Oldest retry first. */
  list(limit: number): Promise<ActivationRetryCandidate[]> {
    return this.read(limit, null);
  }

  /** The designation as a candidate now, or null if it no longer is one: read again just before it is submitted. */
  async get(designationId: string): Promise<ActivationRetryCandidate | null> {
    const [found] = await this.read(1, designationId);
    return found ?? null;
  }

  private async read(limit: number, designationId: string | null): Promise<ActivationRetryCandidate[]> {
    const only = designationId ? Prisma.sql`AND d."id" = ${designationId}::uuid` : Prisma.empty;
    // One platform chain holds every designation's records, so `seq` orders them.
    const rows = await this.prisma.$queryRaw<
      { designationId: string; submittedBy: string; lastRetryAt: Date; retries: number }[]
    >`
      SELECT d."id" AS "designationId", latest."actorId" AS "submittedBy", latest."occurredAt" AS "lastRetryAt",
        (SELECT count(*)::int FROM "audit_event" r
          WHERE r."subjectType" = ${SUBJECT} AND r."subjectId" = d."id"::text AND r."action" = ${ACTIVATION_RETRIED}
            AND r."seq" > COALESCE(ended."seq", -1)) AS "retries"
      FROM "foundational_designations" d
      CROSS JOIN LATERAL (
        SELECT a."action", a."actorId", a."occurredAt" FROM "audit_event" a
        WHERE a."subjectType" = ${SUBJECT} AND a."subjectId" = d."id"::text
          AND a."action" IN (${ACTIVATION_RETRIED}, ${ACTIVATION_REFUSED}, ${ACTIVATED})
        ORDER BY a."seq" DESC LIMIT 1
      ) latest
      LEFT JOIN LATERAL (
        SELECT max(e."seq") AS "seq" FROM "audit_event" e
        WHERE e."subjectType" = ${SUBJECT} AND e."subjectId" = d."id"::text
          AND e."action" IN (${ACTIVATION_REFUSED}, ${ACTIVATED})
      ) ended ON TRUE
      WHERE d."status" = 'PENDING' AND latest."action" = ${ACTIVATION_RETRIED} AND latest."actorId" IS NOT NULL ${only}
      ORDER BY latest."occurredAt" ASC
      LIMIT ${limit}`;
    return rows.map((row) => ({ ...row, retries: Number(row.retries) }));
  }
}
