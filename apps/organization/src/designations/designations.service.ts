import { Inject, Injectable } from '@nestjs/common';
import { Invitation } from '@credebl/enum/enum';
import { AuditDetail, AuditTransaction, redactLinks } from '@credebl/audit-chain';
import {
  EMAIL_PATTERN,
  IDENTITY_CONFIRMATION_CHECK,
  IdentityConfirmationCheck,
  MAX_EMAIL
} from '../organisation-invitations/organisation-invitations.types';
import {
  AcceptedDesignation,
  ActivationFailure,
  ActivationInput,
  DEFAULT_PAGE_SIZE,
  DESIGNATION_STORE,
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationFilter,
  DesignationHolderType,
  DesignationKind,
  DesignationScopeItem,
  DesignationStatus,
  DesignationStore,
  DesignationWithdrawReason,
  Incumbent,
  MAX_CREDENTIAL_TYPES,
  MAX_INFO_TEXT,
  MAX_LEGAL_BASIS,
  MAX_OFFICIAL_NAME,
  MAX_PAGE_SIZE,
  MAX_REASON,
  MAX_SCOPE_ITEMS,
  MAX_SCOPE_TEXT,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal,
  ProposeDesignationInput,
  REASON_REQUIRED,
  SubmittedVia,
  WITHDRAWN_BY_NO_ONE,
  WithdrawalInput
} from './designations.types';

const SUBJECT = 'foundational_designation';
const AUDIT_REASON_CHARS = 1000;
const E = DesignationErrorCode;

/** Runs `work` in the caller's transaction when given one, else in its own. */
type Joined = { tx?: AuditTransaction };

function cleanScope(scope: DesignationScopeItem[]): DesignationScopeItem[] {
  if (!Array.isArray(scope) || !scope.length || MAX_SCOPE_ITEMS < scope.length) {
    throw new DesignationError(
      E.INVALID_REQUEST,
      `The scope needs 1 to ${MAX_SCOPE_ITEMS} (entity type, credential type) pairs.`
    );
  }
  const seen = new Set<string>();
  const items = scope.map((item) => {
    const entityType = 'string' === typeof item?.entityType ? item.entityType.trim() : '';
    const credentialType = 'string' === typeof item?.credentialType ? item.credentialType.trim() : '';
    if (
      !entityType ||
      !credentialType ||
      MAX_SCOPE_TEXT < entityType.length ||
      MAX_SCOPE_TEXT < credentialType.length
    ) {
      throw new DesignationError(
        E.INVALID_REQUEST,
        `Each scope pair needs an entity type and a credential type of at most ${MAX_SCOPE_TEXT} characters.`
      );
    }
    const key = JSON.stringify([entityType, credentialType]);
    if (seen.has(key)) {
      throw new DesignationError(E.INVALID_REQUEST, `The scope names (${entityType}, ${credentialType}) twice.`);
    }
    seen.add(key);
    return { entityType, credentialType };
  });
  if (MAX_CREDENTIAL_TYPES < new Set(items.map((item) => item.credentialType)).size) {
    throw new DesignationError(
      E.SCOPE_TOO_MANY_CREDENTIAL_TYPES,
      `A designation can name at most ${MAX_CREDENTIAL_TYPES} distinct credential types.`
    );
  }
  return items;
}

export function cleanText(value: unknown, what: string, max: number): string {
  const text = 'string' === typeof value ? value.trim() : '';
  if (!text) {
    throw new DesignationError(E.INVALID_REQUEST, `${what} is required.`);
  }
  if (max < text.length) {
    throw new DesignationError(E.INVALID_REQUEST, `${what} must be at most ${max} characters.`);
  }
  return text;
}

/** D24: the official's email, stored lower-cased and trimmed, as Flow 1 stores an invitee's. */
function officialEmailOf(raw: unknown): string {
  const email = 'string' === typeof raw ? raw.trim().toLowerCase() : '';
  if (!email || MAX_EMAIL < email.length || !EMAIL_PATTERN.test(email)) {
    throw new DesignationError(E.INVALID_REQUEST, 'The email of the official is not a valid email address.');
  }
  return email;
}

const given = (value: unknown): boolean => null !== value && undefined !== value && '' !== value;

const cut = (text: string | null): string | null =>
  text ? Array.from(text).slice(0, AUDIT_REASON_CHARS).join('') : text;

/**
 * The designation register (FLOW-ORG-02, EW-FLOW5-SD §4.1, §5.1): proposal, approval, acceptance, activation and
 * withdrawal, each with its audit entry in the same transaction. The tables' triggers hold the same lifecycle
 * underneath, so a race between two changes ends in one refusal rather than two successes.
 */
