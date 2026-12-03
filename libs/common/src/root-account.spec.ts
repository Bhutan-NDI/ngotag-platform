import {
  NdiRootAccountFlagNotLoadedError,
  NdiRootAccountNotSetError,
  getNdiRootAccountId,
  isNdiRootAccount
} from './root-account';

function dbWithRoot(root: { id: string } | null): never {
  return { user: { findFirst: jest.fn(async () => root) } } as never;
}

describe('isNdiRootAccount', () => {
  it('is true only when the flag is set', () => {
    expect(isNdiRootAccount({ isRootAccount: true })).toBe(true);
    expect(isNdiRootAccount({ isRootAccount: false })).toBe(false);
  });

  it('throws when the flag was not loaded', () => {
    expect(() => isNdiRootAccount({})).toThrow(NdiRootAccountFlagNotLoadedError);
    expect(() => isNdiRootAccount({ isRootAccount: null })).toThrow(NdiRootAccountFlagNotLoadedError);
    expect(() => isNdiRootAccount(null as never)).toThrow(NdiRootAccountFlagNotLoadedError);
    expect(() => isNdiRootAccount(undefined as never)).toThrow(NdiRootAccountFlagNotLoadedError);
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
