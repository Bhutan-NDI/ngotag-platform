import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { AuditDetail, AuditEntry, MAX_DETAIL_BYTES, append, redactLinks } from '@credebl/audit-chain';
import { getNdiRootAccountId, isNdiRootAccount, NdiRootAccountNotSetError } from '@credebl/common/root-account';
import {
  DesignationScopeItem,
  DesignationSummary,
  DesignationWithdrawalReason,
  IdentityConfirmationCheck,
  InvitationAudit,
  InvitationAuditEvent,
  InvitationDesignations,
  InvitationKind,
  InvitationNotifier,
  OrganisationInvitation,
  OrganisationInvitationStore,
  ROOT_INVITER_NAME,
  RootAccountPolicy
} from './organisation-invitations.types';

/**
 * The NDI root account is the one user marked `isRootAccount` (FLOW-ONB-02 P6; marked by an operator,
 * libs/prisma-service/prisma/scripts/mark_ndi_root_account.sh). The user profile flags read the same column, so Studio and
 * these rules agree on who the root account is.
 */
@Injectable()
export class MarkedRootAccountPolicy implements RootAccountPolicy {
  constructor(private readonly prisma: PrismaService) {}

  isRootAccount(user: { isRootAccount?: boolean | null }): boolean {
    return isNdiRootAccount(user);
  }

  async isRootAccountKnown(): Promise<boolean> {
    try {
      await getNdiRootAccountId(this.prisma);
      return true;
    } catch (error) {
      if (error instanceof NdiRootAccountNotSetError) {
        return false;
      }
      throw error;
    }
  }
}

/** P9 / S11: the account is anchored (ADR-001) — it has the user_identity_anchor record Confirm your identity writes. */
@Injectable()
export class AnchoredIdentityCheck implements IdentityConfirmationCheck {
  constructor(private readonly prisma: PrismaService) {}

  async isConfirmed(userId: string): Promise<boolean> {
    return 0 < (await this.prisma.user_identity_anchor.count({ where: { userId } }));
  }
}

const CUT_MARK = '…';
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** Shortens text to at most maxBytes of JSON, cutting between characters so no surrogate pair is split. */
function cutText(text: string, maxBytes: number): string {
  if (jsonBytes(text) <= maxBytes) {
    return text;
  }
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(chars.slice(0, mid).join('') + CUT_MARK) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return chars.slice(0, low).join('') + CUT_MARK;
}

function capStrings(value: unknown, maxBytes: number): unknown {
  if ('string' === typeof value) {
    return cutText(value, maxBytes);
  }
  if (Array.isArray(value)) {
    return value.map((item) => capStrings(item, maxBytes));
  }
  if (null !== value && 'object' === typeof value) {
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, capStrings(member, maxBytes)]));
  }
  return value;
}

/** The DTO caps characters, not bytes, so this cuts the longest strings to fit append()'s limit; the row keeps the full text. */
export function fitDetail(detail: AuditDetail): AuditDetail {
  if (jsonBytes(detail) <= MAX_DETAIL_BYTES) {
    return detail;
  }
  let low = 0;
  let high = MAX_DETAIL_BYTES;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(capStrings(detail, mid)) <= MAX_DETAIL_BYTES) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return capStrings(detail, low) as AuditDetail;
}

/** Maps an invitation event to its audit record; EXPIRED is the clock's doing, so its actor is SYSTEM. */
export function invitationAuditEntry(event: InvitationAuditEvent, platformAdminOrgId: string): AuditEntry {
  const bySystem = 'EXPIRED' === event.action;
  // Reasons and questions are typed by people and may hold a link, which append() would refuse.
  const detail = fitDetail(
    redactLinks({
      kind: event.kind,
      ...(event.detail ?? {}),
      ...(bySystem ? { inviterId: event.actorId } : {})
    }) as AuditDetail
  );
  return {
    principalType: 'ORGANISATION',
    principalId: platformAdminOrgId,
    actorType: bySystem ? 'SYSTEM' : 'USER',
    actorId: bySystem ? null : event.actorId,
    action: `ORGANISATION_INVITATION_${event.action}`,
    subjectType: 'organisation_invitation',
    subjectId: event.invitationId,
    detail
  };
}

