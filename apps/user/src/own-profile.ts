import { platformAccountFlags } from '@credebl/common/platform-accounts';
import { IOwnUsersProfile, IUsersProfile } from '../interfaces/user.interface';

/**
 * Adds the flags Studio uses to choose screens to the logged-in user's own profile (Flow 1: the root
 * account's custodian form instead of the approvals screen; "Confirm your identity" before E15).
 * Only a yes/no is added for the identity; the anchor never leaves the repository.
 */
export async function withPlatformAccountFlags(
  profile: IUsersProfile | null,
  account: { isRootAccount(userId: string): Promise<boolean>; hasConfirmedIdentity(userId: string): Promise<boolean> }
): Promise<IOwnUsersProfile | null> {
  if (!profile) {
    return null;
  }
  const [isRootAccount, identityConfirmed] = await Promise.all([
    account.isRootAccount(profile.id),
    account.hasConfirmedIdentity(profile.id)
  ]);
  return { ...profile, ...platformAccountFlags(profile, isRootAccount, identityConfirmed) };
}
