import { ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
// eslint-disable-next-line camelcase
import type { org_invitations as MemberInvitation } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { AuditTransaction, append } from '@credebl/audit-chain';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { IClientRoles } from '@credebl/client-registration/interfaces/client.interface';
import { ResponseMessages } from '@credebl/common/response-messages';
import { Invitation } from '@credebl/enum/enum';
import { OrgRoles } from 'libs/org-roles/enums';
import { INVITATION_ANSWER_TX_TIMEOUT_MS } from '../../repositories/organization.repository';
import { memberInvitationAuditEntry } from '../member-invitation-audit';
import { DesignationsService } from './designations.service';
import {
  DesignationStatus,
  DesignationWithdrawReason,
  HANDOVER_NOTIFIER,
  HandoverNotifier,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal
} from './designations.types';

/** Each account's identity-provider write is tried this many times before it is left to P8 (E16). */
export const STEP_DOWN_ATTEMPTS = 3;
const STEP_DOWN_BACKOFF_MS = 500;
/** The audit detail is capped at 8 KiB; the full count is always recorded. */
const MAX_LISTED_ACCOUNTS = 50;
/** The official's OWNER grant is made inside the acceptance's transaction, as an ordinary acceptance's is. */
const KEYCLOAK_GRANT_TIMEOUT_MS = INVITATION_ANSWER_TX_TIMEOUT_MS - 5_000;
/** Each Keycloak call after the commit; a stall counts as a failed attempt. */
const STEP_DOWN_CALL_TIMEOUT_MS = 5_000;
/** All Keycloak changes after the commit; what isn't done by then is recorded as outstanding (E16). */
const STEP_DOWN_BUDGET_MS = 20_000;
/** Q7, P8: the roles NDI's service principal keeps at the handover, of those it holds, when one is VERIFIER. */
const PRINCIPAL_KEEPS: string[] = [OrgRoles.VERIFIER, OrgRoles.MEMBER];

/**
 * AUDIT_LOCK_ORDER. Each audit record locks its principal's chain until the transaction ends: an invitation's record
 * the authority organisation's, a designation's the Platform Admin organisation's. Approving a Kind E designation
 * and withdrawing one write the invitation's record first, so the handover's answers do too. In the opposite order,
 * an answer and the approval of another designation of the same organisation could each wait on the other's lock.
 */
const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'UnknownError');
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface HandoverOfficial {
  userId: string;
  keycloakUserId: string | null;
}

/** An account stepped down at the handover, to MEMBER or, for NDI's service principal, to its VERIFIER; with the roles it held. */
export interface SteppedDown {
  userId: string;
  roles: string[];
}

interface IdentityProvider {
  idpId: string;
  token: string;
  owner: IClientRoles;
  member: IClientRoles;
  /** Every role of the organisation's client, so the service principal's VERIFIER can be kept. */
  roles: IClientRoles[];
}

/** An account other than the official, with the roles it holds in the organisation and those it keeps. */
interface OtherAccount {
  userId: string;
  keycloakUserId: string | null;
  roles: string[];
  /** The rows of roles it gives up. */
  dropped: string[];
  keeps: string[];
}

/** Whoever goes to Keycloak after the commit, with the roles to keep there. */
interface AlignedAccount {
  userId: string;
  keycloakUserId: string | null;
  keeps: string[];
}

/**
 * FLOW-ORG-02 A1a, E14, S8: the official's answer to a Kind E handover invitation.
 *
 * Accepting makes the official the organisation's only OWNER and replaces every other account's roles with MEMBER;
 * nobody is removed. NDI's service principal keeps its VERIFIER (Q7, P8), so the organisation's other designations
 * can still be verified in its name; any other role it holds goes. The database changes, the official's OWNER grant in Keycloak and the audit records are one
 * transaction. The other accounts' Keycloak roles follow it, each retried; any still outstanding are recorded, and
 * P8 refuses activation until they are fixed (E16). The organisation's row is locked first, so two handovers of one
 * organisation are answered one after the other.
 *
 * Declining ends every designation the invitation hands over as HANDOVER_DECLINED (E14), and changes nothing in the
 * organisation.
 */
@Injectable()
export class HandoverAnswers {
  constructor(
    private readonly prisma: PrismaService,
    private readonly designations: DesignationsService,
    private readonly clientRegistration: ClientRegistrationService,
    @Inject(HANDOVER_NOTIFIER) private readonly notifier: HandoverNotifier,
    private readonly logger: Logger,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal
  ) {}

  /** The Keycloak time limits after the commit; tests shorten them. */
  readonly limits = { callTimeoutMs: STEP_DOWN_CALL_TIMEOUT_MS, budgetMs: STEP_DOWN_BUDGET_MS };

