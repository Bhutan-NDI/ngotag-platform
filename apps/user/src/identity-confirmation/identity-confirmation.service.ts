import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { IdentityAnchorErrorCode, IdentityAnchoringService } from '../identity-anchor/identity-anchoring.service';
import {
  IdentityProofSettings,
  IDENTITY_PROOF_SETTINGS,
  PROOF_REQUEST_LIFETIME_SECONDS,
  identityPresentationDefinition,
  readIdentityFromProof
} from './identity-proof';
import {
  ConfirmationRequest,
  ConfirmationStatus,
  ConfirmationStatusView,
  ConfirmationView,
  IDENTITY_CONFIRMATION_MESSAGES,
  IDENTITY_CONFIRMATION_STORE,
  IDENTITY_VERIFICATION_GATEWAY,
  IdentityConfirmationErrorCode,
  IdentityConfirmationStore,
  IdentityVerificationGateway,
  LIVE_STATUSES,
  StartedConfirmation
} from './identity-confirmation.types';

/** Requests one account may start in an hour; each one creates a proof request in the agent. */
export const MAX_STARTS_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;
const LIFETIME_MS = PROOF_REQUEST_LIFETIME_SECONDS * 1000;
/**
 * The verification service keeps a response_code session this long past the request's deadline
 * (REQUEST_DEADLINE_GRACE_SECONDS), so an answer sent near the end can still complete (UXD-20). A request is
 * only treated as timed out after it.
 */
export const RESPONSE_CODE_GRACE_MS = 30 * 1000;

const pastGrace = (request: ConfirmationRequest, now: Date): boolean =>
  now.getTime() > request.expiresAt.getTime() + RESPONSE_CODE_GRACE_MS;

/** Proof record states (Credo) that end the exchange. */
const AGENT_DONE = 'done';
const AGENT_REFUSED = new Set(['abandoned', 'declined']);

/** What the verification service's response_code exchange answers (`ResponseCodeStatus`). */
const CODE_PENDING = 'pending';
const CODE_COMPLETED = 'completed';
const CODE_FAILED = 'failed';
const CODE_EXPIRED = 'expired';
const MAX_RESPONSE_CODE_LENGTH = 512;

const hashOf = (responseCode: string): string => createHash('sha256').update(responseCode).digest('hex');

/** The response_code the verification service put on Studio's return URL. */
function responseCodeIn(returnUrl: string | undefined): string | undefined {
  try {
    return new URL(returnUrl ?? '').searchParams.get('response_code') || undefined;
  } catch {
    return undefined;
  }
}

/** Stable event names for the security log, so they can be searched and alerted on. */
export const IDENTITY_PROOF_MISMATCH_EVENT = 'IDENTITY_PROOF_RECORD_MISMATCH';
/** A Foundational ID presented by someone other than the person it was issued to (a replayed credential). */
export const IDENTITY_PROOF_NOT_HOLDER_EVENT = 'IDENTITY_PROOF_NOT_HOLDER';

/** Only a code or name: errors from the agent can carry proof data. */
function errorName(error: unknown): string {
  const e = error as { code?: unknown; statusCode?: unknown; status?: unknown; name?: unknown };
  return String(e?.code ?? e?.statusCode ?? e?.status ?? e?.name ?? 'unknown error');
}

function anchorErrorCode(error: unknown): string | undefined {
  if (error instanceof HttpException) {
    return (error.getResponse() as { code?: string })?.code;
  }
  return undefined;
}

const FINAL = new Set<ConfirmationStatus>(
  Object.values(ConfirmationStatus).filter((status) => !LIVE_STATUSES.includes(status))
);