@Injectable()
export class DesignationsService {
  constructor(
    @Inject(DESIGNATION_STORE) private readonly store: DesignationStore,
    @Inject(IDENTITY_CONFIRMATION_CHECK) private readonly identity: IdentityConfirmationCheck,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal
  ) {}

  async propose(input: ProposeDesignationInput, join: Joined = {}): Promise<Designation> {
    const legalBasis = cleanText(input.legalBasis, 'The legal basis', MAX_LEGAL_BASIS);
    const scope = cleanScope(input.scope);
    const orgId = input.orgId ?? null;
    if (!Object.values(DesignationKind).includes(input.kind)) {
      throw new DesignationError(E.INVALID_REQUEST, 'The kind is not recognised.');
    }
    if (DesignationKind.EXISTING_ORGANISATION === input.kind && !orgId) {
      throw new DesignationError(E.ORGANISATION_REQUIRED, 'A designation of an existing organisation names it.');
    }
    if (DesignationKind.NEW_ORGANISATION === input.kind && orgId) {
      throw new DesignationError(E.INVALID_REQUEST, 'A new organisation is linked when it is registered.');
    }
    const named = given(input.officialEmail) && given(input.officialName);
    if (DesignationKind.EXISTING_ORGANISATION === input.kind && !named) {
      throw new DesignationError(
        E.OFFICIAL_REQUIRED,
        'A designation of an existing organisation names its future owner, the official of the authority, by name and email.'
      );
    }
    if (DesignationKind.NEW_ORGANISATION === input.kind && (given(input.officialEmail) || given(input.officialName))) {
      throw new DesignationError(E.INVALID_REQUEST, 'The official of a new organisation is named on its invitation.');
    }
    const officialEmail = named ? officialEmailOf(input.officialEmail) : null;
    const officialName = named ? cleanText(input.officialName, 'The name of the official', MAX_OFFICIAL_NAME) : null;
    return this.run(join, async (store) => {
      await this.requirePlatformAdmin(store, input.proposedBy);
      await this.requireAnchored(input.proposedBy);
      if (orgId) {
        await this.requireDesignatable(store, orgId);
      }
      const created = await store.create({
        kind: input.kind,
        holderType: DesignationHolderType.ORGANISATION,
        proposedBy: input.proposedBy,
        legalBasis,
        scope,
        orgId,
        officialEmail,
        officialName
      });
      // The official's name and email stay off the audit chain, which is never erased, as an invitee's do in Flow 1.
      await store.appendAudit({
        actorType: 'USER',
        actorId: input.proposedBy,
        action: 'DESIGNATION_PROPOSED',
        subjectType: SUBJECT,
        subjectId: created.id,
        detail: { kind: created.kind, orgId, scope: scope.map((item) => ({ ...item })), officialNamed: named }
      });
      return created;
    });
  }

  /** S2: a second, distinct Platform Admin; the NDI root account never approves. */
  async approve(id: string, approvedBy: string, join: Joined = {}): Promise<Designation> {
    try {
      return await this.run(join, async (store) => {
        const found = await this.pending(store, id);
        const admin = await this.requirePlatformAdmin(store, approvedBy);
        if (admin.isRootAccount) {
          throw new DesignationError(E.ROOT_CANNOT_APPROVE, 'The NDI root account cannot approve a designation.');
        }
        await this.requireAnchored(approvedBy);
        if (found.createdBy === approvedBy) {
          throw new DesignationError(E.SELF_APPROVAL, 'A second administrator must approve this.');
        }
        if (found.approvedBy) {
          throw new DesignationError(E.WRONG_STATE, 'This designation has already been approved.');
        }
        const at = new Date();
        if (!(await store.recordApproval(id, approvedBy, at))) {
          throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
        }
        const handoverInvitationId =
          DesignationKind.EXISTING_ORGANISATION === found.kind
            ? await this.sendHandover(store, found, approvedBy, at)
            : null;
        await store.appendAudit({
          actorType: 'USER',
          actorId: approvedBy,
          action: 'DESIGNATION_APPROVED',
          subjectType: SUBJECT,
          subjectId: id,
          detail: { proposedBy: found.createdBy, ...(handoverInvitationId ? { handoverInvitationId } : {}) }
        });
        return this.reload(store, id);
      });
    } catch (error) {
      await this.recordSelfApproval(join, error, approvedBy, id);
      throw error;
    }
  }

