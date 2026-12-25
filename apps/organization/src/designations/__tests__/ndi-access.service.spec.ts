import { HttpException, Logger } from '@nestjs/common';
import { EmailDesignationNotifier } from '../designation-notifier';
import { DesignationError, DesignationErrorCode, DesignationStatus } from '../designations.types';
import { NdiAccessService } from '../ndi-access.service';
import { PrincipalAcceptanceCode, PrincipalAcceptanceError } from '../principal-acceptance';

const PRINCIPAL = 'ndi-service@ndi.bt';
const DESIGNATION = {
  id: 'd1',
  orgId: 'o1',
  status: DesignationStatus.ACTIVE,
  createdBy: 'dorji',
  approvedBy: 'pema'
};
const MEMBERSHIP = [
  { id: 'r1', userId: 'p1', orgRole: { name: 'verifier' }, user: { keycloakUserId: 'kc-p1' } },
  { id: 'r2', userId: 'p1', orgRole: { name: 'member' }, user: { keycloakUserId: 'kc-p1' } }
];

describe('NdiAccessService', () => {
  const tx = {
    // eslint-disable-next-line camelcase
    user_org_roles: { findMany: jest.fn(), deleteMany: jest.fn() },
    // eslint-disable-next-line camelcase
    adoption_authorisations: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    // eslint-disable-next-line camelcase
    adopted_proof_requests: { findMany: jest.fn() },
    // eslint-disable-next-line camelcase
    foundational_designations: { findMany: jest.fn() }
  };
  const prisma = {
    $transaction: jest.fn(),
    // eslint-disable-next-line camelcase
    foundational_designations: { findMany: jest.fn() },
    // eslint-disable-next-line camelcase
    user_org_roles: { count: jest.fn() },
    organisation: { findUnique: jest.fn() },
    user: { findUnique: jest.fn(), count: jest.fn() }
  };
  const store = {
    using: jest.fn(),
    findById: jest.fn(),
    findByIds: jest.fn(),
    isOwner: jest.fn(),
    lockForDecision: jest.fn(),
    lockOrganisation: jest.fn(),
    pendingInvitationsTo: jest.fn(),
    revokeInvitation: jest.fn(),
    ndiAccessInForce: jest.fn(),
    ndiAccessGranted: jest.fn(),
    grantNdiAccess: jest.fn(),
    ndiVerifier: jest.fn(),
    unauthorisedAdoptions: jest.fn(),
    withoutRestoreRecord: jest.fn(),
    appendAudit: jest.fn()
  };
  const identity = { isConfirmed: jest.fn() };
  const acceptance = { accept: jest.fn(), isConfigured: jest.fn() };
  const decisions = { read: jest.fn() };
  const keycloak = { getManagementToken: jest.fn(), getUserClientRoles: jest.fn(), removeUserClientRoles: jest.fn() };
  const notifier = { ndiAccessRemoved: jest.fn() };
  const logger = { warn: jest.fn(), error: jest.fn() };

  const build = (email: string | null = PRINCIPAL): NdiAccessService =>
    new NdiAccessService(
      prisma as never,
      store as never,
      decisions as never,
      keycloak as never,
      notifier as never,
      { email },
      logger as unknown as Logger,
      identity,
      acceptance
    );

  const refused = async (work: Promise<unknown>, code: DesignationErrorCode): Promise<void> => {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(DesignationError);
    expect((error as DesignationError).code).toBe(code);
    expect(notifier.ndiAccessRemoved).not.toHaveBeenCalled();
  };

  /** Answers the designation query by status, as the database would. */
  const holdsDesignations = (active: string[], awaiting: string[]): void => {
    tx.foundational_designations.findMany.mockImplementation(async ({ where }: { where: { status: string } }) =>
      (DesignationStatus.ACTIVE === where.status ? active : awaiting).map((id) => ({ id }))
    );
  };

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation((work: (client: typeof tx) => Promise<unknown>) => work(tx));
    prisma.organisation.findUnique.mockResolvedValue({ idpId: 'idp-1', name: 'Royal Registry' });
    prisma.foundational_designations.findMany.mockResolvedValue([{ id: 'd1' }]);
    prisma.user.count.mockResolvedValue(1);
    prisma.user_org_roles.count.mockResolvedValue(2);
    holdsDesignations(['d1'], []);
    tx.adopted_proof_requests.findMany.mockResolvedValue([{ designationId: 'd1', entityType: 'company', version: 2 }]);
    prisma.user.findUnique.mockResolvedValue({ clientId: 'c', clientSecret: 's' });
    store.using.mockReturnValue(store);
    store.findById.mockResolvedValue(DESIGNATION);
    store.findByIds.mockResolvedValue([DESIGNATION]);
    store.isOwner.mockResolvedValue(true);
    store.pendingInvitationsTo.mockResolvedValue([]);
    store.revokeInvitation.mockResolvedValue(true);
    tx.user_org_roles.findMany.mockResolvedValue(MEMBERSHIP);
    tx.adoption_authorisations.findMany.mockResolvedValue([{ id: 'a1', designationId: 'd1', entityType: 'company' }]);
    tx.adoption_authorisations.updateMany.mockResolvedValue({ count: 1 });
    keycloak.getManagementToken.mockResolvedValue('token');
    keycloak.getUserClientRoles.mockResolvedValue([{ id: 'kc-verifier', name: 'verifier' }]);
    decisions.read.mockResolvedValue({ id: 'd1', organisationName: 'Royal Registry', ndiAccessGranted: false });
  });

  it('removes every role, withdraws the authorisations, records it and tells NDI', async () => {
    const view = await build().remove('owner', 'o1', 'd1');

    expect(tx.user_org_roles.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1', 'r2'] } } });
    expect(tx.adoption_authorisations.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a1'] }, status: 'ACTIVE' },
      data: expect.objectContaining({ status: 'WITHDRAWN', withdrawnBy: 'owner', withdrawnAt: expect.any(Date) })
    });
    expect(keycloak.removeUserClientRoles).toHaveBeenCalledWith(
      'idp-1',
      'token',
      'kc-p1',
      [{ id: 'kc-verifier', name: 'verifier' }],
      expect.any(Number)
    );
    expect(store.appendAudit).toHaveBeenCalledTimes(1);
    expect(store.appendAudit).toHaveBeenCalledWith({
      actorType: 'USER',
      actorId: 'owner',
      action: 'DESIGNATION_NDI_ACCESS_REMOVED',
      subjectType: 'foundational_designation',
      subjectId: 'd1',
      detail: {
        orgId: 'o1',
        accounts: [{ userId: 'p1', roles: ['member', 'verifier'] }],
        withdrawn: [{ entityType: 'company', version: 2 }],
        invitationsRevoked: 0
      }
    });
    expect(notifier.ndiAccessRemoved).toHaveBeenCalledWith([DESIGNATION], 'Royal Registry');
    expect(view).toMatchObject({ id: 'd1', ndiAccessGranted: false });
  });

  it('withdraws and records the authorisations of every designation of the organisation', async () => {
    tx.adoption_authorisations.findMany.mockResolvedValue([
      { id: 'a1', designationId: 'd1', entityType: 'company' },
      { id: 'a2', designationId: 'd2', entityType: 'partnership' }
    ]);
    tx.adoption_authorisations.updateMany.mockResolvedValue({ count: 2 });
    holdsDesignations(['d1', 'd2'], []);
    tx.adopted_proof_requests.findMany.mockResolvedValue([
      { designationId: 'd1', entityType: 'company', version: 2 },
      { designationId: 'd2', entityType: 'partnership', version: 1 }
    ]);

    await build().remove('owner', 'o1', 'd1');

    expect(store.appendAudit.mock.calls.map(([entry]) => [entry.subjectId, entry.detail.withdrawn])).toEqual([
      ['d1', [{ entityType: 'company', version: 2 }]],
      ['d2', [{ entityType: 'partnership', version: 1 }]]
    ]);
    expect(store.findByIds).toHaveBeenCalledWith(['d1', 'd2']);
  });

  it('revokes an invitation the service account has not accepted, but not a handover', async () => {
    tx.user_org_roles.findMany.mockResolvedValue([]);
    tx.adoption_authorisations.findMany.mockResolvedValue([]);
    store.pendingInvitationsTo.mockResolvedValue([
      { id: 'i1', handsOver: false },
      { id: 'i2', handsOver: true }
    ]);

    await build().remove('owner', 'o1', 'd1');

    expect(store.revokeInvitation.mock.calls).toEqual([['i1', 'o1', 'owner', 'd1']]);
    expect(tx.user_org_roles.deleteMany).not.toHaveBeenCalled();
  });

  it('is refused when the invitation was accepted in the meantime', async () => {
    store.pendingInvitationsTo.mockResolvedValue([{ id: 'i1', handsOver: false }]);
    store.revokeInvitation.mockResolvedValue(false);
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.WRONG_STATE);
  });

  it('is refused when an authorisation was withdrawn in the meantime', async () => {
    tx.adoption_authorisations.updateMany.mockResolvedValue({ count: 0 });
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.WRONG_STATE);
  });

  it('is refused when there is nothing left to remove', async () => {
    tx.user_org_roles.findMany.mockResolvedValue([]);
    tx.adoption_authorisations.findMany.mockResolvedValue([]);
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.WRONG_STATE);
    expect(store.appendAudit).not.toHaveBeenCalled();
  });

  it('is refused to anyone but an owner', async () => {
    store.isOwner.mockResolvedValue(false);
    await refused(build().remove('member', 'o1', 'd1'), DesignationErrorCode.NOT_AN_OWNER);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', null],
    ["another organisation's", { ...DESIGNATION, orgId: 'o2' }],
    ['not approved', { ...DESIGNATION, approvedBy: null }]
  ])('answers not found for a designation that is %s', async (_name, found) => {
    store.findById.mockResolvedValue(found);
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.NOT_FOUND);
  });

  it.each([DesignationStatus.PENDING, DesignationStatus.WITHDRAWN])(
    'is refused while the designation is %s',
    async (status) => {
      store.findById.mockResolvedValue({ ...DESIGNATION, status });
      await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.WRONG_STATE);
    }
  );

  it('checks again under the lock', async () => {
    store.findById.mockResolvedValueOnce(DESIGNATION);
    store.findById.mockResolvedValue({ ...DESIGNATION, status: DesignationStatus.WITHDRAWN });
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.WRONG_STATE);
    expect(tx.user_org_roles.deleteMany).not.toHaveBeenCalled();
  });

  it('is refused when Keycloak fails, without logging what it answered', async () => {
    keycloak.removeUserClientRoles.mockRejectedValue(new Error('secret detail'));
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.IDENTITY_PROVIDER_UNAVAILABLE);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret detail');
  });

  it('changes Keycloak only after every database write', async () => {
    store.pendingInvitationsTo.mockResolvedValue([{ id: 'i1', handsOver: false }]);
    await build().remove('owner', 'o1', 'd1');
    const [removedAt] = keycloak.removeUserClientRoles.mock.invocationCallOrder;
    expect(store.revokeInvitation.mock.invocationCallOrder[0]).toBeLessThan(removedAt);
    expect(store.appendAudit.mock.invocationCallOrder[0]).toBeLessThan(removedAt);
  });

  it('leaves Keycloak as it was when the audit record cannot be written', async () => {
    store.appendAudit.mockRejectedValue(new Error('database went away'));
    await expect(build().remove('owner', 'o1', 'd1')).rejects.toThrow('database went away');
    expect(keycloak.removeUserClientRoles).not.toHaveBeenCalled();
  });

  it.each(['User not found', 'Client not found'])(
    'counts the roles as removed when Keycloak answers "%s"',
    async (answer) => {
      keycloak.getUserClientRoles.mockRejectedValue(
        new HttpException({ statusCode: 404, error: { error: answer } }, 404)
      );
      await expect(build().remove('owner', 'o1', 'd1')).resolves.toMatchObject({ id: 'd1' });
      expect(store.appendAudit).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['a refused connection', 'connect ECONNREFUSED 127.0.0.1:8080'],
    ['a page from something else', '<html>404 Not Found</html>'],
    ['an unknown path', { error: 'Unable to find matching target resource method' }]
  ])('does not count %s, reported as a 404, as removed', async (_name, error) => {
    keycloak.getUserClientRoles.mockRejectedValue(new HttpException({ statusCode: 404, error }, 404));
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.IDENTITY_PROVIDER_UNAVAILABLE);
  });

  it('revokes an unanswered invitation even while Keycloak is down', async () => {
    prisma.user_org_roles.count.mockResolvedValue(0);
    tx.user_org_roles.findMany.mockResolvedValue([]);
    tx.adoption_authorisations.findMany.mockResolvedValue([]);
    store.pendingInvitationsTo.mockResolvedValue([{ id: 'i1', handsOver: false }]);
    keycloak.getManagementToken.mockRejectedValue(new Error('down'));

    await build().remove('owner', 'o1', 'd1');

    expect(store.revokeInvitation).toHaveBeenCalledTimes(1);
    expect(keycloak.getManagementToken).not.toHaveBeenCalled();
  });

  it('asks for a retry when the service account joined after Keycloak was found to be unneeded', async () => {
    prisma.user_org_roles.count.mockResolvedValue(0);
    await refused(build().remove('owner', 'o1', 'd1'), DesignationErrorCode.WRONG_STATE);
  });

  it('locks, records and reports an accepted designation that is still waiting to be activated', async () => {
    holdsDesignations(['d1'], ['d0']);
    await build().remove('owner', 'o1', 'd1');

    expect(store.lockForDecision.mock.calls).toEqual([['d0'], ['d1']]);
    expect(store.appendAudit.mock.calls.map(([entry]) => [entry.subjectId, entry.detail.withdrawn])).toEqual([
      ['d0', []],
      ['d1', [{ entityType: 'company', version: 2 }]]
    ]);
    expect(store.findByIds).toHaveBeenCalledWith(['d0', 'd1']);
  });

  it('leaves Keycloak alone for an organisation without a client there', async () => {
    prisma.organisation.findUnique.mockResolvedValue({ idpId: null, name: 'Royal Registry' });
    await build().remove('owner', 'o1', 'd1');
    expect(keycloak.getManagementToken).not.toHaveBeenCalled();
    expect(keycloak.removeUserClientRoles).not.toHaveBeenCalled();
    expect(store.appendAudit).toHaveBeenCalledTimes(1);
  });

  it('is refused when the environment has not named the service account', async () => {
    await refused(build(null).remove('owner', 'o1', 'd1'), DesignationErrorCode.NDI_PRINCIPAL_NOT_CONFIGURED);
  });

  it('still succeeds when NDI cannot be emailed', async () => {
    notifier.ndiAccessRemoved.mockRejectedValue(new Error('mail is down'));
    await expect(build().remove('owner', 'o1', 'd1')).resolves.toMatchObject({ id: 'd1' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  describe('restore', () => {
    const restore = (): Promise<unknown> => build().restore('owner', 'o1', 'd1');
    const notAccepted = (code: PrincipalAcceptanceCode): void => {
      acceptance.accept.mockRejectedValue(new PrincipalAcceptanceError(code, 'the gateway said no'));
    };

    beforeEach(() => {
      identity.isConfirmed.mockResolvedValue(true);
      acceptance.isConfigured.mockReturnValue(true);
      acceptance.accept.mockResolvedValue('ACCEPTED');
      store.withoutRestoreRecord.mockImplementation(async (designationIds: string[]) => designationIds);
      store.ndiAccessInForce.mockResolvedValue(false);
      store.ndiAccessGranted.mockResolvedValue(false);
      store.grantNdiAccess.mockResolvedValue('i1');
      store.ndiVerifier.mockResolvedValue('p1');
      store.unauthorisedAdoptions.mockResolvedValue([{ designationId: 'd1', entityType: 'company', version: 2 }]);
      tx.adoption_authorisations.findFirst.mockResolvedValue({ permittedPurpose: 'Onboarding of companies' });
      decisions.read.mockResolvedValue({ id: 'd1', ndiAccessGranted: true });
    });

    it("invites the service account from the owner, has it accept, and writes the owner's new authorisation", async () => {
      expect(await restore()).toEqual({ id: 'd1', ndiAccessGranted: true });

      expect(store.grantNdiAccess).toHaveBeenCalledWith('o1', PRINCIPAL, 'owner');
      expect(acceptance.accept).toHaveBeenCalledWith('o1');
      expect(tx.adoption_authorisations.create.mock.calls).toEqual([
        [
          {
            data: {
              designationId: 'd1',
              entityType: 'company',
              principalUserId: 'p1',
              permittedPurpose: 'Onboarding of companies',
              grantedBy: 'owner',
              grantedAt: expect.any(Date),
              createdBy: 'owner',
              lastChangedBy: 'owner'
            }
          }
        ]
      ]);
      expect(tx.adoption_authorisations.updateMany).not.toHaveBeenCalled();
      expect(store.appendAudit.mock.calls).toEqual([
        [
          {
            actorType: 'USER',
            actorId: 'owner',
            action: 'DESIGNATION_NDI_ACCESS_RESTORED',
            subjectType: 'foundational_designation',
            subjectId: 'd1',
            detail: { orgId: 'o1', principalUserId: 'p1', authorised: [{ entityType: 'company', version: 2 }] }
          }
        ]
      ]);
      const [invited] = store.grantNdiAccess.mock.invocationCallOrder;
      const [accepted] = acceptance.accept.mock.invocationCallOrder;
      expect(invited).toBeLessThan(accepted);
      expect(accepted).toBeLessThan(tx.adoption_authorisations.create.mock.invocationCallOrder[0]);
    });

    it('covers every designation of the organisation, as the removal did', async () => {
      holdsDesignations(['d1', 'd2'], ['d0']);
      store.unauthorisedAdoptions.mockResolvedValue([
        { designationId: 'd1', entityType: 'company', version: 2 },
        { designationId: 'd2', entityType: 'partnership', version: 1 }
      ]);
      await restore();
      expect(store.appendAudit.mock.calls.map(([entry]) => [entry.subjectId, entry.detail.authorised])).toEqual([
        ['d0', []],
        ['d1', [{ entityType: 'company', version: 2 }]],
        ['d2', [{ entityType: 'partnership', version: 1 }]]
      ]);
    });

    it('lets the service account back in when nothing has been adopted yet', async () => {
      store.unauthorisedAdoptions.mockResolvedValue([]);
      await restore();
      expect(tx.adoption_authorisations.create).not.toHaveBeenCalled();
      expect(store.appendAudit).toHaveBeenCalledTimes(1);
    });

    it('finishes an attempt that stopped at the invitation, without inviting twice', async () => {
      store.ndiAccessGranted.mockResolvedValue(true);
      await restore();
      expect(store.grantNdiAccess).not.toHaveBeenCalled();
      expect(tx.adoption_authorisations.create).toHaveBeenCalledTimes(1);
    });

    it('finishes an attempt that stopped before the authorisations', async () => {
      store.ndiAccessGranted.mockResolvedValue(true);
      acceptance.accept.mockResolvedValue('ALREADY_ACCEPTED');
      await restore();
      expect(tx.adoption_authorisations.create).toHaveBeenCalledTimes(1);
      expect(store.appendAudit).toHaveBeenCalledTimes(1);
    });

    it.each(['ACCEPTED', 'ALREADY_ACCEPTED'])(
      'records nothing twice when another restore finished first and the acceptance answers %s',
      async (outcome) => {
        acceptance.accept.mockResolvedValue(outcome);
        store.unauthorisedAdoptions.mockResolvedValue([]);
        store.withoutRestoreRecord.mockResolvedValueOnce(['d1']).mockResolvedValueOnce([]);
        await expect(restore()).resolves.toMatchObject({ id: 'd1' });
        expect(store.appendAudit).not.toHaveBeenCalled();
      }
    );

    it('records a restore whose earlier attempt let the service account in but failed before the record', async () => {
      store.ndiAccessInForce.mockResolvedValue(true);
      store.ndiAccessGranted.mockResolvedValue(true);
      acceptance.accept.mockResolvedValue('ALREADY_ACCEPTED');
      store.unauthorisedAdoptions.mockResolvedValue([]);
      await restore();
      expect(store.grantNdiAccess).not.toHaveBeenCalled();
      expect(store.appendAudit.mock.calls.map(([entry]) => [entry.action, entry.subjectId])).toEqual([
        ['DESIGNATION_NDI_ACCESS_RESTORED', 'd1']
      ]);
    });

    it('records new authorisations even with no removal on record', async () => {
      store.withoutRestoreRecord.mockResolvedValue([]);
      await restore();
      expect(store.appendAudit).toHaveBeenCalledTimes(1);
    });

    it('is refused while NDI has its access', async () => {
      store.ndiAccessInForce.mockResolvedValue(true);
      store.withoutRestoreRecord.mockResolvedValue([]);
      await refused(restore(), DesignationErrorCode.WRONG_STATE);
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it('invites nobody when the service account can not sign in from this environment', async () => {
      acceptance.isConfigured.mockReturnValue(false);
      await refused(restore(), DesignationErrorCode.NDI_PRINCIPAL_NOT_CONFIGURED);
      expect(store.grantNdiAccess).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('is refused to anyone but an owner', async () => {
      store.isOwner.mockResolvedValue(false);
      await refused(restore(), DesignationErrorCode.NOT_AN_OWNER);
    });

    it('is refused to an owner who has not confirmed their identity', async () => {
      identity.isConfirmed.mockResolvedValue(false);
      await refused(restore(), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([DesignationStatus.PENDING, DesignationStatus.WITHDRAWN])(
      'is refused while the designation is %s',
      async (status) => {
        store.findById.mockResolvedValue({ ...DESIGNATION, status });
        await refused(restore(), DesignationErrorCode.WRONG_STATE);
        expect(store.grantNdiAccess).not.toHaveBeenCalled();
      }
    );

    it.each([
      [PrincipalAcceptanceCode.UNAVAILABLE, DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED],
      [PrincipalAcceptanceCode.SIGN_IN_FAILED, DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED],
      [PrincipalAcceptanceCode.REFUSED, DesignationErrorCode.NDI_ACCESS_NOT_ACCEPTED],
      [PrincipalAcceptanceCode.NO_GRANT, DesignationErrorCode.WRONG_STATE],
      [PrincipalAcceptanceCode.NOT_CONFIGURED, DesignationErrorCode.NDI_PRINCIPAL_NOT_CONFIGURED]
    ])('authorises nothing when the acceptance ends in %s, and answers %s', async (code, answer) => {
      notAccepted(code);
      await refused(restore(), answer);
      expect(tx.adoption_authorisations.create).not.toHaveBeenCalled();
      expect(store.appendAudit).not.toHaveBeenCalled();
    });

    it("keeps the gateway's reason for NDI's log, not for the authority", async () => {
      notAccepted(PrincipalAcceptanceCode.REFUSED);
      const error = await restore().catch((e: Error) => e);
      expect((error as Error).message).not.toContain('the gateway said no');
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('REFUSED: the gateway said no'));
    });

    it('is refused when the access was removed again before the authorisations were written', async () => {
      store.ndiVerifier.mockResolvedValue(null);
      await refused(restore(), DesignationErrorCode.WRONG_STATE);
      expect(tx.adoption_authorisations.create).not.toHaveBeenCalled();
    });
  });

  describe('through the members list', () => {
    it('ends in the same state, for whoever may change roles there', async () => {
      store.isOwner.mockResolvedValue(false);

      expect(await build().removeMember('admin', 'o1', 'p1')).toBe(true);

      expect(tx.user_org_roles.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1', 'r2'] } } });
      expect(tx.adoption_authorisations.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'WITHDRAWN', withdrawnBy: 'admin' }) })
      );
      expect(keycloak.removeUserClientRoles).toHaveBeenCalledTimes(1);
      expect(store.appendAudit).toHaveBeenCalledWith(
        expect.objectContaining({ actorId: 'admin', action: 'DESIGNATION_NDI_ACCESS_REMOVED', subjectId: 'd1' })
      );
      expect(notifier.ndiAccessRemoved).toHaveBeenCalledWith([DESIGNATION], 'Royal Registry');
    });

    it.each([
      ['the member is not the service account', (): unknown => prisma.user.count.mockResolvedValue(0)],
      [
        'the organisation has no active designation',
        (): unknown => prisma.foundational_designations.findMany.mockResolvedValue([])
      ]
    ])('leaves the role change alone when %s', async (_name, arrange) => {
      arrange();
      expect(await build().removeMember('admin', 'o1', 'p1')).toBe(false);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('leaves the role change alone when the environment has not named the service account', async () => {
      expect(await build(null).removeMember('admin', 'o1', 'p1')).toBe(false);
      expect(prisma.user.count).not.toHaveBeenCalled();
    });

    it('is refused when nobody can be recorded as having done it', async () => {
      await refused(build().removeMember(undefined, 'o1', 'p1'), DesignationErrorCode.NOT_AN_OWNER);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('is refused when the designation ended in the meantime', async () => {
      holdsDesignations([], []);
      await refused(build().removeMember('admin', 'o1', 'p1'), DesignationErrorCode.WRONG_STATE);
      expect(tx.user_org_roles.deleteMany).not.toHaveBeenCalled();
    });
  });
});

describe('EmailDesignationNotifier.ndiAccessRemoved', () => {
  it('tells each administrator once that the authority withdrew the permission', async () => {
    const findMany = jest.fn().mockResolvedValue([{ email: 'dorji@ndi.bt' }, { email: 'pema@ndi.bt' }]);
    const sendEmail = jest.fn().mockResolvedValue(true);
    const notifier = new EmailDesignationNotifier(
      {
        // eslint-disable-next-line camelcase
        platform_config: { findFirst: jest.fn().mockResolvedValue({ emailFrom: 'no-reply@ndi.bt' }) },
        user: { findMany }
      } as never,
      { sendEmail } as never,
      {} as never
    );

    await notifier.ndiAccessRemoved([DESIGNATION, { ...DESIGNATION, id: 'd2' }] as never, 'Trade & Industry');

    expect(findMany).toHaveBeenCalledWith({ where: { id: { in: ['dorji', 'pema'] } }, select: { email: true } });
    expect(sendEmail.mock.calls.map(([email]) => email.emailTo)).toEqual(['dorji@ndi.bt', 'pema@ndi.bt']);
    const [[email]] = sendEmail.mock.calls;
    expect(email.emailText).toBe(
      "Trade & Industry has withdrawn the platform's permission to request proofs in its name."
    );
    expect(email.emailHtml).toContain('Trade &amp; Industry');
  });
});
