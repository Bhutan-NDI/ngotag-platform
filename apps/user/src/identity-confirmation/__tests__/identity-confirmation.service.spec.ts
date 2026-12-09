/**
 * Flow 1 Part 2 — "Confirm your identity" through the NDI Hosted Verification page (ADR-001 items 8-11;
 * FLOW-ONB-02 0.9 §7.2: start, complete, status, cancel; UX-EW-01 SCR-ONB-06).
 *
 * Constructed directly with an in-memory request table, a fake verification service (with a single-use
 * response_code exchange) and a mocked anchoring service, so it runs without NATS, an agent or a database.
 */
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  ServiceUnavailableException
} from '@nestjs/common';
import { createHash } from 'crypto';
import { IdentityAnchorErrorCode, IdentityAnchoringService } from '../../identity-anchor/identity-anchoring.service';
import { IdentityProofSettings } from '../identity-proof';
import {
  IDENTITY_PROOF_MISMATCH_EVENT,
  IDENTITY_PROOF_NOT_HOLDER_EVENT,
  IdentityConfirmationService,
  MAX_STARTS_PER_HOUR
} from '../identity-confirmation.service';
import {
  AgentProofRecord,
  ConfirmationAccount,
  ConfirmationRequest,
  ConfirmationStatus,
  ExchangedResponseCode,
  IdentityConfirmationErrorCode,
  IdentityConfirmationStore,
  IdentityVerificationGateway
} from '../identity-confirmation.types';

const CID = '11512345678';
const NAME = 'Karma Wangmo';
const SCHEMA = 'https://schema.example/foundational-id';
const ISSUER = 'did:ethr:sepolia:0xrgob';
const SESSION = 'session-1';
const RETURN = 'https://studio.example/identity/return';
const SETTINGS: IdentityProofSettings = {
  verifierOrgId: 'studio-verifier',
  schemaUrl: SCHEMA,
  issuerDids: [ISSUER],
  returnUri: RETURN
};
/** Bhutan NDI Studio's public DID, on its agent record. */
const STUDIO_DID = 'did:ethr:sepolia:0xstudio';
const SECOND = 1000;
const T0 = new Date('2026-12-02T08:00:00Z');
const later = (seconds: number): Date => {
  const ms = seconds * SECOND;
  return new Date(T0.getTime() + ms);
};
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
/** The n-th request's response_code, as the fake verification service makes it. */
const code = (n: number): string => `code-${n}`;

/** The DID the Foundational ID was issued to; by default the same wallet presents it. */
const HOLDER = 'did:key:z6MkKarmaHolder';
const proofData = (subject: Record<string, unknown> = {}, issuer = ISSUER, presenter = HOLDER): object => ({
  presentation: {
    presentationExchange: {
      holder: presenter,
      proof: { type: 'Ed25519Signature2018', verificationMethod: `${presenter}#key-1` },
      verifiableCredential: [
        {
          '@context': ['https://www.w3.org/2018/credentials/v1', SCHEMA],
          issuer: { id: issuer },
          credentialSubject: { id: HOLDER, 'ID Number': CID, 'Full Name': NAME, 'ID Type': 'Citizenship', ...subject }
        }
      ]
    }
  }
});

class FakeStore implements IdentityConfirmationStore {
  accounts = new Map<string, ConfirmationAccount>();
  requests: (ConfirmationRequest & { responseCodeHash: string })[] = [];
  verifierDids = new Map<string, string>([['studio-verifier', STUDIO_DID]]);
  /** The account marked isRootAccount; null while no account is marked. */
  rootId: string | null = 'root';
  private next = 1;

  addAccount(id: string, extra: Partial<ConfirmationAccount> = {}): void {
    this.accounts.set(id, { id, email: `${id}@ndi.bt`, identityAnchoredAt: null, verifiedName: null, ...extra });
  }

