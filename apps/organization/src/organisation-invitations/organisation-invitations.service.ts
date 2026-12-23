import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { redactLinks } from '@credebl/audit-chain';
import {
  APPROVAL_WINDOW_MS,
  DesignationScopeItem,
  DesignationSummary,
  DesignationWithdrawalReason,
  IDENTITY_CONFIRMATION_CHECK,
  INVITATION_AUDIT,
  INVITATION_DESIGNATIONS,
  INVITATION_LIFETIME_MS,
  INVITATION_MESSAGES,
  INVITATION_NOTIFIER,
  IdentityConfirmationCheck,
  InvitationActor,
  InvitationAudit,
  InvitationAuditEvent,
  InvitationDesignations,
  InvitationErrorCode,
  InvitationKind,
  InvitationNotifier,
  InvitationPurpose,
  InvitationStatus,
  LiveInvitationExistsError,
  ORGANISATION_INVITATION_STORE,
  OrganisationInvitation,
  OrganisationInvitationStore,
  ROOT_ACCOUNT_POLICY,
  ROOT_INVITER_NAME,
  RootAccountPolicy
} from './organisation-invitations.types';

const STATUS_OF: Record<InvitationErrorCode, HttpStatus> = {
  [InvitationErrorCode.E1_NOT_AUTHORISED]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.E3_ALREADY_PLATFORM_ADMIN]: HttpStatus.CONFLICT,
  [InvitationErrorCode.E4_EXPIRED]: HttpStatus.GONE,
  [InvitationErrorCode.E5_REVOKED]: HttpStatus.GONE,
  [InvitationErrorCode.E6_VOID]: HttpStatus.CONFLICT,
  [InvitationErrorCode.E7_ALREADY_ACCEPTED]: HttpStatus.CONFLICT,
  [InvitationErrorCode.E11_SELF_APPROVAL]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.E12_NO_SECOND_ADMIN]: HttpStatus.CONFLICT,
  [InvitationErrorCode.E13_ROOT_CANNOT_APPROVE]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.E14_ROOT_OUTSIDE_S9]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.E16_REASON_REQUIRED]: HttpStatus.BAD_REQUEST,
  [InvitationErrorCode.E17_DIFFERENT_ADDRESS]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.E18_EMAIL_NOT_VERIFIED]: HttpStatus.FORBIDDEN,
  [InvitationErrorCode.NOT_FOUND]: HttpStatus.NOT_FOUND,
  [InvitationErrorCode.WRONG_STATE]: HttpStatus.CONFLICT,
  [InvitationErrorCode.INVALID_REQUEST]: HttpStatus.BAD_REQUEST,
  [InvitationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES]: HttpStatus.BAD_REQUEST,
  [InvitationErrorCode.UNAVAILABLE]: HttpStatus.SERVICE_UNAVAILABLE
};

/** Statuses an invitee never sees: the invitation was never sent to them. */
/**
 * Never sent to the invitee: still awaiting approval, refused, or expired or revoked before approval.
 * Decided by `sentAt`, not status, because an unsent invitation can end in several states (E10).
 */
const wasNeverSent = (invitation: OrganisationInvitation): boolean => !invitation.sentAt;

/** How many overdue invitations one run of the expiry job handles; the rest wait for the next run. */
export const EXPIRY_BATCH = 200;

/** The Platform Admins' list (proposed addition to §7.2): default and largest page. */
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
/** Far beyond any real list; keeps `skip` within what the database query accepts. */
const MAX_PAGE_NUMBER = 10_000;
const MAX_REASON = 2000;

const MAX_ORG_NAME = 500;
const MAX_REGISTRATION_NUMBER = 100;
const MAX_EMAIL = 500;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A FOUNDATIONAL_ISSUER invitation's designation: its legal basis and its (entity type, credential type) pairs. */
const MAX_LEGAL_BASIS = 2000;
const MAX_SCOPE_ITEMS = 20;
/** The NDI Trust Registry's CredentialMap holds at most 10 unique credential types (FLOW-ORG-02 step 4a, AC-24). */
const MAX_CREDENTIAL_TYPES = 10;
const MAX_SCOPE_TEXT = 100;

export interface CreateInvitationInput {
  kind: InvitationKind;
  email: string;
  /** Kind O: the organisation's legal identity and purpose. */
  orgName?: string;
  registrationNumber?: string;
  purpose?: InvitationPurpose;
  purposeNote?: string;
  /**
   * FOUNDATIONAL_ISSUER only, and required there: the designation the invitation creates (EW-FLOW5-SD §3.1).
   * Its scope and legal basis are two-person approved with the invitation, before any organisation exists.
   */
  scope?: DesignationScopeItem[];
  legalBasis?: string;
  /** Root-issued Kind A only (S9, S10). */
  rootCustodians?: string[];
  rootReason?: string;
}

export interface InviteeView {
  id: string;
  kind: InvitationKind;
  status: InvitationStatus;
  invitedBy: string | null;
  orgName: string | null;
  registrationNumber: string | null;
  purpose: InvitationPurpose | null;
  purposeNote: string | null;
  expiresAt: Date | null;
  /** The organisation registered with this invitation, so Studio can offer to finish it rather than register again. */
  registeredOrgId: string | null;
  /** FOUNDATIONAL_ISSUER: what accepting makes the organisation answerable for; otherwise null. */
  designation: DesignationSummary | null;
}

/** Query for the Platform Admins' list; every field optional. Unknown values are refused (INVALID_REQUEST). */
export interface PlatformInvitationQuery {
  status?: unknown;
  kind?: unknown;
  pageNumber?: unknown;
  pageSize?: unknown;
}

/** A list row, with the names Studio shows instead of "another administrator". */
export interface PlatformInvitationItem extends OrganisationInvitation {
  /** Who invited: "The NDI platform team" for the root account, which is never named as a person. */
  createdByName: string | null;
  /** Who asked the inviter for more information, if anyone did. */
  infoRequestedByName: string | null;
  /** FOUNDATIONAL_ISSUER: the scope and legal basis the approver approves with it (FLOW-ORG-02 P1); otherwise null. */
  designation: DesignationSummary | null;
}

export interface PlatformInvitationPage {
  totalItems: number;
  pageNumber: number;
  pageSize: number;
  items: PlatformInvitationItem[];
}

