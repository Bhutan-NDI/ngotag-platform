import {
  holdsPlatformAdminRole,
  isNdiRootAccountConfigured,
  isNdiRootAccountEmail,
  platformAccountFlags
} from './platform-accounts';

const ROOT = 'ndi-root@example.bt';
const ADMIN_ROLE = { orgRole: { name: 'platform_admin' }, organisation: { name: 'Platform-admin' } };

describe('platform accounts', () => {
  it('recognises the root account by its address, ignoring case and spaces', () => {
    expect(isNdiRootAccountEmail(' NDI-Root@Example.bt ', ROOT)).toBe(true);
    expect(isNdiRootAccountEmail('someone@example.bt', ROOT)).toBe(false);
  });

  it('recognises no root account when none is configured', () => {
    expect(isNdiRootAccountEmail('', '')).toBe(false);
    expect(isNdiRootAccountEmail(null, undefined)).toBe(false);
  });

  it('knows the root account only when its address is set', () => {
    expect(isNdiRootAccountConfigured(ROOT)).toBe(true);
    for (const unset of [undefined, '', '   ']) {
      expect(isNdiRootAccountConfigured(unset)).toBe(false);
    }
  });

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
    expect(platformAccountFlags({ email: ROOT, userOrgRoles: [ADMIN_ROLE] }, false, ROOT)).toEqual({
      isRootAccount: true,
      isPlatformAdmin: true,
      isIdentityConfirmed: false
    });
    expect(platformAccountFlags({ email: 'member@example.bt', userOrgRoles: [] }, true, ROOT)).toEqual({
      isRootAccount: false,
      isPlatformAdmin: false,
      isIdentityConfirmed: true
    });
  });
});