/**
 * "Confirm your identity" (ADR-001 Decision 5, Amendment 1, items 8-11; FLOW-ONB-02 0.9 §7.2; UX-EW-01
 * SCR-ONB-06): one NDI-wallet answer that ties a personal account to one citizen, through the NDI Hosted
 * Verification page.
 *
 * - `start` creates the proof request internally as Bhutan NDI Studio, with Studio's return route as the
 *   redirectUri, and returns hostedPageUrl.
 * - `complete` takes the response_code Studio gets back. The code must belong to a request this account
 *   started in this session, checked before it is exchanged, so nobody can use up someone else's code. The
 *   exchange is single-use; the answer is then confirmed with the agent itself (the verification webhook is
 *   unauthenticated), the credential is checked here, and IdentityAnchoringService writes the anchor.
 * - `status` says whether the account is confirmed and how its latest request stands; a returned `error`
 *   is only a hint (HVP-DL DL-019).
 * - `cancel` ends a request, so a QR code left on screen can no longer confirm the account.
 *
 * Nothing here logs or returns the CID, the proof or the response_code.
 */
@Injectable()
export class IdentityConfirmationService {
  constructor(
    @Inject(IDENTITY_CONFIRMATION_STORE) private readonly store: IdentityConfirmationStore,
    @Inject(IDENTITY_VERIFICATION_GATEWAY) private readonly verification: IdentityVerificationGateway,
    private readonly anchoring: IdentityAnchoringService,
    private readonly logger: Logger,
    @Inject(IDENTITY_PROOF_SETTINGS) private readonly settingsFrom: () => IdentityProofSettings | null
  ) {}