  async loadAccount(userId: string): Promise<ConfirmationAccount | null> {
    return this.accounts.get(userId) ?? null;
  }
  async verifierPublicDid(verifierOrgId: string): Promise<string | null> {
    return this.verifierDids.get(verifierOrgId) ?? null;
  }
  async rootAccountId(): Promise<string | null> {
    return this.rootId;
  }
  async countStartedSince(userId: string, since: Date): Promise<number> {
    return this.requests.filter((r) => r.userId === userId && r.createDateTime >= since).length;
  }
  async create(request: {
    userId: string;
    sessionId: string;
    threadId: string;
    responseCodeHash: string;
    expiresAt: Date;
  }): Promise<ConfirmationRequest> {
    const n = this.next++;
    const row = {
      id: `request-${n}`,
      status: ConfirmationStatus.WAITING,
      createDateTime: new Date(T0.getTime() + n),
      proofRecordId: null,
      ...request
    };
    this.requests.push(row);
    return { ...row };
  }
  async cancelEarlierLive(scan: ConfirmationRequest, live: ConfirmationStatus[]): Promise<void> {
    this.requests
      .filter((r) => r.userId === scan.userId && r.createDateTime < scan.createDateTime && live.includes(r.status))
      .forEach((r) => (r.status = ConfirmationStatus.CANCELLED));
  }
  async find(id: string, userId: string): Promise<ConfirmationRequest | null> {
    const row = this.requests.find((r) => r.id === id && r.userId === userId);
    return row ? { ...row } : null;
  }
  async findByResponseCode(responseCodeHash: string, userId: string): Promise<ConfirmationRequest | null> {
    const row = this.requests.find((r) => r.responseCodeHash === responseCodeHash && r.userId === userId);
    return row ? { ...row } : null;
  }
  async findLatest(userId: string, sessionId: string): Promise<ConfirmationRequest | null> {
    const rows = this.requests.filter((r) => r.userId === userId && r.sessionId === sessionId);
    return rows.length ? { ...rows[rows.length - 1] } : null;
  }
  async markChecking(id: string, proofRecordId: string): Promise<void> {
    const row = this.requests.find((r) => r.id === id);
    if (row && [ConfirmationStatus.WAITING, ConfirmationStatus.CHECKING].includes(row.status)) {
      Object.assign(row, { status: ConfirmationStatus.CHECKING, proofRecordId });
    }
  }
  async finish(id: string, from: ConfirmationStatus[], to: ConfirmationStatus): Promise<boolean> {
    const row = this.requests.find((r) => r.id === id);
    if (!row || !from.includes(row.status)) {
      return false;
    }
    row.status = to;
    return true;
  }
}

