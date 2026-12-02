import { CommonConstants } from './common.constant';

/**
 * Who a platform account is, for Flow 1 (FLOW-ONB-02). One definition shared by the invitation rules
 * in the organisation service and the flags the user profile returns to Studio, so the screens and
 * the backend never disagree.
 */

/**
 * STAND-IN until "Part 2 — Set up and protect the NDI root account and admin organisation" defines the
 * root account. Today the seed creates one platform user from PLATFORM_ADMIN_EMAIL; FLOW-ONB-02 P6
 * makes that the NDI root account (a group mailbox under split custody).
 */
export function isNdiRootAccountEmail(
  email: string | null | undefined,
  rootEmail: string | undefined = process.env.PLATFORM_ADMIN_EMAIL
): boolean {
  const root = rootEmail?.trim().toLowerCase();
  return Boolean(root) && email?.trim().toLowerCase() === root;
}

/**
 * Whether this service knows the root account at all. Without PLATFORM_ADMIN_EMAIL, the root account
 * would count as an ordinary Platform Admin (it could approve, and count towards S9's two named admins),
 * so the actions that depend on it refuse instead (fail closed) until the setting is fixed.
 */
export function isNdiRootAccountConfigured(rootEmail: string | undefined = process.env.PLATFORM_ADMIN_EMAIL): boolean {
  return Boolean(rootEmail?.trim());
}

export interface PlatformRoleHolding {
  orgRole?: { name?: string | null } | null;
  organisation?: { name?: string | null } | null;
}

/** A Platform Admin holds the platform_admin role in the platform admin organisation. */
export function holdsPlatformAdminRole(userOrgRoles: PlatformRoleHolding[] | null | undefined): boolean {
  return (userOrgRoles ?? []).some(
    (role) =>
      role?.orgRole?.name === `${CommonConstants.PLATFORM_ADMIN_ORG_ROLE}` &&
      role?.organisation?.name === `${CommonConstants.PLATFORM_ADMIN_ORG}`
  );
}

/**
 * What Studio needs to choose the right screens. These only choose screens; the backend enforces every
 * rule itself (S2, S9, P9), so a wrong flag cannot let anyone do more.
 */
export interface PlatformAccountFlags {
  /** The NDI root account: sees its custodian form, never the approvals screen (S9). */
  isRootAccount: boolean;
  /** Holds the platform_admin role. True for the root account too; check isRootAccount first. */
  isPlatformAdmin: boolean;
  /** Has completed "Confirm your identity" (ADR-001). False means E15 until they do (P9). */
  isIdentityConfirmed: boolean;
}

export function platformAccountFlags(
  user: { email?: string | null; userOrgRoles?: PlatformRoleHolding[] | null },
  identityConfirmed: boolean,
  rootEmail?: string
): PlatformAccountFlags {
  return {
    isRootAccount: isNdiRootAccountEmail(user.email, rootEmail ?? process.env.PLATFORM_ADMIN_EMAIL),
    isPlatformAdmin: holdsPlatformAdminRole(user.userOrgRoles),
    isIdentityConfirmed: Boolean(identityConfirmed)
  };
}