  async accept(invitation: MemberInvitation, official: HandoverOfficial, idpId: string | null): Promise<SteppedDown[]> {
    const [owner, member] = await this.orgRoles();
    const idp = idpId ? await this.identityProvider(idpId, official.userId) : null;
    if (idp && !official.keycloakUserId) {
      throw new NotFoundException(ResponseMessages.user.error.invitationNotFound);
    }

    const { designationIds, steppedDown, others } = await this.prisma.$transaction(
      async (tx) => {
        // NO KEY UPDATE puts two handovers of one organisation one after the other, without blocking the rows that
        // only reference it (their foreign keys take KEY SHARE) while the Keycloak grant below runs.
        const [org] = await tx.$queryRaw<{ isProtected: boolean }[]>`
          SELECT "isProtected" FROM "organisation" WHERE "id" = ${invitation.orgId}::uuid FOR NO KEY UPDATE`;
        if (!org) {
          throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
        }
        if (org.isProtected) {
          throw new ForbiddenException(ResponseMessages.organisation.error.protectedOrgHandover);
        }
        const ids = await this.openDesignations(tx, invitation.id);
        await this.answer(tx, invitation, Invitation.ACCEPTED, official.userId);

        await tx.user_org_roles.deleteMany({ where: { orgId: invitation.orgId, userId: official.userId } });
        await tx.user_org_roles.create({
          data: {
            userId: official.userId,
            orgId: invitation.orgId,
            orgRoleId: owner.id,
            ...(idp ? { idpRoleId: idp.owner.id } : {})
          }
        });

        const held = await tx.user_org_roles.findMany({
          where: { orgId: invitation.orgId, userId: { not: official.userId } },
          select: {
            id: true,
            userId: true,
            orgRole: { select: { name: true } },
            user: { select: { keycloakUserId: true, email: true } }
          }
        });
        const accounts = this.otherAccounts(held);
        const changed: SteppedDown[] = accounts
          .filter((account) => account.dropped.length)
          .map(({ userId, roles }) => ({ userId, roles: [...new Set(roles)].sort() }))
          .sort((a, b) => a.userId.localeCompare(b.userId));
        const toMember = accounts.filter(
          (account) => account.dropped.length && !account.keeps.includes(OrgRoles.VERIFIER)
        );
        if (toMember.length) {
          const userIds = toMember.map((account) => account.userId);
          await tx.user_org_roles.deleteMany({ where: { orgId: invitation.orgId, userId: { in: userIds } } });
          await tx.user_org_roles.createMany({
            data: userIds.map((userId) => ({
              userId,
              orgId: invitation.orgId,
              orgRoleId: member.id,
              ...(idp ? { idpRoleId: idp.member.id } : {})
            }))
          });
        }
        // The service principal's VERIFIER row, and its MEMBER row if it has one, stay as they are.
        const principalDrops = accounts
          .filter((account) => account.keeps.includes(OrgRoles.VERIFIER))
          .flatMap((account) => account.dropped);
        if (principalDrops.length) {
          await tx.user_org_roles.deleteMany({ where: { id: { in: principalDrops } } });
        }

        // After the claim, so an answered or revoked invitation never reaches Keycloak; before the audit records.
        if (idp) {
          await this.clientRegistration.createUserClientRole(
            idp.idpId,
            idp.token,
            official.keycloakUserId,
            [{ id: idp.owner.id, name: idp.owner.name }],
            KEYCLOAK_GRANT_TIMEOUT_MS
          );
        }

        // The invitation's record first: see AUDIT_LOCK_ORDER.
        await append(
          tx as unknown as AuditTransaction,
          memberInvitationAuditEntry('ACCEPTED', invitation, official.userId, {
            orgRoleIds: [owner.id],
            designationIds: ids
          })
        );
        const join = { tx: tx as unknown as AuditTransaction };
        for (const id of ids) {
          await this.designations.recordHandover(
            id,
            'DESIGNATION_HANDOVER_ACCEPTED',
            official.userId,
            {
              invitationId: invitation.id,
              orgId: invitation.orgId,
              steppedDownCount: changed.length,
              steppedDown: changed.slice(0, MAX_LISTED_ACCOUNTS).map((account) => ({ ...account }))
            },
            join
          );
        }
        return {
          designationIds: ids,
          steppedDown: changed,
          others: accounts.map(({ userId, keycloakUserId, keeps }) => ({ userId, keycloakUserId, keeps }))
        };
      },
      { timeout: INVITATION_ANSWER_TX_TIMEOUT_MS }
    );

    if (idp) {
      await this.alignIdentityProvider(idp, invitation, official, others, designationIds);
    }
    return steppedDown;
  }