describe('Confirm your identity (NDI Hosted Verification)', () => {
  let store: FakeStore;
  let exchanges: Map<string, ExchangedResponseCode>;
  let agentRecords: Map<string, AgentProofRecord>;
  let proofs: Map<string, { presentationId: string; proofData: unknown }>;
  let verification: jest.Mocked<IdentityVerificationGateway>;
  let anchoring: { anchorVerifiedIdentity: jest.Mock };
  let logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
  let settings: IdentityProofSettings | null;
  let service: IdentityConfirmationService;
  let sent: number;
  beforeEach(() => {
    store = new FakeStore();
    store.addAccount('karma');
    store.addAccount('pema');
    exchanges = new Map();
    agentRecords = new Map();
    proofs = new Map();
    sent = 0;
    verification = {
      sendProofRequest: jest.fn(async () => {
        const n = ++sent;
        return {
          threadId: `thread-${n}`,
          hostedPageUrl: `https://id.bhutanndi.example/v/hosted-${n}`,
          returnUrl: `${RETURN}?response_code=${code(n)}`
        };
      }),
      // Single-use, like the verification service: anything but pending is used up by the first read.
      exchangeResponseCode: jest.fn(async (responseCode: string) => {
        const result = exchanges.get(responseCode) ?? { status: 'pending' };
        if ('pending' !== result.status) {
          exchanges.set(responseCode, { status: 'expired' });
        }
        return result;
      }),
      agentProofRecord: jest.fn(async (_org: string, id: string) => agentRecords.get(id) ?? {}),
      verifiedProof: jest.fn(async (_org: string, threadId: string) => proofs.get(threadId))
    } as unknown as jest.Mocked<IdentityVerificationGateway>;
    anchoring = {
      anchorVerifiedIdentity: jest.fn(async (userId: string) => {
        Object.assign(store.accounts.get(userId), { verifiedName: NAME, identityAnchoredAt: T0 });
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

  /** The person answered request n in the wallet: the exchange, the agent's record and the proof agree. */
  const answered = (n: number, options: { data?: unknown; isVerified?: boolean; state?: string } = {}): void => {
    exchanges.set(code(n), { status: 'completed', threadId: `thread-${n}`, presentationId: `record-${n}` });
    agentRecords.set(`record-${n}`, {
      threadId: `thread-${n}`,
      state: options.state ?? 'done',
      isVerified: options.isVerified ?? true
    });
    proofs.set(`thread-${n}`, { presentationId: `record-${n}`, proofData: options.data ?? proofData() });
  };

  const codeOf = async (promise: Promise<unknown>): Promise<{ status: number; code: string }> => {
    const error = await promise.then(
      () => null,
      (e) => e
    );
    expect(error).toBeInstanceOf(HttpException);
    return { status: error.getStatus(), code: error.getResponse().code };
  };

  describe('start', () => {
    it('creates the request as Bhutan NDI Studio, returning to Studio, for 5 minutes; returns the hosted page only', async () => {
      const started = await service.start('karma', SESSION, T0);

      expect(started).toEqual({
        id: 'request-1',
        status: ConfirmationStatus.WAITING,
        expiresAt: later(300),
        hostedPageUrl: 'https://id.bhutanndi.example/v/hosted-1'
      });
      const [[orgId, definition, lifetime, redirectUri, goalCode]] = verification.sendProofRequest.mock.calls;
      expect([orgId, lifetime, redirectUri]).toEqual(['studio-verifier', 300, RETURN]);
      // The NDI app checks goal_code against the Trust Registry, so it must be Studio's public DID.
      expect(goalCode).toBe(STUDIO_DID);
      expect(JSON.stringify(definition)).toContain(SCHEMA);
      // The code is kept only as its hash, and never handed to Studio from here.
      expect(store.requests[0]).toMatchObject({
        threadId: 'thread-1',
        sessionId: SESSION,
        responseCodeHash: sha256(code(1))
      });
      expect(JSON.stringify(started)).not.toContain(code(1));
    });

    it('cancels the earlier live request; a double click leaves the newer one live', async () => {
      const first = await service.start('karma', SESSION, T0);
      const [second, third] = await Promise.all([
        service.start('karma', SESSION, T0),
        service.start('karma', SESSION, T0)
      ]);

      expect(store.requests.find((r) => r.id === first.id)?.status).toBe(ConfirmationStatus.CANCELLED);
      const statuses = [second, third].map((r) => store.requests.find((row) => row.id === r.id)?.status);
      expect(statuses.filter((s) => ConfirmationStatus.WAITING === s)).toHaveLength(1);
    });

    it('needs a sign-in session, and is off (503) until configured', async () => {
      expect(await codeOf(service.start('karma', undefined, T0))).toEqual({
        status: 401,
        code: IdentityConfirmationErrorCode.SESSION_REQUIRED
      });
      settings = null;
      expect(await codeOf(service.start('karma', SESSION, T0))).toEqual({
        status: 503,
        code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
      });
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
    });

    it('is not offered to the NDI root account (by its flag) or an account already confirmed', async () => {
      store.addAccount('root');
      store.addAccount('done', { identityAnchoredAt: T0, verifiedName: NAME });

      expect(await codeOf(service.start('root', SESSION, T0))).toMatchObject({ status: 403 });
      expect(await codeOf(service.start('done', SESSION, T0))).toEqual({
        status: 409,
        code: IdentityConfirmationErrorCode.ALREADY_CONFIRMED
      });
      expect(await codeOf(service.start('nobody', SESSION, T0))).toMatchObject({ status: 404 });
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
    });

    it('refuses everyone with 503 while no root account is marked, so root can never be anchored', async () => {
      store.addAccount('root');
      store.rootId = null;

      for (const userId of ['root', 'karma']) {
        expect(await codeOf(service.start(userId, SESSION, T0))).toEqual({
          status: 503,
          code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
        });
      }
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
      expect(store.requests).toHaveLength(0);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('[security] ROOT_ACCOUNT_UNKNOWN'));
    });

    it(`allows ${MAX_STARTS_PER_HOUR} requests an hour per account`, async () => {
      for (let n = 0; MAX_STARTS_PER_HOUR > n; n++) {
        await service.start('karma', SESSION, T0);
      }
      expect(await codeOf(service.start('karma', SESSION, T0))).toMatchObject({ status: 429 });
      expect(await service.start('karma', SESSION, later(3601))).toMatchObject({ status: ConfirmationStatus.WAITING });
    });

    it('refuses with 503, sending nothing, while the verifier organisation has no public DID', async () => {
      store.verifierDids.clear();

      expect(await codeOf(service.start('karma', SESSION, T0))).toEqual({
        status: 503,
        code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
      });
      expect(verification.sendProofRequest).not.toHaveBeenCalled();
      expect(store.requests).toHaveLength(0);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('has no public DID'));
    });

    it('records nothing without a thread, a hosted page and a response_code (e.g. return route not allowlisted)', async () => {
      verification.sendProofRequest.mockRejectedValueOnce({ statusCode: 400, message: 'redirectUri not allowed' });
      verification.sendProofRequest.mockResolvedValueOnce({ threadId: 't', returnUrl: `${RETURN}?response_code=x` });
      verification.sendProofRequest.mockResolvedValueOnce({ threadId: 't', hostedPageUrl: 'h', returnUrl: RETURN });

      for (let n = 0; 3 > n; n++) {
        expect(await codeOf(service.start('karma', SESSION, T0))).toEqual({
          status: 503,
          code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
        });
      }
      expect(store.requests).toHaveLength(0);
    });
  });

  describe('complete', () => {
    it('exchanges the code once, checks the answer with the agent, anchors and shows the verified name', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered(1);

      const view = await service.complete('karma', SESSION, code(1), later(30));

      expect(view).toEqual({ id, status: ConfirmationStatus.CONFIRMED, expiresAt: later(300), verifiedName: NAME });
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledWith('karma', { cid: CID, name: NAME });
      // Idempotent: the same code again answers the outcome without a second exchange or anchor.
      expect(await service.complete('karma', SESSION, code(1), later(40))).toEqual(view);
      expect(verification.exchangeResponseCode).toHaveBeenCalledTimes(1);
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledTimes(1);
    });

    it('checks the code belongs to this account and session before exchanging it, so nobody can use it up', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);

      for (const [userId, sessionId, responseCode] of [
        ['pema', SESSION, code(1)],
        ['karma', 'another-session', code(1)],
        ['karma', SESSION, 'code-unknown']
      ]) {
        expect(await codeOf(service.complete(userId, sessionId, responseCode, later(10)))).toEqual({
          status: 404,
          code: IdentityConfirmationErrorCode.NOT_FOUND
        });
      }
      expect(verification.exchangeResponseCode).not.toHaveBeenCalled();
      expect((await service.complete('karma', SESSION, code(1), later(20))).status).toBe(ConfirmationStatus.CONFIRMED);
    });

    it('refuses a missing or oversized code', async () => {
      for (const bad of ['', '   ', 'x'.repeat(513), undefined]) {
        expect(await codeOf(service.complete('karma', SESSION, bad, T0))).toEqual({
          status: 400,
          code: IdentityConfirmationErrorCode.RESPONSE_CODE_REQUIRED
        });
      }
    });

    it('back before answering: WAITING, and the code still works; past the lifetime and its grace: TIMED_OUT', async () => {
      await service.start('karma', SESSION, T0);
      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.WAITING);
      answered(1);
      expect((await service.complete('karma', SESSION, code(1), later(20))).status).toBe(ConfirmationStatus.CONFIRMED);

      await service.start('pema', SESSION, T0);
      // Within the verification service's 30 s grace (UXD-20) it can still be answered.
      expect((await service.complete('pema', SESSION, code(2), later(320))).status).toBe(ConfirmationStatus.WAITING);
      expect((await service.complete('pema', SESSION, code(2), later(331))).status).toBe(ConfirmationStatus.TIMED_OUT);
    });

    it('an answer sent near the deadline still completes within the grace', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);
      expect((await service.complete('karma', SESSION, code(1), later(325))).status).toBe(ConfirmationStatus.CONFIRMED);
    });

    it('two completes with the same code at once (a refreshed return page) confirm once, never TIMED_OUT', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered(1);

      const results = await Promise.all([
        service.complete('karma', SESSION, code(1), later(10)),
        service.complete('karma', SESSION, code(1), later(10))
      ]);

      for (const result of results) {
        expect([ConfirmationStatus.CONFIRMED, ConfirmationStatus.CHECKING]).toContain(result.status);
      }
      expect(store.requests.find((r) => r.id === id)?.status).toBe(ConfirmationStatus.CONFIRMED);
      expect(verification.exchangeResponseCode).toHaveBeenCalledTimes(2);
      // Whichever call came second, completing again shows the outcome.
      expect((await service.complete('karma', SESSION, code(1), later(12))).status).toBe(ConfirmationStatus.CONFIRMED);
    });

    it('an "expired" exchange after another call recorded its proof record follows that record', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      answered(1);
      // The other call exchanged the code and recorded the proof record, but hasn't finished yet.
      exchanges.set(code(1), { status: 'expired' });
      const stale = { ...store.requests.find((r) => r.id === id) };
      await store.markChecking(id, 'record-1');
      jest.spyOn(store, 'findByResponseCode').mockResolvedValueOnce(stale);

      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.CONFIRMED);
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledTimes(1);
    });

    it('an "expired" exchange with nothing recorded yet answers CHECKING inside the grace, TIMED_OUT after it', async () => {
      await service.start('karma', SESSION, T0);
      exchanges.set(code(1), { status: 'expired' });
      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.CHECKING);

      await service.start('pema', SESSION, T0);
      exchanges.set(code(2), { status: 'expired' });
      expect((await service.complete('pema', SESSION, code(2), later(331))).status).toBe(ConfirmationStatus.TIMED_OUT);
    });

    it('declined and failed answers end the request without anchoring', async () => {
      const outcomes: [ExchangedResponseCode, ConfirmationStatus][] = [
        [{ status: 'failed', reason: 'declined', threadId: 'thread-1' }, ConfirmationStatus.DECLINED],
        [{ status: 'failed', threadId: 'thread-2' }, ConfirmationStatus.FAILED],
        [{ status: 'something-new' }, ConfirmationStatus.FAILED]
      ];
      for (const [n, [exchange, expected]] of outcomes.entries()) {
        await service.start('karma', SESSION, T0);
        exchanges.set(code(n + 1), exchange);
        expect((await service.complete('karma', SESSION, code(n + 1), later(10))).status).toBe(expected);
      }
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('while the agent is still verifying: CHECKING, and completing again finishes without a second exchange', async () => {
      await service.start('karma', SESSION, T0);
      answered(1, { state: 'presentation-received' });

      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.CHECKING);
      agentRecords.set('record-1', { threadId: 'thread-1', state: 'done', isVerified: true });
      expect((await service.complete('karma', SESSION, code(1), later(15))).status).toBe(ConfirmationStatus.CONFIRMED);
      expect(verification.exchangeResponseCode).toHaveBeenCalledTimes(1);
    });

    it('an outage after the exchange: 503, nothing saved, and completing again resumes without the used-up code', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);
      verification.agentProofRecord.mockRejectedValueOnce({ statusCode: 502 });
      expect(await codeOf(service.complete('karma', SESSION, code(1), later(10)))).toEqual({
        status: 503,
        code: IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE
      });

      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new ServiceUnavailableException({ code: IdentityAnchorErrorCode.KEY_UNAVAILABLE, message: 'later' })
      );
      expect(await codeOf(service.complete('karma', SESSION, code(1), later(15)))).toMatchObject({ status: 503 });

      expect((await service.complete('karma', SESSION, code(1), later(20))).status).toBe(ConfirmationStatus.CONFIRMED);
      expect(verification.exchangeResponseCode).toHaveBeenCalledTimes(1);
    });

    it('the exchange store unreachable: 503 and the code is not used up', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);
      verification.exchangeResponseCode.mockRejectedValueOnce({ statusCode: 503 });

      expect(await codeOf(service.complete('karma', SESSION, code(1), later(10)))).toMatchObject({ status: 503 });
      expect((await service.complete('karma', SESSION, code(1), later(20))).status).toBe(ConfirmationStatus.CONFIRMED);
    });

    it('refused answers are FAILED or NOT_CITIZENSHIP_ID, never saying which check failed', async () => {
      const cases: [Parameters<typeof answered>[1], ConfirmationStatus][] = [
        [{ isVerified: false }, ConfirmationStatus.FAILED],
        [{ data: proofData({}, 'did:ethr:self-issued') }, ConfirmationStatus.FAILED],
        [{ data: proofData({ 'ID Type': 'WorkPermit' }) }, ConfirmationStatus.NOT_CITIZENSHIP_ID],
        [{ data: proofData({}, ISSUER, 'did:key:z6MkSomeoneElse') }, ConfirmationStatus.FAILED],
        [{ state: 'declined' }, ConfirmationStatus.DECLINED]
      ];
      for (const [n, [options, expected]] of cases.entries()) {
        const { id } = await service.start('karma', SESSION, T0);
        answered(n + 1, options);
        expect(await service.complete('karma', SESSION, code(n + 1), later(10))).toEqual({
          id,
          status: expected,
          expiresAt: later(300)
        });
      }
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('an identity linked to another account is ALREADY_USED; a retired-key account is FAILED', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);
      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new ConflictException({ code: IdentityAnchorErrorCode.IDENTITY_IN_USE, message: 'in use' })
      );
      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(
        ConfirmationStatus.ALREADY_USED
      );

      await service.start('pema', SESSION, T0);
      answered(2);
      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new ConflictException({ code: IdentityAnchorErrorCode.RECONFIRMATION_REQUIRED, message: 'reconfirm' })
      );
      expect((await service.complete('pema', SESSION, code(2), later(10))).status).toBe(ConfirmationStatus.FAILED);
    });

    it('logs why the identity anchor refused an answer, without the CID or the name', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);
      anchoring.anchorVerifiedIdentity.mockRejectedValueOnce(
        new BadRequestException({ code: IdentityAnchorErrorCode.INVALID_PROOF, message: 'invalid' })
      );

      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.FAILED);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`refused by the identity anchor: ${IdentityAnchorErrorCode.INVALID_PROOF}`)
      );
      const logged = JSON.stringify(logger.warn.mock.calls);
      for (const secret of [CID, NAME]) {
        expect(logged).not.toContain(secret);
      }
    });
  });

  describe('a forged webhook or code is never trusted', () => {
    it('a Foundational ID replayed from another wallet fails, is logged as a security event, and anchors nothing', async () => {
      const replayer = 'did:key:z6MkSomeoneElse';
      await service.start('karma', SESSION, T0);
      answered(1, { data: proofData({}, ISSUER, replayer) });

      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.FAILED);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`[security] ${IDENTITY_PROOF_NOT_HOLDER_EVENT}: scan `)
      );
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
      const logged = JSON.stringify(logger.warn.mock.calls);
      for (const secret of [CID, HOLDER, replayer]) {
        expect(logged).not.toContain(secret);
      }
    });

    it('a completed exchange for another thread fails and is logged as a security event', async () => {
      await service.start('karma', SESSION, T0);
      exchanges.set(code(1), { status: 'completed', threadId: 'thread-99', presentationId: 'record-99' });

      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.FAILED);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`[security] ${IDENTITY_PROOF_MISMATCH_EVENT}`));
      expect(verification.agentProofRecord).not.toHaveBeenCalled();
    });

    it('an exchange naming the verified proof record of another request fails: the agent record has another thread', async () => {
      await service.start('pema', SESSION, T0);
      answered(1);
      expect((await service.complete('pema', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.CONFIRMED);

      await service.start('karma', SESSION, T0);
      exchanges.set(code(2), { status: 'completed', threadId: 'thread-2', presentationId: 'record-1' });
      expect((await service.complete('karma', SESSION, code(2), later(20))).status).toBe(ConfirmationStatus.FAILED);
      expect(anchoring.anchorVerifiedIdentity).toHaveBeenCalledTimes(1);
    });

    it('a proof read from a different record than the agent confirmed fails', async () => {
      await service.start('karma', SESSION, T0);
      answered(1);
      proofs.set('thread-1', { presentationId: 'record-other', proofData: proofData() });

      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.FAILED);
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });
  });

  describe('status and cancel', () => {
    it('status: whether the account is confirmed, and the latest request in this session', async () => {
      expect(await service.status('karma', SESSION, T0)).toEqual({ identityConfirmed: false, latest: null });

      const { id } = await service.start('karma', SESSION, T0);
      expect(await service.status('karma', SESSION, later(10))).toEqual({
        identityConfirmed: false,
        latest: { id, status: ConfirmationStatus.WAITING, expiresAt: later(300) }
      });
      expect((await service.status('karma', 'another-session', later(10))).latest).toBeNull();

      answered(1);
      await service.complete('karma', SESSION, code(1), later(20));
      expect(await service.status('karma', SESSION, later(30))).toMatchObject({
        identityConfirmed: true,
        verifiedName: NAME,
        latest: { id, status: ConfirmationStatus.CONFIRMED, verifiedName: NAME }
      });
      expect(await codeOf(service.status('karma', undefined, T0))).toMatchObject({ status: 401 });
    });

    it('status: an unanswered request reads as TIMED_OUT only past its lifetime and the 30 s grace', async () => {
      await service.start('karma', SESSION, T0);
      expect((await service.status('karma', SESSION, later(320))).latest?.status).toBe(ConfirmationStatus.WAITING);
      expect((await service.status('karma', SESSION, later(331))).latest?.status).toBe(ConfirmationStatus.TIMED_OUT);
    });

    it('cancel: a cancelled request can no longer confirm the account, even with its code', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      expect((await service.cancel('karma', SESSION, id, later(5))).status).toBe(ConfirmationStatus.CANCELLED);
      expect((await service.cancel('karma', SESSION, id, later(6))).status).toBe(ConfirmationStatus.CANCELLED);

      answered(1);
      expect((await service.complete('karma', SESSION, code(1), later(10))).status).toBe(ConfirmationStatus.CANCELLED);
      expect(verification.exchangeResponseCode).not.toHaveBeenCalled();
      expect(anchoring.anchorVerifiedIdentity).not.toHaveBeenCalled();
    });

    it('cancel: only the session that started the request; a finished request is left as it is', async () => {
      const { id } = await service.start('karma', SESSION, T0);
      expect(await codeOf(service.cancel('karma', 'another-session', id, T0))).toMatchObject({ status: 404 });
      expect(await codeOf(service.cancel('pema', SESSION, id, T0))).toMatchObject({ status: 404 });

      answered(1);
      await service.complete('karma', SESSION, code(1), later(10));
      expect((await service.cancel('karma', SESSION, id, later(20))).status).toBe(ConfirmationStatus.CONFIRMED);
    });
  });

  it('never puts the CID or a response_code in a log line, a response or an error', async () => {
    const seen: unknown[] = [];
    seen.push(await service.start('karma', SESSION, T0));
    answered(1, { data: proofData({ 'ID Type': 'Passport' }) });
    seen.push(await service.complete('karma', SESSION, code(1), later(10)));
    seen.push(await service.start('karma', SESSION, T0));
    answered(2);
    seen.push(await service.complete('karma', SESSION, code(2), later(10)));
    seen.push(await service.status('karma', SESSION, later(20)));
    verification.sendProofRequest.mockRejectedValueOnce({ message: `agent echoed ${CID}` });
    seen.push(await service.start('pema', SESSION, T0).catch((e) => e.getResponse()));

    const everything = JSON.stringify([seen, logger.log.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    expect(everything).not.toContain(CID);
    expect(everything).not.toContain(code(1));
    expect(everything).not.toContain(code(2));
  });
});
