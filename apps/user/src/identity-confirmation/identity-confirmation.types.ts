/**
 * How one confirmation stands (UX-EW-01 SCR-ONB-06; FLOW-ONB-02 0.9 §7.2). The person is never told which
 * check failed (ADR-001 item 11): a refused answer is FAILED, or NOT_CITIZENSHIP_ID for a passport or work permit.
 */
export enum ConfirmationStatus {
  /** Started; the person is on the NDI Hosted Verification page or hasn't come back yet. */
  WAITING = 'WAITING',
  /** The response_code was exchanged and the answer is being checked; `complete` again finishes it. */
  CHECKING = 'CHECKING',
  CONFIRMED = 'CONFIRMED',
  DECLINED = 'DECLINED',
  TIMED_OUT = 'TIMED_OUT',
  /** The identity is already linked to another account. */
  ALREADY_USED = 'ALREADY_USED',
  /** The Foundational ID is not a citizenship ID (ADR-001 anchors citizens only). Studio: "Not a citizenship ID". */
  NOT_CITIZENSHIP_ID = 'NOT_CITIZENSHIP_ID',
  /** Not accepted. Studio: "Not accepted". */
  FAILED = 'FAILED',
  /** Cancelled by the person, or replaced by a newer start; it can no longer complete. */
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
  RESPONSE_CODE_REQUIRED = 'IDENTITY_RESPONSE_CODE_REQUIRED',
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
  [IdentityConfirmationErrorCode.RESPONSE_CODE_REQUIRED]: 'The response code is missing or malformed',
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
  /** The sign-in session that started it; only that session can complete or cancel it. */
  sessionId: string;
  createDateTime: Date;
  threadId: string;
  status: ConfirmationStatus;
  expiresAt: Date;
  /** The agent's proof record, kept once the response_code is exchanged, so a retry needs no second exchange. */
  proofRecordId: string | null;
}

export const IDENTITY_CONFIRMATION_STORE = 'IDENTITY_CONFIRMATION_STORE';

export interface IdentityConfirmationStore {
  loadAccount(userId: string): Promise<ConfirmationAccount | null>;
  /** The public DID of the verifier organisation's agent (`org_agents.orgDid`), or null if it has none. */
  verifierPublicDid(verifierOrgId: string): Promise<string | null>;
  /** The account marked `isRootAccount` (FLOW-ONB-02 P6), or null while no account is marked. */
  rootAccountId(): Promise<string | null>;
  countStartedSince(userId: string, since: Date): Promise<number>;
  create(request: {
    userId: string;
    sessionId: string;
    threadId: string;
    /** SHA-256 of the response_code, so `complete` can find its request without storing the code. */
    responseCodeHash: string;
    expiresAt: Date;
  }): Promise<ConfirmationRequest>;
  /**
   * Marks the account's live requests started before `scan` CANCELLED, so the newest wins. Only earlier ones:
   * two starts at once (a double click) must not cancel each other.
   */
  cancelEarlierLive(scan: ConfirmationRequest, live: ConfirmationStatus[], now: Date): Promise<void>;
  find(id: string, userId: string): Promise<ConfirmationRequest | null>;
  findByResponseCode(responseCodeHash: string, userId: string): Promise<ConfirmationRequest | null>;
  /** The account's most recent request started in this session. */
  findLatest(userId: string, sessionId: string): Promise<ConfirmationRequest | null>;
  /** Records the exchanged answer's proof record and moves WAITING to CHECKING. */
  markChecking(id: string, proofRecordId: string): Promise<void>;
  /** Moves a request to a final status if it is still in one of `from`. False if another call got there first. */
  finish(id: string, from: ConfirmationStatus[], to: ConfirmationStatus, now: Date): Promise<boolean>;
}

export interface SentProofRequest {
  threadId?: string;
  /** The NDI Hosted Verification page for this request. */
  hostedPageUrl?: string;
  /** Studio's return route with the response_code; never sent to Studio by this service. */
  returnUrl?: string;
}

/** The verification service's single-use exchange of a response_code (`get-proof-callback-result`). */
export interface ExchangedResponseCode {
  status: string;
  reason?: string;
  threadId?: string;
  presentationId?: string;
}

/** The agent's own proof record (Credo), read by id. */
export interface AgentProofRecord {
  threadId?: string;
  state?: string;
  isVerified?: boolean;
}

export const IDENTITY_VERIFICATION_GATEWAY = 'IDENTITY_VERIFICATION_GATEWAY';

/**
 * The verification service, called internally as Bhutan NDI Studio: it has no members, so nobody could call
 * /orgs/:orgId/proofs/oob for it (ADR-001 item 10).
 */
export interface IdentityVerificationGateway {
  /**
   * `verifierDid` goes out as the invitation's goal_code: the NDI app reads goal_code as the verifier's public DID
   * and refuses the request unless the Trust Registry lists that DID.
   */
  sendProofRequest(
    verifierOrgId: string,
    presentationDefinition: object,
    expiresInSeconds: number,
    redirectUri: string,
    verifierDid: string
  ): Promise<SentProofRequest>;
  /** Consumes the response_code unless it is still pending. */
  exchangeResponseCode(responseCode: string): Promise<ExchangedResponseCode>;
  agentProofRecord(verifierOrgId: string, proofRecordId: string): Promise<AgentProofRecord>;
  /** The verified proof for a thread: the proof record id it was read from, and the agent's proof data. */
  verifiedProof(verifierOrgId: string, threadId: string): Promise<{ presentationId: string; proofData: unknown }>;
}

export interface StartedConfirmation {
  id: string;
  status: ConfirmationStatus;
  expiresAt: Date;
  /** Open this: the NDI Hosted Verification page, which returns to Studio with a response_code. */
  hostedPageUrl: string;
}

export interface ConfirmationView {
  id: string;
  status: ConfirmationStatus;
  expiresAt: Date;
  /** Only when CONFIRMED: "Confirmed as {verified name}". Never the CID. */
  verifiedName?: string;
}

/** `status`: whether the account is confirmed, and how its latest request in this session stands. */
export interface ConfirmationStatusView {
  identityConfirmed: boolean;
  verifiedName?: string;
  latest: ConfirmationView | null;
}
