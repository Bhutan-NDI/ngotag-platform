/**
 * Flow 1 Part 2 — identity anchor persistence (ADR-001; separate table per the Tech Lead, 2 Dec).
 *
 * The unit tests pin the failure path: a database error is logged by code only, never with the anchor.
 * The PostgreSQL tests (skipped unless IDENTITY_ANCHOR_TEST_DB_URL is set) run the real transaction: the
 * check across every active key version and the insert behind one advisory lock, the unique index, and the
 * cascade on account deletion. Point them only at a throwaway database, e.g.:
 *   docker run -d --rm --name ia-db --memory 256m -e POSTGRES_PASSWORD=check -e POSTGRES_DB=platform \
 *     -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DATABASE_URL=postgresql://postgres:check@127.0.0.1:55432/platform \
 *     POOL_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy --schema libs/prisma-service/prisma/schema.prisma
 *   IDENTITY_ANCHOR_TEST_DB_URL=$DATABASE_URL npx jest --runInBand user.repository.identityAnchor
 */
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '@credebl/prisma-service';
import { UserRepository } from '../user.repository';

const hex = (byte: string): string => byte.repeat(64);
const A_V1 = { anchor: hex('a'), keyVersion: 'v1' };
const A_V2 = { anchor: hex('b'), keyVersion: 'v2' };
const B_V2 = { anchor: hex('c'), keyVersion: 'v2' };

