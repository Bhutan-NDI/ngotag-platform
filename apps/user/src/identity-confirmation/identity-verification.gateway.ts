import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { NATSClient } from '@credebl/common/NATSClient';
import {
  AgentProofRecord,
  ExchangedResponseCode,
  IdentityVerificationGateway,
  SentProofRequest
} from './identity-confirmation.types';

/**
 * The verification service's existing NATS commands, called as the NDI verification organisation.
 * Calling over NATS skips the gateway's org-role and marketplace guards, which is intended: this is the
 * platform asking, not a user of that organisation.
 */
@Injectable()
export class NatsIdentityVerificationGateway implements IdentityVerificationGateway {
  constructor(
    @Inject('NATS_CLIENT') private readonly serviceProxy: ClientProxy,
    private readonly natsClient: NATSClient
  ) {}

  async sendProofRequest(
    verifierOrgId: string,
    presentationDefinition: object,
    expiresInSeconds: number,
    redirectUri: string,
    verifierDid: string
  ): Promise<SentProofRequest> {
    // The redirect flow: the verification service creates the response_code session and the NDI Hosted
    // Verification page (HVP-SD §5.2), checking redirectUri against the organisation's allowlist.
    const invitation = await this.natsClient.send<{
      proofRecordThId?: string;
      hostedPageUrl?: string;
      returnUrl?: string;
    }>(
      this.serviceProxy,
      { cmd: 'send-out-of-band-proof-request' },
      {
        outOfBandRequestProof: {
          type: 'presentationExchange',
          presentationDefinition,
          comment: 'Confirm your identity',
          // The NDI app takes goal_code as the verifier's public DID and checks it in the Trust Registry.
          goalCode: verifierDid,
          redirectUri,
          expiresInSeconds
        },
        user: { orgId: verifierOrgId }
      }
    );
    return {
      threadId: invitation?.proofRecordThId,
      hostedPageUrl: invitation?.hostedPageUrl,
      returnUrl: invitation?.returnUrl
    };
  }

  async exchangeResponseCode(responseCode: string): Promise<ExchangedResponseCode> {
    const result = await this.natsClient.send<{
      status?: string;
      reason?: string;
      threadId?: string;
      result?: { presentationId?: string };
    }>(this.serviceProxy, { cmd: 'get-proof-callback-result' }, { responseCode });
    return {
      status: result?.status,
      reason: result?.reason,
      threadId: result?.threadId,
      presentationId: result?.result?.presentationId
    };
  }

  async agentProofRecord(verifierOrgId: string, proofRecordId: string): Promise<AgentProofRecord> {
    const record = await this.natsClient.send<AgentProofRecord>(
      this.serviceProxy,
      { cmd: 'get-proof-presentations-by-proofId' },
      { proofId: proofRecordId, orgId: verifierOrgId, user: { orgId: verifierOrgId } }
    );
    return { threadId: record?.threadId, state: record?.state, isVerified: record?.isVerified };
  }

  async verifiedProof(
    verifierOrgId: string,
    threadId: string
  ): Promise<{ presentationId: string; proofData: unknown }> {
    const proof = await this.natsClient.send<{ presentationId: string; proofData: unknown }>(
      this.serviceProxy,
      { cmd: 'get-proof-presentation-by-thread' },
      { orgId: verifierOrgId, threadId }
    );
    return { presentationId: proof?.presentationId, proofData: proof?.proofData };
  }
}