  /**
   * E14: the official declines; each designation it hands over ends, and the organisation is unchanged. NDI is emailed
   * once that is committed, without the official waiting for it, and the decline stands without the email.
   */
  async decline(invitation: MemberInvitation, userId: string): Promise<void> {
    const ids = await this.prisma.$transaction(
      async (tx) => {
        const declined = await this.openDesignations(tx, invitation.id);
        await this.answer(tx, invitation, Invitation.REJECTED, userId);
        // The invitation's record first: see AUDIT_LOCK_ORDER.
        await append(
          tx as unknown as AuditTransaction,
          memberInvitationAuditEntry('REJECTED', invitation, userId, { designationIds: declined })
        );
        const join = { tx: tx as unknown as AuditTransaction };
        for (const id of declined) {
          await this.designations.withdraw(
            id,
            { withdrawReason: DesignationWithdrawReason.HANDOVER_DECLINED, withdrawnBy: userId },
            join
          );
        }
        return declined;
      },
      { timeout: INVITATION_ANSWER_TX_TIMEOUT_MS }
    );
    // Not awaited: a mail server that does not answer must not hold up the official's answer.
    void this.emailDeclined(invitation.id, ids, userId);
  }

  /** E14's emails to NDI. A failure is logged, never thrown. */
  private async emailDeclined(invitationId: string, ids: string[], userId: string): Promise<void> {
    try {
      for (const designation of (await this.designations.describe(ids)).values()) {
        await this.notifier.handoverDeclined(designation, userId);
      }
    } catch (error) {
      this.logger.warn(`Handover of invitation ${invitationId} declined, but NDI was not emailed: ${errorName(error)}`);
    }
  }

  /**
   * Each account but the official's, with the roles it gives up. Everyone keeps MEMBER alone, except NDI's service
   * principal when it holds VERIFIER: it keeps that, and MEMBER if it has it (Q7, P8). It is matched by email, as its
   * VERIFIER invitation is.
   */
  private otherAccounts(
    held: {
      id: string;
      userId: string;
      orgRole: { name: string };
      user: { keycloakUserId: string | null; email: string | null };
    }[]
  ): OtherAccount[] {
    const principalEmail = this.principal.email?.toLowerCase() ?? null;
    const byAccount = new Map<string, { keycloakUserId: string | null; email: string | null; rows: typeof held }>();
    for (const row of held) {
      const account = byAccount.get(row.userId) ?? {
        keycloakUserId: row.user.keycloakUserId,
        email: row.user.email,
        rows: []
      };
      account.rows.push(row);
      byAccount.set(row.userId, account);
    }
    return [...byAccount.entries()].map(([userId, account]) => {
      const roles = account.rows.map((row) => row.orgRole.name);
      const isPrincipal = null !== principalEmail && principalEmail === account.email?.toLowerCase();
      const keeps =
        isPrincipal && roles.includes(OrgRoles.VERIFIER)
          ? PRINCIPAL_KEEPS.filter((role) => roles.includes(role))
          : [OrgRoles.MEMBER as string];
      const dropped = account.rows.filter((row) => !keeps.includes(row.orgRole.name)).map((row) => row.id);
      return { userId, keycloakUserId: account.keycloakUserId, roles, dropped, keeps };
    });
  }

  /**
   * After the acceptance commits: the official keeps OWNER alone and everyone else MEMBER alone in Keycloak too, the
   * service principal its VERIFIER. Each account gets its roles before the others are removed, so a failure part-way
   * never leaves it with none.
   */
  private async alignIdentityProvider(
    idp: IdentityProvider,
    invitation: MemberInvitation,
    official: HandoverOfficial,
    others: AlignedAccount[],
    designationIds: string[]
  ): Promise<void> {
    const accounts = [
      { ...official, keep: [idp.owner] },
      ...others.map((account) => ({ ...account, keep: this.clientRolesFor(idp, account.keeps) }))
    ];
    const outstanding: string[] = [];
    const deadline = Date.now() + this.limits.budgetMs;
    for (const { userId, keycloakUserId, keep } of accounts) {
      if (!keycloakUserId) {
        continue;
      }
      if (!(await this.withRetries(() => this.keepOnly(idp, keycloakUserId, keep), deadline))) {
        outstanding.push(userId);
      }
    }
    if (!outstanding.length) {
      return;
    }
    this.logger.warn(
      `Handover of invitation ${invitation.id}: ${outstanding.length} Keycloak role change(s) still outstanding after ${STEP_DOWN_ATTEMPTS} attempts (E16)`
    );
    try {
      await this.prisma.$transaction(async (tx) => {
        for (const id of designationIds) {
          await this.designations.recordHandover(
            id,
            'DESIGNATION_HANDOVER_INCOMPLETE',
            null,
            {
              invitationId: invitation.id,
              orgId: invitation.orgId,
              outstandingCount: outstanding.length,
              outstandingUserIds: outstanding.slice(0, MAX_LISTED_ACCOUNTS)
            },
            { tx: tx as unknown as AuditTransaction }
          );
        }
      });
    } catch (error) {
      this.logger.error(
        `Handover of invitation ${invitation.id}: the outstanding changes were not recorded: ${errorName(error)}`
      );
    }
  }