/** Whether the root account may issue an admin invitation right now (S9). */
export interface RootStatus {
  /**
   * True while fewer than two named Platform Admins are active. Issuing still needs the custodians present
   * and the Kind A purpose; otherwise E14.
   */
  rootMayIssue: boolean;
}

export interface CreateInvitationResult {
  invitation: OrganisationInvitation;
  /** False when a live invitation for this address (and purpose) already existed: §7.2 idempotency. */
  created: boolean;
  /** Whether the invitation email was delivered; undefined while it awaits approval (E8). */
  delivered?: boolean;
}

export function invitationError(code: InvitationErrorCode): HttpException {
  return new HttpException({ code, message: INVITATION_MESSAGES[code] }, STATUS_OF[code]);
}

/** A failure's code or type only: a message can carry an address or other personal data. */
function errorName(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return String(code ?? name ?? 'unknown error');
}

function optionalOneOf<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  if (null === raw || raw === undefined || '' === raw) {
    return undefined;
  }
  if (!allowed.includes(raw as T)) {
    throw invitationError(InvitationErrorCode.INVALID_REQUEST);
  }
  return raw as T;
}

function positiveWholeNumber(raw: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (null === raw || raw === undefined || '' === raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || 1 > value || value > max) {
    throw invitationError(InvitationErrorCode.INVALID_REQUEST);
  }
  return value;
}

function normaliseEmail(raw: unknown): string {
  const email = 'string' === typeof raw ? raw.trim().toLowerCase() : '';
  if (!email || email.length > MAX_EMAIL || !EMAIL_PATTERN.test(email)) {
    throw invitationError(InvitationErrorCode.INVALID_REQUEST);
  }
  return email;
}

function requiredText(raw: unknown, max?: number): string {
  const text = 'string' === typeof raw ? raw.trim() : '';
  if (!text || (max && text.length > max)) {
    throw invitationError(InvitationErrorCode.INVALID_REQUEST);
  }
  return text;
}

function optionalText(raw: unknown, max?: number): string | null {
  if (null === raw || raw === undefined || ('string' === typeof raw && !raw.trim())) {
    return null;
  }
  return requiredText(raw, max);
}

/**
 * A FOUNDATIONAL_ISSUER invitation with no designation: still open from before designations were created
 * with the invitation, or created by an older service during a release. Accepting it would register the
 * organisation with no designation to activate, so it is never approved and is void at acceptance.
 */
function lacksDesignation(invitation: OrganisationInvitation): boolean {
  return InvitationPurpose.FOUNDATIONAL_ISSUER === invitation.purpose && !invitation.designationId;
}

/** Callers used to pass designationId; it is now created with the invitation, so one in a request is refused. */
function hasDesignationId(input: unknown): boolean {
  const { designationId } = (input ?? {}) as { designationId?: unknown };
  return designationId !== undefined && null !== designationId;
}

/**
 * At least one (entity type, credential type) pair, each named, and no pair twice (EW-FLOW5-SD D6). The
 * database refuses a repeated pair too; checking here gives the caller INVALID_REQUEST instead of a failure.
 * At most 10 distinct credential types, so that activation can list them all in the Trust Registry
 * (FLOW-ORG-02 AC-24); a credential type named for several entity types counts once.
 */
function designationScope(raw: unknown): DesignationScopeItem[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SCOPE_ITEMS) {
    throw invitationError(InvitationErrorCode.INVALID_REQUEST);
  }
  const scope = raw.map((item) => ({
    entityType: requiredText(item?.entityType, MAX_SCOPE_TEXT),
    credentialType: requiredText(item?.credentialType, MAX_SCOPE_TEXT)
  }));
  const pairs = new Set(scope.map(({ entityType, credentialType }) => JSON.stringify([entityType, credentialType])));
  if (pairs.size !== scope.length) {
    throw invitationError(InvitationErrorCode.INVALID_REQUEST);
  }
  if (new Set(scope.map(({ credentialType }) => credentialType)).size > MAX_CREDENTIAL_TYPES) {
    throw invitationError(InvitationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES);
  }
  return scope;
}

/**
 * Kind O and Kind A invitations (FLOW-ONB-02). Kind M stays in OrganizationService / org_invitations.
 *
 * Every rule the database cannot hold (Annex C.3 "Not enforced by the database") is checked here:
 * the approver is not the root account (E13), admins are active (P7, P8), anchoring (P9), the S9
 * condition and the expiry periods.
 */
@Injectable()
export class OrganisationInvitationsService {
  constructor(
    @Inject(ORGANISATION_INVITATION_STORE) private readonly store: OrganisationInvitationStore,
    @Inject(ROOT_ACCOUNT_POLICY) private readonly rootPolicy: RootAccountPolicy,
    @Inject(IDENTITY_CONFIRMATION_CHECK) private readonly identity: IdentityConfirmationCheck,
    @Inject(INVITATION_AUDIT) private readonly audit: InvitationAudit,
    @Inject(INVITATION_NOTIFIER) private readonly notifier: InvitationNotifier,
    @Inject(INVITATION_DESIGNATIONS) private readonly designations: InvitationDesignations,
    private readonly logger: Logger
  ) {}

  // ── Step 1: issue ───────────────────────────────────────────────────────────────────────────────

