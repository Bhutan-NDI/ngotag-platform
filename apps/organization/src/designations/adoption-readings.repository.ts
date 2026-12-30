import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { DesignationHolderType, DesignationStatus } from './designations.types';

/** The designation an entity type's foundational credential hangs off (EW-FLOW5-SD §2.1 C1), as Flow 2 needs it. */
export interface IssuerDesignation {
  id: string;
  orgId: string | null;
  /** The DID the designation was activated on, which the Trust Registry lists. */
  publishingDid: string | null;
  /** The credential types its scope pairs with the entity type. */
  credentialTypes: string[];
}

/**
 * EW-FLOW5-SD §4.2 as ADR-003 reshapes it: the ACTIVE adopted SD-JWT credential template. The row keeps its own copy of
 * what was adopted (`templateDefinition`, `vct`), and the RESTRICT foreign key stops the template being deleted. Nothing
 * yet stops the template itself being updated: ADR-003 rule 8's refusal is still to be built, and must be before an
 * authority adopts one.
 */
export interface AdoptedCredentialTemplate {
  id: string;
}

/** EW-FLOW5-SD §4.3: the ACTIVE adopted proof request, which nothing changes once written. */
export interface AdoptedProofRequest {
  id: string;
  designationId: string;
  entityType: string;
  version: number;
  requestDefinition: Prisma.JsonValue;
  purpose: string;
}

/** EW-FLOW5-SD §4.4: the ACTIVE authorisation for the service principal to send that request. */
export interface AdoptionAuthorisation {
  id: string;
  principalUserId: string;
}

/** What FLOW-ORG-01 P3 reads. Read-only. */
export interface AdoptionReadings {
  /** The ACTIVE designation of an organisation whose scope covers the entity type; at most one, by the table's rule. */
  activeDesignationFor(entityType: string): Promise<IssuerDesignation | null>;
  activeCredentialTemplate(designationId: string, entityType: string): Promise<AdoptedCredentialTemplate | null>;
  activeProofRequest(designationId: string, entityType: string): Promise<AdoptedProofRequest | null>;
  activeAuthorisation(designationId: string, entityType: string): Promise<AdoptionAuthorisation | null>;
  /** The account's email, if it holds the role in the organisation. */
  roleHolderEmail(orgId: string, userId: string, role: string): Promise<string | null>;
}

export const ADOPTION_READINGS = 'ADOPTION_READINGS';

@Injectable()
export class PrismaAdoptionReadings implements AdoptionReadings {
  constructor(private readonly prisma: PrismaService) {}

  async activeDesignationFor(entityType: string): Promise<IssuerDesignation | null> {
    const scopes = await this.prisma.foundational_designation_scopes.findMany({
      where: {
        entityType,
        designationStatus: DesignationStatus.ACTIVE,
        holderType: DesignationHolderType.ORGANISATION
      },
      select: { credentialType: true, designation: { select: { id: true, orgId: true, publishingDid: true } } },
      orderBy: { credentialType: 'asc' }
    });
    if (!scopes.length) {
      return null;
    }
    const [{ designation }] = scopes;
    return {
      ...designation,
      credentialTypes: scopes
        .filter((scope) => scope.designation.id === designation.id)
        .map((scope) => scope.credentialType)
    };
  }

  activeCredentialTemplate(designationId: string, entityType: string): Promise<AdoptedCredentialTemplate | null> {
    return this.prisma.adopted_credential_templates.findFirst({
      where: { designationId, entityType, status: 'ACTIVE' },
      select: { id: true }
    });
  }

  activeProofRequest(designationId: string, entityType: string): Promise<AdoptedProofRequest | null> {
    return this.prisma.adopted_proof_requests.findFirst({
      where: { designationId, entityType, status: 'ACTIVE' },
      select: {
        id: true,
        designationId: true,
        entityType: true,
        version: true,
        requestDefinition: true,
        purpose: true
      }
    });
  }

  activeAuthorisation(designationId: string, entityType: string): Promise<AdoptionAuthorisation | null> {
    return this.prisma.adoption_authorisations.findFirst({
      where: { designationId, entityType, status: 'ACTIVE' },
      select: { id: true, principalUserId: true }
    });
  }

  async roleHolderEmail(orgId: string, userId: string, role: string): Promise<string | null> {
    const held = await this.prisma.user_org_roles.findFirst({
      where: { orgId, userId, orgRole: { name: role } },
      select: { user: { select: { email: true } } }
    });
    return held ? (held.user.email ?? '') : null;
  }
}
