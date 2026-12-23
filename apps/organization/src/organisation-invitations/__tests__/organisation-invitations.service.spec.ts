/**
 * FLOW-ONB-02 — Kind O and Kind A invitations. Test names cite the spec's acceptance criteria.
 *
 * Constructed directly with an in-memory store that enforces Annex C.3's one-live-invitation rule
 * and rolls back on error, like a transaction. The database-level rules themselves (AC-22) are
 * tested against a migrated schema, not here.
 */
import { HttpException, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AuditTransaction, MAX_DETAIL_BYTES } from '@credebl/audit-chain';
import { NormalisedEntry } from '@credebl/audit-chain/entry';
import { isNdiRootAccount } from '@credebl/common/root-account';
import { CreateInvitationInput, OrganisationInvitationsService } from '../organisation-invitations.service';
import { ChainedInvitationAudit } from '../organisation-invitations.adapters';
import {
  DesignationScopeItem,
  DesignationSummary,
  DesignationWithdrawalReason,
  InvitationActor,
  InvitationAuditEvent,
  InvitationDesignations,
  InvitationErrorCode,
  InvitationKind,
  InvitationPurpose,
  InvitationStatus,
  LiveInvitationExistsError,
  NewOrganisationInvitation,
  OrganisationInvitation,
  OrganisationInvitationStore,
  PlatformInvitationFilter
} from '../organisation-invitations.types';

// append() without a database: the same checks on the entry, then it is kept on the fake store.
jest.mock('@credebl/audit-chain', () => {
  const { normaliseEntry } = jest.requireActual('@credebl/audit-chain/entry');
  return {
    ...jest.requireActual('@credebl/audit-chain'),
    append: jest.fn(async (tx: { entries: unknown[] }, entry: unknown) => {
      tx.entries.push(normaliseEntry(entry));
    })
  };
});

const DAY = 24 * 60 * 60 * 1000;
const ADMIN_ORG_ID = randomUUID();
const LINK = /[a-z][a-z0-9+.-]*:\/\//i;
const THIRTY_ONE_DAYS = 31 * DAY;
const ROOT_EMAIL = 'root@ndi.bt';

interface Person extends InvitationActor {
  name: string;
}

/** A designation row, as the register's tables hold it (migration 20261210010000_designations). */
interface FakeDesignation {
  id: string;
  kind: 'NEW_ORGANISATION' | 'EXISTING_ORGANISATION';
  createdBy: string;
  lastChangedBy: string;
  legalBasis: string;
  scope: DesignationScopeItem[];
  status: 'PENDING' | 'ACTIVE' | 'WITHDRAWN';
  approvedBy: string | null;
  acceptedBy: string | null;
  withdrawnBy: string | null;
  withdrawnAt: Date | null;
  withdrawReason: string | null;
  reason: string | null;
}

/** EW-FLOW5-SD Annex A.1's withdrawal check, as the table enforces it. */
const REASON_REQUIRED = new Set(['REFUSED', 'DECLINED', 'WITHDRAWN_BY_NDI']);
const WITHDRAWN_BY_NO_ONE = new Set(['INVITATION_EXPIRED', 'INVITATION_VOID']);

class FakeStore implements OrganisationInvitationStore {
  rows = new Map<string, OrganisationInvitation>();
  admins = new Set<string>();
  people = new Map<string, Person>();
  audit: InvitationAuditEvent[] = [];
  /** The designation register's rows, kept here so they roll back with the invitation's transaction. */
  designations = new Map<string, FakeDesignation>();
  /** What append() was given, after its own validation. */
  entries: NormalisedEntry[] = [];
  private depth = 0;

  async findById(id: string): Promise<OrganisationInvitation | null> {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async findLive(
    kind: InvitationKind,
    email: string,
    purpose: InvitationPurpose | null
  ): Promise<OrganisationInvitation | null> {
    return (
      [...this.rows.values()].find(
        (r) =>
          r.kind === kind &&
          r.email === email &&
          (InvitationKind.PLATFORM_ADMIN === kind || r.purpose === purpose) &&
          (InvitationStatus.PENDING === r.status || InvitationStatus.PENDING_APPROVAL === r.status)
      ) ?? null
    );
  }

  async listForEmail(email: string): Promise<OrganisationInvitation[]> {
    return [...this.rows.values()].filter((r) => r.email === email);
  }

  async listForPlatform(filter: PlatformInvitationFilter): Promise<{ items: OrganisationInvitation[]; total: number }> {
    // Newest first: rows were inserted in creation order.
    const matching = [...this.rows.values()]
      .reverse()
      .filter(
        (r) =>
          (!filter.createdBy || r.createdBy === filter.createdBy) &&
          (!filter.status || r.status === filter.status) &&
          (!filter.kind || r.kind === filter.kind)
      );
    return { items: matching.slice(filter.skip, filter.skip + filter.take), total: matching.length };
  }

  async listOverdue(now: Date, limit: number): Promise<OrganisationInvitation[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          (InvitationStatus.PENDING === r.status && r.expiresAt && r.expiresAt <= now) ||
          (InvitationStatus.PENDING_APPROVAL === r.status && r.approvalDeadline && r.approvalDeadline <= now)
      )
      .slice(0, limit);
  }

  async create(data: NewOrganisationInvitation): Promise<OrganisationInvitation> {
    if (await this.findLive(data.kind, data.email, data.purpose)) {
      throw new LiveInvitationExistsError();
    }
    const now = new Date();
    const row: OrganisationInvitation = {
      id: randomUUID(),
      createDateTime: now,
      lastChangedDateTime: now,
      accreditationId: null,
      registeredOrgId: null,
      approvedBy: null,
      approvedAt: null,
      rejectedBy: null,
      rejectedAt: null,
      rejectReason: null,
      infoRequestedBy: null,
      infoRequestedAt: null,
      infoRequest: null,
      infoRespondedAt: null,
      infoResponse: null,
      acceptedBy: null,
      acceptedAt: null,
      declinedAt: null,
      revokedBy: null,
      revokedAt: null,
      revokeReason: null,
      voidedAt: null,
      voidReason: null,
      ...data
    };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async updateIfStatus(id: string, expected: InvitationStatus, change: object): Promise<OrganisationInvitation | null> {
    const row = this.rows.get(id);
    if (!row || row.status !== expected) {
      return null;
    }
    Object.assign(row, change);
    return { ...row };
  }

  async listPlatformAdmins(): Promise<{ id: string; email: string | null; isRootAccount: boolean }[]> {
    return [...this.admins].map((id) => ({
      id,
      email: this.people.get(id)?.email ?? null,
      isRootAccount: this.people.get(id)?.isRootAccount ?? false
    }));
  }

  async isPlatformAdmin(userId: string): Promise<boolean> {
    return this.admins.has(userId);
  }

  async getUserName(userId: string): Promise<string | null> {
    return this.people.get(userId)?.name ?? null;
  }

  nameLookups: string[][] = [];
  async getUserNames(userIds: string[]): Promise<Map<string, string>> {
    this.nameLookups.push(userIds);
    const names = new Map<string, string>();
    userIds.forEach((id) => this.people.get(id)?.name && names.set(id, this.people.get(id).name));
    return names;
  }

  async grantPlatformAdmin(userId: string): Promise<void> {
    this.admins.add(userId);
  }

  transactionClient(): AuditTransaction {
    if (!this.depth) {
      throw new Error('audit recorded outside a transaction');
    }
    return this as unknown as AuditTransaction;
  }

  async platformAdminOrganisationId(): Promise<string> {
    return ADMIN_ORG_ID;
  }

  async transaction<T>(work: (store: OrganisationInvitationStore) => Promise<T>): Promise<T> {
    const rows = new Map([...this.rows].map(([k, v]) => [k, { ...v }]));
    const admins = new Set(this.admins);
    const audit = [...this.audit];
    const entries = [...this.entries];
    const designations = new Map([...this.designations].map(([k, v]) => [k, { ...v }]));
    this.depth++;
    try {
      return await work(this);
    } catch (error) {
      this.rows = rows;
      this.admins = admins;
      this.audit = audit;
      this.entries = entries;
      this.designations = designations;
      throw error;
    } finally {
      this.depth--;
    }
  }

  serialisedCalls = 0;

  async serialisedOnPlatformAdmins<T>(work: (store: OrganisationInvitationStore) => Promise<T>): Promise<T> {
    this.serialisedCalls++;
    return this.transaction(work);
  }
}

/**
 * The register as the Prisma adapter drives it: writes only inside the invitation's transaction, and only
 * from PENDING, as the tables' triggers allow.
 */
class FakeDesignations implements InvitationDesignations {
  constructor(private readonly store: FakeStore) {}

  private inTransaction(tx: OrganisationInvitationStore): FakeStore {
    tx.transactionClient(); // throws outside a transaction, as the Prisma adapter does
    return tx as FakeStore;
  }

  async propose(
    tx: OrganisationInvitationStore,
    proposal: { proposedBy: string; legalBasis: string; scope: DesignationScopeItem[] }
  ): Promise<string> {
    const store = this.inTransaction(tx);
    const id = randomUUID();
    store.designations.set(id, {
      id,
      kind: 'NEW_ORGANISATION',
      createdBy: proposal.proposedBy,
      lastChangedBy: proposal.proposedBy,
      legalBasis: proposal.legalBasis,
      scope: proposal.scope.map((item) => ({ ...item })),
      status: 'PENDING',
      approvedBy: null,
      acceptedBy: null,
      withdrawnBy: null,
      withdrawnAt: null,
      withdrawReason: null,
      reason: null
    });
    return id;
  }

  async recordApproval(tx: OrganisationInvitationStore, id: string, approvedBy: string): Promise<boolean> {
    const row = this.inTransaction(tx).designations.get(id);
    if ('PENDING' !== row?.status || row.approvedBy) {
      return false;
    }
    if (row.createdBy === approvedBy) {
      throw new Error('designations_distinct_approver_check'); // the table's CHECK
    }
    Object.assign(row, { approvedBy, lastChangedBy: approvedBy });
    return true;
  }

  async recordAcceptance(tx: OrganisationInvitationStore, id: string, acceptedBy: string): Promise<boolean> {
    const row = this.inTransaction(tx).designations.get(id);
    if ('PENDING' !== row?.status || row.acceptedBy) {
      return false;
    }
    Object.assign(row, { acceptedBy, lastChangedBy: acceptedBy });
    return true;
  }