  async create(actor: InvitationActor, input: CreateInvitationInput): Promise<CreateInvitationResult> {
    const email = normaliseEmail(input?.email);
    const kind = input?.kind;
    if (InvitationKind.ORGANISATION !== kind && InvitationKind.PLATFORM_ADMIN !== kind) {
      throw invitationError(InvitationErrorCode.INVALID_REQUEST);
    }
    await this.assertRootAccountKnown(actor, 'issue');

    const issuedByRoot = this.rootPolicy.isRootAccount(actor);
    const target = InvitationKind.ORGANISATION === kind ? this.organisationTarget(input) : this.adminTarget(input);
    let rootCustodians: string[] = [];
    let rootReason: string | null = null;

    if (issuedByRoot) {
      // S9 / P8: the root account issues Kind A only, while fewer than two named admins are active,
      // and names the custodians present. Checked server-side; failures are E14, never E1.
      rootCustodians = (Array.isArray(input?.rootCustodians) ? input.rootCustodians : [])
        .map((c) => ('string' === typeof c ? c.trim() : ''))
        .filter(Boolean);
      rootReason = optionalText(input?.rootReason);
      const activeAdmins = await this.countNamedActiveAdmins();
      if (InvitationKind.PLATFORM_ADMIN !== kind || !rootCustodians.length || 2 <= activeAdmins) {
        this.logger.warn(
          `[security] ROOT_ACCOUNT_USED control failure: root account ${actor.id} attempted to issue a ${kind} invitation ` +
            `outside S9 (named active admins: ${activeAdmins}, custodians named: ${rootCustodians.length})`
        );
        throw invitationError(InvitationErrorCode.E14_ROOT_OUTSIDE_S9);
      }
    } else {
      await this.assertPlatformAdmin(actor, 'issue');
      await this.assertIdentityConfirmed(actor.id);
    }

    if (InvitationKind.PLATFORM_ADMIN === kind && (await this.isPlatformAdminEmail(email))) {
      throw invitationError(InvitationErrorCode.E3_ALREADY_PLATFORM_ADMIN);
    }

    // P3: approval follows the capability being granted; every Kind A needs it unless root-issued.
    const requiresApproval = issuedByRoot
      ? false
      : InvitationKind.PLATFORM_ADMIN === kind || InvitationPurpose.BUSINESS_REGISTRATION !== target.purpose;

    if (requiresApproval) {
      const activeAdmins = await this.countNamedActiveAdmins();
      if (2 > activeAdmins) {
        this.logger.warn(
          `[security] PLATFORM_ADMIN_SHORTFALL: ${activeAdmins} named Platform Admin(s) active; ` +
            `invitation by ${actor.id} not issued (E12)`
        );
        throw invitationError(InvitationErrorCode.E12_NO_SECOND_ADMIN);
      }
    }

    const existing = await this.store.findLive(kind, email, target.purpose);
    if (existing) {
      return { invitation: existing, created: false };
    }

    const now = new Date();
    let invitation: OrganisationInvitation;
    try {
      invitation = await this.store.transaction(async (tx) => {
        // Kind N: the invitation creates the designation, PENDING, so its scope and legal basis are approved
        // with the invitation (EW-FLOW5-SD §3.1, D2). A refused create rolls both back.
        const designationId = target.designation
          ? await this.designations.propose(tx, { proposedBy: actor.id, ...target.designation })
          : null;
        const created = await tx.create({
          createdBy: actor.id,
          lastChangedBy: actor.id,
          kind,
          email,
          status: requiresApproval ? InvitationStatus.PENDING_APPROVAL : InvitationStatus.PENDING,
          orgName: target.orgName,
          registrationNumber: target.registrationNumber,
          purpose: target.purpose,
          purposeNote: target.purposeNote,
          designationId,
          requiresApproval,
          approvalDeadline: requiresApproval ? new Date(now.getTime() + APPROVAL_WINDOW_MS) : null,
          issuedByRoot,
          rootCustodians,
          rootReason,
          sentAt: requiresApproval ? null : now,
          lastSentAt: requiresApproval ? null : now,
          expiresAt: requiresApproval ? null : new Date(now.getTime() + INVITATION_LIFETIME_MS[kind])
        });
        // What was offered; the invitee's email stays off the chain, which can never be erased.
        await this.record(tx, 'CREATED', created, actor.id, {
          purpose: created.purpose,
          orgName: created.orgName,
          registrationNumber: created.registrationNumber,
          purposeNote: created.purposeNote,
          designationId: created.designationId,
          ...(target.designation ? target.designation : {}),
          requiresApproval: created.requiresApproval,
          ...(issuedByRoot ? { issuedByRoot, rootCustodians, rootReason } : {})
        });
        return created;
      });
    } catch (error) {
      if (error instanceof LiveInvitationExistsError) {
        const live = await this.store.findLive(kind, email, target.purpose);
        if (live) {
          return { invitation: live, created: false };
        }
      }
      throw error;
    }

    if (issuedByRoot) {
      // Custodian names and the reason are typed by people; a link in them must not reach the logs.
      this.logger.warn(
        redactLinks(
          `[security] ROOT_ACCOUNT_USED: root account issued Kind A invitation ${invitation.id}; ` +
            `custodians named: ${rootCustodians.join(', ')}${rootReason ? `; reason: ${rootReason}` : ''}`
        )
      );
    }

    if (InvitationStatus.PENDING === invitation.status) {
      return { invitation, created: true, delivered: await this.send(invitation) };
    }
    return { invitation, created: true };
  }

  // ── Step 2: second approval ──────────────────────────────────────────────────────────────────────

  async approve(actor: InvitationActor, invitationId: string): Promise<CreateInvitationResult> {
    const invitation = await this.loadForDecision(actor, invitationId, 'approve');
    if (lacksDesignation(invitation)) {
      // One issued before designations were created with it, or by an older service: there is nothing to approve.
      throw invitationError(InvitationErrorCode.WRONG_STATE);
    }
    const now = new Date();
    const approved = await this.store.transaction(async (tx) => {
      const updated = await tx.updateIfStatus(invitation.id, InvitationStatus.PENDING_APPROVAL, {
        status: InvitationStatus.PENDING,
        approvedBy: actor.id,
        approvedAt: now,
        sentAt: now,
        lastSentAt: now,
        expiresAt: new Date(now.getTime() + INVITATION_LIFETIME_MS[invitation.kind]),
        lastChangedBy: actor.id,
        lastChangedDateTime: now
      });
      if (!updated) {
        throw invitationError(InvitationErrorCode.WRONG_STATE);
      }
      // D2: the invitation's second approval is the designation's. One withdrawn meanwhile (FLOW-ORG-02 A3)
      // can't be approved, so the invitation isn't sent either.
      if (
        updated.designationId &&
        !(await this.designations.recordApproval(tx, updated.designationId, actor.id, now))
      ) {
        throw invitationError(InvitationErrorCode.WRONG_STATE);
      }
      await this.record(tx, 'APPROVED', updated, actor.id);
      return updated;
    });
    return { invitation: approved, created: false, delivered: await this.send(approved) };
  }

