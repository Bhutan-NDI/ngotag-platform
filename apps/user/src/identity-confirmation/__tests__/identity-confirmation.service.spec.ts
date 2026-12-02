/**
 * Flow 1 Part 2 — "Confirm your identity" (ADR-001 Decision 5; UX-EW-01 SCR-ONB-06 states).
 *
 * Constructed directly with an in-memory scan table, a fake verification service and a mocked anchoring
 * service, so it runs without NATS, an agent or a database.
 */
import { ConflictException, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { IdentityAnchorErrorCode, IdentityAnchoringService } from '../../identity-anchor/identity-anchoring.service';
import { IdentityProofSettings } from '../identity-proof';
import {
  IDENTITY_PROOF_MISMATCH_EVENT,
  IdentityConfirmationService,
  MAX_STARTS_PER_HOUR
} from '../identity-confirmation.service';
import {
  AgentProofRecord,
  ConfirmationAccount,
  ConfirmationRequest,
  ConfirmationStatus,
  IdentityConfirmationErrorCode,
  IdentityConfirmationStore,
  IdentityVerificationGateway,
  WalletAnswer
} from '../identity-confirmation.types';

const CID = '11512345678';
const NAME = 'Karma Wangmo';
const SCHEMA = 'https://schema.example/foundational-id';
const ISSUER = 'did:ethr:sepolia:0xrgob';
const ROOT_EMAIL = 'root@ndi.bt';
const SESSION = 'session-1';
const SETTINGS: IdentityProofSettings = { verifierOrgId: 'verifier-org', schemaUrl: SCHEMA, issuerDids: [ISSUER] };
const SECOND = 1000;
const T0 = new Date('2026-12-02T08:00:00Z');
const later = (seconds: number): Date => {
  const ms = seconds * SECOND;
  return new Date(T0.getTime() + ms);
};

const proofData = (subject: Record<string, unknown> = {}, issuer = ISSUER): object => ({
  presentation: {
    presentationExchange: {
      verifiableCredential: [
        {
          '@context': ['https://www.w3.org/2018/credentials/v1', SCHEMA],
          issuer: { id: issuer },
          credentialSubject: { 'ID Number': CID, 'Full Name': NAME, 'ID Type': 'Citizenship', ...subject }
        }
      ]
    }
  }
});

class FakeStore implements IdentityConfirmationStore {
  accounts = new Map<string, ConfirmationAccount>();
  scans: ConfirmationRequest[] = [];
  answers = new Map<string, WalletAnswer>();
  private next = 1;

  addAccount(id: string, extra: Partial<ConfirmationAccount> = {}): void {
    this.accounts.set(id, { id, email: `${id}@ndi.bt`, identityAnchoredAt: null, verifiedName: null, ...extra });
  }

  async loadAccount(userId: string): Promise<ConfirmationAccount | null> {
    return this.accounts.get(userId) ?? null;
  }
  async countStartedSince(userId: string, since: Date): Promise<number> {
    return this.scans.filter((s) => s.userId === userId && s.createDateTime >= since).length;
  }
  async create(request: {
    userId: string;
    sessionId: string;
    threadId: string;
    expiresAt: Date;
  }): Promise<ConfirmationRequest> {
    const n = this.next++;
    const scan = {
      id: `scan-${n}`,
      status: ConfirmationStatus.WAITING,
      createDateTime: new Date(T0.getTime() + n),
      ...request
    };
    this.scans.push(scan);
    return { ...scan };
  }
  async cancelEarlierLive(scan: ConfirmationRequest, live: ConfirmationStatus[]): Promise<void> {
    this.scans
      .filter((s) => s.userId === scan.userId && s.createDateTime < scan.createDateTime && live.includes(s.status))
      .forEach((s) => (s.status = ConfirmationStatus.CANCELLED));
  }
  async find(id: string, userId: string): Promise<ConfirmationRequest | null> {
    const scan = this.scans.find((s) => s.id === id && s.userId === userId);
    return scan ? { ...scan } : null;
  }
  async finish(id: string, from: ConfirmationStatus[], to: ConfirmationStatus): Promise<boolean> {
    const scan = this.scans.find((s) => s.id === id);
    if (!scan || !from.includes(scan.status)) {
      return false;
    }
    scan.status = to;
    return true;
  }
  async findWalletAnswer(threadId: string): Promise<WalletAnswer | null> {
    return this.answers.get(threadId) ?? null;
  }
}

describe('Confirm your identity', () => {
  let store: FakeStore;
  let agentRecords: Map<string, AgentProofRecord>;
  let proofs: Map<string, { presentationId: string; proofData: unknown }>;
  let verification: jest.Mocked<IdentityVerificationGateway>;
  let anchoring: { anchorVerifiedIdentity: jest.Mock };
  let logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
  let settings: IdentityProofSettings | null;
  let service: IdentityConfirmationService;
  let threads: number;
  const originalRoot = process.env.PLATFORM_ADMIN_EMAIL;

  beforeEach(() => {
    process.env.PLATFORM_ADMIN_EMAIL = ROOT_EMAIL;
    store = new FakeStore();
    store.addAccount('karma');
    store.addAccount('pema');
    agentRecords = new Map();
    proofs = new Map();
    threads = 0;
    verification = {
      sendProofRequest: jest.fn(async () => ({
        threadId: `thread-${++threads}`,
        invitationUrl: `https://short.example/${threads}`,
        deepLinkUrl: `bhutanndi://${threads}`
      })),
      agentProofRecord: jest.fn(async (_org: string, id: string) => agentRecords.get(id) ?? {}),
      verifiedProof: jest.fn(async (_org: string, threadId: string) => proofs.get(threadId))
    } as unknown as jest.Mocked<IdentityVerificationGateway>;
    anchoring = {
      anchorVerifiedIdentity: jest.fn(async (userId: string) => {
        store.accounts.get(userId).verifiedName = NAME;
        store.accounts.get(userId).identityAnchoredAt = T0;
        return { status: 'CONFIRMED', verifiedName: NAME };
      })
    };
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    settings = SETTINGS;
    service = new IdentityConfirmationService(
      store,
      verification,
      anchoring as unknown as IdentityAnchoringService,
      logger as unknown as Logger,
      () => settings
    );
  });

  afterAll(() => {
    process.env.PLATFORM_ADMIN_EMAIL = originalRoot;
  });

  /** The wallet answered thread `threadId`: the webhook row, the agent's record and the proof agree. */
  const answered = (threadId: string, state = 'done', data: unknown = proofData(), isVerified = true): void => {
    const recordId = `record-${threadId}`;
    store.answers.set(threadId, { state, presentationId: recordId });
    agentRecords.set(recordId, { threadId, state, isVerified });
    proofs.set(threadId, { presentationId: recordId, proofData: data });
  };

  const codeOf = async (promise: Promise<unknown>): Promise<{ status: number; code: string }> => {
    const error = await promise.then(
      () => null,
      (e) => e
    );
    expect(error).toBeInstanceOf(HttpException);
    return { status: error.getStatus(), code: error.getResponse().code };
  };

  describe('starting a scan', () => {
    it('asks for the Foundational ID as the verification organisation, for 5 minutes, and returns the links', async () => {
      const started = await service.start('karma', SESSION, T0);

      expect(started).toEqual({
        id: 'scan-1',
        status: ConfirmationStatus.WAITING,
        expiresAt: later(300),
        invitationUrl: 'https://short.example/1',
        deepLinkUrl: 'bhutanndi://1'
      });
      const [[orgId, definition, lifetime]] = verification.sendProofRequest.mock.calls;
      expect(orgId).toBe('verifier-org');
      expect(lifetime).toBe(300);
      expect(JSON.stringify(definition)).toContain(SCHEMA);
      expect(store.scans[0]).toMatchObject({ userId: 'karma', threadId: 'thread-1', expiresAt: later(300) });
    });

    it('cancels the previous scan, so only the newest can confirm', async () => {
      const first = await service.start('karma', SESSION, T0);
      await service.start('karma', SESSION, T0);
      await service.start('pema', SESSION, T0);

      expect((await service.status('karma', SESSION, first.id, T0)).status).toBe(ConfirmationStatus.CANCELLED);
      expect(store.scans.map((s) => s.status)).toEqual([
        ConfirmationStatus.CANCELLED,
        ConfirmationStatus.WAITING,
        ConfirmationStatus.WAITING
      ]);
    });

    it('a double click (two starts at once) leaves the newer scan live instead of cancelling both', async () => {
      const [first, second] = await Promise.all([
        service.start('karma', SESSION, T0),
        service.start('karma', SESSION, T0)
      ]);

      const statuses = [
        (await service.status('karma', SESSION, first.id, T0)).status,
        (await service.status('karma', SESSION, second.id, T0)).status
      ];
      expect(statuses).toContain(ConfirmationStatus.WAITING);
      expect(statuses.filter((s) => ConfirmationStatus.WAITING === s)).toHaveLength(1);
    });

    it('needs a sign-in session, because the proof is tied to it', async () => {
      expect(await codeOf(service.start('karma', undefined, T0))).toEqual({
        status: 401,
        code: IdentityConfirmationErrorCode.SESSION_REQUIRED
      });
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
    });

    it('is off (503 "service unavailable") until the environment is configured, and sends nothing', async () => {
      settings = null;
      expect(await codeOf(service.start('karma', SESSION, T0))).toEqual({
        status: 503,
        code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
      });
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
    });

    it('is not offered to the NDI root account (ADR-001 Decision 6) or to an account already confirmed', async () => {
      store.addAccount('root', { email: 'Root@NDI.bt' });
      store.addAccount('done', { identityAnchoredAt: T0, verifiedName: NAME });

      expect(await codeOf(service.start('root', SESSION, T0))).toEqual({
        status: 403,
        code: IdentityConfirmationErrorCode.ROLE_ACCOUNT
      });
      expect(await codeOf(service.start('done', SESSION, T0))).toEqual({
        status: 409,
        code: IdentityConfirmationErrorCode.ALREADY_CONFIRMED
      });
      expect(await codeOf(service.start('nobody', SESSION, T0))).toEqual({
        status: 404,
        code: IdentityConfirmationErrorCode.ACCOUNT_NOT_FOUND
      });
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
    });

    it(`allows ${MAX_STARTS_PER_HOUR} scans an hour per account`, async () => {
      for (let n = 0; MAX_STARTS_PER_HOUR > n; n++) {
        await service.start('karma', SESSION, T0);
      }
      expect(await codeOf(service.start('karma', SESSION, T0))).toEqual({
        status: 429,
        code: IdentityConfirmationErrorCode.TOO_MANY_REQUESTS
      });
      expect(await service.start('karma', SESSION, later(3601))).toMatchObject({ status: ConfirmationStatus.WAITING });
    });

    it('records nothing when the agent cannot be reached or returns no thread', async () => {
      verification.sendProofRequest.mockRejectedValueOnce({ statusCode: 500, message: 'agent down' });
      expect(await codeOf(service.start('karma', SESSION, T0))).toEqual({
        status: 503,
        code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
      });
      verification.sendProofRequest.mockResolvedValueOnce({ threadId: undefined, invitationUrl: 'x' });
      expect(await codeOf(service.start('karma', SESSION, T0))).toMatchObject({ status: 503 });
      expect(store.scans).toHaveLength(0);
    });
  });

  describe('reading a scan', () => {
    it('confirms a citizenship Foundational ID from the expected issuer: anchors once, shows the verified name', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      expect((await service.status('karma', SESSION, id, later(5))).status).toBe(ConfirmationStatus.WAITING);

      answered('thread-1');
      const view = await service.status('karma', SESSION, id, later(30));

      expect(view).toEqual({ id, status: ConfirmationStatus.CONFIRMED, expiresAt: later(300), verifiedName: NAME });
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledWith('karma', { cid: CID, name: NAME });

      expect(await service.status('karma', SESSION, id, later(40))).toEqual(view);
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledTimes(1);
      expect(verification.agentProofRecord).toHaveBeenCalledTimes(1);
    });

    it('shows CHECKING once the answer has arrived and the agent is still verifying it', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      store.answers.set('thread-1', { state: 'presentation-received', presentationId: 'record-thread-1' });

      expect((await service.status('karma', SESSION, id, later(10))).status).toBe(ConfirmationStatus.CHECKING);
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('only the account and the sign-in session that started a scan can read or complete it', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered('thread-1');
      for (const [userId, sessionId] of [
        ['pema', SESSION],
        ['karma', 'another-session'],
        ['karma', undefined]
      ]) {
        expect(await codeOf(service.status(userId, sessionId, id, later(10)))).toEqual({
          status: 404,
          code: IdentityConfirmationErrorCode.NOT_FOUND
        });
      }
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
      expect((await service.status('karma', SESSION, id, later(10))).status).toBe(ConfirmationStatus.CONFIRMED);
    });

    it('times out after 5 minutes with no answer', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      expect((await service.status('karma', SESSION, id, later(299))).status).toBe(ConfirmationStatus.WAITING);
      expect((await service.status('karma', SESSION, id, later(301))).status).toBe(ConfirmationStatus.TIMED_OUT);
      answered('thread-1');
      expect((await service.status('karma', SESSION, id, later(302))).status).toBe(ConfirmationStatus.TIMED_OUT);
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('declined in the wallet: nothing saved; a request the agent abandoned after expiry reads as timed out', async () => {
      const first = await service.start('karma', SESSION, T0);
      answered('thread-1', 'declined');
      expect((await service.status('karma', SESSION, first.id, later(20))).status).toBe(ConfirmationStatus.DECLINED);

      const second = await service.start('karma', SESSION, later(30));
      answered('thread-2', 'abandoned');
      expect((await service.status('karma', SESSION, second.id, later(400))).status).toBe(ConfirmationStatus.TIMED_OUT);
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('a proof the agent could not verify, or the wrong credential, fails without anchoring', async () => {
      const scans = [];
      for (let n = 0; 3 > n; n++) {
        scans.push((await service.start('karma', SESSION, T0)).id);
      }
      // Starting again cancels the previous scan; reopen them so each answer is read on its own.
      store.scans.forEach((s) => (s.status = ConfirmationStatus.WAITING));
      answered('thread-1', 'done', proofData(), false);
      answered('thread-2', 'done', proofData({}, 'did:ethr:self-issued'));
      answered('thread-3', 'done', proofData({ 'ID Type': 'WorkPermit' }));

      expect((await service.status('karma', SESSION, scans[0], later(10))).status).toBe(ConfirmationStatus.FAILED);
      expect((await service.status('karma', SESSION, scans[1], later(10))).status).toBe(ConfirmationStatus.FAILED);
      expect((await service.status('karma', SESSION, scans[2], later(10))).status).toBe(
        ConfirmationStatus.NOT_CITIZENSHIP_ID
      );
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('an identity already linked to another account ends as ALREADY_USED', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered('thread-1');
      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new ConflictException({ code: IdentityAnchorErrorCode.IDENTITY_IN_USE, message: 'in use' })
      );

      expect(await service.status('karma', SESSION, id, later(10))).toEqual({
        id,
        status: ConfirmationStatus.ALREADY_USED,
        expiresAt: later(300)
      });
    });

    it('an account anchored under a retired key fails the scan without being told "a different identity"', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered('thread-1');
      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new ConflictException({ code: IdentityAnchorErrorCode.RECONFIRMATION_REQUIRED, message: 'reconfirm' })
      );
      expect((await service.status('karma', SESSION, id, later(10))).status).toBe(ConfirmationStatus.FAILED);
    });

    it('when the anchor key or the agent is unavailable: 503, nothing saved, and the next poll tries again', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered('thread-1');
      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new ServiceUnavailableException({ code: IdentityAnchorErrorCode.KEY_UNAVAILABLE, message: 'later' })
      );
      expect(await codeOf(service.status('karma', SESSION, id, later(10)))).toEqual({
        status: 503,
        code: IdentityAnchorErrorCode.KEY_UNAVAILABLE
      });

      verification.agentProofRecord.mockRejectedValueOnce({ statusCode: 502 });
      expect(await codeOf(service.status('karma', SESSION, id, later(15)))).toEqual({
        status: 503,
        code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
      });

      expect((await service.status('karma', SESSION, id, later(20))).status).toBe(ConfirmationStatus.CONFIRMED);
    });
  });

  describe('the unauthenticated proof webhook is never trusted', () => {
    it('a webhook row naming the verified proof of another scan is ignored and logged as a security event', async () => {
      const victim = await service.start('pema', SESSION, T0);
      answered('thread-1');
      expect((await service.status('pema', SESSION, victim.id, later(10))).status).toBe(ConfirmationStatus.CONFIRMED);

      const attacker = await service.start('karma', SESSION, T0);
      store.answers.set('thread-2', { state: 'done', presentationId: 'record-thread-1' });

      expect((await service.status('karma', SESSION, attacker.id, later(20))).status).toBe(ConfirmationStatus.WAITING);
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`[security] ${IDENTITY_PROOF_MISMATCH_EVENT}`));
    });

    it('a forged "done" the agent has not reached keeps waiting', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      store.answers.set('thread-1', { state: 'done', presentationId: 'record-thread-1' });
      agentRecords.set('record-thread-1', { threadId: 'thread-1', state: 'request-sent' });

      expect((await service.status('karma', SESSION, id, later(10))).status).toBe(ConfirmationStatus.WAITING);
      expect(verification.verifiedProof).not.toHaveBeenCalled();
    });

    it('a proof read from a different record than the agent confirmed is ignored', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered('thread-1');
      proofs.set('thread-1', { presentationId: 'record-other', proofData: proofData() });

      expect((await service.status('karma', SESSION, id, later(10))).status).toBe(ConfirmationStatus.WAITING);
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });
  });

  it('never puts the CID in a log line, a response or an error', async () => {
    const seen: unknown[] = [];
    const first = await service.start('karma', SESSION, T0);
    seen.push(first);
    answered('thread-1', 'done', proofData({ 'ID Type': 'Passport' }));
    seen.push(await service.status('karma', SESSION, first.id, later(10)));
    const second = await service.start('karma', SESSION, T0);
    answered('thread-2');
    seen.push(await service.status('karma', SESSION, second.id, later(10)));
    verification.sendProofRequest.mockRejectedValueOnce({ message: `agent echoed ${CID}` });
    seen.push(await service.start('pema', SESSION, T0).catch((e) => e.getResponse()));

    const everything = JSON.stringify([seen, logger.log.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    expect(everything).not.toContain(CID);
  });
});
