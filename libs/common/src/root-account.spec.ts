import { NdiRootAccountNotSetError, getNdiRootAccountId, isNdiRootAccount } from './root-account';

function dbWithRoot(root: { id: string } | null): never {
  return { user: { findFirst: jest.fn(async () => root) } } as never;
}

describe('isNdiRootAccount', () => {
  it('is true only when the flag is set', () => {
    expect(isNdiRootAccount({ isRootAccount: true })).toBe(true);
    expect(isNdiRootAccount({ isRootAccount: false })).toBe(false);
  });

  it('is false when the flag was not loaded', () => {
    expect(isNdiRootAccount({})).toBe(false);
    expect(isNdiRootAccount(null)).toBe(false);
    expect(isNdiRootAccount(undefined)).toBe(false);
  });
});

describe('getNdiRootAccountId', () => {
  it('returns the marked account', async () => {
    await expect(getNdiRootAccountId(dbWithRoot({ id: 'root-1' }))).resolves.toBe('root-1');
  });

  it('refuses while no account is marked', async () => {
    await expect(getNdiRootAccountId(dbWithRoot(null))).rejects.toBeInstanceOf(NdiRootAccountNotSetError);
  });
});
