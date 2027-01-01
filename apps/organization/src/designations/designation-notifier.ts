import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { OrganizationInviteTemplate } from '../../templates/organization-invitation.template';
import { DesignationNotifier } from './designation-decisions.service';
import { Designation } from './designations.types';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);

@Injectable()
export class EmailDesignationNotifier implements DesignationNotifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly logger: Logger
  ) {}

  async ndiAccessGranted(
    _designation: Designation,
    organisationName: string | null,
    principalEmail: string
  ): Promise<void> {
    const from = await this.emailFrom();
    if (!from) {
      return;
    }
    const orgName = organisationName ?? 'an organisation';
    const email = new EmailDto();
    email.emailFrom = from;
    email.emailTo = principalEmail;
    email.emailSubject = `Invitation to join “${orgName}” on ${process.env.PLATFORM_NAME}`;
    email.emailHtml = new OrganizationInviteTemplate().sendInviteEmailTemplate(
      principalEmail,
      orgName,
      [],
      'The owner',
      true
    );
    await this.emailService.sendEmail(email);
  }

  async declined(
    designation: Designation,
    organisationName: string | null,
    declinedByName: string | null
  ): Promise<void> {
    const who = declinedByName ? `${declinedByName}, for ${organisationName ?? 'the organisation'},` : organisationName;
    const line = `${who ?? 'The organisation'} declined the foundational-issuer designation: ${designation.reason}`;
    await this.tellAdministrators(
      [designation],
      `${organisationName ?? 'An organisation'} declined the designation`,
      line
    );
  }

  async ndiAccessRemoved(designations: Designation[], organisationName: string | null): Promise<void> {
    const line = `${organisationName ?? 'The organisation'} has withdrawn the platform's permission to request proofs in its name.`;
    await this.tellAdministrators(designations, line.slice(0, -1), line);
  }

  async nextDraftWanted(designation: Designation, organisationName: string | null, entityType: string): Promise<void> {
    const line = `${organisationName ?? 'The organisation'} has stopped new verifications for ${entityType} and is waiting for a new version of the proof request.`;
    await this.tellAdministrators([designation], `New proof request version wanted for ${entityType}`, line);
  }

  /** One email to each administrator who proposed or approved any of these designations. */
  private async tellAdministrators(designations: Designation[], subject: string, line: string): Promise<void> {
    const from = await this.emailFrom();
    if (!from) {
      return;
    }
    const admins = designations
      .flatMap((designation) => [designation.createdBy, designation.approvedBy])
      .filter((id): id is string => Boolean(id));
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(admins)] } },
      select: { email: true }
    });
    for (const { email: to } of users) {
      if (!to) {
        continue;
      }
      const email = new EmailDto();
      email.emailFrom = from;
      email.emailTo = to;
      email.emailSubject = subject;
      email.emailText = line;
      email.emailHtml = `<p>${escapeHtml(line)}</p>`;
      await this.emailService.sendEmail(email);
    }
  }

  private async emailFrom(): Promise<string | null> {
    const config = await this.prisma.platform_config.findFirst({ select: { emailFrom: true } });
    if (!config?.emailFrom) {
      this.logger.error('Designation email not sent: platform_config.emailFrom is not set');
      return null;
    }
    return config.emailFrom;
  }
}
