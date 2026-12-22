import { HttpException, HttpStatus } from '@nestjs/common';
import { AuditEntry, AuditTransaction } from '@credebl/audit-chain';

/** EW-FLOW5-SD §4.1 and §5.1. */
export enum DesignationKind {
  NEW_ORGANISATION = 'NEW_ORGANISATION',
  EXISTING_ORGANISATION = 'EXISTING_ORGANISATION'
}

export enum DesignationStatus {
  PENDING = 'PENDING',
  ACTIVE = 'ACTIVE',
  WITHDRAWN = 'WITHDRAWN'
}

/** D26. Every designation is ORGANISATION until a flow for PERSON exists. */
export enum DesignationHolderType {
  ORGANISATION = 'ORGANISATION',
  PERSON = 'PERSON'
}

/** How a designation ended (FLOW-ORG-02 E6, E12, E14, A2, A3). */
export enum DesignationWithdrawReason {
  REFUSED = 'REFUSED',
  DECLINED = 'DECLINED',
  HANDOVER_DECLINED = 'HANDOVER_DECLINED',
  WITHDRAWN_BY_NDI = 'WITHDRAWN_BY_NDI',
  INVITATION_EXPIRED = 'INVITATION_EXPIRED',
  INVITATION_REVOKED = 'INVITATION_REVOKED',
  INVITATION_DECLINED = 'INVITATION_DECLINED',
  INVITATION_VOID = 'INVITATION_VOID'
}

/** The person's own words are required for these. */
export const REASON_REQUIRED: ReadonlySet<DesignationWithdrawReason> = new Set([
  DesignationWithdrawReason.REFUSED,
  DesignationWithdrawReason.DECLINED,
  DesignationWithdrawReason.WITHDRAWN_BY_NDI
]);

/** The system ends these with their invitation, so nobody withdraws them. */
export const WITHDRAWN_BY_NO_ONE: ReadonlySet<DesignationWithdrawReason> = new Set([
  DesignationWithdrawReason.INVITATION_EXPIRED,
  DesignationWithdrawReason.INVITATION_VOID
]);

export const MAX_LEGAL_BASIS = 2000;
export const MAX_SCOPE_ITEMS = 20;
/** The NDI Trust Registry's CredentialMap holds at most 10 unique credential types (FLOW-ORG-02 AC-24). */
export const MAX_CREDENTIAL_TYPES = 10;
export const MAX_SCOPE_TEXT = 100;
export const MAX_REASON = 2000;
/** The approver's question and the proposer's reply (FLOW-ORG-02 A1). */
export const MAX_INFO_TEXT = 2000;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/** One (entity type, credential type) pair of a designation's scope (D6). */
export interface DesignationScopeItem {
  entityType: string;
  credentialType: string;
}

export interface Designation {
  id: string;
  kind: DesignationKind;
  status: DesignationStatus;
  holderType: DesignationHolderType;
  orgId: string | null;
  legalBasis: string;
  createdBy: string;
  approvedBy: string | null;
  approvedAt: Date | null;
  acceptedBy: string | null;
  acceptedAt: Date | null;
  /** Kind E: the authority's official, lower-cased and trimmed (D24). Null for Kind N. */
  officialEmail: string | null;
  /** Kind E: the OWNER invitation sent to the official on approval (A1a). */
  handoverInvitationId: string | null;
  /** Kind E: the approver's latest question to the proposer, and the reply. */
  infoRequestedBy: string | null;
  infoRequestedAt: Date | null;
  infoRequest: string | null;
  infoRespondedAt: Date | null;
  infoResponse: string | null;
  publishingDid: string | null;
  didMethodAtActivation: string | null;
  trustRegistryEntryId: number | null;
  activatedAt: Date | null;
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
  withdrawnBy: string | null;
  withdrawnAt: Date | null;
  withdrawReason: DesignationWithdrawReason | null;
  reason: string | null;
  createDateTime: Date;
  lastChangedDateTime: Date;
  scope: DesignationScopeItem[];
}

export interface ProposeDesignationInput {
  kind: DesignationKind;
  proposedBy: string;
  legalBasis: string;
  scope: DesignationScopeItem[];
  /** Kind E: the existing organisation. Kind N: absent, set when the organisation is registered. */
  orgId?: string | null;
  /** Kind E: the authority's official, agreed with the authority (D24). Kind N: absent. */
  officialEmail?: string | null;
}

/** What activation recorded (FLOW-ORG-02 step 5). The checks that precede it belong to the caller. */
export interface ActivationInput {
  publishingDid: string;
  didMethodAtActivation: string;
  trustRegistryEntryId: number;
  /** The checks that passed, for the audit entry (AC-10). */
  checksPassed?: string[];
}

