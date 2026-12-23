import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { AuditEntry, AuditTransaction, append } from '@credebl/audit-chain';
import { CommonConstants } from '@credebl/common/common.constant';
import { OrgRoles } from 'libs/org-roles/enums';
import { Invitation } from '@credebl/enum/enum';
import { memberInvitationAuditEntry } from '../member-invitation-audit';
import {
  Activation,
  Designation,
  DesignationFilter,
  DesignationHolderType,
  DesignationKind,
  DesignationStatus,
  DesignationStore,
  DesignationWithdrawReason,
  Incumbent,
  NewDesignation,
  PlatformAdminStatus,
  Withdrawal
} from './designations.types';

type Db = PrismaClient | Prisma.TransactionClient;

const PLATFORM_ADMIN_ROLE = `${CommonConstants.PLATFORM_ADMIN_ORG_ROLE}`;
const PLATFORM_ADMIN_ORG_NAME = `${CommonConstants.PLATFORM_ADMIN_ORG}`;

const WITH_SCOPE = {
  scope: {
    select: { entityType: true, credentialType: true },
    orderBy: [{ entityType: 'asc' as const }, { credentialType: 'asc' as const }]
  }
};

type Row = Prisma.foundational_designationsGetPayload<{ include: typeof WITH_SCOPE }>;

function toDesignation(row: Row): Designation {
  const { createdBy, scope, ...rest } = row;
  return {
    ...rest,
    createdBy,
    kind: row.kind as DesignationKind,
    status: row.status as DesignationStatus,
    holderType: row.holderType as DesignationHolderType,
    withdrawReason: row.withdrawReason as DesignationWithdrawReason | null,
    scope
  };
}

/**
 * Prisma implementation of the designation store. Pass a transaction client to bind every call to that
 * transaction (the invitation change's own, for example); without one each call is its own statement.
 */
