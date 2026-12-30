// The root jest config has no mapping for bare `apps/...` imports.
jest.mock(
  'apps/api-gateway/src/verification/enum/verification.enum',
  () => jest.requireActual('../../../../api-gateway/src/verification/enum/verification.enum'),
  { virtual: true }
);

import { VerificationService } from '../../verification.service';
import { ProofResponseCodeService } from '../proof-response-code.service';
import { ResponseCodeStatus } from '../response-code.interface';
import { FakeRedis } from './fake-redis';

const ORG_ID = 'org-1';
const THREAD_ID = 'thread-1';
const REDIRECT_URI = 'https://rp.example.com/return';
const INVITATION_URL = 'https://short.example/abc';
const DEEPLINK_DOMAIN = 'https://link.example.id?url=';

type OobResult = { invitationUrl: string; deepLinkURL?: string; returnUrl?: string };

function makeService(redirectUriAllowlist: string | null = REDIRECT_URI): {
  service: VerificationService;
  responseCodes: ProofResponseCodeService;
  natsSend: jest.Mock;
  verificationRepository: Record<string, jest.Mock>;
} {
  const verificationRepository = {
    getAgentEndPoint: jest.fn(async () => ({ agentEndPoint: 'https://agent.example', redirectUriAllowlist })),
    getOrganization: jest.fn(async () => ({ name: 'RP Org' })),
    storeProofPresentation: jest.fn(async () => ({ id: 'presentation-row' })),
    updateRedirectUriAllowlist: jest.fn(async (_orgId: string, value: string) => ({ redirectUriAllowlist: value }))
  };
  const natsSend = jest.fn(async () => ({
    invitationUrl: INVITATION_URL,
    proofRecordThId: THREAD_ID,
    outOfBandRecord: { id: 'oob-1' }
  }));
  const responseCodes = new ProofResponseCodeService();
  (responseCodes as unknown as { client: FakeRedis }).client = new FakeRedis();
  const service = new VerificationService(
    {} as never,
    verificationRepository as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { send: natsSend } as never,
    {} as never,
    responseCodes
  );
  return { service, responseCodes, natsSend, verificationRepository };
}

function sendOob(service: VerificationService, redirectUri?: string, extra: object = {}): Promise<unknown> {
  return service.sendOutOfBandPresentationRequest(
    {
      type: 'indy',
      proofFormats: { indy: { attributes: [] } } as never,
      redirectUri,
      ...extra
    },
    { orgId: ORG_ID } as never
  );
}

function responseCodeFrom(returnUrl: string): string {
  return new URL(returnUrl).searchParams.get('response_code');
}

function setDeepLinkDomain(value: string | undefined): void {
  if (undefined === value) {
    delete process.env.DEEPLINK_DOMAIN;
  } else {
    process.env.DEEPLINK_DOMAIN = value;
  }
}

