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
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

(url ? describe : describe.skip)('designation register — PostgreSQL', () => {
  let prisma: PrismaClient;
  const ids = { proposer: randomUUID(), approver: randomUUID(), officer: randomUUID(), authority: randomUUID() };
  const DID = 'did:ethr:0x1234';

  const client = (): PrismaClient => new PrismaClient({ datasources: { db: { url } } });

  async function pending(entityTypes: string[], extra: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    await prisma.designations.create({
      data: {
        id,
        createdBy: ids.proposer,
        lastChangedBy: ids.proposer,
        legalBasis: 'Act 12, section 3',
        orgId: ids.authority,
        approvedBy: ids.approver,
        approvedAt: new Date(),
        acceptedBy: ids.officer,
        acceptedAt: new Date(),
        ...extra
      }
    });
    for (const entityType of entityTypes) {
      await prisma.designation_scope_items.create({
        data: { designationId: id, entityType, credentialType: 'FOUNDATIONAL' }
      });
    }
    return id;
  }

  const activation = (): Record<string, unknown> => ({
    status: 'ACTIVE',
    publishingDid: DID,
    didMethodAtActivation: 'ethr',
    activatedAt: new Date(),
    effectiveFrom: new Date()
  });

  const activate = (id: string, db: PrismaClient = prisma): Promise<unknown> =>
    db.designations.update({ where: { id }, data: activation() });

  beforeAll(async () => {
    prisma = client();
    await prisma.$executeRawUnsafe(
      'TRUNCATE "designation_scope_items", "designations", "organisation", "user" CASCADE'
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
    await prisma.$executeRawUnsafe('TRUNCATE "designation_scope_items", "designations" CASCADE');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe('what a row must hold', () => {
    it('starts PENDING and keeps its scope pairs', async () => {
      const id = await pending(['registered_company']);
      const row = await prisma.designations.findUniqueOrThrow({ where: { id }, include: { scope: true } });
      expect(row.status).toBe('PENDING');
      expect(row.scope.map((s) => [s.entityType, s.credentialType])).toEqual([['registered_company', 'FOUNDATIONAL']]);
    });

    it.each([
      ['an unknown status', { status: 'SUSPENDED' }, 'designations_status_check'],
      ['a blank legal basis', { legalBasis: '  ' }, 'designations_legal_basis_check'],
      ['the proposer as approver', { approvedBy: ids.proposer }, 'designations_distinct_approver_check'],
      ['an approver without a time', { approvedAt: null }, 'designations_approval_pair_check'],
      ['an acceptor without a time', { acceptedAt: null }, 'designations_acceptance_pair_check'],
      ['ACTIVE with nothing recorded by activation', { status: 'ACTIVE' }, 'designations_active_check'],
      ['WITHDRAWN with no reason', { status: 'WITHDRAWN', withdrawnAt: new Date() }, 'designations_withdrawn_check'],
      ['PENDING with an activation time', { activatedAt: new Date() }, 'designations_pending_check']
    ])('refuses %s', async (_name, change, constraint) => {
      await expect(pending([], change)).rejects.toThrow(constraint);
    });

    it('refuses a blank or untrimmed scope value', async () => {
      const id = await pending([]);
      for (const data of [
        { entityType: ' ', credentialType: 'FOUNDATIONAL' },
        { entityType: 'registered_company ', credentialType: 'FOUNDATIONAL' },
        { entityType: 'registered_company', credentialType: '' }
      ]) {
        await expect(prisma.designation_scope_items.create({ data: { designationId: id, ...data } })).rejects.toThrow(
          /designation_scope_items_(entity|credential)_type_check/
        );
      }
    });

    it('refuses the same pair twice in one designation', async () => {
      const id = await pending(['registered_company']);
      await expect(
        prisma.designation_scope_items.create({
          data: { designationId: id, entityType: 'registered_company', credentialType: 'FOUNDATIONAL' }
        })
      ).rejects.toThrow(/Unique constraint/);
    });
  });

  describe('the lifecycle', () => {
    it('goes PENDING to ACTIVE to WITHDRAWN, with a reason', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      const withdrawn = await prisma.designations.update({
        where: { id },
        data: {
          status: 'WITHDRAWN',
          withdrawnAt: new Date(),
          withdrawnBy: ids.approver,
          reason: 'Superseded',
          effectiveTo: new Date()
        }
      });
      expect(withdrawn.status).toBe('WITHDRAWN');
    });

    it('lets a PENDING designation be withdrawn', async () => {
      const id = await pending(['registered_company']);
      await expect(
        prisma.designations.update({
          where: { id },
          data: { status: 'WITHDRAWN', withdrawnAt: new Date(), withdrawnBy: ids.approver, reason: 'Declined' }
        })
      ).resolves.toBeTruthy();
    });

    it('lets the system withdraw a designation, with no person named', async () => {
      const id = await pending(['registered_company']);
      await expect(
        prisma.designations.update({
          where: { id },
          data: { status: 'WITHDRAWN', withdrawnAt: new Date(), reason: 'INVITATION_EXPIRED' }
        })
      ).resolves.toBeTruthy();
    });

    it('never moves back from ACTIVE to PENDING', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      await expect(prisma.designations.update({ where: { id }, data: { status: 'PENDING' } })).rejects.toThrow(
        /cannot go back to pending/
      );
    });

    it('treats WITHDRAWN as terminal', async () => {
      const id = await pending(['registered_company']);
      await prisma.designations.update({
        where: { id },
        data: { status: 'WITHDRAWN', withdrawnAt: new Date(), reason: 'Declined' }
      });
      await expect(prisma.designations.update({ where: { id }, data: { reason: 'Edited' } })).rejects.toThrow(
        /is withdrawn and cannot change/
      );
      await expect(activate(id)).rejects.toThrow(/is withdrawn and cannot change/);
    });

    it('is never deleted', async () => {
      const id = await pending([]);
      await expect(prisma.designations.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
    });
  });

  describe('what is never overwritten', () => {
    it('keeps the proposer, the legal basis, the approver and the acceptor', async () => {
      const id = await pending(['registered_company']);
      for (const data of [
        { legalBasis: 'Another act' },
        { createdBy: ids.approver },
        { approvedBy: ids.officer },
        { acceptedBy: ids.approver },
        { approvedAt: new Date(0) }
      ]) {
        await expect(prisma.designations.update({ where: { id }, data })).rejects.toThrow(
          /cannot be changed|distinct_approver/
        );
      }
    });

    it('sets the organisation once', async () => {
      const id = await pending(['registered_company'], { orgId: null });
      await prisma.designations.update({ where: { id }, data: { orgId: ids.authority } });
      const other = randomUUID();
      await prisma.organisation.create({
        data: { id: other, name: `Other ${other}`, createdBy: ids.officer, lastChangedBy: ids.officer }
      });
      await expect(prisma.designations.update({ where: { id }, data: { orgId: other } })).rejects.toThrow(
        /cannot be changed/
      );
    });

    it('keeps what activation recorded', async () => {
      const id = await pending(['registered_company']);
      await activate(id);
      for (const data of [
        { publishingDid: 'did:ethr:0x9999' },
        { didMethodAtActivation: 'polygon' },
        { activatedAt: new Date(0) }
      ]) {
        await expect(prisma.designations.update({ where: { id }, data })).rejects.toThrow(/what activation recorded/);
      }
    });
  });

  describe('the scope', () => {
    it('cannot be added to, changed or removed once the designation is ACTIVE', async () => {
      const id = await pending(['registered_company']);
      const [item] = await prisma.designation_scope_items.findMany({ where: { designationId: id } });
      await activate(id);
      await expect(
        prisma.designation_scope_items.create({
          data: { designationId: id, entityType: 'ngo', credentialType: 'FOUNDATIONAL' }
        })
      ).rejects.toThrow(/cannot be added to once it is ACTIVE/);
      await expect(
        prisma.designation_scope_items.update({ where: { id: item.id }, data: { entityType: 'ngo' } })
      ).rejects.toThrow(/cannot be changed or removed/);
      await expect(prisma.designation_scope_items.delete({ where: { id: item.id } })).rejects.toThrow(
        /cannot be changed or removed/
      );
    });

    it('cannot be added to a WITHDRAWN designation', async () => {
      const id = await pending(['registered_company']);
      await prisma.designations.update({
        where: { id },
        data: { status: 'WITHDRAWN', withdrawnAt: new Date(), reason: 'Declined' }
      });
      await expect(
        prisma.designation_scope_items.create({
          data: { designationId: id, entityType: 'ngo', credentialType: 'FOUNDATIONAL' }
        })
      ).rejects.toThrow(/cannot be added to once it is WITHDRAWN/);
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
      expect((await prisma.designations.findUniqueOrThrow({ where: { id: overlapping } })).status).toBe('PENDING');
    });

    it('lets designations for different entity types both be ACTIVE', async () => {
      await activate(await pending(['registered_company']));
      await expect(activate(await pending(['ngo']))).resolves.toBeTruthy();
    });

    it('lets a type be designated again once its incumbent is withdrawn', async () => {
      const incumbent = await pending(['registered_company']);
      await activate(incumbent);
      const next = await pending(['registered_company']);
      await prisma.designations.update({
        where: { id: incumbent },
        data: { status: 'WITHDRAWN', withdrawnAt: new Date(), reason: 'Replaced' }
      });
      await expect(activate(next)).resolves.toBeTruthy();
    });

    it('lets only one of two simultaneous activations succeed', async () => {
      const first = await pending(['registered_company']);
      const second = await pending(['registered_company']);
      const [a, b] = [client(), client()];
      try {
        const results = await Promise.allSettled([activate(first, a), activate(second, b)]);
        expect(results.filter((r) => 'fulfilled' === r.status)).toHaveLength(1);
        const refused = results.find((r) => 'rejected' === r.status) as PromiseRejectedResult;
        expect(String(refused.reason)).toMatch(/is already ACTIVE for entity type registered_company/);
        const active = await prisma.designations.count({ where: { status: 'ACTIVE' } });
        expect(active).toBe(1);
      } finally {
        await Promise.all([a.$disconnect(), b.$disconnect()]);
      }
    });
  });

  it('keeps the people it names: a proposer cannot be deleted', async () => {
    await pending([]);
    await expect(prisma.user.delete({ where: { id: ids.proposer } })).rejects.toThrow();
  });
});
