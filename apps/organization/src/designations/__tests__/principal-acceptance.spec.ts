import {
  ACCEPT_ATTEMPTS,
  PrincipalAcceptance,
  PrincipalAcceptanceCode,
  PrincipalAcceptanceError,
  PrincipalGrant,
  PrincipalGrants
} from '../principal-acceptance';
import {
  PrincipalGateway,
  PrincipalGatewayRefusedError,
  PrincipalGatewayUnavailableError,
  PrincipalSettings,
  PrincipalSignInError
} from '../principal-gateway';

const SETTINGS: PrincipalSettings = {
  email: 'principal@ndi.bt',
  password: 'pw',
  gatewayUrl: 'https://gw.example',
  timeoutMs: 10_000
};
const ORG = '11111111-1111-4111-8111-111111111111';
const INVITATION = '22222222-2222-4222-8222-222222222222';
const PENDING: PrincipalGrant = { state: 'PENDING', invitationId: INVITATION };
const MEMBER: PrincipalGrant = { state: 'MEMBER' };
const NONE: PrincipalGrant = { state: 'NONE' };

/** Reads come from a queue; the last one repeats. */
function build(
  reads: PrincipalGrant[],
  accepts: (Error | undefined)[],
  settings: PrincipalSettings | null = SETTINGS
): {
  service: PrincipalAcceptance;
  asked: { orgId: string; invitationId: string }[];
  reads: () => number;
  waits: number[];
} {
  const asked: { orgId: string; invitationId: string }[] = [];
  const waits: number[] = [];
  let read = 0;
  const grants: PrincipalGrants = {
    grantOf: async (orgId, email) => {
      expect(orgId).toBe(ORG);
      expect(email).toBe('principal@ndi.bt');
      return reads[Math.min(read++, reads.length - 1)];
    }
  };
  const gateway: PrincipalGateway = {
    acceptInvitation: async (orgId, invitationId) => {
      asked.push({ orgId, invitationId });
      const next = accepts.shift();
      if (next) {
        throw next;
      }
    },
    sendProofRequest: async () => {
      throw new Error('not used here');
    }
  };
  const service = new PrincipalAcceptance(settings, grants, gateway);
  service.wait = async (ms): Promise<void> => {
    waits.push(ms);
  };
  return { service, asked, reads: () => read, waits };
}

const refused = async (promise: Promise<unknown>, code: PrincipalAcceptanceCode): Promise<PrincipalAcceptanceError> => {
  const error = await promise.then(
    () => {
      throw new Error('was accepted');
    },
    (e) => e
  );
  expect(error).toBeInstanceOf(PrincipalAcceptanceError);
  expect(error.code).toBe(code);
  return error;
};

describe('PrincipalAcceptance', () => {
  it('accepts the invitation the OWNER issued', async () => {
    const { service, asked } = build([PENDING], [undefined]);

    await expect(service.accept(ORG)).resolves.toBe('ACCEPTED');
    expect(asked).toEqual([{ orgId: ORG, invitationId: INVITATION }]);
  });

  it('does nothing when the principal is already a member', async () => {
    const { service, asked } = build([MEMBER], []);

    await expect(service.accept(ORG)).resolves.toBe('ALREADY_ACCEPTED');
    expect(asked).toEqual([]);
  });

  it('refuses with E1 when the OWNER has issued no invitation, and asks nothing', async () => {
    const { service, asked } = build([NONE], []);

    await refused(service.accept(ORG), PrincipalAcceptanceCode.NO_GRANT);
    expect(asked).toEqual([]);
  });

  it('refuses when the principal is not configured', async () => {
    const { service, reads } = build([PENDING], [], null);

    expect(service.isConfigured()).toBe(false);
    await refused(service.accept(ORG), PrincipalAcceptanceCode.NOT_CONFIGURED);
    expect(reads()).toBe(0);
  });

  it('retries an unreachable gateway with a growing pause, then succeeds', async () => {
    const { service, asked, waits } = build(
      [PENDING],
      [new PrincipalGatewayUnavailableError('timeout'), new PrincipalGatewayUnavailableError('503'), undefined]
    );

    await expect(service.accept(ORG)).resolves.toBe('ACCEPTED');
    expect(asked).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
  });

  it('counts an acceptance that landed but was not answered, and does not ask again', async () => {
    const { service, asked } = build([PENDING, MEMBER], [new PrincipalGatewayUnavailableError('timeout')]);

    await expect(service.accept(ORG)).resolves.toBe('ACCEPTED');
    expect(asked).toHaveLength(1);
  });

  it('stops after its attempts, and reads once more before it gives up', async () => {
    const { service, asked, reads, waits } = build(
      [PENDING],
      Array.from({ length: 5 }, () => new PrincipalGatewayUnavailableError('timeout'))
    );

    const error = await refused(service.accept(ORG), PrincipalAcceptanceCode.UNAVAILABLE);
    expect(error.message).toContain('timeout');
    expect(asked).toHaveLength(ACCEPT_ATTEMPTS);
    expect(reads()).toBe(ACCEPT_ATTEMPTS + 1);
    expect(waits).toEqual([500, 1000]);
  });

  it('reports an acceptance that landed during the last attempt', async () => {
    const { service } = build(
      [PENDING, PENDING, PENDING, MEMBER],
      Array.from({ length: 3 }, () => new PrincipalGatewayUnavailableError('timeout'))
    );

    await expect(service.accept(ORG)).resolves.toBe('ACCEPTED');
  });

  it("does not retry a refusal, and carries the gateway's reason", async () => {
    const { service, asked } = build(
      [PENDING],
      [new PrincipalGatewayRefusedError(400, 'Maximum organisations reached')]
    );

    const error = await refused(service.accept(ORG), PrincipalAcceptanceCode.REFUSED);
    expect(error.message).toContain('Maximum organisations reached');
    expect(asked).toHaveLength(1);
  });

  it('treats a refusal after another acceptance landed as made, so the invitation is accepted once', async () => {
    const { service } = build([PENDING, MEMBER], [new PrincipalGatewayRefusedError(400, 'already accepted')]);

    await expect(service.accept(ORG)).resolves.toBe('ACCEPTED');
  });

  it('reports a sign-in that fails, without retrying', async () => {
    const { service, asked } = build([PENDING], [new PrincipalSignInError('refused')]);

    await refused(service.accept(ORG), PrincipalAcceptanceCode.SIGN_IN_FAILED);
    expect(asked).toHaveLength(1);
  });

  it('refuses when the OWNER withdraws the invitation between attempts', async () => {
    const { service } = build([PENDING, NONE], [new PrincipalGatewayUnavailableError('timeout')]);

    await refused(service.accept(ORG), PrincipalAcceptanceCode.NO_GRANT);
  });

  it('lets an error it does not know through', async () => {
    const { service } = build([PENDING], [new TypeError('bug')]);

    await expect(service.accept(ORG)).rejects.toThrow(TypeError);
  });
});
