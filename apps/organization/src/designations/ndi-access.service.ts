import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { AuditTransaction } from '@credebl/audit-chain';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { INVITATION_ANSWER_TX_TIMEOUT_MS } from '../../repositories/organization.repository';
import {
  AuthorityDesignationView,
  DESIGNATION_NOTIFIER,
  DesignationDecisionsService,
  DesignationNotifier
} from './designation-decisions.service';
import {
  DESIGNATION_STORE,
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationStatus,
  DesignationStore,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal
} from './designations.types';

const E = DesignationErrorCode;
/** Short enough that the two Keycloak calls inside the transaction finish well before it times out. */
const KEYCLOAK_CALL_TIMEOUT_MS = 4_000;

interface PrincipalAccount {
  userId: string;
  keycloakUserId: string | null;
  roles: string[];
}

interface RemovalRequest {
  userId: string;
  orgId: string;
  /** Absent when the account is removed through the members list, which names no designation. */
  designationId?: string;
  principalEmail: string;
}

interface IdentityProvider {
  idpId: string;
  /** Null when the service account had no Keycloak roles to remove. */
  token: string | null;
}

type AdoptedVersion = { entityType: string; version: number | null };

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'UnknownError');

/** Reads Keycloak's own answer, because the shared HTTP client also reports a refused connection as a 404. */
const isGoneFromKeycloak = (error: unknown): boolean => {
  const body = error instanceof HttpException ? (error.getResponse() as { error?: { error?: unknown } }) : null;
  const answer = body?.error?.error;
  return 'string' === typeof answer && /^(user|client) not found$/i.test(answer);
};