export interface WithdrawalInput {
  withdrawReason: DesignationWithdrawReason;
  /** The person's own words. Required for REFUSED, DECLINED and WITHDRAWN_BY_NDI. */
  reason?: string | null;
  /** Null only when the system ends it with its invitation. */
  withdrawnBy?: string | null;
  /** Who the caller records as changing the row, when that is not who withdrew it. */
  changedBy?: string;
}

export interface DesignationFilter {
  status?: DesignationStatus;
  kind?: DesignationKind;
  orgId?: string;
  page?: number;
  pageSize?: number;
}

export interface Incumbent {
  designationId: string;
  orgId: string | null;
  organisationName: string | null;
  entityType: string;
}

export interface PlatformAdminStatus {
  exists: boolean;
  isPlatformAdmin: boolean;
  isRootAccount: boolean;
}

/** The fields the store writes for each transition. The service has already decided they are allowed. */
export interface NewDesignation {
  kind: DesignationKind;
  holderType: DesignationHolderType;
  proposedBy: string;
  legalBasis: string;
  scope: DesignationScopeItem[];
  orgId: string | null;
  officialEmail: string | null;
}

export interface Activation {
  publishingDid: string;
  didMethodAtActivation: string;
  trustRegistryEntryId: number;
  at: Date;
}

export interface Withdrawal {
  withdrawReason: DesignationWithdrawReason;
  reason: string | null;
  withdrawnBy: string | null;
  changedBy: string | null;
  at: Date;
}

/** A1a: the OWNER invitation sent to a Kind E designation's official on approval. */
export interface Handover {
  orgId: string;
  email: string;
  invitedBy: string;
  at: Date;
}

/** A PENDING member invitation to the official's email, and whether it hands over another designation. */
export interface PendingInvitation {
  id: string;
  handsOver: boolean;
}

export const DESIGNATION_STORE = 'DESIGNATION_STORE';

export const HANDOVER_NOTIFIER = 'HANDOVER_NOTIFIER';

/** A1a: tells the official that NDI is handing their organisation over. False, never a throw, when no email went. */
export interface HandoverNotifier {
  handoverSent(designation: Designation): Promise<boolean>;
}

/**
 * Where designations are kept. Every write is guarded by the status it expects and returns false when the
 * record has moved on, so two concurrent changes cannot both succeed. The database's triggers hold the same
 * rules underneath (migration 20261210010000_designations).
 */
export interface DesignationStore {
  /** Runs `work` in one transaction, or in the caller's if the store is already bound to one. */
  transaction<T>(work: (store: DesignationStore) => Promise<T>): Promise<T>;
  /** The same store, bound to a transaction the caller already has. */
  using(tx: AuditTransaction): DesignationStore;
  appendAudit(entry: Omit<AuditEntry, 'principalType' | 'principalId'>): Promise<void>;
  adminStatus(userId: string): Promise<PlatformAdminStatus>;
  /** FLOW-ORG-02 P2: an OWNER of the authority's organisation accepts. */
  isOwner(userId: string, orgId: string): Promise<boolean>;
  /** The organisation a Kind E proposal names, or null when there is none. */
  organisation(orgId: string): Promise<{ isProtected: boolean } | null>;
  findById(id: string): Promise<Designation | null>;
  findByIds(ids: string[]): Promise<Designation[]>;
  list(filter: Required<Pick<DesignationFilter, 'page' | 'pageSize'>> & DesignationFilter): Promise<{
    items: Designation[];
    total: number;
  }>;
  /** The ACTIVE designation covering this entity type, if any. */
  findActiveFor(holderType: DesignationHolderType, entityType: string): Promise<Designation | null>;
  /** Another ACTIVE designation covering any of these entity types, named for E5. */
  findIncumbent(
    designationId: string,
    holderType: DesignationHolderType,
    entityTypes: string[]
  ): Promise<Incumbent | null>;
  create(designation: NewDesignation): Promise<Designation>;
  recordApproval(id: string, approvedBy: string, at: Date): Promise<boolean>;
  /** A Kind E question, while PENDING and unapproved; it replaces any earlier question and its reply. */
  recordInfoRequest(id: string, askedBy: string, question: string, at: Date): Promise<boolean>;
  /** The proposer's reply to the open question, while PENDING and unapproved. */
  recordInfoResponse(id: string, respondedBy: string, answer: string, at: Date): Promise<boolean>;
  recordAcceptance(id: string, acceptedBy: string, at: Date): Promise<boolean>;
  linkOrganisation(id: string, orgId: string, changedBy: string, at: Date): Promise<boolean>;
  activate(id: string, activation: Activation, changedBy: string): Promise<boolean>;
  /** PENDING only; ending an ACTIVE designation is a later change. */
  withdraw(id: string, withdrawal: Withdrawal): Promise<boolean>;
  /** A1a: the PENDING member invitations to this email for the organisation. */
  pendingInvitationsTo(orgId: string, email: string): Promise<PendingInvitation[]>;
  /** A1a, A3: deletes a member invitation while it is PENDING, with its audit record; false once it is answered or gone. */
  revokeInvitation(invitationId: string, orgId: string, revokedBy: string, designationId: string): Promise<boolean>;
  /** A1a: creates the OWNER invitation and records it on the approved, PENDING designation; null if that has moved on. */
  sendHandoverInvitation(id: string, handover: Handover): Promise<string | null>;
  /** The member invitation's status, or null when there is no such invitation. */
  invitationStatus(invitationId: string): Promise<string | null>;
}

