/**
 * The official's answer to a Kind E handover invitation (FLOW-ORG-02 A1a, E14, S8), against a real, migrated
 * PostgreSQL database, with Keycloak replaced by an in-memory one.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a throwaway
 * database (see designations.db.spec.ts for one way to make it).
 */
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
// eslint-disable-next-line camelcase
import type { org_invitations as MemberInvitation } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { randomBytes, randomUUID } from 'crypto';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import {
  Designation,
  DesignationKind,
  DesignationStatus,
  DesignationWithdrawReason,
  HandoverNotifier
} from '../designations.types';
import { HandoverAnswers, STEP_DOWN_ATTEMPTS } from '../handover-answers';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }];
// Keycloak's role ids are UUIDs, as user_org_roles.idpRoleId is.
const KC = { owner: randomUUID(), admin: randomUUID(), member: randomUUID(), verifier: randomUUID() };
const CLIENT_ROLES = [
  { id: KC.owner, name: 'owner' },
  { id: KC.admin, name: 'admin' },
  { id: KC.member, name: 'member' },
  { id: KC.verifier, name: 'verifier' }
];
const PRINCIPAL_EMAIL = 'ndi-service@ndi.bt';

/** Retries an assertion about an email that is sent without being awaited, for up to two seconds. */
const eventually = async (assertion: () => void, timeoutMs = 2_000): Promise<void> => {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() > end) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
};

/**
 * Keycloak's client role mappings, per Keycloak user. A user in `failing` refuses every write. A user in `stalled`
 * gets no answer: the call fails once its timeout passes, as axios does, and never returns without one.
 */
class FakeKeycloak {
  readonly mappings = new Map<string, Set<string>>();
  readonly failing = new Set<string>();
  readonly stalled = new Set<string>();
  readonly writes: string[] = [];
  /** How long the next call for this user takes, in ms: the OWNER grant inside the transaction. */
  readonly slow = new Map<string, number>();

  getManagementToken = jest.fn(async () => 'mgmt-token');
  getAllClientRoles = jest.fn(async () => CLIENT_ROLES);

  createUserClientRole = jest.fn(
    async (_idp: string, _token: string, user: string, roles: { id: string }[], timeoutMs?: number) => {
      this.writes.push(`add:${user}`);
      await this.answer(user, timeoutMs);
      this.refuse(user);
      const held = this.mappings.get(user) ?? new Set<string>();
      roles.forEach((role) => held.add(role.id));
      this.mappings.set(user, held);
      return 'User client role is assigned';
    }
  );

  getUserClientRoles = jest.fn(async (_idp: string, _token: string, user: string, timeoutMs?: number) => {
    await this.answer(user, timeoutMs);
    return CLIENT_ROLES.filter((role) => this.mappings.get(user)?.has(role.id));
  });

  removeUserClientRoles = jest.fn(
    async (_idp: string, _token: string, user: string, roles: { id: string }[], timeoutMs?: number) => {
      await this.answer(user, timeoutMs);
      this.refuse(user);
      roles.forEach((role) => this.mappings.get(user)?.delete(role.id));
    }
  );

  private async answer(user: string, timeoutMs?: number): Promise<void> {
    if (this.slow.has(user)) {
      const ms = this.slow.get(user);
      this.slow.delete(user);
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
    if (!this.stalled.has(user)) {
      return;
    }
    if (!timeoutMs) {
      await new Promise(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, timeoutMs));
    throw Object.assign(new Error(`timeout of ${timeoutMs}ms exceeded`), { name: 'AxiosError' });
  }

  holds(user: string): string[] {
    return [...(this.mappings.get(user) ?? [])].sort();
  }

  private refuse(user: string): void {
    if (this.failing.has(user)) {
      throw Object.assign(new Error('Keycloak refused'), { name: 'KeycloakError' });
    }
  }
}

(url ? describe : describe.skip)('the official’s answer to a handover invitation — PostgreSQL', () => {
  let prisma: PrismaClient;
  let designations: DesignationsService;
  let keycloak: FakeKeycloak;
  let answers: HandoverAnswers;
  /** E14: the emails to NDI, recorded instead of sent. */
  let declinedEmails: { designation: Designation; declinedBy: string }[];
  let notifier: jest.Mocked<HandoverNotifier>;
  const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn(), debug: jest.fn() };
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    official: randomUUID(),
    staffOwner: randomUUID(),
    staffAdmin: randomUUID(),
    staffMember: randomUUID(),
    outsider: randomUUID(),
    principal: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    orgAdminRole: randomUUID(),
    memberRole: randomUUID(),
    verifierRole: randomUUID(),
    issuerRole: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID()
  };
  const kc = (userId: string): string => `kc-${userId}`;

