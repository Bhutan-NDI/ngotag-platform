/**
 * Flow 1 Part 2 — identity anchor persistence. The unique index "UQ_user_identity_anchor" is what
 * finally enforces one account per citizen; these tests pin how the repository reports it, and that
 * a failure never logs the anchor.
 */
import { InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { UserRepository } from '../user.repository';

const ANCHOR = 'a'.repeat(64);

function repositoryWith(updateMany: jest.Mock): { repository: UserRepository; logger: Record<string, jest.Mock> } {
  const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
  const repository = new UserRepository({ user: { updateMany } } as never, logger as never);
  return { repository, logger };
}

describe('UserRepository — identity anchor', () => {
  it('anchors only an unanchored account', async () => {
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const { repository } = repositoryWith(updateMany);

    await expect(repository.setIdentityAnchor('user-1', ANCHOR, 'v1', 'Karma Wangmo')).resolves.toBe('ANCHORED');
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', identityAnchor: null },
      data: expect.objectContaining({
        identityAnchor: ANCHOR,
        identityAnchorKeyVersion: 'v1',
        verifiedName: 'Karma Wangmo',
        identityAnchoredAt: expect.any(Date)
      })
    });
  });

  it('reports an already-anchored or missing account without changing it', async () => {
    const { repository } = repositoryWith(jest.fn(async () => ({ count: 0 })));

    await expect(repository.setIdentityAnchor('user-1', ANCHOR, 'v1', 'Karma Wangmo')).resolves.toBe('NOT_UNANCHORED');
  });

  it('maps the unique-index violation to ANCHOR_TAKEN', async () => {
    const violation = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`identityAnchor`)',
      {
        code: 'P2002',
        clientVersion: 'test'
      }
    );
    const { repository } = repositoryWith(jest.fn().mockRejectedValue(violation));

    await expect(repository.setIdentityAnchor('user-2', ANCHOR, 'v1', 'Karma Wangmo')).resolves.toBe('ANCHOR_TAKEN');
  });

  it('logs only the error code on any other failure, never the anchor', async () => {
    const failure = Object.assign(new Error(`invalid input syntax, parameter $1 = '${ANCHOR}'`), { code: '22P02' });
    const { repository, logger } = repositoryWith(jest.fn().mockRejectedValue(failure));

    const error = await repository.setIdentityAnchor('user-1', ANCHOR, 'v1', 'Karma Wangmo').catch((e) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(error.message).not.toContain(ANCHOR);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(ANCHOR);
    expect(logger.error).toHaveBeenCalledWith('Error in setIdentityAnchor: 22P02');
  });

  it('moves an anchor to a new key only while the account still holds the old anchor', async () => {
    const NEW_ANCHOR = 'b'.repeat(64);
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const { repository } = repositoryWith(updateMany);

    await expect(repository.moveIdentityAnchorToKey('user-1', ANCHOR, NEW_ANCHOR, 'v2')).resolves.toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', identityAnchor: ANCHOR },
      data: expect.objectContaining({ identityAnchor: NEW_ANCHOR, identityAnchorKeyVersion: 'v2' })
    });

    updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(repository.moveIdentityAnchorToKey('user-1', ANCHOR, NEW_ANCHOR, 'v2')).resolves.toBe(false);
  });

  it('reports a confirmed identity from identityAnchoredAt, without reading the anchor', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ identityAnchoredAt: new Date() })
      .mockResolvedValueOnce({ identityAnchoredAt: null })
      .mockResolvedValueOnce(null);
    const repository = new UserRepository({ user: { findUnique } } as never, {} as never);

    await expect(repository.hasConfirmedIdentity('user-1')).resolves.toBe(true);
    await expect(repository.hasConfirmedIdentity('user-2')).resolves.toBe(false);
    await expect(repository.hasConfirmedIdentity('missing')).resolves.toBe(false);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'user-1' }, select: { identityAnchoredAt: true } });
  });
});
