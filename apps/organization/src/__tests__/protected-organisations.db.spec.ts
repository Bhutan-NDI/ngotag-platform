// Runs only with PROTECTED_ORG_TEST_DB_URL set to a migrated database; each test rolls its rows back.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';

const url = process.env.PROTECTED_ORG_TEST_DB_URL;
const ROLLBACK = new Error('rollback');

(url ? describe : describe.skip)('protected organisations — PostgreSQL', () => {
  let prisma: PrismaClient;
  const actor = randomUUID();

  beforeAll(() => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  // A failed statement aborts the transaction, so each test makes its one expected failure last.
  async function inRolledBackTransaction(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
    await prisma
      .$transaction(async (tx) => {
        await fn(tx);
        throw ROLLBACK;
      })
      .catch((error) => {
        if (error !== ROLLBACK) {
          throw error;
        }
      });
  }

  function createOrg(
    tx: Prisma.TransactionClient,
    name: string,
    isProtected = false
  ): Promise<{ id: string; name: string | null }> {
    return tx.organisation.create({ data: { name, isProtected, createdBy: actor, lastChangedBy: actor } });
  }

  const uniqueName = (): string => `Bhutan NDI Studio ${randomUUID().slice(0, 8)}`;

  it('refuses to rename a protected organisation', async () => {
    await inRolledBackTransaction(async (tx) => {
      const org = await createOrg(tx, uniqueName(), true);
      await expect(tx.organisation.update({ where: { id: org.id }, data: { name: 'Renamed' } })).rejects.toThrow(
        /cannot be renamed/
      );
    });
  });

  it('refuses to delete a protected organisation', async () => {
    await inRolledBackTransaction(async (tx) => {
      const org = await createOrg(tx, uniqueName(), true);
      await expect(tx.organisation.delete({ where: { id: org.id } })).rejects.toThrow(/cannot be deleted/);
    });
  });

  it('refuses to remove the protection', async () => {
    await inRolledBackTransaction(async (tx) => {
      const org = await createOrg(tx, uniqueName(), true);
      await expect(tx.organisation.update({ where: { id: org.id }, data: { isProtected: false } })).rejects.toThrow(
        /protection cannot be removed/
      );
    });
  });

  it('still allows its other details to change', async () => {
    await inRolledBackTransaction(async (tx) => {
      const org = await createOrg(tx, uniqueName(), true);
      await expect(
        tx.organisation.update({ where: { id: org.id }, data: { name: org.name, description: 'Studio verifier' } })
      ).resolves.toEqual(expect.objectContaining({ name: org.name, description: 'Studio verifier' }));
    });
  });

  it('refuses a new organisation whose name is a near-copy of a protected one', async () => {
    await inRolledBackTransaction(async (tx) => {
      const org = await createOrg(tx, uniqueName(), true);
      const nearCopy = `  ${org.name.toUpperCase().replace(/ /g, '-').replace(/O/g, '0').replace(/I/g, '1')}. `;
      await expect(createOrg(tx, nearCopy)).rejects.toThrow(/reserved/);
    });
  });

  it.each([
    ['a Cyrillic letter', 'Bhutаn NDI Studio'],
    ['a Ukrainian letter', 'Bhutan NDІ Studio'],
    ['a Greek letter', 'Bhutan ΝDI Studio'],
    ['an accent', 'Bhutan NDI Stúdio'],
    ['a look-alike digit', '8hutan NDI 5tudio'],
    ['full-width letters', 'Ｂｈｕｔａｎ ＮＤＩ Ｓｔｕｄｉｏ'],
    ['cl for d', 'Bhutan NDI Stuclio']
  ])('refuses a near-copy of a protected name that uses %s', async (_, nearCopy) => {
    await inRolledBackTransaction(async (tx) => {
      const protectedName = 'Bhutan NDI Studio';
      const existing = await tx.organisation.findFirst({ where: { name: protectedName, isProtected: true } });
      if (!existing) {
        await createOrg(tx, protectedName, true);
      }
      await expect(createOrg(tx, nearCopy)).rejects.toThrow(/reserved/);
    });
  });

  it('refuses renaming another organisation to a near-copy of a protected name', async () => {
    await inRolledBackTransaction(async (tx) => {
      const org = await createOrg(tx, uniqueName(), true);
      const other = await createOrg(tx, `Test org ${randomUUID()}`);
      await expect(
        tx.organisation.update({ where: { id: other.id }, data: { name: org.name.toLowerCase() } })
      ).rejects.toThrow(/reserved/);
    });
  });

  it('refuses to protect an organisation while another has a near-copy of its name', async () => {
    await inRolledBackTransaction(async (tx) => {
      const name = uniqueName();
      await createOrg(tx, name.toLowerCase());
      const org = await createOrg(tx, name);
      await expect(tx.organisation.update({ where: { id: org.id }, data: { isProtected: true } })).rejects.toThrow(
        /reserved/
      );
    });
  });

  it('leaves unprotected organisations free to be renamed and deleted', async () => {
    await inRolledBackTransaction(async (tx) => {
      const other = await createOrg(tx, `Test org ${randomUUID()}`);
      await tx.organisation.update({ where: { id: other.id }, data: { name: `Renamed ${other.id}` } });
      await expect(tx.organisation.delete({ where: { id: other.id } })).resolves.toEqual(
        expect.objectContaining({ id: other.id })
      );
    });
  });

  it('refuses a second organisation named Platform-admin', async () => {
    await inRolledBackTransaction(async (tx) => {
      const existing = await tx.organisation.findFirst({ where: { name: 'Platform-admin' } });
      if (!existing) {
        await createOrg(tx, 'Platform-admin', true);
      }
      await expect(createOrg(tx, 'Platform-admin')).rejects.toThrow();
    });
  });
});
