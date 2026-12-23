/**
 * The agency and platform-admin invitation email (Kind O, Kind A), after the Entity Wallet prototype's emails: a dark
 * header with the logo and an "Entity Wallet" badge, a heading partly in green, numbered steps, a green button, the
 * expiry date and a dark footer saying why it came. A plain-text version goes with it.
 *
 * Email clients drop most CSS, so the layout is tables with inline styles. Gradients carry a solid colour underneath
 * for the clients that ignore them, and the green part of the heading is a solid colour, not gradient text.
 */

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);

export interface OrganisationInvitationEmailInput {
  /** The platform's name, e.g. Bhutan NDI. */
  platform: string;
  /** The heading, in three parts; the middle one is shown in green. */
  heading: { lead: string; highlight: string; tail: string };
  /** One sentence under the heading: who invited them, to what. */
  summary: string;
  /** The invitation's page. */
  link: string;
  /** When the invitation expires, as it should read; empty when it doesn't. */
  expires: string;
  /** An image URL for the logo; the header and footer show the name alone without one. */
  logoUrl?: string | null;
}

const FONT = "Roboto, 'Segoe UI', Arial, sans-serif";
const MONO = "'SFMono-Regular', Menlo, Consolas, 'Courier New', monospace";
const DARK = '#0c111b';
const GREEN = '#6fe0a9';
const BUTTON = 'linear-gradient(115deg, #63d6a2 0%, #4cbf8c 55%, #38a97d 100%)';

const STEPS: { title: string; note: string }[] = [
  { title: 'Open the invitation', note: 'Press the button below.' },
  { title: 'Sign in or create an account', note: 'Use this email address.' },
  { title: 'Confirm your identity', note: 'With your NDI wallet, before you accept.' },
  { title: 'Accept', note: 'Or decline it, if it isn’t for you.' }
];

const why = (platform: string): string =>
  `You received this because this address was invited to the ${platform} Entity Wallet.`;

/**
 * BRAND_LOGO may be a square mark or a wide wordmark, and dark or light: only the height is set, so either keeps its
 * shape, on a white tile, so a dark one stays readable on the dark header and footer.
 */
const logo = (url: string | null | undefined, height: number): string =>
  url
    ? `<img src="${escapeHtml(url)}" alt="" height="${height}" style="display:inline-block;height:${height}px;width:auto;border:0;vertical-align:middle;margin-right:10px;background-color:#ffffff;padding:4px;border-radius:5px;">`
    : '';

const step = (index: number, { title, note }: { title: string; note: string }): string => {
  const first = 0 === index;
  const circle = first
    ? `background-color:#5ac994;background-image:linear-gradient(115deg, #8cf0c0 0%, #4fc091 56%, #1e8189 100%);color:#06241a;`
    : 'background-color:#f1f4f3;color:#5f6368;border:1px solid #dfe5e3;';
  return `<tr>
<td width="32" valign="top" style="padding:0 14px 16px 0;">
<div style="width:32px;height:32px;line-height:32px;border-radius:16px;text-align:center;font-size:13px;font-weight:600;${circle}">${index + 1}</div>
</td>
<td valign="top" style="padding:4px 0 16px 0;">
<div style="font-size:15px;font-weight:600;color:${first ? '#1f1f1f' : '#5f6368'};">${escapeHtml(title)}</div>
<div style="font-size:13.5px;color:#5f6368;">${escapeHtml(note)}</div>
</td>
</tr>`;
};

export function organisationInvitationEmail(input: OrganisationInvitationEmailInput): { html: string; text: string } {
  const { platform, heading, summary, link, expires, logoUrl } = input;
  const title = `${heading.lead}${heading.highlight}${heading.tail}`;
  const expiry = expires ? `The invitation expires on ${expires}.` : '';

  const text = [
    title,
    summary,
    STEPS.map((item, index) => `${index + 1}. ${item.title}: ${0 === index ? link : item.note}`).join('\n'),
    expiry,
    `${platform} · Thimphu, Bhutan. ${why(platform)}`
  ]
    .filter(Boolean)
    .join('\n\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
<style>@media (max-width:374px){.badge{white-space:normal !important;}}</style>
</head>
<body style="margin:0;padding:0;background-color:#eef1f4;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(summary)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#eef1f4" style="background-color:#eef1f4;">
<tr>
<td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background-color:#ffffff;border-radius:20px;overflow:hidden;font-family:${FONT};">
<tr>
<td bgcolor="${DARK}" style="background-color:${DARK};background-image:radial-gradient(130% 120% at 85% -10%, #1f5a55 0%, #163a3c 28%, #141b29 66%, ${DARK} 100%);padding:28px 40px 36px 40px;color:#ffffff;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr>
<td valign="middle" style="font-size:17px;font-weight:600;color:#ffffff;">${logo(logoUrl, 24)}${escapeHtml(platform)}</td>
<td valign="middle" align="right"><span class="badge" style="display:inline-block;padding:4px 10px;border-radius:999px;border:1px solid rgba(90,201,148,0.28);background-color:rgba(90,201,148,0.1);color:#8cf0c0;font-family:${MONO};font-size:10.5px;letter-spacing:0.16em;text-transform:uppercase;white-space:nowrap;">Entity Wallet</span></td>
</tr>
</table>
<p style="margin:32px 0 0 0;font-family:${MONO};font-size:11px;letter-spacing:0.18em;text-transform:uppercase;color:#8b95a5;">An invitation for you</p>
<h1 style="margin:8px 0 0 0;font-size:30px;line-height:1.15;font-weight:600;color:#ffffff;">${escapeHtml(heading.lead)}<span style="color:${GREEN};">${escapeHtml(heading.highlight)}</span>${escapeHtml(heading.tail)}</h1>
<p style="margin:12px 0 0 0;font-size:14.5px;line-height:1.6;color:#c5ccd8;">${escapeHtml(summary)}</p>
</td>
</tr>
<tr>
<td style="padding:32px 40px;font-size:15px;line-height:1.6;color:#3c4043;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0">
${STEPS.map((item, index) => step(index, item)).join('\n')}
</table>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px 0;">
<tr>
<td bgcolor="#4cbf8c" style="background-color:#4cbf8c;background-image:${BUTTON};border-radius:12px;border:1px solid rgba(29,125,87,0.25);">
<a clicktracking=off href="${escapeHtml(link)}" style="display:inline-block;padding:14px 24px;font-size:14.5px;font-weight:600;color:#06241a;text-decoration:none;">Open the invitation &rarr;</a>
</td>
</tr>
</table>
${expiry ? `<p style="margin:0;font-size:13px;line-height:1.6;color:#5f6368;">${escapeHtml(expiry)}</p>` : ''}
</td>
</tr>
<tr>
<td bgcolor="${DARK}" style="background-color:${DARK};padding:20px 40px;font-size:12px;line-height:1.55;color:#8b95a5;">${logo(logoUrl, 20)}${escapeHtml(platform)} · Thimphu, Bhutan. ${escapeHtml(why(platform))}</td>
</tr>
</table>
</td>
</tr>
</table>
</body>
</html>`;

  return { html, text };
}
