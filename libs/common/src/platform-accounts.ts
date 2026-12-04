import { CommonConstants } from './common.constant';

/**
 * Who a platform account is, for Flow 1 (FLOW-ONB-02). One definition shared by the invitation rules
 * in the organisation service and the flags the user profile returns to Studio, so the screens and
 * the backend never disagree.
 */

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

/** `isRootAccount` is the account's `user.isRootAccount` flag (see root-account.ts), read by the caller. */
export function platformAccountFlags(
  user: { userOrgRoles?: PlatformRoleHolding[] | null },
  isRootAccount: boolean,
  identityConfirmed: boolean
): PlatformAccountFlags {
  return {
    isRootAccount: Boolean(isRootAccount),
    isPlatformAdmin: holdsPlatformAdminRole(user.userOrgRoles),
    isIdentityConfirmed: Boolean(identityConfirmed)
  };
}
