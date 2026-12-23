import { Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { EmailHandoverNotifier } from '../handover-notifier';
import { Designation } from '../designations.types';

const FRONT = 'https://studio.example.bt';
const OFFICIAL = 'dorji.wangmo@moice.gov.bt';
const ENCODED = encodeURIComponent(OFFICIAL);

const designation = {
  id: 'dsg-1',
  orgId: 'org-1',
  officialEmail: OFFICIAL,
  handoverInvitationId: 'inv-1',
  createdBy: 'admin-1',
  approvedBy: 'admin-2'
} as unknown as Designation;

function notifier(hasAccount: boolean, sent: EmailDto[]): EmailHandoverNotifier {
  return new EmailHandoverNotifier(
    {
      // eslint-disable-next-line camelcase
      platform_config: { findFirst: async () => ({ emailFrom: 'no-reply@bhutanndi.bt' }) },
      organisation: { findUnique: async () => ({ name: 'Ministry of Industry' }) },
      user: {
        findUnique: async () => ({ firstName: 'Karma', lastName: 'Wangdi', identityAnchor: null }),
        findFirst: async () => (hasAccount ? { id: 'official-1' } : null)
      }
    } as unknown as PrismaService,
    {
      sendEmail: async (email: EmailDto) => {
        sent.push(email);
        return true;
      }
    } as unknown as EmailService,
    new Logger('test')
  );
}

describe('the handover email links', () => {
  let frontEndUrl: string | undefined;
  beforeAll(() => {
    frontEndUrl = process.env.FRONT_END_URL;
    process.env.FRONT_END_URL = FRONT;
  });
  afterAll(() => {
    process.env.FRONT_END_URL = frontEndUrl;
  });

  it('sends an official with an account to sign in, with their address after the #', async () => {
    const sent: EmailDto[] = [];
    await expect(notifier(true, sent).handoverSent(designation)).resolves.toBe(true);

    const link = `${FRONT}/sign-in?redirectTo=${encodeURIComponent('/invitations')}#email=${ENCODED}`;
    expect(sent).toHaveLength(1);
    expect(sent[0].emailText).toContain(link);
    // The HTML escapes / and & in the link.
    expect(sent[0].emailHtml.replace(/&#x2F;/g, '/').replace(/&amp;/g, '&')).toContain(`href="${link}"`);
    // Nothing before the # carries the address, so no request does.
    expect(link.split('#')[0]).not.toContain('email');
  });

  it('leaves the sign-up link for an official without an account as it was', async () => {
    const sent: EmailDto[] = [];
    await notifier(false, sent).handoverSent(designation);

    expect(sent[0].emailText).toContain(`${FRONT}/sign-up?invitationId=inv-1&email=${ENCODED}`);
    expect(sent[0].emailText).not.toContain('#email=');
  });

  it('turns click tracking off on the link, so the email provider never stores the address', async () => {
    const sent: EmailDto[] = [];
    await notifier(true, sent).handoverSent(designation);
    await notifier(false, sent).handoverSent(designation);

    expect(sent).toHaveLength(2);
    sent.forEach((email) => expect(email.emailHtml).toMatch(/<a clicktracking=off href=/));
  });
});
