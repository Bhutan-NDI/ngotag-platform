// Runs only with PLATFORM_ADMIN_ORG_TEST_DB_URL set to a migrated database, and leaves a Platform-admin organisation behind.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CommonConstants } from '@credebl/common/common.constant';

const url = process.env.PLATFORM_ADMIN_ORG_TEST_DB_URL;
const ADMIN_ORG_NAME = `${CommonConstants.PLATFORM_ADMIN_ORG}`;

(url ? describe : describe.skip)('platform admin organisation — PostgreSQL', () => {
  let prisma: PrismaClient;
  let adminOrgId: string;
  const actor = randomUUID();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const existing = await prisma.organisation.findFirst({ where: { name: ADMIN_ORG_NAME } });
    adminOrgId =
      existing?.id ??
      (await prisma.organisation.create({ data: { name: ADMIN_ORG_NAME, createdBy: actor, lastChangedBy: actor } })).id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('refuses to rename it', async () => {
    await expect(prisma.organisation.update({ where: { id: adminOrgId }, data: { name: 'Renamed' } })).rejects.toThrow(
      /cannot be renamed/
    );
  });

  it('refuses to delete it', async () => {
    await expect(prisma.organisation.delete({ where: { id: adminOrgId } })).rejects.toThrow(/cannot be deleted/);
  });

  it('still allows its other details to change', async () => {
    await expect(
      prisma.organisation.update({ where: { id: adminOrgId }, data: { description: 'NDI platform administration' } })
    ).resolves.toEqual(expect.objectContaining({ name: ADMIN_ORG_NAME }));
  });

  it('refuses a second organisation with the same name', async () => {
    await expect(
      prisma.organisation.create({ data: { name: ADMIN_ORG_NAME, createdBy: actor, lastChangedBy: actor } })
    ).rejects.toThrow();
  });

  it('leaves other organisations free to be renamed and deleted', async () => {
    const other = await prisma.organisation.create({
      data: { name: `Test org ${randomUUID()}`, createdBy: actor, lastChangedBy: actor }
    });

    await prisma.organisation.update({ where: { id: other.id }, data: { name: `Renamed ${other.id}` } });
    await expect(prisma.organisation.delete({ where: { id: other.id } })).resolves.toEqual(
      expect.objectContaining({ id: other.id })
    );
  });
});
