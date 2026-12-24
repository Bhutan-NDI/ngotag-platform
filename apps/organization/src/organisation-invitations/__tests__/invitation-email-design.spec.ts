/**
 * The agency and platform-admin invitation email's design (Kind O, Kind A), after the Entity Wallet prototype: what
 * the HTML shows, and that the plain-text version says the same.
 */
import { Logger } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { EmailService } from '@credebl/common/email.service';
import { organisationInvitationEmail } from '../../../templates/organisation-invitation-email.template';
import { EmailInvitationNotifier } from '../organisation-invitations.adapters';
import { InvitationKind, OrganisationInvitation } from '../organisation-invitations.types';

const LINK = 'https://studio.example.bt/organisation-invitations/inv-1#email=karma%40agency.bt';
const input = {
  platform: 'Bhutan NDI',
  heading: { lead: 'You’re invited to bring ', highlight: 'Ministry of Industry', tail: ' onto Bhutan NDI' },
  summary: 'Karma Wangdi has invited you to bring Ministry of Industry onto Bhutan NDI.',
  link: LINK,
  expires: 'Wed, 30 Dec 2026 06:00:00 GMT'
};

/** The text a reader sees in the HTML, tags removed. */
const visible = (html: string): string =>
  html
    .replace(/<title>[^<]*<\/title>/, '')
    // The preview line inboxes show, hidden in the email itself.
    .replace(/<div style="display:none[^"]*">[^<]*<\/div>/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&rarr;/g, '→')
    .replace(/\s+/g, ' ')
    .trim();

