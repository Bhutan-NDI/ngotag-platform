import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { AuditTransaction } from '@credebl/audit-chain';
import { CommonConstants } from '@credebl/common/common.constant';
import {
  InvitationActor,
  InvitationChange,
  InvitationKind,
  InvitationPurpose,
  InvitationStatus,
  LiveInvitationExistsError,
  NewOrganisationInvitation,
  OrganisationInvitation,
  OrganisationInvitationStore,
  PlatformInvitationFilter
} from './organisation-invitations.types';

type Db = PrismaClient | Prisma.TransactionClient;

// CommonConstants is a mixed enum, so its members do not type as string (agent-service uses the same form).
const PLATFORM_ADMIN_ROLE = `${CommonConstants.PLATFORM_ADMIN_ORG_ROLE}`;
const PLATFORM_ADMIN_ORG_NAME = `${CommonConstants.PLATFORM_ADMIN_ORG}`;

/** One lock for every change to who the Platform Admins are (step 8 for Kind A, S9). */
const PLATFORM_ADMIN_LOCK_KEY = 'organisation_invitations:platform-admin-organisation';

const LIVE = [InvitationStatus.PENDING_APPROVAL, InvitationStatus.PENDING];

function toInvitation(row: Prisma.organisation_invitationsGetPayload<object>): OrganisationInvitation {
  return {
    ...row,
    kind: row.kind as InvitationKind,
    status: row.status as InvitationStatus,
    purpose: row.purpose as InvitationPurpose | null,
    rootCustodians: row.rootCustodians ?? []
  };
}

/**
 * Prisma implementation of the invitation store. Pass a transaction client to bind every call to that
 * transaction; `transaction` then runs inline rather than opening a nested one. Built by a factory
 * provider (see OrganizationModule), not by Nest's class injection, because of the optional `tx`.
 */
export class PrismaOrganisationInvitationStore implements OrganisationInvitationStore {
  private readonly db: Db;

  constructor(
    private readonly prisma: PrismaService,
    tx?: Prisma.TransactionClient
  ) {
    this.db = tx ?? prisma;
  }

  private get inTransaction(): boolean {
    return this.db !== this.prisma;
  }

  async findById(id: string): Promise<OrganisationInvitation | null> {
    const row = await this.db.organisation_invitations.findUnique({ where: { id } });
    return row ? toInvitation(row) : null;
  }

  async findLive(
    kind: InvitationKind,
    email: string,
    purpose: InvitationPurpose | null
  ): Promise<OrganisationInvitation | null> {
    const row = await this.db.organisation_invitations.findFirst({
      where: {
        kind,
        email,
        status: { in: LIVE },
        ...(InvitationKind.ORGANISATION === kind ? { purpose } : {})
      }
    });
    return row ? toInvitation(row) : null;
  }

  async listForEmail(email: string): Promise<OrganisationInvitation[]> {
    const rows = await this.db.organisation_invitations.findMany({
      where: { email },
      orderBy: { createDateTime: 'desc' }
    });
    return rows.map(toInvitation);
  }

  async listForPlatform(filter: PlatformInvitationFilter): Promise<{ items: OrganisationInvitation[]; total: number }> {
    const where: Prisma.organisation_invitationsWhereInput = {
      ...(filter.createdBy ? { createdBy: filter.createdBy } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.kind ? { kind: filter.kind } : {})
    };
    const [rows, total] = await Promise.all([
      this.db.organisation_invitations.findMany({
        where,
        orderBy: [{ createDateTime: 'desc' }, { id: 'desc' }],
        skip: filter.skip,
        take: filter.take
      }),
      this.db.organisation_invitations.count({ where })
    ]);
    return { items: rows.map(toInvitation), total };
  }

  async listOverdue(now: Date, limit: number): Promise<OrganisationInvitation[]> {
    const rows = await this.db.organisation_invitations.findMany({
      where: {
        OR: [
          { status: InvitationStatus.PENDING, expiresAt: { lte: now } },
          { status: InvitationStatus.PENDING_APPROVAL, approvalDeadline: { lte: now } }
        ]
      },
      orderBy: { createDateTime: 'asc' },
      take: limit
    });
    return rows.map(toInvitation);
  }

  async create(data: NewOrganisationInvitation): Promise<OrganisationInvitation> {
    try {
      return toInvitation(await this.db.organisation_invitations.create({ data }));
    } catch (error) {
      // Annex C.3's partial unique indexes: a concurrent request created the live invitation first.
      if (error instanceof Prisma.PrismaClientKnownRequestError && 'P2002' === error.code) {
        throw new LiveInvitationExistsError();
      }
      throw error;
    }
  }