  /** Each account's roles in an organisation, by role name. */
  const rolesIn = async (orgId: string): Promise<Record<string, string[]>> => {
    const rows = await prisma.user_org_roles.findMany({ where: { orgId }, select: { userId: true, orgRole: true } });
    const out: Record<string, string[]> = {};
    for (const row of rows) {
      (out[row.userId] ??= []).push(row.orgRole.name);
    }
    Object.values(out).forEach((roles) => roles.sort());
    return out;
  };

  const auditOf = async (subjectId: string): Promise<{ action: string; detail: unknown }[]> =>
    prisma.$queryRaw<{ action: string; detail: unknown }[]>`
      SELECT "action", "detail" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`;

  /** An approved Kind E designation for the organisation, and its handover invitation. */
  const handedOver = async (orgId: string = ids.authority): Promise<{ id: string; invitation: MemberInvitation }> => {
    const { id } = await designations.propose({
      kind: DesignationKind.EXISTING_ORGANISATION,
      proposedBy: ids.dorji,
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: SCOPE,
      orgId,
      officialEmail: 'official@agency.bt',
      officialName: 'Karma Wangmo'
    });
    const { handoverInvitationId } = await designations.approve(id, ids.pema);
    return { id, invitation: await prisma.org_invitations.findUniqueOrThrow({ where: { id: handoverInvitationId } }) };
  };

  const official = { userId: ids.official, keycloakUserId: kc(ids.official) };

  /** The advisory lock an audit record takes on its principal's chain, as @credebl/audit-chain names it. */
  const auditLock = (orgId: string): string => `audit:ORGANISATION:${orgId}`;

