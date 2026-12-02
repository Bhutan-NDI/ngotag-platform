/** How one scan stands, as the "Confirm your identity" screen shows it (UX-EW-01 SCR-ONB-06 states). */
export enum ConfirmationStatus {
  /** Sent; waiting to be scanned or answered. The platform can't tell those two apart. */
  WAITING = 'WAITING',
  /** The answer has arrived and is being checked. */
  CHECKING = 'CHECKING',
  CONFIRMED = 'CONFIRMED',
  DECLINED = 'DECLINED',
  TIMED_OUT = 'TIMED_OUT',
  /** The identity is already linked to another account. */
  ALREADY_USED = 'ALREADY_USED',
  /** The Foundational ID is not a citizenship ID (ADR-001 anchors citizens only). Not yet in SCR-ONB-06. */
  NOT_CITIZENSHIP_ID = 'NOT_CITIZENSHIP_ID',
  /** The answer was not a valid Foundational ID from the expected issuer. */
  FAILED = 'FAILED',
  /** Replaced by a newer scan for the same account. */
  CANCELLED = 'CANCELLED'
}

export const LIVE_STATUSES = [ConfirmationStatus.WAITING, ConfirmationStatus.CHECKING];

export enum IdentityConfirmationErrorCode {
  SERVICE_UNAVAILABLE = 'IDENTITY_SERVICE_UNAVAILABLE',
  ALREADY_CONFIRMED = 'IDENTITY_ALREADY_CONFIRMED',
  ROLE_ACCOUNT = 'IDENTITY_NOT_FOR_ROLE_ACCOUNT',
  TOO_MANY_REQUESTS = 'IDENTITY_TOO_MANY_REQUESTS',
  NOT_FOUND = 'IDENTITY_CONFIRMATION_NOT_FOUND',
  SESSION_REQUIRED = 'IDENTITY_SESSION_REQUIRED',
  ACCOUNT_NOT_FOUND = 'ACCOUNT_NOT_FOUND'
}

export const IDENTITY_CONFIRMATION_MESSAGES: Record<IdentityConfirmationErrorCode, string> = {
  [IdentityConfirmationErrorCode.SERVICE_UNAVAILABLE]:
    'Identity confirmation is unavailable right now. Nothing was saved; try again shortly.',
  [IdentityConfirmationErrorCode.ALREADY_CONFIRMED]: 'This account is already confirmed',
  [IdentityConfirmationErrorCode.ROLE_ACCOUNT]: 'Identity confirmation is for personal accounts only',
  [IdentityConfirmationErrorCode.TOO_MANY_REQUESTS]: 'Too many attempts. Please wait a while and try again.',
  [IdentityConfirmationErrorCode.NOT_FOUND]: 'Identity confirmation not found',
  [IdentityConfirmationErrorCode.SESSION_REQUIRED]: 'Sign in again to confirm your identity',
  [IdentityConfirmationErrorCode.ACCOUNT_NOT_FOUND]: 'Account not found'
};

export interface ConfirmationAccount {
  id: string;
  email: string | null;
  identityAnchoredAt: Date | null;
  verifiedName: string | null;
}

export interface ConfirmationRequest {
  id: string;
  userId: string;
  /** The sign-in session that started the scan; only that session can read or complete it. */
  sessionId: string;
  createDateTime: Date;
  threadId: string;
  status: ConfirmationStatus;
  expiresAt: Date;
}

export interface WalletAnswer {
  state: string | null;
  presentationId: string | null;
}

export const IDENTITY_CONFIRMATION_STORE = 'IDENTITY_CONFIRMATION_STORE';

export interface IdentityConfirmationStore {
  loadAccount(userId: string): Promise<ConfirmationAccount | null>;
  countStartedSince(userId: string, since: Date): Promise<number>;
  create(request: {
    userId: string;
    sessionId: string;
    threadId: string;
    expiresAt: Date;
  }): Promise<ConfirmationRequest>;
  /**
   * Marks the account's live scans started before `scan` CANCELLED, so the newest wins. Only earlier ones:
   * two starts at once (a double click) must not cancel each other.
   */
  cancelEarlierLive(scan: ConfirmationRequest, live: ConfirmationStatus[], now: Date): Promise<void>;
  find(id: string, userId: string): Promise<ConfirmationRequest | null>;
  /** Moves a scan to a final status if it is still in one of `from`. False if another request got there first. */
  finish(id: string, from: ConfirmationStatus[], to: ConfirmationStatus, now: Date): Promise<boolean>;
  findWalletAnswer(threadId: string, verifierOrgId: string): Promise<WalletAnswer | null>;
}

export interface SentProofRequest {
  threadId: string;
  invitationUrl: string;
  deepLinkUrl?: string;
}

/** The agent's own proof record (Credo), read by id. */
export interface AgentProofRecord {
  threadId?: string;
  state?: string;
  isVerified?: boolean;
}

export const IDENTITY_VERIFICATION_GATEWAY = 'IDENTITY_VERIFICATION_GATEWAY';

/** The verification service, as this feature uses it. Every call is made as the verification organisation. */
export interface IdentityVerificationGateway {
  sendProofRequest(
    verifierOrgId: string,
    presentationDefinition: object,
    expiresInSeconds: number
  ): Promise<SentProofRequest>;
  agentProofRecord(verifierOrgId: string, proofRecordId: string): Promise<AgentProofRecord>;
  /** The verified proof for a thread: the proof record id it was read from, and the agent's proof data. */
  verifiedProof(verifierOrgId: string, threadId: string): Promise<{ presentationId: string; proofData: unknown }>;
}

export interface StartedConfirmation {
  id: string;
  status: ConfirmationStatus;
  expiresAt: Date;
  /** For the QR code. */
  invitationUrl: string;
  /** Opens the NDI wallet on the same phone. */
  deepLinkUrl?: string;
}

export interface ConfirmationView {
  id: string;
  status: ConfirmationStatus;
  expiresAt: Date;
  /** Only when CONFIRMED: "Confirmed as {verified name}". Never the CID. */
  verifiedName?: string;
}
