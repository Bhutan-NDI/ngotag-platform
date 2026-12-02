import {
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
import { randomUUID } from 'crypto';
import { isNdiRootAccountEmail } from '@credebl/common/platform-accounts';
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

/** Scans one account may start in an hour; each one creates a proof request in the agent. */
export const MAX_STARTS_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;
const LIFETIME_MS = PROOF_REQUEST_LIFETIME_SECONDS * 1000;

/** Proof record states (Credo) that end the exchange. */
const AGENT_DONE = 'done';
const AGENT_REFUSED = new Set(['abandoned', 'declined']);
const AGENT_ANSWERED = new Set([AGENT_DONE, ...AGENT_REFUSED]);
const AGENT_RECEIVED = 'presentation-received';

/** Stable event names for the security log, so they can be searched and alerted on. */
export const IDENTITY_PROOF_MISMATCH_EVENT = 'IDENTITY_PROOF_RECORD_MISMATCH';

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
 * "Confirm your identity" (ADR-001 Decision 5, Amendment 1; UX-EW-01 SCR-ONB-06): one NDI-wallet scan
 * that ties a personal account to one citizen.
 *
 * `start` asks for the Foundational ID through the NDI verification organisation and returns the QR link;
 * the screen then polls `status`. Each poll looks for the wallet's answer and, once there is one, confirms
 * it with the agent itself (the verification webhook is unauthenticated), checks the credential, and
 * writes the anchor through IdentityAnchoringService, the only place an anchor is written.
 *
 * Nothing here logs or returns the CID or the proof.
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
    // ADR-001 Decision 6: never offered to role accounts such as the NDI root account.
    if (isNdiRootAccountEmail(account.email)) {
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

    let sent;
    try {
      sent = await this.verification.sendProofRequest(
        settings.verifierOrgId,
        identityPresentationDefinition(settings, randomUUID()),
        PROOF_REQUEST_LIFETIME_SECONDS
      );
    } catch (error) {
      this.logger.error(`Confirm your identity: proof request not sent for user ${userId}: ${errorName(error)}`);
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }
    if (!sent?.threadId || !sent?.invitationUrl) {
      this.logger.error(`Confirm your identity: the agent returned no thread or link for user ${userId}`);
      throw this.error(ServiceUnavailableException, IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE);
    }

    const expiresAt = new Date(now.getTime() + LIFETIME_MS);
    const request = await this.store.create({ userId, sessionId, threadId: sent.threadId, expiresAt });
    await this.store.cancelEarlierLive(request, LIVE_STATUSES, now);
    this.logger.log(`Confirm your identity: scan ${request.id} started for user ${userId}`);

    return {
      id: request.id,
      status: ConfirmationStatus.WAITING,
      expiresAt,
      invitationUrl: sent.invitationUrl,
      deepLinkUrl: sent.deepLinkUrl
    };
  }

  async status(userId: string, sessionId: string, id: string, now: Date = new Date()): Promise<ConfirmationView> {
    const request = await this.store.find(id, userId);
    // Another session of the same account sees nothing: the scan is tied to the session that started it.
    if (!request || !sessionId || request.sessionId !== sessionId) {
      throw this.error(NotFoundException, IdentityConfirmationErrorCode.NOT_FOUND);
    }
    if (FINAL.has(request.status)) {
      return this.view(request, request.status);
    }

    const settings = this.settings();
    const answer = await this.store.findWalletAnswer(request.threadId, settings.verifierOrgId);
    if (answer?.presentationId && AGENT_ANSWERED.has(answer.state ?? '')) {
      const settled = await this.settle(request, answer.presentationId, settings, now);
      if (settled) {
        return settled;
      }
    }

    if (now > request.expiresAt) {
      return this.finish(request, ConfirmationStatus.TIMED_OUT, now);
    }
    return this.view(request, AGENT_RECEIVED === answer?.state ? ConfirmationStatus.CHECKING : request.status);
  }

  /**
   * Acts on an answer, after confirming it with the agent. Returns null to keep waiting: the agent has not
   * finished, or the record named by the webhook is not this scan's (logged as a security event).
   */
  private async settle(
    request: ConfirmationRequest,
    proofRecordId: string,
    settings: IdentityProofSettings,
    now: Date
  ): Promise<ConfirmationView | null> {
    const record = await this.unavailableOnError(
      () => this.verification.agentProofRecord(settings.verifierOrgId, proofRecordId),
      request
    );
    if (record?.threadId !== request.threadId) {
      this.logger.warn(
        `[security] ${IDENTITY_PROOF_MISMATCH_EVENT}: scan ${request.id} for user ${request.userId} ` +
          `was pointed at proof record ${proofRecordId}, which belongs to another thread`
      );
      return null;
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
      return null;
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
      return null;
    }

    const identity = readIdentityFromProof(proof.proofData, settings);
    if ('refused' in identity) {
      this.logger.warn(`Confirm your identity: scan ${request.id} refused: ${identity.refused}`);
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
        return this.finish(request, ConfirmationStatus.FAILED, now);
      }
      // The key is unavailable, or something unexpected: nothing was saved and the scan stays live,
      // so the next poll tries again until the request expires.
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
        'Confirm your identity is not configured: set IDENTITY_VERIFIER_ORG_ID, IDENTITY_PROOF_SCHEMA_URL and IDENTITY_PROOF_ISSUER_DIDS'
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