describe('UserRepository — identity anchor failures', () => {
  it('logs only the error code on a database failure, never the anchor', async () => {
    const failure = Object.assign(new Error(`invalid input, parameter $1 = '${A_V1.anchor}'`), { code: '22P02' });
    const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    const repository = new UserRepository(
      { $transaction: jest.fn().mockRejectedValue(failure) } as never,
      logger as never
    );

    const error = await repository.anchorIdentity('user-1', [A_V1], A_V1, 'Karma Wangmo').catch((e) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(error.message).not.toContain(A_V1.anchor);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(A_V1.anchor);
    expect(logger.error).toHaveBeenCalledWith('Error in anchorIdentity: 22P02');
  });

  it('the move and the read fail the same way, logging only the code', async () => {
    const failure = Object.assign(new Error(`parameter $1 = '${A_V1.anchor}'`), { code: 'P1001' });
    const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    const repository = new UserRepository(
      {
        $transaction: jest.fn().mockRejectedValue(failure),
        // eslint-disable-next-line camelcase -- the Prisma model name
        user_identity_anchor: { findUnique: jest.fn().mockRejectedValue(failure) }
      } as never,
      logger as never
    );

    await expect(repository.moveIdentityAnchorToKey('user-1', A_V1, A_V2)).rejects.toBeInstanceOf(
      InternalServerErrorException
    );
    await expect(repository.findConfirmedIdentity('user-1')).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(logger.error.mock.calls).toEqual([
      ['Error in moveIdentityAnchorToKey: P1001'],
      ['Error in findConfirmedIdentity: P1001']
    ]);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(A_V1.anchor);
  });
});

const url = process.env.IDENTITY_ANCHOR_TEST_DB_URL;

(url ? describe : describe.skip)('UserRepository — identity anchor on PostgreSQL', () => {
  let prisma: PrismaClient;
  let repository: UserRepository;
  const ids = { karma: randomUUID(), pema: randomUUID(), dorji: randomUUID() };
  const allIds = Object.values(ids);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    repository = new UserRepository(prisma as unknown as PrismaService, { error: jest.fn() } as unknown as Logger);
    await prisma.user.createMany({ data: allIds.map((id) => ({ id, email: `${id}@ndi.bt` })) });
  });

  afterEach(async () => {
    await prisma.user_identity_anchor.deleteMany({ where: { userId: { in: allIds } } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: allIds } } });
    await prisma?.$disconnect();
  });

  it('anchors once, as 32 bytes, and reports the same citizen again as already anchored', async () => {
    expect(await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo')).toEqual({ outcome: 'ANCHORED' });

    const row = await prisma.user_identity_anchor.findUnique({ where: { userId: ids.karma } });
    expect(Buffer.from(row.anchor).toString('hex')).toBe(A_V1.anchor);
    expect(row).toMatchObject({ keyVersion: 'v1', verifiedName: 'Karma Wangmo' });
    expect(await repository.findConfirmedIdentity(ids.karma)).toMatchObject({
      keyVersion: 'v1',
      verifiedName: 'Karma Wangmo'
    });

    expect(await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo')).toEqual({
      outcome: 'ALREADY_ANCHORED',
      keyVersion: 'v1'
    });
  });

  it('refuses a second account for the same citizen, also across key versions', async () => {
    await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo');

    // After a rotation the same citizen is A_V2 (current) and A_V1 (previous): still found.
    expect(await repository.anchorIdentity(ids.pema, [A_V2, A_V1], A_V2, 'Karma Wangmo')).toEqual({
      outcome: 'IN_USE',
      holderIds: [ids.karma]
    });
    expect(await prisma.user_identity_anchor.count({ where: { userId: ids.pema } })).toBe(0);
  });

  it('never re-points an account: a different citizen, or an anchor under a retired key', async () => {
    await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo');

    expect(await repository.anchorIdentity(ids.karma, [B_V2], B_V2, 'Someone Else')).toEqual({
      outcome: 'ANCHORED_TO_ANOTHER',
      keyVersion: 'v1'
    });
    expect(await repository.anchorIdentity(randomUUID(), [A_V1], A_V1, 'Nobody')).toEqual({
      outcome: 'ACCOUNT_NOT_FOUND'
    });
  });

  it('two accounts confirming the same citizen at once: exactly one is anchored (the lock)', async () => {
    const results = await Promise.all(
      [ids.karma, ids.pema, ids.dorji].map((id) => repository.anchorIdentity(id, [A_V2, A_V1], A_V2, 'Karma Wangmo'))
    );

    expect(results.filter((r) => 'ANCHORED' === r.outcome)).toHaveLength(1);
    expect(results.filter((r) => 'IN_USE' === r.outcome)).toHaveLength(2);
    expect(await prisma.user_identity_anchor.count({ where: { userId: { in: allIds } } })).toBe(1);
  });

  it('the same account confirming twice at once: anchored once, then already anchored', async () => {
    const results = await Promise.all([
      repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo'),
      repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo')
    ]);

    expect(results.map((r) => r.outcome).sort()).toEqual(['ALREADY_ANCHORED', 'ANCHORED']);
  });

  it('moves an anchor to the current key only while the account still holds the old one', async () => {
    await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo');

    expect(await repository.moveIdentityAnchorToKey(ids.karma, A_V1, A_V2)).toBe(true);
    expect(await repository.moveIdentityAnchorToKey(ids.karma, A_V1, A_V2)).toBe(false);
    expect((await repository.findConfirmedIdentity(ids.karma))?.keyVersion).toBe('v2');
  });

  it('the table refuses a second account under the same key and anchor, and a malformed anchor', async () => {
    await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo');
    const write = (userId: string, anchor: Buffer): Promise<unknown> =>
      prisma.user_identity_anchor.create({ data: { userId, anchor, keyVersion: 'v1', verifiedName: 'X' } });

    await expect(write(ids.pema, Buffer.from(A_V1.anchor, 'hex'))).rejects.toThrow();
    await expect(write(ids.dorji, Buffer.alloc(16))).rejects.toThrow();
  });

  it('deleting an account deletes its anchor', async () => {
    const gone = randomUUID();
    await prisma.user.create({ data: { id: gone, email: `${gone}@ndi.bt` } });
    await repository.anchorIdentity(gone, [B_V2], B_V2, 'Gone');

    await prisma.user.delete({ where: { id: gone } });
    expect(await prisma.user_identity_anchor.count({ where: { userId: gone } })).toBe(0);
  });

  it('reports a confirmed identity from the anchor record, without reading the anchor', async () => {
    await repository.anchorIdentity(ids.karma, [A_V1], A_V1, 'Karma Wangmo');

    expect(await repository.hasConfirmedIdentity(ids.karma)).toBe(true);
    expect(await repository.hasConfirmedIdentity(ids.pema)).toBe(false);
    expect(await repository.hasConfirmedIdentity(randomUUID())).toBe(false);
  });
});
