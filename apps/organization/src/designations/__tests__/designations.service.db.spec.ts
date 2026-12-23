/**
 * The designation register service, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts for one way to make it).
 */
import { ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { ResponseMessages } from '@credebl/common/response-messages';
import { PrismaService } from '@credebl/prisma-service';
import { randomBytes, randomUUID } from 'crypto';
import { OrganizationRepository } from '../../../repositories/organization.repository';
import { AgentServiceRepository } from '../../../../agent-service/src/repositories/agent-service.repository';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { RegisterInvitationDesignations } from '../invitation-designations.adapter';
import { DesignationWithdrawalReason } from '../../organisation-invitations/organisation-invitations.types';
import {
  DesignationError,
  DesignationErrorCode,
  DesignationKind,
  DesignationStatus,
  DesignationWithdrawReason
} from '../designations.types';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [
  { entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' },
  { entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }
];
const PRINCIPAL = 'ndi-service@ndi.bt';
const ACTIVATION = { publishingDid: 'did:ethr:0x1234', didMethodAtActivation: 'ethr', trustRegistryEntryId: 7 };

(url ? describe : describe.skip)('designation register service — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: DesignationsService;
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    outsider: randomUUID(),
    bare: randomUUID(),
    newOwner: randomUUID(),
    officer: randomUUID(),
    member: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    memberRole: randomUUID(),
    verifierRole: randomUUID(),
    principal: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID()
  };

  const refused = async (work: Promise<unknown>, code: DesignationErrorCode): Promise<DesignationError> => {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(DesignationError);
    expect((error as DesignationError).code).toBe(code);
    return error as DesignationError;
  };

  const auditOf = async (subjectId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ action: string }[]>`
        SELECT "action" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`
    ).map((row) => row.action);

  const propose = (
    extra?: Record<string, unknown>,
    join?: Parameters<DesignationsService['propose']>[1]
  ): ReturnType<DesignationsService['propose']> =>
    service.propose(
      {
        kind: DesignationKind.EXISTING_ORGANISATION,
        proposedBy: ids.dorji,
        legalBasis: 'Companies Act of Bhutan 2016, section 4',
        scope: SCOPE,
        orgId: ids.authority,
        ...(extra ?? {})
      },
      join
    );

  const accepted = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const { id } = await propose(extra);
    await service.approve(id, ids.pema);
    await service.accept(id, ids.officer);
    return id;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "org_invitations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.root, email: 'root@ndi.bt', isEmailVerified: true, isRootAccount: true },
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true },
        { id: ids.outsider, email: 'outsider@ndi.bt', isEmailVerified: true },
        { id: ids.officer, email: 'officer@agency.bt', isEmailVerified: true },
        { id: ids.member, email: 'member@agency.bt', isEmailVerified: true },
        { id: ids.bare, email: 'bare@ndi.bt', isEmailVerified: true },
        { id: ids.newOwner, email: 'new-owner@agency.bt', isEmailVerified: true },
        { id: ids.principal, email: PRINCIPAL, isEmailVerified: true }
      ]
    });
    await prisma.user_identity_anchor.createMany({
      data: [ids.dorji, ids.pema, ids.officer].map((userId) => ({
        userId,
        anchor: randomBytes(32),
        keyVersion: 'test-key',
        verifiedName: 'Test Person'
      }))
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' },
        { id: ids.ownerRole, name: 'owner', description: 'Owner' },
        { id: ids.memberRole, name: 'member', description: 'Member' },
        { id: ids.verifierRole, name: 'verifier', description: 'Verifier' }
      ]
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.root, lastChangedBy: ids.root },
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer },
        { id: ids.other, name: 'Other Registry', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [
        ...[ids.root, ids.dorji, ids.pema, ids.bare].map((userId) => ({
          userId,
          orgRoleId: ids.adminRole,
          orgId: ids.adminOrg
        })),
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.other },
        { userId: ids.newOwner, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.member, orgRoleId: ids.memberRole, orgId: ids.authority }
      ]
    });
    const db = prisma as unknown as PrismaService;
    service = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), {
      email: PRINCIPAL
    });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "org_invitations" CASCADE'
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe('propose', () => {
    it('records a PENDING designation with its scope and an audit entry', async () => {
      const created = await propose();
      expect(created).toMatchObject({
        kind: 'EXISTING_ORGANISATION',
        status: 'PENDING',
        holderType: 'ORGANISATION',
        orgId: ids.authority,
        createdBy: ids.dorji,
        approvedBy: null
      });
      expect(created.scope).toEqual([...SCOPE].sort((a, b) => a.entityType.localeCompare(b.entityType)));
      expect(await auditOf(created.id)).toEqual(['DESIGNATION_PROPOSED']);
    });

    it('refuses anyone who is not a Platform Admin', async () => {
      await refused(propose({ proposedBy: ids.outsider }), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await refused(propose({ proposedBy: randomUUID() }), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it.each([
      ['Kind E without its organisation', { orgId: null }, DesignationErrorCode.ORGANISATION_REQUIRED],
      ['Kind N with an organisation', { kind: DesignationKind.NEW_ORGANISATION }, DesignationErrorCode.INVALID_REQUEST],
      ['an empty legal basis', { legalBasis: '   ' }, DesignationErrorCode.INVALID_REQUEST],
      ['an empty scope', { scope: [] }, DesignationErrorCode.INVALID_REQUEST],
      [
        'a scope pair twice',
        { scope: [SCOPE[0], { ...SCOPE[0], entityType: ` ${SCOPE[0].entityType} ` }] },
        DesignationErrorCode.INVALID_REQUEST
      ],
      [
        'a blank credential type',
        { scope: [{ entityType: 'X', credentialType: ' ' }] },
        DesignationErrorCode.INVALID_REQUEST
      ],
      ['an unknown kind', { kind: 'OTHER' }, DesignationErrorCode.INVALID_REQUEST]
    ])('refuses %s', async (_name, extra, code) => {
      await refused(propose(extra), code);
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it('refuses a scope of 11 distinct credential types, and counts a repeated one once (AC-24)', async () => {
      const pair = (n: number, entityType = `ENTITY_${n}`): { entityType: string; credentialType: string } => ({
        entityType,
        credentialType: `Credential${n}`
      });
      await refused(
        propose({ scope: Array.from({ length: 11 }, (_, n) => pair(n)) }),
        DesignationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES
      );
      const ten = Array.from({ length: 10 }, (_, n) => pair(n));
      const created = await propose({ scope: [...ten, { entityType: 'ANOTHER', credentialType: 'Credential0' }] });
      expect(created.scope).toHaveLength(11);
    });
  });

  describe('identity anchor (ADR-001)', () => {
    it('refuses an unanchored account to propose, approve or accept', async () => {
      await refused(propose({ proposedBy: ids.bare }), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      const { id } = await propose();
      await refused(service.approve(id, ids.bare), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      await service.approve(id, ids.pema);
      await refused(service.accept(id, ids.newOwner), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect((await service.get(id)).acceptedBy).toBeNull();
    });
  });

  describe('approve', () => {
    it('lets a second Platform Admin approve, and records who and when', async () => {
      const { id } = await propose();
      const approved = await service.approve(id, ids.pema);
      expect(approved).toMatchObject({ status: 'PENDING', approvedBy: ids.pema });
      expect(approved.approvedAt).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED']);
    });

    it('refuses the proposer, and keeps the refusal in the audit log (AC-06)', async () => {
      const { id } = await propose();
      await refused(service.approve(id, ids.dorji), DesignationErrorCode.SELF_APPROVAL);
      expect((await service.get(id)).approvedBy).toBeNull();
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_SELF_APPROVAL_REFUSED']);
    });

    it('refuses the NDI root account, a non-admin, and a second approval', async () => {
      const { id } = await propose();
      await refused(service.approve(id, ids.root), DesignationErrorCode.ROOT_CANNOT_APPROVE);
      await refused(service.approve(id, ids.outsider), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await service.approve(id, ids.pema);
      await refused(service.approve(id, ids.pema), DesignationErrorCode.WRONG_STATE);
    });

    it('does not wait on the caller’s audit lock when a joined self-approval is refused', async () => {
      let elapsed = Infinity;
      await prisma
        .$transaction(async (tx) => {
          const { id } = await propose({}, { tx: tx as never });
          const started = Date.now();
          await refused(service.approve(id, ids.dorji, { tx: tx as never }), DesignationErrorCode.SELF_APPROVAL);
          elapsed = Date.now() - started;
          throw new Error('caller rolls back');
        })
        .catch(() => undefined);
      expect(elapsed).toBeLessThan(2000);
    }, 15000);

    it('refuses an unknown designation', async () => {
      await refused(service.approve(randomUUID(), ids.pema), DesignationErrorCode.NOT_FOUND);
    });
  });

  describe('accept', () => {
    it('needs approval first', async () => {
      const { id } = await propose();
      await refused(service.accept(id, ids.officer), DesignationErrorCode.NOT_APPROVED);
    });

    it('needs an owner of the organisation', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      await refused(service.accept(id, ids.member), DesignationErrorCode.NOT_AN_OWNER);
      await refused(service.accept(id, ids.outsider), DesignationErrorCode.NOT_AN_OWNER);
      const { designation: accepted } = await service.accept(id, ids.officer);
      expect(accepted).toMatchObject({ acceptedBy: ids.officer });
      await refused(service.accept(id, ids.officer), DesignationErrorCode.WRONG_STATE);
      expect(await auditOf(id)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_APPROVED',
        'DESIGNATION_ACCEPTED',
        'DESIGNATION_NDI_ACCESS_GRANTED'
      ]);
    });

    it.each([
      [
        'for VERIFIER and another role',
        (): Record<string, unknown> => ({ orgRoles: [ids.verifierRole, ids.memberRole] })
      ],
      ['to the address in another case', (): Record<string, unknown> => ({ email: PRINCIPAL.toUpperCase() })]
    ])('still issues it when a pending invitation is %s, which step 4 cannot accept', async (_what, extra) => {
      await prisma.org_invitations.create({
        data: {
          email: PRINCIPAL,
          userId: ids.officer,
          orgId: ids.authority,
          orgRoles: [ids.verifierRole],
          status: 'pending',
          createdBy: ids.officer,
          lastChangedBy: ids.officer,
          ...extra()
        }
      });
      const { id } = await propose();
      await service.approve(id, ids.pema);

      const { invitationId } = await service.accept(id, ids.officer);

      expect(invitationId).not.toBeNull();
      expect(await prisma.org_invitations.findUniqueOrThrow({ where: { id: invitationId } })).toMatchObject({
        email: PRINCIPAL,
        orgRoles: [ids.verifierRole],
        status: 'pending'
      });
    });

    it("issues NDI's principal a VERIFIER invitation from the owner, in the same change (A2, S5)", async () => {
      const id = await accepted();
      const grants = await prisma.org_invitations.findMany({ where: { orgId: ids.authority } });
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        email: PRINCIPAL,
        userId: ids.officer,
        createdBy: ids.officer,
        status: 'pending',
        orgRoles: [ids.verifierRole]
      });
      const [entry] = await prisma.$queryRaw<{ principalId: string; action: string }[]>`
        SELECT "principalId", "action" FROM "audit_event" WHERE "subjectId" = ${grants[0].id}`;
      expect(entry).toEqual({ principalId: ids.authority, action: 'ORG_MEMBER_INVITATION_SENT' });
      // A second designation for the same organisation reuses the grant rather than inviting twice.
      const again = await accepted();
      expect(again).not.toBe(id);
      expect(await prisma.org_invitations.count({ where: { orgId: ids.authority } })).toBe(1);
    });

    it('records nothing, not even the acceptance, for an unanchored owner (AC-14a)', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      await refused(service.accept(id, ids.newOwner), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect((await service.get(id)).acceptedBy).toBeNull();
      expect(await prisma.org_invitations.count()).toBe(0);
    });

    it('waits for a Kind N organisation to be linked, then links it once', async () => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await service.approve(id, ids.pema);
      await refused(service.accept(id, ids.officer), DesignationErrorCode.ORGANISATION_REQUIRED);
      const linked = await service.linkOrganisation(id, ids.authority, ids.officer);
      expect(linked.orgId).toBe(ids.authority);
      await refused(service.linkOrganisation(id, ids.other, ids.officer), DesignationErrorCode.WRONG_STATE);
      await service.accept(id, ids.officer);
    });

    it('does not link a Kind E designation', async () => {
      const { id } = await propose();
      await refused(service.linkOrganisation(id, ids.other, ids.officer), DesignationErrorCode.WRONG_STATE);
    });
  });

  describe('activate', () => {
    it('refuses until approved and accepted (E1)', async () => {
      const { id } = await propose();
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.NOT_APPROVED);
      await service.approve(id, ids.pema);
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it("refuses an accepted designation whose owner's grant is gone, and adds no member itself (E1, AC-11)", async () => {
      const id = await accepted();
      await prisma.org_invitations.updateMany({ where: { email: PRINCIPAL }, data: { status: 'rejected' } });
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect((await service.get(id)).status).toBe('PENDING');
      expect(await prisma.org_invitations.count({ where: { status: 'pending' } })).toBe(0);
      expect(await prisma.user_org_roles.count({ where: { orgId: ids.authority, orgRoleId: ids.verifierRole } })).toBe(
        0
      );
    });

    it('activates, recording what was observed and who proposed, approved and accepted it', async () => {
      const id = await accepted();
      const active = await service.activate(id, { ...ACTIVATION, checksPassed: ['P2', 'P6'] }, ids.dorji);
      expect(active).toMatchObject({
        status: 'ACTIVE',
        publishingDid: ACTIVATION.publishingDid,
        didMethodAtActivation: 'ethr',
        trustRegistryEntryId: 7
      });
      expect(active.activatedAt).toBeInstanceOf(Date);
      expect(active.effectiveFrom).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_APPROVED',
        'DESIGNATION_ACCEPTED',
        'DESIGNATION_NDI_ACCESS_GRANTED',
        'DESIGNATION_ACTIVATED'
      ]);
      const [row] = await prisma.$queryRaw<{ detail: Record<string, unknown> }[]>`
        SELECT "detail" FROM "audit_event" WHERE "subjectId" = ${id} AND "action" = 'DESIGNATION_ACTIVATED'`;
      expect(row.detail).toMatchObject({
        proposedBy: ids.dorji,
        approvedBy: ids.pema,
        acceptedBy: ids.officer,
        checksPassed: ['P2', 'P6']
      });
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.WRONG_STATE);
    });

    it('refuses a second authority for an entity type already held, naming the incumbent (E5, AC-08)', async () => {
      const first = await accepted();
      await service.activate(first, ACTIVATION, ids.dorji);
      const { id: second } = await propose({
        orgId: ids.other,
        scope: [{ entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }]
      });
      await service.approve(second, ids.pema);
      await service.accept(second, ids.officer);
      const error = await refused(service.activate(second, ACTIVATION, ids.dorji), DesignationErrorCode.ALREADY_ACTIVE);
      expect(error.incumbent).toMatchObject({
        designationId: first,
        orgId: ids.authority,
        organisationName: 'Royal Registry',
        entityType: 'PUBLIC_LIMITED_COMPANY'
      });
      expect(error.message).toContain('Royal Registry');
      expect((await service.get(second)).status).toBe('PENDING');
    });

    it('lets a second authority activate for a different entity type', async () => {
      await service.activate(await accepted(), ACTIVATION, ids.dorji);
      const other = await accepted({
        orgId: ids.other,
        scope: [{ entityType: 'SOCIETY', credentialType: 'SocietyRegistration' }]
      });
      expect((await service.activate(other, ACTIVATION, ids.dorji)).status).toBe('ACTIVE');
    });

    it('lets only one of two concurrent activations for the same entity type succeed', async () => {
      const scope = [{ entityType: 'COOPERATIVE', credentialType: 'CooperativeRegistration' }];
      const a = await accepted({ scope });
      const b = await accepted({ orgId: ids.other, scope });
      const results = await Promise.allSettled([
        service.activate(a, ACTIVATION, ids.dorji),
        service.activate(b, ACTIVATION, ids.dorji)
      ]);
      expect(results.filter((r) => 'fulfilled' === r.status)).toHaveLength(1);
      const lost = results.find((r) => 'rejected' === r.status) as PromiseRejectedResult;
      expect((lost.reason as DesignationError).code).toBe(DesignationErrorCode.ALREADY_ACTIVE);
      expect(await prisma.foundational_designations.count({ where: { status: 'ACTIVE' } })).toBe(1);
    });
  });

  describe('withdraw', () => {
    const byAdmin = { withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI, withdrawnBy: ids.pema };

    it('lets a Platform Admin withdraw a pending designation with a reason, and records both (AC-12)', async () => {
      const { id } = await propose();
      const withdrawn = await service.withdraw(id, { ...byAdmin, reason: 'The organisation never registered' });
      expect(withdrawn).toMatchObject({
        status: 'WITHDRAWN',
        withdrawnBy: ids.pema,
        withdrawReason: 'WITHDRAWN_BY_NDI',
        reason: 'The organisation never registered'
      });
      expect(withdrawn.withdrawnAt).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_WITHDRAWN']);
    });

    it('refuses a withdrawal without a reason, and leaves the designation as it was', async () => {
      const { id } = await propose();
      await refused(service.withdraw(id, byAdmin), DesignationErrorCode.REASON_REQUIRED);
      await refused(service.withdraw(id, { ...byAdmin, reason: '  ' }), DesignationErrorCode.REASON_REQUIRED);
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it('refuses a non-admin, a missing actor, and an unrecognised reason', async () => {
      const { id } = await propose();
      await refused(
        service.withdraw(id, { ...byAdmin, withdrawnBy: ids.outsider, reason: 'No' }),
        DesignationErrorCode.NOT_A_PLATFORM_ADMIN
      );
      await refused(
        service.withdraw(id, { ...byAdmin, withdrawnBy: null, reason: 'No' }),
        DesignationErrorCode.INVALID_REQUEST
      );
      await refused(
        service.withdraw(id, { ...byAdmin, withdrawReason: 'OTHER' as DesignationWithdrawReason, reason: 'No' }),
        DesignationErrorCode.INVALID_REQUEST
      );
    });

    it('lets only an owner of the organisation decline (A2)', async () => {
      const { id } = await propose();
      const declined = { withdrawReason: DesignationWithdrawReason.DECLINED, reason: 'Not our remit' };
      await refused(service.withdraw(id, { ...declined, withdrawnBy: ids.member }), DesignationErrorCode.NOT_AN_OWNER);
      await refused(
        service.withdraw(id, { ...declined, withdrawnBy: ids.outsider }),
        DesignationErrorCode.NOT_AN_OWNER
      );
      await refused(service.withdraw(id, { ...declined, withdrawnBy: ids.pema }), DesignationErrorCode.NOT_AN_OWNER);
      expect((await service.get(id)).status).toBe('PENDING');
      expect(await service.withdraw(id, { ...declined, withdrawnBy: ids.officer })).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'DECLINED',
        withdrawnBy: ids.officer
      });
    });

    it('refuses a decline before the organisation is known', async () => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await refused(
        service.withdraw(id, {
          withdrawReason: DesignationWithdrawReason.DECLINED,
          reason: 'No',
          withdrawnBy: ids.officer
        }),
        DesignationErrorCode.NOT_AN_OWNER
      );
    });

    it('lets only a second Platform Admin refuse (E12)', async () => {
      const { id } = await propose();
      const refusal = { withdrawReason: DesignationWithdrawReason.REFUSED, reason: 'Basis not shown' };
      await refused(
        service.withdraw(id, { ...refusal, withdrawnBy: ids.outsider }),
        DesignationErrorCode.NOT_A_PLATFORM_ADMIN
      );
      await refused(
        service.withdraw(id, { ...refusal, withdrawnBy: ids.officer }),
        DesignationErrorCode.NOT_A_PLATFORM_ADMIN
      );
      await refused(service.withdraw(id, { ...refusal, withdrawnBy: ids.dorji }), DesignationErrorCode.SELF_APPROVAL);
      await refused(
        service.withdraw(id, { ...refusal, withdrawnBy: ids.root }),
        DesignationErrorCode.ROOT_CANNOT_APPROVE
      );
      expect((await service.get(id)).status).toBe('PENDING');
      expect(await service.withdraw(id, { ...refusal, withdrawnBy: ids.pema })).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'REFUSED',
        withdrawnBy: ids.pema
      });
    });

    it('lets an expired invitation end its designation with no actor (E6)', async () => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      const withdrawn = await service.withdraw(id, { withdrawReason: DesignationWithdrawReason.INVITATION_EXPIRED });
      expect(withdrawn).toMatchObject({ status: 'WITHDRAWN', withdrawnBy: null, withdrawReason: 'INVITATION_EXPIRED' });
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_WITHDRAWN']);
    });

    it('is terminal: nothing more happens to a withdrawn designation, and an ACTIVE one is not withdrawn here', async () => {
      const id = await accepted();
      await service.withdraw(id, { ...byAdmin, reason: 'Stale' });
      await refused(service.withdraw(id, { ...byAdmin, reason: 'Again' }), DesignationErrorCode.WRONG_STATE);
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.WRONG_STATE);
      await refused(service.approve(id, ids.pema), DesignationErrorCode.WRONG_STATE);

      const live = await accepted();
      await service.activate(live, ACTIVATION, ids.dorji);
      await refused(service.withdraw(live, { ...byAdmin, reason: 'Stale' }), DesignationErrorCode.WRONG_STATE);
      expect((await service.get(live)).status).toBe('ACTIVE');
    });

    it('ends an overlapping designation while the incumbent stays ACTIVE (E5, A3)', async () => {
      const first = await accepted();
      const second = await accepted({ orgId: ids.other });
      await service.activate(first, ACTIVATION, ids.dorji);
      await refused(service.activate(second, ACTIVATION, ids.dorji), DesignationErrorCode.ALREADY_ACTIVE);
      await service.withdraw(second, { ...byAdmin, reason: 'Overlaps an incumbent' });
      expect((await service.get(first)).status).toBe('ACTIVE');
    });
  });

  describe('decline (A2, SCR-DSG-03)', () => {
    it("ends it WITHDRAWN with the officer's reason, and grants nothing (AC-13)", async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      const declined = await service.decline(id, ids.officer, '  Not within our mandate  ');
      expect(declined).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'DECLINED',
        reason: 'Not within our mandate',
        withdrawnBy: ids.officer,
        acceptedBy: null
      });
      expect(await prisma.org_invitations.count()).toBe(0);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED', 'DESIGNATION_WITHDRAWN']);
    });

    it("declines a second Kind E designation for an organisation that already granted NDI's access", async () => {
      await accepted();
      const { id } = await propose();
      await service.approve(id, ids.pema);
      expect(await service.decline(id, ids.officer, 'One is enough')).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'DECLINED',
        acceptedBy: null
      });
      expect(await prisma.org_invitations.count({ where: { orgId: ids.authority } })).toBe(1);
    });

    it('refuses before approval, without a reason, from a non-owner, unanchored, or once accepted', async () => {
      const { id } = await propose();
      await refused(service.decline(id, ids.officer, 'No'), DesignationErrorCode.NOT_APPROVED);
      await service.approve(id, ids.pema);
      await refused(service.decline(id, ids.officer, '  '), DesignationErrorCode.INVALID_REQUEST);
      await refused(service.decline(id, ids.member, 'No'), DesignationErrorCode.NOT_AN_OWNER);
      await refused(service.decline(id, ids.newOwner, 'No'), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      await service.accept(id, ids.officer);
      await refused(service.decline(id, ids.officer, 'No'), DesignationErrorCode.WRONG_STATE);
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it('lets only one of a concurrent accept and decline go through', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      const results = await Promise.allSettled([
        service.accept(id, ids.officer),
        service.decline(id, ids.officer, 'No')
      ]);
      expect(results.filter((r) => 'fulfilled' === r.status)).toHaveLength(1);
      const after = await service.get(id);
      const invitations = await prisma.org_invitations.count();
      expect('WITHDRAWN' === after.status ? 0 : 1).toBe(invitations);
    });
  });

  describe("NDI's access, as activation reads it", () => {
    const store = (): PrismaDesignationStore => new PrismaDesignationStore(prisma as unknown as PrismaService);
    const granted = (): Promise<boolean> => store().ndiAccessGranted(ids.authority, PRINCIPAL);
    const invite = (extra: Record<string, unknown> = {}): Promise<unknown> =>
      prisma.org_invitations.create({
        data: {
          email: PRINCIPAL,
          userId: ids.officer,
          orgId: ids.authority,
          orgRoles: [ids.verifierRole],
          status: 'pending',
          createdBy: ids.officer,
          lastChangedBy: ids.officer,
          ...extra
        }
      });
    const join = (orgId: string, orgRoleId: string): Promise<unknown> =>
      prisma.user_org_roles.create({ data: { userId: ids.principal, orgId, orgRoleId } });

    const lookalike = randomUUID();

    afterEach(async () => {
      await prisma.user_org_roles.deleteMany({ where: { userId: { in: [ids.principal, lookalike] } } });
      await prisma.user.deleteMany({ where: { id: lookalike } });
    });

    it('counts a pending invitation for VERIFIER alone, or a VERIFIER membership, at the configured address', async () => {
      expect(await granted()).toBe(false);
      await invite();
      expect(await granted()).toBe(true);
      await prisma.org_invitations.deleteMany();
      await join(ids.authority, ids.verifierRole);
      expect(await granted()).toBe(true);
    });

    it('does not count a membership held by the same address in another case', async () => {
      await prisma.user.create({ data: { id: lookalike, email: PRINCIPAL.toUpperCase(), isEmailVerified: true } });
      await prisma.user_org_roles.create({
        data: { userId: lookalike, orgId: ids.authority, orgRoleId: ids.verifierRole }
      });

      expect(await granted()).toBe(false);
    });

    it.each([
      ['to another organisation', (): Record<string, unknown> => ({ orgId: ids.other })],
      ['that was deleted', (): Record<string, unknown> => ({ deletedAt: new Date() })],
      ['for another role', (): Record<string, unknown> => ({ orgRoles: [ids.memberRole] })],
      ['already answered', (): Record<string, unknown> => ({ status: 'accepted' })],
      ['to another address', (): Record<string, unknown> => ({ email: 'someone@ndi.bt' })],
      ['to the address in another case', (): Record<string, unknown> => ({ email: PRINCIPAL.toUpperCase() })],
      [
        'for VERIFIER and another role',
        (): Record<string, unknown> => ({ orgRoles: [ids.verifierRole, ids.memberRole] })
      ]
    ])('does not count an invitation %s', async (_what, extra) => {
      await invite(extra());
      expect(await granted()).toBe(false);
    });

    it('does not count a membership in another organisation, or with another role', async () => {
      await join(ids.other, ids.verifierRole);
      await join(ids.authority, ids.memberRole);
      expect(await granted()).toBe(false);
    });
  });

  describe('decisions made at the same moment', () => {
    const acceptedByInvitation = async (): Promise<string> => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await service.approve(id, ids.pema);
      await service.acceptByInvitation(id, ids.officer);
      await service.linkOrganisation(id, ids.authority, ids.officer);
      return id;
    };
    const succeeded = (results: PromiseSettledResult<unknown>[]): number =>
      results.filter((r) => 'fulfilled' === r.status).length;

    it('invites the principal once when a Kind N designation is accepted twice', async () => {
      const id = await acceptedByInvitation();
      const results = await Promise.allSettled([service.accept(id, ids.officer), service.accept(id, ids.officer)]);
      expect(succeeded(results)).toBe(1);
      expect(await prisma.org_invitations.count()).toBe(1);
    });

    it('invites the principal once when two designations of one organisation are accepted', async () => {
      const both = [(await propose()).id, (await propose()).id];
      await service.approve(both[0], ids.pema);
      await service.approve(both[1], ids.pema);
      const results = await Promise.allSettled(both.map((id) => service.accept(id, ids.officer)));
      expect(succeeded(results)).toBe(2);
      expect(await prisma.org_invitations.count()).toBe(1);
    });

    it('waits for a decline in progress, and then grants nothing on the declined Kind N designation', async () => {
      const id = await acceptedByInvitation();
      let accepting: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await service.decline(id, ids.officer, 'No', { tx: tx as never });
        accepting = service.accept(id, ids.officer).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      expect(await accepting).toMatchObject({ code: DesignationErrorCode.WRONG_STATE });
      expect((await service.get(id)).status).toBe('WITHDRAWN');
      expect(await prisma.org_invitations.count()).toBe(0);
    });
  });

  describe('in the caller’s transaction', () => {
    it('rolls the designation and its audit entry back with the caller', async () => {
      let id = '';
      await prisma
        .$transaction(async (tx) => {
          ({ id } = await service.propose(
            {
              kind: DesignationKind.EXISTING_ORGANISATION,
              proposedBy: ids.dorji,
              legalBasis: 'Act',
              scope: SCOPE,
              orgId: ids.authority
            },
            { tx: tx as never }
          ));
          throw new Error('caller rolls back');
        })
        .catch(() => undefined);
      expect(id).not.toBe('');
      expect(await prisma.foundational_designations.count()).toBe(0);
      expect(await auditOf(id)).toEqual([]);
    });
  });

  describe('as the invitation flow calls it', () => {
    let adapter: RegisterInvitationDesignations;
    beforeAll(() => {
      adapter = new RegisterInvitationDesignations(service);
    });

    /** What an invitation change hands the adapter: a store that exposes its transaction. */
    const inInvitation = async <T>(work: (store: never) => Promise<T>): Promise<T> =>
      prisma.$transaction(async (tx) => work({ transactionClient: () => tx } as never));

    const kindN = (): Promise<string> =>
      inInvitation((store) => adapter.propose(store, { proposedBy: ids.dorji, legalBasis: 'Act', scope: SCOPE }));

    it('proposes a Kind N designation with no organisation, and describes it', async () => {
      const id = await kindN();
      expect(await service.get(id)).toMatchObject({
        kind: 'NEW_ORGANISATION',
        orgId: null,
        holderType: 'ORGANISATION'
      });
      const [inTx, outside] = await Promise.all([
        inInvitation((store) => adapter.describe(store, [id, randomUUID()])),
        adapter.describe(null, [id])
      ]);
      expect(inTx.size).toBe(1);
      expect(outside.get(id)).toMatchObject({ id, status: 'PENDING', legalBasis: 'Act' });
      expect(outside.get(id)?.scope).toHaveLength(2);
    });

    it('records approval then acceptance, and reports false once the designation has moved on', async () => {
      const id = await kindN();
      expect(await inInvitation((store) => adapter.recordApproval(store, id, ids.pema))).toBe(true);
      expect(await inInvitation((store) => adapter.recordApproval(store, id, ids.pema))).toBe(false);
      expect(await inInvitation((store) => adapter.recordAcceptance(store, id, ids.officer))).toBe(true);
      expect(await inInvitation((store) => adapter.recordAcceptance(store, id, ids.officer))).toBe(false);
      expect(await service.get(id)).toMatchObject({ approvedBy: ids.pema, acceptedBy: ids.officer, orgId: null });

      const gone = await kindN();
      await service.withdraw(gone, {
        withdrawReason: DesignationWithdrawReason.INVITATION_REVOKED,
        withdrawnBy: ids.dorji
      });
      expect(await inInvitation((store) => adapter.recordApproval(store, gone, ids.pema))).toBe(false);
    });

    it('refuses an acceptance before approval or by an unanchored account', async () => {
      const id = await kindN();
      await refused(service.acceptByInvitation(id, ids.officer), DesignationErrorCode.NOT_APPROVED);
      await service.approve(id, ids.pema);
      await refused(service.acceptByInvitation(id, ids.newOwner), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      const { id: kindE } = await propose();
      await service.approve(kindE, ids.pema);
      await refused(service.acceptByInvitation(kindE, ids.officer), DesignationErrorCode.WRONG_STATE);
    });

    it('withdraws with the invitation’s own reason and actor, and leaves a withdrawn one alone', async () => {
      const id = await kindN();
      const withdrawal = {
        withdrawReason: DesignationWithdrawalReason.INVITATION_EXPIRED,
        reason: null,
        withdrawnBy: null,
        changedBy: ids.pema,
        at: new Date()
      };
      await inInvitation((store) => adapter.withdraw(store, id, withdrawal));
      await inInvitation((store) => adapter.withdraw(store, id, withdrawal));
      expect(await service.get(id)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'INVITATION_EXPIRED',
        withdrawnBy: null
      });
      const [row] = await prisma.$queryRaw<{ lastChangedBy: string }[]>`
        SELECT "lastChangedBy"::text AS "lastChangedBy" FROM "foundational_designations" WHERE "id" = ${id}::uuid`;
      expect(row.lastChangedBy).toBe(ids.pema);
    });
  });

  describe('read', () => {
    it('lists newest first with a filter and a page', async () => {
      const first = (await propose()).id;
      const second = (await propose({ orgId: ids.other })).id;
      await service.withdraw(first, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'x'
      });

      const all = await service.list();
      expect(all).toMatchObject({ total: 2, page: 1, pageSize: 20 });
      expect(all.items.map((d) => d.id)).toEqual([second, first]);

      expect((await service.list({ status: DesignationStatus.PENDING })).items.map((d) => d.id)).toEqual([second]);
      expect((await service.list({ orgId: ids.authority })).items.map((d) => d.id)).toEqual([first]);
      await service.approve(second, ids.pema);
      expect((await service.list({ approvedOnly: true })).items.map((d) => d.id)).toEqual([second]);
      expect((await service.list({ orgId: ids.authority, approvedOnly: true })).total).toBe(0);
      expect((await service.list({ page: 2, pageSize: 1 })).items.map((d) => d.id)).toEqual([first]);
      expect((await service.list({ page: -3, pageSize: 100000 })).pageSize).toBe(100);
    });

    it('refuses an unknown designation', async () => {
      await refused(service.get(randomUUID()), DesignationErrorCode.NOT_FOUND);
    });
  });

  describe('deleting an organisation a designation names', () => {
    const newOrg = async (): Promise<string> => {
      const id = randomUUID();
      await prisma.organisation.create({
        data: { id, name: `Agency ${id.slice(0, 8)}`, createdBy: ids.officer, lastChangedBy: ids.officer }
      });
      return id;
    };
    const organisations = (): OrganizationRepository =>
      new OrganizationRepository(prisma as unknown as PrismaService, { error: jest.fn() } as never, {} as never);

    it.each([['PENDING'], ['WITHDRAWN']])('is refused while the designation is %s, rows unchanged', async (state) => {
      const orgId = await newOrg();
      const { id } = await propose({ orgId });
      if ('WITHDRAWN' === state) {
        await service.withdraw(id, {
          withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
          withdrawnBy: ids.pema,
          reason: 'Not needed'
        });
      }

      expect(await organisations().countDesignationsNamingOrg(orgId)).toBe(1);
      const refusal = await organisations()
        .deleteOrg(orgId)
        .catch((error) => error);

      expect(refusal).toBeInstanceOf(ConflictException);
      expect(refusal.message).toBe(ResponseMessages.organisation.error.orgNamedByDesignation);
      expect(await prisma.organisation.count({ where: { id: orgId } })).toBe(1);
      expect(await prisma.foundational_designations.count({ where: { id } })).toBe(1);
    });

    it('does not count a designation that names another organisation, and the organisation is deleted', async () => {
      const orgId = await newOrg();
      await propose();

      expect(await organisations().countDesignationsNamingOrg(orgId)).toBe(0);
      await expect(organisations().deleteOrg(orgId)).resolves.toMatchObject({ deleteOrg: { id: orgId } });
      expect(await prisma.organisation.count({ where: { id: orgId } })).toBe(0);
    });
  });

  describe('whether an organisation has an active designation', () => {
    const organisations = (): OrganizationRepository =>
      new OrganizationRepository(prisma as unknown as PrismaService, { error: jest.fn() } as never, {} as never);
    const agents = (): AgentServiceRepository =>
      new AgentServiceRepository(prisma as unknown as PrismaService, { error: jest.fn() } as never);

    it('is false while the designation is pending or withdrawn, and true once it is active', async () => {
      const { id } = await propose();
      expect(await organisations().hasActiveDesignation(ids.authority)).toBe(false);
      expect(await agents().hasActiveDesignation(ids.authority)).toBe(false);

      await service.withdraw(id, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'Superseded'
      });
      expect(await organisations().hasActiveDesignation(ids.authority)).toBe(false);

      await service.activate(await accepted(), ACTIVATION, ids.dorji);
      expect(await organisations().hasActiveDesignation(ids.authority)).toBe(true);
      expect(await agents().hasActiveDesignation(ids.authority)).toBe(true);
      expect(await agents().hasActiveDesignation(randomUUID())).toBe(false);
    });

    it('is false for an organisation another authority’s active designation does not name', async () => {
      await service.activate(await accepted(), ACTIVATION, ids.dorji);
      const other = randomUUID();
      await prisma.organisation.create({
        data: { id: other, name: `Agency ${other.slice(0, 8)}`, createdBy: ids.officer, lastChangedBy: ids.officer }
      });

      expect(await organisations().hasActiveDesignation(other)).toBe(false);
    });
  });
});
