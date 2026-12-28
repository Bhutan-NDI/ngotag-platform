// In-memory store that rolls back on error like a transaction; the Prisma store is covered by the DB spec.
import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AuditEntry } from '@credebl/audit-chain';
import { ActivationOrchestrator } from '../activation-orchestrator';
import { DesignationsService } from '../designations.service';
import { DesignationDecisionsService, DesignationNotifier } from '../designation-decisions.service';
import {
  Activation,
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationFilter,
  DesignationHolderType,
  DesignationKind,
  DesignationStatus,
  DesignationStore,
  DesignationWithdrawReason,
  Incumbent,
  LiveAdoption,
  NewDesignation,
  PendingInvitation,
  PlatformAdminStatus,
  Withdrawal
} from '../designations.types';

const PRINCIPAL = 'ndi-service@ndi.bt';
const ACTIVATION = { publishingDid: 'did:ethr:0x1234', didMethodAtActivation: 'ethr', trustRegistryEntryId: 7 };

interface Grant {
  id: string;
  orgId: string;
  email: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdBy: string;
  role: 'verifier';
}

interface State {
  designations: Map<string, Designation>;
  grants: Grant[];
  /** `${email}:${orgId}` for the principal's VERIFIER memberships. */
  verifierMembers: Set<string>;
  audit: Omit<AuditEntry, 'principalType' | 'principalId'>[];
}

class FakeStore implements DesignationStore {
  state: State = { designations: new Map(), grants: [], verifierMembers: new Set(), audit: [] };
  owners = new Set<string>();
  admins = new Set<string>();
  orgNames = new Map<string, string>();
  names = new Map<string, string>();
  emails = new Map<string, string>();
  /** Each handover invitation's status, by invitation id. */
  handovers = new Map<string, string>();
  failGrant = false;

  async transaction<T>(work: (store: DesignationStore) => Promise<T>): Promise<T> {
    const saved = this.copy();
    try {
      return await work(this);
    } catch (error) {
      this.state = saved;
      throw error;
    }
  }

  using(): DesignationStore {
    return this;
  }

  async appendAudit(entry: Omit<AuditEntry, 'principalType' | 'principalId'>): Promise<void> {
    this.state.audit.push(entry);
  }

  async adminStatus(userId: string): Promise<PlatformAdminStatus> {
    return { exists: true, isPlatformAdmin: this.admins.has(userId), isRootAccount: false };
  }

  async isOwner(userId: string, orgId: string): Promise<boolean> {
    return this.owners.has(`${userId}:${orgId}`);
  }

  async findById(id: string): Promise<Designation | null> {
    const found = this.state.designations.get(id);
    return found ? { ...found, scope: found.scope.map((item) => ({ ...item })) } : null;
  }

  async findByIds(ids: string[]): Promise<Designation[]> {
    return ids.map((id) => this.state.designations.get(id)).filter((d): d is Designation => Boolean(d));
  }

  async list(filter: DesignationFilter): Promise<{ items: Designation[]; total: number }> {
    const items = [...this.state.designations.values()].filter(
      (d) => (!filter.orgId || d.orgId === filter.orgId) && (!filter.approvedOnly || Boolean(d.approvedBy))
    );
    return { items, total: items.length };
  }

  async findActiveFor(): Promise<Designation | null> {
    return null;
  }

  // The Platform Admins' Kind E side (#204): approval sends the official's handover invitation.
  async organisation(): Promise<{ isProtected: boolean } | null> {
    return { isProtected: false };
  }

  async recordInfoRequest(): Promise<boolean> {
    throw new Error('not used here');
  }

  async recordInfoResponse(): Promise<boolean> {
    throw new Error('not used here');
  }

  async pendingInvitationsTo(): Promise<PendingInvitation[]> {
    return [];
  }

  async revokeInvitation(): Promise<boolean> {
    throw new Error('not used here');
  }

  async sendHandoverInvitation(id: string): Promise<string | null> {
    const handoverInvitationId = randomUUID();
    if (!this.update(id, (d) => !d.handoverInvitationId, { handoverInvitationId })) {
      return null;
    }
    this.handovers.set(handoverInvitationId, 'pending');
    return handoverInvitationId;
  }

  /** A1a done: the official accepted the designation's handover invitation. */
  handOver(id: string): void {
    const invitationId = this.state.designations.get(id)?.handoverInvitationId;
    if (invitationId) {
      this.handovers.set(invitationId, 'accepted');
    }
  }

