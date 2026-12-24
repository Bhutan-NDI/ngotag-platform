import { Inject, Injectable, Logger } from '@nestjs/common';
import { partsTheGatewayWouldChange } from './adopted-definition-shape';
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

/**
 * The ACTIVE adopted request uses a part of Presentation Exchange that the gateway would drop or refuse, so it cannot
 * reach the citizen as it was adopted (AC-05). It names the parts by path only.
 */
export class AdoptedProofRequestNotSendableError extends Error {
  constructor(
    readonly adoptedProofRequestId: string,
    readonly version: number,
    readonly parts: string[]
  ) {
    super(`The adopted proof request cannot be sent as it was adopted: ${parts.join(', ')}`);
    this.name = 'AdoptedProofRequestNotSendableError';
  }
}

/** FLOW-ORG-01 E4, §7.1: the citizen has five minutes to answer. Fixed, and not part of the adopted definition. */
export const ADOPTED_PROOF_REQUEST_EXPIRES_IN_SECONDS = 300;

/** At most this many paths go into the log line, so a badly formed definition cannot flood it. */
const PARTS_LOGGED = 10;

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
 * out as they were adopted; the authority's DID goes as goal_code, so the NDI app can check it in the Trust Registry;
 * and the request lapses after five minutes. There is no parameter to override any of it.
 */
export function composeProofRequest(
  proofRequest: AdoptedProofRequest,
  issuer: FoundationalIssuer
): OutOfBandProofRequest {
  return {
    presentationDefinition: proofRequest.requestDefinition,
    comment: proofRequest.purpose,
    goalCode: issuer.publishingDid,
    expiresInSeconds: ADOPTED_PROOF_REQUEST_EXPIRES_IN_SECONDS
  };
}

/**
 * FLOW-ORG-01 step 4: the identity proof request, raised in the authority's name. The five conditions are read again
 * for every send, so a withdrawn designation, proof request or authorisation stops it; and it goes through the gateway
 * as the NDI service principal (EW-FLOW5-SD D13), never over the internal message pattern.
 *
 * Not to be wired into Flow 2 until the check of "Part 1 — Refuse requests when the authority's organisation or issuing
 * DID has changed" exists: this sender does not refuse a suspended or deleted organisation (FLOW-ORG-02 E9), or a
 * primary DID that no longer matches the designation's publishing DID (E10).
 */
@Injectable()
export class AdoptedProofRequestSender {
  private readonly logger = new Logger(AdoptedProofRequestSender.name);

  constructor(
    private readonly lookup: FoundationalIssuerLookup,
    @Inject(PRINCIPAL_GATEWAY) private readonly gateway: PrincipalGateway | null
  ) {}

  /**
   * Not idempotent: each call raises a request. A definition the gateway would change is refused before anything is
   * sent. The gateway's errors are thrown as they are, for `E8`.
   */
  async send(entityType: string): Promise<SentAdoptedProofRequest> {
    if (!this.gateway) {
      throw new PrincipalNotConfiguredError();
    }
    const found = await this.lookup.find(entityType);
    if ('unmet' in found) {
      throw new EntityTypeNotSupportedError(found.entityType, found.unmet);
    }
    const { issuer, proofRequest } = found;
    const parts = partsTheGatewayWouldChange(proofRequest.requestDefinition);
    if (0 < parts.length) {
      this.logger.warn(
        `[FLOW-ORG-01 step 4] adopted proof request ${proofRequest.id} version ${proofRequest.version} ` +
          `(designation ${issuer.designationId}) not sent: the gateway would change ` +
          `${parts.slice(0, PARTS_LOGGED).join(', ')}${parts.length > PARTS_LOGGED ? ` and ${parts.length - PARTS_LOGGED} more` : ''}`
      );
      throw new AdoptedProofRequestNotSendableError(proofRequest.id, proofRequest.version, parts);
    }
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
