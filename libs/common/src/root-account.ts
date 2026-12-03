import type { Prisma } from '@prisma/client';

export class NdiRootAccountNotSetError extends Error {
  constructor() {
    super('No NDI root account is marked in this environment.');
    this.name = 'NdiRootAccountNotSetError';
  }
}

export class NdiRootAccountFlagNotLoadedError extends Error {
  constructor() {
    super('isRootAccount was not selected for this user.');
    this.name = 'NdiRootAccountFlagNotLoadedError';
  }
}

// Throws if the flag wasn't selected; it is false for everyone until root is marked, so root-only rules also need getNdiRootAccountId().
export function isNdiRootAccount(user: { isRootAccount?: boolean | null }): boolean {
  const flag = user?.isRootAccount;
  if ('boolean' !== typeof flag) {
    throw new NdiRootAccountFlagNotLoadedError();
  }
  return flag;
}

// Throws until an operator marks the root account, so root-only rules refuse instead of treating root as an ordinary admin.
export async function getNdiRootAccountId(db: Pick<Prisma.TransactionClient, 'user'>): Promise<string> {
  const root = await db.user.findFirst({ where: { isRootAccount: true }, select: { id: true } });
  if (!root) {
    throw new NdiRootAccountNotSetError();
  }
  return root.id;
}