describe('VerificationService — DIDComm redirect / response_code', () => {
  const originalDeepLinkDomain = process.env.DEEPLINK_DOMAIN;
  beforeEach(() => setDeepLinkDomain(DEEPLINK_DOMAIN));
  afterAll(() => setDeepLinkDomain(originalDeepLinkDomain));

  it('returns a plain deepLinkURL and no returnUrl when no redirectUri is supplied', async () => {
    const { service } = makeService();

    const result = (await sendOob(service)) as OobResult;

    expect(result.deepLinkURL).toBe(`${DEEPLINK_DOMAIN}${INVITATION_URL}`);
    expect(result.returnUrl).toBeUndefined();
  });

  it('omits deepLinkURL without failing when DEEPLINK_DOMAIN is not configured', async () => {
    setDeepLinkDomain(undefined);
    const { service } = makeService();

    const result = (await sendOob(service, REDIRECT_URI)) as OobResult;

    expect(result.deepLinkURL).toBeUndefined();
    expect(result.returnUrl).toMatch(/^https:\/\/rp\.example\.com\/return\?response_code=[A-Za-z0-9_-]{43}$/);
  });

  it('rejects a redirectUri the org has not registered, before creating an invitation', async () => {
    const { service, natsSend } = makeService();

    await expect(sendOob(service, 'https://evil.example.net/return')).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 400 })
    });
    expect(natsSend).not.toHaveBeenCalled();
  });

  it('fails closed when the org has no registered redirect URIs', async () => {
    const { service, natsSend } = makeService(null);

    await expect(sendOob(service, REDIRECT_URI)).rejects.toBeDefined();
    expect(natsSend).not.toHaveBeenCalled();
  });

  it('rejects redirectUri combined with emailId', async () => {
    const { service, natsSend } = makeService();

    await expect(sendOob(service, REDIRECT_URI, { emailId: ['a@example.com'] })).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 400 })
    });
    expect(natsSend).not.toHaveBeenCalled();
  });

  it('does not forward redirectUri to the agent', async () => {
    const { service, natsSend } = makeService();

    await sendOob(service, REDIRECT_URI);

    const [[, , agentPayload]] = natsSend.mock.calls;
    expect(agentPayload.proofRequestPayload).not.toHaveProperty('redirectUri');
  });

  it('runs the full flow: deeplink carries response_code -> pending -> webhook -> terminal read once -> expired', async () => {
    const { service } = makeService();

    const { deepLinkURL, returnUrl } = (await sendOob(service, REDIRECT_URI)) as OobResult;
    expect(returnUrl.startsWith(`${REDIRECT_URI}?response_code=`)).toBe(true);
    expect(deepLinkURL).toBe(`${DEEPLINK_DOMAIN}${INVITATION_URL}&returnUrl=${encodeURIComponent(returnUrl)}`);
    const responseCode = responseCodeFrom(returnUrl);
    expect(responseCode).toBeTruthy();

    expect(await service.getProofCallbackResult(responseCode)).toEqual({ status: ResponseCodeStatus.PENDING });
    // Polling while pending must not consume the token.
    expect(await service.getProofCallbackResult(responseCode)).toEqual({ status: ResponseCodeStatus.PENDING });

    // Shaped like the agent controller's webhook: the proof record itself, whose id is `id`.
    await service.webhookProofPresentation({
      orgId: ORG_ID,
      proofPresentationPayload: {
        id: 'proof-record-1',
        threadId: THREAD_ID,
        state: 'done',
        isVerified: true
      } as never
    });

    expect(await service.getProofCallbackResult(responseCode)).toEqual({
      status: ResponseCodeStatus.COMPLETED,
      threadId: THREAD_ID,
      result: { state: 'done', presentationId: 'proof-record-1' }
    });
    expect(await service.getProofCallbackResult(responseCode)).toEqual({ status: ResponseCodeStatus.EXPIRED });
  });

  it('stays pending when the event is not from the organization that owns the presentation', async () => {
    const { service, verificationRepository } = makeService();
    const { returnUrl } = (await sendOob(service, REDIRECT_URI)) as OobResult;
    verificationRepository.storeProofPresentation.mockResolvedValueOnce(null);

    await service.webhookProofPresentation({
      orgId: 'another-org',
      proofPresentationPayload: { id: 'proof-1', threadId: THREAD_ID, state: 'done', isVerified: true } as never
    });

    expect(await service.getProofCallbackResult(responseCodeFrom(returnUrl))).toEqual({
      status: ResponseCodeStatus.PENDING
    });
  });

  it('reports the agent proof record id as presentationId, the id the presentations row stores', async () => {
    const { service } = makeService();
    const { returnUrl } = (await sendOob(service, REDIRECT_URI)) as OobResult;

    // A stray presentationId in the payload must not replace the record id: callers look the proof up by it.
    await service.webhookProofPresentation({
      orgId: ORG_ID,
      proofPresentationPayload: {
        id: 'proof-record-1',
        presentationId: 'something-else',
        threadId: THREAD_ID,
        state: 'done',
        isVerified: true
      } as never
    });

    const result = await service.getProofCallbackResult(responseCodeFrom(returnUrl));
    expect(result.result).toEqual({ state: 'done', presentationId: 'proof-record-1' });
  });

  it('reports an abandoned (declined) proof to the relying party as failed with reason declined (DL-020)', async () => {
    const { service } = makeService();
    const { returnUrl } = (await sendOob(service, REDIRECT_URI)) as OobResult;

    await service.webhookProofPresentation({
      orgId: ORG_ID,
      proofPresentationPayload: {
        threadId: THREAD_ID,
        state: 'abandoned',
        isVerified: false,
        errorMessage: 'abandoned: Request declined'
      } as never
    });

    expect(await service.getProofCallbackResult(responseCodeFrom(returnUrl))).toEqual({
      status: ResponseCodeStatus.FAILED,
      reason: 'declined',
      threadId: THREAD_ID,
      result: { state: 'abandoned' }
    });
  });

  it('marks a finished but unverified proof as failed', async () => {
    const { service } = makeService();
    const { returnUrl } = (await sendOob(service, REDIRECT_URI)) as OobResult;

    await service.webhookProofPresentation({
      orgId: ORG_ID,
      proofPresentationPayload: { threadId: THREAD_ID, state: 'done', isVerified: false } as never
    });

    const result = await service.getProofCallbackResult(responseCodeFrom(returnUrl));
    expect(result.status).toBe(ResponseCodeStatus.FAILED);
    expect(result.reason).toBeUndefined();
  });

  it('returns expired for an unknown or empty response_code', async () => {
    const { service } = makeService();

    expect(await service.getProofCallbackResult('does-not-exist')).toEqual({ status: ResponseCodeStatus.EXPIRED });
    expect(await service.getProofCallbackResult('')).toEqual({ status: ResponseCodeStatus.EXPIRED });
  });

  it('never fails the webhook when the session store throws', async () => {
    const { service, responseCodes } = makeService();
    jest.spyOn(responseCodes, 'markTerminalByThreadId').mockRejectedValue(new Error('redis down'));

    await expect(
      service.webhookProofPresentation({
        orgId: ORG_ID,
        proofPresentationPayload: { threadId: THREAD_ID, state: 'done', isVerified: true } as never
      })
    ).resolves.toEqual({ id: 'presentation-row' });
  });

  it('still returns the invitation (without redirect) when minting the session fails', async () => {
    const { service, responseCodes } = makeService();
    jest.spyOn(responseCodes, 'createSession').mockRejectedValue(new Error('boom'));

    const result = (await sendOob(service, REDIRECT_URI)) as OobResult;

    expect(result.invitationUrl).toBe(INVITATION_URL);
    expect(result.deepLinkURL).toBe(`${DEEPLINK_DOMAIN}${INVITATION_URL}`);
    expect(result.returnUrl).toBeUndefined();
  });

  it('returns 503, not expired, when the response_code store is unavailable', async () => {
    const { service, responseCodes } = makeService();
    jest.spyOn(responseCodes, 'getSession').mockRejectedValue(new Error('redis down'));

    await expect(service.getProofCallbackResult('some-code')).rejects.toMatchObject({
      error: expect.objectContaining({ statusCode: 503 })
    });
  });

  describe('https-only redirect URIs', () => {
    const original = process.env.REDIRECT_URI_ALLOW_HTTP;
    afterEach(() => {
      if (undefined === original) {
        delete process.env.REDIRECT_URI_ALLOW_HTTP;
      } else {
        process.env.REDIRECT_URI_ALLOW_HTTP = original;
      }
    });

    it('rejects registering an http redirect URI by default', async () => {
      delete process.env.REDIRECT_URI_ALLOW_HTTP;
      const { service, verificationRepository } = makeService();

      await expect(
        service.setRedirectUris(ORG_ID, ['https://rp.example.com/return', 'http://localhost:3000/return'], 'user-1')
      ).rejects.toMatchObject({ error: expect.objectContaining({ statusCode: 400 }) });
      expect(verificationRepository.updateRedirectUriAllowlist).not.toHaveBeenCalled();
    });

    it('allows registering an http redirect URI when REDIRECT_URI_ALLOW_HTTP=true', async () => {
      process.env.REDIRECT_URI_ALLOW_HTTP = 'true';
      const { service } = makeService();
      const redirectUris = ['http://localhost:3000/return'];

      await expect(service.setRedirectUris(ORG_ID, redirectUris, 'user-1')).resolves.toEqual(redirectUris);
    });

    it('rejects a previously valid redirectUri once the allowlist is emptied', async () => {
      const { service, natsSend, verificationRepository } = makeService();
      let stored = REDIRECT_URI;
      verificationRepository.getAgentEndPoint.mockImplementation(async () => ({
        agentEndPoint: 'https://agent.example',
        redirectUriAllowlist: stored
      }));
      verificationRepository.updateRedirectUriAllowlist.mockImplementation(async (_orgId: string, value: string) => {
        stored = value;
        return { redirectUriAllowlist: value };
      });

      await expect(service.setRedirectUris(ORG_ID, [], 'user-1')).resolves.toEqual([]);

      await expect(sendOob(service, REDIRECT_URI)).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 400 })
      });
      expect(natsSend).not.toHaveBeenCalled();
    });

    it('stops honouring a previously registered http entry once http is disallowed', async () => {
      delete process.env.REDIRECT_URI_ALLOW_HTTP;
      const { service, natsSend } = makeService('http://localhost:3000/return');

      await expect(sendOob(service, 'http://localhost:3000/return')).rejects.toMatchObject({
        error: expect.objectContaining({ statusCode: 400 })
      });
      expect(natsSend).not.toHaveBeenCalled();
    });
  });
});