  async start(userId: string, sessionId: string, now: Date = new Date()): Promise<StartedConfirmation> {
    const settings = this.settings();
    // The proof is tied to the signed-in session that asked for it (Kinzang, 2 Dec; SCR-ONB-06 task).
    if (!sessionId) {
      throw this.error(UnauthorizedException, IdentityConfirmationErrorCode.SESSION_REQUIRED);
    }
    const account = await this.store.loadAccount(userId);
    if (!account) {
      throw this.error(NotFoundException, IdentityConfirmationErrorCode.ACCOUNT_NOT_FOUND);
    }
    // ADR-001 Decision 6: never offered to role accounts such as the NDI root account. Until an operator
    // marks the root account (user.isRootAccount), this service can't recognise it, and root could then be
    // anchored and pass P9 on the invitation actions (Dev's review). Fail closed until it is marked.
    const rootAccountId = await this.store.rootAccountId();
    if (!rootAccountId) {
      this.logger.error(
        `[security] ROOT_ACCOUNT_UNKNOWN: no account is marked as the NDI root account (user.isRootAccount); ` +
          `Confirm your identity refused for user ${userId}`
      );
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }
    if (account.id === rootAccountId) {
      throw this.error(ForbiddenException, IdentityConfirmationErrorCode.ROLE_ACCOUNT);
    }
    if (account.identityAnchoredAt) {
      throw this.error(ConflictException, IdentityConfirmationErrorCode.ALREADY_CONFIRMED);
    }
    if ((await this.store.countStartedSince(userId, new Date(now.getTime() - HOUR_MS))) >= MAX_STARTS_PER_HOUR) {
      throw new HttpException(
        {
          code: IdentityConfirmationErrorCode.TOO_MANY_REQUESTS,
          message: IDENTITY_CONFIRMATION_MESSAGES[IdentityConfirmationErrorCode.TOO_MANY_REQUESTS]
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }

    // The NDI app checks the request's goal_code (the verifier's public DID) against the Trust Registry and
    // refuses it otherwise, so a verifier without one is a set-up error: refuse before anything is sent.
    const verifierDid = await this.store.verifierPublicDid(settings.verifierOrgId);
    if (!verifierDid) {
      this.logger.error(
        `Confirm your identity: the verifier organisation (IDENTITY_VERIFIER_ORG_ID) has no public DID; ` +
          `proof request not sent for user ${userId}`
      );
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }

    let sent;
    try {
      sent = await this.verification.sendProofRequest(
        settings.verifierOrgId,
        identityPresentationDefinition(settings, randomUUID()),
        PROOF_REQUEST_LIFETIME_SECONDS,
        settings.returnUri,
        verifierDid
      );
    } catch (error) {
      // Includes a return route missing from Bhutan NDI Studio's allowlist: a set-up error, not the person's.
      this.logger.error(`Confirm your identity: proof request not sent for user ${userId}: ${errorName(error)}`);
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }
    const responseCode = responseCodeIn(sent?.returnUrl);
    if (!sent?.threadId || !sent?.hostedPageUrl || !responseCode) {
      this.logger.error(
        `Confirm your identity: no thread, hosted page or response_code for user ${userId} ` +
          '(is HOSTED_PAGE_BASE_URL set for the verification service?)'
      );
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }

    const expiresAt = new Date(now.getTime() + LIFETIME_MS);
    const request = await this.store.create({
      userId,
      sessionId,
      threadId: sent.threadId,
      responseCodeHash: hashOf(responseCode),
      expiresAt
    });
    await this.store.cancelEarlierLive(request, LIVE_STATUSES, now);
    this.logger.log(`Confirm your identity: request ${request.id} started for user ${userId}`);

    return { id: request.id, status: ConfirmationStatus.WAITING, expiresAt, hostedPageUrl: sent.hostedPageUrl };
  }

  /**
   * The person is back from the hosted page with a response_code. Idempotent: a finished request answers
   * its outcome, and one whose code was exchanged but not finished (an outage) resumes without the code.
   */
  async complete(
    userId: string,
    sessionId: string,
    responseCode: string,
    now: Date = new Date()
  ): Promise<ConfirmationView> {
    if (!sessionId) {
      throw this.error(UnauthorizedException, IdentityConfirmationErrorCode.SESSION_REQUIRED);
    }
    if ('string' !== typeof responseCode || !responseCode.trim() || responseCode.length > MAX_RESPONSE_CODE_LENGTH) {
      throw this.error(BadRequestException, IdentityConfirmationErrorCode.RESPONSE_CODE_REQUIRED);
    }
    // Bound to this account and session before the single-use exchange (ADR-001 item 11).
    const request = await this.store.findByResponseCode(hashOf(responseCode.trim()), userId);
    if (!request || request.sessionId !== sessionId) {
      throw this.error(NotFoundException, IdentityConfirmationErrorCode.NOT_FOUND);
    }
    if (FINAL.has(request.status)) {
      return this.view(request, request.status);
    }
    const settings = this.settings();

    let { proofRecordId } = request;
    if (!proofRecordId) {
      const exchanged = await this.unavailableOnError(
        () => this.verification.exchangeResponseCode(responseCode.trim()),
        request
      );
      switch (exchanged?.status) {
        case CODE_PENDING:
          // Not answered yet, and the code is not used up: the person came back early.
          return pastGrace(request, now)
            ? this.finish(request, ConfirmationStatus.TIMED_OUT, now)
            : this.view(request, request.status);
        case CODE_EXPIRED:
          return this.afterUsedOrExpiredCode(request, settings, now);
        case CODE_FAILED:
          return this.finish(
            request,
            'declined' === exchanged.reason ? ConfirmationStatus.DECLINED : ConfirmationStatus.FAILED,
            now
          );
        case CODE_COMPLETED:
          if (exchanged.threadId !== request.threadId || !exchanged.presentationId) {
            this.logger.warn(
              `[security] ${IDENTITY_PROOF_MISMATCH_EVENT}: request ${request.id} for user ${request.userId} ` +
                'exchanged a response_code that does not answer its own proof request'
            );
            return this.finish(request, ConfirmationStatus.FAILED, now);
          }
          proofRecordId = exchanged.presentationId;
          await this.store.markChecking(request.id, proofRecordId);
          break;
        default:
          this.logger.warn(`Confirm your identity: request ${request.id}: unexpected exchange answer`);
          return this.finish(request, ConfirmationStatus.FAILED, now);
      }
    }
    return this.settle(request, proofRecordId, settings, now);
  }

  /** Whether the account is confirmed, and how its latest request in this session stands. */
  async status(userId: string, sessionId: string, now: Date = new Date()): Promise<ConfirmationStatusView> {
    if (!sessionId) {
      throw this.error(UnauthorizedException, IdentityConfirmationErrorCode.SESSION_REQUIRED);
    }
    const [account, latest] = await Promise.all([
      this.store.loadAccount(userId),
      this.store.findLatest(userId, sessionId)
    ]);
    if (!account) {
      throw this.error(NotFoundException, IdentityConfirmationErrorCode.ACCOUNT_NOT_FOUND);
    }
    let latestView: ConfirmationView | null = null;
    if (latest) {
      // An unexchanged request past its lifetime can no longer be answered.
      latestView =
        ConfirmationStatus.WAITING === latest.status && pastGrace(latest, now)
          ? await this.finish(latest, ConfirmationStatus.TIMED_OUT, now)
          : await this.view(latest, latest.status);
    }
    const view: ConfirmationStatusView = { identityConfirmed: Boolean(account.identityAnchoredAt), latest: latestView };
    if (account.identityAnchoredAt && account.verifiedName) {
      view.verifiedName = account.verifiedName;
    }
    return view;
  }

  /** Ends a live request started in this session; a finished one is left as it is. */
  async cancel(userId: string, sessionId: string, id: string, now: Date = new Date()): Promise<ConfirmationView> {
    const request = await this.store.find(id, userId);
    if (!request || !sessionId || request.sessionId !== sessionId) {
      throw this.error(NotFoundException, IdentityConfirmationErrorCode.NOT_FOUND);
    }
    if (FINAL.has(request.status)) {
      return this.view(request, request.status);
    }
    this.logger.log(`Confirm your identity: request ${request.id} cancelled by user ${userId}`);
    return this.finish(request, ConfirmationStatus.CANCELLED, now);
  }

  /**
   * The exchange answered `expired`. Before its deadline and grace that can only mean the code was just used
   * by another `complete` of the same request (a refreshed return page, a double-run effect), so this call
   * must not end the request: it follows that call's exchange if it is recorded, or answers CHECKING so the
   * screen calls again. Only past the grace is it a real timeout.
   */
  private async afterUsedOrExpiredCode(
    request: ConfirmationRequest,
    settings: IdentityProofSettings,
    now: Date
  ): Promise<ConfirmationView> {
    const current = (await this.store.find(request.id, request.userId)) ?? request;
    if (FINAL.has(current.status)) {
      return this.view(current, current.status);
    }
    if (current.proofRecordId) {
      return this.settle(current, current.proofRecordId, settings, now);
    }
    return pastGrace(current, now)
      ? this.finish(current, ConfirmationStatus.TIMED_OUT, now)
      : this.view(current, ConfirmationStatus.CHECKING);
  }

  /**
   * Acts on an exchanged answer, after confirming it with the agent itself: the response_code session is
   * written from the unauthenticated webhook, so it is never trusted on its own. Answers CHECKING while the
   * agent is still verifying; `complete` again finishes it.
   */
  private async settle(
    request: ConfirmationRequest,
    proofRecordId: string,
    settings: IdentityProofSettings,
    now: Date
  ): Promise<ConfirmationView> {
    const record = await this.unavailableOnError(
      () => this.verification.agentProofRecord(settings.verifierOrgId, proofRecordId),
      request
    );
    if (record?.threadId !== request.threadId) {
      this.logger.warn(
        `[security] ${IDENTITY_PROOF_MISMATCH_EVENT}: scan ${request.id} for user ${request.userId} ` +
          `was pointed at proof record ${proofRecordId}, which belongs to another thread`
      );
      return this.finish(request, ConfirmationStatus.FAILED, now);
    }
    if (AGENT_REFUSED.has(record.state ?? '')) {
      // An unanswered request the agent gave up on reads as a timeout, not a refusal.
      return this.finish(
        request,
        now > request.expiresAt ? ConfirmationStatus.TIMED_OUT : ConfirmationStatus.DECLINED,
        now
      );
    }
    if (AGENT_DONE !== record.state) {
      return this.view(request, ConfirmationStatus.CHECKING);
    }
    if (true !== record.isVerified) {
      this.logger.warn(`Confirm your identity: scan ${request.id} answered with a proof that did not verify`);
      return this.finish(request, ConfirmationStatus.FAILED, now);
    }

    const proof = await this.unavailableOnError(
      () => this.verification.verifiedProof(settings.verifierOrgId, request.threadId),
      request
    );
    if (proof?.presentationId !== proofRecordId) {
      this.logger.warn(
        `[security] ${IDENTITY_PROOF_MISMATCH_EVENT}: scan ${request.id} for user ${request.userId} ` +
          `read a proof from a different record than the agent confirmed`
      );
      return this.finish(request, ConfirmationStatus.FAILED, now);
    }

    const identity = readIdentityFromProof(proof.proofData, settings);
    if ('refused' in identity) {
      this.logger.warn(
        'NOT_THE_HOLDER' === identity.refused
          ? `[security] ${IDENTITY_PROOF_NOT_HOLDER_EVENT}: scan ${request.id} for user ${request.userId} ` +
              'presented a Foundational ID issued to someone else'
          : `Confirm your identity: scan ${request.id} refused: ${identity.refused}`
      );
      return this.finish(
        request,
        'NOT_CITIZENSHIP_ID' === identity.refused ? ConfirmationStatus.NOT_CITIZENSHIP_ID : ConfirmationStatus.FAILED,
        now
      );
    }

    try {
      await this.anchoring.anchorVerifiedIdentity(request.userId, { cid: identity.cid, name: identity.name });
    } catch (error) {
      const code = anchorErrorCode(error);
      if (IdentityAnchorErrorCode.IDENTITY_IN_USE === code) {
        return this.finish(request, ConfirmationStatus.ALREADY_USED, now);
      }
      if (
        IdentityAnchorErrorCode.INVALID_PROOF === code ||
        IdentityAnchorErrorCode.RECONFIRMATION_REQUIRED === code ||
        IdentityAnchorErrorCode.ACCOUNT_ALREADY_CONFIRMED === code
      ) {
        // The code only: never the CID or the name.
        this.logger.warn(`Confirm your identity: scan ${request.id} refused by the identity anchor: ${code}`);
        return this.finish(request, ConfirmationStatus.FAILED, now);
      }
      // The key is unavailable, or something unexpected: nothing was saved and the request stays CHECKING,
      // so calling complete again resumes it.
      throw error;
    }
    return this.finish(request, ConfirmationStatus.CONFIRMED, now);
  }

  /** Records the final status once; if another poll got there first, shows what it recorded. */
  private async finish(request: ConfirmationRequest, to: ConfirmationStatus, now: Date): Promise<ConfirmationView> {
    if (await this.store.finish(request.id, LIVE_STATUSES, to, now)) {
      return this.view(request, to);
    }
    const current = await this.store.find(request.id, request.userId);
    return this.view(request, current?.status ?? to);
  }

  private async view(request: ConfirmationRequest, status: ConfirmationStatus): Promise<ConfirmationView> {
    const view: ConfirmationView = { id: request.id, status, expiresAt: request.expiresAt };
    if (ConfirmationStatus.CONFIRMED === status) {
      view.verifiedName = (await this.store.loadAccount(request.userId))?.verifiedName ?? undefined;
    }
    return view;
  }

  private settings(): IdentityProofSettings {
    const settings = this.settingsFrom();
    if (!settings) {
      this.logger.error(
        'Confirm your identity is not configured: set IDENTITY_VERIFIER_ORG_ID, IDENTITY_PROOF_SCHEMA_URL, ' +
          'IDENTITY_PROOF_ISSUER_DIDS and IDENTITY_RETURN_URI'
      );
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }
    return settings;
  }

  private async unavailableOnError<T>(call: () => Promise<T>, request: ConfirmationRequest): Promise<T> {
    try {
      return await call();
    } catch (error) {
      this.logger.error(`Confirm your identity: could not read the answer to scan ${request.id}: ${errorName(error)}`);
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }
  }

  private error(ExceptionType: new (body: object) => Error, code: IdentityConfirmationErrorCode): Error {
    return new ExceptionType({ code, message: IDENTITY_CONFIRMATION_MESSAGES[code] });
  }
}
