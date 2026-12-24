import { Inject, Injectable, Logger } from '@nestjs/common';
import { AdoptedProofRequest } from './adoption-readings.repository';
import { FoundationalIssuer, FoundationalIssuerLookup, UnmetCondition } from './foundational-issuer-lookup';
import { OutOfBandProofRequest, PRINCIPAL_GATEWAY, PrincipalGateway } from './principal-gateway';

/** `E1`: the entity type is not supported now, so nothing is sent. */
export class EntityTypeNotSupportedError extends Error {
  constructor(
    readonly entityType: string,
    readonly unmet: UnmetCondition[]
  ) {
    super(`The entity type is not supported: ${unmet.map((item) => item.condition).join(', ')}`);
    this.name = 'EntityTypeNotSupportedError';
  }
}

/** The NDI service principal's settings are missing, so no request can be sent in an authority's name. */
export class PrincipalNotConfiguredError extends Error {
  constructor() {
    super('The NDI service principal is not configured.');
    this.name = 'PrincipalNotConfiguredError';
  }
}

/** What Flow 2 keeps of a sent request: which adopted request and version it was, and where the citizen answers. */
export interface SentAdoptedProofRequest {
  designationId: string;
  orgId: string;
  adoptedProofRequestId: string;
  version: number;
  invitationUrl: string;
  deepLinkUrl: string | null;
  threadId: string | null;
}

/**
 * EW-FLOW5-SD §4.3, FLOW-ORG-03 AC-05: the request is the ACTIVE row and nothing else. Its definition and purpose go
 * out as they were adopted; the authority's DID goes as goal_code, so the NDI app can check it in the Trust Registry.
 * There is no parameter to override any of it.
 */
export function composeProofRequest(
  proofRequest: AdoptedProofRequest,
  issuer: FoundationalIssuer
): OutOfBandProofRequest {
  return {
    presentationDefinition: proofRequest.requestDefinition,
    comment: proofRequest.purpose,
    goalCode: issuer.publishingDid
  };
}

/**
 * FLOW-ORG-01 step 4: the identity proof request, raised in the authority's name. The five conditions are read again
 * for every send, so a withdrawn designation, proof request or authorisation stops it; and it goes through the gateway
 * as the NDI service principal (EW-FLOW5-SD D13), never over the internal message pattern.
 */
@Injectable()
export class AdoptedProofRequestSender {
  private readonly logger = new Logger(AdoptedProofRequestSender.name);

  constructor(
    private readonly lookup: FoundationalIssuerLookup,
    @Inject(PRINCIPAL_GATEWAY) private readonly gateway: PrincipalGateway | null
  ) {}

  /** Not idempotent: each call raises a request. The gateway's errors are thrown as they are, for `E8`. */
  async send(entityType: string): Promise<SentAdoptedProofRequest> {
    if (!this.gateway) {
      throw new PrincipalNotConfiguredError();
    }
    const found = await this.lookup.find(entityType);
    if ('unmet' in found) {
      throw new EntityTypeNotSupportedError(found.entityType, found.unmet);
    }
    const { issuer, proofRequest } = found;
    const sent = await this.gateway.sendProofRequest(issuer.orgId, composeProofRequest(proofRequest, issuer));
    // Which adoption record and version was used, and nothing of what the citizen will present.
    this.logger.log(
      `[FLOW-ORG-01 step 4] sent adopted proof request ${proofRequest.id} version ${proofRequest.version} ` +
        `(designation ${issuer.designationId}, entity type ${issuer.entityType}) thread=${sent.threadId ?? 'none'}`
    );
    return {
      designationId: issuer.designationId,
      orgId: issuer.orgId,
      adoptedProofRequestId: proofRequest.id,
      version: proofRequest.version,
      invitationUrl: sent.invitationUrl,
      deepLinkUrl: sent.deepLinkUrl,
      threadId: sent.threadId
    };
  }
}