export enum DesignationErrorCode {
  NOT_FOUND = 'NOT_FOUND',
  WRONG_STATE = 'WRONG_STATE',
  INVALID_REQUEST = 'INVALID_REQUEST',
  SCOPE_TOO_MANY_CREDENTIAL_TYPES = 'SCOPE_TOO_MANY_CREDENTIAL_TYPES',
  /** FLOW-ORG-02 E7, S2: the proposer approving their own proposal. */
  SELF_APPROVAL = 'SELF_APPROVAL',
  NOT_A_PLATFORM_ADMIN = 'NOT_A_PLATFORM_ADMIN',
  ROOT_CANNOT_APPROVE = 'ROOT_CANNOT_APPROVE',
  /** A3: a withdrawal without a reason. */
  REASON_REQUIRED = 'REASON_REQUIRED',
  /** E1: activation before the authority has accepted. */
  NOT_ACCEPTED = 'NOT_ACCEPTED',
  NOT_APPROVED = 'NOT_APPROVED',
  NOT_AN_OWNER = 'NOT_AN_OWNER',
  /** ADR-001: the account has not confirmed its identity with the NDI wallet. */
  IDENTITY_NOT_CONFIRMED = 'IDENTITY_NOT_CONFIRMED',
  ORGANISATION_REQUIRED = 'ORGANISATION_REQUIRED',
  /** D24: a Kind E proposal names the authority's official. */
  OFFICIAL_REQUIRED = 'OFFICIAL_REQUIRED',
  /** A1: only the proposer replies to the approver's question. */
  NOT_THE_PROPOSER = 'NOT_THE_PROPOSER',
  /** E5: another designation is ACTIVE for an entity type in scope. */
  ALREADY_ACTIVE = 'ALREADY_ACTIVE',
  /** The Platform Admin organisation is never designated: its handover would leave no Platform Admin. */
  PROTECTED_ORGANISATION = 'PROTECTED_ORGANISATION'
}

const STATUS_OF: Record<DesignationErrorCode, HttpStatus> = {
  [DesignationErrorCode.NOT_FOUND]: HttpStatus.NOT_FOUND,
  [DesignationErrorCode.WRONG_STATE]: HttpStatus.CONFLICT,
  [DesignationErrorCode.INVALID_REQUEST]: HttpStatus.BAD_REQUEST,
  [DesignationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES]: HttpStatus.BAD_REQUEST,
  [DesignationErrorCode.SELF_APPROVAL]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.NOT_A_PLATFORM_ADMIN]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.ROOT_CANNOT_APPROVE]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.REASON_REQUIRED]: HttpStatus.BAD_REQUEST,
  [DesignationErrorCode.NOT_ACCEPTED]: HttpStatus.CONFLICT,
  [DesignationErrorCode.NOT_APPROVED]: HttpStatus.CONFLICT,
  [DesignationErrorCode.NOT_AN_OWNER]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.IDENTITY_NOT_CONFIRMED]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.ORGANISATION_REQUIRED]: HttpStatus.CONFLICT,
  [DesignationErrorCode.OFFICIAL_REQUIRED]: HttpStatus.BAD_REQUEST,
  [DesignationErrorCode.NOT_THE_PROPOSER]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.ALREADY_ACTIVE]: HttpStatus.CONFLICT,
  [DesignationErrorCode.PROTECTED_ORGANISATION]: HttpStatus.FORBIDDEN
};

export class DesignationError extends HttpException {
  constructor(
    readonly code: DesignationErrorCode,
    message: string,
    readonly incumbent?: Incumbent
  ) {
    super({ code, message, ...(incumbent ? { incumbent } : {}) }, STATUS_OF[code]);
  }
}