  /** Holds an organisation's audit lock in a transaction of its own until released. */
  const holdAuditLock = async (orgId: string): Promise<() => Promise<void>> => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let taken!: () => void;
    const isTaken = new Promise<void>((resolve) => (taken = resolve));
    const done = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${auditLock(orgId)}, 0))`;
        taken();
        await released;
      },
      { timeout: 30_000 }
    );
    await isTaken;
    return async () => {
      release();
      await done;
    };
  };

  /** Whether another transaction holds the organisation's audit lock now. */
  const auditLockHeld = async (orgId: string): Promise<boolean> =>
    prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ free: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${auditLock(orgId)}, 0)) AS "free"`;
      return !row.free;
    });

  /** Until some transaction is waiting for an advisory lock. */
  const someoneWaitsOnAnAuditLock = async (): Promise<void> => {
    for (let tries = 0; 200 > tries; tries++) {
      const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS "waiting" FROM pg_locks WHERE "locktype" = 'advisory' AND NOT "granted"`;
      if (waiting) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Nothing waited on an audit lock');
  };

  /**
   * Starts the answer while another transaction holds the Platform Admin organisation's audit lock, and reports whether
   * the answer held the authority's audit lock while it waited.
   */
  const heldTheAuthorityLockFirst = async (answer: () => Promise<unknown>): Promise<boolean> => {
    const release = await holdAuditLock(ids.adminOrg);
    let answering: Promise<unknown> | undefined;
    try {
      answering = answer();
      await someoneWaitsOnAnAuditLock();
      return await auditLockHeld(ids.authority);
    } finally {
      await release();
      await answering;
    }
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
        ...[ids.official, ids.staffOwner, ids.staffAdmin, ids.staffMember, ids.outsider].map((id) => ({
          id,
          email: `${id}@agency.bt`,
          isEmailVerified: true,
          keycloakUserId: kc(id),
          clientId: 'client-1',
          clientSecret: 'secret'
        })),
        // NDI's service principal, its address in another case than the environment's.
        {
          id: ids.principal,
          email: 'NDI-Service@ndi.bt',
          isEmailVerified: true,
          keycloakUserId: kc(ids.principal),
          clientId: 'client-1',
          clientSecret: 'secret'
        }
      ]
    });
    await prisma.user_identity_anchor.createMany({
      data: [ids.dorji, ids.pema].map((userId) => ({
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
        { id: ids.orgAdminRole, name: 'admin', description: 'Admin' },
        { id: ids.memberRole, name: 'member', description: 'Member' },
        { id: ids.verifierRole, name: 'verifier', description: 'Verifier' },
        { id: ids.issuerRole, name: 'issuer', description: 'Issuer' }
      ]
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.root, lastChangedBy: ids.root },
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.staffOwner, lastChangedBy: ids.staffOwner },
        { id: ids.other, name: 'Other Registry', createdBy: ids.staffOwner, lastChangedBy: ids.staffOwner }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [ids.root, ids.dorji, ids.pema].map((userId) => ({
        userId,
        orgRoleId: ids.adminRole,
        orgId: ids.adminOrg
      }))
    });
    const db = prisma as unknown as PrismaService;
    designations = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), {
      email: PRINCIPAL_EMAIL
    });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "org_invitations" CASCADE'
    );
    await prisma.user_org_roles.deleteMany({ where: { orgId: { in: [ids.authority, ids.other] } } });
    // NDI runs the organisation today: its staff hold owner and admin; one is a member already.
    await prisma.user_org_roles.createMany({
      data: [
        { userId: ids.staffOwner, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.staffOwner, orgRoleId: ids.orgAdminRole, orgId: ids.authority },
        { userId: ids.staffAdmin, orgRoleId: ids.orgAdminRole, orgId: ids.authority },
        { userId: ids.staffMember, orgRoleId: ids.memberRole, orgId: ids.authority },
        { userId: ids.staffOwner, orgRoleId: ids.ownerRole, orgId: ids.other }
      ]
    });
    keycloak = new FakeKeycloak();
    keycloak.mappings.set(kc(ids.staffOwner), new Set([KC.owner, KC.admin]));
    keycloak.mappings.set(kc(ids.staffAdmin), new Set([KC.admin]));
    keycloak.mappings.set(kc(ids.staffMember), new Set([KC.member]));
    declinedEmails = [];
    notifier = {
      handoverSent: jest.fn<Promise<boolean>, [Designation]>(async () => true),
      refused: jest.fn<Promise<boolean>, [Designation]>(async () => true),
      handoverDeclined: jest.fn(async (designation: Designation, declinedBy: string) => {
        declinedEmails.push({ designation, declinedBy });
        return true;
      })
    };
    answers = new HandoverAnswers(
      prisma as unknown as PrismaService,
      designations,
      keycloak as never,
      notifier,
      logger as never,
      { email: PRINCIPAL_EMAIL }
    );
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe('accepting', () => {
    it('makes the official the only OWNER and steps everyone else down to MEMBER, removing nobody', async () => {
      const { id, invitation } = await handedOver();

      const steppedDown = await answers.accept(invitation, official, null);

      expect(await rolesIn(ids.authority)).toEqual({
        [ids.official]: ['owner'],
        [ids.staffOwner]: ['member'],
        [ids.staffAdmin]: ['member'],
        [ids.staffMember]: ['member']
      });
      expect(await rolesIn(ids.other)).toEqual({ [ids.staffOwner]: ['owner'] });
      expect(steppedDown).toEqual(
        [
          { userId: ids.staffOwner, roles: ['admin', 'owner'] },
          { userId: ids.staffAdmin, roles: ['admin'] }
        ].sort((a, b) => a.userId.localeCompare(b.userId))
      );
      expect((await prisma.org_invitations.findUniqueOrThrow({ where: { id: invitation.id } })).status).toBe(
        'accepted'
      );
      expect((await designations.get(id)).status).toBe(DesignationStatus.PENDING);
    });

    it('records the handover on the designation, with each account stepped down and the roles it held', async () => {
      const { id, invitation } = await handedOver();
      const steppedDown = await answers.accept(invitation, official, null);

      expect((await auditOf(id)).map((entry) => entry.action)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_APPROVED',
        'DESIGNATION_HANDOVER_ACCEPTED'
      ]);
      expect((await auditOf(id))[2].detail).toEqual({
        invitationId: invitation.id,
        orgId: ids.authority,
        steppedDownCount: 2,
        steppedDown
      });
      expect(await auditOf(invitation.id)).toEqual([
        expect.objectContaining({ action: 'ORG_MEMBER_INVITATION_SENT' }),
        { action: 'ORG_MEMBER_INVITATION_ACCEPTED', detail: { orgRoleIds: [ids.ownerRole], designationIds: [id] } }
      ]);
      expect(JSON.stringify(await auditOf(id))).not.toContain('official@agency.bt');
    });

    it('replaces the roles of an official who is already a member with OWNER alone', async () => {
      await prisma.user_org_roles.create({
        data: { userId: ids.official, orgRoleId: ids.orgAdminRole, orgId: ids.authority }
      });
      const { invitation } = await handedOver();

      const steppedDown = await answers.accept(invitation, official, null);

      expect((await rolesIn(ids.authority))[ids.official]).toEqual(['owner']);
      expect(steppedDown.map((account) => account.userId)).not.toContain(ids.official);
    });

    it('in Keycloak too: OWNER alone for the official, MEMBER alone for everyone else', async () => {
      keycloak.mappings.set(kc(ids.official), new Set([KC.admin]));
      const { invitation } = await handedOver();

      await answers.accept(invitation, official, 'idp-1');

      expect(keycloak.holds(kc(ids.official))).toEqual([KC.owner]);
      expect(keycloak.holds(kc(ids.staffOwner))).toEqual([KC.member]);
      expect(keycloak.holds(kc(ids.staffAdmin))).toEqual([KC.member]);
      expect(keycloak.holds(kc(ids.staffMember))).toEqual([KC.member]);
      const idpRoles = await prisma.user_org_roles.findMany({
        where: { orgId: ids.authority },
        select: { userId: true, idpRoleId: true }
      });
      expect(idpRoles.find((row) => ids.official === row.userId)?.idpRoleId).toBe(KC.owner);
      expect(idpRoles.find((row) => ids.staffAdmin === row.userId)?.idpRoleId).toBe(KC.member);
    });

    describe('NDI’s service principal (Q7, P8)', () => {
      /** The principal's roles in the organisation, in the database and in Keycloak. */
      const principalHolds = async (roles: string[], clientRoles: string[]): Promise<void> => {
        await prisma.user_org_roles.createMany({
          data: roles.map((orgRoleId) => ({
            userId: ids.principal,
            orgRoleId,
            orgId: ids.authority,
            ...(ids.verifierRole === orgRoleId ? { idpRoleId: KC.verifier } : {})
          }))
        });
        keycloak.mappings.set(kc(ids.principal), new Set(clientRoles));
      };

      it('keeps its VERIFIER, in the database and in Keycloak, while everyone else steps down', async () => {
        await principalHolds([ids.verifierRole], [KC.verifier]);
        const { invitation } = await handedOver();

        const steppedDown = await answers.accept(invitation, official, 'idp-1');

        expect(await rolesIn(ids.authority)).toEqual({
          [ids.official]: ['owner'],
          [ids.principal]: ['verifier'],
          [ids.staffOwner]: ['member'],
          [ids.staffAdmin]: ['member'],
          [ids.staffMember]: ['member']
        });
        expect(keycloak.holds(kc(ids.principal))).toEqual([KC.verifier]);
        expect(keycloak.holds(kc(ids.staffAdmin))).toEqual([KC.member]);
        expect(steppedDown.map((account) => account.userId)).not.toContain(ids.principal);
        const row = await prisma.user_org_roles.findFirstOrThrow({
          where: { orgId: ids.authority, userId: ids.principal }
        });
        expect(row.idpRoleId).toBe(KC.verifier);
      });

      it('keeps only its VERIFIER, and MEMBER if it has it, when it also holds ADMIN or ISSUER', async () => {
        await principalHolds(
          [ids.verifierRole, ids.memberRole, ids.orgAdminRole, ids.issuerRole],
          [KC.verifier, KC.member, KC.admin]
        );
        const { id, invitation } = await handedOver();

        const steppedDown = await answers.accept(invitation, official, 'idp-1');

        expect((await rolesIn(ids.authority))[ids.principal]).toEqual(['member', 'verifier']);
        expect(keycloak.holds(kc(ids.principal))).toEqual([KC.member, KC.verifier].sort());
        expect(steppedDown).toContainEqual({ userId: ids.principal, roles: ['admin', 'issuer', 'member', 'verifier'] });
        expect((await auditOf(id))[2].detail).toMatchObject({ steppedDownCount: 3 });
      });

      it('steps down like everyone else when it holds no VERIFIER in the organisation', async () => {
        await principalHolds([ids.orgAdminRole], [KC.admin]);
        const { invitation } = await handedOver();

        await answers.accept(invitation, official, 'idp-1');

        expect((await rolesIn(ids.authority))[ids.principal]).toEqual(['member']);
        expect(keycloak.holds(kc(ids.principal))).toEqual([KC.member]);
      });

      it('steps down another account holding VERIFIER: only the principal keeps it', async () => {
        await prisma.user_org_roles.create({
          data: { userId: ids.staffMember, orgRoleId: ids.verifierRole, orgId: ids.authority }
        });
        keycloak.mappings.set(kc(ids.staffMember), new Set([KC.member, KC.verifier]));
        const { invitation } = await handedOver();

        await answers.accept(invitation, official, 'idp-1');

        expect((await rolesIn(ids.authority))[ids.staffMember]).toEqual(['member']);
        expect(keycloak.holds(kc(ids.staffMember))).toEqual([KC.member]);
      });
    });

    it('retries a Keycloak write that fails, finishes the rest, and records what is still outstanding (E16)', async () => {
      keycloak.failing.add(kc(ids.staffAdmin));
      const { id, invitation } = await handedOver();

      await answers.accept(invitation, official, 'idp-1');

      expect(keycloak.writes.filter((write) => `add:${kc(ids.staffAdmin)}` === write)).toHaveLength(STEP_DOWN_ATTEMPTS);
      expect(keycloak.holds(kc(ids.staffAdmin))).toEqual([KC.admin]);
      expect(keycloak.holds(kc(ids.staffOwner))).toEqual([KC.member]);
      expect((await rolesIn(ids.authority))[ids.staffAdmin]).toEqual(['member']);
      expect((await auditOf(id)).at(-1)).toEqual({
        action: 'DESIGNATION_HANDOVER_INCOMPLETE',
        detail: {
          invitationId: invitation.id,
          orgId: ids.authority,
          outstandingCount: 1,
          outstandingUserIds: [ids.staffAdmin]
        }
      });
    });

    it('changes nothing when Keycloak refuses the official’s OWNER grant', async () => {
      keycloak.failing.add(kc(ids.official));
      const { id, invitation } = await handedOver();
      const before = await rolesIn(ids.authority);

      await expect(answers.accept(invitation, official, 'idp-1')).rejects.toThrow('Keycloak refused');

      expect(await rolesIn(ids.authority)).toEqual(before);
      expect((await prisma.org_invitations.findUniqueOrThrow({ where: { id: invitation.id } })).status).toBe('pending');
      expect((await auditOf(id)).map((entry) => entry.action)).not.toContain('DESIGNATION_HANDOVER_ACCEPTED');
    });

    it('is refused once the designation was withdrawn, or the invitation answered, changing nothing', async () => {
      const { id, invitation } = await handedOver();
      await answers.accept(invitation, official, null);
      await expect(answers.accept(invitation, official, null)).rejects.toBeInstanceOf(ConflictException);

      const second = await handedOver();
      await designations.withdraw(second.id, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'Stale'
      });
      await expect(answers.accept(second.invitation, official, null)).rejects.toBeInstanceOf(ConflictException);
      expect((await designations.get(id)).status).toBe(DesignationStatus.PENDING);
    });

    it('answers two handovers of one organisation one after the other', async () => {
      const first = await handedOver();
      const second = await handedOver();

      const results = await Promise.allSettled([
        answers.accept(first.invitation, official, null),
        answers.accept(second.invitation, official, null)
      ]);

      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect((await rolesIn(ids.authority))[ids.official]).toEqual(['owner']);
      expect(await prisma.user_org_roles.count({ where: { orgId: ids.authority, userId: ids.official } })).toBe(1);
    });

    it('accepts one invitation once when it is answered twice at the same moment', async () => {
      const { invitation } = await handedOver();

      const results = await Promise.allSettled([
        answers.accept(invitation, official, null),
        answers.accept(invitation, official, null)
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await prisma.user_org_roles.count({ where: { orgId: ids.authority, userId: ids.official } })).toBe(1);
    });

    it('does not hold up writes that only reference the organisation while the OWNER grant runs', async () => {
      keycloak.slow.set(kc(ids.official), 1_500);
      const { invitation } = await handedOver();

      const accepting = answers.accept(invitation, official, 'idp-1');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = Date.now();
      await prisma.user_activity.create({
        data: {
          userId: ids.staffMember,
          orgId: ids.authority,
          action: 'Test',
          details: 'An unrelated write',
          createdBy: ids.staffMember,
          lastChangedBy: ids.staffMember
        }
      });
      const waited = Date.now() - started;
      await accepting;

      expect(waited).toBeLessThan(500);
    });

    it('takes the audit locks in the order an approval does: the organisation’s before the Platform Admin’s', async () => {
      const { invitation } = await handedOver();
      expect(await heldTheAuthorityLockFirst(() => answers.accept(invitation, official, null))).toBe(true);
    });

    it('does not deadlock with the approval of another designation of the same organisation', async () => {
      for (let round = 0; 8 > round; round++) {
        const { invitation } = await handedOver();
        const { id: next } = await designations.propose({
          kind: DesignationKind.EXISTING_ORGANISATION,
          proposedBy: ids.dorji,
          legalBasis: 'Act',
          scope: SCOPE,
          orgId: ids.authority,
          officialEmail: 'official@agency.bt',
          officialName: 'Karma Wangmo'
        });

        const results = await Promise.allSettled([
          answers.accept(invitation, official, null),
          designations.approve(next, ids.pema)
        ]);

        expect(results.map((result) => ('rejected' === result.status ? String(result.reason) : 'ok'))).toEqual([
          'ok',
          'ok'
        ]);
      }
    });

    it('is refused for the Platform Admin organisation, changing nothing', async () => {
      const orgId = randomUUID();
      await prisma.organisation.create({
        data: { id: orgId, name: `Protected ${orgId.slice(0, 8)}`, createdBy: ids.root, lastChangedBy: ids.root }
      });
      await prisma.user_org_roles.create({ data: { userId: ids.staffOwner, orgRoleId: ids.ownerRole, orgId } });
      const { id, invitation } = await handedOver(orgId);
      // Protected after the approval: propose refuses a protected organisation, so this is the only way here.
      await prisma.organisation.update({ where: { id: orgId }, data: { isProtected: true } });

      await expect(answers.accept(invitation, official, 'idp-1')).rejects.toBeInstanceOf(ForbiddenException);

      expect(await rolesIn(orgId)).toEqual({ [ids.staffOwner]: ['owner'] });
      expect((await prisma.org_invitations.findUniqueOrThrow({ where: { id: invitation.id } })).status).toBe('pending');
      expect(keycloak.createUserClientRole).not.toHaveBeenCalled();
      expect((await auditOf(id)).map((entry) => entry.action)).not.toContain('DESIGNATION_HANDOVER_ACCEPTED');
    });

    it('counts a Keycloak call that gets no answer as a failed attempt, and records it as outstanding (E16)', async () => {
      Object.assign(answers.limits, { callTimeoutMs: 50 });
      keycloak.stalled.add(kc(ids.staffAdmin));
      const { id, invitation } = await handedOver();

      await answers.accept(invitation, official, 'idp-1');

      expect(keycloak.writes.filter((write) => `add:${kc(ids.staffAdmin)}` === write)).toHaveLength(STEP_DOWN_ATTEMPTS);
      expect(keycloak.holds(kc(ids.staffOwner))).toEqual([KC.member]);
      expect((await auditOf(id)).at(-1)).toMatchObject({
        action: 'DESIGNATION_HANDOVER_INCOMPLETE',
        detail: { outstandingCount: 1, outstandingUserIds: [ids.staffAdmin] }
      });
    });

    it('stops at its time budget and records every account not done as outstanding (E16)', async () => {
      Object.assign(answers.limits, { callTimeoutMs: 100, budgetMs: 250 });
      [ids.staffOwner, ids.staffAdmin, ids.staffMember].forEach((userId) => keycloak.stalled.add(kc(userId)));
      const { id, invitation } = await handedOver();

      const started = Date.now();
      await answers.accept(invitation, official, 'idp-1');

      expect(Date.now() - started).toBeLessThan(2_000);
      expect(keycloak.writes.filter((write) => write !== `add:${kc(ids.official)}`).length).toBeLessThan(
        3 * STEP_DOWN_ATTEMPTS
      );
      expect((await auditOf(id)).at(-1)).toMatchObject({
        action: 'DESIGNATION_HANDOVER_INCOMPLETE',
        detail: {
          outstandingCount: 3,
          outstandingUserIds: expect.arrayContaining([ids.staffOwner, ids.staffAdmin, ids.staffMember])
        }
      });
    });
  });

  describe('declining (E14)', () => {
    it('ends the designation as HANDOVER_DECLINED and changes nothing in the organisation', async () => {
      const { id, invitation } = await handedOver();
      const before = await rolesIn(ids.authority);

      await answers.decline(invitation, ids.official);

      expect(await designations.get(id)).toMatchObject({
        status: DesignationStatus.WITHDRAWN,
        withdrawReason: DesignationWithdrawReason.HANDOVER_DECLINED,
        withdrawnBy: ids.official,
        handoverInvitationId: invitation.id
      });
      expect(await rolesIn(ids.authority)).toEqual(before);
      expect((await prisma.org_invitations.findUniqueOrThrow({ where: { id: invitation.id } })).status).toBe(
        'rejected'
      );
      expect((await auditOf(invitation.id)).at(-1)).toEqual({
        action: 'ORG_MEMBER_INVITATION_REJECTED',
        detail: { designationIds: [id] }
      });
      expect((await auditOf(id)).at(-1)?.action).toBe('DESIGNATION_WITHDRAWN');
    });

    it('emails NDI once the decline is committed, naming who declined', async () => {
      const { id, invitation } = await handedOver();

      await answers.decline(invitation, ids.official);

      await eventually(() => expect(declinedEmails).toHaveLength(1));
      expect(declinedEmails[0].declinedBy).toBe(ids.official);
      expect(declinedEmails[0].designation).toMatchObject({
        id,
        status: DesignationStatus.WITHDRAWN,
        withdrawReason: DesignationWithdrawReason.HANDOVER_DECLINED
      });
    });

    it('stands when NDI cannot be emailed, and emails nobody when the decline is refused', async () => {
      const { id, invitation } = await handedOver();
      notifier.handoverDeclined.mockRejectedValueOnce(new Error('mail down'));

      await answers.decline(invitation, ids.official);
      expect((await designations.get(id)).status).toBe(DesignationStatus.WITHDRAWN);
      await eventually(() =>
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('declined, but NDI was not emailed'))
      );

      await expect(answers.decline(invitation, ids.official)).rejects.toBeInstanceOf(ConflictException);
      expect(notifier.handoverDeclined).toHaveBeenCalledTimes(1);
    });

    it('answers the official without waiting for a mail server that does not answer', async () => {
      const { id, invitation } = await handedOver();
      notifier.handoverDeclined.mockImplementationOnce(() => new Promise<boolean>(() => undefined));

      await answers.decline(invitation, ids.official);

      expect((await designations.get(id)).status).toBe(DesignationStatus.WITHDRAWN);
      await eventually(() => expect(notifier.handoverDeclined).toHaveBeenCalledTimes(1));
    });

    it('emails nobody when the official accepts', async () => {
      const { invitation } = await handedOver();
      await answers.accept(invitation, official, null);
      expect(notifier.handoverDeclined).not.toHaveBeenCalled();
    });

    it('takes the audit locks in the order an approval does: the organisation’s before the Platform Admin’s', async () => {
      const { invitation } = await handedOver();
      expect(await heldTheAuthorityLockFirst(() => answers.decline(invitation, ids.official))).toBe(true);
    });

    it('does not deadlock with the approval of another designation of the same organisation', async () => {
      for (let round = 0; 8 > round; round++) {
        const { invitation } = await handedOver();
        const { id: next } = await designations.propose({
          kind: DesignationKind.EXISTING_ORGANISATION,
          proposedBy: ids.dorji,
          legalBasis: 'Act',
          scope: SCOPE,
          orgId: ids.authority,
          officialEmail: 'official@agency.bt',
          officialName: 'Karma Wangmo'
        });

        const results = await Promise.allSettled([
          answers.decline(invitation, ids.official),
          designations.approve(next, ids.pema)
        ]);

        expect(results.map((result) => ('rejected' === result.status ? String(result.reason) : 'ok'))).toEqual([
          'ok',
          'ok'
        ]);
      }
    });

    it('is refused once answered, and leaves the other designation of the organisation alone', async () => {
      const first = await handedOver();
      const second = await handedOver();
      await answers.decline(first.invitation, ids.official);

      await expect(answers.decline(first.invitation, ids.official)).rejects.toBeInstanceOf(ConflictException);
      await expect(answers.accept(first.invitation, official, null)).rejects.toBeInstanceOf(ConflictException);
      expect((await designations.get(second.id)).status).toBe(DesignationStatus.PENDING);
    });
  });
});
