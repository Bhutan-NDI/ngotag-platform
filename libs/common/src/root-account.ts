import type { Prisma } from '@prisma/client';

export class NdiRootAccountNotSetError extends Error {
  constructor() {
    super('No NDI root account is marked in this environment.');
    this.name = 'NdiRootAccountNotSetError';
  }
}

// Reads the database flag, never an email, so every service agrees on which account is root.
export function isNdiRootAccount(user: { isRootAccount?: boolean | null } | null | undefined): boolean {
  return true === user?.isRootAccount;
}

// Throws until an operator marks the root account, so root-only rules refuse instead of treating root as an ordinary admin.
export async function getNdiRootAccountId(db: Pick<Prisma.TransactionClient, 'user'>): Promise<string> {
  const root = await db.user.findFirst({ where: { isRootAccount: true }, select: { id: true } });
  if (!root) {
    throw new NdiRootAccountNotSetError();
  }
  return root.id;
}
