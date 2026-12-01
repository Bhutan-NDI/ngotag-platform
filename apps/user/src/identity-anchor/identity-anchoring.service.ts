import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException
} from '@nestjs/common';
import {
  IDENTITY_ANCHOR_KEY_PROVIDER,
  IdentityAnchorKeyProvider,
  IdentityAnchorKeyUnavailableError,
  InvalidCitizenshipIdError,
  computeIdentityAnchors
} from '@credebl/identity-anchor';
import { UserRepository } from '../../repositories/user.repository';

/**
 * Stable codes the "Confirm your identity" screen maps to its states
 * (approved, identity already used by another account, …).
 */
export enum IdentityAnchorErrorCode {
  INVALID_PROOF = 'IDENTITY_INVALID_PROOF',
  IDENTITY_IN_USE = 'IDENTITY_IN_USE_BY_ANOTHER_ACCOUNT',
  ACCOUNT_ALREADY_CONFIRMED = 'ACCOUNT_ALREADY_CONFIRMED',
  ACCOUNT_NOT_FOUND = 'ACCOUNT_NOT_FOUND',
  KEY_UNAVAILABLE = 'IDENTITY_SERVICE_UNAVAILABLE'
}

/** Attributes revealed by the NDI-wallet proof: CID and name only (ADR-001 Decision 3). */
export interface VerifiedIdentityAttributes {
  cid: unknown;
  name: unknown;
}

export interface IdentityAnchorResult {
  status: 'CONFIRMED' | 'ALREADY_CONFIRMED';
  verifiedName?: string;
}

const MAX_NAME_LENGTH = 500;

const MESSAGES: Record<IdentityAnchorErrorCode, string> = {
  [IdentityAnchorErrorCode.INVALID_PROOF]: 'The identity proof was incomplete or invalid',
  [IdentityAnchorErrorCode.IDENTITY_IN_USE]: 'This identity is already confirmed on another account',
  [IdentityAnchorErrorCode.ACCOUNT_ALREADY_CONFIRMED]: 'This account is already confirmed to a different identity',
  [IdentityAnchorErrorCode.ACCOUNT_NOT_FOUND]: 'Account not found',
  [IdentityAnchorErrorCode.KEY_UNAVAILABLE]: 'Identity confirmation is temporarily unavailable'
};

/**
 * Ties a personal account to one citizen (Flow 1 Part 2, ADR-001 Decisions 2, 3, 5, 6).
 *
 * The CID is used to compute the anchor and then dropped; it is never stored, logged, returned or
 * put in an error. The anchor is never logged, returned or put in an error either.
 *
 * Not decided here (see the task's open questions): which accounts are excluded as role/service
 * accounts (the NDI root account, service principals). The caller must not offer anchoring to them.
 */
@Injectable()
export class IdentityAnchoringService {
  constructor(
    @Inject(IDENTITY_ANCHOR_KEY_PROVIDER) private readonly keyProvider: IdentityAnchorKeyProvider,
    private readonly userRepository: UserRepository,
    private readonly logger: Logger
  ) {}

  async anchorVerifiedIdentity(userId: string, attributes: VerifiedIdentityAttributes): Promise<IdentityAnchorResult> {
    const verifiedName = this.normaliseName(attributes?.name);

    let anchors;
    try {
      anchors = await computeIdentityAnchors(this.keyProvider, attributes?.cid);
    } catch (error) {
      if (error instanceof InvalidCitizenshipIdError) {
        throw this.error(BadRequestException, IdentityAnchorErrorCode.INVALID_PROOF);
      }
      if (error instanceof IdentityAnchorKeyUnavailableError) {
        this.logger.error(`Identity anchor key unavailable while confirming identity for user ${userId}`);
        throw this.error(ServiceUnavailableException, IdentityAnchorErrorCode.KEY_UNAVAILABLE);
      }
      throw error;
    }

    // Uniqueness across every active key version, so a rotation can't admit a second account.
    const holders = await this.userRepository.findUsersByIdentityAnchors(anchors.all.map((a) => a.anchor));
    if (holders.some((holder) => holder.id !== userId)) {
      this.logger.warn(`Identity confirmation refused for user ${userId}: identity already used by another account`);
      throw this.error(ConflictException, IdentityAnchorErrorCode.IDENTITY_IN_USE);
    }
    if (holders.some((holder) => holder.id === userId)) {
      return { status: 'ALREADY_CONFIRMED' };
    }

    const outcome = await this.userRepository.setIdentityAnchor(
      userId,
      anchors.current.anchor,
      anchors.current.keyVersion,
      verifiedName
    );

    if ('ANCHOR_TAKEN' === outcome) {
      this.logger.warn(`Identity confirmation refused for user ${userId}: identity already used by another account`);
      throw this.error(ConflictException, IdentityAnchorErrorCode.IDENTITY_IN_USE);
    }
    if ('NOT_UNANCHORED' === outcome) {
      const account = await this.userRepository.getIdentityAnchorState(userId);
      if (!account) {
        throw this.error(NotFoundException, IdentityAnchorErrorCode.ACCOUNT_NOT_FOUND);
      }
      // Anchored to a different citizen (a matching anchor would have been found above).
      this.logger.warn(
        `Identity confirmation refused for user ${userId}: account already confirmed to another identity`
      );
      throw this.error(ConflictException, IdentityAnchorErrorCode.ACCOUNT_ALREADY_CONFIRMED);
    }

    this.logger.log(`Identity confirmed for user ${userId} (key version ${anchors.current.keyVersion})`);
    return { status: 'CONFIRMED', verifiedName };
  }

  private normaliseName(rawName: unknown): string {
    const name = 'string' === typeof rawName ? rawName.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw this.error(BadRequestException, IdentityAnchorErrorCode.INVALID_PROOF);
    }
    return name;
  }

  private error(ExceptionType: new (body: object) => Error, code: IdentityAnchorErrorCode): Error {
    return new ExceptionType({ code, message: MESSAGES[code] });
  }
}
