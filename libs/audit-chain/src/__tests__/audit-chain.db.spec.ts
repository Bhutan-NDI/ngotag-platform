/**
 * The audit chain against a real, migrated PostgreSQL database.
 *
 * Skipped unless AUDIT_CHAIN_TEST_DB_URL is set. Every test uses its own principal, because the table is add-only and
 * cannot be cleaned. Point it only at a throwaway database.
 *
 * The tamper tests need a connection that can disable the triggers, so they are skipped unless
 * AUDIT_CHAIN_TEST_OWNER_DB_URL is also set. With one role that owns the table, set both to the same URL:
 *   docker run -d --rm --name audit-db -e POSTGRES_PASSWORD=check -e POSTGRES_DB=platform \
 *     -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DATABASE_URL=postgresql://postgres:check@127.0.0.1:55432/platform \
 *     POOL_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy --schema libs/prisma-service/prisma/schema.prisma
 *   AUDIT_CHAIN_TEST_DB_URL=$DATABASE_URL AUDIT_CHAIN_TEST_OWNER_DB_URL=$DATABASE_URL npx jest --runInBand libs/audit-chain
 *
 * With the locked-down setup (a NOLOGIN role owns audit_event and the app has SELECT and INSERT only), point
 * AUDIT_CHAIN_TEST_DB_URL at the app role and AUDIT_CHAIN_TEST_OWNER_DB_URL at a role that can disable the triggers,
 * such as a superuser. The UPDATE, DELETE and TRUNCATE refusals then fail with "permission denied" before the trigger
 * runs, and the tests accept either error.
 */
import { AuditEntry } from '../audit-chain.types';
import { GENESIS_HASH } from '../canonical';
import { PrismaClient } from '@prisma/client';
import { append, verifyChain } from '../audit-chain';
import { randomUUID } from 'crypto';

const url = process.env.AUDIT_CHAIN_TEST_DB_URL;
const ownerUrl = process.env.AUDIT_CHAIN_TEST_OWNER_DB_URL;
const tamperIt = ownerUrl ? it : it.skip;