  async withdraw(
    tx: OrganisationInvitationStore,
    id: string,
    withdrawal: {
      withdrawReason: DesignationWithdrawalReason;
      reason: string | null;
      withdrawnBy: string | null;
      changedBy: string;
      at: Date;
    }
  ): Promise<void> {
    const row = this.inTransaction(tx).designations.get(id);
    if ('PENDING' === row?.status) {
      const { withdrawReason, reason, withdrawnBy } = withdrawal;
      if (
        (REASON_REQUIRED.has(withdrawReason) && !reason?.trim()) ||
        (!WITHDRAWN_BY_NO_ONE.has(withdrawReason) && !withdrawnBy)
      ) {
        throw new Error('foundational_designations_withdrawal_check'); // the table's CHECK
      }
      Object.assign(row, {
        status: 'WITHDRAWN',
        withdrawnBy,
        withdrawnAt: withdrawal.at,
        withdrawReason,
        reason,
        lastChangedBy: withdrawal.changedBy
      });
    }
  }

  describeCalls = 0;
  async describe(tx: OrganisationInvitationStore | null, ids: string[]): Promise<Map<string, DesignationSummary>> {
    this.describeCalls++;
    const rows = ((tx as FakeStore) ?? this.store).designations;
    const found = new Map<string, DesignationSummary>();
    for (const id of ids) {
      const row = rows.get(id);
      if (row) {
        found.set(id, { id, status: row.status, legalBasis: row.legalBasis, scope: row.scope.map((i) => ({ ...i })) });
      }
    }
    return found;
  }
}

interface Harness {
  store: FakeStore;
  designations: FakeDesignations;
  service: OrganisationInvitationsService;
  notifier: { invitationSent: jest.Mock; inviterTold: jest.Mock; approverTold: jest.Mock };
  logs: string[];
  confirmed: Set<string>;
  person: (
    name: string,
    opts?: { admin?: boolean; confirmed?: boolean; verified?: boolean; email?: string; root?: boolean }
  ) => Person;
  root: Person;
  /** Whether an account is marked isRootAccount. While none is, the flag is false for everyone. */
  rootKnown: { value: boolean };
}

function setUp(): Harness {
  const store = new FakeStore();
  const confirmed = new Set<string>();
  const logs: string[] = [];
  const logger = {
    log: jest.fn((m: string) => logs.push(m)),
    warn: jest.fn((m: string) => logs.push(m)),
    error: jest.fn((m: string) => logs.push(m))
  };
  const notifier = {
    invitationSent: jest.fn(async () => true),
    inviterTold: jest.fn(async () => undefined),
    approverTold: jest.fn(async () => undefined)
  };
  const rootKnown = { value: true };
  const chained = new ChainedInvitationAudit();
  const designations = new FakeDesignations(store);
  const service = new OrganisationInvitationsService(
    store,
    {
      isRootAccount: (u): boolean => rootKnown.value && isNdiRootAccount(u),
      isRootAccountKnown: async (): Promise<boolean> => rootKnown.value
    },
    { isConfirmed: async (id): Promise<boolean> => confirmed.has(id) },
    {
      record: async (s, event): Promise<void> => {
        (s as FakeStore).audit.push(event);
        await chained.record(s, event);
      }
    },
    notifier,
    designations,
    logger as unknown as Logger
  );

  const person = (
    name: string,
    opts: { admin?: boolean; confirmed?: boolean; verified?: boolean; email?: string; root?: boolean } = {}
  ): Person => {
    const p: Person = {
      id: randomUUID(),
      name,
      email: opts.email ?? `${name.toLowerCase()}@ndi.bt`,
      isEmailVerified: opts.verified ?? true,
      isRootAccount: opts.root ?? false
    };
    store.people.set(p.id, p);
    if (opts.admin) {
      store.admins.add(p.id);
    }
    if (opts.confirmed ?? true) {
      confirmed.add(p.id);
    }
    return p;
  };

  const root = person('Root', { admin: true, confirmed: false, email: ROOT_EMAIL, root: true });
  return { store, designations, service, notifier, logs, confirmed, person, root, rootKnown };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof HttpException) {
      return (error.getResponse() as { code: string }).code;
    }
    throw error;
  }
}