  async updateIfStatus(
    id: string,
    expectedStatus: InvitationStatus,
    change: InvitationChange
  ): Promise<OrganisationInvitation | null> {
    const { count } = await this.db.organisation_invitations.updateMany({
      where: { id, status: expectedStatus },
      data: { lastChangedDateTime: new Date(), ...change }
    });
    return 1 === count ? this.findById(id) : null;
  }

  async listPlatformAdmins(): Promise<{ id: string; email: string | null; isRootAccount: boolean }[]> {
    const roles = await this.db.user_org_roles.findMany({
      where: {
        orgRole: { name: PLATFORM_ADMIN_ROLE },
        organisation: { name: PLATFORM_ADMIN_ORG_NAME }
      },
      select: { user: { select: { id: true, email: true, isRootAccount: true } } }
    });
    const byId = new Map(roles.map((r) => [r.user.id, r.user]));
    return [...byId.values()];
  }

  async isPlatformAdmin(userId: string): Promise<boolean> {
    const count = await this.db.user_org_roles.count({
      where: {
        userId,
        orgRole: { name: PLATFORM_ADMIN_ROLE },
        organisation: { name: PLATFORM_ADMIN_ORG_NAME }
      }
    });
    return 0 < count;
  }

  async getUserName(userId: string): Promise<string | null> {
    return (await this.getUserNames([userId])).get(userId) ?? null;
  }

  /** The verified name once confirmed, otherwise the account's first and last name. */
  async getUserNames(userIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) {
      return new Map();
    }
    const users = await this.db.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, lastName: true, identityAnchor: { select: { verifiedName: true } } }
    });
    const names = new Map<string, string>();
    for (const user of users) {
      const name = user.identityAnchor?.verifiedName || [user.firstName, user.lastName].filter(Boolean).join(' ');
      if (name) {
        names.set(user.id, name);
      }
    }
    return names;
  }

  /**
   * Q7. The database role is what the platform's role guards read. Keycloak client roles for the
   * platform administration organisation are not assigned here: see the PR notes.
   */
  async grantPlatformAdmin(userId: string): Promise<void> {
    const [role, org] = await Promise.all([
      this.db.org_roles.findUnique({ where: { name: PLATFORM_ADMIN_ROLE } }),
      this.db.organisation.findFirst({ where: { name: PLATFORM_ADMIN_ORG_NAME }, select: { id: true } })
    ]);
    if (!role || !org) {
      // P6: a deployment precondition. Throwing rolls the acceptance back (E9).
      throw new Error('The platform administration organisation or the Platform Admin role is missing');
    }
    const existing = await this.db.user_org_roles.findFirst({
      where: { userId, orgRoleId: role.id, orgId: org.id }
    });
    if (!existing) {
      await this.db.user_org_roles.create({ data: { userId, orgRoleId: role.id, orgId: org.id } });
    }
  }

  transactionClient(): AuditTransaction {
    if (!this.inTransaction) {
      throw new Error("The audit record must be written inside the invitation change's transaction");
    }
    return this.db as Prisma.TransactionClient;
  }

  async platformAdminOrganisationId(): Promise<string> {
    const org = await this.db.organisation.findFirst({
      where: { name: PLATFORM_ADMIN_ORG_NAME },
      select: { id: true }
    });
    if (!org) {
      // P6: a deployment precondition. Throwing rolls the change back rather than leaving it unaudited.
      throw new Error('The platform administration organisation is missing');
    }
    return org.id;
  }

  async transaction<T>(work: (store: OrganisationInvitationStore) => Promise<T>): Promise<T> {
    if (this.inTransaction) {
      return work(this);
    }
    return this.prisma.$transaction((tx) => work(new PrismaOrganisationInvitationStore(this.prisma, tx)));
  }

  async serialisedOnPlatformAdmins<T>(work: (store: OrganisationInvitationStore) => Promise<T>): Promise<T> {
    const lockAndWork = async (store: PrismaOrganisationInvitationStore): Promise<T> => {
      await store.db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PLATFORM_ADMIN_LOCK_KEY}))`;
      return work(store);
    };
    if (this.inTransaction) {
      return lockAndWork(this);
    }
    return this.prisma.$transaction((tx) => lockAndWork(new PrismaOrganisationInvitationStore(this.prisma, tx)));
  }

  /** S3: the actor comes from the platform's own user record, never from the request. */
  async loadActor(userId: string): Promise<InvitationActor | null> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, isEmailVerified: true, isRootAccount: true }
    });
    return user
      ? { id: user.id, email: user.email, isEmailVerified: user.isEmailVerified, isRootAccount: user.isRootAccount }
      : null;
  }
}
