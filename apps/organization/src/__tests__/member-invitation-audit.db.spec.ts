// Runs only with MEMBER_INVITATION_TEST_DB_URL set to a migrated throwaway database; rows are left behind, since audit records can't be deleted.
/* eslint-disable camelcase */
import { Logger } from '@nestjs/common';
import { PrismaClient, org_invitations } from '@prisma/client';
import { randomUUID } from 'crypto';
import { verifyChain } from '@credebl/audit-chain';
import { PrismaService } from '@credebl/prisma-service';
import { OrganizationRepository } from '../../repositories/organization.repository';

const url = process.env.MEMBER_INVITATION_TEST_DB_URL;

(url ? describe : describe.skip)('organisation member invitation audit — PostgreSQL', () => {
  let prisma: PrismaClient;
  let repo: OrganizationRepository;
  const inviter = randomUUID();
  const invitee = randomUUID();
  const roleId = randomUUID();
  let orgId: string;

  const auditOf = async (subjectId: string): Promise<{ action: string; actorId: string }[]> =>
    prisma.$queryRaw`
      SELECT "action", "actorId"::text AS "actorId" FROM "audit_event"
      WHERE "principalType" = 'ORGANISATION' AND "principalId" = ${orgId}::uuid AND "subjectId" = ${subjectId}
      ORDER BY "seq"`;

  const send = (email: string): Promise<org_invitations> => repo.createSendInvitation(email, orgId, inviter, [roleId]);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    repo = new OrganizationRepository(
      prisma as unknown as PrismaService,
      { error: jest.fn(), log: jest.fn() } as unknown as Logger,
      {} as never
    );
    await prisma.user.createMany({
      data: [
        { id: inviter, email: `inviter-${inviter}@ndi.bt` },
        { id: invitee, email: `invitee-${invitee}@ndi.bt` }
      ]
    });
    await prisma.org_roles.create({ data: { id: roleId, name: `member-${roleId}`, description: 'Member' } });
    orgId = (
      await prisma.organisation.create({
        data: { name: `Agency ${randomUUID().slice(0, 8)}`, createdBy: inviter, lastChangedBy: inviter }
      })
    ).id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('records the send and the acceptance, and the acceptance grants the roles in the same transaction', async () => {
    const sent = await send('accept@agency.gov.bt');
    await repo.acceptOrgInvitation(sent, invitee, [{ roleId }]);

    expect((await prisma.org_invitations.findUnique({ where: { id: sent.id } }))?.status).toBe('accepted');
    expect(await prisma.user_org_roles.count({ where: { userId: invitee, orgId, orgRoleId: roleId } })).toBe(1);
    expect(await auditOf(sent.id)).toEqual([
      { action: 'ORG_MEMBER_INVITATION_SENT', actorId: inviter },
      { action: 'ORG_MEMBER_INVITATION_ACCEPTED', actorId: invitee }
    ]);
  });

  it('refuses a second answer to the same invitation and records nothing more', async () => {
    const sent = await send('twice@agency.gov.bt');
    await repo.rejectOrgInvitation(sent, invitee);

    await expect(repo.acceptOrgInvitation(sent, invitee, [{ roleId }])).rejects.toThrow();
    expect(await auditOf(sent.id)).toEqual([
      { action: 'ORG_MEMBER_INVITATION_SENT', actorId: inviter },
      { action: 'ORG_MEMBER_INVITATION_REJECTED', actorId: invitee }
    ]);
  });

  it('never calls the identity provider for an invitation that is already answered', async () => {
    const sent = await send('answered@agency.gov.bt');
    await repo.rejectOrgInvitation(sent, invitee);
    const grantIdpRoles = jest.fn(async () => undefined);

    await expect(repo.acceptOrgInvitation(sent, invitee, [{ roleId }], grantIdpRoles)).rejects.toThrow();
    expect(grantIdpRoles).not.toHaveBeenCalled();
  });

  it('rolls the acceptance back when the identity provider refuses, leaving the invitation pending', async () => {
    const sent = await send('idp-refused@agency.gov.bt');
    const before = await prisma.user_org_roles.count({ where: { userId: invitee, orgId } });

    await expect(
      repo.acceptOrgInvitation(sent, invitee, [{ roleId }], async () => {
        throw new Error('Keycloak refused');
      })
    ).rejects.toThrow('Keycloak refused');

    expect((await prisma.org_invitations.findUnique({ where: { id: sent.id } }))?.status).toBe('pending');
    expect(await prisma.user_org_roles.count({ where: { userId: invitee, orgId } })).toBe(before);
    expect((await auditOf(sent.id)).map((e) => e.action)).toEqual(['ORG_MEMBER_INVITATION_SENT']);
  });

  it('keeps the revoke record after the invitation row is deleted', async () => {
    const sent = await send('revoke@agency.gov.bt');
    await repo.revokeOrgInvitation(sent, inviter);

    expect(await prisma.org_invitations.findUnique({ where: { id: sent.id } })).toBeNull();
    expect((await auditOf(sent.id)).map((e) => e.action)).toEqual([
      'ORG_MEMBER_INVITATION_SENT',
      'ORG_MEMBER_INVITATION_REVOKED'
    ]);
  });

  it("leaves the organisation's chain intact", async () => {
    expect(await verifyChain(prisma, 'ORGANISATION', orgId)).toMatchObject({ ok: true });
  });
});