  /** The client roles of these role names; MEMBER when the client has none of them. */
  private clientRolesFor(idp: IdentityProvider, names: string[]): IClientRoles[] {
    const roles = idp.roles.filter((role) => names.includes(role.name));
    return roles.length ? roles : [idp.member];
  }

  private async keepOnly(idp: IdentityProvider, keycloakUserId: string, keep: IClientRoles[]): Promise<void> {
    const keepIds = keep.map((role) => role.id);
    await this.clientRegistration.createUserClientRole(
      idp.idpId,
      idp.token,
      keycloakUserId,
      keep.map((role) => ({ id: role.id, name: role.name })),
      this.limits.callTimeoutMs
    );
    const held = await this.clientRegistration.getUserClientRoles(
      idp.idpId,
      idp.token,
      keycloakUserId,
      this.limits.callTimeoutMs
    );
    await this.clientRegistration.removeUserClientRoles(
      idp.idpId,
      idp.token,
      keycloakUserId,
      held.filter((role) => !keepIds.includes(role.id)).map((role) => ({ id: role.id, name: role.name })),
      this.limits.callTimeoutMs
    );
  }

  /** Up to STEP_DOWN_ATTEMPTS tries, none started after the deadline. */
  private async withRetries(work: () => Promise<void>, deadline: number): Promise<boolean> {
    for (let attempt = 1; attempt <= STEP_DOWN_ATTEMPTS; attempt++) {
      if (Date.now() >= deadline) {
        return false;
      }
      try {
        await work();
        return true;
      } catch (error) {
        this.logger.warn(
          `Handover Keycloak write failed (attempt ${attempt} of ${STEP_DOWN_ATTEMPTS}): ${errorName(error)}`
        );
        if (attempt < STEP_DOWN_ATTEMPTS) {
          await pause(STEP_DOWN_BACKOFF_MS * attempt);
        }
      }
    }
    return false;
  }

  /** The PENDING designations this invitation hands over; refused when none is left to hand over. */
  private async openDesignations(tx: Prisma.TransactionClient, invitationId: string): Promise<string[]> {
    const rows = await tx.foundational_designations.findMany({
      where: { handoverInvitationId: invitationId, status: DesignationStatus.PENDING },
      select: { id: true },
      orderBy: { id: 'asc' }
    });
    if (!rows.length) {
      throw new ConflictException(ResponseMessages.organisation.error.handoverEnded);
    }
    return rows.map((row) => row.id);
  }

  /** Moves the invitation on only from PENDING, so a concurrent answer or a revocation is refused. */
  private async answer(
    tx: Prisma.TransactionClient,
    invitation: MemberInvitation,
    status: Invitation,
    userId: string
  ): Promise<void> {
    const { count } = await tx.org_invitations.updateMany({
      where: { id: invitation.id, status: Invitation.PENDING },
      data: { status, lastChangedBy: userId, lastChangedDateTime: new Date() }
    });
    if (1 !== count) {
      throw new ConflictException(ResponseMessages.organisation.error.invitationAlreadyAnswered);
    }
  }

  private async orgRoles(): Promise<[{ id: string }, { id: string }]> {
    const roles = await this.prisma.org_roles.findMany({
      where: { name: { in: [OrgRoles.OWNER, OrgRoles.MEMBER] } },
      select: { id: true, name: true }
    });
    const owner = roles.find((role) => OrgRoles.OWNER === role.name);
    const member = roles.find((role) => OrgRoles.MEMBER === role.name);
    if (!owner || !member) {
      throw new NotFoundException(ResponseMessages.organisation.error.orgRoleIdNotFound);
    }
    return [owner, member];
  }

  /** The organisation's Keycloak client and its OWNER and MEMBER roles, with a token as an ordinary acceptance gets one. */
  private async identityProvider(idpId: string, userId: string): Promise<IdentityProvider> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { clientId: true, clientSecret: true }
    });
    const token = await this.clientRegistration.getManagementToken(user?.clientId, user?.clientSecret);
    const roles = await this.clientRegistration.getAllClientRoles(idpId, token);
    const owner = roles.find((role) => OrgRoles.OWNER === role.name);
    const member = roles.find((role) => OrgRoles.MEMBER === role.name);
    if (!owner || !member) {
      throw new NotFoundException(ResponseMessages.organisation.error.invitationRoleNotInIdp);
    }
    return { idpId, token, owner, member, roles };
  }
}
