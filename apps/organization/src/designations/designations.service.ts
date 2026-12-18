import { Inject, Injectable } from '@nestjs/common';
import { AuditTransaction, redactLinks } from '@credebl/audit-chain';
import {
  IDENTITY_CONFIRMATION_CHECK,
  IdentityConfirmationCheck
} from '../organisation-invitations/organisation-invitations.types';
import {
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
  MAX_CREDENTIAL_TYPES,
  MAX_LEGAL_BASIS,
  MAX_PAGE_SIZE,
  MAX_REASON,
  MAX_SCOPE_ITEMS,
  MAX_SCOPE_TEXT,
  ProposeDesignationInput,
  REASON_REQUIRED,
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

function cleanText(value: unknown, what: string, max: number): string {
  const text = 'string' === typeof value ? value.trim() : '';
  if (!text) {
    throw new DesignationError(E.INVALID_REQUEST, `${what} is required.`);
  }
  if (max < text.length) {
    throw new DesignationError(E.INVALID_REQUEST, `${what} must be at most ${max} characters.`);
  }
  return text;
}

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
    @Inject(IDENTITY_CONFIRMATION_CHECK) private readonly identity: IdentityConfirmationCheck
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
    return this.run(join, async (store) => {
      await this.requirePlatformAdmin(store, input.proposedBy);
      await this.requireAnchored(input.proposedBy);
      const created = await store.create({
        kind: input.kind,
        holderType: DesignationHolderType.ORGANISATION,
        proposedBy: input.proposedBy,
        legalBasis,
        scope,
        orgId
      });
      await store.appendAudit({
        actorType: 'USER',
        actorId: input.proposedBy,
        action: 'DESIGNATION_PROPOSED',
        subjectType: SUBJECT,
        subjectId: created.id,
        detail: { kind: created.kind, orgId, scope: scope.map((item) => ({ ...item })) }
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
        if (!(await store.recordApproval(id, approvedBy, new Date()))) {
          throw new DesignationError(E.WRONG_STATE, 'This designation has changed; reload it.');
        }
        await store.appendAudit({
          actorType: 'USER',
          actorId: approvedBy,
          action: 'DESIGNATION_APPROVED',
          subjectType: SUBJECT,
          subjectId: id,
          detail: { proposedBy: found.createdBy }
        });
        return this.reload(store, id);
      });
    } catch (error) {
      if (!join.tx && error instanceof DesignationError && E.SELF_APPROVAL === error.code) {
        // AC-06, in its own transaction because the refused one rolls back; not when joined, where it would wait on the caller's audit lock.
        await this.store.transaction((store) =>
          store.appendAudit({
            actorType: 'USER',
            actorId: approvedBy,
            action: 'DESIGNATION_SELF_APPROVAL_REFUSED',
            subjectType: SUBJECT,
            subjectId: id
          })
        );
      }
      throw error;
    }
  }

  /** P2: an OWNER of the authority's organisation accepts, after approval. */
  async accept(id: string, acceptedBy: string, join: Joined = {}): Promise<Designation> {
    return this.run(join, async (store) => {
      const found = await this.pending(store, id);
      if (!found.approvedBy) {
        throw new DesignationError(E.NOT_APPROVED, 'This designation has not been approved yet.');
      }
      if (!found.orgId) {
        throw new DesignationError(E.ORGANISATION_REQUIRED, 'This designation has no organisation yet.');
      }
      if (found.acceptedBy) {
        throw new DesignationError(E.WRONG_STATE, 'This designation has already been accepted.');
      }
      if (!(await store.isOwner(acceptedBy, found.orgId))) {
        throw new DesignationError(E.NOT_AN_OWNER, 'Only an owner of the organisation can accept.');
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
        detail: { orgId: found.orgId }
      });
      return this.reload(store, id);
    });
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
      const found = await this.pending(store, id);
      if (!found.approvedBy) {
        throw new DesignationError(E.NOT_APPROVED, 'This designation has not been approved yet.');
      }
      if (!found.acceptedBy || !found.orgId) {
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
          checksPassed: activation.checksPassed ?? []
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
      await store.appendAudit({
        actorType: withdrawnBy ? 'USER' : 'SYSTEM',
        actorId: withdrawnBy,
        action: 'DESIGNATION_WITHDRAWN',
        subjectType: SUBJECT,
        subjectId: id,
        detail: redactLinks({ withdrawReason, reason: cut(reason), orgId: found.orgId })
      });
      return this.reload(store, id);
    });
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
    } else if (DesignationWithdrawReason.DECLINED === withdrawReason) {
      // A2: the authority's OWNER declines.
      if (!found.orgId || !(await store.isOwner(by, found.orgId))) {
        throw new DesignationError(E.NOT_AN_OWNER, 'Only an owner of the organisation can decline.');
      }
    }
  }

  private async requireAnchored(userId: string): Promise<void> {
    if (!(await this.identity.isConfirmed(userId))) {
      throw new DesignationError(
        E.IDENTITY_NOT_CONFIRMED,
        'Confirm your identity with your NDI wallet before you continue.'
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