describe('organisationInvitationEmail', () => {
  it('has the dark header with the platform, the Entity Wallet badge and the heading', () => {
    const { html } = organisationInvitationEmail(input);

    expect(html).toMatch(/<td bgcolor="#0c111b"[^>]*>[\s\S]*Bhutan NDI[\s\S]*Entity Wallet/);
    expect(html).toContain('An invitation for you');
    expect(html).toContain(
      '<h1 style="margin:8px 0 0 0;font-size:30px;line-height:1.15;font-weight:600;color:#ffffff;">You’re invited to bring <span style="color:#6fe0a9;">Ministry of Industry</span> onto Bhutan NDI</h1>'
    );
  });

  it('numbers the four steps in order, then the green button, the expiry date and the footer', () => {
    const text = visible(organisationInvitationEmail(input).html);

    const order = [
      'You’re invited to bring Ministry of Industry onto Bhutan NDI',
      'Karma Wangdi has invited you',
      '1 Open the invitation',
      '2 Sign in or create an account',
      '3 Confirm your identity With your NDI wallet',
      '4 Accept',
      'Open the invitation →',
      'The invitation expires on Wed, 30 Dec 2026 06:00:00 GMT.',
      'You received this because this address was invited to the Bhutan NDI Entity Wallet.'
    ];
    const at = order.map((part) => text.indexOf(part));
    expect(at.every((index) => 0 <= index)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('links the button to the invitation with click tracking off, on a solid green under the gradient', () => {
    const { html } = organisationInvitationEmail(input);

    expect(html).toContain(`<a clicktracking=off href="${LINK}"`);
    expect(html).toMatch(/<td bgcolor="#4cbf8c" style="background-color:#4cbf8c;background-image:linear-gradient/);
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it('leaves the expiry line out when the invitation does not expire', () => {
    const { html, text } = organisationInvitationEmail({ ...input, expires: '' });

    expect(html).not.toContain('expires');
    expect(text).not.toContain('expires');
  });

  it('shows the logo in the header and footer only when there is one', () => {
    expect(organisationInvitationEmail(input).html).not.toContain('<img');

    const { html } = organisationInvitationEmail({ ...input, logoUrl: 'https://cdn.example.bt/ndi.png?a=1&b=2' });
    expect(html.match(/<img src="https:\/\/cdn\.example\.bt\/ndi\.png\?a=1&amp;b=2" alt=""/g)).toHaveLength(2);
  });

  it('keeps the shape of a wide or dark logo: only its height is set, on a white tile', () => {
    const { html } = organisationInvitationEmail({ ...input, logoUrl: 'https://cdn.example.bt/wordmark.png' });
    const images = html.match(/<img [^>]*>/g) ?? [];

    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image).not.toMatch(/\swidth="/);
      expect(image).toMatch(/style="[^"]*width:auto;/);
      expect(image).not.toMatch(/width:\d/);
      expect(image).toMatch(/background-color:#ffffff;/);
    }
    expect(images[0]).toMatch(/height="24" style="[^"]*height:24px;/);
    expect(images[1]).toMatch(/height="20" style="[^"]*height:20px;/);
  });

  it('keeps the Entity Wallet badge on one line beside a wide logo, except on the narrowest screens', () => {
    const { html } = organisationInvitationEmail({ ...input, logoUrl: 'https://cdn.example.bt/wordmark.png' });

    expect(html).toMatch(/<span class="badge" style="[^"]*white-space:nowrap;[^"]*">Entity Wallet<\/span>/);
    expect(html).toContain('@media (max-width:374px){.badge{white-space:normal !important;}}');
  });

  it('escapes what people typed, such as an organisation name', () => {
    const { html } = organisationInvitationEmail({
      ...input,
      heading: { ...input.heading, highlight: '<script>alert(1)</script> & Co' },
      summary: 'Karma "K" Wangdi has invited you.'
    });

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co');
    expect(html).toContain('Karma &quot;K&quot; Wangdi');
  });

  it('says the same in plain text, with the link in the first step', () => {
    const { text } = organisationInvitationEmail(input);

    expect(text).toBe(
      [
        'You’re invited to bring Ministry of Industry onto Bhutan NDI',
        'Karma Wangdi has invited you to bring Ministry of Industry onto Bhutan NDI.',
        [
          `1. Open the invitation: ${LINK}`,
          '2. Sign in or create an account: Use this email address.',
          '3. Confirm your identity: With your NDI wallet, before you accept.',
          '4. Accept: Or decline it, if it isn’t for you.'
        ].join('\n'),
        'The invitation expires on Wed, 30 Dec 2026 06:00:00 GMT.',
        'Bhutan NDI · Thimphu, Bhutan. You received this because this address was invited to the Bhutan NDI Entity Wallet.'
      ].join('\n\n')
    );
  });
});

describe('the notifier sends the designed email', () => {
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
  const invitation = (kind: InvitationKind): OrganisationInvitation =>
    ({
      id: 'inv-1',
      email: 'karma@agency.bt',
      kind,
      orgName: 'Ministry of Industry',
      issuedByRoot: false,
      createdBy: 'admin-1',
      expiresAt: new Date('2026-12-30T06:00:00Z')
    }) as unknown as OrganisationInvitation;

  let platformName: string | undefined;
  beforeAll(() => {
    platformName = process.env.PLATFORM_NAME;
    process.env.PLATFORM_NAME = 'Bhutan NDI';
  });
  afterAll(() => {
    process.env.PLATFORM_NAME = platformName;
  });
  beforeEach(() => {
    sent.length = 0;
  });

  it.each([
    [
      InvitationKind.ORGANISATION,
      "You're invited to bring Ministry of Industry onto Bhutan NDI",
      'bring <span style="color:#6fe0a9;">Ministry of Industry</span> onto Bhutan NDI'
    ],
    [
      InvitationKind.PLATFORM_ADMIN,
      "You're invited to become a platform administrator on Bhutan NDI",
      'become a <span style="color:#6fe0a9;">platform administrator</span> on Bhutan NDI'
    ]
  ])('for a %s invitation, with the subject as before and its heading', async (kind, subject, heading) => {
    await expect(notifier.invitationSent(invitation(kind))).resolves.toBe(true);

    expect(sent).toHaveLength(1);
    expect(sent[0].emailSubject).toBe(subject);
    expect(sent[0].emailHtml).toContain(heading);
    expect(sent[0].emailText.split('\n\n')[0]).toBe(subject);
    expect(sent[0].emailText).toContain('The invitation expires on Wed, 30 Dec 2026 06:00:00 GMT.');
  });
});
