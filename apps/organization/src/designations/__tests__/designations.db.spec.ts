/**
 * The designation register's database rules, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database, e.g.:
 *   docker run -d --rm --name d-db --memory 256m -e POSTGRES_PASSWORD=check -e POSTGRES_DB=platform \
 *     -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DATABASE_URL=postgresql://postgres:check@127.0.0.1:55432/platform \
 *     POOL_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy --schema libs/prisma-service/prisma/schema.prisma
 *   DESIGNATIONS_TEST_DB_URL=$DATABASE_URL npx jest --runInBand designations.db
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

(url ? describe : describe.skip)('designation register — PostgreSQL', () => {
  let prisma: PrismaClient;
  const ids = { proposer: randomUUID(), approver: randomUUID(), officer: randomUUID(), authority: randomUUID() };
  const DID = 'did:ethr:0x1234';
  const OFFICIAL = 'official@agency.bt';
  const NAME = 'Karma Wangmo';

  const client = (): PrismaClient => new PrismaClient({ datasources: { db: { url } } });

  const addPair = (
    designationId: string,
    entityType: string,
    credentialType: string,
    designationStatus = 'PENDING'
  ): Promise<unknown> =>
    prisma.foundational_designation_scopes.create({
      data: { designationId, designationStatus, createdBy: ids.proposer, entityType, credentialType }
    });

  const approval = (): Record<string, unknown> => ({
    approvedBy: ids.approver,
    approvedAt: new Date(),
    acceptedBy: ids.officer,
    acceptedAt: new Date()
  });

  const approve = (id: string): Promise<unknown> =>
    prisma.foundational_designations.update({ where: { id }, data: approval() });

  async function unapproved(entityTypes: string[], extra: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    await prisma.foundational_designations.create({
      data: {
        id,
        createdBy: ids.proposer,
        lastChangedBy: ids.proposer,
        kind: 'NEW_ORGANISATION',
        legalBasis: 'Act 12, section 3',
        orgId: ids.authority,
        ...extra
      }
    });
    for (const entityType of entityTypes) {
      await addPair(id, entityType, 'FOUNDATIONAL');
    }
    return id;
  }

  async function pending(entityTypes: string[], extra: Record<string, unknown> = {}): Promise<string> {
    if (['approvedBy', 'approvedAt', 'acceptedBy', 'acceptedAt'].some((key) => key in extra)) {
      return unapproved(entityTypes, { ...approval(), ...extra });
    }
    const id = await unapproved(entityTypes, extra);
    await approve(id);
    return id;
  }

  const activation = (): Record<string, unknown> => ({
    status: 'ACTIVE',
    publishingDid: DID,
    didMethodAtActivation: 'ethr',
    trustRegistryEntryId: 7,
    activatedAt: new Date(),
    effectiveFrom: new Date()
  });

  const activate = (id: string, db: PrismaClient = prisma): Promise<unknown> =>
    db.foundational_designations.update({ where: { id }, data: activation() });

  const withdraw = (id: string, extra: Record<string, unknown> = {}): Promise<unknown> =>
    prisma.foundational_designations.update({
      where: { id },
      data: {
        status: 'WITHDRAWN',
        withdrawnAt: new Date(),
        withdrawnBy: ids.approver,
        withdrawReason: 'WITHDRAWN_BY_NDI',
        reason: 'Superseded',
        ...extra
      }
    });

  beforeAll(async () => {
    prisma = client();
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.proposer, email: 'proposer@ndi.bt', isEmailVerified: true },
        { id: ids.approver, email: 'approver@ndi.bt', isEmailVerified: true },
        { id: ids.officer, email: 'officer@agency.bt', isEmailVerified: true }
      ]
    });
    await prisma.organisation.create({
      data: { id: ids.authority, name: 'Authority', createdBy: ids.officer, lastChangedBy: ids.officer }
    });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "foundational_designation_scopes", "foundational_designations" CASCADE');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe('what a row must hold', () => {
    it('starts PENDING and keeps its scope pairs', async () => {
      const id = await pending(['registered_company']);
      const row = await prisma.foundational_designations.findUniqueOrThrow({ where: { id }, include: { scope: true } });
      expect(row.status).toBe('PENDING');
      expect(row.scope.map((s) => [s.entityType, s.credentialType])).toEqual([['registered_company', 'FOUNDATIONAL']]);
    });

    it.each([
      ['an unknown kind', { kind: 'OTHER' }, 'foundational_designations_kind_check'],
      ['a blank legal basis', { legalBasis: '  ' }, 'foundational_designations_legal_basis_check'],
      [
        'Kind E with no organisation',
        { kind: 'EXISTING_ORGANISATION', orgId: null, officialEmail: OFFICIAL, officialName: NAME },
        'foundational_designations_kind_org_check'
      ],
      ['the proposer as approver', { approvedBy: ids.proposer }, 'foundational_designations_distinct_approver_check'],
      ['an approver without a time', { approvedAt: null }, 'foundational_designations_approval_pair_check'],
      ['an acceptor without a time', { acceptedAt: null }, 'foundational_designations_acceptance_pair_check'],
      ['PENDING with an activation time', { activatedAt: new Date() }, 'foundational_designations_pending_check']
    ])('refuses %s', async (_name, change, constraint) => {
      await expect(pending([], change)).rejects.toThrow(constraint);
    });

    it.each([
      ['an unknown status', { status: 'SUSPENDED' }, 'foundational_designations_status_check'],
      ['ACTIVE with nothing recorded by activation', { status: 'ACTIVE' }, 'foundational_designations_active_check'],
      [
        'ACTIVE without a Trust Registry entry',
        { ...activation(), trustRegistryEntryId: null },
        'foundational_designations_active_check'
      ],
      [
        'WITHDRAWN with no reason',
        { status: 'WITHDRAWN', withdrawnAt: new Date() },
        'foundational_designations_withdrawal_check'
      ]
    ])('refuses an update to %s', async (_name, change, constraint) => {
      const id = await pending(['registered_company']);
      await expect(prisma.foundational_designations.update({ where: { id }, data: change })).rejects.toThrow(
        constraint
      );
    });

    it.each(['ACTIVE', 'WITHDRAWN'])('refuses a designation inserted as %s', async (status) => {
      await expect(
        pending([], { status, ...activation(), withdrawnAt: new Date(), withdrawReason: 'REFUSED' })
      ).rejects.toThrow(/must start PENDING/);
    });

    it('refuses a blank or untrimmed scope value', async () => {
      const id = await unapproved([]);
      for (const [entityType, credentialType] of [
        [' ', 'FOUNDATIONAL'],
        ['registered_company ', 'FOUNDATIONAL'],
        ['registered_company', '']
      ]) {
        await expect(addPair(id, entityType, credentialType)).rejects.toThrow(
          /foundational_designation_scopes_(entity|credential)_type_check/
        );
      }
    });

    it('refuses the same pair twice in one designation', async () => {
      const id = await unapproved(['registered_company']);
      await expect(addPair(id, 'registered_company', 'FOUNDATIONAL')).rejects.toThrow(/Unique constraint/);
    });

    it('allows two credential types for one entity type', async () => {
      const id = await unapproved(['registered_company']);
      await expect(addPair(id, 'registered_company', 'LICENCE')).resolves.toBeTruthy();
      await approve(id);
      await expect(activate(id)).resolves.toBeTruthy();
    });
  });

  describe('the withdrawal reasons', () => {
    it.each([
      ['REFUSED', { withdrawnBy: ids.approver, reason: 'Not eligible' }],
      ['DECLINED', { withdrawnBy: ids.officer, reason: 'We decline' }],
      ['HANDOVER_DECLINED', { withdrawnBy: ids.officer, reason: null }],
      ['WITHDRAWN_BY_NDI', { withdrawnBy: ids.approver, reason: 'Withdrawn' }],
      ['INVITATION_EXPIRED', { withdrawnBy: null, reason: null }],
      ['INVITATION_REVOKED', { withdrawnBy: ids.approver, reason: null }],
      ['INVITATION_DECLINED', { withdrawnBy: ids.officer, reason: null }],
      ['INVITATION_VOID', { withdrawnBy: null, reason: null }]
    ])('accepts %s with who and why it needs', async (withdrawReason, extra) => {
      const id = await pending(['registered_company']);
      await expect(withdraw(id, { withdrawReason, ...extra })).resolves.toBeTruthy();
    });

    it.each([
      ['an unknown reason', { withdrawReason: 'BORED' }],
      ['no reason code', { withdrawReason: null }],
      ['a person-ended withdrawal that names nobody', { withdrawReason: 'REFUSED', withdrawnBy: null }],
      ['a revocation that names nobody', { withdrawReason: 'INVITATION_REVOKED', withdrawnBy: null, reason: null }],
      ['REFUSED without a written reason', { withdrawReason: 'REFUSED', reason: ' ' }],
      ['WITHDRAWN_BY_NDI without a written reason', { withdrawReason: 'WITHDRAWN_BY_NDI', reason: null }]
    ])('refuses %s', async (_name, extra) => {
      const id = await pending(['registered_company']);
      await expect(withdraw(id, extra)).rejects.toThrow('foundational_designations_withdrawal_check');
    });
  });

  describe('the lifecycle', () => {
    it('goes PENDING to ACTIVE to WITHDRAWN', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      await expect(withdraw(id, { effectiveTo: new Date() })).resolves.toBeTruthy();
    });

    it('keeps the status copy on the scope pairs in step', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      const statuses = async (): Promise<string[]> =>
        (await prisma.foundational_designation_scopes.findMany({ where: { designationId: id } })).map(
          (s) => s.designationStatus
        );
      expect(await statuses()).toEqual(['ACTIVE']);
      await withdraw(id);
      expect(await statuses()).toEqual(['WITHDRAWN']);
    });

    it.each([
      ['publishingDid', { publishingDid: DID }],
      ['didMethodAtActivation', { didMethodAtActivation: 'ethr' }],
      ['trustRegistryEntryId', { trustRegistryEntryId: 7 }],
      ['activatedAt', { activatedAt: new Date() }],
      ['effectiveFrom', { effectiveFrom: new Date() }]
    ])('does not let a PENDING designation withdrawn record %s', async (_name, extra) => {
      const id = await pending(['registered_company']);
      await expect(withdraw(id, extra)).rejects.toThrow(/never activated cannot record activation/);
    });

    it('never moves back from ACTIVE to PENDING', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      await expect(
        prisma.foundational_designations.update({ where: { id }, data: { status: 'PENDING' } })
      ).rejects.toThrow(/cannot go back to pending/);
    });

    it('treats WITHDRAWN as terminal', async () => {
      const id = await pending(['registered_company']);
      await withdraw(id);
      await expect(
        prisma.foundational_designations.update({ where: { id }, data: { reason: 'Edited' } })
      ).rejects.toThrow(/is withdrawn and cannot change/);
      await expect(activate(id)).rejects.toThrow(/is withdrawn and cannot change/);
    });

    it('is never deleted', async () => {
      const id = await pending([]);
      await expect(prisma.foundational_designations.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
    });
  });

  describe('what is never overwritten', () => {
    it('keeps the proposer, kind, legal basis, creation time, approver and acceptor', async () => {
      const id = await pending(['registered_company']);
      for (const data of [
        { legalBasis: 'Another act' },
        { createdBy: ids.approver },
        { kind: 'EXISTING_ORGANISATION' },
        { approvedBy: ids.officer },
        { acceptedBy: ids.approver },
        { approvedAt: new Date(0) },
        { createDateTime: new Date(0) }
      ]) {
        await expect(prisma.foundational_designations.update({ where: { id }, data })).rejects.toThrow(
          /cannot be changed|distinct_approver/
        );
      }
    });

    it('sets the organisation once', async () => {
      const id = await pending(['registered_company'], { orgId: null });
      await prisma.foundational_designations.update({ where: { id }, data: { orgId: ids.authority } });
      const other = randomUUID();
      await prisma.organisation.create({
        data: { id: other, name: `Other ${other}`, createdBy: ids.officer, lastChangedBy: ids.officer }
      });
      await expect(prisma.foundational_designations.update({ where: { id }, data: { orgId: other } })).rejects.toThrow(
        /cannot be changed/
      );
    });

    it('keeps what activation recorded', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      for (const data of [
        { publishingDid: 'did:ethr:0x9999' },
        { didMethodAtActivation: 'polygon' },
        { trustRegistryEntryId: 8 },
        { activatedAt: new Date(0) }
      ]) {
        await expect(prisma.foundational_designations.update({ where: { id }, data })).rejects.toThrow(
          /what activation recorded/
        );
      }
    });
  });

  describe('the scope', () => {
    it('cannot be changed or removed', async () => {
      const id = await pending(['registered_company']);
      const [item] = await prisma.foundational_designation_scopes.findMany({ where: { designationId: id } });
      await expect(
        prisma.foundational_designation_scopes.update({ where: { id: item.id }, data: { entityType: 'ngo' } })
      ).rejects.toThrow(/cannot be changed or removed/);
      await expect(prisma.foundational_designation_scopes.delete({ where: { id: item.id } })).rejects.toThrow(
        /cannot be changed or removed/
      );
    });

    it('cannot be added to once the designation is ACTIVE', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      await expect(addPair(id, 'ngo', 'FOUNDATIONAL', 'ACTIVE')).rejects.toThrow(
        /cannot be added to once it is ACTIVE/
      );
    });

    it('cannot be added to a WITHDRAWN designation', async () => {
      const id = await pending(['registered_company']);
      await withdraw(id);
      await expect(addPair(id, 'ngo', 'FOUNDATIONAL', 'WITHDRAWN')).rejects.toThrow(
        /cannot be added to once it is WITHDRAWN/
      );
    });

    it('cannot be added with a stale PENDING status once the designation is ACTIVE', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      await expect(addPair(id, 'ngo', 'FOUNDATIONAL', 'PENDING')).rejects.toThrow(
        /cannot be added to once it is approved/
      );
    });

    it('can be added until the second approval, and not after', async () => {
      const id = await unapproved(['registered_company']);
      await expect(addPair(id, 'ngo', 'FOUNDATIONAL')).resolves.toBeTruthy();
      await approve(id);
      await expect(addPair(id, 'charity', 'FOUNDATIONAL')).rejects.toThrow(/cannot be added to once it is approved/);
      await expect(activate(id)).resolves.toBeTruthy();
      const pairs = await prisma.foundational_designation_scopes.findMany({ where: { designationId: id } });
      expect(pairs.map((p) => p.entityType).sort()).toEqual(['ngo', 'registered_company']);
    });

    it('cannot be added by a transaction that started before an approval committed', async () => {
      const id = await unapproved(['registered_company']);
      const [a, b] = [client(), client()];
      let release: () => void = () => undefined;
      let holding: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const held = new Promise<void>((resolve) => (holding = resolve));
      try {
        const approving = a.$transaction(
          async (tx) => {
            await tx.foundational_designations.update({ where: { id }, data: approval() });
            holding();
            await gate;
          },
          { timeout: 20000 }
        );
        await held;
        const inserting = b.foundational_designation_scopes
          .create({
            data: {
              designationId: id,
              designationStatus: 'PENDING',
              createdBy: ids.proposer,
              entityType: 'ngo',
              credentialType: 'FOUNDATIONAL'
            }
          })
          .then(
            () => 'inserted',
            (error: Error) => String(error)
          );
        for (let attempt = 0; 100 > attempt; attempt++) {
          const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`;
          if (0 < waiting) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        release();
        await approving;
        expect(await inserting).toMatch(/cannot be added to once it is approved/);
      } finally {
        release();
        await Promise.all([a.$disconnect(), b.$disconnect()]);
      }
    });

    it('is needed to activate', async () => {
      const id = await pending([]);
      await expect(activate(id)).rejects.toThrow(/has no scope/);
    });
  });

  describe('one ACTIVE designation per entity type', () => {
    it('refuses an overlapping designation and names the incumbent', async () => {
      const incumbent = await pending(['registered_company']);
      await activate(incumbent);
      const overlapping = await pending(['registered_company', 'ngo']);
      await expect(activate(overlapping)).rejects.toThrow(
        new RegExp(`Designation ${incumbent} is already ACTIVE for entity type registered_company`)
      );
      expect((await prisma.foundational_designations.findUniqueOrThrow({ where: { id: overlapping } })).status).toBe(
        'PENDING'
      );
    });

    it('lets designations for different entity types both be ACTIVE', async () => {
      await activate(await pending(['registered_company']));
      await expect(activate(await pending(['ngo']))).resolves.toBeTruthy();
    });

    it('lets a type be designated again once its incumbent is withdrawn', async () => {
      const incumbent = await pending(['registered_company']);
      await activate(incumbent);
      const next = await pending(['registered_company']);
      await withdraw(incumbent);
      await expect(activate(next)).resolves.toBeTruthy();
    });

    describe('two activations at once', () => {
      const blockedOnLock = async (): Promise<void> => {
        for (let attempt = 0; 100 > attempt; attempt++) {
          const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
          if (0 < waiting) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('the second activation never waited for the lock');
      };

      async function race(isolationLevel: Prisma.TransactionIsolationLevel): Promise<PromiseSettledResult<unknown>[]> {
        const first = await pending(['registered_company']);
        const second = await pending(['registered_company']);
        const [a, b] = [client(), client()];
        let release: () => void = () => undefined;
        let holding: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const held = new Promise<void>((resolve) => (holding = resolve));
        try {
          const firstTx = a.$transaction(
            async (tx) => {
              await tx.foundational_designations.update({ where: { id: first }, data: activation() });
              holding();
              await gate;
            },
            { isolationLevel, timeout: 20000 }
          );
          await held;
          const secondTx = b.$transaction(
            async (tx) => {
              await tx.$queryRaw`SELECT 1`;
              await tx.foundational_designations.update({ where: { id: second }, data: activation() });
            },
            { isolationLevel, timeout: 20000 }
          );
          await blockedOnLock();
          release();
          return await Promise.allSettled([firstTx, secondTx]);
        } finally {
          release();
          await Promise.all([a.$disconnect(), b.$disconnect()]);
        }
      }

      it('lets only one succeed, and names the incumbent to the other', async () => {
        const [first, second] = await race(Prisma.TransactionIsolationLevel.ReadCommitted);
        expect(first.status).toBe('fulfilled');
        expect(second.status).toBe('rejected');
        expect(String((second as PromiseRejectedResult).reason)).toMatch(
          /is already ACTIVE for entity type registered_company/
        );
        expect(await prisma.foundational_designations.count({ where: { status: 'ACTIVE' } })).toBe(1);
      });

      it('still lets only one succeed under REPEATABLE READ, where the lock alone does not hold', async () => {
        const results = await race(Prisma.TransactionIsolationLevel.RepeatableRead);
        expect(results.filter((r) => 'fulfilled' === r.status)).toHaveLength(1);
        expect(String((results.find((r) => 'rejected' === r.status) as PromiseRejectedResult).reason)).toMatch(
          /exclusion|could not serialize|already ACTIVE/
        );
        expect(await prisma.foundational_designations.count({ where: { status: 'ACTIVE' } })).toBe(1);
      });
    });
  });

  describe('the withdrawal fields', () => {
    const fields: [string, unknown][] = [
      ['withdrawnBy', ids.approver],
      ['withdrawnAt', new Date()],
      ['withdrawReason', 'REFUSED'],
      ['reason', 'Some words'],
      ['effectiveTo', new Date(Date.now() + 86400000)]
    ];
    const onlyWhenWithdrawn = /withdrawal fields are written only when it is withdrawn/;

    it.each(fields)('refuses %s on a PENDING designation', async (field, value) => {
      const id = await pending(['registered_company']);
      await expect(
        prisma.foundational_designations.update({ where: { id }, data: { [field]: value } })
      ).rejects.toThrow(onlyWhenWithdrawn);
    });

    it.each(fields)('refuses %s on an ACTIVE designation, which stays ACTIVE', async (field, value) => {
      const id = await pending(['registered_company']);
      await activate(id);
      await expect(
        prisma.foundational_designations.update({ where: { id }, data: { [field]: value } })
      ).rejects.toThrow(onlyWhenWithdrawn);
      expect((await prisma.foundational_designations.findUniqueOrThrow({ where: { id } })).status).toBe('ACTIVE');
    });

    it.each(fields)('refuses an insert that starts with %s recorded', async (field, value) => {
      await expect(unapproved(['registered_company'], { [field]: value })).rejects.toThrow(
        /cannot start with a withdrawal recorded/
      );
    });

    it.each([
      ['publishingDid', DID],
      ['didMethodAtActivation', 'ethr'],
      ['trustRegistryEntryId', 7]
    ])('refuses an insert that starts with %s recorded', async (field, value) => {
      await expect(unapproved(['registered_company'], { [field]: value })).rejects.toThrow(
        /cannot start with activation recorded/
      );
    });

    it('still records them in the move to WITHDRAWN, from PENDING and from ACTIVE', async () => {
      const fromPending = await pending(['registered_company']);
      await expect(withdraw(fromPending)).resolves.toBeTruthy();
      const fromActive = await pending(['ngo']);
      await activate(fromActive);
      await expect(withdraw(fromActive, { effectiveTo: new Date(Date.now() + 1000) })).resolves.toBeTruthy();
    });
  });

  describe('the holder type', () => {
    class Rollback extends Error {}

    async function rolledBack(run: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
      let failure: unknown;
      await prisma
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER TABLE "foundational_designations" DROP CONSTRAINT "foundational_designations_holder_type_check"'
          );
          try {
            await run(tx);
          } catch (error) {
            failure = error;
          }
          throw new Rollback();
        })
        .catch((error) => {
          if (!(error instanceof Rollback)) {
            throw error;
          }
        });
      if (failure) {
        throw failure;
      }
    }

    async function designate(tx: Prisma.TransactionClient, holderType: string, entityType: string): Promise<string> {
      const id = randomUUID();
      await tx.foundational_designations.create({
        data: {
          id,
          createdBy: ids.proposer,
          lastChangedBy: ids.proposer,
          kind: 'NEW_ORGANISATION',
          legalBasis: 'Act 12, section 3',
          orgId: ids.authority,
          holderType
        }
      });
      await tx.foundational_designation_scopes.create({
        data: { designationId: id, createdBy: ids.proposer, entityType, credentialType: 'FOUNDATIONAL', holderType }
      });
      await tx.foundational_designations.update({ where: { id }, data: approval() });
      return id;
    }

    it('is ORGANISATION by default, on the designation and on its scope rows', async () => {
      const id = await unapproved(['registered_company']);
      const row = await prisma.foundational_designations.findUniqueOrThrow({ where: { id }, include: { scope: true } });
      expect([row.holderType, ...row.scope.map((s) => s.holderType)]).toEqual(['ORGANISATION', 'ORGANISATION']);
    });

    it.each(['NEW_ORGANISATION', 'EXISTING_ORGANISATION'])('is refused as PERSON for kind %s', async (kind) => {
      const official = 'EXISTING_ORGANISATION' === kind ? { officialEmail: OFFICIAL, officialName: NAME } : {};
      await expect(unapproved([], { kind, holderType: 'PERSON', ...official })).rejects.toThrow(
        /foundational_designations_holder_type_check/
      );
    });

    it('is refused when it is neither ORGANISATION nor PERSON', async () => {
      await expect(unapproved([], { holderType: 'COMPANY' })).rejects.toThrow(
        /foundational_designations_holder_type_check/
      );
    });

    it('must match on a scope row and its designation', async () => {
      const id = await unapproved([]);
      await expect(
        prisma.foundational_designation_scopes.create({
          data: {
            designationId: id,
            createdBy: ids.proposer,
            entityType: 'ngo',
            credentialType: 'FOUNDATIONAL',
            holderType: 'PERSON'
          }
        })
      ).rejects.toThrow(/holderType_fkey|Foreign key/);
    });

    it('cannot be changed on a scope row', async () => {
      const id = await unapproved(['registered_company']);
      await expect(
        prisma.foundational_designation_scopes.updateMany({
          where: { designationId: id },
          data: { holderType: 'PERSON' }
        })
      ).rejects.toThrow(/cannot be changed or removed/);
    });

    it('is fixed at the proposal', async () => {
      await rolledBack(async (tx) => {
        const id = await designate(tx, 'ORGANISATION', 'registered_company');
        await expect(
          tx.foundational_designations.update({ where: { id }, data: { holderType: 'PERSON' } })
        ).rejects.toThrow(/holder type, organisation, legal basis and official cannot be changed/);
      });
    });

    it('lets two holder types be ACTIVE for one entity type, and refuses a second of the same', async () => {
      await rolledBack(async (tx) => {
        await tx.foundational_designations.update({
          where: { id: await designate(tx, 'ORGANISATION', 'registered_company') },
          data: activation()
        });
        await expect(
          tx.foundational_designations.update({
            where: { id: await designate(tx, 'PERSON', 'registered_company') },
            data: activation()
          })
        ).resolves.toBeTruthy();
        await tx.$executeRawUnsafe('SAVEPOINT second_organisation');
        await expect(
          tx.foundational_designations.update({
            where: { id: await designate(tx, 'ORGANISATION', 'registered_company') },
            data: activation()
          })
        ).rejects.toThrow(/is already ACTIVE for entity type registered_company/);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT second_organisation');
      });
    });
  });

  describe('the Trust Registry listing (FLOW-ORG-02 4a, E20)', () => {
    const update = (id: string, data: Record<string, unknown>): Promise<unknown> =>
      prisma.foundational_designations.update({ where: { id }, data });
    const created = { trustRegistryAction: 'CREATE' };
    const updated = {
      trustRegistryAction: 'UPDATE',
      trustRegistryPriorName: 'Old name',
      trustRegistryPriorStatus: 'TERMINATED'
    };
    const neverOverwritten = /recorded before its first write is never overwritten/;
    const onlyWhilePending = /listing is recorded only while it is PENDING/;
    const withdrawnIsFinal = /is withdrawn and cannot change/;

    it.each([
      ['trustRegistryAction', 'CREATE'],
      ['trustRegistryPriorName', 'Old name'],
      ['trustRegistryPriorStatus', 'CURRENT'],
      ['trustRegistryAttempts', 1],
      ['trustRegistryLastError', 'timeout'],
      ['trustRegistryUndoneAt', new Date()]
    ])('refuses an insert that starts with %s recorded', async (field, value) => {
      await expect(unapproved(['registered_company'], { [field]: value })).rejects.toThrow(
        /cannot start with a Trust Registry listing recorded/
      );
    });

    it.each([
      ['an UPDATE without the prior status', { trustRegistryAction: 'UPDATE', trustRegistryPriorName: 'Old name' }],
      ['a CREATE with a prior name', { trustRegistryAction: 'CREATE', trustRegistryPriorName: 'Old name' }],
      ['a prior status with no action', { trustRegistryPriorStatus: 'CURRENT' }],
      ['an unknown action', { trustRegistryAction: 'DELETE' }]
    ])('refuses %s', async (_name, data) => {
      const id = await pending(['registered_company']);
      await expect(update(id, data)).rejects.toThrow('foundational_designations_trust_registry_check');
    });

    it('refuses a negative attempt count', async () => {
      const id = await pending(['registered_company']);
      await expect(update(id, { trustRegistryAttempts: -1 })).rejects.toThrow(
        'foundational_designations_trust_registry_attempts_check'
      );
    });

    it('records a create while PENDING, counts failures, keeps it across a retry, and activates with it', async () => {
      const id = await pending(['registered_company']);
      await update(id, created);
      await update(id, { trustRegistryAttempts: 1, trustRegistryLastError: 'timeout' });
      await update(id, { trustRegistryAttempts: 2, trustRegistryLastError: '503', trustRegistryEntryId: 7 });
      for (const data of [updated, { trustRegistryAction: null }, { trustRegistryPriorStatus: 'CURRENT' }]) {
        await expect(update(id, data)).rejects.toThrow(neverOverwritten);
      }
      await expect(activate(id)).resolves.toBeTruthy();
      const row = await prisma.foundational_designations.findUniqueOrThrow({ where: { id } });
      expect([row.status, row.trustRegistryAction, row.trustRegistryAttempts]).toEqual(['ACTIVE', 'CREATE', 2]);
    });

    it('keeps the name and status an update replaced', async () => {
      const id = await pending(['registered_company']);
      await update(id, updated);
      for (const data of [
        { trustRegistryPriorName: 'Other' },
        { trustRegistryPriorStatus: 'CURRENT' },
        { trustRegistryAction: 'CREATE', trustRegistryPriorName: null, trustRegistryPriorStatus: null }
      ]) {
        await expect(update(id, data)).rejects.toThrow(neverOverwritten);
      }
    });

    it('refuses to record the action in the move to ACTIVE, once ACTIVE, or in the move to WITHDRAWN', async () => {
      const toActive = await pending(['registered_company']);
      await expect(update(toActive, { ...activation(), ...created })).rejects.toThrow(onlyWhilePending);
      await activate(toActive);
      await expect(update(toActive, created)).rejects.toThrow(onlyWhilePending);
      const toWithdrawn = await pending(['ngo']);
      await expect(withdraw(toWithdrawn, created)).rejects.toThrow(onlyWhilePending);
    });

    it('lets a WITHDRAWN designation record its undo, and nothing else, until the undo completes', async () => {
      const id = await pending(['registered_company']);
      await update(id, { ...created, trustRegistryEntryId: 7 });
      await withdraw(id);
      await expect(
        update(id, { trustRegistryAttempts: 1, trustRegistryLastError: '503', lastChangedBy: ids.approver })
      ).resolves.toBeTruthy();
      for (const data of [{ reason: 'Edited' }, { trustRegistryEntryId: 8 }, { trustRegistryAction: null }]) {
        await expect(update(id, data)).rejects.toThrow(withdrawnIsFinal);
      }
      await expect(update(id, { trustRegistryUndoneAt: new Date() })).resolves.toBeTruthy();
      for (const data of [{ trustRegistryAttempts: 2 }, { trustRegistryUndoneAt: new Date(0) }]) {
        await expect(update(id, data)).rejects.toThrow(withdrawnIsFinal);
      }
    });

    it('keeps a designation withdrawn after it was ACTIVE as it is: E20 undoes only a listing that never reached ACTIVE', async () => {
      const id = await pending(['registered_company']);
      await update(id, created);
      await activate(id);
      await withdraw(id);
      await expect(update(id, { trustRegistryAttempts: 5 })).rejects.toThrow(withdrawnIsFinal);
      await expect(update(id, { trustRegistryLastError: null })).rejects.toThrow(withdrawnIsFinal);
      await expect(update(id, { trustRegistryUndoneAt: new Date() })).rejects.toThrow(withdrawnIsFinal);
    });

    it('refuses an undo on a designation that was ACTIVE in the check too, with the guard switched off', async () => {
      const id = await pending(['registered_company']);
      await update(id, created);
      await activate(id);
      await withdraw(id);
      let refusal: unknown;
      const rollback = new Error('rollback');
      // The guard already refuses this; switching it off inside a transaction that is rolled back shows the check does too.
      await prisma
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER TABLE "foundational_designations" DISABLE TRIGGER "foundational_designations_guard_update"'
          );
          try {
            await tx.$executeRawUnsafe(
              'UPDATE "foundational_designations" SET "trustRegistryUndoneAt" = now() WHERE "id" = $1::uuid',
              id
            );
          } catch (error) {
            refusal = error;
          }
          throw rollback;
        })
        .catch((error) => {
          if (error !== rollback) {
            throw error;
          }
        });
      expect(String(refusal)).toContain('foundational_designations_trust_registry_undo_check');
    });

    it('keeps a WITHDRAWN designation with no listing recorded as it is', async () => {
      const id = await pending(['registered_company']);
      await withdraw(id);
      await expect(update(id, { trustRegistryAttempts: 1 })).rejects.toThrow(withdrawnIsFinal);
    });

    it('records an undo on a PENDING designation once, and it can then never activate', async () => {
      const id = await pending(['registered_company']);
      await expect(update(id, { trustRegistryUndoneAt: new Date() })).rejects.toThrow(
        'foundational_designations_trust_registry_undo_check'
      );
      await update(id, { ...created, trustRegistryEntryId: 7 });
      await update(id, { trustRegistryUndoneAt: new Date() });
      await expect(update(id, { trustRegistryUndoneAt: new Date(0) })).rejects.toThrow(/is recorded once/);
      await expect(activate(id)).rejects.toThrow('foundational_designations_trust_registry_undo_check');
    });
  });

  it('keeps the people it names: a proposer cannot be deleted', async () => {
    await pending([]);
    await expect(prisma.user.delete({ where: { id: ids.proposer } })).rejects.toThrow();
  });

  describe('Kind E: the official, the questions and the handover (A1, A1a, D24)', () => {
    const kindE = (extra: Record<string, unknown> = {}): Promise<string> =>
      unapproved(['registered_company'], {
        kind: 'EXISTING_ORGANISATION',
        officialEmail: OFFICIAL,
        officialName: NAME,
        ...extra
      });

    const update = (id: string, data: Record<string, unknown>): Promise<unknown> =>
      prisma.foundational_designations.update({ where: { id }, data });

    const question = (): Record<string, unknown> => ({
      infoRequestedBy: ids.approver,
      infoRequestedAt: new Date(),
      infoRequest: 'Which act?'
    });

    const handoverInvitation = async (): Promise<string> =>
      (
        await prisma.org_invitations.create({
          data: {
            createdBy: ids.approver,
            lastChangedBy: ids.approver,
            userId: ids.officer,
            orgId: ids.authority,
            status: 'pending',
            orgRoles: ['owner'],
            email: OFFICIAL
          }
        })
      ).id;

    it('names the official on Kind E, and nothing of it on Kind N', async () => {
      for (const missing of [{ officialEmail: null }, { officialName: null }]) {
        await expect(kindE(missing)).rejects.toThrow(/foundational_designations_kind_fields_check/);
      }
      for (const named of [{ officialEmail: OFFICIAL }, { officialName: NAME }]) {
        await expect(unapproved([], named)).rejects.toThrow(/foundational_designations_kind_fields_check/);
      }
      const kindN = await unapproved([]);
      await expect(update(kindN, question())).rejects.toThrow(/foundational_designations_kind_fields_check/);
    });

    it.each(['Official@agency.bt', ' official@agency.bt', ''])(
      'refuses an official stored as %p',
      async (officialEmail) => {
        await expect(kindE({ officialEmail })).rejects.toThrow(/foundational_designations_email_normalised_check/);
      }
    );

    it.each([' Karma Wangmo', 'Karma Wangmo ', ''])(
      'refuses the name of an official stored as %p',
      async (officialName) => {
        await expect(kindE({ officialName })).rejects.toThrow(/foundational_designations_name_trimmed_check/);
      }
    );

    it('fixes the official at the proposal', async () => {
      const id = await kindE();
      for (const data of [{ officialEmail: 'someone.else@agency.bt' }, { officialName: 'Someone Else' }]) {
        await expect(update(id, data)).rejects.toThrow(/legal basis and official cannot be changed/);
      }
    });

    it('cannot start with a question or a handover recorded', async () => {
      await expect(kindE(question())).rejects.toThrow(/cannot start with a question or a handover recorded/);
      const invitationId = await handoverInvitation();
      await expect(kindE({ handoverInvitationId: invitationId })).rejects.toThrow(
        /cannot start with a question or a handover recorded/
      );
    });

    it('holds a question together, a reply only to a question, and neither blank', async () => {
      const id = await kindE();
      for (const data of [
        { infoRequestedBy: ids.approver },
        { ...question(), infoRequest: '  ' },
        { infoRespondedAt: new Date(), infoResponse: 'Unasked' },
        { ...question(), infoRespondedAt: new Date() },
        { ...question(), infoRespondedAt: new Date(), infoResponse: ' ' }
      ]) {
        await expect(update(id, data)).rejects.toThrow(/foundational_designations_info_request_check/);
      }
      await expect(
        update(id, { ...question(), infoRespondedAt: new Date(), infoResponse: 'Act 12' })
      ).resolves.toBeTruthy();
    });

    it('S2: is never asked by the proposer', async () => {
      const id = await kindE();
      await expect(update(id, { ...question(), infoRequestedBy: ids.proposer })).rejects.toThrow(
        /foundational_designations_info_requester_check/
      );
    });

    it('ends questions at approval', async () => {
      const id = await kindE();
      await update(id, question());
      await approve(id);
      for (const data of [
        { infoRespondedAt: new Date(), infoResponse: 'Late' },
        { infoRequest: 'Another?' },
        { infoRequestedBy: null, infoRequestedAt: null, infoRequest: null }
      ]) {
        await expect(update(id, data)).rejects.toThrow(/questions on a designation end at its approval/);
      }
    });

    it('records the handover invitation once, only after approval, while PENDING', async () => {
      const id = await kindE();
      const first = await handoverInvitation();
      await expect(update(id, { handoverInvitationId: first })).rejects.toThrow(
        /a handover invitation is recorded only once it is approved/
      );
      await approve(id);
      await expect(update(id, { handoverInvitationId: first })).resolves.toBeTruthy();
      await expect(update(id, { handoverInvitationId: await handoverInvitation() })).rejects.toThrow(
        /its handover invitation is set once/
      );
    });

    it('keeps its handover invitation until it is withdrawn: deleting the invitation is refused', async () => {
      const id = await kindE();
      await approve(id);
      const invitationId = await handoverInvitation();
      await update(id, { handoverInvitationId: invitationId });

      await expect(prisma.org_invitations.delete({ where: { id: invitationId } })).rejects.toThrow(
        /its handover invitation is set once/
      );
      await expect(update(id, { handoverInvitationId: null })).rejects.toThrow(/its handover invitation is set once/);
      expect((await prisma.foundational_designations.findUniqueOrThrow({ where: { id } })).handoverInvitationId).toBe(
        invitationId
      );
    });

    it('loses the handover invitation when the platform deletes it once withdrawn, and changes nothing else', async () => {
      const id = await kindE();
      await approve(id);
      const invitationId = await handoverInvitation();
      await update(id, { handoverInvitationId: invitationId });
      await withdraw(id);
      const before = await prisma.foundational_designations.findUniqueOrThrow({ where: { id } });

      await prisma.org_invitations.delete({ where: { id: invitationId } });

      const after = await prisma.foundational_designations.findUniqueOrThrow({ where: { id } });
      expect(after).toEqual({ ...before, handoverInvitationId: null });
      await expect(update(id, { handoverInvitationId: await handoverInvitation() })).rejects.toThrow(
        /withdrawn and cannot change/
      );
      await expect(update(id, { handoverInvitationId: null })).rejects.toThrow(/withdrawn and cannot change/);
    });
  });

  describe('the invitation foreign key', () => {
    const invitation = (designationId: string | null): Promise<unknown> =>
      prisma.organisation_invitations.create({
        data: {
          createdBy: ids.proposer,
          lastChangedBy: ids.proposer,
          kind: 'ORGANISATION',
          email: `agency-${randomUUID()}@agency.bt`,
          status: 'PENDING_APPROVAL',
          orgName: 'Agency',
          purpose: 'FOUNDATIONAL_ISSUER',
          requiresApproval: true,
          approvalDeadline: new Date(Date.now() + 86400000),
          designationId
        }
      });

    beforeEach(async () => {
      await prisma.$executeRawUnsafe('TRUNCATE "organisation_invitations" CASCADE');
    });

    it('refuses an invitation that points at no designation', async () => {
      await expect(invitation(randomUUID())).rejects.toThrow(/organisation_invitations_designationId_fkey|Foreign key/);
    });

    it('accepts one that points at a designation, or at none', async () => {
      const id = await pending(['registered_company']);
      await expect(invitation(id)).resolves.toBeTruthy();
      await expect(invitation(null)).resolves.toBeTruthy();
    });
  });
});
