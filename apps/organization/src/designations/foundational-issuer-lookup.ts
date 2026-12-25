import { Inject, Injectable, Logger } from '@nestjs/common';
import { OrgRoles } from 'libs/org-roles/enums';
import { ENTITLEMENT_READER, EntitlementReader } from './activation-checks';
import {
  ADOPTION_READINGS,
  AdoptedProofRequest,
  AdoptionAuthorisation,
  AdoptionReadings,
  IssuerDesignation
} from './adoption-readings.repository';
import { NDI_SERVICE_PRINCIPAL, NdiServicePrincipal } from './designations.types';

/** EW-FLOW5-SD §2.1: the five conditions, which fail separately and for different reasons. */
export type ReadinessCondition = 'C1' | 'C2' | 'C3' | 'C4' | 'C5';

export interface UnmetCondition {
  condition: ReadinessCondition;
  /** For NDI. Names no person and no credential. */
  reason: string;
}

/** The authority Flow 2 asks, read from its ACTIVE designation. */
export interface FoundationalIssuer {
  designationId: string;
  orgId: string;
  publishingDid: string;
  entityType: string;
  credentialTypes: string[];
}

/** FLOW-ORG-01 P3, read at request time. */
export type IssuerLookup =
  | {
      supported: true;
      issuer: FoundationalIssuer;
      proofRequest: AdoptedProofRequest;
      authorisationId: string;
    }
  /** `E1`: the entity type is not supported. */
  | { supported: false; entityType: string; unmet: UnmetCondition[] };

/**
 * C2: the adopted issuance artefact for the entity type. ADR-003 (docs PR 35) replaces the W3C schema of EW-FLOW5-SD
 * §4.2 with an SD-JWT credential template, whose table is not built yet (ngotag-platform #212 leaves `adopted_schemas`
 * out), so nothing can be adopted yet.
 */
export interface AdoptedCredentialArtefacts {
  isAdopted(designationId: string, entityType: string): Promise<boolean>;
}

export const ADOPTED_CREDENTIAL_ARTEFACTS = 'ADOPTED_CREDENTIAL_ARTEFACTS';

/** Until the adopted credential template exists: nothing is adopted, so no entity type is supported. */
@Injectable()
export class NoAdoptedCredentialArtefacts implements AdoptedCredentialArtefacts {
  async isAdopted(): Promise<boolean> {
    return false;
  }
}

/** A condition could not be read (FLOW-ORG-01 P6): the person is told to come back later, and nothing changes. */
export class IssuerLookupUnavailableError extends Error {
  constructor(reason: string) {
    super(`Whether the entity type is supported could not be read: ${reason}`);
    this.name = 'IssuerLookupUnavailableError';
  }
}

const unmet = (condition: ReadinessCondition, reason: string): UnmetCondition => ({ condition, reason });

/**
 * FLOW-ORG-01 P3 and step 2: whether an entity type is supported, by which authority, and with which adopted proof
 * request. An entity type is supported exactly when all five conditions of EW-FLOW5-SD §2.1 hold, read now; no list
 * of supported entity types is kept anywhere. Read-only.
 */
@Injectable()
export class FoundationalIssuerLookup {
  private readonly logger = new Logger(FoundationalIssuerLookup.name);

  constructor(
    @Inject(ADOPTION_READINGS) private readonly readings: AdoptionReadings,
    @Inject(ADOPTED_CREDENTIAL_ARTEFACTS) private readonly artefacts: AdoptedCredentialArtefacts,
    @Inject(ENTITLEMENT_READER) private readonly entitlements: EntitlementReader,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal
  ) {}

  async find(entityType: string): Promise<IssuerLookup> {
    const type = entityType?.trim();
    if (!type) {
      throw new RangeError('An entity type is needed');
    }
    const designation = await this.readings.activeDesignationFor(type);
    const issuer = this.issuerOf(designation, type);
    if (!issuer) {
      return this.notSupported(type, [unmet('C1', 'No ACTIVE designation covers the entity type.')]);
    }
    const [adopted, proofRequest, authorisation, verification] = await Promise.all([
      this.artefacts.isAdopted(issuer.designationId, type),
      this.readings.activeProofRequest(issuer.designationId, type),
      this.readings.activeAuthorisation(issuer.designationId, type),
      this.verificationEntitled(issuer.orgId)
    ]);
    const failed: UnmetCondition[] = [];
    if (!adopted) {
      failed.push(unmet('C2', 'No credential template is adopted for the entity type.'));
    }
    if (!proofRequest) {
      failed.push(unmet('C3', 'No proof request is adopted for the entity type.'));
    }
    const notAuthorised = await this.authorisationProblem(issuer.orgId, authorisation);
    if (notAuthorised) {
      failed.push(unmet('C4', notAuthorised));
    }
    if (!verification) {
      failed.push(unmet('C5', 'The organisation of the authority does not hold the verification entitlement.'));
    }
    if (failed.length || !proofRequest || !authorisation) {
      return this.notSupported(type, failed, issuer.designationId);
    }
    return { supported: true, issuer, proofRequest, authorisationId: authorisation.id };
  }

  private issuerOf(designation: IssuerDesignation | null, entityType: string): FoundationalIssuer | null {
    if (!designation?.orgId || !designation.publishingDid) {
      return null;
    }
    return {
      designationId: designation.id,
      orgId: designation.orgId,
      publishingDid: designation.publishingDid,
      entityType,
      credentialTypes: designation.credentialTypes
    };
  }

  /**
   * C4: an ACTIVE authorisation naming the service principal, which still holds VERIFIER in the authority's
   * organisation. Membership is the mechanism and the row its record (EW-FLOW5-SD §4.4), so both are read.
   */
  private async authorisationProblem(orgId: string, authorisation: AdoptionAuthorisation | null): Promise<string> {
    if (!authorisation) {
      return 'No ACTIVE authorisation lets the service principal send the request.';
    }
    const principalEmail = this.principal?.email?.trim().toLowerCase();
    if (!principalEmail) {
      return 'The NDI service principal is not configured.';
    }
    const holder = await this.readings.roleHolderEmail(orgId, authorisation.principalUserId, OrgRoles.VERIFIER);
    if (null === holder) {
      return 'The authorised account does not hold VERIFIER in the organisation of the authority.';
    }
    if (holder.trim().toLowerCase() !== principalEmail) {
      return 'The authorisation names an account other than the NDI service principal.';
    }
    return '';
  }

  /** C5. A readiness condition, never a security control (EW-FLOW5-SD §2.1); unreadable is P6, not "unsupported". */
  private async verificationEntitled(orgId: string): Promise<boolean> {
    try {
      return true === (await this.entitlements.features(orgId)).verification;
    } catch (error) {
      throw new IssuerLookupUnavailableError(error instanceof Error ? error.message : String(error));
    }
  }

  private notSupported(entityType: string, failed: UnmetCondition[], designationId?: string): IssuerLookup {
    const at = designationId ? ` (designation ${designationId})` : '';
    this.logger.log(
      `[P3] entity type ${entityType.slice(0, 64)} is not supported${at}: ${failed.map((item) => item.condition).join(', ')}`
    );
    return { supported: false, entityType, unmet: failed };
  }
}
