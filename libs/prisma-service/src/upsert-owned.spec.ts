import { Prisma } from '@prisma/client';
import { upsertOwned } from './upsert-owned';

const prismaError = (code: string): Error =>
  new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: '5' });

describe('upsertOwned', () => {
  it('returns the saved record', async () => {
    await expect(upsertOwned('org', async () => 'record')).resolves.toBe('record');
  });

  it('does not run without an organization', async () => {
    const upsert = jest.fn();
    await expect(upsertOwned(undefined, upsert)).resolves.toBeNull();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('returns null for a record of another organization', async () => {
    await expect(upsertOwned('org', () => Promise.reject(prismaError('P2025')))).resolves.toBeNull();
  });

  it('passes on any other error', async () => {
    await expect(upsertOwned('org', () => Promise.reject(prismaError('P2003')))).rejects.toMatchObject({
      code: 'P2003'
    });
  });
});