/** Kind O and Kind A events go on the platform administration organisation's chain, in the change's transaction. */
@Injectable()
export class ChainedInvitationAudit implements InvitationAudit {
  async record(store: OrganisationInvitationStore, event: InvitationAuditEvent): Promise<void> {
    const tx = store.transactionClient();
    await append(tx, invitationAuditEntry(event, await store.platformAdminOrganisationId()));
  }
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/**
 * Invitation emails. The link names the invitation and carries no token (S3): only the invited
 * address, signed in and verified, can open or accept it.
 */
@Injectable()
export class EmailInvitationNotifier implements InvitationNotifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly logger: Logger
  ) {}

  async invitationSent(invitation: OrganisationInvitation): Promise<boolean> {
    const platform = process.env.PLATFORM_NAME ?? 'Bhutan NDI';
    const inviter = invitation.issuedByRoot ? ROOT_INVITER_NAME : await this.nameOf(invitation.createdBy);
    // TODO(Studio): the SCR-INV-04 route; agree the path with the screens task.
    const link = `${process.env.FRONT_END_URL}/organisation-invitations/${encodeURIComponent(invitation.id)}`;
    const what =
      InvitationKind.PLATFORM_ADMIN === invitation.kind
        ? `become a platform administrator on ${platform}`
        : `bring ${invitation.orgName} onto ${platform}`;
    const expires = invitation.expiresAt ? invitation.expiresAt.toUTCString() : '';

    return this.send(
      invitation.email,
      `You're invited to ${what}`,
      [
        `${inviter ?? 'An NDI platform administrator'} has invited you to ${what}.`,
        'Sign in with this email address to see the invitation and accept or decline it. Before you accept, you will be asked to confirm your identity with your NDI wallet.',
        expires ? `The invitation expires on ${expires}.` : ''
      ],
      { label: 'Open the invitation', href: link }
    );
  }

  async inviterTold(
    invitation: OrganisationInvitation,
    event: 'REJECTED' | 'INFO_REQUESTED' | 'DECLINED' | 'EXPIRED' | 'REVOKED'
  ): Promise<void> {
    const to = await this.emailOf(invitation.createdBy);
    if (!to) {
      return;
    }
    const subject = `Your invitation for ${invitation.email}`;
    let line: string;
    switch (event) {
      case 'REJECTED':
        line = `${(await this.nameOf(invitation.rejectedBy)) ?? 'The second administrator'} did not approve this: ${invitation.rejectReason}`;
        break;
      case 'INFO_REQUESTED':
        line = `${(await this.nameOf(invitation.infoRequestedBy)) ?? 'The second administrator'} asked: ${invitation.infoRequest}`;
        break;
      case 'DECLINED':
        line = 'The invitation was declined.';
        break;
      case 'REVOKED':
        line = `${(await this.nameOf(invitation.revokedBy)) ?? 'A platform administrator'} revoked this invitation${
          invitation.revokeReason ? `: ${invitation.revokeReason}` : '.'
        }`;
        break;
      default:
        line = invitation.sentAt
          ? 'The invitation expired before it was accepted.'
          : 'The invitation expired without a second approval and was never sent.';
    }
    await this.send(to, subject, [line]);
  }

  async approverTold(invitation: OrganisationInvitation): Promise<void> {
    const to = invitation.infoRequestedBy ? await this.emailOf(invitation.infoRequestedBy) : null;
    if (!to) {
      return;
    }
    const inviter = (await this.nameOf(invitation.createdBy)) ?? 'The inviter';
    await this.send(to, `Reply about the invitation for ${invitation.email}`, [
      `${inviter} replied: ${invitation.infoResponse}`
    ]);
  }

  private async send(
    to: string,
    subject: string,
    lines: string[],
    button?: { label: string; href: string }
  ): Promise<boolean> {
    const config = await this.prisma.platform_config.findFirst({ select: { emailFrom: true } });
    if (!config?.emailFrom) {
      this.logger.error('Invitation email not sent: platform_config.emailFrom is not set');
      return false;
    }
    const email = new EmailDto();
    email.emailFrom = config.emailFrom;
    email.emailTo = to;
    email.emailSubject = subject;
    const paragraphs = lines.filter(Boolean);
    email.emailText = [...paragraphs, button ? `${button.label}: ${button.href}` : ''].filter(Boolean).join('\n\n');
    email.emailHtml = [
      ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
      button ? `<p><a href="${escapeHtml(button.href)}">${escapeHtml(button.label)}</a></p>` : ''
    ].join('');
    return this.emailService.sendEmail(email);
  }

  private async emailOf(userId: string | null): Promise<string | null> {
    if (!userId) {
      return null;
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    return user?.email ?? null;
  }

  private async nameOf(userId: string | null): Promise<string | null> {
    if (!userId) {
      return null;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true, identityAnchor: { select: { verifiedName: true } } }
    });
    return user
      ? user.identityAnchor?.verifiedName || [user.firstName, user.lastName].filter(Boolean).join(' ') || null
      : null;
  }
}

