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
/** As the platform's names: a user's, an organisation's. */
export const MAX_OFFICIAL_NAME = 500;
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
  /** Kind E: the official's name, as agreed with the authority, trimmed (SCR-DSG-01). Null for Kind N. */
  officialName: string | null;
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

/** `invitationId` is null when the organisation had already granted NDI's service account its access. */
export interface AcceptedDesignation {
  designation: Designation;
  invitationId: string | null;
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
  /** Kind E: the official's name, agreed with the authority with the email (SCR-DSG-01). Kind N: absent. */
  officialName?: string | null;
}

/** What activation recorded (FLOW-ORG-02 step 5). The checks that precede it belong to the caller. */
/** Set on an activation attempt's audit entries when no person made that submission. */
export type SubmittedVia = 'ACTIVATION_RETRY_JOB';

export interface ActivationInput {
  publishingDid: string;
  didMethodAtActivation: string;
  trustRegistryEntryId: number;
  /** The checks that passed, for the audit entry (AC-10). */
  checksPassed?: string[];
  /** For the audit entry: the submission was made by the retry job, in the submitter's name. */
  submittedVia?: SubmittedVia;
}

/** One activation check that did not pass (FLOW-ORG-02 step 3), as the audit entry records it. */
export interface ActivationFailure {
  check: string;
  code?: string;
  observed?: Record<string, unknown>;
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
  /** Leaves out proposals NDI has not approved, and those it refused or withdrew before approving. */
  approvedOnly?: boolean;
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
  officialName: string | null;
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

/** The Kind E emails, each sent once its decision has committed. False, never a throw, when one did not go. */
export interface HandoverNotifier {
  /** A1a: tells the official that NDI is handing their organisation over. */
  handoverSent(designation: Designation): Promise<boolean>;
  /** E12: tells the proposer that the second Platform Admin refused, with the reason as written. */
  refused(designation: Designation): Promise<boolean>;
  /** E14: tells NDI, through the two Platform Admins who proposed and approved it, that the official declined. */
  handoverDeclined(designation: Designation, declinedBy: string): Promise<boolean>;
}

export const NDI_SERVICE_PRINCIPAL = 'NDI_SERVICE_PRINCIPAL';

/** The one platform account NDI's services sign in as; null when the environment has not set it. */
export interface NdiServicePrincipal {
  email: string | null;
}

/** A proof request in force for an entity type, by the version adopted. */
export interface LiveAdoption {
  designationId: string;
  entityType: string;
  version: number;
}

export const NDI_ACCESS_REMOVED = 'DESIGNATION_NDI_ACCESS_REMOVED';
export const NDI_ACCESS_RESTORED = 'DESIGNATION_NDI_ACCESS_RESTORED';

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
  /** The account's email, or null when there is no such account. */
  userEmail(userId: string): Promise<string | null>;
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
  /** Holds the designation's row until the transaction ends, so an accept and a decline cannot both go through. */
  lockForDecision(id: string): Promise<void>;
  /** Holds the organisation's row, so two of its designations accepted at once cannot both grant NDI's access. */
  lockOrganisation(orgId: string): Promise<void>;
  /** A pending VERIFIER invitation or a VERIFIER membership; an accepted invitation whose member was removed doesn't count. */
  ndiAccessGranted(orgId: string, principalEmail: string): Promise<boolean>;
  /** Whether the principal can act now: it is a VERIFIER member, and everything adopted is authorised. */
  ndiAccessInForce(orgId: string, principalEmail: string): Promise<boolean>;
  /** The principal's account id once it is a VERIFIER member, else null. */
  ndiVerifier(orgId: string, principalEmail: string): Promise<string | null>;
  /** What the organisation's ACTIVE designations have adopted but no longer authorise NDI to send. */
  unauthorisedAdoptions(orgId: string): Promise<LiveAdoption[]>;
  /** Which of these designations have a removal of NDI's access on record and no restore since. */
  withoutRestoreRecord(designationIds: string[]): Promise<string[]>;
  /** A VERIFIER invitation to the principal from the owner, audited on the organisation's chain. Returns its id. */
  grantNdiAccess(orgId: string, principalEmail: string, grantedBy: string): Promise<string>;
  organisationName(orgId: string): Promise<string | null>;
  /** The verified name, else the profile name, of each user that has one. */
  namesOf(userIds: string[]): Promise<Map<string, string>>;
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
  /** A2: only the official named in a Kind E designation, once they own the organisation, accepts or declines it. */
  NOT_THE_OFFICIAL = 'NOT_THE_OFFICIAL',
  /** E5: another designation is ACTIVE for an entity type in scope. */
  ALREADY_ACTIVE = 'ALREADY_ACTIVE',
  /** The Platform Admin organisation is never designated: its handover would leave no Platform Admin. */
  PROTECTED_ORGANISATION = 'PROTECTED_ORGANISATION',
  /** The environment has not named the NDI service principal, so its access cannot be granted or checked. */
  NDI_PRINCIPAL_NOT_CONFIGURED = 'NDI_PRINCIPAL_NOT_CONFIGURED',
  /** Keycloak did not confirm a role change, so the change was not recorded and can be tried again. */
  IDENTITY_PROVIDER_UNAVAILABLE = 'IDENTITY_PROVIDER_UNAVAILABLE',
  /** The owner has given NDI its access again, but NDI's service account could not accept it yet; submitting again resumes. */
  NDI_ACCESS_NOT_ACCEPTED = 'NDI_ACCESS_NOT_ACCEPTED'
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
  [DesignationErrorCode.NOT_THE_OFFICIAL]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.ALREADY_ACTIVE]: HttpStatus.CONFLICT,
  [DesignationErrorCode.PROTECTED_ORGANISATION]: HttpStatus.FORBIDDEN,
  [DesignationErrorCode.NDI_PRINCIPAL_NOT_CONFIGURED]: HttpStatus.SERVICE_UNAVAILABLE,
  [DesignationErrorCode.IDENTITY_PROVIDER_UNAVAILABLE]: HttpStatus.SERVICE_UNAVAILABLE,
  [DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED]: HttpStatus.SERVICE_UNAVAILABLE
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