/** Lets an authority take NDI's service account out of its organisation without ending the designation. */
@Injectable()
export class NdiAccessService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(DESIGNATION_STORE) private readonly store: DesignationStore,
    private readonly decisions: DesignationDecisionsService,
    private readonly clientRegistration: ClientRegistrationService,
    @Inject(DESIGNATION_NOTIFIER) private readonly notifier: DesignationNotifier,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal,
    private readonly logger: Logger
  ) {}

  async remove(userId: string, orgId: string, designationId: string): Promise<AuthorityDesignationView> {
    const principalEmail = this.principalEmail();
    await this.requireRemovable(this.store, userId, orgId, designationId);
    await this.removeAccess({ userId, orgId, designationId, principalEmail });
    return this.decisions.read(userId, orgId, designationId);
  }

  /** Whether the member was NDI's account on an active designation, and so was removed instead of changing role. */
  async removeMember(changedBy: string, orgId: string, memberId: string): Promise<boolean> {
    const principalEmail = this.principal.email;
    if (!principalEmail) {
      return false;
    }
    const isPrincipal = await this.prisma.user.count({
      where: { id: memberId, email: { equals: principalEmail, mode: 'insensitive' } }
    });
    if (!isPrincipal || !(await this.activeDesignationIds(this.prisma, orgId)).length) {
      return false;
    }
    if (!changedBy) {
      throw new DesignationError(
        E.NOT_AN_OWNER,
        "Only a signed-in member of the organisation can remove NDI's access."
      );
    }
    await this.removeAccess({ userId: changedBy, orgId, principalEmail });
    return true;
  }

  private async removeAccess(request: RemovalRequest): Promise<void> {
    // Fetched first, so the transaction holds its locks for as few Keycloak calls as possible.
    const idp = await this.identityProvider(request);
    const affected = await this.prisma.$transaction((tx) => this.removeInTransaction(tx, request, idp), {
      timeout: INVITATION_ANSWER_TX_TIMEOUT_MS
    });
    try {
      const organisation = await this.prisma.organisation.findUnique({
        where: { id: request.orgId },
        select: { name: true }
      });
      await this.notifier.ndiAccessRemoved(affected, organisation?.name ?? null);
    } catch (error) {
      this.logger.warn(
        `NDI's access was removed from organisation ${request.orgId}, but NDI could not be emailed: ${errorName(error)}`
      );
    }
  }

  private async removeInTransaction(
    tx: Prisma.TransactionClient,
    request: RemovalRequest,
    idp: IdentityProvider | null
  ): Promise<Designation[]> {
    const { userId, orgId, designationId, principalEmail } = request;
    const store = this.store.using(tx as unknown as AuditTransaction);
    // Designations before the organisation, as an acceptance locks them, so the two can't deadlock.
    const toLock = new Set([
      ...(designationId ? [designationId] : []),
      ...(await this.activeDesignationIds(tx, orgId)),
      ...(await this.awaitingActivationIds(tx, orgId))
    ]);
    for (const id of [...toLock].sort()) {
      await store.lockForDecision(id);
    }
    await store.lockOrganisation(orgId);
    if (designationId) {
      await this.requireRemovable(store, userId, orgId, designationId);
    }
    const activeIds = await this.activeDesignationIds(tx, orgId);
    if (!activeIds.length) {
      throw new DesignationError(E.WRONG_STATE, "NDI's access has just changed; try again.");
    }

    const accounts = await this.dropMembership(tx, orgId, principalEmail);
    const withdrawn = await this.withdrawAuthorisations(tx, orgId, userId);
    // A handover invitation belongs to its own designation, and is ended there.
    const invitations = (await store.pendingInvitationsTo(orgId, principalEmail)).filter((item) => !item.handsOver);
    if (!accounts.length && !withdrawn.size && !invitations.length) {
      throw new DesignationError(E.WRONG_STATE, "NDI's access has already been removed.");
    }

    // Organisation audit records before the designation's, as every other designation change writes them.
    for (const invitation of invitations) {
      if (!(await store.revokeInvitation(invitation.id, orgId, userId, designationId ?? activeIds[0]))) {
        throw new DesignationError(E.WRONG_STATE, "NDI's access has just changed; try again.");
      }
    }
    // An accepted designation relies on the same access, so it can't be activated until the access is restored.
    const awaitingIds = await this.awaitingActivationIds(tx, orgId);
    const affectedIds = [...new Set([...activeIds, ...awaitingIds, ...withdrawn.keys()])].sort();
    for (const id of affectedIds) {
      await store.appendAudit({
        actorType: 'USER',
        actorId: userId,
        action: 'DESIGNATION_NDI_ACCESS_REMOVED',
        subjectType: 'foundational_designation',
        subjectId: id,
        detail: {
          orgId,
          accounts: accounts.map((account) => ({ userId: account.userId, roles: account.roles })),
          withdrawn: withdrawn.get(id) ?? [],
          invitationsRevoked: invitations.length
        }
      });
    }
    const affected = await store.findByIds(affectedIds);
    // Last, because a rollback can't undo it; before the commit, so a removal is never recorded while Keycloak lets the account in.
    if (idp) {
      await this.dropKeycloakRoles(idp, accounts);
    }
    return affected;
  }

  private activeDesignationIds(db: Prisma.TransactionClient, orgId: string): Promise<string[]> {
    return this.designationIds(db, { orgId, status: DesignationStatus.ACTIVE });
  }

  private awaitingActivationIds(db: Prisma.TransactionClient, orgId: string): Promise<string[]> {
    return this.designationIds(db, { orgId, status: DesignationStatus.PENDING, acceptedBy: { not: null } });
  }

  private async designationIds(
    db: Prisma.TransactionClient,
    where: Prisma.foundational_designationsWhereInput
  ): Promise<string[]> {
    const rows = await db.foundational_designations.findMany({
      where,
      select: { id: true },
      orderBy: { id: 'asc' }
    });
    return rows.map((row) => row.id);
  }

  private async requireRemovable(
    store: DesignationStore,
    userId: string,
    orgId: string,
    designationId: string
  ): Promise<void> {
    const found = await store.findById(designationId);
    if (!found || found.orgId !== orgId || !found.approvedBy) {
      throw new DesignationError(E.NOT_FOUND, 'No such designation.');
    }
    if (!(await store.isOwner(userId, orgId))) {
      throw new DesignationError(E.NOT_AN_OWNER, "Only an owner of the organisation can remove NDI's access.");
    }
    if (DesignationStatus.ACTIVE !== found.status) {
      throw new DesignationError(E.WRONG_STATE, `This designation is ${found.status}.`);
    }
  }

  private async dropMembership(
    tx: Prisma.TransactionClient,
    orgId: string,
    principalEmail: string
  ): Promise<PrincipalAccount[]> {
    const rows = await tx.user_org_roles.findMany({
      where: { orgId, user: { email: { equals: principalEmail, mode: 'insensitive' } } },
      select: {
        id: true,
        userId: true,
        orgRole: { select: { name: true } },
        user: { select: { keycloakUserId: true } }
      }
    });
    const accounts = new Map<string, PrincipalAccount>();
    for (const row of rows) {
      const account = accounts.get(row.userId) ?? {
        userId: row.userId,
        keycloakUserId: row.user.keycloakUserId,
        roles: []
      };
      account.roles = [...account.roles, row.orgRole.name].sort();
      accounts.set(row.userId, account);
    }
    if (rows.length) {
      await tx.user_org_roles.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
    }
    return [...accounts.values()];
  }

  /** Membership covers the whole organisation, so every designation's authorisations end with it. */
  private async withdrawAuthorisations(
    tx: Prisma.TransactionClient,
    orgId: string,
    withdrawnBy: string
  ): Promise<Map<string, AdoptedVersion[]>> {
    const rows = await tx.adoption_authorisations.findMany({
      where: { status: 'ACTIVE', designation: { orgId } },
      select: { id: true, designationId: true, entityType: true },
      orderBy: [{ designationId: 'asc' }, { entityType: 'asc' }]
    });
    if (rows.length) {
      const at = new Date();
      const { count } = await tx.adoption_authorisations.updateMany({
        where: { id: { in: rows.map((row) => row.id) }, status: 'ACTIVE' },
        data: {
          status: 'WITHDRAWN',
          withdrawnBy,
          withdrawnAt: at,
          lastChangedBy: withdrawnBy,
          lastChangedDateTime: at
        }
      });
      if (count !== rows.length) {
        throw new DesignationError(E.WRONG_STATE, "NDI's access has just changed; try again.");
      }
    }
    const adopted = await tx.adopted_proof_requests.findMany({
      where: { status: 'ACTIVE', designationId: { in: rows.map((row) => row.designationId) } },
      select: { designationId: true, entityType: true, version: true }
    });
    const byDesignation = new Map<string, AdoptedVersion[]>();
    for (const { designationId, entityType } of rows) {
      const inForce = adopted.find((item) => item.designationId === designationId && item.entityType === entityType);
      byDesignation.set(designationId, [
        ...(byDesignation.get(designationId) ?? []),
        { entityType, version: inForce?.version ?? null }
      ]);
    }
    return byDesignation;
  }

  private async dropKeycloakRoles(idp: IdentityProvider, accounts: PrincipalAccount[]): Promise<void> {
    const { idpId, token } = idp;
    for (const { keycloakUserId } of accounts) {
      if (!keycloakUserId) {
        continue;
      }
      if (!token) {
        throw new DesignationError(E.WRONG_STATE, "NDI's access has just changed; try again.");
      }
      await this.keycloak(async () => {
        try {
          await this.dropClientRoles(idpId, token, keycloakUserId);
        } catch (error) {
          if (!isGoneFromKeycloak(error)) {
            throw error;
          }
          this.logger.warn("NDI's account or the organisation's client is no longer in Keycloak: no roles to remove");
        }
      });
    }
  }

  private async dropClientRoles(idpId: string, token: string, keycloakUserId: string): Promise<void> {
    const held = await this.clientRegistration.getUserClientRoles(
      idpId,
      token,
      keycloakUserId,
      KEYCLOAK_CALL_TIMEOUT_MS
    );
    await this.clientRegistration.removeUserClientRoles(
      idpId,
      token,
      keycloakUserId,
      held.map((role) => ({ id: role.id, name: role.name })),
      KEYCLOAK_CALL_TIMEOUT_MS
    );
  }

  /** Null for an organisation that has no Keycloak client. */
  private async identityProvider({ userId, orgId, principalEmail }: RemovalRequest): Promise<IdentityProvider | null> {
    const organisation = await this.prisma.organisation.findUnique({ where: { id: orgId }, select: { idpId: true } });
    if (!organisation?.idpId) {
      return null;
    }
    // Without this, Keycloak being down would also stop an owner from revoking an unanswered invitation.
    const inKeycloak = await this.prisma.user_org_roles.count({
      where: {
        orgId,
        user: { email: { equals: principalEmail, mode: 'insensitive' }, keycloakUserId: { not: null } }
      }
    });
    if (!inKeycloak) {
      return { idpId: organisation.idpId, token: null };
    }
    const owner = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { clientId: true, clientSecret: true }
    });
    const token = await this.keycloak(() =>
      this.clientRegistration.getManagementToken(owner?.clientId, owner?.clientSecret, KEYCLOAK_CALL_TIMEOUT_MS)
    );
    return { idpId: organisation.idpId, token };
  }

  private async keycloak<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.logger.error(`Keycloak failed while removing NDI's access: ${errorName(error)}`);
      throw new DesignationError(E.IDENTITY_PROVIDER_UNAVAILABLE, "NDI's access could not be removed. Try again.");
    }
  }

  private principalEmail(): string {
    if (!this.principal.email) {
      throw new DesignationError(
        E.NDI_PRINCIPAL_NOT_CONFIGURED,
        "NDI's service account is not set up in this environment, so its access can't be removed."
      );
    }
    return this.principal.email;
  }
}
