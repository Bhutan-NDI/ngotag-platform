/**
 * Flow 1: the logged-in user's profile carries the flags Studio uses to choose screens (root account's
 * custodian form instead of the approvals screen, "Confirm your identity" before E15).
 */
import { withPlatformAccountFlags } from '../own-profile';

const ROOT = 'ndi-root@example.bt';
const ADMIN_ROLE = { orgRole: { name: 'platform_admin' }, organisation: { name: 'Platform-admin' } };

const identity = (confirmed: boolean): { hasConfirmedIdentity: jest.Mock } => ({
  hasConfirmedIdentity: jest.fn(async () => confirmed)
});

describe('withPlatformAccountFlags — the own profile', () => {
  const previousRootEmail = process.env.PLATFORM_ADMIN_EMAIL;
  beforeAll(() => {
    process.env.PLATFORM_ADMIN_EMAIL = ROOT;
  });
  afterAll(() => {
    process.env.PLATFORM_ADMIN_EMAIL = previousRootEmail;
  });

  it('flags the root account, which also holds the platform admin role', async () => {
    const lookup = identity(true);
    const profile = await withPlatformAccountFlags(
      { id: 'root-1', email: ROOT, userOrgRoles: [ADMIN_ROLE] } as never,
      lookup
    );

    expect(profile).toEqual(
      expect.objectContaining({ id: 'root-1', isRootAccount: true, isPlatformAdmin: true, isIdentityConfirmed: true })
    );
    expect(lookup.hasConfirmedIdentity).toHaveBeenCalledWith('root-1');
  });

  it('flags a named platform admin who has not confirmed their identity', async () => {
    const profile = await withPlatformAccountFlags(
      { id: 'admin-1', email: 'admin@example.bt', userOrgRoles: [ADMIN_ROLE] } as never,
      identity(false)
    );

    expect(profile).toEqual(
      expect.objectContaining({ isRootAccount: false, isPlatformAdmin: true, isIdentityConfirmed: false })
    );
  });

  it('flags an ordinary member and adds nothing but the three flags', async () => {
    const stored = { id: 'user-1', email: 'member@example.bt', userOrgRoles: [] };
    const profile = await withPlatformAccountFlags(stored as never, identity(true));

    expect(profile).toEqual({ ...stored, isRootAccount: false, isPlatformAdmin: false, isIdentityConfirmed: true });
  });

  it('returns nothing for a missing account, as before', async () => {
    const lookup = identity(false);
    await expect(withPlatformAccountFlags(null, lookup)).resolves.toBeNull();
    expect(lookup.hasConfirmedIdentity).not.toHaveBeenCalled();
  });
});
