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

/**
 * A transaction client with just what anchorIdentity and append() use. append() runs for real, so its entry
 * checks (no link, no forbidden detail key) apply; the audit_event INSERT is captured instead of executed.
 */
const fakeAnchorTransaction = (
  holders: { userId: string; keyVersion: string }[] = [],
  existing: { keyVersion: string } | null = null
): {
  prisma: never;
  auditInserts: unknown[][];
  calls: string[];
} => {
  const auditInserts: unknown[][] = [];
  const calls: string[] = [];
  const tx = {
    // Both are advisory locks; the lock's key is a parameter, so tell them apart by it.
    $executeRaw: jest.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values.some((v) => 'string' === typeof v && v.startsWith('audit:')) ? 'audit lock' : 'anchor lock');
      return 1;
    }),
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('INSERT INTO "audit_event"')) {
        calls.push('audit insert');
        auditInserts.push(values);
        return [{}];
      }
      return [];
    }),
    user: { findUnique: jest.fn(async ({ where }) => ('missing' === where.id ? null : { id: where.id })) },
    // eslint-disable-next-line camelcase -- the Prisma model name
    user_identity_anchor: {
      findMany: jest.fn(async () => holders),
      findUnique: jest.fn(async () => existing),
      create: jest.fn(async () => {
        calls.push('anchor insert');
        return {};
      })
    }
  };
  const prisma = { $transaction: jest.fn(async (work: (t: typeof tx) => unknown) => work(tx)) } as never;
  return { prisma, auditInserts, calls };
};

