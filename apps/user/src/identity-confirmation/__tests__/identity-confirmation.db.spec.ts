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
  const inFiveMinutes = (): Date => new Date(Date.now() + 300_000);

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
      expiresAt: inFiveMinutes()
    });

    expect(scan.status).toBe(ConfirmationStatus.WAITING);
    expect(await store.find(scan.id, ids.karma)).toEqual(scan);
    expect(await store.find(scan.id, ids.pema)).toBeNull();
    expect(await store.countStartedSince(ids.karma, since)).toBeGreaterThanOrEqual(1);
    expect(await store.countStartedSince(ids.pema, since)).toBe(0);
  });

  it('a new scan cancels only the same account’s live ones', async () => {
    const old = await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId: thread(),
      expiresAt: inFiveMinutes()
    });
    const other = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
      expiresAt: inFiveMinutes()
    });
    const fresh = await store.create({
      userId: ids.karma,
      sessionId: 'session-1',
      threadId: thread(),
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
      expiresAt: inFiveMinutes()
    });
    const second = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
      expiresAt: inFiveMinutes()
    });
    await store.cancelEarlierLive(second, LIVE_STATUSES, new Date());
    await store.cancelEarlierLive(first, LIVE_STATUSES, new Date());

    expect((await store.find(first.id, ids.pema))?.status).toBe(ConfirmationStatus.CANCELLED);
    expect((await store.find(second.id, ids.pema))?.status).toBe(ConfirmationStatus.WAITING);
    expect((await store.find(second.id, ids.pema))?.sessionId).toBe('session-1');
  });

  it('two polls finishing the same scan at once: exactly one wins, and a final scan never changes', async () => {
    const scan = await store.create({
      userId: ids.pema,
      sessionId: 'session-1',
      threadId: thread(),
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
    await store.create({ userId: ids.karma, sessionId: 'session-1', threadId, expiresAt: inFiveMinutes() });

    await expect(
      prisma.identity_confirmation_requests.create({
        data: {
          userId: ids.karma,
          sessionId: 'session-1',
          threadId: thread(),
          expiresAt: inFiveMinutes(),
          status: 'APPROVED'
        }
      })
    ).rejects.toThrow();
    await expect(
      store.create({ userId: ids.pema, sessionId: 'session-1', threadId, expiresAt: inFiveMinutes() })
    ).rejects.toThrow();
  });

  it('reads the wallet answer only from the verification organisation record of the thread', async () => {
    const threadId = thread();
    await prisma.presentations.create({
      data: {
        threadId,
        state: 'done',
        isVerified: true,
        presentationId: 'record-1',
        orgId: ids.otherOrg,
        createdBy: ids.otherOrg,
        lastChangedBy: ids.otherOrg
      }
    });
    expect(await store.findWalletAnswer(threadId, ids.verifierOrg)).toBeNull();
    expect(await store.findWalletAnswer(threadId, ids.otherOrg)).toEqual({ state: 'done', presentationId: 'record-1' });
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

  it('deleting an account deletes its scans', async () => {
    const gone = randomUUID();
    await prisma.user.create({ data: { id: gone, email: `gone-${gone}@ndi.bt` } });
    const scan = await store.create({
      userId: gone,
      sessionId: 'session-1',
      threadId: thread(),
      expiresAt: inFiveMinutes()
    });

    await prisma.user.delete({ where: { id: gone } });
    expect(await prisma.identity_confirmation_requests.count({ where: { id: scan.id } })).toBe(0);
  });
});