  /**
   * A1a, S8: the official's OWNER invitation, in the approval's own transaction, to the email the two administrators
   * approved. It does not use checkInvitationExist, which skips an email already invited or a member: an earlier PENDING
   * member invitation to that email is revoked first, and a member is invited too. Who approved sends it, since NDI's
   * administrators need not be members of the organisation.
   */
  private async sendHandover(
    store: DesignationStore,
    found: Designation,
    approvedBy: string,
    at: Date
  ): Promise<string> {
    if (!found.orgId || !found.officialEmail) {
      throw new DesignationError(E.WRONG_STATE, 'This designation names no organisation or official.');
    }
    // Another designation's handover stays: each designation's invitation is answered, and revoked at A3, on its own.
    const earlier = (await store.pendingInvitationsTo(found.orgId, found.officialEmail)).filter(
      (invitation) => !invitation.handsOver
    );
    for (const invitation of earlier) {
      if (!(await store.revokeInvitation(invitation.id, found.orgId, approvedBy, found.id))) {
        throw new DesignationError(E.WRONG_STATE, 'An invitation to the official has just changed; try again.');
      }
    }
    const invitationId = await store.sendHandoverInvitation(found.id, {
      orgId: found.orgId,
      email: found.officialEmail,
      invitedBy: approvedBy,
      at
    });
    if (!invitationId) {
      throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
    }
    return invitationId;
  }

  /**
   * AC-06: a proposer deciding on their own proposal is logged as a control failure, in its own transaction because the
   * refused one rolls back; not when joined, where it would wait on the caller's audit lock.
   */
  private async recordSelfApproval(join: Joined, error: unknown, actorId: string, id: string): Promise<void> {
    if (!join.tx && error instanceof DesignationError && E.SELF_APPROVAL === error.code) {
      await this.store.transaction((store) =>
        store.appendAudit({
          actorType: 'USER',
          actorId,
          action: 'DESIGNATION_SELF_APPROVAL_REFUSED',
          subjectType: SUBJECT,
          subjectId: id
        })
      );
    }
  }

  /**
   * A1: before deciding, a would-be approver asks the proposer of a Kind E proposal for more information; nothing else
   * changes. The same principals may ask as may approve (S2). A new question replaces the last one and its reply.
   * Kind N's questions are asked on its invitation.
   */
  async requestInformation(id: string, askedBy: string, question: unknown, join: Joined = {}): Promise<Designation> {
    const text = cleanText(question, 'The question', MAX_INFO_TEXT);
    try {
      return await this.run(join, async (store) => {
        const found = await this.pending(store, id);
        if (DesignationKind.EXISTING_ORGANISATION !== found.kind) {
          throw new DesignationError(
            E.WRONG_STATE,
            'Ask about the designation of a new organisation on its invitation.'
          );
        }
        const admin = await this.requirePlatformAdmin(store, askedBy);
        if (admin.isRootAccount) {
          throw new DesignationError(E.ROOT_CANNOT_APPROVE, 'The NDI root account cannot decide on a designation.');
        }
        await this.requireAnchored(askedBy);
        if (found.createdBy === askedBy) {
          throw new DesignationError(E.SELF_APPROVAL, 'A second administrator must ask about this.');
        }
        if (found.approvedBy) {
          throw new DesignationError(E.WRONG_STATE, 'This designation has already been approved.');
        }
        if (!(await store.recordInfoRequest(id, askedBy, text, new Date()))) {
          throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
        }
        await store.appendAudit({
          actorType: 'USER',
          actorId: askedBy,
          action: 'DESIGNATION_INFO_REQUESTED',
          subjectType: SUBJECT,
          subjectId: id,
          detail: redactLinks({ question: cut(text) })
        });
        return this.reload(store, id);
      });
    } catch (error) {
      await this.recordSelfApproval(join, error, askedBy, id);
      throw error;
    }
  }

  /** A1: only the proposer replies, and only to the open question, before the decision. */
  async respondToInformationRequest(
    id: string,
    respondedBy: string,
    answer: unknown,
    join: Joined = {}
  ): Promise<Designation> {
    const text = cleanText(answer, 'The reply', MAX_INFO_TEXT);
    return this.run(join, async (store) => {
      const found = await this.pending(store, id);
      if (found.createdBy !== respondedBy) {
        throw new DesignationError(E.NOT_THE_PROPOSER, 'Only the administrator who proposed this can reply.');
      }
      if (found.approvedBy || !found.infoRequest || found.infoResponse) {
        throw new DesignationError(E.WRONG_STATE, 'There is no open question on this designation.');
      }
      if (!(await store.recordInfoResponse(id, respondedBy, text, new Date()))) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      await store.appendAudit({
        actorType: 'USER',
        actorId: respondedBy,
        action: 'DESIGNATION_INFO_RESPONDED',
        subjectType: SUBJECT,
        subjectId: id,
        detail: redactLinks({ answer: cut(text) })
      });
      return this.reload(store, id);
    });
  }

