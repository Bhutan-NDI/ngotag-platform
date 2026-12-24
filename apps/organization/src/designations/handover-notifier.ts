import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { escapeHtml } from '@credebl/common/common.utils';
import { inviteeEmailFragment } from '@credebl/common/invitation-links';
import { Designation, HandoverNotifier } from './designations.types';

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'UnknownError');

/**
 * FLOW-ORG-02 A1a, UX-EW-02 FLOW-ORG-02/A1a: the email to the official. It is sent by the service, so it names NDI and
 * the two administrators who approved it. The links are the member invitation's: an official with an account signs in
 * to their invitations; one without sets up an account first (FLOW-ONB-02 S12). Nothing here logs the email address.
 */
@Injectable()
export class EmailHandoverNotifier implements HandoverNotifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly logger: Logger
  ) {}

  async handoverSent(designation: Designation): Promise<boolean> {
    const { officialEmail, orgId, handoverInvitationId } = designation;
    if (!officialEmail || !orgId || !handoverInvitationId) {
      return false;
    }
    try {
      const [config, organisation, proposer, approver, account] = await Promise.all([
        this.prisma.platform_config.findFirst({ select: { emailFrom: true } }),
        this.prisma.organisation.findUnique({ where: { id: orgId }, select: { name: true } }),
        this.nameOf(designation.createdBy),
        this.nameOf(designation.approvedBy),
        this.prisma.user.findFirst({
          where: { email: { equals: officialEmail, mode: 'insensitive' }, isEmailVerified: true },
          select: { id: true }
        })
      ]);
      if (!config?.emailFrom) {
        this.logger.error('Handover email not sent: platform_config.emailFrom is not set');
        return false;
      }
      const name = organisation?.name ?? 'your organisation';
      const front = process.env.FRONT_END_URL;
      const button = account
        ? {
            label: 'Open your invitations',
            // As the colleague invitation's link: Studio fills the address in at sign-in, and it stays out of every request.
            href: `${front}/sign-in?redirectTo=${encodeURIComponent('/invitations')}${inviteeEmailFragment(officialEmail)}`
          }
        : {
            label: 'Set up your account',
            href: `${front}/sign-up?invitationId=${encodeURIComponent(handoverInvitationId)}&email=${encodeURIComponent(
              officialEmail
            )}`
          };
      const paragraphs = [
        `NDI is handing ${name} over to you. Accept to become its owner.`,
        `Approved by ${proposer ?? 'an NDI administrator'} and ${approver ?? 'a second NDI administrator'}.`,
        account
          ? 'Sign in with this email address and open your invitations to accept or decline.'
          : 'Set up your account with this email address, then accept or decline the invitation.'
      ];

      const email = new EmailDto();
      email.emailFrom = config.emailFrom;
      email.emailTo = officialEmail;
      email.emailSubject = `NDI is handing ${name} over to you`;
      email.emailText = [...paragraphs, `${button.label}: ${button.href}`].join('\n\n');
      email.emailHtml = [
        ...paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
        // clicktracking=off, as the other invitation emails set: a tracked link would keep the official's address.
        `<p><a clicktracking=off href="${escapeHtml(button.href)}">${escapeHtml(button.label)}</a></p>`
      ].join('');
      return await this.emailService.sendEmail(email);
    } catch (error) {
      this.logger.warn(`Handover email for designation ${designation.id} could not be sent: ${errorName(error)}`);
      return false;
    }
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
