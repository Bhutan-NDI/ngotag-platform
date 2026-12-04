import { ClientProxy } from '@nestjs/microservices';
import { NATSClient } from '@credebl/common/NATSClient';
import { NatsIdentityVerificationGateway } from '../identity-verification.gateway';

describe('NatsIdentityVerificationGateway.sendProofRequest', () => {
  it("sends the verifier's public DID as goal_code, which the NDI app checks against the Trust Registry", async () => {
    const send = jest.fn(async () => ({
      proofRecordThId: 'thread-1',
      hostedPageUrl: 'https://id.bhutanndi.example/v/hosted-1',
      returnUrl: 'https://studio.example/identity/return?response_code=code-1'
    }));
    const proxy = {} as ClientProxy;
    const gateway = new NatsIdentityVerificationGateway(proxy, { send } as unknown as NATSClient);

    const sent = await gateway.sendProofRequest(
      'studio-verifier',
      { id: 'definition' },
      300,
      'https://studio.example/identity/return',
      'did:ethr:sepolia:0xstudio'
    );

    expect(send).toHaveBeenCalledWith(
      proxy,
      { cmd: 'send-out-of-band-proof-request' },
      {
        outOfBandRequestProof: expect.objectContaining({
          type: 'presentationExchange',
          goalCode: 'did:ethr:sepolia:0xstudio',
          redirectUri: 'https://studio.example/identity/return',
          expiresInSeconds: 300
        }),
        user: { orgId: 'studio-verifier' }
      }
    );
    expect(sent).toEqual({
      threadId: 'thread-1',
      hostedPageUrl: 'https://id.bhutanndi.example/v/hosted-1',
      returnUrl: 'https://studio.example/identity/return?response_code=code-1'
    });
  });
});