  async userEmail(userId: string): Promise<string | null> {
    return this.emails.get(userId) ?? null;
  }

  async invitationStatus(invitationId: string): Promise<string | null> {
    return this.handovers.get(invitationId) ?? null;
  }

  async findIncumbent(): Promise<Incumbent | null> {
    return null;
  }

  async create(designation: NewDesignation): Promise<Designation> {
    const now = new Date();
    const created: Designation = {
      id: randomUUID(),
      kind: designation.kind,
      status: DesignationStatus.PENDING,
      holderType: DesignationHolderType.ORGANISATION,
      orgId: designation.orgId,
      legalBasis: designation.legalBasis,
      createdBy: designation.proposedBy,
      approvedBy: null,
      approvedAt: null,
      acceptedBy: null,
      acceptedAt: null,
      publishingDid: null,
      didMethodAtActivation: null,
      trustRegistryEntryId: null,
      activatedAt: null,
      effectiveFrom: null,
      effectiveTo: null,
      withdrawnBy: null,
      withdrawnAt: null,
      withdrawReason: null,
      reason: null,
      officialEmail: designation.officialEmail ?? null,
      officialName: designation.officialName ?? null,
      handoverInvitationId: null,
      infoRequestedBy: null,
      infoRequestedAt: null,
      infoRequest: null,
      infoRespondedAt: null,
      infoResponse: null,
      createDateTime: now,
      lastChangedDateTime: now,
      scope: designation.scope
    };
    this.state.designations.set(created.id, created);
    return created;
  }

  async recordApproval(id: string, approvedBy: string, at: Date): Promise<boolean> {
    return this.update(id, (d) => !d.approvedBy, { approvedBy, approvedAt: at });
  }

  async recordAcceptance(id: string, acceptedBy: string, at: Date): Promise<boolean> {
    return this.update(id, (d) => !d.acceptedBy, { acceptedBy, acceptedAt: at });
  }

  async linkOrganisation(id: string, orgId: string): Promise<boolean> {
    return this.update(id, (d) => !d.orgId, { orgId });
  }

  async activate(id: string, activation: Activation): Promise<boolean> {
    return this.update(id, () => true, {
      status: DesignationStatus.ACTIVE,
      publishingDid: activation.publishingDid,
      didMethodAtActivation: activation.didMethodAtActivation,
      trustRegistryEntryId: activation.trustRegistryEntryId,
      activatedAt: activation.at,
      effectiveFrom: activation.at
    });
  }

  async withdraw(id: string, withdrawal: Withdrawal): Promise<boolean> {
    return this.update(id, () => true, {
      status: DesignationStatus.WITHDRAWN,
      withdrawReason: withdrawal.withdrawReason,
      reason: withdrawal.reason,
      withdrawnBy: withdrawal.withdrawnBy,
      withdrawnAt: withdrawal.at
    });
  }

  async lockForDecision(): Promise<void> {}

  async lockOrganisation(): Promise<void> {
    // The DB spec covers the lock.
  }

  async ndiAccessGranted(orgId: string, principalEmail: string): Promise<boolean> {
    return (
      this.state.grants.some((g) => g.orgId === orgId && g.email === principalEmail && 'pending' === g.status) ||
      this.state.verifierMembers.has(`${principalEmail}:${orgId}`)
    );
  }

  async ndiAccessInForce(orgId: string, principalEmail: string): Promise<boolean> {
    return this.state.verifierMembers.has(`${principalEmail}:${orgId}`);
  }

  async ndiVerifier(): Promise<string | null> {
    throw new Error('not used here');
  }

  async unauthorisedAdoptions(): Promise<LiveAdoption[]> {
    throw new Error('not used here');
  }

  async withoutRestoreRecord(): Promise<string[]> {
    throw new Error('not used here');
  }

  async grantNdiAccess(orgId: string, principalEmail: string, grantedBy: string): Promise<string> {
    const id = randomUUID();
    this.state.grants.push({
      id,
      orgId,
      email: principalEmail,
      status: 'pending',
      createdBy: grantedBy,
      role: 'verifier'
    });
    if (this.failGrant) {
      throw new Error('database went away');
    }
    return id;
  }

  async organisationName(orgId: string): Promise<string | null> {
    return this.orgNames.get(orgId) ?? null;
  }

