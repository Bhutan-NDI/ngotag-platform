import { Prisma } from '@prisma/client';

/** Runs an upsert whose `where` includes `orgId`. Returns null when the record belongs to another organization. */
export const upsertOwned = async <T>(orgId: string | undefined, upsert: () => Promise<T>): Promise<T | null> => {
  // Prisma drops an undefined filter, so the upsert would match a record of any organization.
  if (!orgId) {
    return null;
  }
  try {
    return await upsert();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && 'P2025' === error.code) {
      return null;
    }
    throw error;
  }
};
