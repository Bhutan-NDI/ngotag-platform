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
  RECONFIRMATION_REQUIRED = 'IDENTITY_RECONFIRMATION_REQUIRED',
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

/** Stable event name for the security log (FLOW-ONB-02 §10), so it can be searched and alerted on. */
export const IDENTITY_ALREADY_ANCHORED_EVENT = 'IDENTITY_ALREADY_ANCHORED_TO_ANOTHER_ACCOUNT';

const MESSAGES: Record<IdentityAnchorErrorCode, string> = {
  [IdentityAnchorErrorCode.INVALID_PROOF]: 'The identity proof was incomplete or invalid',
  [IdentityAnchorErrorCode.IDENTITY_IN_USE]: 'This identity is already confirmed on another account',
  [IdentityAnchorErrorCode.ACCOUNT_ALREADY_CONFIRMED]: 'This account is already confirmed to a different identity',
  [IdentityAnchorErrorCode.RECONFIRMATION_REQUIRED]:
    'This account was confirmed under a key that has been retired. Please contact support to confirm it again.',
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
    const anchorValues = anchors.all.map((a) => a.anchor);
    const holders = await this.userRepository.findUsersByIdentityAnchors(anchorValues);
    const otherHolders = holders.filter((holder) => holder.id !== userId).map((holder) => holder.id);
    if (otherHolders.length) {
      throw this.refuseIdentityInUse(userId, otherHolders);
    }
    const own = holders.find((holder) => holder.id === userId);
    if (own) {
      if (own.identityAnchor !== anchors.current.anchor) {
        await this.moveToCurrentKey(userId, own.identityAnchor, anchors.current);
      }
      return { status: 'ALREADY_CONFIRMED' };
    }

    const outcome = await this.userRepository.setIdentityAnchor(
      userId,
      anchors.current.anchor,
      anchors.current.keyVersion,
      verifiedName
    );

    if ('ANCHOR_TAKEN' === outcome) {
      // Lost a race to another account: look it up again so the security log names it.
      const winners = await this.userRepository.findUsersByIdentityAnchors(anchorValues);
      throw this.refuseIdentityInUse(
        userId,
        winners.filter((holder) => holder.id !== userId).map((holder) => holder.id)
      );
    }
    if ('NOT_UNANCHORED' === outcome) {
      return this.explainAlreadyAnchored(
        userId,
        anchorValues,
        anchors.all.map((a) => a.keyVersion)
      );
    }

    this.logger.log(`Identity confirmed for user ${userId} (key version ${anchors.current.keyVersion})`);
    return { status: 'CONFIRMED', verifiedName };
  }

  /**
   * The account was anchored between our check and our write, or before it under a key that is no longer
   * active. Look again before answering, so the same citizen is never told "a different identity":
   * - it now holds this citizen's anchor (two confirmations of the same scan raced): already confirmed;
   * - its anchor was made under a retired key, so it can't be compared: it must be confirmed again
   *   (ADR-001 *Locked in*; a key should only be retired once no account still holds its version);
   * - otherwise it really is anchored to another citizen.
   */
  private async explainAlreadyAnchored(
    userId: string,
    anchorValues: string[],
    activeKeyVersions: string[]
  ): Promise<IdentityAnchorResult> {
    const holders = await this.userRepository.findUsersByIdentityAnchors(anchorValues);
    if (holders.some((holder) => holder.id === userId)) {
      return { status: 'ALREADY_CONFIRMED' };
    }
    const account = await this.userRepository.getIdentityAnchorState(userId);
    if (!account) {
      throw this.error(NotFoundException, IdentityAnchorErrorCode.ACCOUNT_NOT_FOUND);
    }
    if (account.identityAnchor && !activeKeyVersions.includes(account.identityAnchorKeyVersion ?? '')) {
      this.logger.warn(
        `Identity confirmation refused for user ${userId}: anchored under retired key version ` +
          `${account.identityAnchorKeyVersion ?? 'unknown'}, so it cannot be compared; reconfirmation needed`
      );
      throw this.error(ConflictException, IdentityAnchorErrorCode.RECONFIRMATION_REQUIRED);
    }
    this.logger.warn(`Identity confirmation refused for user ${userId}: account already confirmed to another identity`);
    throw this.error(ConflictException, IdentityAnchorErrorCode.ACCOUNT_ALREADY_CONFIRMED);
  }

  /**
   * FLOW-ONB-02 §10: "Confirm your identity refused because the identity is already anchored to another
   * account" goes to the security log with the timestamp and both account IDs, never the CID or anchor.
   * The person is told only that the identity is linked to another account; the response names neither
   * the other account nor its address (SCR-ONB-06 "Error — already used").
   * TODO(FLOW-ONB-02 §10): the silent alert to NDI's security team and DevSecOps for a Platform Admin or
   * Kind A invitee — the alerting channel is not specified yet.
   */
  private refuseIdentityInUse(userId: string, otherAccountIds: string[]): Error {
    this.logger.warn(
      `[security] ${IDENTITY_ALREADY_ANCHORED_EVENT}: Confirm your identity refused for account ${userId}; ` +
        `identity already anchored to account ${otherAccountIds.length ? otherAccountIds.join(', ') : 'unknown'}`
    );
    return this.error(ConflictException, IdentityAnchorErrorCode.IDENTITY_IN_USE);
  }

  /**
   * ADR-001 *Locked in*: an anchor moves to the current key when its account scans again, so that a
   * previous key can be emptied from ANCHOR_KMS_PREVIOUS_KEY_IDS and retired. The person is already
   * confirmed either way, so a failure here is logged (never with the anchor) and does not fail them.
   */
  private async moveToCurrentKey(
    userId: string,
    fromAnchor: string,
    current: { anchor: string; keyVersion: string }
  ): Promise<void> {
    try {
      const moved = await this.userRepository.moveIdentityAnchorToKey(
        userId,
        fromAnchor,
        current.anchor,
        current.keyVersion
      );
      if (moved) {
        this.logger.log(`Identity anchor for user ${userId} moved to key version ${current.keyVersion}`);
      } else {
        this.logger.warn(`Identity anchor for user ${userId} changed concurrently; not moved to the current key`);
      }
    } catch (error) {
      this.logger.warn(
        `Could not move the identity anchor for user ${userId} to key version ${current.keyVersion}: ${error?.code ?? error?.name ?? 'unknown error'}`
      );
    }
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