  async reject(actor: InvitationActor, invitationId: string, reason: unknown): Promise<OrganisationInvitation> {
    const rejectReason = 'string' === typeof reason ? reason.trim() : '';
    if (!rejectReason) {
      throw invitationError(InvitationErrorCode.E16_REASON_REQUIRED);
    }
    const invitation = await this.loadForDecision(actor, invitationId, 'reject');
    const now = new Date();
    const rejected = await this.store.transaction(async (tx) => {
      const updated = await tx.updateIfStatus(invitation.id, InvitationStatus.PENDING_APPROVAL, {
        status: InvitationStatus.REJECTED,
        rejectedBy: actor.id,
        rejectedAt: now,
        rejectReason,
        lastChangedBy: actor.id,
        lastChangedDateTime: now
      });
      if (!updated) {
        throw invitationError(InvitationErrorCode.WRONG_STATE);
      }
      await this.withdrawDesignation(tx, updated, DesignationWithdrawalReason.REFUSED, actor.id, now, rejectReason);
      await this.record(tx, 'REJECTED', updated, actor.id, { reason: rejectReason });
      return updated;
    });
    await this.tell(rejected, 'REJECTED', () => this.notifier.inviterTold(rejected, 'REJECTED'));
    return rejected;
  }

  /** A3: the second approver asks the inviter for more information; the status does not change. */
  async requestInformation(
    actor: InvitationActor,
    invitationId: string,
    question: unknown
  ): Promise<OrganisationInvitation> {
    const infoRequest = requiredText(question);
    const invitation = await this.loadForDecision(actor, invitationId, 'ask about');
    const now = new Date();
    const updated = await this.store.transaction(async (tx) => {
      const changed = await tx.updateIfStatus(invitation.id, InvitationStatus.PENDING_APPROVAL, {
        infoRequestedBy: actor.id,
        infoRequestedAt: now,
        infoRequest,
        infoRespondedAt: null,
        infoResponse: null,
        lastChangedBy: actor.id,
        lastChangedDateTime: now
      });
      if (!changed) {
        throw invitationError(InvitationErrorCode.WRONG_STATE);
      }
      await this.record(tx, 'INFO_REQUESTED', changed, actor.id, { question: infoRequest });
      return changed;
    });
    await this.tell(updated, 'INFO_REQUESTED', () => this.notifier.inviterTold(updated, 'INFO_REQUESTED'));
    return updated;
  }

  /** A3: only the inviter replies, and only to an open question. */
  async respondToInformationRequest(
    actor: InvitationActor,
    invitationId: string,
    answer: unknown
  ): Promise<OrganisationInvitation> {
    const infoResponse = requiredText(answer);
    const invitation = await this.loadOrNotFound(invitationId);
    if (invitation.createdBy !== actor.id) {
      throw invitationError(InvitationErrorCode.E1_NOT_AUTHORISED);
    }
    if (InvitationStatus.PENDING_APPROVAL !== invitation.status || !invitation.infoRequest || invitation.infoResponse) {
      throw invitationError(InvitationErrorCode.WRONG_STATE);
    }
    const now = new Date();
    const updated = await this.store.transaction(async (tx) => {
      const changed = await tx.updateIfStatus(invitation.id, InvitationStatus.PENDING_APPROVAL, {
        infoRespondedAt: now,
        infoResponse,
        lastChangedBy: actor.id,
        lastChangedDateTime: now
      });
      if (!changed) {
        throw invitationError(InvitationErrorCode.WRONG_STATE);
      }
      await this.record(tx, 'INFO_RESPONDED', changed, actor.id, { answer: infoResponse });
      return changed;
    });
    await this.tell(updated, 'INFO_RESPONDED', () => this.notifier.approverTold(updated, 'INFO_RESPONDED'));
    return updated;
  }

  // ── The Platform Admins' lists, resend and revoke (proposed additions to §7.2) ────────────────────