describe('UserRepository — "identity confirmed" audit record', () => {
  const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() } as never;
  const NAME = 'Karma Wangmo';
  const USER = randomUUID();
  const OTHER = randomUUID();

  it('a new anchor writes one IDENTITY_ANCHORED record on the account, after the anchor, in its transaction', async () => {
    const { prisma, auditInserts, calls } = fakeAnchorTransaction();

    expect(await new UserRepository(prisma, logger).anchorIdentity(USER, [A_V1], A_V1, NAME)).toEqual({
      outcome: 'ANCHORED'
    });

    expect(calls).toEqual(['anchor lock', 'anchor insert', 'audit lock', 'audit insert']);
    expect(auditInserts).toHaveLength(1);
    // INSERT values: id, principalType, principalId, seq, prevHash, rowHash, hashVersion, actorType, actorId,
    // action, subjectType, subjectId, detail, occurredAt.
    const [[, principalType, principalId, , , , , actorType, actorId, action, subjectType, subjectId, detail]] =
      auditInserts;
    expect({ principalType, principalId, actorType, actorId, action, subjectType, subjectId }).toEqual({
      principalType: 'USER',
      principalId: USER,
      actorType: 'USER',
      actorId: USER,
      action: 'IDENTITY_ANCHORED',
      subjectType: 'user',
      subjectId: USER
    });
    // The key version only: never the CID (which never reaches this layer), the anchor or the verified name.
    expect(JSON.parse(detail as string)).toEqual({ keyVersion: 'v1' });
    const written = auditInserts[0].map(String).join(' ');
    expect(written).not.toContain(A_V1.anchor);
    expect(written).not.toContain(NAME);
  });

  it('a repeat confirmation, a refusal or a missing account writes no record', async () => {
    const cases = [
      fakeAnchorTransaction([{ userId: USER, keyVersion: 'v1' }]), // ALREADY_ANCHORED
      fakeAnchorTransaction([{ userId: OTHER, keyVersion: 'v1' }]), // IN_USE
      fakeAnchorTransaction([], { keyVersion: 'v1' }) // ANCHORED_TO_ANOTHER
    ];
    const outcomes = [];
    for (const { prisma } of cases) {
      outcomes.push((await new UserRepository(prisma, logger).anchorIdentity(USER, [A_V1], A_V1, NAME)).outcome);
    }
    const missing = fakeAnchorTransaction();
    outcomes.push(
      (await new UserRepository(missing.prisma, logger).anchorIdentity('missing', [A_V1], A_V1, NAME)).outcome
    );

    expect(outcomes).toEqual(['ALREADY_ANCHORED', 'IN_USE', 'ANCHORED_TO_ANOTHER', 'ACCOUNT_NOT_FOUND']);
    expect([...cases, missing].flatMap((c) => c.auditInserts)).toHaveLength(0);
  });

  it('if the record cannot be written, the anchoring fails (and its transaction rolls back)', async () => {
    const { prisma } = fakeAnchorTransaction();
    const tx = { $executeRaw: jest.fn(), $queryRaw: jest.fn() };
    // The audit INSERT fails: anchorIdentity must not report ANCHORED.
    (prisma as unknown as { $transaction: jest.Mock }).$transaction.mockImplementationOnce(async (work) =>
      work({
        ...tx,
        $executeRaw: jest.fn(async () => 1),
        $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
          if (strings.join('?').includes('INSERT INTO "audit_event"')) {
            throw Object.assign(new Error('audit_event is add-only'), { code: 'P2010' });
          }
          return [];
        }),
        user: { findUnique: jest.fn(async () => ({ id: USER })) },
        // eslint-disable-next-line camelcase -- the Prisma model name
        user_identity_anchor: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => null),
          create: jest.fn()
        }
      })
    );

    await expect(new UserRepository(prisma, logger).anchorIdentity(USER, [A_V1], A_V1, NAME)).rejects.toBeInstanceOf(
      InternalServerErrorException
    );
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

  it('writes one IDENTITY_ANCHORED record per anchoring, holding the key version only', async () => {
    // A fresh account: audit records are add-only and can't be cleaned up between tests.
    const fresh = randomUUID();
    const other = randomUUID();
    await prisma.user.createMany({ data: [fresh, other].map((id) => ({ id, email: `${id}@ndi.bt` })) });
    const C_V1 = { anchor: hex('d'), keyVersion: 'v1' };
    const C_V2 = { anchor: hex('e'), keyVersion: 'v2' };
    const records = (userId: string): Promise<{ action: string; actorId: string; detail: unknown }[]> =>
      prisma.$queryRaw`SELECT "action", "actorId"::text AS "actorId", "detail" FROM "audit_event"
        WHERE "principalType" = 'USER' AND "principalId" = ${userId}::uuid ORDER BY "seq"`;
    try {
      expect(await repository.anchorIdentity(fresh, [C_V1], C_V1, 'Karma Wangmo')).toEqual({ outcome: 'ANCHORED' });
      // A repeat confirmation, a refusal for another account, and moving to a new key write nothing more.
      await repository.anchorIdentity(fresh, [C_V1], C_V1, 'Karma Wangmo');
      await repository.anchorIdentity(other, [C_V1], C_V1, 'Karma Wangmo');
      expect(await repository.moveIdentityAnchorToKey(fresh, C_V1, C_V2)).toBe(true);

      const rows = await records(fresh);
      expect(rows).toEqual([{ action: 'IDENTITY_ANCHORED', actorId: fresh, detail: { keyVersion: 'v1' } }]);
      expect(JSON.stringify(rows)).not.toContain(C_V1.anchor);
      expect(JSON.stringify(rows)).not.toContain('Karma Wangmo');
      expect(await records(other)).toEqual([]);
    } finally {
      await prisma.user_identity_anchor.deleteMany({ where: { userId: { in: [fresh, other] } } });
      await prisma.user.deleteMany({ where: { id: { in: [fresh, other] } } });
    }
  });

  it('two accounts confirming the same citizen at once: one anchor, and one record, for the winner only', async () => {
    const racers = [randomUUID(), randomUUID(), randomUUID()];
    await prisma.user.createMany({ data: racers.map((id) => ({ id, email: `${id}@ndi.bt` })) });
    const D_V1 = { anchor: hex('f'), keyVersion: 'v1' };
    try {
      const results = await Promise.all(racers.map((id) => repository.anchorIdentity(id, [D_V1], D_V1, 'Pema')));
      const winner = racers[results.findIndex((r) => 'ANCHORED' === r.outcome)];

      const [{ count }] = await prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS "count" FROM "audit_event"
        WHERE "action" = 'IDENTITY_ANCHORED' AND "principalId" IN (${racers[0]}::uuid, ${racers[1]}::uuid, ${racers[2]}::uuid)`;
      expect(count).toBe(1);
      const [{ principalId }] = await prisma.$queryRaw<{ principalId: string }[]>`
        SELECT "principalId"::text AS "principalId" FROM "audit_event"
        WHERE "action" = 'IDENTITY_ANCHORED' AND "principalId" IN (${racers[0]}::uuid, ${racers[1]}::uuid, ${racers[2]}::uuid)`;
      expect(principalId).toBe(winner);
    } finally {
      await prisma.user_identity_anchor.deleteMany({ where: { userId: { in: racers } } });
      await prisma.user.deleteMany({ where: { id: { in: racers } } });
    }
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
