import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { escapeHtml } from '@credebl/common/common.utils';
import { inviteeEmailFragment } from '@credebl/common/invitation-links';
import { Designation, HandoverNotifier } from './designations.types';

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'UnknownError');
/** Ends a person's own words with a full stop unless they already end a sentence. */
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * The Kind E emails (UX-EW-02 §3.5). Nothing here logs an email address.
 *
 * A1a: the email to the official. It is sent by the service, so it names NDI and the two administrators who approved
 * it. The links are the member invitation's: an official with an account signs in to their invitations; one without
 * sets up an account first (FLOW-ONB-02 S12).
 *
 * E12 and E14 carry SCR-DSG-02's messages to the Platform Admins it concerns, who would otherwise learn of them only by
 * opening the designation: the proposer when the second Platform Admin refuses, and the proposer and the approver when
 * the official declines ownership.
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

  async refused(designation: Designation): Promise<boolean> {
    if (!designation.withdrawnBy || !designation.reason) {
      return false;
    }
    try {
      const [from, organisation, approver, proposer] = await Promise.all([
        this.emailFrom(),
        this.organisationName(designation.orgId),
        this.nameOf(designation.withdrawnBy),
        this.prisma.user.findUnique({ where: { id: designation.createdBy }, select: { email: true } })
      ]);
      if (!from || !proposer?.email) {
        return false;
      }
      return await this.send(from, proposer.email, `Your proposal for ${organisation} was declined`, [
        sentence(`${approver ?? 'The second NDI administrator'} declined this: ${designation.reason}`),
        `The proposal to designate ${organisation} as a foundational issuer has ended, and nothing reached ${organisation}. You can propose it again, changed.`
      ]);
    } catch (error) {
      this.logger.warn(`Refusal email for designation ${designation.id} could not be sent: ${errorName(error)}`);
      return false;
    }
  }

  async handoverDeclined(designation: Designation, declinedBy: string): Promise<boolean> {
    try {
      const admins = [...new Set([designation.createdBy, designation.approvedBy])].filter((id): id is string =>
        Boolean(id)
      );
      const [from, organisation, official, recipients] = await Promise.all([
        this.emailFrom(),
        this.organisationName(designation.orgId),
        this.nameOf(declinedBy),
        this.prisma.user.findMany({ where: { id: { in: admins } }, select: { email: true } })
      ]);
      const addresses = recipients.map((user) => user.email).filter((email): email is string => Boolean(email));
      if (!from || !addresses.length) {
        return false;
      }
      const subject = `${official ?? 'The official'} declined to take ownership of ${organisation}`;
      const sent = await Promise.all(
        addresses.map((to) =>
          this.send(from, to, subject, [
            `${subject}.`,
            'The designation is withdrawn and nothing changed in the organisation. You can propose it again.'
          ])
        )
      );
      return sent.every(Boolean);
    } catch (error) {
      this.logger.warn(
        `Handover-declined email for designation ${designation.id} could not be sent: ${errorName(error)}`
      );
      return false;
    }
  }

  private async send(from: string, to: string, subject: string, paragraphs: string[]): Promise<boolean> {
    const email = new EmailDto();
    email.emailFrom = from;
    email.emailTo = to;
    email.emailSubject = subject;
    email.emailText = paragraphs.join('\n\n');
    email.emailHtml = paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('');
    return this.emailService.sendEmail(email);
  }

  private async emailFrom(): Promise<string | null> {
    const config = await this.prisma.platform_config.findFirst({ select: { emailFrom: true } });
    if (!config?.emailFrom) {
      this.logger.error('Designation email not sent: platform_config.emailFrom is not set');
      return null;
    }
    return config.emailFrom;
  }

  private async organisationName(orgId: string | null): Promise<string> {
    const organisation = orgId
      ? await this.prisma.organisation.findUnique({ where: { id: orgId }, select: { name: true } })
      : null;
    return organisation?.name ?? 'the organisation';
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