  /**
   * The approvals queue and the pending list for Studio. A Platform Admin sees every Kind O and Kind A
   * invitation; the root account sees only those it issued (S9). Read-only, so P9 is not required; every
   * action taken from the list checks it.
   */
  async listForPlatform(actor: InvitationActor, query: PlatformInvitationQuery): Promise<PlatformInvitationPage> {
    const status = optionalOneOf(query?.status, Object.values(InvitationStatus));
    const kind = optionalOneOf(query?.kind, Object.values(InvitationKind));
    const pageNumber = positiveWholeNumber(query?.pageNumber, 1, MAX_PAGE_NUMBER);
    const pageSize = Math.min(positiveWholeNumber(query?.pageSize, DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);
    // The root account sees only what it issued (S9), so this needs root recognised.
    await this.assertRootAccountKnown(actor, 'list');

    const isRoot = this.rootPolicy.isRootAccount(actor);
    if (isRoot) {
      this.logger.warn(`[security] ROOT_ACCOUNT_USED: root account ${actor.id} listed the invitations it issued`);
    } else {
      await this.assertPlatformAdmin(actor, 'list');
    }

    const { items, total } = await this.store.listForPlatform({
      createdBy: isRoot ? actor.id : undefined,
      status,
      kind,
      skip: (pageNumber - 1) * pageSize,
      take: pageSize
    });
    // One query for the page's names, not one per row.
    const [names, designations] = await Promise.all([
      this.store.getUserNames(
        items.flatMap((item) => [item.issuedByRoot ? null : item.createdBy, item.infoRequestedBy]).filter(Boolean)
      ),
      this.designationsOf(items)
    ]);
    return {
      totalItems: total,
      pageNumber,
      pageSize,
      items: items.map((item) => ({
        ...item,
        createdByName: item.issuedByRoot ? ROOT_INVITER_NAME : (names.get(item.createdBy) ?? null),
        infoRequestedByName: item.infoRequestedBy ? (names.get(item.infoRequestedBy) ?? null) : null,
        designation: designations.get(item.designationId) ?? null
      }))
    };
  }

  /**
   * Whether the root account may issue an admin invitation now (S9: fewer than two named Platform Admins
   * active), so Studio can say so before the custodian form instead of after an E14. The same count as the
   * check on issue. For the root account and Platform Admins.
   */
  async rootStatus(actor: InvitationActor): Promise<RootStatus> {
    await this.assertRootAccountKnown(actor, 'read the root status');
    if (!this.rootPolicy.isRootAccount(actor)) {
      await this.assertPlatformAdmin(actor, 'read the root status');
    }
    return { rootMayIssue: 2 > (await this.countNamedActiveAdmins()) };
  }

  /**
   * Sends the same invitation email again: same link, same expiry (E8 "resend the same link"). Only the
   * inviter, while the invitation is PENDING. The root account may resend its own (FLOW-ONB-02 v0.6).
   * `lastSentAt` records the attempt, as create and approve do; whether the email went is `delivered`.
   * It grants nothing, so P9 does not apply (ADR-001: anchoring only where authority is granted).
   */
  async resend(actor: InvitationActor, invitationId: string): Promise<CreateInvitationResult> {
    await this.assertRootAccountKnown(actor, 'resend');
    const isRoot = this.rootPolicy.isRootAccount(actor);
    if (!isRoot) {
      await this.assertPlatformAdmin(actor, 'resend');
    }
    const invitation = await this.loadOrNotFound(invitationId);
    if (invitation.createdBy !== actor.id) {
      this.logger.warn(`Invitation resend refused for user ${actor.id}: not the inviter of ${invitation.id} (E1)`);
      throw invitationError(InvitationErrorCode.E1_NOT_AUTHORISED);
    }
    await this.assertPending(invitation);

    const now = new Date();
    const resent = await this.store.updateIfStatus(invitation.id, InvitationStatus.PENDING, {
      lastSentAt: now,
      lastChangedBy: actor.id,
      lastChangedDateTime: now
    });
    if (!resent) {
      throw invitationError(InvitationErrorCode.WRONG_STATE);
    }
    if (isRoot) {
      this.logger.warn(`[security] ROOT_ACCOUNT_USED: root account resent invitation ${resent.id}`);
    }
    const delivered = await this.send(resent);
    // A resend changes no membership, authority or trust, so it is logged, not written to the audit store.
    this.logger.log(`Invitation ${resent.id} resent by ${actor.id}; delivered: ${delivered}`);
    return { invitation: resent, created: false, delivered };
  }

  /**
   * Cancels an invitation before it is accepted. REVOKED is terminal and the link then shows E5.
   * - Awaiting approval: only the inviter may withdraw it (SCR-INV-02). Another admin refuses it
   *   instead, which needs a reason (E16), so revoke cannot be a refusal without one.
   * - Sent (PENDING): the inviter or any Platform Admin.
   * - The root account: only an invitation it issued (S9).
   * It grants nothing, so P9 does not apply. Idempotent: revoking a revoked invitation returns it
   * unchanged. The inviter is told when someone else revokes it.
   */
  async revoke(actor: InvitationActor, invitationId: string, reason: unknown): Promise<OrganisationInvitation> {
    const revokeReason = optionalText(reason, MAX_REASON);
    // Unrecognised, root would revoke as an ordinary admin: any sent invitation, unlogged (against S9).
    await this.assertRootAccountKnown(actor, 'revoke');
    const isRoot = this.rootPolicy.isRootAccount(actor);
    if (!isRoot) {
      await this.assertPlatformAdmin(actor, 'revoke');
    }
    const invitation = await this.loadOrNotFound(invitationId);
    if (isRoot && invitation.createdBy !== actor.id) {
      this.logger.warn(
        `[security] ROOT_ACCOUNT_USED control failure: root account ${actor.id} attempted to revoke invitation ` +
          `${invitation.id}, which it did not issue (E1)`
      );
      throw invitationError(InvitationErrorCode.E1_NOT_AUTHORISED);
    }
    if (InvitationStatus.REVOKED === invitation.status) {
      return invitation;
    }
    if (InvitationStatus.PENDING_APPROVAL === invitation.status && invitation.createdBy !== actor.id) {
      this.logger.warn(
        `Invitation revoke refused for user ${actor.id}: ${invitation.id} awaits approval, so only its inviter ` +
          'may withdraw it; refusing it needs a reason (E1)'
      );
      throw invitationError(InvitationErrorCode.E1_NOT_AUTHORISED);
    }
    if (InvitationStatus.PENDING_APPROVAL !== invitation.status) {
      await this.assertPending(invitation);
    } else if (invitation.approvalDeadline && invitation.approvalDeadline.getTime() <= Date.now()) {
      await this.expire(invitation, new Date());
      throw invitationError(InvitationErrorCode.E4_EXPIRED);
    }

    const now = new Date();
    const revoked = await this.store.transaction(async (tx) => {
      const updated = await tx.updateIfStatus(invitation.id, invitation.status, {
        status: InvitationStatus.REVOKED,
        revokedBy: actor.id,
        revokedAt: now,
        revokeReason,
        lastChangedBy: actor.id,
        lastChangedDateTime: now
      });
      if (updated) {
        await this.withdrawDesignation(
          tx,
          updated,
          DesignationWithdrawalReason.INVITATION_REVOKED,
          actor.id,
          now,
          revokeReason
        );
        await this.record(tx, 'REVOKED', updated, actor.id, revokeReason ? { reason: revokeReason } : undefined);
      }
      return updated;
    });
    if (!revoked) {
      // Changed concurrently: another revoke is the same outcome; anything else is a conflict.
      const current = await this.store.findById(invitation.id);
      if (InvitationStatus.REVOKED === current?.status) {
        return current;
      }
      throw invitationError(InvitationErrorCode.WRONG_STATE);
    }

    if (isRoot) {
      this.logger.warn(`[security] ROOT_ACCOUNT_USED: root account revoked invitation ${revoked.id}`);
    }
    if (revoked.createdBy !== actor.id) {
      try {
        await this.notifier.inviterTold(revoked, 'REVOKED');
      } catch (error) {
        this.logger.warn(`Invitation ${revoked.id} revoked, but the inviter could not be told: ${errorName(error)}`);
      }
    }
    return revoked;
  }

  // ── Steps 5–9: the invitee ───────────────────────────────────────────────────────────────────────

  async listForInvitee(actor: InvitationActor): Promise<InviteeView[]> {
    const email = this.inviteeEmail(actor);
    const invitations = (await this.store.listForEmail(email)).filter((i) => !wasNeverSent(i));
    const designations = await this.designationsOf(invitations);
    return Promise.all(invitations.map((i) => this.view(i, designations)));
  }

  async readForInvitee(actor: InvitationActor, invitationId: string): Promise<InviteeView> {
    return this.view(await this.loadForInvitee(actor, invitationId));
  }

  async decline(actor: InvitationActor, invitationId: string): Promise<InviteeView> {
    const invitation = await this.loadPendingForInvitee(actor, invitationId);
    const now = new Date();
    const declined = await this.store.transaction(async (tx) => {
      const updated = await tx.updateIfStatus(invitation.id, InvitationStatus.PENDING, {
        status: InvitationStatus.DECLINED,
        declinedAt: now,
        lastChangedBy: actor.id,
        lastChangedDateTime: now
      });
      if (!updated) {
        throw invitationError(InvitationErrorCode.WRONG_STATE);
      }
      await this.withdrawDesignation(tx, updated, DesignationWithdrawalReason.INVITATION_DECLINED, actor.id, now);
      await this.record(tx, 'DECLINED', updated, actor.id);
      return updated;
    });
    await this.tell(declined, 'DECLINED', () => this.notifier.inviterTold(declined, 'DECLINED'));
    return this.view(declined);
  }

  async accept(actor: InvitationActor, invitationId: string): Promise<InviteeView> {
    // The S9 re-check counts named admins, which needs root recognised.
    await this.assertRootAccountKnown(actor, 'accept');
    const invitation = await this.loadPendingForInvitee(actor, invitationId);
    // P9: Kind O and Kind A invitees confirm their identity first; the invitation stays PENDING (E15).
    await this.assertIdentityConfirmed(actor.id);

    // Step 8. For Kind A, steps 8 and 9 are one transaction serialised on the platform
    // administration organisation, so two acceptances cannot both pass the S9 re-check.
    const run =
      InvitationKind.PLATFORM_ADMIN === invitation.kind
        ? this.store.serialisedOnPlatformAdmins.bind(this.store)
        : this.store.transaction.bind(this.store);

    const outcome: { accepted?: OrganisationInvitation; voided?: boolean } = await run(
      async (tx: OrganisationInvitationStore) => {
        const current = await tx.findById(invitation.id);
        if (!current || InvitationStatus.PENDING !== current.status) {
          throw invitationError(InvitationErrorCode.WRONG_STATE);
        }
        const now = new Date();
        const voidReason = await this.recheckAuthority(tx, current);
        if (voidReason) {
          const voided = await tx.updateIfStatus(current.id, InvitationStatus.PENDING, {
            status: InvitationStatus.VOID,
            voidedAt: now,
            voidReason,
            lastChangedBy: actor.id,
            lastChangedDateTime: now
          });
          if (voided) {
            // Ended by the system, not by the invitee, so the designation records no one as withdrawing it.
            await this.withdrawDesignation(tx, voided, DesignationWithdrawalReason.INVITATION_VOID, null, now);
            await this.record(tx, 'VOIDED', voided, actor.id, { reason: voidReason });
          }
          return { voided: true };
        }
        const accepted = await tx.updateIfStatus(current.id, InvitationStatus.PENDING, {
          status: InvitationStatus.ACCEPTED,
          acceptedBy: actor.id,
          acceptedAt: now,
          lastChangedBy: actor.id,
          lastChangedDateTime: now
        });
        if (!accepted) {
          throw invitationError(InvitationErrorCode.WRONG_STATE);
        }
        if (InvitationKind.PLATFORM_ADMIN === accepted.kind) {
          await tx.grantPlatformAdmin(actor.id); // Q7
        }
        // Kind N: accepting the invitation is the authority's acceptance of the designation (EW-FLOW5-SD D4).
        // The re-check above saw it PENDING; losing it since is a concurrent withdrawal, so nothing is accepted.
        if (
          accepted.designationId &&
          !(await this.designations.recordAcceptance(tx, accepted.designationId, actor.id, now))
        ) {
          throw invitationError(InvitationErrorCode.WRONG_STATE);
        }
        // Kind O: the ACCEPTED record is the invitee's authorisation to register the organisation,
        // which InvitedRegistrationService uses once and records in registeredOrgId.
        await this.record(tx, 'ACCEPTED', accepted, actor.id);
        return { accepted };
      }
    );

    if (outcome.voided) {
      throw invitationError(InvitationErrorCode.E6_VOID);
    }
    return this.view(outcome.accepted);
  }

  // ── Expiry (E4, E10) ─────────────────────────────────────────────────────────────────────────────

  /**
   * The expiry job (E4, E10, AC-04), run by OrganisationInvitationExpiryScheduler. Marks overdue invitations
   * EXPIRED and tells each inviter. One invitation that fails is logged and left for the next run; it does
   * not stop the rest. Replicas running it at the same time are harmless: each invitation is expired by a
   * conditional update that only one of them can win, and only the winner tells the inviter.
   */
  async expireOverdue(now = new Date(), limit = EXPIRY_BATCH): Promise<number> {
    let expired = 0;
    for (const invitation of await this.store.listOverdue(now, limit)) {
      let updated: OrganisationInvitation | null;
      try {
        updated = await this.expire(invitation, now);
      } catch (error) {
        this.logger.error(`Invitation ${invitation.id} could not be expired; retried next run: ${errorName(error)}`);
        continue;
      }
      if (!updated) {
        continue;
      }
      expired++;
      try {
        await this.notifier.inviterTold(updated, 'EXPIRED');
      } catch (error) {
        this.logger.warn(`Invitation ${invitation.id} expired, but the inviter could not be told: ${errorName(error)}`);
      }
    }
    return expired;
  }

  // ── Internals ────────────────────────────────────────────────────────────────────────────────────

  private organisationTarget(input: CreateInvitationInput): {
    orgName: string;
    registrationNumber: string | null;
    purpose: InvitationPurpose;
    purposeNote: string | null;
    designation: { legalBasis: string; scope: DesignationScopeItem[] } | null;
  } {
    const purpose = input?.purpose;
    if (
      InvitationPurpose.FOUNDATIONAL_ISSUER !== purpose &&
      InvitationPurpose.BUSINESS_REGISTRATION !== purpose &&
      InvitationPurpose.ACCREDITATION !== purpose
    ) {
      throw invitationError(InvitationErrorCode.INVALID_REQUEST);
    }
    // An ACCREDITATION invitation is created by FLOW-ACC-01 step 3, already approved with the
    // accreditation's approval (Annex C.1 approvedBy), not through this endpoint.
    if (InvitationPurpose.ACCREDITATION === purpose) {
      throw invitationError(InvitationErrorCode.INVALID_REQUEST);
    }
    // The designation is created here, never named by the caller: an id from the request would let an
    // invitation claim a designation two admins never approved with it.
    if (hasDesignationId(input)) {
      throw invitationError(InvitationErrorCode.INVALID_REQUEST);
    }
    let designation: { legalBasis: string; scope: DesignationScopeItem[] } | null = null;
    if (InvitationPurpose.FOUNDATIONAL_ISSUER === purpose) {
      designation = {
        legalBasis: requiredText(input?.legalBasis, MAX_LEGAL_BASIS),
        scope: designationScope(input?.scope)
      };
    } else if (input?.legalBasis !== undefined || input?.scope !== undefined) {
      throw invitationError(InvitationErrorCode.INVALID_REQUEST);
    }
    return {
      orgName: requiredText(input?.orgName, MAX_ORG_NAME),
      registrationNumber: optionalText(input?.registrationNumber, MAX_REGISTRATION_NUMBER),
      purpose,
      purposeNote: optionalText(input?.purposeNote),
      designation
    };
  }

  private adminTarget(input: CreateInvitationInput): {
    orgName: null;
    registrationNumber: null;
    purpose: null;
    purposeNote: null;
    designation: null;
  } {
    // Kind A names no organisation: the platform administration organisation and role are implied.
    if (
      input?.orgName ||
      input?.registrationNumber ||
      input?.purpose ||
      hasDesignationId(input) ||
      input?.legalBasis !== undefined ||
      input?.scope !== undefined
    ) {
      throw invitationError(InvitationErrorCode.INVALID_REQUEST);
    }
    return { orgName: null, registrationNumber: null, purpose: null, purposeNote: null, designation: null };
  }

  /** P7: named (not the root account) Platform Admins. The platform records no locked or suspended state. */
  private async countNamedActiveAdmins(): Promise<number> {
    const admins = await this.store.listPlatformAdmins();
    return admins.filter((admin) => !this.rootPolicy.isRootAccount(admin)).length;
  }

  private async isPlatformAdminEmail(email: string): Promise<boolean> {
    const admins = await this.store.listPlatformAdmins();
    return admins.some((admin) => admin.email?.trim().toLowerCase() === email);
  }

  private async assertPlatformAdmin(actor: InvitationActor, action: string): Promise<void> {
    if (!(await this.store.isPlatformAdmin(actor.id))) {
      this.logger.warn(`Invitation ${action} refused for user ${actor.id}: not a Platform Admin (E1)`);
      throw invitationError(InvitationErrorCode.E1_NOT_AUTHORISED);
    }
  }

  private async assertIdentityConfirmed(userId: string): Promise<void> {
    if (!(await this.identity.isConfirmed(userId))) {
      throw invitationError(InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED);
    }
  }

  /** Step 2 checks, in order: root (E13), authority (E1), distinct from the inviter (E11), P9, state. */
  private async loadForDecision(
    actor: InvitationActor,
    invitationId: string,
    action: string
  ): Promise<OrganisationInvitation> {
    // Approve, reject and ask all depend on recognising root (E13), so all refuse while it's unknown.
    await this.assertRootAccountKnown(actor, action);
    const invitation = await this.loadOrNotFound(invitationId);
    if (this.rootPolicy.isRootAccount(actor)) {
      this.logger.warn(
        `[security] ROOT_ACCOUNT_USED control failure: root account ${actor.id} attempted to ${action} invitation ${invitation.id} (E13)`
      );
      throw invitationError(InvitationErrorCode.E13_ROOT_CANNOT_APPROVE);
    }
    await this.assertPlatformAdmin(actor, action);
    if (invitation.createdBy === actor.id) {
      this.logger.warn(
        `[security] SELF_APPROVAL control failure: user ${actor.id} attempted to ${action} their own invitation ${invitation.id} (E11)`
      );
      throw invitationError(InvitationErrorCode.E11_SELF_APPROVAL);
    }
    await this.assertIdentityConfirmed(actor.id);
    if (InvitationStatus.PENDING_APPROVAL !== invitation.status) {
      throw invitationError(InvitationErrorCode.WRONG_STATE);
    }
    if (invitation.approvalDeadline && invitation.approvalDeadline.getTime() <= Date.now()) {
      const expired = await this.expire(invitation, new Date());
      if (expired) {
        await this.tell(expired, 'EXPIRED', () => this.notifier.inviterTold(expired, 'EXPIRED'));
      }
      throw invitationError(InvitationErrorCode.E4_EXPIRED);
    }
    return invitation;
  }

  private inviteeEmail(actor: InvitationActor): string {
    // E18 is checked before the address is compared, so it reveals nothing about whom an invitation is for.
    if (!actor.isEmailVerified || !actor.email) {
      throw invitationError(InvitationErrorCode.E18_EMAIL_NOT_VERIFIED);
    }
    return actor.email.trim().toLowerCase();
  }

  /** S3: only the invited address, compared ignoring case with the user's own verified record. */
  private async loadForInvitee(actor: InvitationActor, invitationId: string): Promise<OrganisationInvitation> {
    const email = this.inviteeEmail(actor);
    const invitation = await this.store.findById(invitationId);
    if (!invitation || wasNeverSent(invitation)) {
      throw invitationError(InvitationErrorCode.NOT_FOUND);
    }
    if (invitation.email !== email) {
      throw invitationError(InvitationErrorCode.E17_DIFFERENT_ADDRESS);
    }
    return invitation;
  }

  private async loadPendingForInvitee(actor: InvitationActor, invitationId: string): Promise<OrganisationInvitation> {
    const invitation = await this.loadForInvitee(actor, invitationId);
    await this.assertPending(invitation);
    return invitation;
  }

  /** PENDING and unexpired, or the code for why not; an overdue invitation is marked EXPIRED (E4). */
  private async assertPending(invitation: OrganisationInvitation): Promise<void> {
    switch (invitation.status) {
      case InvitationStatus.ACCEPTED:
        throw invitationError(InvitationErrorCode.E7_ALREADY_ACCEPTED);
      case InvitationStatus.REVOKED:
        throw invitationError(InvitationErrorCode.E5_REVOKED);
      case InvitationStatus.VOID:
        throw invitationError(InvitationErrorCode.E6_VOID);
      case InvitationStatus.EXPIRED:
        throw invitationError(InvitationErrorCode.E4_EXPIRED);
      case InvitationStatus.PENDING:
        break;
      default:
        throw invitationError(InvitationErrorCode.WRONG_STATE);
    }
    if (invitation.expiresAt && invitation.expiresAt.getTime() <= Date.now()) {
      await this.expire(invitation, new Date());
      throw invitationError(InvitationErrorCode.E4_EXPIRED);
    }
  }

  /** Step 8 re-check; returns the reason to void, or null. */
  private async recheckAuthority(
    tx: OrganisationInvitationStore,
    invitation: OrganisationInvitation
  ): Promise<string | null> {
    if (invitation.designationId) {
      // NDI may withdraw a pending designation on its own (FLOW-ORG-02 A3); its invitation then grants nothing.
      const designation = (await this.designations.describe(tx, [invitation.designationId])).get(
        invitation.designationId
      );
      if ('PENDING' !== designation?.status) {
        return 'The designation this invitation brings on is no longer pending';
      }
    } else if (lacksDesignation(invitation)) {
      return 'This foundational-issuer invitation has no designation to bring on';
    }
    if (invitation.issuedByRoot) {
      // S9: once two named admins are active, a still-pending root-issued invitation is void (E6, AC-16).
      const admins = await tx.listPlatformAdmins();
      const named = admins.filter((admin) => !this.rootPolicy.isRootAccount(admin)).length;
      return 2 <= named ? 'S9 no longer holds: two named Platform Admins are active' : null;
    }
    if (!(await tx.isPlatformAdmin(invitation.createdBy))) {
      return 'The inviter no longer holds the Platform Admin role';
    }
    return null;
  }

  private async expire(invitation: OrganisationInvitation, now: Date): Promise<OrganisationInvitation | null> {
    if (InvitationStatus.PENDING !== invitation.status && InvitationStatus.PENDING_APPROVAL !== invitation.status) {
      return null;
    }
    return this.store.transaction(async (tx) => {
      const updated = await tx.updateIfStatus(invitation.id, invitation.status, {
        status: InvitationStatus.EXPIRED,
        lastChangedBy: invitation.createdBy,
        lastChangedDateTime: now
      });
      if (updated) {
        // D18: a Kind N designation has no timer of its own; it ends with its invitation.
        await this.withdrawDesignation(tx, updated, DesignationWithdrawalReason.INVITATION_EXPIRED, null, now);
        await this.record(tx, 'EXPIRED', updated, invitation.createdBy, { unsent: !invitation.sentAt });
      }
      return updated;
    });
  }

  /** Kind N: the designation ends with its invitation (EW-FLOW5-SD §5.1), in the same transaction. */
  private async withdrawDesignation(
    tx: OrganisationInvitationStore,
    invitation: OrganisationInvitation,
    withdrawReason: DesignationWithdrawalReason,
    withdrawnBy: string | null,
    at: Date,
    reason: string | null = null
  ): Promise<void> {
    if (invitation.designationId) {
      await this.designations.withdraw(tx, invitation.designationId, {
        withdrawReason,
        reason,
        withdrawnBy,
        changedBy: invitation.lastChangedBy,
        at
      });
    }
  }

  private async loadOrNotFound(invitationId: string): Promise<OrganisationInvitation> {
    const invitation = await this.store.findById(invitationId);
    if (!invitation) {
      throw invitationError(InvitationErrorCode.NOT_FOUND);
    }
    return invitation;
  }

  private async send(invitation: OrganisationInvitation): Promise<boolean> {
    try {
      return await this.notifier.invitationSent(invitation);
    } catch {
      // E8: the invitation stays PENDING and the failure is surfaced to the inviter.
      this.logger.warn(`Invitation ${invitation.id} could not be delivered (E8)`);
      return false;
    }
  }

  /**
   * Fails closed when this service can't tell who the root account is (Tashi's and Dev's reviews of #157):
   * the root account would otherwise pass as an ordinary Platform Admin, approving, rejecting or asking (E13)
   * and counting as a named admin under S9. Every action that asks "is this root?" calls this first.
   * Until an operator marks the root account, its flag is false for everyone, so this is what fails closed.
   */
  private async assertRootAccountKnown(actor: InvitationActor, action: string): Promise<void> {
    if (!(await this.rootPolicy.isRootAccountKnown())) {
      this.logger.error(
        `[security] ROOT_ACCOUNT_UNKNOWN: no account is marked as the NDI root account (user.isRootAccount); ` +
          `${action} refused for user ${actor.id}`
      );
      throw invitationError(InvitationErrorCode.UNAVAILABLE);
    }
  }

  /**
   * Tells the inviter or the approvers about a change that is already saved. E8: a delivery failure never
   * undoes the change, so a failed email is logged (by error name only) and the caller still gets the result.
   */
  private async tell(invitation: OrganisationInvitation, event: string, send: () => Promise<void>): Promise<void> {
    try {
      await send();
    } catch (error) {
      this.logger.warn(`Invitation ${invitation.id} ${event}, but the email could not be sent: ${errorName(error)}`);
    }
  }

  private async record(
    tx: OrganisationInvitationStore,
    action: InvitationAuditEvent['action'],
    invitation: OrganisationInvitation,
    actorId: string,
    detail?: Record<string, unknown>
  ): Promise<void> {
    await this.audit.record(tx, { action, invitationId: invitation.id, kind: invitation.kind, actorId, detail });
  }

  /** The designations of these invitations, in one read; an invitation without one has no entry. */
  private async designationsOf(invitations: OrganisationInvitation[]): Promise<Map<string, DesignationSummary>> {
    const ids = invitations.map((invitation) => invitation.designationId).filter(Boolean);
    return ids.length ? this.designations.describe(null, ids) : new Map();
  }

  private async view(
    invitation: OrganisationInvitation,
    designations?: Map<string, DesignationSummary>
  ): Promise<InviteeView> {
    const known = designations ?? (await this.designationsOf([invitation]));
    return {
      id: invitation.id,
      kind: invitation.kind,
      status: invitation.status,
      invitedBy: invitation.issuedByRoot ? ROOT_INVITER_NAME : await this.store.getUserName(invitation.createdBy),
      orgName: invitation.orgName,
      registrationNumber: invitation.registrationNumber,
      purpose: invitation.purpose,
      purposeNote: invitation.purposeNote,
      expiresAt: invitation.expiresAt,
      registeredOrgId: invitation.registeredOrgId,
      designation: known.get(invitation.designationId) ?? null
    };
  }
}
