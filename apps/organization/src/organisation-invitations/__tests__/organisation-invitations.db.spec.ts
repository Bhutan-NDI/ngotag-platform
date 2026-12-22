/**
 * Kind O / Kind A invitations against a real, migrated PostgreSQL database.
 *
 * Skipped unless ORGANISATION_INVITATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so
 * point it only at a throwaway database, e.g.:
 *   docker run -d --rm --name oi-db --memory 256m -e POSTGRES_PASSWORD=check -e POSTGRES_DB=platform \
 *     -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DATABASE_URL=postgresql://postgres:check@127.0.0.1:55432/platform \
 *     POOL_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy --schema libs/prisma-service/prisma/schema.prisma
 *   ORGANISATION_INVITATIONS_TEST_DB_URL=$DATABASE_URL npx jest --runInBand organisation-invitations.db
 */
import { ConflictException, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '@credebl/prisma-service';
import { UserRepository } from '../../../../user/repositories/user.repository';
import { OrganizationRepository } from '../../../repositories/organization.repository';
import { OrganisationInvitationsService } from '../organisation-invitations.service';
import { PrismaOrganisationInvitationStore } from '../organisation-invitations.repository';
import { verifyChain } from '@credebl/audit-chain';
import {
  AnchoredIdentityCheck,
  ChainedInvitationAudit,
  MarkedRootAccountPolicy
} from '../organisation-invitations.adapters';
import { DesignationsService } from '../../designations/designations.service';
import { PrismaDesignationStore } from '../../designations/designations.repository';
import { RegisterInvitationDesignations } from '../../designations/invitation-designations.adapter';
import {
  InvitationActor,
  InvitationErrorCode,
  InvitationKind,
  InvitationStatus
} from '../organisation-invitations.types';

const url = process.env.ORGANISATION_INVITATIONS_TEST_DB_URL;
const ROOT_EMAIL = 'root@ndi.bt';

/** What a FOUNDATIONAL_ISSUER invitation brings (EW-FLOW5-SD §3.1). */
const DESIGNATION = {
  legalBasis: 'Companies Act of Bhutan 2016, section 4',
  scope: [
    { entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' },
    { entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }
  ]
};

const registerDesignations = (db: PrismaClient): RegisterInvitationDesignations =>
  new RegisterInvitationDesignations(
    new DesignationsService(
      new PrismaDesignationStore(db as unknown as PrismaService),
      new AnchoredIdentityCheck(db as unknown as PrismaService),
      { email: 'ndi-service@ndi.bt' }
    )
  );

(url ? describe : describe.skip)('organisation invitations — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: OrganisationInvitationsService;
  let store: PrismaOrganisationInvitationStore;
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    invitee: randomUUID(),
    adminRole: randomUUID(),
    adminOrg: randomUUID()
  };

  /** A confirmed identity (ADR-001): the user_identity_anchor record Confirm your identity writes. */
  const anchored = (userId: string): { userId: string; anchor: Buffer; keyVersion: string; verifiedName: string } => ({
    userId,
    anchor: randomBytes(32),
    keyVersion: 'test-key',
    verifiedName: 'Test Person'
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "organisation_invitations", "foundational_designation_scopes", "foundational_designations", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.root, email: ROOT_EMAIL, isEmailVerified: true, isRootAccount: true },
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true, firstName: 'Dorji' },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true, firstName: 'Pema' },
        { id: ids.invitee, email: 'Name@Agency.gov.bt', isEmailVerified: true }
      ]
    });
    await prisma.user_identity_anchor.createMany({
      data: [ids.dorji, ids.pema, ids.invitee].map(anchored)
    });
    await prisma.org_roles.create({
      data: { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' }
    });
    await prisma.organisation.create({
      data: { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.root, lastChangedBy: ids.root }
    });
    await prisma.user_org_roles.createMany({
      data: [ids.root, ids.dorji, ids.pema].map((userId) => ({ userId, orgRoleId: ids.adminRole, orgId: ids.adminOrg }))
    });

    store = new PrismaOrganisationInvitationStore(prisma as unknown as PrismaService);
    service = new OrganisationInvitationsService(
      store,
      new MarkedRootAccountPolicy(prisma as unknown as PrismaService),
      new AnchoredIdentityCheck(prisma as unknown as PrismaService),
      new ChainedInvitationAudit(),
      {
        invitationSent: async (): Promise<boolean> => true,
        inviterTold: async (): Promise<void> => undefined,
        approverTold: async (): Promise<void> => undefined
      },
      registerDesignations(prisma),
      { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const auditOf = async (subjectId: string): Promise<{ action: string; actorType: string; actorId: string | null }[]> =>
    prisma.$queryRaw`
      SELECT "action", "actorType", "actorId"::text AS "actorId" FROM "audit_event"
      WHERE "principalType" = 'ORGANISATION' AND "principalId" = ${ids.adminOrg}::uuid AND "subjectId" = ${subjectId}
      ORDER BY "seq"`;

  const actor = async (id: string): Promise<InvitationActor> => (await store.loadActor(id)) as InvitationActor;

  it('reads the root account from its isRootAccount flag, and knows none while none is marked', async () => {
    const policy = new MarkedRootAccountPolicy(prisma as unknown as PrismaService);
    expect((await actor(ids.root)).isRootAccount).toBe(true);
    expect((await actor(ids.dorji)).isRootAccount).toBe(false);
    expect((await store.listPlatformAdmins()).filter((a) => a.isRootAccount).map((a) => a.id)).toEqual([ids.root]);
    expect(await policy.isRootAccountKnown()).toBe(true);

    await prisma.user.update({ where: { id: ids.root }, data: { isRootAccount: false } });
    try {
      expect(await policy.isRootAccountKnown()).toBe(false);
      await expect(
        service.create(await actor(ids.dorji), { kind: InvitationKind.PLATFORM_ADMIN, email: 'unmarked@ndi.bt' })
      ).rejects.toMatchObject({ response: { code: 'INVITATION_SERVICE_UNAVAILABLE' } });
      expect(await prisma.organisation_invitations.count({ where: { email: 'unmarked@ndi.bt' } })).toBe(0);
    } finally {
      await prisma.user.update({ where: { id: ids.root }, data: { isRootAccount: true } });
    }
  });

  it("gives the audit store the transaction client only inside a transaction, and the admin organisation's id", async () => {
    expect(() => store.transactionClient()).toThrow();
    await store.transaction(async (tx) => {
      expect(tx.transactionClient()).toBeDefined();
      expect(await tx.platformAdminOrganisationId()).toBe(ids.adminOrg);
    });
  });

  it('lists the named and root Platform Admins from user_org_roles', async () => {
    expect((await store.listPlatformAdmins()).map((a) => a.id).sort()).toEqual([ids.root, ids.dorji, ids.pema].sort());
    expect(await store.isPlatformAdmin(ids.dorji)).toBe(true);
    expect(await store.isPlatformAdmin(ids.invitee)).toBe(false);
  });

  it('issues, approves and accepts a Kind A: the invitee becomes a Platform Admin (AC-14)', async () => {
    const { invitation } = await service.create(await actor(ids.dorji), {
      kind: InvitationKind.PLATFORM_ADMIN,
      email: 'name@agency.gov.bt'
    });
    expect(invitation.status).toBe(InvitationStatus.PENDING_APPROVAL);

    await service.approve(await actor(ids.pema), invitation.id);
    const view = await service.accept(await actor(ids.invitee), invitation.id);

    expect(view.status).toBe(InvitationStatus.ACCEPTED);
    expect(await store.isPlatformAdmin(ids.invitee)).toBe(true);
    expect(
      await prisma.organisation_invitations.findUnique({
        where: { id: invitation.id },
        select: { createdBy: true, approvedBy: true, acceptedBy: true }
      })
    ).toEqual({ createdBy: ids.dorji, approvedBy: ids.pema, acceptedBy: ids.invitee });
    expect(await auditOf(invitation.id)).toEqual([
      { action: 'ORGANISATION_INVITATION_CREATED', actorType: 'USER', actorId: ids.dorji },
      { action: 'ORGANISATION_INVITATION_APPROVED', actorType: 'USER', actorId: ids.pema },
      { action: 'ORGANISATION_INVITATION_ACCEPTED', actorType: 'USER', actorId: ids.invitee }
    ]);
    expect(await verifyChain(prisma, 'ORGANISATION', ids.adminOrg)).toMatchObject({ ok: true });
  });

  it('two concurrent requests for the same address record one live invitation (Annex C.3 backstop)', async () => {
    const dorji = await actor(ids.dorji);
    const results = await Promise.all(
      [1, 2, 3].map(() => service.create(dorji, { kind: InvitationKind.PLATFORM_ADMIN, email: 'race@ndi.bt' }))
    );

    expect(new Set(results.map((r) => r.invitation.id)).size).toBe(1);
    expect(await prisma.organisation_invitations.count({ where: { email: 'race@ndi.bt' } })).toBe(1);
    // The losing requests rolled back, so their audit records went with them.
    expect(await auditOf(results[0].invitation.id)).toHaveLength(1);
  });

  it('a lost update is refused: approving an invitation that has just been rejected changes nothing', async () => {
    const { invitation } = await service.create(await actor(ids.dorji), {
      kind: InvitationKind.ORGANISATION,
      email: 'registrar@moice.gov.bt',
      orgName: 'Registrar of Companies',
      purpose: 'FOUNDATIONAL_ISSUER' as never,
      ...DESIGNATION
    });
    await service.reject(await actor(ids.pema), invitation.id, 'Wrong agency');

    await expect(service.approve(await actor(ids.pema), invitation.id)).rejects.toThrow();
    expect((await store.findById(invitation.id))?.status).toBe(InvitationStatus.REJECTED);
  });

  it('the expiry job lists overdue invitations oldest first in batches, and two racing runs expire each once (E10)', async () => {
    const dorji = await actor(ids.dorji);
    const overdue: string[] = [];
    for (const n of [1, 2, 3]) {
      const { invitation } = await service.create(dorji, {
        kind: InvitationKind.PLATFORM_ADMIN,
        email: `expire-${n}@ndi.bt`
      });
      overdue.push(invitation.id);
    }
    await prisma.organisation_invitations.updateMany({
      where: { id: { in: overdue } },
      data: { approvalDeadline: new Date(Date.now() - 1000) }
    });

    expect((await store.listOverdue(new Date(), 2)).map((i) => i.id)).toEqual(overdue.slice(0, 2));

    const told = jest.fn(async (): Promise<void> => undefined);
    const job = new OrganisationInvitationsService(
      store,
      new MarkedRootAccountPolicy(prisma as unknown as PrismaService),
      new AnchoredIdentityCheck(prisma as unknown as PrismaService),
      new ChainedInvitationAudit(),
      {
        invitationSent: async (): Promise<boolean> => true,
        inviterTold: told,
        approverTold: async (): Promise<void> => undefined
      },
      registerDesignations(prisma),
      { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger
    );
    const [first, second] = await Promise.all([job.expireOverdue(new Date()), job.expireOverdue(new Date())]);

    expect(first + second).toBe(3);
    expect(told).toHaveBeenCalledTimes(3);
    const statuses = await prisma.organisation_invitations.findMany({
      where: { id: { in: overdue } },
      select: { status: true }
    });
    expect(statuses.map((r) => r.status)).toEqual(['EXPIRED', 'EXPIRED', 'EXPIRED']);
    for (const id of overdue) {
      expect((await auditOf(id)).filter((e) => 'ORGANISATION_INVITATION_EXPIRED' === e.action)).toEqual([
        { action: 'ORGANISATION_INVITATION_EXPIRED', actorType: 'SYSTEM', actorId: null }
      ]);
    }
    expect(await verifyChain(prisma, 'ORGANISATION', ids.adminOrg)).toMatchObject({ ok: true });
    expect(await job.expireOverdue(new Date())).toBe(0);
  });

  it('lists for Platform Admins newest first, filtered and paged; resend and revoke pass the table rules', async () => {
    const dorji = await actor(ids.dorji);
    const pema = await actor(ids.pema);
    const first = (await service.create(dorji, { kind: InvitationKind.PLATFORM_ADMIN, email: 'list-1@ndi.bt' }))
      .invitation;
    const second = (await service.create(dorji, { kind: InvitationKind.PLATFORM_ADMIN, email: 'list-2@ndi.bt' }))
      .invitation;
    await service.approve(pema, second.id);

    const queue = await service.listForPlatform(pema, { status: 'PENDING_APPROVAL', kind: 'PLATFORM_ADMIN' });
    expect(queue.items.map((i) => i.id)).toContain(first.id);
    expect(queue.items.map((i) => i.id)).not.toContain(second.id);
    expect(queue.items.every((i) => 'PENDING_APPROVAL' === i.status)).toBe(true);

    const all = await service.listForPlatform(pema, { pageSize: 1 });
    expect(all.items).toHaveLength(1);
    expect(all.totalItems).toBe(await prisma.organisation_invitations.count());
    expect(all.items[0].id).toBe(
      (await prisma.organisation_invitations.findFirst({ orderBy: [{ createDateTime: 'desc' }, { id: 'desc' }] }))?.id
    );

    expect((await service.resend(dorji, second.id)).invitation.status).toBe(InvitationStatus.PENDING);
    expect((await service.revoke(pema, second.id, 'Wrong address')).status).toBe(InvitationStatus.REVOKED);
    expect((await service.revoke(dorji, first.id, undefined)).status).toBe(InvitationStatus.REVOKED);
    expect(
      await prisma.organisation_invitations.findUnique({
        where: { id: second.id },
        select: { status: true, revokedBy: true, revokeReason: true }
      })
    ).toEqual({ status: 'REVOKED', revokedBy: ids.pema, revokeReason: 'Wrong address' });
  });

  it('AC-26: deleting a user an invitation names is refused with a clear error, rows unchanged', async () => {
    const users = new UserRepository(prisma as unknown as PrismaService, { error: jest.fn() } as unknown as Logger);

    await expect(users.deleteUserAndRelatedData(ids.dorji)).rejects.toBeInstanceOf(ConflictException);
    expect(await prisma.user.count({ where: { id: ids.dorji } })).toBe(1);
  });

  it('deleting an organisation an invitation brought on is refused with a clear error, rows unchanged', async () => {
    const agency = randomUUID();
    await prisma.organisation.create({
      data: { id: agency, name: 'Department of Revenue', createdBy: ids.dorji, lastChangedBy: ids.dorji }
    });
    const { invitation } = await service.create(await actor(ids.dorji), {
      kind: InvitationKind.ORGANISATION,
      email: 'revenue@mof.gov.bt',
      orgName: 'Department of Revenue',
      purpose: 'BUSINESS_REGISTRATION' as never
    });
    // FLOW-ORG-02 sets registeredOrgId once the agency is set up; it isn't built yet.
    await prisma.organisation_invitations.update({ where: { id: invitation.id }, data: { registeredOrgId: agency } });
    const organisations = new OrganizationRepository(
      prisma as unknown as PrismaService,
      { error: jest.fn() } as unknown as Logger,
      {} as never
    );

    expect(await organisations.countInvitationsNamingOrg(agency)).toBe(1);
    const refusal = await organisations.deleteOrg(agency).catch((error) => error);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect(refusal.message).toMatch(/brought on by an invitation/);
    expect(await prisma.organisation.count({ where: { id: agency } })).toBe(1);
    expect(
      await prisma.organisation_invitations.findUnique({
        where: { id: invitation.id },
        select: { registeredOrgId: true }
      })
    ).toEqual({ registeredOrgId: agency });
  });
  describe('a foundational-issuer invitation and its designation (Kind N, EW-FLOW5-SD §3.1)', () => {
    const designationOf = async (invitationId: string): Promise<Record<string, unknown>> => {
      const { designationId } = await prisma.organisation_invitations.findUniqueOrThrow({
        where: { id: invitationId },
        select: { designationId: true }
      });
      return prisma.foundational_designations.findUniqueOrThrow({
        where: { id: designationId },
        include: { scope: { select: { entityType: true, credentialType: true }, orderBy: { entityType: 'asc' } } }
      });
    };
    const issue = async (email: string): Promise<string> =>
      (
        await service.create(await actor(ids.dorji), {
          kind: InvitationKind.ORGANISATION,
          email,
          orgName: 'Office of the Registrar of Companies',
          purpose: 'FOUNDATIONAL_ISSUER' as never,
          ...DESIGNATION
        })
      ).invitation.id;

    it('issue, approve and accept write the designation through its own tables, PENDING to the end', async () => {
      const id = await issue('Name@Agency.gov.bt');
      expect(await designationOf(id)).toMatchObject({
        kind: 'NEW_ORGANISATION',
        status: 'PENDING',
        createdBy: ids.dorji,
        legalBasis: DESIGNATION.legalBasis,
        scope: DESIGNATION.scope,
        approvedBy: null
      });

      await service.approve(await actor(ids.pema), id);
      expect(await designationOf(id)).toMatchObject({ status: 'PENDING', approvedBy: ids.pema, acceptedBy: null });

      await service.accept(await actor(ids.invitee), id);
      expect(await designationOf(id)).toMatchObject({
        status: 'PENDING',
        approvedBy: ids.pema,
        acceptedBy: ids.invitee,
        approvedAt: expect.any(Date),
        acceptedAt: expect.any(Date)
      });
    });

    it('a refusal withdraws it as REFUSED, with the reason and who refused, and the table then refuses any change', async () => {
      const id = await issue('refused@cra.gov.bt');
      await service.reject(await actor(ids.pema), id, 'Wrong agency');

      const designation = await designationOf(id);
      expect(designation).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'REFUSED',
        reason: 'Wrong agency',
        withdrawnBy: ids.pema
      });
      await expect(
        prisma.foundational_designations.update({
          where: { id: designation.id as string },
          data: { status: 'PENDING' }
        })
      ).rejects.toThrow(/withdrawn and cannot change/);
    });

    it('an expiry withdraws it by no one, reason INVITATION_EXPIRED (D18)', async () => {
      const id = await issue('expired@cra.gov.bt');
      await prisma.organisation_invitations.update({
        where: { id },
        data: { approvalDeadline: new Date(Date.now() - 1000) }
      });
      await service.expireOverdue(new Date());

      expect(await designationOf(id)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'INVITATION_EXPIRED',
        reason: null,
        withdrawnBy: null,
        lastChangedBy: ids.dorji
      });
    });

    it('a revoke with no reason given withdraws it as INVITATION_REVOKED, by the admin who revoked', async () => {
      const id = await issue('revoked@cra.gov.bt');
      await service.revoke(await actor(ids.dorji), id, undefined);

      expect(await designationOf(id)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'INVITATION_REVOKED',
        reason: null,
        withdrawnBy: ids.dorji
      });
    });

    it('a decline withdraws it as INVITATION_DECLINED, by the official, with no reason asked', async () => {
      const id = await issue('Name@Agency.gov.bt');
      await service.approve(await actor(ids.pema), id);
      await service.decline(await actor(ids.invitee), id);

      expect(await designationOf(id)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'INVITATION_DECLINED',
        reason: null,
        withdrawnBy: ids.invitee
      });
    });

    it('an invitation void at acceptance withdraws it as INVITATION_VOID, by no one', async () => {
      const id = await issue('Name@Agency.gov.bt');
      await service.approve(await actor(ids.pema), id);
      await prisma.user_org_roles.deleteMany({ where: { userId: ids.dorji, orgId: ids.adminOrg } });
      try {
        await expect(service.accept(await actor(ids.invitee), id)).rejects.toMatchObject({
          response: { code: InvitationErrorCode.E6_VOID }
        });
      } finally {
        await prisma.user_org_roles.create({
          data: { userId: ids.dorji, orgRoleId: ids.adminRole, orgId: ids.adminOrg }
        });
      }

      expect(await designationOf(id)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'INVITATION_VOID',
        reason: null,
        withdrawnBy: null,
        acceptedBy: null
      });
    });

    it('deleting an official named only on a designation (they declined) is refused with a clear error', async () => {
      const official = randomUUID();
      await prisma.user.create({ data: { id: official, email: 'decliner@cra.gov.bt', isEmailVerified: true } });
      await prisma.user_identity_anchor.create({ data: anchored(official) });
      const id = await issue('decliner@cra.gov.bt');
      await service.approve(await actor(ids.pema), id);
      await service.decline(await actor(official), id);
      const users = new UserRepository(prisma as unknown as PrismaService, { error: jest.fn() } as unknown as Logger);

      const refusal = await users.deleteUserAndRelatedData(official).catch((error) => error);
      expect(refusal).toBeInstanceOf(ConflictException);
      expect(refusal.message).toMatch(/foundational-issuer designation/);
      expect(await prisma.user.count({ where: { id: official } })).toBe(1);
    });

    it('the foreign key refuses a designation id that names nothing, and one designation has one invitation', async () => {
      const first = await issue('first@cra.gov.bt');
      const second = await issue('second@cra.gov.bt');
      const { designationId } = await prisma.organisation_invitations.findUniqueOrThrow({ where: { id: first } });

      await expect(
        prisma.organisation_invitations.update({ where: { id: second }, data: { designationId: randomUUID() } })
      ).rejects.toThrow(/designationId_fkey|Foreign key/i);
      await expect(
        prisma.organisation_invitations.update({ where: { id: second }, data: { designationId } })
      ).rejects.toThrow(/Unique constraint/i);
    });
  });
});
