import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { AuditDetail, AuditEntry, MAX_DETAIL_BYTES, append, redactLinks } from '@credebl/audit-chain';
import { getNdiRootAccountId, isNdiRootAccount, NdiRootAccountNotSetError } from '@credebl/common/root-account';
import { escapeHtml, organisationInvitationEmail } from '../../templates/organisation-invitation-email.template';
import { inviteeEmailFragment } from '@credebl/common/invitation-links';
import {
  IdentityConfirmationCheck,
  InvitationAudit,
  InvitationAuditEvent,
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
    // SCR-INV-04. The address is after the #, so Studio can fill it in at sign-in while it stays out of every request.
    const link = `${process.env.FRONT_END_URL}/organisation-invitations/${encodeURIComponent(invitation.id)}${inviteeEmailFragment(
      invitation.email
    )}`;
    const [highlight, tail] =
      InvitationKind.PLATFORM_ADMIN === invitation.kind
        ? ['platform administrator', ` on ${platform}`]
        : [invitation.orgName ?? 'your organisation', ` onto ${platform}`];
    const lead = InvitationKind.PLATFORM_ADMIN === invitation.kind ? 'become a ' : 'bring ';
    const what = `${lead}${highlight}${tail}`;

    const { html, text } = organisationInvitationEmail({
      platform,
      heading: { lead: `You're invited to ${lead}`, highlight, tail },
      summary: `${inviter ?? 'An NDI platform administrator'} has invited you to ${what}.`,
      link,
      expires: invitation.expiresAt ? invitation.expiresAt.toUTCString() : '',
      logoUrl: process.env.BRAND_LOGO
    });
    return this.deliver(invitation.email, `You're invited to ${what}`, text, html);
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
    const paragraphs = lines.filter(Boolean);
    const text = [...paragraphs, button ? `${button.label}: ${button.href}` : ''].filter(Boolean).join('\n\n');
    const html = [
      ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
      // clicktracking=off, as the colleague template sets: a tracked link would keep the invitee's address.
      button ? `<p><a clicktracking=off href="${escapeHtml(button.href)}">${escapeHtml(button.label)}</a></p>` : ''
    ].join('');
    return this.deliver(to, subject, text, html);
  }

  private async deliver(to: string, subject: string, text: string, html: string): Promise<boolean> {
    const config = await this.prisma.platform_config.findFirst({ select: { emailFrom: true } });
    if (!config?.emailFrom) {
      this.logger.error('Invitation email not sent: platform_config.emailFrom is not set');
      return false;
    }
    const email = new EmailDto();
    email.emailFrom = config.emailFrom;
    email.emailTo = to;
    email.emailSubject = subject;
    email.emailText = text;
    email.emailHtml = html;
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
