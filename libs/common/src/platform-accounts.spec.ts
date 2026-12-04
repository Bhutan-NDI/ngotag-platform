import { holdsPlatformAdminRole, platformAccountFlags } from './platform-accounts';

const ADMIN_ROLE = { orgRole: { name: 'platform_admin' }, organisation: { name: 'Platform-admin' } };

describe('platform accounts', () => {
  it('counts only the platform_admin role in the platform admin organisation', () => {
    expect(holdsPlatformAdminRole([ADMIN_ROLE])).toBe(true);
    expect(holdsPlatformAdminRole([{ orgRole: { name: 'platform_admin' }, organisation: { name: 'Acme' } }])).toBe(
      false
    );
    expect(holdsPlatformAdminRole([{ orgRole: { name: 'owner' }, organisation: { name: 'Platform-admin' } }])).toBe(
      false
    );
    expect(holdsPlatformAdminRole(undefined)).toBe(false);
  });

  it('builds the flags Studio uses to choose screens', () => {
    expect(platformAccountFlags({ userOrgRoles: [ADMIN_ROLE] }, true, false)).toEqual({
      isRootAccount: true,
      isPlatformAdmin: true,
      isIdentityConfirmed: false
    });
    expect(platformAccountFlags({ userOrgRoles: [] }, false, true)).toEqual({
      isRootAccount: false,
      isPlatformAdmin: false,
      isIdentityConfirmed: true
    });
  });
});