  async namesOf(userIds: string[]): Promise<Map<string, string>> {
    return new Map(userIds.filter((id) => this.names.has(id)).map((id) => [id, this.names.get(id) as string]));
  }

  private update(id: string, allowed: (d: Designation) => boolean, change: Partial<Designation>): boolean {
    const found = this.state.designations.get(id);
    if (!found || DesignationStatus.PENDING !== found.status || !allowed(found)) {
      return false;
    }
    this.state.designations.set(id, { ...found, ...change });
    return true;
  }

  private copy(): State {
    return {
      designations: new Map([...this.state.designations].map(([id, d]) => [id, { ...d }])),
      grants: this.state.grants.map((g) => ({ ...g })),
      verifierMembers: new Set(this.state.verifierMembers),
      audit: [...this.state.audit]
    };
  }
}

describe('FLOW-ORG-02 — the authority accepts or declines, and grants NDI its access', () => {
  const dorji = 'dorji-proposer';
  const pema = 'pema-approver';
  const officer = 'officer-owner';
  const unanchoredOwner = 'new-owner';
  const member = 'member';
  const authority = randomUUID();
  const other = randomUUID();

  let store: FakeStore;
  let anchored: Set<string>;
  let notifier: jest.Mocked<DesignationNotifier>;
  let register: DesignationsService;
  let decisions: DesignationDecisionsService;
  const activation = { submit: jest.fn() };

  const build = (principalEmail: string | null = PRINCIPAL): void => {
    const principal = { email: principalEmail };
    register = new DesignationsService(store, { isConfirmed: async (id) => anchored.has(id) }, principal);
    decisions = new DesignationDecisionsService(
      register,
      notifier,
      principal,
      new Logger('test'),
      activation as unknown as ActivationOrchestrator
    );
  };

  const refused = async (work: Promise<unknown>, code: DesignationErrorCode): Promise<void> => {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(DesignationError);
    expect((error as DesignationError).code).toBe(code);
  };

  /**
   * A Kind E designation two Platform Admins have proposed and approved, whose official, the authority's officer, has
   * taken ownership (A1a), so it is theirs to decide (A2).
   */
  const approved = async (orgId = authority, officialEmail = 'official@agency.bt'): Promise<string> => {
    const { id } = await register.propose({
      kind: DesignationKind.EXISTING_ORGANISATION,
      proposedBy: dorji,
      officialEmail,
      officialName: 'Karma Wangmo',
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }],
      orgId
    });
    await register.approve(id, pema);
    store.handOver(id);
    return id;
  };

  const actions = (id: string): string[] =>
    store.state.audit.filter((entry) => entry.subjectId === id).map((entry) => entry.action);

  beforeEach(() => {
    store = new FakeStore();
    store.admins = new Set([dorji, pema]);
    store.owners = new Set([`${officer}:${authority}`, `${unanchoredOwner}:${authority}`, `${officer}:${other}`]);
    store.orgNames.set(authority, 'Royal Registry');
    store.names.set(officer, 'Karma Wangmo');
    store.emails.set(officer, 'official@agency.bt');
    store.emails.set(unanchoredOwner, 'second-owner@agency.bt');
    anchored = new Set([dorji, pema, officer]);
    activation.submit.mockReset().mockResolvedValue({ outcome: 'RETRY', step: 'LISTING', reason: 'Not yet' });
    notifier = {
      ndiAccessGranted: jest.fn().mockResolvedValue(undefined),
      declined: jest.fn().mockResolvedValue(undefined)
    } as unknown as jest.Mocked<DesignationNotifier>;
    build();
  });

  describe('AC-07: a Kind E proposal no OWNER has accepted', () => {
    it('is refused activation with E1', async () => {
      const id = await approved();
      await refused(register.activate(id, ACTIVATION, dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect((await register.get(id)).status).toBe(DesignationStatus.PENDING);
    });

    it('cannot be accepted by anyone but an OWNER, so it stays refused', async () => {
      const id = await approved();
      await refused(decisions.accept(member, authority, id), DesignationErrorCode.NOT_AN_OWNER);
      await refused(decisions.accept(pema, authority, id), DesignationErrorCode.NOT_AN_OWNER);
      expect(store.state.grants).toEqual([]);
      await refused(register.activate(id, ACTIVATION, dorji), DesignationErrorCode.NOT_ACCEPTED);
    });
  });

  describe('A2: accepting grants NDI its access, in the OWNER’s own action', () => {
    it("records the acceptance and a VERIFIER invitation to NDI's principal from the OWNER, together", async () => {
      const id = await approved();
      const view = await decisions.accept(officer, authority, id);
      expect(view).toMatchObject({ acceptedBy: officer, ndiAccessGranted: true, organisationName: 'Royal Registry' });
      expect(store.state.grants).toEqual([
        expect.objectContaining({ orgId: authority, email: PRINCIPAL, createdBy: officer, role: 'verifier' })
      ]);
      expect(actions(id)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_APPROVED',
        'DESIGNATION_ACCEPTED',
        'DESIGNATION_NDI_ACCESS_GRANTED'
      ]);
      expect(notifier.ndiAccessGranted).toHaveBeenCalledWith(
        expect.objectContaining({ id }),
        'Royal Registry',
        PRINCIPAL
      );
      expect((await register.activate(id, ACTIVATION, dorji)).status).toBe(DesignationStatus.ACTIVE);
    });

    it('then submits it for activation as the officer, and one that is refused submits nothing', async () => {
      const id = await approved();
      await refused(decisions.accept(member, authority, id), DesignationErrorCode.NOT_AN_OWNER);
      expect(activation.submit).not.toHaveBeenCalled();

      await decisions.accept(officer, authority, id);

      expect(activation.submit).toHaveBeenCalledWith(id, officer);
    });

    it('answers the officer without waiting for activation, or failing with it', async () => {
      const slow = await approved();
      activation.submit.mockReturnValue(new Promise(() => undefined));
      expect(await decisions.accept(officer, authority, slow)).toMatchObject({ acceptedBy: officer });

      const failing = await approved(other);
      activation.submit.mockRejectedValue(new Error('the database went away'));
      expect(await decisions.accept(officer, other, failing)).toMatchObject({ acceptedBy: officer });
      await new Promise((resolve) => setImmediate(resolve));
    });

    it('writes the invitation before its own audit records, the order an approval takes the audit locks in', async () => {
      const id = await approved();
      const grant = jest.spyOn(store, 'grantNdiAccess');
      const audit = jest.spyOn(store, 'appendAudit');
      await decisions.accept(officer, authority, id);
      expect(audit.mock.calls.map(([entry]) => entry.action)).toEqual([
        'DESIGNATION_ACCEPTED',
        'DESIGNATION_NDI_ACCESS_GRANTED'
      ]);
      expect(grant.mock.invocationCallOrder[0]).toBeLessThan(audit.mock.invocationCallOrder[0]);
    });

    it('records neither when the grant cannot be written', async () => {
      const id = await approved();
      store.failGrant = true;
      await expect(decisions.accept(officer, authority, id)).rejects.toThrow('database went away');
      expect((await register.get(id)).acceptedBy).toBeNull();
      expect(store.state.grants).toEqual([]);
      expect(actions(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED']);
    });

    it('emails the principal only when this acceptance wrote the invitation', async () => {
      await decisions.accept(officer, authority, await approved());
      const second = await approved();
      expect((await decisions.accept(officer, authority, second)).acceptedBy).toBe(officer);
      expect(store.state.grants).toHaveLength(1);
      expect(notifier.ndiAccessGranted).toHaveBeenCalledTimes(1);
      expect(actions(second)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED', 'DESIGNATION_ACCEPTED']);
    });

    it('is refused a second time, and never invites twice', async () => {
      const id = await approved();
      await decisions.accept(officer, authority, id);
      await refused(decisions.accept(officer, authority, id), DesignationErrorCode.WRONG_STATE);
      expect(store.state.grants).toHaveLength(1);
    });

    it('is refused, with nothing recorded, when the environment has not named the principal', async () => {
      const id = await approved();
      build(null);
      await refused(decisions.accept(officer, authority, id), DesignationErrorCode.NDI_PRINCIPAL_NOT_CONFIGURED);
      expect((await register.get(id)).acceptedBy).toBeNull();
      expect(store.state.grants).toEqual([]);
    });

    it("reads a designation of another organisation as unknown, so the route's orgId can't reach it", async () => {
      const id = await approved(other);
      await refused(decisions.accept(officer, authority, id), DesignationErrorCode.NOT_FOUND);
      await refused(decisions.read(officer, authority, id), DesignationErrorCode.NOT_FOUND);
      expect(store.state.grants).toEqual([]);
    });

    it('step 2, Kind N: already accepted by its invitation, the OWNER only grants NDI its access', async () => {
      const { id } = await register.propose({
        kind: DesignationKind.NEW_ORGANISATION,
        proposedBy: dorji,
        legalBasis: 'Act',
        scope: [{ entityType: 'SOCIETY', credentialType: 'SocietyRegistration' }]
      });
      await register.approve(id, pema);
      await store.recordAcceptance(id, officer, new Date());
      await store.linkOrganisation(id, authority);
      await refused(register.activate(id, ACTIVATION, dorji), DesignationErrorCode.NOT_ACCEPTED);
      const view = await decisions.accept(officer, authority, id);
      expect(view).toMatchObject({ acceptedBy: officer, ndiAccessGranted: true });
      expect(actions(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED', 'DESIGNATION_NDI_ACCESS_GRANTED']);
      await refused(decisions.accept(officer, authority, id), DesignationErrorCode.WRONG_STATE);
    });
  });

  describe('AC-11: accepted, but the OWNER has issued no invitation to the NDI principal', () => {
    it('is refused activation with E1, and the service adds no member', async () => {
      const id = await approved();
      await store.recordAcceptance(id, officer, new Date());
      await refused(register.activate(id, ACTIVATION, dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect(store.state.grants).toEqual([]);
      expect(store.state.verifierMembers.size).toBe(0);
      expect((await register.get(id)).status).toBe(DesignationStatus.PENDING);
    });

    it('is refused again once the authority withdraws the invitation', async () => {
      const id = await approved();
      await decisions.accept(officer, authority, id);
      store.state.grants[0].status = 'rejected';
      await refused(register.activate(id, ACTIVATION, dorji), DesignationErrorCode.NOT_ACCEPTED);
    });

    it('is refused again once the principal joined and the authority removed it', async () => {
      const id = await approved();
      await decisions.accept(officer, authority, id);
      // Accepted, so it is no longer pending; with no membership left, nothing grants it.
      store.state.grants[0].status = 'accepted';
      await refused(register.activate(id, ACTIVATION, dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect(store.state.verifierMembers.size).toBe(0);
    });

    it('checks the access only once the organisation is locked, so a removal cannot slip in between', async () => {
      const id = await approved();
      await decisions.accept(officer, authority, id);
      const designation = jest.spyOn(store, 'lockForDecision');
      const organisation = jest.spyOn(store, 'lockOrganisation');
      const granted = jest.spyOn(store, 'ndiAccessGranted');
      await register.activate(id, ACTIVATION, dorji);
      expect(designation.mock.invocationCallOrder[0]).toBeLessThan(organisation.mock.invocationCallOrder[0]);
      expect(organisation.mock.invocationCallOrder[0]).toBeLessThan(granted.mock.invocationCallOrder[0]);
    });

    it('shows the access of an active designation only once the principal has joined', async () => {
      const id = await approved();
      await decisions.accept(officer, authority, id);
      expect(await decisions.read(officer, authority, id)).toMatchObject({ status: 'PENDING', ndiAccessGranted: true });
      await register.activate(id, ACTIVATION, dorji);
      expect(await decisions.read(officer, authority, id)).toMatchObject({ status: 'ACTIVE', ndiAccessGranted: false });
      store.state.verifierMembers.add(`${PRINCIPAL}:${authority}`);
      expect(await decisions.read(officer, authority, id)).toMatchObject({ status: 'ACTIVE', ndiAccessGranted: true });
    });

    it('counts a principal who has joined as VERIFIER', async () => {
      const id = await approved();
      await decisions.accept(officer, authority, id);
      store.state.grants[0].status = 'accepted';
      store.state.verifierMembers.add(`${PRINCIPAL}:${authority}`);
      expect((await register.activate(id, ACTIVATION, dorji)).status).toBe(DesignationStatus.ACTIVE);
    });
  });

  describe('AC-13: the OWNER declines an approved Kind E designation', () => {
    it("ends it WITHDRAWN with the officer's reason, tells NDI, and leaves no invitation to the principal", async () => {
      const id = await approved();
      const view = await decisions.decline(officer, authority, id, '  Not within our mandate  ');
      expect(view).toMatchObject({
        status: DesignationStatus.WITHDRAWN,
        withdrawReason: 'DECLINED',
        reason: 'Not within our mandate',
        ndiAccessGranted: false
      });
      expect((await register.get(id)).withdrawnBy).toBe(officer);
      expect(store.state.grants).toEqual([]);
      expect(notifier.declined).toHaveBeenCalledWith(
        expect.objectContaining({ id, createdBy: dorji, approvedBy: pema, reason: 'Not within our mandate' }),
        'Royal Registry',
        'Karma Wangmo'
      );
      expect(actions(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED', 'DESIGNATION_WITHDRAWN']);
      await refused(decisions.accept(officer, authority, id), DesignationErrorCode.WRONG_STATE);
    });

    it("can decline a second Kind E designation after the organisation granted NDI's access for an earlier one", async () => {
      await decisions.accept(officer, authority, await approved());
      const second = await approved();
      const view = await decisions.decline(officer, authority, second, 'One is enough');
      expect(view).toMatchObject({ status: DesignationStatus.WITHDRAWN, withdrawReason: 'DECLINED', acceptedBy: null });
      expect(store.state.grants).toHaveLength(1);
    });

    it('stays declined when the email to NDI fails', async () => {
      const id = await approved();
      notifier.declined.mockRejectedValueOnce(new Error('mail down'));
      expect((await decisions.decline(officer, authority, id, 'No')).status).toBe(DesignationStatus.WITHDRAWN);
    });

    it('needs a reason, an OWNER, an approval first, and is refused once accepted', async () => {
      const pending = await register.propose({
        kind: DesignationKind.EXISTING_ORGANISATION,
        proposedBy: dorji,
        officialEmail: 'official@agency.bt',
        officialName: 'Karma Wangmo',
        legalBasis: 'Act',
        scope: [{ entityType: 'SOCIETY', credentialType: 'SocietyRegistration' }],
        orgId: authority
      });
      await refused(register.decline(pending.id, officer, 'No'), DesignationErrorCode.NOT_APPROVED);
      const id = await approved();
      await refused(decisions.decline(officer, authority, id, '   '), DesignationErrorCode.INVALID_REQUEST);
      await refused(decisions.decline(member, authority, id, 'No'), DesignationErrorCode.NOT_AN_OWNER);
      await decisions.accept(officer, authority, id);
      await refused(decisions.decline(officer, authority, id, 'No'), DesignationErrorCode.WRONG_STATE);
      expect(notifier.declined).not.toHaveBeenCalled();
    });
  });

  describe('A2: only the named official decides a Kind E designation, once they own the organisation', () => {
    it('shows the decision to the official after the handover, and to no other owner', async () => {
      const id = await approved();
      expect(await decisions.read(officer, authority, id)).toMatchObject({ viewerIsOwner: true });
      expect(await decisions.read(unanchoredOwner, authority, id)).toMatchObject({ viewerIsOwner: false });
    });

    it('shows it to nobody, and refuses the official, before they have taken ownership', async () => {
      const { id } = await register.propose({
        kind: DesignationKind.EXISTING_ORGANISATION,
        proposedBy: dorji,
        officialEmail: 'official@agency.bt',
        officialName: 'Karma Wangmo',
        legalBasis: 'Act',
        scope: [{ entityType: 'SOCIETY', credentialType: 'SocietyRegistration' }],
        orgId: authority
      });
      await register.approve(id, pema);

      expect(await decisions.read(officer, authority, id)).toMatchObject({ viewerIsOwner: false });
      await refused(decisions.accept(officer, authority, id), DesignationErrorCode.WRONG_STATE);
      expect(store.state.grants).toEqual([]);
    });

    it('refuses another owner both decisions after the handover', async () => {
      const id = await approved();
      anchored.add(unanchoredOwner);
      await refused(decisions.accept(unanchoredOwner, authority, id), DesignationErrorCode.NOT_THE_OFFICIAL);
      await refused(decisions.decline(unanchoredOwner, authority, id, 'No'), DesignationErrorCode.NOT_THE_OFFICIAL);
      expect(await register.get(id)).toMatchObject({ status: DesignationStatus.PENDING, acceptedBy: null });
      expect(notifier.declined).not.toHaveBeenCalled();
    });
  });

  describe('AC-14a: the OWNER has not confirmed their identity', () => {
    // The unanchored owner is the official these designations name.
    it('is told so on opening the designation, which stays readable', async () => {
      const id = await approved(authority, 'second-owner@agency.bt');
      expect(await decisions.read(unanchoredOwner, authority, id)).toMatchObject({
        viewerIsOwner: true,
        viewerIdentityConfirmed: false,
        ndiAccessGranted: false
      });
      expect(await decisions.read(officer, authority, id)).toMatchObject({ viewerIdentityConfirmed: true });
    });

    it('is refused both decisions server-side until their account is anchored', async () => {
      const id = await approved(authority, 'second-owner@agency.bt');
      await refused(decisions.accept(unanchoredOwner, authority, id), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      await refused(
        decisions.decline(unanchoredOwner, authority, id, 'No'),
        DesignationErrorCode.IDENTITY_NOT_CONFIRMED
      );
      expect(await register.get(id)).toMatchObject({ status: DesignationStatus.PENDING, acceptedBy: null });
      expect(store.state.grants).toEqual([]);

      anchored.add(unanchoredOwner);
      expect((await decisions.accept(unanchoredOwner, authority, id)).acceptedBy).toBe(unanchoredOwner);
    });
  });

  describe('reading', () => {
    it("lists the organisation's designations with the names of who proposed and approved them", async () => {
      store.names.set(dorji, 'Dorji Wangchuk');
      store.names.set(pema, 'Pema Choden');
      const id = await approved();
      await approved(other);
      const list = await decisions.list(member, authority);
      expect(list.map((d) => d.id)).toEqual([id]);
      expect(list[0]).toMatchObject({
        proposedByName: 'Dorji Wangchuk',
        approvedByName: 'Pema Choden',
        viewerIsOwner: false
      });
    });

    it('returns only what the authority screen shows, leaving out NDI working data and any column added later', async () => {
      const id = await approved();
      const row = store.state.designations.get(id) as Designation;
      store.state.designations.set(id, {
        ...row,
        infoRequestedBy: pema,
        infoRequestedAt: new Date(),
        infoRequest: 'Which section of the Act?',
        infoRespondedAt: new Date(),
        infoResponse: 'Section 4',
        // A column the database row carries but `Designation` does not declare.
        trustRegistryLastError: 'timeout'
      } as Designation);

      const shown = [
        'id',
        'kind',
        'status',
        'holderType',
        'orgId',
        'legalBasis',
        'scope',
        'approvedAt',
        'acceptedBy',
        'acceptedAt',
        'activatedAt',
        'effectiveFrom',
        'effectiveTo',
        'withdrawnAt',
        'withdrawReason',
        'reason',
        'createDateTime',
        'lastChangedDateTime',
        'organisationName',
        'proposedByName',
        'approvedByName',
        'ndiAccessGranted',
        'viewerIsOwner',
        'viewerIdentityConfirmed'
      ].sort();
      expect(Object.keys(await decisions.read(member, authority, id)).sort()).toEqual(shown);
      expect(Object.keys((await decisions.list(member, authority))[0]).sort()).toEqual(shown);
      expect(Object.keys(await decisions.accept(officer, authority, id)).sort()).toEqual(shown);
    });

    it('keeps a Kind E proposal from the authority until NDI approves it, and one NDI refused or withdrew first', async () => {
      const propose = async (): Promise<string> =>
        (
          await register.propose({
            kind: DesignationKind.EXISTING_ORGANISATION,
            proposedBy: dorji,
            officialEmail: 'official@agency.bt',
            officialName: 'Karma Wangmo',
            legalBasis: 'Act',
            scope: [{ entityType: 'SOCIETY', credentialType: 'SocietyRegistration' }],
            orgId: authority
          })
        ).id;
      const unapproved = await propose();
      const refusedByNdi = await propose();
      await register.withdraw(refusedByNdi, {
        withdrawReason: DesignationWithdrawReason.REFUSED,
        reason: 'Wrong scope',
        withdrawnBy: pema
      });
      const withdrawnFirst = await propose();
      await register.withdraw(withdrawnFirst, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        reason: 'Proposed by mistake',
        withdrawnBy: dorji
      });

      expect(await decisions.list(officer, authority)).toEqual([]);
      for (const id of [unapproved, refusedByNdi, withdrawnFirst]) {
        await refused(decisions.read(officer, authority, id), DesignationErrorCode.NOT_FOUND);
        await refused(decisions.accept(officer, authority, id), DesignationErrorCode.NOT_FOUND);
        await refused(decisions.decline(officer, authority, id, 'No'), DesignationErrorCode.NOT_FOUND);
      }

      await register.approve(unapproved, pema);
      expect((await decisions.list(officer, authority)).map((d) => d.id)).toEqual([unapproved]);
      expect((await decisions.read(officer, authority, unapproved)).id).toBe(unapproved);
    });
  });
});
