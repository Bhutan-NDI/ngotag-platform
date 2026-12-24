import { Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { inviteeEmailFragment } from '@credebl/common/invitation-links';
import { EmailInvitationNotifier } from '../organisation-invitations.adapters';
import { InvitationKind, OrganisationInvitation } from '../organisation-invitations.types';
import { OrganizationInviteTemplate } from '../../../templates/organization-invitation.template';

const FRONT = 'https://studio.example.bt';
const EMAIL = 'pema.choden+moice@agency.gov.bt';
const ENCODED = encodeURIComponent(EMAIL);

let frontEndUrl: string | undefined;
beforeAll(() => {
  frontEndUrl = process.env.FRONT_END_URL;
  process.env.FRONT_END_URL = FRONT;
});
afterAll(() => {
  process.env.FRONT_END_URL = frontEndUrl;
});

describe('inviteeEmailFragment', () => {
  it('puts the address after the #, encoded and trimmed', () => {
    expect(inviteeEmailFragment(` ${EMAIL} `)).toBe(`#email=${ENCODED}`);
  });

  it('encodes what would end the fragment or break the link', () => {
    expect(inviteeEmailFragment('a b&c#d@x.bt')).toBe('#email=a%20b%26c%23d%40x.bt');
  });
});

describe('the agency and admin invitation email (Kind O, Kind A)', () => {
  const sent: EmailDto[] = [];
  const notifier = new EmailInvitationNotifier(
    {
      // eslint-disable-next-line camelcase
      platform_config: { findFirst: async () => ({ emailFrom: 'no-reply@bhutanndi.bt' }) },
      user: { findUnique: async () => ({ firstName: 'Karma', lastName: 'Wangdi', identityAnchor: null }) }
    } as unknown as PrismaService,
    {
      sendEmail: async (email: EmailDto) => {
        sent.push(email);
        return true;
      }
    } as unknown as EmailService,
    new Logger('test')
  );

  beforeEach(() => {
    sent.length = 0;
  });

  it.each([InvitationKind.ORGANISATION, InvitationKind.PLATFORM_ADMIN])(
    'links a %s invitation to its page with the address after the #',
    async (kind) => {
      const invitation = {
        id: 'inv/1',
        email: EMAIL,
        kind,
        orgName: 'Ministry of Industry',
        issuedByRoot: false,
        createdBy: 'admin-1',
        expiresAt: null
      } as unknown as OrganisationInvitation;

      await expect(notifier.invitationSent(invitation)).resolves.toBe(true);

      const link = `${FRONT}/organisation-invitations/inv%2F1#email=${ENCODED}`;
      expect(sent).toHaveLength(1);
      expect(sent[0].emailText).toContain(link);
      expect(sent[0].emailHtml).toContain(`href="${link}"`);
      // Click tracking off, so the email provider never stores the link and the address in it.
      expect(sent[0].emailHtml).toContain(`<a clicktracking=off href="${link}"`);
      // Nothing before the # carries the address, so no request does.
      expect(link.split('#')[0]).not.toContain('email');
    }
  );
});

describe('the colleague invitation email (Kind M)', () => {
  const template = new OrganizationInviteTemplate();
  const html = (isUserExist: boolean, invitationId?: string): string =>
    template.sendInviteEmailTemplate(EMAIL, 'Ministry of Industry', [], 'Karma', isUserExist, invitationId);
  // The button and the written-out link below it; the template HTML-escapes both.
  const hrefs = (page: string): string[] => [
    ...new Set([...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&#x2F;/g, '/').replace(/&amp;/g, '&')))
  ];

  it('sends someone with an account to sign in, with the address after the #', () => {
    const link = `${FRONT}/sign-in?redirectTo=${encodeURIComponent('/invitations')}#email=${ENCODED}`;
    expect(hrefs(html(true, 'inv-1'))).toEqual([link]);
    expect(link.split('#')[0]).not.toContain('email');
  });

  it('leaves the sign-up link for someone without an account as it was', () => {
    expect(hrefs(html(false, 'inv-1'))).toEqual([`${FRONT}/sign-up?invitationId=inv-1&email=${ENCODED}`]);
  });
});
