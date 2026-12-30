import { createHash, randomBytes } from 'crypto';

export const SET_PASSWORD_TOKEN_TTL_MS = 30 * 60 * 1000;
export const SET_PASSWORD_LINK_RESEND_WAIT_MS = 60 * 1000;

const TOKEN_BYTES = 32;

export interface IIssuedSetPasswordToken {
  token: string;
  tokenHash: string;
  expiresAt: Date;
}

// Stored as JSON with the token so a resent link keeps the invitation and branding; a type alias so Prisma accepts it.
export type ISetPasswordLinkContext = {
  redirectTo?: string;
  clientAlias?: string;
  invitationId?: string;
  platformName?: string;
  brandLogoUrl?: string;
};

export interface ISetPasswordTokenRecord {
  userId: string;
  expiresAt: Date;
  linkContext: ISetPasswordLinkContext;
  user: { email: string | null; keycloakUserId: string | null; supabaseUserId: string | null };
}

// The token is 256 random bits, so a plain SHA-256 is enough to make a leaked table useless.
export function hashSetPasswordToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateSetPasswordToken(now: Date = new Date()): IIssuedSetPasswordToken {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  return {
    token,
    tokenHash: hashSetPasswordToken(token),
    expiresAt: new Date(now.getTime() + SET_PASSWORD_TOKEN_TTL_MS)
  };
}

// Read from the expiry, because the row's createDateTime isn't the issue time after every kind of update.
export function wasSetPasswordTokenJustIssued(expiresAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - (expiresAt.getTime() - SET_PASSWORD_TOKEN_TTL_MS) < SET_PASSWORD_LINK_RESEND_WAIT_MS;
}

export function isSetPasswordTokenExpired(expiresAt: Date, now: Date = new Date()): boolean {
  return expiresAt.getTime() <= now.getTime();
}
