/**
 * Which grant the NDI service principal holds in an organisation, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts for one way to make it).
 */
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '@credebl/prisma-service';
import { PrismaPrincipalGrants } from '../principal-acceptance';

const url = process.env.DESIGNATIONS_TEST_DB_URL;
const EMAIL = 'principal@ndi.bt';

(url ? describe : describe.skip)('principal grants — PostgreSQL', () => {
  let prisma: PrismaClient;
  let grants: PrismaPrincipalGrants;
  const ids = {
    principal: randomUUID(),
    owner: randomUUID(),
    verifier: randomUUID(),
    member: randomUUID(),
    authority: randomUUID(),
    other: randomUUID()
  };

  const invite = (over: Record<string, unknown> = {}): Promise<{ id: string }> =>
    prisma.org_invitations.create({
      data: {
        orgId: ids.authority,
        userId: ids.owner,
        createdBy: ids.owner,
        lastChangedBy: ids.owner,
        email: EMAIL,
        status: 'pending',
        orgRoles: [ids.verifier],
        ...over
      } as never,
      select: { id: true }
    });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "org_invitations", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.principal, email: EMAIL, isEmailVerified: true },
        { id: ids.owner, email: 'owner@agency.gov.bt', isEmailVerified: true }
      ]
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.verifier, name: 'verifier', description: 'Verifier' },
        { id: ids.member, name: 'member', description: 'Member' }
      ]
    });
    await prisma.organisation.createMany({
      data: [ids.authority, ids.other].map((id, n) => ({
        id,
        name: `Authority ${n}`,
        createdBy: ids.owner,
        lastChangedBy: ids.owner
      }))
    });
    grants = new PrismaPrincipalGrants(prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await prisma.org_invitations.deleteMany({});
    await prisma.user_org_roles.deleteMany({});
  });

  it('is NONE with no invitation and no membership', async () => {
    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'NONE' });
  });

  it('is PENDING with the invitation', async () => {
    const { id } = await invite();

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'PENDING', invitationId: id });
  });

  it('reads an invitation the gateway would refuse as none, and still finds a correct one sent later', async () => {
    await invite({ email: 'Principal@NDI.bt', createDateTime: new Date('2026-12-01T00:00:00Z') });
    const later = await invite({ createDateTime: new Date('2026-12-02T00:00:00Z') });

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'PENDING', invitationId: later.id });
  });

  it('takes the oldest invitation when the OWNER sent two', async () => {
    const first = await invite({ createDateTime: new Date('2026-12-01T00:00:00Z') });
    await invite({ createDateTime: new Date('2026-12-02T00:00:00Z') });

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'PENDING', invitationId: first.id });
  });

  it.each([
    ['answered', { status: 'accepted' }],
    ['rejected', { status: 'rejected' }],
    ['deleted', { deletedAt: new Date() }],
    ['for another role', { orgRoles: [randomUUID()] }],
    ['for VERIFIER and another role', { orgRoles: [ids.verifier, ids.member] }],
    ['for no role', { orgRoles: [] }],
    ['to the same email in another case', { email: 'Principal@NDI.bt' }],
    ['to another email', { email: 'someone@ndi.bt' }],
    ['to another organisation', { orgId: ids.other }]
  ])('is NONE when the invitation is %s', async (_name, over) => {
    await invite(over);

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'NONE' });
  });

  it('is MEMBER once the principal holds VERIFIER there, and then ignores any invitation', async () => {
    await invite();
    await prisma.user_org_roles.create({
      data: { userId: ids.principal, orgId: ids.authority, orgRoleId: ids.verifier }
    });

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'MEMBER' });
    expect(await grants.grantOf(ids.other, EMAIL)).toEqual({ state: 'NONE' });
  });

  it('is not MEMBER through an account whose email differs only in case', async () => {
    const lookalike = randomUUID();
    await prisma.user.create({ data: { id: lookalike, email: 'Principal@NDI.bt', isEmailVerified: true } });
    await prisma.user_org_roles.create({ data: { userId: lookalike, orgId: ids.authority, orgRoleId: ids.verifier } });

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'NONE' });
    await prisma.user.delete({ where: { id: lookalike } });
  });

  it('is not MEMBER for another role, or another account with VERIFIER', async () => {
    await prisma.user_org_roles.createMany({
      data: [
        { userId: ids.principal, orgId: ids.authority, orgRoleId: ids.member },
        { userId: ids.owner, orgId: ids.authority, orgRoleId: ids.verifier }
      ]
    });

    expect(await grants.grantOf(ids.authority, EMAIL)).toEqual({ state: 'NONE' });
  });
});
