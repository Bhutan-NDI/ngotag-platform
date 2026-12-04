/**
 * Flow 1: the logged-in user's profile carries the flags Studio uses to choose screens (root account's
 * custodian form instead of the approvals screen, "Confirm your identity" before E15).
 */
import { withPlatformAccountFlags } from '../own-profile';

const ADMIN_ROLE = { orgRole: { name: 'platform_admin' }, organisation: { name: 'Platform-admin' } };

/** The account lookups the profile reads: the root-account flag (user.isRootAccount) and the identity. */
const account = (
  confirmed: boolean,
  rootId?: string
): { isRootAccount: jest.Mock; hasConfirmedIdentity: jest.Mock } => ({
  isRootAccount: jest.fn(async (id: string) => id === rootId),
  hasConfirmedIdentity: jest.fn(async () => confirmed)
});

describe('withPlatformAccountFlags — the own profile', () => {
  it('flags the root account from its isRootAccount flag, not its address', async () => {
    const lookup = account(true, 'root-1');
    const profile = await withPlatformAccountFlags(
      { id: 'root-1', email: 'platform.admin@yopmail.com', userOrgRoles: [ADMIN_ROLE] } as never,
      lookup
    );

    expect(profile).toEqual(
      expect.objectContaining({ id: 'root-1', isRootAccount: true, isPlatformAdmin: true, isIdentityConfirmed: true })
    );
    expect(lookup.isRootAccount).toHaveBeenCalledWith('root-1');
    expect(lookup.hasConfirmedIdentity).toHaveBeenCalledWith('root-1');
  });

  it('flags a named platform admin who has not confirmed their identity', async () => {
    const profile = await withPlatformAccountFlags(
      { id: 'admin-1', email: 'admin@example.bt', userOrgRoles: [ADMIN_ROLE] } as never,
      account(false, 'root-1')
    );

    expect(profile).toEqual(
      expect.objectContaining({ isRootAccount: false, isPlatformAdmin: true, isIdentityConfirmed: false })
    );
  });

  it('flags an ordinary member and adds nothing but the three flags', async () => {
    const stored = { id: 'user-1', email: 'member@example.bt', userOrgRoles: [] };
    const profile = await withPlatformAccountFlags(stored as never, account(true, 'root-1'));

    expect(profile).toEqual({ ...stored, isRootAccount: false, isPlatformAdmin: false, isIdentityConfirmed: true });
  });

  it('returns nothing for a missing account, as before', async () => {
    const lookup = account(false);
    await expect(withPlatformAccountFlags(null, lookup)).resolves.toBeNull();
    expect(lookup.isRootAccount).not.toHaveBeenCalled();
    expect(lookup.hasConfirmedIdentity).not.toHaveBeenCalled();
  });
});
