import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { OrgRoles } from 'libs/org-roles/enums';
import { FoundationalIssuer } from './foundational-issuer-lookup';
import { IssuerAlerts } from './issuer-standing';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** Emails NDI (who proposed and approved the designation) and the OWNERs of the authority's organisation. */
@Injectable()
export class EmailIssuerAlerts implements IssuerAlerts {
  private readonly logger = new Logger(EmailIssuerAlerts.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService
  ) {}

  async issuingIdentityChanged(issuer: FoundationalIssuer): Promise<void> {
    const config = await this.prisma.platform_config.findFirst({ select: { emailFrom: true } });
    if (!config?.emailFrom) {
      this.logger.error('Designation alert not sent: platform_config.emailFrom is not set');
      return;
    }
    const [designation, organisation, owners] = await Promise.all([
      this.prisma.foundational_designations.findUnique({
        where: { id: issuer.designationId },
        select: { createdBy: true, approvedBy: true }
      }),
      this.prisma.organisation.findUnique({ where: { id: issuer.orgId }, select: { name: true } }),
      this.prisma.user_org_roles.findMany({
        where: { orgId: issuer.orgId, orgRole: { name: OrgRoles.OWNER } },
        select: { userId: true }
      })
    ]);
    const userIds = [designation?.createdBy, designation?.approvedBy, ...owners.map((owner) => owner.userId)];
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds.filter((id): id is string => Boolean(id)) } },
      select: { email: true }
    });
    const name = organisation?.name ?? 'The organisation';
    const paragraphs = [
      `${name}'s issuing identity has changed since it was designated. New verifications have stopped until this is put back.`,
      'Businesses already verified are not affected.',
      `To put it back, set ${issuer.publishingDid} as the organisation's primary DID.`
    ];
    for (const { email: to } of users) {
      if (!to) {
        continue;
      }
      const email = new EmailDto();
      email.emailFrom = config.emailFrom;
      email.emailTo = to;
      email.emailSubject = `${name}'s issuing identity has changed`;
      email.emailText = paragraphs.join('\n\n');
      email.emailHtml = paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('');
      // Caught per recipient: the alert isn't sent again, so one bad address must not stop the others.
      if (!(await this.emailService.sendEmail(email).catch(() => false))) {
        this.logger.error(`Designation alert for ${issuer.designationId} was not sent to one of its recipients`);
      }
    }
  }
}