export class PrismaDesignationStore implements DesignationStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tx?: Prisma.TransactionClient
  ) {}

  private get db(): Db {
    return this.tx ?? this.prisma;
  }

  using(tx: AuditTransaction): DesignationStore {
    return new PrismaDesignationStore(this.prisma, tx as unknown as Prisma.TransactionClient);
  }

  async transaction<T>(work: (store: DesignationStore) => Promise<T>): Promise<T> {
    if (this.tx) {
      return work(this);
    }
    return this.prisma.$transaction((tx) => work(new PrismaDesignationStore(this.prisma, tx)));
  }

  async appendAudit(entry: Omit<AuditEntry, 'principalType' | 'principalId'>): Promise<void> {
    const org = await this.db.organisation.findFirst({
      where: { name: PLATFORM_ADMIN_ORG_NAME },
      select: { id: true }
    });
    if (!org) {
      // Throwing rolls the change back rather than leaving it unaudited.
      throw new Error('The platform administration organisation is missing');
    }
    await append(this.db as unknown as AuditTransaction, {
      ...entry,
      principalType: 'ORGANISATION',
      principalId: org.id
    });
  }

  async adminStatus(userId: string): Promise<PlatformAdminStatus> {
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { id: true, isRootAccount: true } });
    if (!user) {
      return { exists: false, isPlatformAdmin: false, isRootAccount: false };
    }
    const count = await this.db.user_org_roles.count({
      where: { userId, orgRole: { name: PLATFORM_ADMIN_ROLE }, organisation: { name: PLATFORM_ADMIN_ORG_NAME } }
    });
    return { exists: true, isPlatformAdmin: 0 < count, isRootAccount: user.isRootAccount };
  }

  async isOwner(userId: string, orgId: string): Promise<boolean> {
    const count = await this.db.user_org_roles.count({ where: { userId, orgId, orgRole: { name: OrgRoles.OWNER } } });
    return 0 < count;
  }

  async findById(id: string): Promise<Designation | null> {
    const row = await this.db.foundational_designations.findUnique({ where: { id }, include: WITH_SCOPE });
    return row ? toDesignation(row) : null;
  }

  async findByIds(ids: string[]): Promise<Designation[]> {
    const rows = await this.db.foundational_designations.findMany({ where: { id: { in: ids } }, include: WITH_SCOPE });
    return rows.map(toDesignation);
  }

  async list(
    filter: Required<Pick<DesignationFilter, 'page' | 'pageSize'>> & DesignationFilter
  ): Promise<{ items: Designation[]; total: number }> {
    const where: Prisma.foundational_designationsWhereInput = {
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.kind ? { kind: filter.kind } : {}),
      ...(filter.orgId ? { orgId: filter.orgId } : {}),
      ...(filter.approvedOnly ? { approvedBy: { not: null } } : {})
    };
    const [rows, total] = await Promise.all([
      this.db.foundational_designations.findMany({
        where,
        include: WITH_SCOPE,
        orderBy: [{ createDateTime: 'desc' }, { id: 'asc' }],
        skip: (filter.page - 1) * filter.pageSize,
        take: filter.pageSize
      }),
      this.db.foundational_designations.count({ where })
    ]);
    return { items: rows.map(toDesignation), total };
  }

  async findActiveFor(holderType: DesignationHolderType, entityType: string): Promise<Designation | null> {
    const row = await this.db.foundational_designations.findFirst({
      where: { status: DesignationStatus.ACTIVE, holderType, scope: { some: { entityType } } },
      include: WITH_SCOPE
    });
    return row ? toDesignation(row) : null;
  }

  async findIncumbent(
    designationId: string,
    holderType: DesignationHolderType,
    entityTypes: string[]
  ): Promise<Incumbent | null> {
    const hit = await this.db.foundational_designation_scopes.findFirst({
      where: {
        designationStatus: DesignationStatus.ACTIVE,
        holderType,
        entityType: { in: entityTypes },
        designationId: { not: designationId }
      },
      orderBy: { entityType: 'asc' },
      select: {
        designationId: true,
        entityType: true,
        designation: { select: { orgId: true, organisation: { select: { name: true } } } }
      }
    });
    return hit
      ? {
          designationId: hit.designationId,
          orgId: hit.designation.orgId,
          organisationName: hit.designation.organisation?.name ?? null,
          entityType: hit.entityType
        }
      : null;
  }

  async create(designation: NewDesignation): Promise<Designation> {
    const row = await this.db.foundational_designations.create({
      data: {
        kind: designation.kind,
        holderType: designation.holderType,
        status: DesignationStatus.PENDING,
        createdBy: designation.proposedBy,
        lastChangedBy: designation.proposedBy,
        legalBasis: designation.legalBasis,
        orgId: designation.orgId,
        scope: {
          create: designation.scope.map(({ entityType, credentialType }) => ({
            entityType,
            credentialType,
            createdBy: designation.proposedBy
          }))
        }
      },
      include: WITH_SCOPE
    });
    return toDesignation(row);
  }

  async recordApproval(id: string, approvedBy: string, at: Date): Promise<boolean> {
    return this.changed(
      this.db.foundational_designations.updateMany({
        where: { id, status: DesignationStatus.PENDING, approvedBy: null },
        data: { approvedBy, approvedAt: at, lastChangedBy: approvedBy, lastChangedDateTime: at }
      })
    );
  }

  async recordAcceptance(id: string, acceptedBy: string, at: Date): Promise<boolean> {
    return this.changed(
      this.db.foundational_designations.updateMany({
        where: { id, status: DesignationStatus.PENDING, acceptedBy: null },
        data: { acceptedBy, acceptedAt: at, lastChangedBy: acceptedBy, lastChangedDateTime: at }
      })
    );
  }

  async linkOrganisation(id: string, orgId: string, changedBy: string, at: Date): Promise<boolean> {
    return this.changed(
      this.db.foundational_designations.updateMany({
        where: { id, status: DesignationStatus.PENDING, orgId: null },
        data: { orgId, lastChangedBy: changedBy, lastChangedDateTime: at }
      })
    );
  }

  async activate(id: string, activation: Activation, changedBy: string): Promise<boolean> {
    return this.changed(
      this.db.foundational_designations.updateMany({
        where: { id, status: DesignationStatus.PENDING },
        data: {
          status: DesignationStatus.ACTIVE,
          publishingDid: activation.publishingDid,
          didMethodAtActivation: activation.didMethodAtActivation,
          trustRegistryEntryId: activation.trustRegistryEntryId,
          activatedAt: activation.at,
          effectiveFrom: activation.at,
          lastChangedBy: changedBy,
          lastChangedDateTime: activation.at
        }
      })
    );
  }

  async withdraw(id: string, withdrawal: Withdrawal): Promise<boolean> {
    return this.changed(
      this.db.foundational_designations.updateMany({
        where: { id, status: DesignationStatus.PENDING },
        data: {
          status: DesignationStatus.WITHDRAWN,
          withdrawnAt: withdrawal.at,
          withdrawnBy: withdrawal.withdrawnBy,
          withdrawReason: withdrawal.withdrawReason,
          reason: withdrawal.reason,
          lastChangedBy: withdrawal.changedBy ?? withdrawal.withdrawnBy ?? undefined,
          lastChangedDateTime: withdrawal.at
        }
      })
    );
  }

  async lockForDecision(id: string): Promise<void> {
    await this.db.$queryRaw`SELECT 1 FROM "foundational_designations" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }

  async lockOrganisation(orgId: string): Promise<void> {
    // NO KEY UPDATE, so inserts that only reference the organisation are not held up.
    await this.db.$queryRaw`SELECT 1 FROM "organisation" WHERE "id" = ${orgId}::uuid FOR NO KEY UPDATE`;
  }

  async ndiAccessGranted(orgId: string, principalEmail: string): Promise<boolean> {
    const role = await this.verifierRole();
    if (!role) {
      return false;
    }
    // As strict as step 4's lookup: it accepts only an invitation for VERIFIER alone, to exactly this address.
    const [invited, member] = await Promise.all([
      this.db.org_invitations.count({
        where: {
          orgId,
          email: principalEmail,
          deletedAt: null,
          status: Invitation.PENDING,
          orgRoles: { equals: [role.id] }
        }
      }),
      this.db.user_org_roles.count({ where: { orgId, orgRoleId: role.id, user: { email: principalEmail } } })
    ]);
    return 0 < invited || 0 < member;
  }

  async grantNdiAccess(orgId: string, principalEmail: string, grantedBy: string): Promise<string> {
    const role = await this.verifierRole();
    if (!role) {
      throw new Error('The verifier role is missing');
    }
    // The same record and audit entry as the members screen writes, so the principal accepts it the usual way.
    const created = await this.db.org_invitations.create({
      data: {
        email: principalEmail,
        userId: grantedBy,
        orgId,
        orgRoles: [role.id],
        status: Invitation.PENDING,
        createdBy: grantedBy,
        lastChangedBy: grantedBy
      }
    });
    await append(
      this.db as unknown as AuditTransaction,
      memberInvitationAuditEntry('SENT', created, grantedBy, { orgRoleIds: [role.id] })
    );
    return created.id;
  }

  async organisationName(orgId: string): Promise<string | null> {
    const org = await this.db.organisation.findUnique({ where: { id: orgId }, select: { name: true } });
    return org?.name ?? null;
  }

  async namesOf(userIds: string[]): Promise<Map<string, string>> {
    const users = await this.db.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, firstName: true, lastName: true, identityAnchor: { select: { verifiedName: true } } }
    });
    const names = new Map<string, string>();
    for (const user of users) {
      const name =
        user.identityAnchor?.verifiedName || [user.firstName, user.lastName].filter(Boolean).join(' ') || null;
      if (name) {
        names.set(user.id, name);
      }
    }
    return names;
  }

  private verifierRole(): Promise<{ id: string } | null> {
    return this.db.org_roles.findFirst({ where: { name: OrgRoles.VERIFIER }, select: { id: true } });
  }

  private async changed(update: Promise<{ count: number }>): Promise<boolean> {
    return 1 === (await update).count;
  }
}
