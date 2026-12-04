import { ISetPasswordLinkContext } from '../src/set-password-token/set-password-token';
import { escapeHtml } from './escape-html';
import { frontEndBaseUrl } from './front-end-url';

export interface ISetPasswordLinkOptions extends ISetPasswordLinkContext {
  email: string;
  setPasswordToken: string;
}

/** Set-password link email, sent to invited users and on "Send me a new link". */
export class SetPasswordEmailTemplate {
  public getSetPasswordUrl(options: ISetPasswordLinkOptions): string {
    const { setPasswordToken, platformName, redirectTo, clientAlias, invitationId } = options;
    const url = new URL('/sign-up', frontEndBaseUrl(platformName));

    // No email in the URL, where server and CDN logs would keep it; the token already names the address.
    url.searchParams.append('setPasswordToken', setPasswordToken);
    if (redirectTo) {
      url.searchParams.append('redirectTo', redirectTo);
    }
    if (clientAlias) {
      url.searchParams.append('clientAlias', clientAlias);
    }
    if (invitationId) {
      url.searchParams.append('invitationId', invitationId);
    }
    return url.href;
  }

  public getSetPasswordTemplate(options: ISetPasswordLinkOptions): string {
    const { brandLogoUrl, platformName } = options;
    const validUrl = escapeHtml(this.getSetPasswordUrl(options));
    const email = escapeHtml(options.email);
    const logoUrl = escapeHtml(brandLogoUrl || process.env.BRAND_LOGO);
    const platform = escapeHtml(platformName || process.env.PLATFORM_NAME);
    const poweredBy = escapeHtml(platformName || process.env.POWERED_BY);

    return `<!DOCTYPE html>
      <html lang="en">

      <head>
          <title></title>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
      </head>

      <body style="margin: 0px; padding:0px; background-color:#F9F9F9;">

          <div style="margin: auto; max-width: 450px; padding: 20px 30px; background-color: #FFFFFF; display:block;">
          <div style="display: block; text-align:center;">
                  <img src="${logoUrl}" alt="${platform} logo" style="max-width:100px; background: white; padding: 5px;border-radius: 5px;" width="100%" height="fit-content" class="CToWUd" data-bit="iit">
              </div>

            <div style="font-family: Montserrat; font-style: normal; font-weight: 500;
              font-size: 15px; line-height: 24px;color: #00000;">
                  <p style="margin-top:0px">
                      Hello ${email},
                  </p>
                  <p>
                  To finish creating your ${platform} account, set your name and password using the button below. The link works once and expires in 30 minutes.
                  </p>

                  <div style="text-align: center; padding-bottom: 20px;">
                      <a clicktracking=off href="${validUrl}"
                          style="padding: 10px 20px 10px 20px;color: #fff;background: #1F4EAD;border-radius: 5px;text-decoration: none;">
                          SET PASSWORD
                      </a>
                      <p>Link: <a clicktracking=off href="${validUrl}">${validUrl}</a></p>
                  </div>
                  <p>
                  If the link has expired, open it anyway and choose "Send me a new link". If you did not ask to create an account, you can ignore this email.
                  </p>

                  <hr style="border-top:1px solid #e8e8e8" />
                  <footer style="padding-top: 10px;">
                      <div style="font-style: italic; color: #777777">
                          For any assistance or questions while accessing your account, please do not hesitate to contact the support team at ${process.env.PUBLIC_PLATFORM_SUPPORT_EMAIL}.
                      </div>
                      <p style="margin-top: 6px;">
                         © ${poweredBy}
                      </p>
                  </footer>
              </div>
          </div>
      </body>
      </html>`;
  }
}