(url ? describe : describe.skip)('audit chain — PostgreSQL', () => {
  let prisma: PrismaClient;
  let owner: PrismaClient;
  const actorId = randomUUID();

  const entry = (principalId: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({
    principalType: 'ORGANISATION',
    principalId,
    actorType: 'USER',
    actorId,
    action: 'INVITATION_SENT',
    subjectType: 'organisation_invitation',
    subjectId: randomUUID(),
    detail: { kind: 'ORGANISATION', purpose: 'ACCREDITATION', nested: { b: 2, a: [1, 'x', null, true] } },
    ...extra
  });

  const appendIn = (principalId: string, extra: Partial<AuditEntry> = {}): Promise<unknown> =>
    prisma.$transaction((tx) => append(tx, entry(principalId, extra)));

  const seed = async (principalId: string, count: number): Promise<void> => {
    for (let i = 0; i < count; i += 1) {
      await appendIn(principalId);
    }
  };

  const withoutTrigger = async (work: () => Promise<void>): Promise<void> => {
    await owner.$executeRawUnsafe('ALTER TABLE "audit_event" DISABLE TRIGGER "audit_event_no_update_delete"');
    try {
      await work();
    } finally {
      await owner.$executeRawUnsafe('ALTER TABLE "audit_event" ENABLE TRIGGER "audit_event_no_update_delete"');
    }
  };

  const rows = async (principalId: string): Promise<{ seq: bigint; prevHash: string; rowHash: string }[]> =>
    prisma.$queryRaw`SELECT "seq", "prevHash", "rowHash" FROM "audit_event"
      WHERE "principalId" = ${principalId}::uuid ORDER BY "seq" ASC`;

  beforeAll(() => {
    prisma = new PrismaClient({
      datasources: { db: { url: `${url}${url.includes('?') ? '&' : '?'}connection_limit=30` } }
    });
    owner = ownerUrl ? new PrismaClient({ datasources: { db: { url: ownerUrl } } }) : prisma;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    if (owner !== prisma) {
      await owner.$disconnect();
    }
  });

  it('chains rows from a fixed genesis, and the chain verifies', async () => {
    const principal = randomUUID();
    await seed(principal, 3);
    const found = await rows(principal);

    expect(found.map((row) => Number(row.seq))).toEqual([1, 2, 3]);
    expect(found[0].prevHash).toBe(GENESIS_HASH);
    expect(found[1].prevHash).toBe(found[0].rowHash);
    expect(found[2].prevHash).toBe(found[1].rowHash);
    expect(await verifyChain(prisma, 'ORGANISATION', principal)).toEqual({
      ok: true,
      rows: 3,
      headHash: found[2].rowHash
    });
  });

  it('verifies an empty chain', async () => {
    expect(await verifyChain(prisma, 'ORGANISATION', randomUUID())).toEqual({ ok: true, rows: 0, headHash: null });
  });

  it('keeps concurrent appends to one chain in order with no gaps', async () => {
    const principal = randomUUID();
    await Promise.all(Array.from({ length: 50 }, () => appendIn(principal)));

    const found = await rows(principal);
    expect(found.map((row) => Number(row.seq))).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: 50 });
  });

  it('keeps chains of different principals independent while they write at once', async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    await Promise.all(Array.from({ length: 20 }, (_, i) => appendIn(0 === i % 2 ? one : two)));

    expect(await verifyChain(prisma, 'ORGANISATION', one)).toMatchObject({ ok: true, rows: 10 });
    expect(await verifyChain(prisma, 'ORGANISATION', two)).toMatchObject({ ok: true, rows: 10 });
  });

  it('keeps a user chain apart from an organisation chain with the same id', async () => {
    const principal = randomUUID();
    await appendIn(principal);
    await prisma.$transaction((tx) => append(tx, entry(principal, { principalType: 'USER' })));

    expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: 1 });
    expect(await verifyChain(prisma, 'USER', principal)).toMatchObject({ ok: true, rows: 1 });
  });

  it('writes the record and the change together, or neither', async () => {
    const principal = randomUUID();
    await expect(
      prisma.$transaction(async (tx) => {
        await append(tx, entry(principal));
        throw new Error('the change failed');
      })
    ).rejects.toThrow('the change failed');

    expect(await rows(principal)).toHaveLength(0);
    await appendIn(principal);
    expect((await rows(principal)).map((row) => Number(row.seq))).toEqual([1]);
  });

  it('refuses the root client, which would release the lock at once', async () => {
    await expect(append(prisma as never, entry(randomUUID()))).rejects.toThrow('transaction client');
  });

  it('accepts a SYSTEM entry that has no actor', async () => {
    const principal = randomUUID();
    await prisma.$transaction((tx) => append(tx, entry(principal, { actorType: 'SYSTEM', actorId: null })));
    expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: 1 });
  });

  it('keeps the exact time to the millisecond through the database', async () => {
    const principal = randomUUID();
    await appendIn(principal, { occurredAt: new Date('2026-12-02T05:30:00.123Z') });
    expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: 1 });
  });

  describe('add-only', () => {
    it.each([
      ['UPDATE', 'UPDATE "audit_event" SET "action" = \'CHANGED\' WHERE "principalId" = $1::uuid'],
      ['DELETE', 'DELETE FROM "audit_event" WHERE "principalId" = $1::uuid'],
      ['TRUNCATE', 'TRUNCATE "audit_event"']
    ])('refuses %s, and the rows stay', async (_name, sql) => {
      const principal = randomUUID();
      await seed(principal, 2);

      await expect(prisma.$executeRawUnsafe(sql, principal)).rejects.toThrow(/add-only|permission denied/);
      expect(await rows(principal)).toHaveLength(2);
      expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: 2 });
    });

    it('does not remove or block on rows when a user or organisation is deleted (no foreign keys)', async () => {
      const principal = randomUUID();
      await seed(principal, 1);
      const references = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_constraint
        WHERE contype = 'f' AND (conrelid = 'audit_event'::regclass OR confrelid = 'audit_event'::regclass)`;
      expect(references[0].n).toBe(0);
    });
  });

  describe('tampering is detected', () => {
    tamperIt('an edited row', async () => {
      const principal = randomUUID();
      await seed(principal, 5);
      await withoutTrigger(async () => {
        await owner.$executeRaw`UPDATE "audit_event" SET "action" = 'FORGED_ACTION' WHERE "principalId" = ${principal}::uuid AND "seq" = 3`;
      });
      expect(await verifyChain(prisma, 'ORGANISATION', principal)).toEqual({
        ok: false,
        seq: BigInt(3),
        reason: 'ROW_HASH_MISMATCH'
      });
    });

    tamperIt('an edited detail, even when only a nested value changes', async () => {
      const principal = randomUUID();
      await seed(principal, 3);
      await withoutTrigger(async () => {
        await owner.$executeRaw`UPDATE "audit_event" SET "detail" = jsonb_set("detail", '{nested,b}', '3') WHERE "principalId" = ${principal}::uuid AND "seq" = 2`;
      });
      expect(await verifyChain(prisma, 'ORGANISATION', principal)).toEqual({
        ok: false,
        seq: BigInt(2),
        reason: 'ROW_HASH_MISMATCH'
      });
    });

    tamperIt('a deleted row in the middle', async () => {
      const principal = randomUUID();
      await seed(principal, 5);
      await withoutTrigger(async () => {
        await owner.$executeRaw`DELETE FROM "audit_event" WHERE "principalId" = ${principal}::uuid AND "seq" = 2`;
      });
      expect(await verifyChain(prisma, 'ORGANISATION', principal)).toEqual({
        ok: false,
        seq: BigInt(2),
        reason: 'GAP'
      });
    });

    tamperIt('a relinked row', async () => {
      const principal = randomUUID();
      await seed(principal, 5);
      await withoutTrigger(async () => {
        await owner.$executeRaw`UPDATE "audit_event" SET "prevHash" = ${'f'.repeat(64)} WHERE "principalId" = ${principal}::uuid AND "seq" = 4`;
      });
      expect(await verifyChain(prisma, 'ORGANISATION', principal)).toEqual({
        ok: false,
        seq: BigInt(4),
        reason: 'PREV_HASH_MISMATCH'
      });
    });

    tamperIt('a deleted last row is not detected without an external checkpoint', async () => {
      const principal = randomUUID();
      await seed(principal, 3);
      await withoutTrigger(async () => {
        await owner.$executeRaw`DELETE FROM "audit_event" WHERE "principalId" = ${principal}::uuid AND "seq" = 3`;
      });
      expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: 2 });
    });
  });

  it('never forks the chain when a caller uses Serializable isolation', async () => {
    const principal = randomUUID();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        prisma.$transaction((tx) => append(tx, entry(principal)), { isolationLevel: 'Serializable' })
      )
    );
    const written = results.filter((result) => 'fulfilled' === result.status).length;

    expect(written).toBeGreaterThanOrEqual(1);
    expect(await verifyChain(prisma, 'ORGANISATION', principal)).toMatchObject({ ok: true, rows: written });
  });
});
