/**
 * "Confirm your identity" scans against a real, migrated PostgreSQL database.
 *
 * Skipped unless IDENTITY_CONFIRMATION_TEST_DB_URL is set. It deletes the rows it creates only, but point
 * it at a throwaway database anyway, e.g.:
 *   docker run -d --rm --name ic-db --memory 256m -e POSTGRES_PASSWORD=check -e POSTGRES_DB=platform \
 *     -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DATABASE_URL=postgresql://postgres:check@127.0.0.1:55432/platform \
 *     POOL_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy --schema libs/prisma-service/prisma/schema.prisma
 *   IDENTITY_CONFIRMATION_TEST_DB_URL=$DATABASE_URL npx jest --runInBand identity-confirmation.db
 */
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '@credebl/prisma-service';
import { PrismaIdentityConfirmationStore } from '../identity-confirmation.repository';
import { ConfirmationStatus, LIVE_STATUSES } from '../identity-confirmation.types';

const url = process.env.IDENTITY_CONFIRMATION_TEST_DB_URL;

(url ? describe : describe.skip)('identity confirmation scans — PostgreSQL', () => {
  let prisma: PrismaClient;
  let store: PrismaIdentityConfirmationStore;
  const ids = { karma: randomUUID(), pema: randomUUID(), verifierOrg: randomUUID(), otherOrg: randomUUID() };
  const thread = (): string => `thread-${randomUUID()}`;
  /** A response_code hash: 64 hex characters, unique per request. */
  const codeHash = (): string => randomUUID().replace(/-/g, '').repeat(2);
  const inFiveMinutes = (): Date => new Date(Date.now() + 300_000);
  /** Requests are ordered by creation time to the millisecond, so tests that need an order wait for the next one. */
  const nextMillisecond = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2));

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    store = new PrismaIdentityConfirmationStore(prisma as unknown as PrismaService);
    await prisma.user.createMany({
      data: [
        { id: ids.karma, email: `karma-${ids.karma}@ndi.bt` },
        { id: ids.pema, email: `pema-${ids.pema}@ndi.bt` }
      ]
    });
    await prisma.organisation.createMany({
      data: [ids.verifierOrg, ids.otherOrg].map((id) => ({
        id,
        name: `org-${id}`,
        createdBy: ids.karma,
        lastChangedBy: ids.karma
      }))
    });
  });

  afterAll(async () => {
    await prisma.presentations.deleteMany({ where: { orgId: { in: [ids.verifierOrg, ids.otherOrg] } } });
    await prisma.org_agents.deleteMany({ where: { orgId: { in: [ids.verifierOrg, ids.otherOrg] } } });
    await prisma.organisation.deleteMany({ where: { id: { in: [ids.verifierOrg, ids.otherOrg] } } });
    await prisma.user.deleteMany({ where: { id: { in: [ids.karma, ids.pema] } } });
    await prisma?.$disconnect();
  });

  it('records a scan, finds it only for its own account, and counts recent starts', async () => {
    const since = new Date(Date.now() - 1000);
    const scan = await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });

    expect(scan.status).toBe(ConfirmationStatus.WAITING);
    expect(await store.find(scan.id, ids.karma)).toEqual(scan);
    expect(await store.find(scan.id, ids.pema)).toBeNull();
    expect(await store.countStartedSince(ids.karma, since)).toBeGreaterThanOrEqual(1);
    expect(await store.countStartedSince(ids.pema, since)).toBe(0);
  });

  it("reads the verifier's public DID from its agent record, and null for an organisation without one", async () => {
    await prisma.org_agents.create({
      data: {
        orgId: ids.verifierOrg,
        orgDid: ' did:ethr:sepolia:0xstudio ',
        createdBy: ids.karma,
        lastChangedBy: ids.karma
      }
    });

    expect(await store.verifierPublicDid(ids.verifierOrg)).toBe('did:ethr:sepolia:0xstudio');
    expect(await store.verifierPublicDid(ids.otherOrg)).toBeNull();
  });

  it('a new scan cancels only the same account’s live ones', async () => {
    const old = await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    const other = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    await nextMillisecond();
    const fresh = await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    await store.cancelEarlierLive(fresh, LIVE_STATUSES, new Date());

    expect((await store.find(old.id, ids.karma))?.status).toBe(ConfirmationStatus.CANCELLED);
    expect((await store.find(fresh.id, ids.karma))?.status).toBe(ConfirmationStatus.WAITING);
    expect((await store.find(other.id, ids.pema))?.status).toBe(ConfirmationStatus.WAITING);
  });

  it('a newer scan never cancels itself or one started after it (double click)', async () => {
    const first = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    await nextMillisecond();
    const second = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    await store.cancelEarlierLive(second, LIVE_STATUSES, new Date());
    await store.cancelEarlierLive(first, LIVE_STATUSES, new Date());

    expect((await store.find(first.id, ids.pema))?.status).toBe(ConfirmationStatus.CANCELLED);
    expect((await store.find(second.id, ids.pema))?.status).toBe(ConfirmationStatus.WAITING);
    expect((await store.find(second.id, ids.pema))?.sessionId).toBe('session-1');
  });

  it('two scans in the same millisecond, microseconds apart: exactly one stays live', async () => {
    // Before createDateTime was TIMESTAMPTZ(3), the database kept the microseconds a JavaScript Date drops,
    // so neither scan was "earlier" than the other and both stayed live.
    const insert = async (at: string): Promise<string> => {
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO "identity_confirmation_requests"
          ("id", "createDateTime", "userId", "sessionId", "threadId", "responseCodeHash", "expiresAt")
        VALUES (${id}::uuid, ${at}::timestamptz, ${ids.pema}::uuid, 'session-1', ${thread()}, ${codeHash()},
          now() + interval '5 minutes')`;
      return id;
    };
    const scans = [await insert('2026-01-01 00:00:00.123100+00'), await insert('2026-01-01 00:00:00.123200+00')];

    for (const id of scans) {
      await store.cancelEarlierLive(await store.find(id, ids.pema), LIVE_STATUSES, new Date());
    }

    const statuses = await Promise.all(scans.map(async (id) => (await store.find(id, ids.pema))?.status));
    expect(statuses.sort()).toEqual([ConfirmationStatus.CANCELLED, ConfirmationStatus.WAITING]);
  });

  it('two polls finishing the same scan at once: exactly one wins, and a final scan never changes', async () => {
    const scan = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    const results = await Promise.all([
      store.finish(scan.id, LIVE_STATUSES, ConfirmationStatus.CONFIRMED, new Date()),
      store.finish(scan.id, LIVE_STATUSES, ConfirmationStatus.TIMED_OUT, new Date())
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.finish(scan.id, LIVE_STATUSES, ConfirmationStatus.DECLINED, new Date())).toBe(false);
    const row = await prisma.identity_confirmation_requests.findUnique({ where: { id: scan.id } });
    expect([ConfirmationStatus.CONFIRMED, ConfirmationStatus.TIMED_OUT]).toContain(row?.status);
    expect(row?.completedAt).toBeInstanceOf(Date);
  });

  it('the table refuses an unknown status and a reused thread', async () => {
    const threadId = thread();
    await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId,
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });

    await expect(
      prisma.identity_confirmation_requests.create({
        data: {
          userId: ids.karma,
          sessionId: 'session-1',
          threadId: thread(),
          responseCodeHash: codeHash(),
          expiresAt: inFiveMinutes(),
          status: 'APPROVED'
        }
      })
    ).rejects.toThrow();
    await expect(
      store.create({
        userId: ids.pema,
        sessionId: 'session-1',
        threadId,
        responseCodeHash: codeHash(),
        expiresAt: inFiveMinutes()
      })
    ).rejects.toThrow();
  });

  it('finds a request by its response_code hash for its own account only; the hash is unique', async () => {
    const hash = codeHash();
    const request = await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: hash,
      expiresAt: inFiveMinutes()
    });

    expect((await store.findByResponseCode(hash, ids.karma))?.id).toBe(request.id);
    expect(await store.findByResponseCode(hash, ids.pema)).toBeNull();
    await expect(
      store.create({
        userId: ids.pema,
        sessionId: 'session-1',
        threadId: thread(),
        responseCodeHash: hash,
        expiresAt: inFiveMinutes()
      })
    ).rejects.toThrow();
  });

  it('marks a request CHECKING with its proof record, and finds the latest request of a session', async () => {
    const request = await store.create({
      userId: ids.karma,
      sessionId: 'session-latest',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });
    await store.markChecking(request.id, 'record-1');

    expect(await store.find(request.id, ids.karma)).toMatchObject({
      status: ConfirmationStatus.CHECKING,
      proofRecordId: 'record-1'
    });
    expect((await store.findLatest(ids.karma, 'session-latest'))?.id).toBe(request.id);
    expect(await store.findLatest(ids.karma, 'session-none')).toBeNull();

    await store.finish(request.id, LIVE_STATUSES, ConfirmationStatus.CANCELLED, new Date());
    await store.markChecking(request.id, 'record-2');
    expect((await store.find(request.id, ids.karma))?.status).toBe(ConfirmationStatus.CANCELLED);
  });

  it('reads whether an account is confirmed, and its verified name, from user_identity_anchor', async () => {
    expect(await store.loadAccount(ids.pema)).toMatchObject({
      id: ids.pema,
      identityAnchoredAt: null,
      verifiedName: null
    });

    await prisma.user_identity_anchor.create({
      data: { userId: ids.pema, anchor: Buffer.alloc(32, 7), keyVersion: 'test-key', verifiedName: 'Pema Choden' }
    });
    expect(await store.loadAccount(ids.pema)).toMatchObject({
      identityAnchoredAt: expect.any(Date),
      verifiedName: 'Pema Choden'
    });
    expect(await store.loadAccount(randomUUID())).toBeNull();
    await prisma.user_identity_anchor.delete({ where: { userId: ids.pema } });
  });

  it('reads the root account from the isRootAccount flag, and null while none is marked', async () => {
    // This file does not empty the user table, and only one account may be marked.
    const existing = await prisma.user.findFirst({ where: { isRootAccount: true }, select: { id: true } });
    if (existing) {
      expect(await store.rootAccountId()).toBe(existing.id);
      return;
    }
    expect(await store.rootAccountId()).toBeNull();
    await prisma.user.update({ where: { id: ids.karma }, data: { isRootAccount: true } });
    try {
      expect(await store.rootAccountId()).toBe(ids.karma);
    } finally {
      await prisma.user.update({ where: { id: ids.karma }, data: { isRootAccount: false } });
    }
  });

  it('deleting an account deletes its scans', async () => {
    const gone = randomUUID();
    await prisma.user.create({ data: { id: gone, email: `gone-${gone}@ndi.bt` } });
    const scan = await store.create({
      userId: gone,
      sessionId: 'session-1',
      threadId: thread(),
      responseCodeHash: codeHash(),
      expiresAt: inFiveMinutes()
    });

    await prisma.user.delete({ where: { id: gone } });
    expect(await prisma.identity_confirmation_requests.count({ where: { id: scan.id } })).toBe(0);
  });
});