  /** An owner accepts and, in the same transaction, invites NDI's service account as VERIFIER; Kind N arrives already accepted. */
  async accept(id: string, acceptedBy: string, join: Joined = {}): Promise<AcceptedDesignation> {
    const principalEmail = this.principalEmail();
    return this.run(join, async (store) => {
      await store.lockForDecision(id);
      const found = await this.pending(store, id);
      if (!found.approvedBy) {
        throw new DesignationError(E.NOT_APPROVED, 'This designation has not been approved yet.');
      }
      if (!found.orgId) {
        throw new DesignationError(E.ORGANISATION_REQUIRED, 'This designation has no organisation yet.');
      }
      if (!(await store.isOwner(acceptedBy, found.orgId))) {
        throw new DesignationError(E.NOT_AN_OWNER, 'Only an owner of the organisation can accept.');
      }
      await this.requireOfficial(store, found, acceptedBy);
      await this.requireAnchored(acceptedBy);
      await store.lockOrganisation(found.orgId);
      const granted = await store.ndiAccessGranted(found.orgId, principalEmail);
      if (found.acceptedBy && granted) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has already been accepted.');
      }
      if (!found.acceptedBy && !(await store.recordAcceptance(id, acceptedBy, new Date()))) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      // The grant's audit record comes first, so accepts and approvals take the two audit locks in the same order and can't deadlock.
      const invitationId = granted ? null : await store.grantNdiAccess(found.orgId, principalEmail, acceptedBy);
      if (!found.acceptedBy) {
        await store.appendAudit({
          actorType: 'USER',
          actorId: acceptedBy,
          action: 'DESIGNATION_ACCEPTED',
          subjectType: SUBJECT,
          subjectId: id,
          detail: { orgId: found.orgId }
        });
      }
      if (invitationId) {
        await store.appendAudit({
          actorType: 'USER',
          actorId: acceptedBy,
          action: 'DESIGNATION_NDI_ACCESS_GRANTED',
          subjectType: SUBJECT,
          subjectId: id,
          detail: { orgId: found.orgId, invitationId }
        });
      }
      return { designation: await this.reload(store, id), invitationId };
    });
  }

  /** An owner declines, with a reason, before NDI's access is granted; nothing is created in the organisation. */
  async decline(id: string, declinedBy: string, reason: string, join: Joined = {}): Promise<Designation> {
    const text = cleanText(reason, 'A reason', MAX_REASON);
    return this.run(join, async (store) => {
      await store.lockForDecision(id);
      const found = await this.pending(store, id);
      if (!found.approvedBy) {
        throw new DesignationError(E.NOT_APPROVED, 'This designation has not been approved yet.');
      }
      if (!found.orgId || !(await store.isOwner(declinedBy, found.orgId))) {
        throw new DesignationError(E.NOT_AN_OWNER, 'Only an owner of the organisation can decline.');
      }
      await this.requireOfficial(store, found, declinedBy);
      await this.requireAnchored(declinedBy);
      // The grant is per organisation, so Kind E goes by its own acceptance; Kind N, accepted by its invitation, by the grant.
      const decided =
        DesignationKind.EXISTING_ORGANISATION === found.kind
          ? Boolean(found.acceptedBy)
          : null !== this.principal.email && (await store.ndiAccessGranted(found.orgId, this.principal.email));
      if (decided) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has already been accepted.');
      }
      const at = new Date();
      const withdrawn = await store.withdraw(id, {
        withdrawReason: DesignationWithdrawReason.DECLINED,
        reason: text,
        withdrawnBy: declinedBy,
        changedBy: declinedBy,
        at
      });
      if (!withdrawn) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      await store.appendAudit({
        actorType: 'USER',
        actorId: declinedBy,
        action: 'DESIGNATION_WITHDRAWN',
        subjectType: SUBJECT,
        subjectId: id,
        detail: redactLinks({
          withdrawReason: DesignationWithdrawReason.DECLINED,
          reason: cut(text),
          orgId: found.orgId
        })
      });
      return this.reload(store, id);
    });
  }

  /** Whether NDI's service account holds, or has been offered, VERIFIER in the designation's organisation. */
  async ndiAccessGranted(designation: Designation): Promise<boolean> {
    if (!designation.orgId || !this.principal.email) {
      return false;
    }
    return this.store.ndiAccessGranted(designation.orgId, this.principal.email);
  }

  /** For an ACTIVE designation, where an invitation NDI has yet to accept doesn't let it act. */
  async ndiAccessInForce(designation: Designation): Promise<boolean> {
    if (!designation.orgId || !this.principal.email) {
      return false;
    }
    return this.store.ndiAccessInForce(designation.orgId, this.principal.email);
  }

  async isOwner(userId: string, orgId: string): Promise<boolean> {
    return this.store.isOwner(userId, orgId);
  }

  /**
   * Whether this account may accept or decline the designation (A2): an OWNER of its organisation and, for Kind E, the
   * official it names, once they have taken ownership (A1a). Until then NDI's staff own the organisation and decide
   * nothing for the authority.
   */
  async canDecide(userId: string, designation: Designation): Promise<boolean> {
    if (!designation.orgId || !(await this.store.isOwner(userId, designation.orgId))) {
      return false;
    }
    return (
      DesignationKind.EXISTING_ORGANISATION !== designation.kind ||
      null === (await this.officialRefusal(this.store, designation, userId))
    );
  }

  async isIdentityConfirmed(userId: string): Promise<boolean> {
    return this.identity.isConfirmed(userId);
  }

  organisationName(orgId: string): Promise<string | null> {
    return this.store.organisationName(orgId);
  }

  namesOf(userIds: (string | null)[]): Promise<Map<string, string>> {
    const ids = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
    return ids.length ? this.store.namesOf(ids) : Promise.resolve(new Map());
  }

  /** Kind N, FLOW-ORG-02 step 2: names the organisation once it is registered. */
  async linkOrganisation(id: string, orgId: string, linkedBy: string, join: Joined = {}): Promise<Designation> {
    return this.run(join, async (store) => {
      const found = await this.pending(store, id);
      if (DesignationKind.NEW_ORGANISATION !== found.kind || found.orgId) {
        throw new DesignationError(E.WRONG_STATE, 'This designation already names its organisation.');
      }
      if (!(await store.linkOrganisation(id, orgId, linkedBy, new Date()))) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      await store.appendAudit({
        actorType: 'USER',
        actorId: linkedBy,
        action: 'DESIGNATION_ORGANISATION_LINKED',
        subjectType: SUBJECT,
        subjectId: id,
        detail: { orgId }
      });
      return this.reload(store, id);
    });
  }

  /**
   * Step 5. The caller has run the other checks (agent, DID, entitlements, registry listing) and passes what
   * they observed; this checks what the register itself can (P1, P2, P6) and records the change.
   */
  async activate(
    id: string,
    activation: ActivationInput,
    activatedBy: string,
    join: Joined = {}
  ): Promise<Designation> {
    return this.run(join, async (store) => {
      await store.lockForDecision(id);
      const found = await this.pending(store, id);
      if (!found.approvedBy) {
        throw new DesignationError(E.NOT_APPROVED, 'This designation has not been approved yet.');
      }
      if (!found.acceptedBy || !found.orgId) {
        throw new DesignationError(E.NOT_ACCEPTED, 'This designation is waiting for the organisation to accept it.');
      }
      // Held until the commit, so NDI's access can't be removed between this check and the activation.
      await store.lockOrganisation(found.orgId);
      // Only the owner's invitation lets NDI's service account in; nothing here adds it as a member.
      if (!(await store.ndiAccessGranted(found.orgId, this.principalEmail()))) {
        throw new DesignationError(E.NOT_ACCEPTED, 'This designation is waiting for the organisation to accept it.');
      }
      await this.requireNoIncumbent(store, found);
      const at = new Date();
      let activated: boolean;
      try {
        activated = await store.activate(id, { ...activation, at }, activatedBy);
      } catch (error) {
        // A concurrent activation of the same entity type: the transaction is already aborted, so the incumbent can't be read.
        if (/already ACTIVE for entity type|exclusion constraint/.test(String((error as Error)?.message))) {
          throw new DesignationError(
            E.ALREADY_ACTIVE,
            'Another authority became the foundational issuer for an entity type in scope.'
          );
        }
        throw error;
      }
      if (!activated) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      await store.appendAudit({
        actorType: 'USER',
        actorId: activatedBy,
        action: 'DESIGNATION_ACTIVATED',
        subjectType: SUBJECT,
        subjectId: id,
        detail: {
          proposedBy: found.createdBy,
          approvedBy: found.approvedBy,
          acceptedBy: found.acceptedBy,
          orgId: found.orgId,
          scope: found.scope.map((item) => ({ ...item })),
          publishingDid: activation.publishingDid,
          didMethodAtActivation: activation.didMethodAtActivation,
          checksPassed: activation.checksPassed ?? [],
          ...(activation.submittedVia ? { submittedVia: activation.submittedVia } : {})
        }
      });
      return this.reload(store, id);
    });
  }

  /**
   * A3, E6: ends a PENDING designation with a reason. A Platform Admin withdraws with WITHDRAWN_BY_NDI and
   * their own words; the invitation and handover paths pass their own reason, which the table's check pairs
   * with who withdrew it.
   */
  async withdraw(id: string, input: WithdrawalInput, join: Joined = {}): Promise<Designation> {
    const { withdrawReason } = input;
    if (!Object.values(DesignationWithdrawReason).includes(withdrawReason)) {
      throw new DesignationError(E.INVALID_REQUEST, 'The withdrawal reason is not recognised.');
    }
    const reason = 'string' === typeof input.reason && input.reason.trim() ? input.reason.trim() : null;
    if (REASON_REQUIRED.has(withdrawReason) && !reason) {
      throw new DesignationError(E.REASON_REQUIRED, 'A withdrawal needs a reason.');
    }
    if (reason && MAX_REASON < reason.length) {
      throw new DesignationError(E.INVALID_REQUEST, `The reason must be at most ${MAX_REASON} characters.`);
    }
    const withdrawnBy = input.withdrawnBy ?? null;
    if (!withdrawnBy && !WITHDRAWN_BY_NO_ONE.has(withdrawReason)) {
      throw new DesignationError(E.INVALID_REQUEST, 'This withdrawal names who made it.');
    }
    return this.run(join, async (store) => {
      const found = await store.findById(id);
      if (!found) {
        throw new DesignationError(E.NOT_FOUND, 'No such designation.');
      }
      if (DesignationStatus.PENDING !== found.status) {
        throw new DesignationError(
          E.WRONG_STATE,
          `This designation is ${found.status} and can no longer be withdrawn here.`
        );
      }
      await this.requireWithdrawer(store, found, withdrawReason, withdrawnBy);
      const at = new Date();
      const withdrawn = await store.withdraw(id, {
        withdrawReason,
        reason,
        withdrawnBy,
        changedBy: input.changedBy ?? withdrawnBy ?? found.createdBy,
        at
      });
      if (!withdrawn) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      // A3: a handover invitation still PENDING can no longer be accepted. One already answered stays as it is.
      const handoverRevoked =
        Boolean(found.handoverInvitationId) &&
        (await store.revokeInvitation(
          found.handoverInvitationId,
          found.orgId,
          withdrawnBy ?? input.changedBy ?? found.createdBy,
          id
        ));
      await store.appendAudit({
        actorType: withdrawnBy ? 'USER' : 'SYSTEM',
        actorId: withdrawnBy,
        action: 'DESIGNATION_WITHDRAWN',
        subjectType: SUBJECT,
        subjectId: id,
        detail: redactLinks({
          withdrawReason,
          reason: cut(reason),
          orgId: found.orgId,
          ...(handoverRevoked ? { handoverInvitationRevoked: true } : {})
        })
      });
      return this.reload(store, id);
    });
  }

  /** E5, read-only: the authority that already holds an entity type in scope, if any. */
  async findIncumbent(designation: Designation): Promise<Incumbent | null> {
    return this.incumbent(this.store, designation);
  }

  /** An activation attempt its checks refused (E1–E5), for the audit chain. */
  async recordActivationRefusal(
    id: string,
    requestedBy: string,
    failed: ActivationFailure[],
    submittedVia?: SubmittedVia,
    join: Joined = {}
  ): Promise<void> {
    const attempt = { failed, ...(submittedVia ? { submittedVia } : {}) };
    await this.recordAttempt('DESIGNATION_ACTIVATION_REFUSED', id, requestedBy, attempt, join);
  }

  /** An activation attempt stopped by a transient failure (E17), for the audit chain: nothing else keeps it. */
  async recordActivationRetry(
    id: string,
    requestedBy: string,
    attempt: Record<string, unknown>,
    join: Joined = {}
  ): Promise<void> {
    await this.recordAttempt('DESIGNATION_ACTIVATION_RETRY', id, requestedBy, attempt, join);
  }

  private async recordAttempt(
    action: string,
    id: string,
    requestedBy: string,
    attempt: Record<string, unknown>,
    join: Joined
  ): Promise<void> {
    const detail = JSON.parse(JSON.stringify(attempt)) as AuditDetail;
    await this.run(join, (store) =>
      store.appendAudit({
        actorType: 'USER',
        actorId: requestedBy,
        action,
        subjectType: SUBJECT,
        subjectId: id,
        detail
      })
    );
  }

  /** Kind N, FLOW-ORG-02 step 2: accepting the Kind O invitation is the authority's acceptance (D4), before any organisation exists. */
  async acceptByInvitation(id: string, acceptedBy: string, join: Joined = {}): Promise<Designation> {
    return this.run(join, async (store) => {
      const found = await this.pending(store, id);
      if (DesignationKind.NEW_ORGANISATION !== found.kind || found.acceptedBy) {
        throw new DesignationError(E.WRONG_STATE, 'This designation cannot be accepted by an invitation.');
      }
      if (!found.approvedBy) {
        throw new DesignationError(E.NOT_APPROVED, 'This designation has not been approved yet.');
      }
      await this.requireAnchored(acceptedBy);
      if (!(await store.recordAcceptance(id, acceptedBy, new Date()))) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
      }
      await store.appendAudit({
        actorType: 'USER',
        actorId: acceptedBy,
        action: 'DESIGNATION_ACCEPTED',
        subjectType: SUBJECT,
        subjectId: id,
        detail: { via: 'INVITATION' }
      });
      return this.reload(store, id);
    });
  }

  /**
   * A1a: what happened to an ownership handover, on the designation's own record: the official's acceptance with each
   * account stepped down and the roles it held, or the identity-provider writes still outstanding after their retries.
   */
  async recordHandover(
    id: string,
    action: 'DESIGNATION_HANDOVER_ACCEPTED' | 'DESIGNATION_HANDOVER_INCOMPLETE',
    actorId: string | null,
    detail: AuditDetail,
    join: Joined = {}
  ): Promise<void> {
    await this.run(join, (store) =>
      store.appendAudit({
        actorType: actorId ? 'USER' : 'SYSTEM',
        actorId,
        action,
        subjectType: SUBJECT,
        subjectId: id,
        detail
      })
    );
  }

  /** Designations by id in one read; an unknown id is left out. */
  async describe(ids: string[], join: Joined = {}): Promise<Map<string, Designation>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) {
      return new Map();
    }
    const found = await this.run(join, (store) => store.findByIds(unique));
    return new Map(found.map((designation) => [designation.id, designation]));
  }

  async get(id: string): Promise<Designation> {
    const found = await this.store.findById(id);
    if (!found) {
      throw new DesignationError(E.NOT_FOUND, 'No such designation.');
    }
    return found;
  }

  async list(
    filter: DesignationFilter = {}
  ): Promise<{ items: Designation[]; total: number; page: number; pageSize: number }> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(filter.pageSize ?? DEFAULT_PAGE_SIZE)));
    const result = await this.store.list({ ...filter, page, pageSize });
    return { ...result, page, pageSize };
  }

  private run<T>(join: Joined, work: (store: DesignationStore) => Promise<T>): Promise<T> {
    return (join.tx ? this.store.using(join.tx) : this.store).transaction(work);
  }

  /** Who may end a designation, by how it ends. The invitation paths name their own actors, which the caller has checked. */
  private async requireWithdrawer(
    store: DesignationStore,
    found: Designation,
    withdrawReason: DesignationWithdrawReason,
    by: string | null
  ): Promise<void> {
    if (!by) {
      return;
    }
    if (DesignationWithdrawReason.WITHDRAWN_BY_NDI === withdrawReason) {
      await this.requirePlatformAdmin(store, by);
    } else if (DesignationWithdrawReason.REFUSED === withdrawReason) {
      // E12: the second administrator refuses, so not the proposer and not the root account.
      const admin = await this.requirePlatformAdmin(store, by);
      if (admin.isRootAccount) {
        throw new DesignationError(E.ROOT_CANNOT_APPROVE, 'The NDI root account cannot refuse a designation.');
      }
      if (found.createdBy === by) {
        throw new DesignationError(E.SELF_APPROVAL, 'A second administrator must refuse this.');
      }
      if (found.approvedBy) {
        // E12 is the decision at A1; once approved, ending it is a withdrawal (A3).
        throw new DesignationError(E.WRONG_STATE, 'This designation has already been approved; withdraw it instead.');
      }
    } else if (DesignationWithdrawReason.DECLINED === withdrawReason) {
      // A2: the authority's OWNER declines.
      if (!found.orgId || !(await store.isOwner(by, found.orgId))) {
        throw new DesignationError(E.NOT_AN_OWNER, 'Only an owner of the organisation can decline.');
      }
    }
  }

  private principalEmail(): string {
    if (!this.principal.email) {
      throw new DesignationError(
        E.NDI_PRINCIPAL_NOT_CONFIGURED,
        "NDI's service account is not set up in this environment, so its access can't be granted or checked."
      );
    }
    return this.principal.email;
  }

  private async requireAnchored(userId: string): Promise<void> {
    if (!(await this.identity.isConfirmed(userId))) {
      throw new DesignationError(
        E.IDENTITY_NOT_CONFIRMED,
        'Confirm your identity with your NDI wallet before you continue.'
      );
    }
  }

  /** A2: a Kind E designation is decided by the official it names, once they have taken ownership; Kind N by any OWNER. */
  private async requireOfficial(store: DesignationStore, found: Designation, userId: string): Promise<void> {
    if (DesignationKind.EXISTING_ORGANISATION !== found.kind) {
      return;
    }
    const refusal = await this.officialRefusal(store, found, userId);
    if (refusal) {
      throw refusal;
    }
  }

  private async officialRefusal(
    store: DesignationStore,
    found: Designation,
    userId: string
  ): Promise<DesignationError | null> {
    const handover = found.handoverInvitationId ? await store.invitationStatus(found.handoverInvitationId) : null;
    if (Invitation.ACCEPTED !== handover) {
      return new DesignationError(E.WRONG_STATE, 'The official has not taken ownership of the organisation yet.');
    }
    const email = (await store.userEmail(userId))?.trim().toLowerCase();
    if (!email || email !== found.officialEmail) {
      return new DesignationError(E.NOT_THE_OFFICIAL, 'Only the official named in this designation can decide on it.');
    }
    return null;
  }

  /** A Kind E proposal names an organisation that exists and isn't the Platform Admin organisation. */
  private async requireDesignatable(store: DesignationStore, orgId: string): Promise<void> {
    const org = await store.organisation(orgId);
    if (!org) {
      throw new DesignationError(E.NOT_FOUND, 'The organisation was not found.');
    }
    if (org.isProtected) {
      throw new DesignationError(
        E.PROTECTED_ORGANISATION,
        'The Platform Admin organisation cannot be designated: its handover would leave no Platform Admin.'
      );
    }
  }

  private async pending(store: DesignationStore, id: string): Promise<Designation> {
    const found = await store.findById(id);
    if (!found) {
      throw new DesignationError(E.NOT_FOUND, 'No such designation.');
    }
    if (DesignationStatus.PENDING !== found.status) {
      throw new DesignationError(E.WRONG_STATE, `This designation is ${found.status}.`);
    }
    return found;
  }

  private async reload(store: DesignationStore, id: string): Promise<Designation> {
    const found = await store.findById(id);
    if (!found) {
      throw new DesignationError(E.NOT_FOUND, 'No such designation.');
    }
    return found;
  }

  private async requirePlatformAdmin(
    store: DesignationStore,
    userId: string
  ): ReturnType<DesignationStore['adminStatus']> {
    const admin = await store.adminStatus(userId);
    if (!admin.exists || !admin.isPlatformAdmin) {
      throw new DesignationError(E.NOT_A_PLATFORM_ADMIN, 'Only a Platform Admin can do this.');
    }
    return admin;
  }

  private incumbent(store: DesignationStore, found: Designation): ReturnType<DesignationStore['findIncumbent']> {
    return store.findIncumbent(found.id, found.holderType as DesignationHolderType, [
      ...new Set(found.scope.map((item) => item.entityType))
    ]);
  }

  /** E5: another designation is ACTIVE for an entity type in scope; the incumbent is named and nothing changes. */
  private async requireNoIncumbent(store: DesignationStore, found: Designation): Promise<void> {
    const incumbent = await this.incumbent(store, found);
    if (incumbent) {
      throw new DesignationError(
        E.ALREADY_ACTIVE,
        `${incumbent.organisationName ?? 'Another authority'} is already the foundational issuer for ${incumbent.entityType}. Only one authority can be, so this designation can't be switched on.`,
        incumbent
      );
    }
  }
}
