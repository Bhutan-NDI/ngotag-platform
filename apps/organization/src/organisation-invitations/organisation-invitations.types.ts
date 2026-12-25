/**
 * Kind O (agency official) and Kind A (platform administrator) invitations — FLOW-ONB-02 v0.8.
 * The record is specified in Annex C; the rules in §3 (P2–P9), §6 (E1–E18, A2–A3) and §10 (S2, S3, S9).
 */
import { AuditTransaction } from '@credebl/audit-chain';

export enum InvitationKind {
  ORGANISATION = 'ORGANISATION',
  PLATFORM_ADMIN = 'PLATFORM_ADMIN'
}

export enum InvitationStatus {
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  DECLINED = 'DECLINED',
  REJECTED = 'REJECTED',
  EXPIRED = 'EXPIRED',
  REVOKED = 'REVOKED',
  VOID = 'VOID'
}

export enum InvitationPurpose {
  FOUNDATIONAL_ISSUER = 'FOUNDATIONAL_ISSUER',
  ACCREDITATION = 'ACCREDITATION',
  BUSINESS_REGISTRATION = 'BUSINESS_REGISTRATION'
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** E4: 30 days Kind O, 14 days Kind A. */
export const INVITATION_LIFETIME_MS: Record<InvitationKind, number> = {
  [InvitationKind.ORGANISATION]: 30 * DAY_MS,
  [InvitationKind.PLATFORM_ADMIN]: 14 * DAY_MS
};

/** E10: an invitation nobody approves lapses 30 days after creation. */
export const APPROVAL_WINDOW_MS = 30 * DAY_MS;

/** An email the platform will send to: the invitee's, or a Kind E designation's official (FLOW-ORG-02 A1). */
export const MAX_EMAIL = 500;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The record, as Annex C.1 defines it. */
export interface OrganisationInvitation {
  id: string;
  createDateTime: Date;
  createdBy: string;
  lastChangedDateTime: Date;
  lastChangedBy: string;
  kind: InvitationKind;
  email: string;
  status: InvitationStatus;
  orgName: string | null;
  registrationNumber: string | null;
  purpose: InvitationPurpose | null;
  purposeNote: string | null;
  designationId: string | null;
  accreditationId: string | null;
  registeredOrgId: string | null;
  requiresApproval: boolean;
  approvedBy: string | null;
  approvedAt: Date | null;
  approvalDeadline: Date | null;
  rejectedBy: string | null;
  rejectedAt: Date | null;
  rejectReason: string | null;
  infoRequestedBy: string | null;
  infoRequestedAt: Date | null;
  infoRequest: string | null;
  infoRespondedAt: Date | null;
  infoResponse: string | null;
  issuedByRoot: boolean;
  rootCustodians: string[];
  rootReason: string | null;
  sentAt: Date | null;
  lastSentAt: Date | null;
  expiresAt: Date | null;
  acceptedBy: string | null;
  acceptedAt: Date | null;
  declinedAt: Date | null;
  revokedBy: string | null;
  revokedAt: Date | null;
  revokeReason: string | null;
  voidedAt: Date | null;
  voidReason: string | null;
}

export type NewOrganisationInvitation = Pick<
  OrganisationInvitation,
  | 'createdBy'
  | 'lastChangedBy'
  | 'kind'
  | 'email'
  | 'status'
  | 'orgName'
  | 'registrationNumber'
  | 'purpose'
  | 'purposeNote'
  | 'designationId'
  | 'requiresApproval'
  | 'approvalDeadline'
  | 'issuedByRoot'
  | 'rootCustodians'
  | 'rootReason'
  | 'sentAt'
  | 'lastSentAt'
  | 'expiresAt'
>;

export type InvitationChange = Partial<Omit<OrganisationInvitation, 'id' | 'createDateTime' | 'createdBy' | 'kind'>> & {
  lastChangedBy: string;
};

/** The signed-in person, as the platform's own user record has them (S3: never the request body). */
export interface InvitationActor {
  id: string;
  email: string | null;
  isEmailVerified: boolean;
  /** The account's `user.isRootAccount` flag (FLOW-ONB-02 P6), read from the platform's own record. */
  isRootAccount: boolean;
}

/** Stable codes, named after FLOW-ONB-02 §6, so Studio can map each to its screen state. */
export enum InvitationErrorCode {
  E1_NOT_AUTHORISED = 'INVITATION_E1_NOT_AUTHORISED',
  E3_ALREADY_PLATFORM_ADMIN = 'INVITATION_E3_ALREADY_PLATFORM_ADMIN',
  E4_EXPIRED = 'INVITATION_E4_EXPIRED',
  E5_REVOKED = 'INVITATION_E5_REVOKED',
  E6_VOID = 'INVITATION_E6_VOID',
  E7_ALREADY_ACCEPTED = 'INVITATION_E7_ALREADY_ACCEPTED',
  E11_SELF_APPROVAL = 'INVITATION_E11_SELF_APPROVAL',
  E12_NO_SECOND_ADMIN = 'INVITATION_E12_NO_SECOND_ADMIN',
  E13_ROOT_CANNOT_APPROVE = 'INVITATION_E13_ROOT_CANNOT_APPROVE',
  E14_ROOT_OUTSIDE_S9 = 'INVITATION_E14_ROOT_OUTSIDE_S9',
  E15_IDENTITY_NOT_CONFIRMED = 'INVITATION_E15_IDENTITY_NOT_CONFIRMED',
  E16_REASON_REQUIRED = 'INVITATION_E16_REASON_REQUIRED',
  E17_DIFFERENT_ADDRESS = 'INVITATION_E17_DIFFERENT_ADDRESS',
  E18_EMAIL_NOT_VERIFIED = 'INVITATION_E18_EMAIL_NOT_VERIFIED',
  NOT_FOUND = 'INVITATION_NOT_FOUND',
  WRONG_STATE = 'INVITATION_WRONG_STATE',
  INVALID_REQUEST = 'INVITATION_INVALID_REQUEST',
  /** FLOW-ORG-02 AC-24: the NDI Trust Registry holds at most 10 credential types per organisation. */
  SCOPE_TOO_MANY_CREDENTIAL_TYPES = 'INVITATION_SCOPE_TOO_MANY_CREDENTIAL_TYPES',
  /** The service can't tell who the root account is (no account marked isRootAccount): fail closed. */
  UNAVAILABLE = 'INVITATION_SERVICE_UNAVAILABLE'
}

/** User-visible messages from FLOW-ONB-02 §6. */
export const INVITATION_MESSAGES: Record<InvitationErrorCode, string> = {
  [InvitationErrorCode.E1_NOT_AUTHORISED]: 'You do not have permission to do this.',
  [InvitationErrorCode.E3_ALREADY_PLATFORM_ADMIN]: 'That person is already a platform administrator.',
  [InvitationErrorCode.E4_EXPIRED]: 'This invitation has expired. Ask the person who invited you to send a new one.',
  [InvitationErrorCode.E5_REVOKED]: 'This invitation is no longer valid.',
  [InvitationErrorCode.E6_VOID]:
    "This invitation can no longer be accepted. Contact your organisation's administrator.",
  [InvitationErrorCode.E7_ALREADY_ACCEPTED]: 'This invitation has already been accepted.',
  [InvitationErrorCode.E11_SELF_APPROVAL]: 'A second administrator must approve this.',
  [InvitationErrorCode.E12_NO_SECOND_ADMIN]:
    "There's no other administrator to approve this. Ask the root account custodians to restore one.",
  [InvitationErrorCode.E13_ROOT_CANNOT_APPROVE]: 'The root account cannot approve invitations.',
  [InvitationErrorCode.E14_ROOT_OUTSIDE_S9]:
    'The root account can add administrators only while fewer than two are active, and only with the custodians named.',
  [InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED]: 'Confirm your identity with your NDI wallet before you continue.',
  [InvitationErrorCode.E16_REASON_REQUIRED]: 'Give a reason for not approving this invitation.',
  [InvitationErrorCode.E17_DIFFERENT_ADDRESS]:
    'This invitation is for a different email address. Sign in with the address it was sent to.',
  [InvitationErrorCode.E18_EMAIL_NOT_VERIFIED]: 'Verify your email address to open this invitation.',
  [InvitationErrorCode.NOT_FOUND]: 'Invitation not found.',
  [InvitationErrorCode.WRONG_STATE]: 'This invitation is not in a state that allows this.',
  [InvitationErrorCode.INVALID_REQUEST]: 'The invitation request is incomplete or invalid.',
  [InvitationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES]: 'A designation can name at most 10 credential types.',
  [InvitationErrorCode.UNAVAILABLE]: 'Invitations cannot be issued or approved right now. Try again later.'
};

/**
 * Persistence. Every mutation runs inside `transaction`, so the audit record can be appended in the
 * same transaction (Flow 1 audit decision, 1 Dec 2026).
 */
export interface OrganisationInvitationStore {
  findById(id: string): Promise<OrganisationInvitation | null>;
  /** The invitation in PENDING_APPROVAL or PENDING for this address (and purpose, for Kind O). */
  findLive(
    kind: InvitationKind,
    email: string,
    purpose: InvitationPurpose | null
  ): Promise<OrganisationInvitation | null>;
  listForEmail(email: string): Promise<OrganisationInvitation[]>;
  /** Kind O and Kind A invitations for the Platform Admins' lists, newest first, one page at a time. */
  listForPlatform(filter: PlatformInvitationFilter): Promise<{ items: OrganisationInvitation[]; total: number }>;
  /** PENDING past `expiresAt`, and PENDING_APPROVAL past `approvalDeadline` (E4, E10); at most `limit`, oldest first. */
  listOverdue(now: Date, limit: number): Promise<OrganisationInvitation[]>;
  /** Throws LiveInvitationExistsError when Annex C.3's one-live-invitation index refuses the row. */
  create(data: NewOrganisationInvitation): Promise<OrganisationInvitation>;
  /** Updates only while the record is still in `expectedStatus`; null if it has moved on (a concurrent change). */
  updateIfStatus(
    id: string,
    expectedStatus: InvitationStatus,
    change: InvitationChange
  ): Promise<OrganisationInvitation | null>;
  /** Members of the platform administration organisation holding the Platform Admin role. */
  listPlatformAdmins(): Promise<{ id: string; email: string | null; isRootAccount: boolean }[]>;
  isPlatformAdmin(userId: string): Promise<boolean>;
  /** A display name for step 6 ("who invited them"); never the email of anyone but the invitee. */
  getUserName(userId: string): Promise<string | null>;
  /** Display names for several users in one query, by user id; a user without a name is left out. */
  getUserNames(userIds: string[]): Promise<Map<string, string>>;
  /** Adds the user to the platform administration organisation as a Platform Admin (Q7). */
  grantPlatformAdmin(userId: string): Promise<void>;
  /** The Prisma transaction client, for audit-chain append(); throws outside `transaction`. */
  transactionClient(): AuditTransaction;
  /** The platform administration organisation, whose audit chain holds Kind O and Kind A events. */
  platformAdminOrganisationId(): Promise<string>;
  transaction<T>(work: (store: OrganisationInvitationStore) => Promise<T>): Promise<T>;
  /** A transaction serialised on the platform administration organisation (step 8 for Kind A, S9). */
  serialisedOnPlatformAdmins<T>(work: (store: OrganisationInvitationStore) => Promise<T>): Promise<T>;
}

export interface PlatformInvitationFilter {
  /** Only the invitations this user issued (the root account's view). */
  createdBy?: string;
  status?: InvitationStatus;
  kind?: InvitationKind;
  skip: number;
  take: number;
}

/**
 * Which account is the NDI root account (FLOW-ONB-02 P6, S9, S10). Owned by "Part 2 — Set up and
 * protect the NDI root account and admin organisation".
 */
export interface RootAccountPolicy {
  /** Reads the account's `isRootAccount` flag; throws if the caller did not load it. */
  isRootAccount(user: { isRootAccount?: boolean | null }): boolean;
  /**
   * False until an operator marks the root account. The flag is then false for everyone, so the root
   * account would pass as an ordinary Platform Admin: issuing, approving and the rest refuse instead.
   */
  isRootAccountKnown(): Promise<boolean>;
}

/** P9 / S11: Platform Admins and Kind O / Kind A invitees must have confirmed their identity (ADR-001). */
export interface IdentityConfirmationCheck {
  isConfirmed(userId: string): Promise<boolean>;
}

export interface InvitationAuditEvent {
  action:
    | 'CREATED'
    | 'APPROVED'
    | 'REJECTED'
    | 'INFO_REQUESTED'
    | 'INFO_RESPONDED'
    | 'ACCEPTED'
    | 'DECLINED'
    | 'EXPIRED'
    | 'VOIDED'
    | 'REVOKED';
  invitationId: string;
  kind: InvitationKind;
  actorId: string;
  detail?: Record<string, unknown>;
}

/** Audit history, appended in the mutation's own transaction (`libs/audit-chain` append()). */
export interface InvitationAudit {
  record(store: OrganisationInvitationStore, event: InvitationAuditEvent): Promise<void>;
}

/** Messages to people; sent after the change commits. Delivery failure never undoes the change (E8). */
export interface InvitationNotifier {
  invitationSent(invitation: OrganisationInvitation): Promise<boolean>;
  inviterTold(
    invitation: OrganisationInvitation,
    event: 'REJECTED' | 'INFO_REQUESTED' | 'DECLINED' | 'EXPIRED' | 'REVOKED'
  ): Promise<void>;
  approverTold(invitation: OrganisationInvitation, event: 'INFO_RESPONDED'): Promise<void>;
}

/** One (entity type, credential type) pair of a designation's scope (EW-FLOW5-SD §4.1, D6). */
export interface DesignationScopeItem {
  entityType: string;
  credentialType: string;
}

/** What the approver and the invitee are shown of a FOUNDATIONAL_ISSUER invitation's designation (FLOW-ORG-02 P1). */
export interface DesignationSummary {
  id: string;
  /** PENDING · ACTIVE · WITHDRAWN (EW-FLOW5-SD §5.1). */
  status: string;
  legalBasis: string;
  scope: DesignationScopeItem[];
}

/**
 * Why a Kind N designation ended with its Kind O invitation: the designation's `withdrawReason`
 * (EW-FLOW5-SD Annex A.1, §5.1, D18). The person's own words, where there are any, go in its `reason`.
 */
export enum DesignationWithdrawalReason {
  /** E12: the second Platform Admin refused the invitation. Needs a reason. */
  REFUSED = 'REFUSED',
  /** E6, D18: the invitation expired. Withdrawn by no one. */
  INVITATION_EXPIRED = 'INVITATION_EXPIRED',
  /** A Platform Admin revoked the invitation. */
  INVITATION_REVOKED = 'INVITATION_REVOKED',
  /** The official declined the invitation. */
  INVITATION_DECLINED = 'INVITATION_DECLINED',
  /** The invitation was void at acceptance (step 8 re-check). Withdrawn by no one. */
  INVITATION_VOID = 'INVITATION_VOID'
}

/**
 * The designation register, as a Kind O FOUNDATIONAL_ISSUER invitation uses it (EW-FLOW5-SD §3.1, D2): the
 * invitation creates the designation, and its second-admin approval, acceptance and end are the
 * designation's. Writes take the invitation change's store, so both records change in one transaction.
 * Owned by "Part 1 — Build the designation register"; this module only calls it.
 */
export interface InvitationDesignations {
  /** A PENDING designation with this scope and legal basis, proposed by the inviter. Returns its id. */
  propose(
    tx: OrganisationInvitationStore,
    proposal: { proposedBy: string; legalBasis: string; scope: DesignationScopeItem[] }
  ): Promise<string>;
  /** Sets approvedBy on a PENDING designation; false if it is no longer PENDING. */
  recordApproval(
    tx: OrganisationInvitationStore,
    designationId: string,
    approvedBy: string,
    at: Date
  ): Promise<boolean>;
  /** Sets acceptedBy on a PENDING designation; false if it is no longer PENDING. */
  recordAcceptance(
    tx: OrganisationInvitationStore,
    designationId: string,
    acceptedBy: string,
    at: Date
  ): Promise<boolean>;
  /**
   * Moves a PENDING designation to WITHDRAWN. `withdrawnBy` is null when the system ends it (an expiry or a
   * void); `changedBy` is who the invitation records as changing it. One no longer PENDING is left as it is.
   */
  withdraw(
    tx: OrganisationInvitationStore,
    designationId: string,
    withdrawal: {
      withdrawReason: DesignationWithdrawalReason;
      /** The person's own words, or null. */
      reason: string | null;
      withdrawnBy: string | null;
      changedBy: string;
      at: Date;
    }
  ): Promise<void>;
  /** Status, legal basis and scope by designation id; an unknown id is left out. */
  describe(tx: OrganisationInvitationStore | null, designationIds: string[]): Promise<Map<string, DesignationSummary>>;
}

export class LiveInvitationExistsError extends Error {
  constructor() {
    super('A live invitation already exists for this address');
    this.name = 'LiveInvitationExistsError';
  }
}

export const ORGANISATION_INVITATION_STORE = Symbol('ORGANISATION_INVITATION_STORE');
export const ROOT_ACCOUNT_POLICY = Symbol('ROOT_ACCOUNT_POLICY');
export const IDENTITY_CONFIRMATION_CHECK = Symbol('IDENTITY_CONFIRMATION_CHECK');
export const INVITATION_AUDIT = Symbol('INVITATION_AUDIT');
export const INVITATION_NOTIFIER = Symbol('INVITATION_NOTIFIER');
export const INVITATION_DESIGNATIONS = Symbol('INVITATION_DESIGNATIONS');

/** The root account is a role account: invitees and Platform Admins see this instead of a person's name. */
export const ROOT_INVITER_NAME = 'The NDI platform team';