const kindA = (email: string): CreateInvitationInput => ({ kind: InvitationKind.PLATFORM_ADMIN, email });
const SCOPE: DesignationScopeItem[] = [
  { entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' },
  { entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }
];
const LEGAL_BASIS = 'Companies Act of Bhutan 2016, section 4';

/** A FOUNDATIONAL_ISSUER invitation brings its designation's scope and legal basis (EW-FLOW5-SD §3.1). */
const kindO = (email: string, purpose = InvitationPurpose.FOUNDATIONAL_ISSUER): CreateInvitationInput => ({
  kind: InvitationKind.ORGANISATION,
  email,
  orgName: 'Registrar of Companies',
  registrationNumber: 'GOV-001',
  purpose,
  ...(InvitationPurpose.FOUNDATIONAL_ISSUER === purpose ? { scope: SCOPE, legalBasis: LEGAL_BASIS } : {})
});

describe('OrganisationInvitationsService', () => {
  let ctx: ReturnType<typeof setUp>;
  let dorji: Person;
  let pema: Person;

  beforeEach(() => {
    ctx = setUp();
    dorji = ctx.person('Dorji', { admin: true });
    pema = ctx.person('Pema', { admin: true });
  });

  describe('issuing (step 1)', () => {
    it('records a Kind A invitation PENDING_APPROVAL with a 30-day approval deadline, and sends nothing', async () => {
      const { invitation, created } = await ctx.service.create(dorji, kindA('  New.Admin@NDI.bt '));

      expect(created).toBe(true);
      expect(invitation).toMatchObject({
        kind: InvitationKind.PLATFORM_ADMIN,
        email: 'new.admin@ndi.bt',
        status: InvitationStatus.PENDING_APPROVAL,
        requiresApproval: true,
        createdBy: dorji.id,
        expiresAt: null
      });
      expect(invitation.approvalDeadline.getTime() - Date.now()).toBeGreaterThan(29 * DAY);
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
      expect(ctx.store.audit.map((e) => e.action)).toEqual(['CREATED']);
    });

    it('sends a business-registration Kind O straight away: no second approval (P3), 30-day expiry', async () => {
      const { invitation, delivered } = await ctx.service.create(
        dorji,
        kindO('owner@business.bt', InvitationPurpose.BUSINESS_REGISTRATION)
      );

      expect(invitation.status).toBe(InvitationStatus.PENDING);
      expect(invitation.requiresApproval).toBe(false);
      expect(invitation.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * DAY);
      expect(delivered).toBe(true);
    });

    it('needs approval for a foundational-issuer Kind O', async () => {
      const { invitation } = await ctx.service.create(dorji, kindO('registrar@moice.gov.bt'));
      expect(invitation.status).toBe(InvitationStatus.PENDING_APPROVAL);
    });

    it('is idempotent on (email, purpose): a second request returns the live invitation', async () => {
      const first = await ctx.service.create(dorji, kindO('registrar@moice.gov.bt'));
      const second = await ctx.service.create(pema, kindO('REGISTRAR@moice.gov.bt'));

      expect(second).toEqual({ invitation: first.invitation, created: false });
      expect(ctx.store.rows.size).toBe(1);
    });

    it('E1: refuses someone who is not a Platform Admin, recording nothing', async () => {
      const outsider = ctx.person('Outsider');
      expect(await codeOf(ctx.service.create(outsider, kindA('x@ndi.bt')))).toBe(InvitationErrorCode.E1_NOT_AUTHORISED);
      expect(ctx.store.rows.size).toBe(0);
    });

    it('E3: refuses a Kind A invitation to someone already a Platform Admin', async () => {
      expect(await codeOf(ctx.service.create(dorji, kindA('PEMA@ndi.bt')))).toBe(
        InvitationErrorCode.E3_ALREADY_PLATFORM_ADMIN
      );
    });

    it('AC-12: with only one named Platform Admin active, an invitation needing approval is not issued and the shortfall is logged', async () => {
      ctx.store.admins.delete(pema.id);

      expect(await codeOf(ctx.service.create(dorji, kindA('x@ndi.bt')))).toBe(InvitationErrorCode.E12_NO_SECOND_ADMIN);
      expect(ctx.store.rows.size).toBe(0);
      expect(ctx.logs.some((l) => l.includes('PLATFORM_ADMIN_SHORTFALL'))).toBe(true);
    });

    it.each([
      ['an admin (Kind A)', kindA],
      ['an agency (Kind O)', kindO]
    ])(
      'AC-17: an unconfirmed Platform Admin cannot issue %s invitation (E15), and can once confirmed',
      async (_, kind) => {
        ctx.confirmed.delete(dorji.id);
        expect(await codeOf(ctx.service.create(dorji, kind('x@agency.gov.bt')))).toBe(
          InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED
        );
        expect(ctx.store.rows.size).toBe(0);

        ctx.confirmed.add(dorji.id);
        expect((await ctx.service.create(dorji, kind('x@agency.gov.bt'))).created).toBe(true);
      }
    );

    it.each([
      ['a missing email', { kind: InvitationKind.PLATFORM_ADMIN, email: ' ' }],
      ['an unknown kind', { kind: 'MEMBER', email: 'x@ndi.bt' }],
      ['Kind O with no organisation name', { ...kindO('x@ndi.bt'), orgName: '' }],
      ['Kind O with an unknown purpose', { ...kindO('x@ndi.bt'), purpose: 'OTHER' }],
      ['Kind O for an accreditation (created by FLOW-ACC-01)', kindO('x@ndi.bt', InvitationPurpose.ACCREDITATION)],
      [
        'a scope on a non-issuer purpose',
        { ...kindO('x@ndi.bt', InvitationPurpose.BUSINESS_REGISTRATION), scope: SCOPE }
      ],
      [
        'a legal basis on a non-issuer purpose',
        { ...kindO('x@ndi.bt', InvitationPurpose.BUSINESS_REGISTRATION), legalBasis: LEGAL_BASIS }
      ],
      ['a designation id from the caller', { ...kindO('x@ndi.bt'), designationId: randomUUID() }],
      [
        'a designation id from the caller, on a non-issuer purpose',
        { ...kindO('x@ndi.bt', InvitationPurpose.BUSINESS_REGISTRATION), designationId: randomUUID() }
      ],
      ['a foundational issuer with no scope', { ...kindO('x@ndi.bt'), scope: undefined }],
      ['a foundational issuer with an empty scope', { ...kindO('x@ndi.bt'), scope: [] }],
      ['a foundational issuer with no legal basis', { ...kindO('x@ndi.bt'), legalBasis: '  ' }],
      [
        'a scope pair with no credential type',
        { ...kindO('x@ndi.bt'), scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: '' }] }
      ],
      ['the same scope pair twice', { ...kindO('x@ndi.bt'), scope: [SCOPE[0], { ...SCOPE[0] }] }],
      [
        'more than 20 scope pairs',
        {
          ...kindO('x@ndi.bt'),
          scope: Array.from({ length: 21 }, (_, i) => ({ entityType: `TYPE_${i}`, credentialType: 'X' }))
        }
      ],
      ['Kind A naming an organisation', { ...kindA('x@ndi.bt'), orgName: 'Something' }],
      ['Kind A with a scope', { ...kindA('x@ndi.bt'), scope: SCOPE }],
      ['Kind A with a legal basis', { ...kindA('x@ndi.bt'), legalBasis: LEGAL_BASIS }]
    ])('refuses %s', async (_label, input) => {
      expect(await codeOf(ctx.service.create(dorji, input as never))).toBe(InvitationErrorCode.INVALID_REQUEST);
    });

    it('FLOW-ORG-02 AC-24: refuses a scope naming 11 distinct credential types, saying the limit; nothing is written', async () => {
      const scope = Array.from({ length: 11 }, (_, i) => ({ entityType: 'COMPANY', credentialType: `Credential${i}` }));

      const refusal = await ctx.service.create(dorji, { ...kindO('x@ndi.bt'), scope }).catch((error) => error);

      expect(refusal).toBeInstanceOf(HttpException);
      expect(refusal.getStatus()).toBe(400);
      expect(refusal.getResponse()).toEqual({
        code: InvitationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES,
        message: 'A designation can name at most 10 credential types.'
      });
      expect(ctx.store.rows.size).toBe(0);
      expect(ctx.store.designations.size).toBe(0);
    });

    it('FLOW-ORG-02 AC-24: counts a credential type named for several entity types once', async () => {
      const scope = Array.from({ length: 20 }, (_, i) => ({
        entityType: `TYPE_${i}`,
        credentialType: `Credential${i % 10}`
      }));

      const { invitation } = await ctx.service.create(dorji, { ...kindO('x@ndi.bt'), scope });

      expect(ctx.store.designations.get(invitation.designationId)).toMatchObject({ scope });
    });
  });

  describe('the root account (S9, P8)', () => {
    beforeEach(() => {
      ctx.store.admins.delete(pema.id);
      ctx.store.admins.delete(dorji.id);
    });

    it('AC-13: issues a Kind A at bootstrap with custodians named; sent at once, logged as a root-account use', async () => {
      const { invitation, delivered } = await ctx.service.create(ctx.root, {
        ...kindA('first.admin@ndi.bt'),
        rootCustodians: ['Custodian One', ' Custodian Two '],
        rootReason: 'Bootstrap'
      });

      expect(invitation).toMatchObject({
        status: InvitationStatus.PENDING,
        issuedByRoot: true,
        requiresApproval: false,
        rootCustodians: ['Custodian One', 'Custodian Two'],
        rootReason: 'Bootstrap'
      });
      expect(delivered).toBe(true);
      expect(ctx.logs.find((l) => l.includes('ROOT_ACCOUNT_USED'))).toContain('Custodian One, Custodian Two');
    });

    it('is not refused for being unconfirmed: the root account is never anchored (AC-17)', async () => {
      expect(ctx.confirmed.has(ctx.root.id)).toBe(false);
      expect((await ctx.service.create(ctx.root, { ...kindA('a@ndi.bt'), rootCustodians: ['C1'] })).created).toBe(true);
    });

    it('AC-13: naming no custodians is refused (E14)', async () => {
      expect(await codeOf(ctx.service.create(ctx.root, kindA('a@ndi.bt')))).toBe(
        InvitationErrorCode.E14_ROOT_OUTSIDE_S9
      );
    });

    it('AC-15: with two named admins active it is refused (E14) and logged as a control failure', async () => {
      ctx.store.admins.add(dorji.id);
      ctx.store.admins.add(pema.id);

      expect(await codeOf(ctx.service.create(ctx.root, { ...kindA('a@ndi.bt'), rootCustodians: ['C1'] }))).toBe(
        InvitationErrorCode.E14_ROOT_OUTSIDE_S9
      );
      expect(ctx.logs.some((l) => l.includes('ROOT_ACCOUNT_USED control failure'))).toBe(true);
    });

    it('issues no Kind O (S9)', async () => {
      expect(await codeOf(ctx.service.create(ctx.root, { ...kindO('a@x.bt'), rootCustodians: ['C1'] }))).toBe(
        InvitationErrorCode.E14_ROOT_OUTSIDE_S9
      );
    });

    it('AC-16: once two named admins are active, a still-pending root-issued invitation is VOID at acceptance', async () => {
      const invitee = ctx.person('Invitee', { email: 'late@ndi.bt' });
      const { invitation } = await ctx.service.create(ctx.root, { ...kindA('late@ndi.bt'), rootCustodians: ['C1'] });
      ctx.store.admins.add(dorji.id);
      ctx.store.admins.add(pema.id);

      expect(await codeOf(ctx.service.accept(invitee, invitation.id))).toBe(InvitationErrorCode.E6_VOID);
      expect(ctx.store.rows.get(invitation.id)?.status).toBe(InvitationStatus.VOID);
      expect(ctx.store.admins.has(invitee.id)).toBe(false);
      expect(ctx.store.serialisedCalls).toBeGreaterThan(0);
    });
  });

  describe('when the service cannot tell who the root account is (no account marked isRootAccount)', () => {
    it('refuses to issue, approve, reject or ask (fail closed), changes nothing, and logs why', async () => {
      const pending = (await ctx.service.create(dorji, kindA('new.admin@ndi.bt'))).invitation;
      ctx.rootKnown.value = false;

      expect(await codeOf(ctx.service.create(dorji, kindA('other.admin@ndi.bt')))).toBe(
        InvitationErrorCode.UNAVAILABLE
      );
      // Unrecognised, the root account would otherwise pass as an ordinary Platform Admin here (Dev's probe:
      // root, given an anchor, rejected a Kind A invitation).
      ctx.confirmed.add(ctx.root.id);
      for (const decide of [
        (): Promise<unknown> => ctx.service.approve(ctx.root, pending.id),
        (): Promise<unknown> => ctx.service.reject(ctx.root, pending.id, 'Not needed'),
        (): Promise<unknown> => ctx.service.requestInformation(ctx.root, pending.id, 'Who is this?'),
        (): Promise<unknown> => ctx.service.approve(pema, pending.id)
      ]) {
        expect(await codeOf(decide())).toBe(InvitationErrorCode.UNAVAILABLE);
      }

      expect(ctx.store.rows.get(pending.id)).toMatchObject({
        status: InvitationStatus.PENDING_APPROVAL,
        infoRequest: null
      });
      expect(ctx.store.rows.size).toBe(1);
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
      expect(ctx.notifier.inviterTold).not.toHaveBeenCalled();
      expect(ctx.logs.filter((l) => l.includes('[security] ROOT_ACCOUNT_UNKNOWN'))).toHaveLength(5);
    });

    it('refuses an acceptance too, since the S9 re-check counts named admins', async () => {
      const pending = (await ctx.service.create(dorji, kindA('invitee@ndi.bt'))).invitation;
      await ctx.service.approve(pema, pending.id);
      const invitee = ctx.person('Invitee', { email: 'invitee@ndi.bt' });
      ctx.rootKnown.value = false;

      expect(await codeOf(ctx.service.accept(invitee, pending.id))).toBe(InvitationErrorCode.UNAVAILABLE);
      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.PENDING);
      expect(ctx.store.admins.has(invitee.id)).toBe(false);
    });
  });

  describe('second approval (step 2)', () => {
    let pending: OrganisationInvitation;
    beforeEach(async () => {
      pending = (await ctx.service.create(dorji, kindA('new.admin@ndi.bt'))).invitation;
    });

    it('a second, distinct Platform Admin approves: PENDING with a 14-day expiry, and the invitation is sent', async () => {
      const { invitation, delivered } = await ctx.service.approve(pema, pending.id);

      expect(invitation).toMatchObject({ status: InvitationStatus.PENDING, approvedBy: pema.id });
      expect(invitation.expiresAt.getTime() - Date.now()).toBeGreaterThan(13 * DAY);
      expect(invitation.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(14 * DAY);
      expect(delivered).toBe(true);
      expect(ctx.store.audit.map((e) => e.action)).toEqual(['CREATED', 'APPROVED']);
    });

    it('AC-03: the inviter cannot approve their own invitation (E11); the attempt is logged', async () => {
      expect(await codeOf(ctx.service.approve(dorji, pending.id))).toBe(InvitationErrorCode.E11_SELF_APPROVAL);
      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);
      expect(ctx.logs.some((l) => l.includes('SELF_APPROVAL control failure'))).toBe(true);
    });

    it('AC-11: the root account cannot approve (E13); logged as a root-account use; still PENDING_APPROVAL', async () => {
      expect(await codeOf(ctx.service.approve(ctx.root, pending.id))).toBe(InvitationErrorCode.E13_ROOT_CANNOT_APPROVE);
      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);
      expect(ctx.logs.some((l) => l.includes('ROOT_ACCOUNT_USED control failure'))).toBe(true);
    });

    it('AC-17: an unconfirmed approver of an admin (Kind A) invitation is refused (E15) and nothing changes', async () => {
      ctx.confirmed.delete(pema.id);
      expect(await codeOf(ctx.service.approve(pema, pending.id))).toBe(InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED);
      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);
    });

    it('AC-17: an unconfirmed approver of an agency (Kind O) invitation is refused (E15), and can approve once confirmed', async () => {
      const agency = (await ctx.service.create(dorji, kindO('official@moice.gov.bt'))).invitation;
      expect(agency.status).toBe(InvitationStatus.PENDING_APPROVAL);

      ctx.confirmed.delete(pema.id);
      expect(await codeOf(ctx.service.approve(pema, agency.id))).toBe(InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED);
      expect(ctx.store.rows.get(agency.id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);

      ctx.confirmed.add(pema.id);
      expect((await ctx.service.approve(pema, agency.id)).invitation.status).toBe(InvitationStatus.PENDING);
    });

    it('AC-20: a refusal with a reason is REJECTED, unsent, the inviter told, and can never be approved', async () => {
      const rejected = await ctx.service.reject(pema, pending.id, '  Not NDI staff  ');

      expect(rejected).toMatchObject({
        status: InvitationStatus.REJECTED,
        rejectedBy: pema.id,
        rejectReason: 'Not NDI staff'
      });
      expect(ctx.notifier.inviterTold).toHaveBeenCalledWith(expect.objectContaining({ id: pending.id }), 'REJECTED');
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
      expect(await codeOf(ctx.service.approve(pema, pending.id))).toBe(InvitationErrorCode.WRONG_STATE);
    });

    it.each([[''], ['   '], [undefined]])('AC-20: a refusal with no reason (%p) is refused (E16)', async (reason) => {
      expect(await codeOf(ctx.service.reject(pema, pending.id, reason))).toBe(InvitationErrorCode.E16_REASON_REQUIRED);
    });

    it('AC-04 / E10: never approved, it expires unsent after 30 days and the inviter is told', async () => {
      const later = new Date(Date.now() + THIRTY_ONE_DAYS);

      expect(await ctx.service.expireOverdue(later)).toBe(1);
      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.EXPIRED);
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
      expect(ctx.notifier.inviterTold).toHaveBeenCalledWith(expect.objectContaining({ id: pending.id }), 'EXPIRED');
    });

    it('AC-27: the approver asks, the inviter replies; still PENDING_APPROVAL, deadline unchanged', async () => {
      const asked = await ctx.service.requestInformation(pema, pending.id, 'Which division?');
      const answered = await ctx.service.respondToInformationRequest(dorji, pending.id, 'Digital services');

      expect(asked).toMatchObject({
        status: InvitationStatus.PENDING_APPROVAL,
        infoRequest: 'Which division?',
        infoRequestedBy: pema.id
      });
      expect(answered).toMatchObject({ status: InvitationStatus.PENDING_APPROVAL, infoResponse: 'Digital services' });
      expect(answered.approvalDeadline).toEqual(pending.approvalDeadline);
      expect(ctx.store.audit.map((e) => e.action)).toEqual(['CREATED', 'INFO_REQUESTED', 'INFO_RESPONDED']);
    });

    it('E8: a failed email never undoes a saved change: reject, ask and reply still answer, and only the error name is logged', async () => {
      const smtp = (): Error => Object.assign(new Error('SMTP refused dorji@ndi.bt'), { name: 'SmtpError' });
      ctx.notifier.inviterTold.mockRejectedValue(smtp());
      ctx.notifier.approverTold.mockRejectedValue(smtp());

      expect((await ctx.service.requestInformation(pema, pending.id, 'Which division?')).infoRequest).toBe(
        'Which division?'
      );
      expect((await ctx.service.respondToInformationRequest(dorji, pending.id, 'Digital services')).infoResponse).toBe(
        'Digital services'
      );
      expect((await ctx.service.reject(pema, pending.id, 'Not NDI staff')).status).toBe(InvitationStatus.REJECTED);

      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.REJECTED);
      expect(ctx.store.audit.map((e) => e.action)).toEqual(['CREATED', 'INFO_REQUESTED', 'INFO_RESPONDED', 'REJECTED']);
      expect(ctx.logs.filter((l) => l.includes('the email could not be sent: SmtpError'))).toHaveLength(3);
      expect(ctx.logs.join('\n')).not.toContain('dorji@ndi.bt');
    });

    it('E8: an approval refused as overdue still answers E4 when the email to the inviter fails', async () => {
      ctx.notifier.inviterTold.mockRejectedValue(new Error('SMTP down'));
      ctx.store.rows.get(pending.id).approvalDeadline = new Date(Date.now() - 1000);

      expect(await codeOf(ctx.service.approve(pema, pending.id))).toBe(InvitationErrorCode.E4_EXPIRED);
      expect(ctx.store.rows.get(pending.id)?.status).toBe(InvitationStatus.EXPIRED);
    });

    it('AC-27: a question from the inviter, or a reply from anyone but the inviter, is refused', async () => {
      expect(await codeOf(ctx.service.requestInformation(dorji, pending.id, 'Q?'))).toBe(
        InvitationErrorCode.E11_SELF_APPROVAL
      );
      await ctx.service.requestInformation(pema, pending.id, 'Q?');
      expect(await codeOf(ctx.service.respondToInformationRequest(pema, pending.id, 'A'))).toBe(
        InvitationErrorCode.E1_NOT_AUTHORISED
      );
    });
  });

  describe('the invitee (steps 5–9)', () => {
    let invitee: Person;
    let sent: OrganisationInvitation;
    beforeEach(async () => {
      invitee = ctx.person('Invitee', { email: 'Name@Agency.gov.bt' });
      const created = (await ctx.service.create(dorji, kindA('name@agency.gov.bt'))).invitation;
      sent = (await ctx.service.approve(pema, created.id)).invitation;
    });

    it('AC-14 / AC-25: accepts (address compared ignoring case) and becomes a Platform Admin, inviter and approver recorded', async () => {
      const view = await ctx.service.accept(invitee, sent.id);

      expect(view.status).toBe(InvitationStatus.ACCEPTED);
      expect(ctx.store.admins.has(invitee.id)).toBe(true);
      expect(ctx.store.rows.get(sent.id)).toMatchObject({
        createdBy: dorji.id,
        approvedBy: pema.id,
        acceptedBy: invitee.id
      });
      expect(ctx.store.serialisedCalls).toBeGreaterThan(0);
    });

    it('AC-06: accepting again is refused (E7) with no state change', async () => {
      await ctx.service.accept(invitee, sent.id);
      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBe(InvitationErrorCode.E7_ALREADY_ACCEPTED);
    });

    it('AC-18: an unconfirmed admin (Kind A) invitee is refused (E15), stays PENDING, and can accept once confirmed', async () => {
      ctx.confirmed.delete(invitee.id);
      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBe(InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED);
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.PENDING);

      ctx.confirmed.add(invitee.id);
      expect((await ctx.service.accept(invitee, sent.id)).status).toBe(InvitationStatus.ACCEPTED);
    });

    it('AC-21: another address can neither read nor accept it (E17); it stays acceptable by the invited address', async () => {
      const other = ctx.person('Other');

      expect(await codeOf(ctx.service.readForInvitee(other, sent.id))).toBe(InvitationErrorCode.E17_DIFFERENT_ADDRESS);
      expect(await codeOf(ctx.service.accept(other, sent.id))).toBe(InvitationErrorCode.E17_DIFFERENT_ADDRESS);
      expect((await ctx.service.accept(invitee, sent.id)).status).toBe(InvitationStatus.ACCEPTED);
    });

    it('AC-24: an unverified account is refused (E18) the same way whatever the invitation, and nothing changes', async () => {
      const unverified = { ...invitee, isEmailVerified: false };
      const stranger = ctx.person('Stranger', { verified: false });

      expect(await codeOf(ctx.service.readForInvitee(unverified, sent.id))).toBe(
        InvitationErrorCode.E18_EMAIL_NOT_VERIFIED
      );
      expect(await codeOf(ctx.service.accept(unverified, sent.id))).toBe(InvitationErrorCode.E18_EMAIL_NOT_VERIFIED);
      expect(await codeOf(ctx.service.decline(stranger, sent.id))).toBe(InvitationErrorCode.E18_EMAIL_NOT_VERIFIED);
      expect(await codeOf(ctx.service.readForInvitee(stranger, randomUUID()))).toBe(
        InvitationErrorCode.E18_EMAIL_NOT_VERIFIED
      );
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.PENDING);
    });

    it('shows the invitee who invited them and what it is for, and lists only sent invitations', async () => {
      await ctx.service.create(dorji, kindO('name@agency.gov.bt')); // awaiting approval: not shown

      expect(await ctx.service.readForInvitee(invitee, sent.id)).toMatchObject({
        invitedBy: 'Dorji',
        kind: InvitationKind.PLATFORM_ADMIN
      });
      expect((await ctx.service.listForInvitee(invitee)).map((v) => v.id)).toEqual([sent.id]);
    });

    it('shows the invitee the organisation the invitation has registered, if any', async () => {
      expect(await ctx.service.readForInvitee(invitee, sent.id)).toMatchObject({ registeredOrgId: null });
      ctx.store.rows.get(sent.id).registeredOrgId = 'org-1';
      expect(await ctx.service.readForInvitee(invitee, sent.id)).toMatchObject({ registeredOrgId: 'org-1' });
    });

    it('never shows the invitee one that expired before approval: it was never sent (E10)', async () => {
      const unsent = (await ctx.service.create(dorji, kindO('name@agency.gov.bt'))).invitation;
      expect(unsent.status).toBe(InvitationStatus.PENDING_APPROVAL);

      await ctx.service.expireOverdue(new Date(Date.now() + THIRTY_ONE_DAYS));
      expect(ctx.store.rows.get(unsent.id)?.status).toBe(InvitationStatus.EXPIRED);
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.EXPIRED);

      expect((await ctx.service.listForInvitee(invitee)).map((v) => v.id)).toEqual([sent.id]);
      expect(await codeOf(ctx.service.readForInvitee(invitee, unsent.id))).toBe(InvitationErrorCode.NOT_FOUND);
      expect(await codeOf(ctx.service.accept(invitee, unsent.id))).toBe(InvitationErrorCode.NOT_FOUND);
    });

    it('A2: declines; DECLINED and the inviter told', async () => {
      expect((await ctx.service.decline(invitee, sent.id)).status).toBe(InvitationStatus.DECLINED);
      expect(ctx.notifier.inviterTold).toHaveBeenCalledWith(expect.objectContaining({ id: sent.id }), 'DECLINED');
    });

    it('E8: a decline still answers DECLINED when the email to the inviter fails', async () => {
      ctx.notifier.inviterTold.mockRejectedValueOnce(new Error('SMTP down'));

      expect((await ctx.service.decline(invitee, sent.id)).status).toBe(InvitationStatus.DECLINED);
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.DECLINED);
    });

    it('AC-07: an expired invitation is refused (E4) and marked EXPIRED', async () => {
      ctx.store.rows.get(sent.id).expiresAt = new Date(Date.now() - 1000);

      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBe(InvitationErrorCode.E4_EXPIRED);
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.EXPIRED);
      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBe(InvitationErrorCode.E4_EXPIRED);
    });

    it('AC-05 / E6: the inviter lost the Platform Admin role before acceptance; VOID and no membership', async () => {
      ctx.store.admins.delete(dorji.id);

      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBe(InvitationErrorCode.E6_VOID);
      expect(ctx.store.rows.get(sent.id)).toMatchObject({ status: InvitationStatus.VOID });
      expect(ctx.store.admins.has(invitee.id)).toBe(false);
    });

    it('AC-18: an unconfirmed agency (Kind O) official is refused (E15), stays PENDING, and can accept once confirmed', async () => {
      const official = ctx.person('Official', { email: 'official@moice.gov.bt', confirmed: false });
      const o = (await ctx.service.create(dorji, kindO('official@moice.gov.bt'))).invitation;
      await ctx.service.approve(pema, o.id);

      expect(await codeOf(ctx.service.accept(official, o.id))).toBe(InvitationErrorCode.E15_IDENTITY_NOT_CONFIRMED);
      expect(ctx.store.rows.get(o.id)?.status).toBe(InvitationStatus.PENDING);

      ctx.confirmed.add(official.id);
      expect((await ctx.service.accept(official, o.id)).status).toBe(InvitationStatus.ACCEPTED);
    });

    it('a Kind O acceptance records ACCEPTED as the authorisation to register, and grants no platform role', async () => {
      const official = ctx.person('Official', { email: 'official@moice.gov.bt' });
      const o = (await ctx.service.create(dorji, kindO('official@moice.gov.bt'))).invitation;
      await ctx.service.approve(pema, o.id);

      expect((await ctx.service.accept(official, o.id)).status).toBe(InvitationStatus.ACCEPTED);
      expect(ctx.store.admins.has(official.id)).toBe(false);
      expect(ctx.store.serialisedCalls).toBe(0);
    });
  });

  it('E8: a failed delivery keeps the invitation PENDING and reports it to the inviter', async () => {
    ctx.notifier.invitationSent.mockRejectedValueOnce(new Error('SMTP down'));

    const result = await ctx.service.create(dorji, kindO('owner@business.bt', InvitationPurpose.BUSINESS_REGISTRATION));

    expect(result.delivered).toBe(false);
    expect(result.invitation.status).toBe(InvitationStatus.PENDING);
  });

  describe('a foundational-issuer invitation creates its designation (Kind N, EW-FLOW5-SD §3.1)', () => {
    let official: Person;
    beforeEach(() => {
      official = ctx.person('Official', { email: 'registrar@cra.gov.bt' });
    });
    const WITHDRAWN_BY_NDI = {
      status: 'WITHDRAWN',
      withdrawReason: 'WITHDRAWN_BY_NDI',
      reason: 'Withdrawn by a Platform Admin'
    };
    const designationOf = (invitation: OrganisationInvitation): FakeDesignation =>
      ctx.store.designations.get(ctx.store.rows.get(invitation.id)?.designationId);
    const issue = async (): Promise<OrganisationInvitation> =>
      (await ctx.service.create(dorji, kindO('registrar@cra.gov.bt'))).invitation;
    const issueAndApprove = async (): Promise<OrganisationInvitation> =>
      (await ctx.service.approve(pema, (await issue()).id)).invitation;

    it('issuing creates a PENDING designation with the scope and legal basis, proposed by the inviter', async () => {
      const invitation = await issue();

      expect(invitation.designationId).toEqual(expect.any(String));
      expect(designationOf(invitation)).toMatchObject({
        status: 'PENDING',
        createdBy: dorji.id,
        legalBasis: LEGAL_BASIS,
        scope: SCOPE,
        approvedBy: null,
        acceptedBy: null
      });
    });

    it('a business-registration invitation creates no designation', async () => {
      const { invitation } = await ctx.service.create(
        dorji,
        kindO('x@ndi.bt', InvitationPurpose.BUSINESS_REGISTRATION)
      );

      expect(invitation.designationId).toBeNull();
      expect(ctx.store.designations.size).toBe(0);
    });

    it('issuing the same invitation again creates no second designation (idempotent on email and purpose)', async () => {
      const first = await issue();
      const again = await ctx.service.create(dorji, kindO('registrar@cra.gov.bt'));

      expect(again).toMatchObject({ created: false, invitation: { id: first.id, designationId: first.designationId } });
      expect(ctx.store.designations.size).toBe(1);
    });

    it('a create that fails leaves no designation behind: both are one transaction', async () => {
      jest.spyOn(ctx.store, 'create').mockRejectedValueOnce(new Error('database unavailable'));

      await expect(issue()).rejects.toThrow('database unavailable');
      expect(ctx.store.designations.size).toBe(0);
      expect(ctx.store.rows.size).toBe(0);
    });

    it('D2: the second approval of the invitation is that of the designation: approvedBy is the approver, still PENDING', async () => {
      const sent = await issueAndApprove();

      expect(sent.status).toBe(InvitationStatus.PENDING);
      expect(designationOf(sent)).toMatchObject({ status: 'PENDING', createdBy: dorji.id, approvedBy: pema.id });
    });

    it('a designation withdrawn by NDI meanwhile (FLOW-ORG-02 A3) cannot be approved: nothing changes, nothing is sent', async () => {
      const invitation = await issue();
      Object.assign(designationOf(invitation), WITHDRAWN_BY_NDI);

      expect(await codeOf(ctx.service.approve(pema, invitation.id))).toBe(InvitationErrorCode.WRONG_STATE);
      expect(ctx.store.rows.get(invitation.id)).toMatchObject({
        status: InvitationStatus.PENDING_APPROVAL,
        approvedBy: null
      });
      expect(designationOf(invitation)).toMatchObject({ approvedBy: null, ...WITHDRAWN_BY_NDI });
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
    });

    it.each([
      [
        'refused by the second admin',
        async (i: OrganisationInvitation): Promise<unknown> => ctx.service.reject(pema, i.id, 'Not this authority'),
        DesignationWithdrawalReason.REFUSED,
        'Not this authority',
        (): string => pema.id
      ],
      [
        'withdrawn by its inviter before approval',
        async (i: OrganisationInvitation): Promise<unknown> => ctx.service.revoke(dorji, i.id, 'Wrong address'),
        DesignationWithdrawalReason.INVITATION_REVOKED,
        'Wrong address',
        (): string => dorji.id
      ],
      [
        'withdrawn by its inviter with no reason given',
        async (i: OrganisationInvitation): Promise<unknown> => ctx.service.revoke(dorji, i.id, undefined),
        DesignationWithdrawalReason.INVITATION_REVOKED,
        null,
        (): string => dorji.id
      ]
    ])(
      'awaiting approval, %s: the designation is WITHDRAWN with it',
      async (_label, end, withdrawReason, reason, by) => {
        const invitation = await issue();
        await end(invitation);

        expect(designationOf(invitation)).toMatchObject({
          status: 'WITHDRAWN',
          withdrawReason,
          reason,
          withdrawnBy: by()
        });
        expect(designationOf(invitation).withdrawnAt).toBeInstanceOf(Date);
      }
    );

    it('E6 / D18: never approved, it expires and the designation is WITHDRAWN, reason INVITATION_EXPIRED, by no one', async () => {
      const invitation = await issue();
      await ctx.service.expireOverdue(new Date(Date.now() + THIRTY_ONE_DAYS));

      expect(ctx.store.rows.get(invitation.id)?.status).toBe(InvitationStatus.EXPIRED);
      expect(designationOf(invitation)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: DesignationWithdrawalReason.INVITATION_EXPIRED,
        withdrawnBy: null,
        lastChangedBy: dorji.id
      });
    });

    it('E6 / D18: sent and never accepted, it expires after 30 days with its designation', async () => {
      const sent = await issueAndApprove();
      await ctx.service.expireOverdue(new Date(Date.now() + THIRTY_ONE_DAYS));

      expect(designationOf(sent)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: DesignationWithdrawalReason.INVITATION_EXPIRED,
        withdrawnBy: null,
        approvedBy: pema.id
      });
    });

    it('an invitation found overdue when opened is marked EXPIRED, and its designation WITHDRAWN', async () => {
      const sent = await issueAndApprove();
      ctx.store.rows.get(sent.id).expiresAt = new Date(Date.now() - 1000);

      expect(await codeOf(ctx.service.accept(official, sent.id))).toBe(InvitationErrorCode.E4_EXPIRED);
      expect(designationOf(sent)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: DesignationWithdrawalReason.INVITATION_EXPIRED
      });
    });

    it('sent, then revoked by another Platform Admin: the designation is WITHDRAWN by that admin', async () => {
      const sent = await issueAndApprove();
      await ctx.service.revoke(pema, sent.id, 'Superseded');

      expect(designationOf(sent)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: DesignationWithdrawalReason.INVITATION_REVOKED,
        reason: 'Superseded',
        withdrawnBy: pema.id
      });
    });

    it('declined by the official: the designation is WITHDRAWN, by the official', async () => {
      const sent = await issueAndApprove();
      await ctx.service.decline(official, sent.id);

      expect(designationOf(sent)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: DesignationWithdrawalReason.INVITATION_DECLINED,
        reason: null,
        withdrawnBy: official.id
      });
    });

    it('D4: accepting the invitation is the authority accepting the designation: acceptedBy is the official, PENDING until activation', async () => {
      const sent = await issueAndApprove();
      await ctx.service.accept(official, sent.id);

      expect(designationOf(sent)).toMatchObject({
        status: 'PENDING',
        createdBy: dorji.id,
        approvedBy: pema.id,
        acceptedBy: official.id
      });
    });

    it('the inviter lost the Platform Admin role: VOID, and the designation WITHDRAWN by no one', async () => {
      const sent = await issueAndApprove();
      ctx.store.admins.delete(dorji.id);

      expect(await codeOf(ctx.service.accept(official, sent.id))).toBe(InvitationErrorCode.E6_VOID);
      expect(designationOf(sent)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: DesignationWithdrawalReason.INVITATION_VOID,
        reason: null,
        withdrawnBy: null,
        acceptedBy: null
      });
    });

    it('a designation withdrawn by NDI before acceptance (FLOW-ORG-02 A3): the invitation is VOID and grants nothing', async () => {
      const sent = await issueAndApprove();
      Object.assign(designationOf(sent), WITHDRAWN_BY_NDI);

      expect(await codeOf(ctx.service.accept(official, sent.id))).toBe(InvitationErrorCode.E6_VOID);
      expect(ctx.store.rows.get(sent.id)).toMatchObject({ status: InvitationStatus.VOID, acceptedBy: null });
      // NDI's own withdrawal stands: the void does not overwrite its reason.
      expect(designationOf(sent)).toMatchObject({ ...WITHDRAWN_BY_NDI, acceptedBy: null });
    });

    it('one with no designation (issued before this release, or by an older service) is not approved', async () => {
      const invitation = await issue();
      ctx.store.rows.get(invitation.id).designationId = null;

      expect(await codeOf(ctx.service.approve(pema, invitation.id))).toBe(InvitationErrorCode.WRONG_STATE);
      expect(ctx.store.rows.get(invitation.id)).toMatchObject({
        status: InvitationStatus.PENDING_APPROVAL,
        approvedBy: null
      });
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
    });

    it('one sent with no designation is VOID at acceptance and grants nothing', async () => {
      const sent = await issueAndApprove();
      const designation = designationOf(sent);
      ctx.store.rows.get(sent.id).designationId = null;

      expect(await codeOf(ctx.service.accept(official, sent.id))).toBe(InvitationErrorCode.E6_VOID);
      expect(ctx.store.rows.get(sent.id)).toMatchObject({
        status: InvitationStatus.VOID,
        acceptedBy: null,
        voidReason: 'This foundational-issuer invitation has no designation to bring on'
      });
      // Unlinked, the other designation is not touched.
      expect(designation).toMatchObject({ status: 'PENDING', acceptedBy: null });
    });

    it('an acceptance that loses a race with a withdrawal is refused, and leaves the invitation PENDING', async () => {
      const sent = await issueAndApprove();
      jest.spyOn(ctx.designations, 'recordAcceptance').mockResolvedValueOnce(false);

      expect(await codeOf(ctx.service.accept(official, sent.id))).toBe(InvitationErrorCode.WRONG_STATE);
      expect(ctx.store.rows.get(sent.id)).toMatchObject({ status: InvitationStatus.PENDING, acceptedBy: null });
    });

    it('P1: the approver sees the scope and legal basis in the list, read once per page', async () => {
      const invitation = await issue();
      await ctx.service.create(dorji, kindA('someone@ndi.bt'));
      ctx.designations.describeCalls = 0;

      const page = await ctx.service.listForPlatform(pema, {});

      expect(page.items.find((i) => i.id === invitation.id)?.designation).toEqual({
        id: invitation.designationId,
        status: 'PENDING',
        legalBasis: LEGAL_BASIS,
        scope: SCOPE
      });
      expect(page.items.find((i) => i.kind === InvitationKind.PLATFORM_ADMIN)?.designation).toBeNull();
      expect(ctx.designations.describeCalls).toBe(1);
    });

    it('the official sees what accepting makes their organisation answerable for', async () => {
      const sent = await issueAndApprove();

      expect((await ctx.service.readForInvitee(official, sent.id)).designation).toMatchObject({
        legalBasis: LEGAL_BASIS,
        scope: SCOPE
      });
      expect((await ctx.service.listForInvitee(official))[0].designation).toMatchObject({ scope: SCOPE });
    });
  });

  describe('the Platform Admin list (proposed §7.2 addition)', () => {
    it('shows a Platform Admin every invitation, newest first, filtered by status and kind, a page at a time', async () => {
      const a1 = (await ctx.service.create(dorji, kindA('a1@ndi.bt'))).invitation;
      const o1 = (await ctx.service.create(pema, kindO('o1@moice.gov.bt'))).invitation;
      const a2 = (await ctx.service.create(dorji, kindA('a2@ndi.bt'))).invitation;
      await ctx.service.approve(pema, a2.id);

      const all = await ctx.service.listForPlatform(pema, {});
      expect(all).toMatchObject({ totalItems: 3, pageNumber: 1, pageSize: 20 });
      expect(all.items.map((i) => i.id)).toEqual([a2.id, o1.id, a1.id]);

      const queue = await ctx.service.listForPlatform(pema, { status: 'PENDING_APPROVAL', kind: 'PLATFORM_ADMIN' });
      expect(queue.items.map((i) => i.id)).toEqual([a1.id]);

      const page2 = await ctx.service.listForPlatform(pema, { pageNumber: '2', pageSize: '2' });
      expect(page2).toMatchObject({ totalItems: 3, pageNumber: 2, pageSize: 2 });
      expect(page2.items.map((i) => i.id)).toEqual([a1.id]);
    });

    it('accepts page 10,000, the highest, and returns an empty page past the end', async () => {
      expect(await ctx.service.listForPlatform(pema, { pageNumber: 10_000 })).toMatchObject({
        pageNumber: 10_000,
        items: []
      });
    });

    it('caps the page size at 100', async () => {
      expect((await ctx.service.listForPlatform(pema, { pageSize: 500 })).pageSize).toBe(100);
    });

    it('shows the root account only the invitations it issued (S9), logged as a root-account use', async () => {
      await ctx.service.create(dorji, kindA('by.dorji@ndi.bt'));
      ctx.store.admins.delete(pema.id);
      const fromRoot = (await ctx.service.create(ctx.root, { ...kindA('by.root@ndi.bt'), rootCustodians: ['C1'] }))
        .invitation;

      const page = await ctx.service.listForPlatform(ctx.root, {});

      expect(page.items.map((i) => i.id)).toEqual([fromRoot.id]);
      expect(ctx.logs.some((l) => l.includes('ROOT_ACCOUNT_USED') && l.includes('listed'))).toBe(true);
    });

    it('names who invited and who asked for more information, looking the names up once per page', async () => {
      const pending = (await ctx.service.create(dorji, kindA('named@ndi.bt'))).invitation;
      await ctx.service.requestInformation(pema, pending.id, 'Which division?');
      await ctx.service.create(pema, kindO('o2@moice.gov.bt'));
      ctx.store.nameLookups = [];

      const page = await ctx.service.listForPlatform(pema, {});

      expect(page.items.map((i) => [i.createdByName, i.infoRequestedByName])).toEqual([
        ['Pema', null],
        ['Dorji', 'Pema']
      ]);
      expect(ctx.store.nameLookups).toHaveLength(1);
    });

    it('names the root account "The NDI platform team", never as a person', async () => {
      ctx.store.admins.delete(pema.id);
      await ctx.service.create(ctx.root, { ...kindA('by.root@ndi.bt'), rootCustodians: ['C1'] });

      const page = await ctx.service.listForPlatform(dorji, {});

      expect(page.items.map((i) => i.createdByName)).toEqual(['The NDI platform team']);
      expect(ctx.store.nameLookups.flat()).not.toContain(ctx.root.id);
    });

    it('refuses anyone who is not a Platform Admin (E1)', async () => {
      const someone = ctx.person('Someone');
      expect(await codeOf(ctx.service.listForPlatform(someone, {}))).toBe(InvitationErrorCode.E1_NOT_AUTHORISED);
    });

    it.each([
      [{ status: 'LIVE' }],
      [{ kind: 'MEMBER' }],
      [{ pageNumber: 0 }],
      [{ pageSize: 'ten' }],
      [{ pageNumber: 10_001 }]
    ])('refuses an invalid filter %p (INVALID_REQUEST)', async (query) => {
      expect(await codeOf(ctx.service.listForPlatform(pema, query))).toBe(InvitationErrorCode.INVALID_REQUEST);
    });
  });

  describe('root status (for Studio, before the custodian form)', () => {
    it('the root account may issue while fewer than two named Platform Admins are active, the E14 count', async () => {
      expect(await ctx.service.rootStatus(ctx.root)).toEqual({ rootMayIssue: false });
      expect(await codeOf(ctx.service.create(ctx.root, { ...kindA('a@ndi.bt'), rootCustodians: ['C1'] }))).toBe(
        InvitationErrorCode.E14_ROOT_OUTSIDE_S9
      );

      ctx.store.admins.delete(pema.id);
      expect(await ctx.service.rootStatus(ctx.root)).toEqual({ rootMayIssue: true });
      expect((await ctx.service.create(ctx.root, { ...kindA('a@ndi.bt'), rootCustodians: ['C1'] })).created).toBe(true);
    });

    it('answers a Platform Admin too, and refuses anyone else (E1)', async () => {
      expect(await ctx.service.rootStatus(dorji)).toEqual({ rootMayIssue: false });
      expect(await codeOf(ctx.service.rootStatus(ctx.person('Someone')))).toBe(InvitationErrorCode.E1_NOT_AUTHORISED);
    });

    it('refuses while the root account is unknown, since root could not be told apart', async () => {
      ctx.rootKnown.value = false;
      expect(await codeOf(ctx.service.rootStatus(ctx.root))).toBe(InvitationErrorCode.UNAVAILABLE);
    });
  });

  describe('resend (proposed §7.2 addition)', () => {
    let sent: OrganisationInvitation;
    beforeEach(async () => {
      const created = (await ctx.service.create(dorji, kindA('new.admin@ndi.bt'))).invitation;
      sent = (await ctx.service.approve(pema, created.id)).invitation;
      ctx.notifier.invitationSent.mockClear();
    });

    it('sends the same invitation again: same link and expiry, lastSentAt moves', async () => {
      const { invitation, delivered } = await ctx.service.resend(dorji, sent.id);

      expect(delivered).toBe(true);
      expect(ctx.notifier.invitationSent).toHaveBeenCalledWith(expect.objectContaining({ id: sent.id }));
      expect(invitation.expiresAt).toEqual(sent.expiresAt);
      expect(invitation.status).toBe(InvitationStatus.PENDING);
      expect(invitation.lastSentAt.getTime()).toBeGreaterThanOrEqual(sent.lastSentAt.getTime());
    });

    it('is logged with who resent it and whether it went, not written to the audit store', async () => {
      const before = ctx.store.entries.length;
      await ctx.service.resend(dorji, sent.id);

      expect(ctx.store.entries).toHaveLength(before);
      expect(ctx.logs).toContain(`Invitation ${sent.id} resent by ${dorji.id}; delivered: true`);
    });

    it('E8: a failed delivery reports delivered: false and changes nothing else', async () => {
      ctx.notifier.invitationSent.mockRejectedValueOnce(new Error('SMTP down'));
      const { invitation, delivered } = await ctx.service.resend(dorji, sent.id);
      expect(delivered).toBe(false);
      expect(invitation.status).toBe(InvitationStatus.PENDING);
      expect(ctx.logs).toContain(`Invitation ${sent.id} resent by ${dorji.id}; delivered: false`);
    });

    it('only the inviter may resend (E1)', async () => {
      expect(await codeOf(ctx.service.resend(pema, sent.id))).toBe(InvitationErrorCode.E1_NOT_AUTHORISED);
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
    });

    it('needs no confirmed identity: resending grants nothing (P9 covers only issue, approve and accept)', async () => {
      ctx.confirmed.delete(dorji.id);
      expect((await ctx.service.resend(dorji, sent.id)).delivered).toBe(true);
    });

    it('cannot resend an invitation still awaiting approval: nothing has been sent yet', async () => {
      const waiting = (await ctx.service.create(dorji, kindA('waiting@ndi.bt'))).invitation;
      expect(await codeOf(ctx.service.resend(dorji, waiting.id))).toBe(InvitationErrorCode.WRONG_STATE);
    });

    it('an overdue invitation is marked EXPIRED instead (E4)', async () => {
      ctx.store.rows.get(sent.id).expiresAt = new Date(Date.now() - 1000);
      expect(await codeOf(ctx.service.resend(dorji, sent.id))).toBe(InvitationErrorCode.E4_EXPIRED);
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.EXPIRED);
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
    });

    it('a revoked invitation cannot be resent (E5)', async () => {
      await ctx.service.revoke(dorji, sent.id, undefined);
      expect(await codeOf(ctx.service.resend(dorji, sent.id))).toBe(InvitationErrorCode.E5_REVOKED);
    });
  });

  describe('revoke (proposed §7.2 addition)', () => {
    let waiting: OrganisationInvitation;
    let sent: OrganisationInvitation;
    let invitee: Person;
    beforeEach(async () => {
      waiting = (await ctx.service.create(dorji, kindA('waiting@ndi.bt'))).invitation;
      invitee = ctx.person('Invitee', { email: 'sent@moice.gov.bt' });
      const o = (await ctx.service.create(dorji, kindO('sent@moice.gov.bt'))).invitation;
      sent = (await ctx.service.approve(pema, o.id)).invitation;
      ctx.notifier.inviterTold.mockClear();
    });

    it('while the root account is unknown, list, resend and revoke refuse, even for root, and nothing changes', async () => {
      ctx.notifier.invitationSent.mockClear();
      ctx.rootKnown.value = false;

      // Unrecognised, root would act as an ordinary admin: revoke a sent invitation it didn't issue (against
      // S9), see every invitation, and never be logged as a root-account use (Dev's review of #159).
      for (const act of [
        (): Promise<unknown> => ctx.service.revoke(ctx.root, sent.id, 'Not needed'),
        (): Promise<unknown> => ctx.service.listForPlatform(ctx.root, {}),
        (): Promise<unknown> => ctx.service.resend(dorji, sent.id),
        (): Promise<unknown> => ctx.service.revoke(dorji, waiting.id, undefined)
      ]) {
        expect(await codeOf(act())).toBe(InvitationErrorCode.UNAVAILABLE);
      }

      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.PENDING);
      expect(ctx.store.rows.get(waiting.id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);
      expect(ctx.notifier.invitationSent).not.toHaveBeenCalled();
      expect(ctx.logs.filter((l) => l.includes('[security] ROOT_ACCOUNT_UNKNOWN'))).toHaveLength(4);
    });

    it('the inviter revokes one awaiting approval: REVOKED with the reason, recorded, nobody emailed', async () => {
      const revoked = await ctx.service.revoke(dorji, waiting.id, '  Wrong address  ');

      expect(revoked).toMatchObject({
        status: InvitationStatus.REVOKED,
        revokedBy: dorji.id,
        revokeReason: 'Wrong address'
      });
      expect(ctx.store.audit.filter((e) => 'REVOKED' === e.action)).toHaveLength(1);
      expect(ctx.notifier.inviterTold).not.toHaveBeenCalled();
    });

    it('while awaiting approval only the inviter may withdraw it; the second admin must refuse, with a reason (E16)', async () => {
      expect(await codeOf(ctx.service.revoke(pema, waiting.id, undefined))).toBe(InvitationErrorCode.E1_NOT_AUTHORISED);
      expect(ctx.store.rows.get(waiting.id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);
      expect(await codeOf(ctx.service.reject(pema, waiting.id, ''))).toBe(InvitationErrorCode.E16_REASON_REQUIRED);

      expect((await ctx.service.revoke(dorji, waiting.id, undefined)).status).toBe(InvitationStatus.REVOKED);
    });

    it('one withdrawn before approval was never sent, so the invitee never sees it', async () => {
      const waitingInvitee = ctx.person('Waiting', { email: 'waiting@ndi.bt' });
      await ctx.service.revoke(dorji, waiting.id, undefined);

      expect(await ctx.service.listForInvitee(waitingInvitee)).toEqual([]);
      expect(await codeOf(ctx.service.readForInvitee(waitingInvitee, waiting.id))).toBe(InvitationErrorCode.NOT_FOUND);
    });

    it('another Platform Admin revokes a sent one: the inviter is told, and the link then shows E5', async () => {
      const revoked = await ctx.service.revoke(pema, sent.id, undefined);

      expect(revoked).toMatchObject({ status: InvitationStatus.REVOKED, revokedBy: pema.id, revokeReason: null });
      expect(ctx.notifier.inviterTold).toHaveBeenCalledWith(expect.objectContaining({ id: sent.id }), 'REVOKED');
      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBe(InvitationErrorCode.E5_REVOKED);
    });

    it('a failed email to the inviter does not undo the revoke', async () => {
      ctx.notifier.inviterTold.mockRejectedValueOnce(new Error('SMTP down'));
      expect((await ctx.service.revoke(pema, sent.id, undefined)).status).toBe(InvitationStatus.REVOKED);
      expect(ctx.logs.some((l) => l.includes('the inviter could not be told'))).toBe(true);
    });

    it('is idempotent: revoking again returns it unchanged and records nothing more', async () => {
      const first = await ctx.service.revoke(dorji, waiting.id, 'Wrong address');
      const again = await ctx.service.revoke(pema, waiting.id, 'Something else');

      expect(again).toMatchObject({
        status: InvitationStatus.REVOKED,
        revokedBy: dorji.id,
        revokeReason: 'Wrong address'
      });
      expect(again.revokedAt).toEqual(first.revokedAt);
      expect(ctx.store.audit.filter((e) => 'REVOKED' === e.action)).toHaveLength(1);
    });

    it('an accepted invitation cannot be revoked (E7)', async () => {
      await ctx.service.accept(invitee, sent.id);
      expect(await codeOf(ctx.service.revoke(pema, sent.id, undefined))).toBe(InvitationErrorCode.E7_ALREADY_ACCEPTED);
    });

    it('an overdue invitation is marked EXPIRED instead (E4)', async () => {
      ctx.store.rows.get(waiting.id).approvalDeadline = new Date(Date.now() - 1000);
      expect(await codeOf(ctx.service.revoke(dorji, waiting.id, undefined))).toBe(InvitationErrorCode.E4_EXPIRED);
      expect(ctx.store.rows.get(waiting.id)?.status).toBe(InvitationStatus.EXPIRED);
    });

    it('refuses anyone who is not a Platform Admin (E1), and leaves the invitation unchanged', async () => {
      expect(await codeOf(ctx.service.revoke(invitee, sent.id, undefined))).toBe(InvitationErrorCode.E1_NOT_AUTHORISED);
      expect(ctx.store.rows.get(sent.id)?.status).toBe(InvitationStatus.PENDING);
    });

    it('needs no confirmed identity: revoking grants nothing (P9 covers only issue, approve and accept)', async () => {
      ctx.confirmed.delete(pema.id);
      expect((await ctx.service.revoke(pema, sent.id, undefined)).status).toBe(InvitationStatus.REVOKED);
    });

    it('refuses a reason over 2,000 characters (INVALID_REQUEST)', async () => {
      expect(await codeOf(ctx.service.revoke(dorji, waiting.id, 'x'.repeat(2001)))).toBe(
        InvitationErrorCode.INVALID_REQUEST
      );
    });

    it('the root account revokes only what it issued (S9); any other attempt is refused (E1) and logged', async () => {
      expect(await codeOf(ctx.service.revoke(ctx.root, sent.id, undefined))).toBe(
        InvitationErrorCode.E1_NOT_AUTHORISED
      );
      expect(ctx.logs.some((l) => l.includes('ROOT_ACCOUNT_USED control failure') && l.includes(sent.id))).toBe(true);

      ctx.store.admins.delete(pema.id);
      const own = (await ctx.service.create(ctx.root, { ...kindA('by.root@ndi.bt'), rootCustodians: ['C1'] }))
        .invitation;
      expect((await ctx.service.revoke(ctx.root, own.id, undefined)).status).toBe(InvitationStatus.REVOKED);
    });
  });

  describe('the expiry job (E4, E10)', () => {
    let overdue: OrganisationInvitation[];
    const later = (): Date => new Date(Date.now() + THIRTY_ONE_DAYS);
    beforeEach(async () => {
      overdue = [];
      for (const email of ['one@ndi.bt', 'two@ndi.bt', 'three@ndi.bt']) {
        overdue.push((await ctx.service.create(dorji, kindA(email))).invitation);
      }
    });

    it('carries on when one inviter cannot be told, and logs no address', async () => {
      ctx.notifier.inviterTold.mockRejectedValueOnce(new Error('SMTP refused dorji@ndi.bt'));

      expect(await ctx.service.expireOverdue(later())).toBe(3);
      expect(overdue.map((i) => ctx.store.rows.get(i.id)?.status)).toEqual([
        InvitationStatus.EXPIRED,
        InvitationStatus.EXPIRED,
        InvitationStatus.EXPIRED
      ]);
      expect(ctx.notifier.inviterTold).toHaveBeenCalledTimes(3);
      expect(ctx.logs.some((l) => l.includes('the inviter could not be told'))).toBe(true);
      expect(ctx.logs.join('\n')).not.toContain('dorji@ndi.bt');
    });

    it('leaves an invitation that fails to expire for the next run, and expires the rest', async () => {
      const failure = Object.assign(new Error('connection reset'), { code: 'P1017' });
      jest.spyOn(ctx.store, 'updateIfStatus').mockRejectedValueOnce(failure);

      expect(await ctx.service.expireOverdue(later())).toBe(2);
      expect(ctx.store.rows.get(overdue[0].id)?.status).toBe(InvitationStatus.PENDING_APPROVAL);
      expect(ctx.logs.some((l) => l.includes(`${overdue[0].id} could not be expired`) && l.includes('P1017'))).toBe(
        true
      );

      expect(await ctx.service.expireOverdue(later())).toBe(1);
      expect(ctx.store.rows.get(overdue[0].id)?.status).toBe(InvitationStatus.EXPIRED);
    });

    it('handles at most one batch per run; the rest wait for the next run', async () => {
      expect(await ctx.service.expireOverdue(later(), 2)).toBe(2);
      expect(await ctx.service.expireOverdue(later(), 2)).toBe(1);
      expect(await ctx.service.expireOverdue(later(), 2)).toBe(0);
    });

    it('two replicas running at once expire each invitation once and tell each inviter once', async () => {
      const listed = jest.spyOn(ctx.store, 'listOverdue');
      const [first, second] = await Promise.all([
        ctx.service.expireOverdue(later()),
        ctx.service.expireOverdue(later())
      ]);

      // Both runs found all three before either changed one, so they really raced.
      const found = await Promise.all(listed.mock.results.map((r) => r.value));
      expect(found.map((rows) => rows.length)).toEqual([3, 3]);
      expect(first + second).toBe(3);
      expect(ctx.notifier.inviterTold).toHaveBeenCalledTimes(3);
      expect(ctx.store.audit.filter((e) => 'EXPIRED' === e.action)).toHaveLength(3);
    });

    it('leaves invitations that are not yet overdue', async () => {
      expect(await ctx.service.expireOverdue(new Date())).toBe(0);
      expect(overdue.every((i) => InvitationStatus.PENDING_APPROVAL === ctx.store.rows.get(i.id)?.status)).toBe(true);
    });
  });

  describe('audit history (AC-09)', () => {
    const chain = (): NormalisedEntry[] => ctx.store.entries;
    const summary = (): { action: string; actorType: string; actorId: string | null }[] =>
      chain().map(({ action, actorType, actorId }) => ({ action, actorType, actorId }));

    it("records who invited, who approved and who accepted, on the platform admin organisation's chain", async () => {
      const invitee = ctx.person('Invitee', { email: 'new.admin@ndi.bt' });
      const created = (await ctx.service.create(dorji, kindA('new.admin@ndi.bt'))).invitation;
      await ctx.service.approve(pema, created.id);
      await ctx.service.accept(invitee, created.id);

      expect(summary()).toEqual([
        { action: 'ORGANISATION_INVITATION_CREATED', actorType: 'USER', actorId: dorji.id },
        { action: 'ORGANISATION_INVITATION_APPROVED', actorType: 'USER', actorId: pema.id },
        { action: 'ORGANISATION_INVITATION_ACCEPTED', actorType: 'USER', actorId: invitee.id }
      ]);
      expect(
        chain().every(
          (e) =>
            'ORGANISATION' === e.principalType &&
            ADMIN_ORG_ID === e.principalId &&
            'organisation_invitation' === e.subjectType &&
            created.id === e.subjectId
        )
      ).toBe(true);
    });

    it("records what was offered, but not the invitee's email", async () => {
      await ctx.service.create(dorji, kindO('Registrar@MOICE.gov.bt'));

      expect(chain()[0].detail).toEqual({
        kind: InvitationKind.ORGANISATION,
        purpose: InvitationPurpose.FOUNDATIONAL_ISSUER,
        orgName: 'Registrar of Companies',
        registrationNumber: 'GOV-001',
        purposeNote: null,
        designationId: expect.any(String),
        legalBasis: LEGAL_BASIS,
        scope: SCOPE,
        requiresApproval: true
      });
      expect(JSON.stringify(chain()).toLowerCase()).not.toContain('registrar@moice.gov.bt');
    });

    it('records a root-issued invitation with its custodians and reason', async () => {
      ctx.store.admins.delete(pema.id);
      ctx.store.admins.delete(dorji.id);
      await ctx.service.create(ctx.root, {
        ...kindA('first.admin@ndi.bt'),
        rootCustodians: ['Custodian One'],
        rootReason: 'Bootstrap'
      });

      expect(chain()[0]).toMatchObject({
        actorType: 'USER',
        actorId: ctx.root.id,
        detail: { issuedByRoot: true, rootCustodians: ['Custodian One'], rootReason: 'Bootstrap' }
      });
    });

    describe('typed text longer than the audit record allows', () => {
      // Dzongkha takes 3 bytes a character in UTF-8, and an emoji 4 bytes for 2 characters.
      const dzongkha = (length: number): string => 'ཀ'.repeat(length);
      const detailBytes = (entry: NormalisedEntry): number => Buffer.byteLength(JSON.stringify(entry.detail), 'utf8');

      it('fits a root-issued Kind A at the DTO limits into the record, and the row keeps the full text', async () => {
        ctx.store.admins.delete(pema.id);
        ctx.store.admins.delete(dorji.id);
        const rootCustodians = Array.from({ length: 10 }, () => dzongkha(200));
        const rootReason = '😀'.repeat(1000);

        const { invitation } = await ctx.service.create(ctx.root, {
          ...kindA('first.admin@ndi.bt'),
          rootCustodians,
          rootReason
        });

        const [entry] = chain();
        expect(detailBytes(entry)).toBeLessThanOrEqual(MAX_DETAIL_BYTES);
        expect(entry.detail).toMatchObject({ issuedByRoot: true, kind: InvitationKind.PLATFORM_ADMIN });
        const recorded = entry.detail as { rootCustodians: string[]; rootReason: string };
        expect(recorded.rootReason.endsWith('…')).toBe(true);
        expect(rootReason.startsWith(recorded.rootReason.slice(0, -1))).toBe(true);
        expect(recorded.rootCustodians).toHaveLength(10);
        expect(ctx.store.rows.get(invitation.id)).toMatchObject({ rootCustodians, rootReason });
      });

      it('fits a Kind O at the DTO limits into the record, its legal basis and 20 scope pairs included', async () => {
        const purposeNote = dzongkha(2000);
        const legalBasis = dzongkha(2000);
        const scope = Array.from({ length: 20 }, (_, i) => ({
          entityType: dzongkha(99) + String.fromCharCode(65 + i),
          credentialType: dzongkha(100)
        }));
        const { invitation } = await ctx.service.create(dorji, {
          ...kindO('registrar@moice.gov.bt'),
          orgName: dzongkha(500),
          registrationNumber: dzongkha(100),
          purposeNote,
          legalBasis,
          scope
        });

        expect(detailBytes(chain()[0])).toBeLessThanOrEqual(MAX_DETAIL_BYTES);
        expect(ctx.store.designations.get(invitation.designationId)).toMatchObject({ legalBasis, scope });
        expect(chain()[0].detail).toMatchObject({
          purpose: InvitationPurpose.FOUNDATIONAL_ISSUER,
          designationId: invitation.designationId
        });
        expect(ctx.store.rows.get(invitation.id)?.purposeNote).toBe(purposeNote);
      });

      it('keeps a reason at the DTO limit whole when it fits', async () => {
        const reason = dzongkha(2000);
        const asked = (await ctx.service.create(dorji, kindA('asked@ndi.bt'))).invitation;
        await ctx.service.reject(pema, asked.id, reason);

        expect(chain().find((e) => 'ORGANISATION_INVITATION_REJECTED' === e.action)?.detail).toMatchObject({ reason });
      });
    });

    it("records an expiry as the system's, naming the inviter in the detail", async () => {
      await ctx.service.create(dorji, kindA('late@ndi.bt'));
      await ctx.service.expireOverdue(new Date(Date.now() + THIRTY_ONE_DAYS));

      expect(chain()[1]).toMatchObject({
        action: 'ORGANISATION_INVITATION_EXPIRED',
        actorType: 'SYSTEM',
        actorId: null,
        detail: { kind: InvitationKind.PLATFORM_ADMIN, unsent: true, inviterId: dorji.id }
      });
    });

    it('never writes a link or token into a log or the audit history, even when people type one', async () => {
      const typed = 'see https://evil.example/invite?token=abc123';
      const asked = (await ctx.service.create(dorji, kindA('asked@ndi.bt'))).invitation;
      await ctx.service.requestInformation(pema, asked.id, typed);
      await ctx.service.respondToInformationRequest(dorji, asked.id, typed);
      await ctx.service.reject(pema, asked.id, typed);

      const invitee = ctx.person('Invitee', { email: 'sent@moice.gov.bt' });
      const sent = (await ctx.service.create(dorji, kindO('sent@moice.gov.bt'))).invitation;
      await ctx.service.approve(pema, sent.id);
      await ctx.service.resend(dorji, sent.id);
      await ctx.service.revoke(pema, sent.id, typed);
      expect(await codeOf(ctx.service.accept(invitee, sent.id))).toBeDefined();

      await ctx.service.create(dorji, kindA('late@ndi.bt'));
      await ctx.service.expireOverdue(new Date(Date.now() + THIRTY_ONE_DAYS));

      ctx.store.admins.delete(pema.id);
      ctx.store.admins.delete(dorji.id);
      await ctx.service.create(ctx.root, {
        ...kindA('first.admin@ndi.bt'),
        rootCustodians: [`Custodian ${typed}`],
        rootReason: typed
      });

      expect(chain().map((e) => e.action)).toEqual(
        expect.arrayContaining([
          'ORGANISATION_INVITATION_INFO_REQUESTED',
          'ORGANISATION_INVITATION_INFO_RESPONDED',
          'ORGANISATION_INVITATION_REJECTED',
          'ORGANISATION_INVITATION_REVOKED',
          'ORGANISATION_INVITATION_EXPIRED'
        ])
      );
      const written = [...ctx.logs, JSON.stringify(chain())];
      expect(written.filter((text) => LINK.test(text))).toEqual([]);
      expect(written.filter((text) => /abc123/.test(text))).toEqual([]);
      expect(JSON.stringify(chain())).toContain('[link removed]');
    });
  });
});