/**
 * The designation register for Kind N invitations (EW-FLOW5-SD §3.1), on the designations tables of
 * migration 20261210010000_designations. Interim: "Part 1 — Build the designation register" owns the
 * register's service, and these calls move to it once it is merged. The tables' triggers hold the lifecycle
 * either way: PENDING to ACTIVE or WITHDRAWN, WITHDRAWN terminal, and the scope fixed once it leaves PENDING.
 */
@Injectable()
export class PrismaInvitationDesignations implements InvitationDesignations {
  constructor(private readonly prisma: PrismaService) {}

  async propose(
    store: OrganisationInvitationStore,
    proposal: { proposedBy: string; legalBasis: string; scope: DesignationScopeItem[] }
  ): Promise<string> {
    const { id } = await this.tx(store).foundational_designations.create({
      data: {
        kind: 'NEW_ORGANISATION',
        createdBy: proposal.proposedBy,
        lastChangedBy: proposal.proposedBy,
        legalBasis: proposal.legalBasis,
        status: 'PENDING',
        scope: {
          create: proposal.scope.map(({ entityType, credentialType }) => ({
            entityType,
            credentialType,
            createdBy: proposal.proposedBy
          }))
        }
      },
      select: { id: true }
    });
    return id;
  }

  async recordApproval(store: OrganisationInvitationStore, id: string, approvedBy: string, at: Date): Promise<boolean> {
    const { count } = await this.tx(store).foundational_designations.updateMany({
      where: { id, status: 'PENDING', approvedBy: null },
      data: { approvedBy, approvedAt: at, lastChangedBy: approvedBy, lastChangedDateTime: at }
    });
    return 1 === count;
  }

  async recordAcceptance(
    store: OrganisationInvitationStore,
    id: string,
    acceptedBy: string,
    at: Date
  ): Promise<boolean> {
    const { count } = await this.tx(store).foundational_designations.updateMany({
      where: { id, status: 'PENDING', acceptedBy: null },
      data: { acceptedBy, acceptedAt: at, lastChangedBy: acceptedBy, lastChangedDateTime: at }
    });
    return 1 === count;
  }

  async withdraw(
    store: OrganisationInvitationStore,
    id: string,
    withdrawal: {
      withdrawReason: DesignationWithdrawalReason;
      reason: string | null;
      withdrawnBy: string | null;
      changedBy: string;
      at: Date;
    }
  ): Promise<void> {
    await this.tx(store).foundational_designations.updateMany({
      where: { id, status: 'PENDING' },
      data: {
        status: 'WITHDRAWN',
        withdrawnAt: withdrawal.at,
        withdrawnBy: withdrawal.withdrawnBy,
        withdrawReason: withdrawal.withdrawReason,
        reason: withdrawal.reason,
        lastChangedBy: withdrawal.changedBy,
        lastChangedDateTime: withdrawal.at
      }
    });
  }

  async describe(store: OrganisationInvitationStore | null, ids: string[]): Promise<Map<string, DesignationSummary>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) {
      return new Map();
    }
    const rows = await (store ? this.tx(store) : this.prisma).foundational_designations.findMany({
      where: { id: { in: unique } },
      select: {
        id: true,
        status: true,
        legalBasis: true,
        scope: {
          select: { entityType: true, credentialType: true },
          orderBy: [{ entityType: 'asc' }, { credentialType: 'asc' }]
        }
      }
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  /** The invitation change's own transaction: every write here commits or rolls back with it. */
  private tx(store: OrganisationInvitationStore): Prisma.TransactionClient {
    return store.transactionClient() as unknown as Prisma.TransactionClient;
  }
}
