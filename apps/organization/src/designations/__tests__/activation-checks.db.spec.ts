/**
 * The activation checks against a migrated PostgreSQL database; entitlements are a fake.
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set; it TRUNCATES the tables it uses, so use a throwaway database.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { randomBytes, randomUUID } from 'crypto';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { ActivationCheckResult, ActivationChecks, ActivationReport } from '../activation-checks';
import { PrismaActivationReadings } from '../activation-readings.repository';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationKind } from '../designations.types';
import { OrganisationRoleHoldings } from '../organisation-role-holdings';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }];
const PRINCIPAL_EMAIL = 'ndi-service@ndi.bt';
const ALL_FEATURES = { schemaCreate: true, issuance: true, verification: true };
const CLIENT_ROLES = ['owner', 'admin', 'issuer', 'verifier', 'member'];

(url ? describe : describe.skip)('activation checks — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: DesignationsService;
  let checks: ActivationChecks;
  let features: Record<string, boolean> = ALL_FEATURES;
  /** The organisation's Keycloak client: who holds each role, by Keycloak user. Error when it cannot be read. */
  let signIn: Record<string, { id: string; email?: string }[]> | Error = {};
  const keycloak = {
    getManagementToken: jest.fn(async () => 'management-token'),
    getAllClientRoles: jest.fn(async () => CLIENT_ROLES.map((name) => ({ id: `role-${name}`, name }))),
    getClientRoleUsers: jest.fn(async (_idpId: string, _token: string, role: string) => {
      if (signIn instanceof Error) {
        throw signIn;
      }
      return signIn[role] ?? [];
    })
  };
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    officer: randomUUID(),
    principal: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    verifierRole: randomUUID(),
    orgAdminRole: randomUUID(),
    memberRole: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID(),
    ethr: randomUUID(),
    notApplicable: randomUUID()
  };

  /** The VERIFIER invitation step 4 issues to NDI's principal; the handover invitation is left alone. */
  const principalInvitation = { email: PRINCIPAL_EMAIL };
  const evaluate = (id: string): Promise<ActivationReport> => checks.evaluate(id);
  const resultOf = (report: ActivationReport, check: string): ActivationCheckResult | undefined =>
    report.results.find((r) => check === r.check);

  const accepted = async (orgId: string): Promise<string> => {
    const { id } = await service.propose({
      kind: DesignationKind.EXISTING_ORGANISATION,
      officialEmail: 'officer@agency.bt',
      officialName: 'Karma Wangmo',
      proposedBy: ids.dorji,
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: SCOPE,
      orgId
    });
    await service.approve(id, ids.pema);
    // A1a: the officer, as the named official, accepted the handover first.
    await prisma.org_invitations.updateMany({ where: { handoverOf: { some: { id } } }, data: { status: 'accepted' } });
    await service.accept(id, ids.officer);
    return id;
  };

  const setAgent = async (orgId: string, agent: Record<string, unknown> | null): Promise<void> => {
    await prisma.org_agents.deleteMany({ where: { orgId } });
    if (agent) {
      await prisma.org_agents.create({ data: { orgId, createdBy: ids.officer, lastChangedBy: ids.officer, ...agent } });
    }
  };

  const readyAgent = { agentSpinUpStatus: 2, orgDid: 'did:ethr:0xabc123', ledgerId: ids.ethr };

  const auditOf = async (subjectId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ action: string }[]>`
        SELECT "action" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`
    ).map((row) => row.action);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user", "ledgers" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.root, email: 'root@ndi.bt', isEmailVerified: true, isRootAccount: true },
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true, keycloakUserId: 'kc-dorji' },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true },
        {
          id: ids.officer,
          email: 'officer@agency.bt',
          isEmailVerified: true,
          keycloakUserId: 'kc-officer',
          clientId: 'officer-client-id',
          clientSecret: 'officer-client-secret'
        },
        { id: ids.principal, email: PRINCIPAL_EMAIL, isEmailVerified: true, keycloakUserId: 'kc-principal' }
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
        { id: ids.verifierRole, name: 'verifier', description: 'Verifier' },
        { id: ids.orgAdminRole, name: 'admin', description: 'Admin' },
        { id: ids.memberRole, name: 'member', description: 'Member' }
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
        ...[ids.root, ids.dorji, ids.pema].map((userId) => ({ userId, orgRoleId: ids.adminRole, orgId: ids.adminOrg })),
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.other }
      ]
    });
    const ledger = { networkType: 'ethereum', poolConfig: '', isActive: true, networkString: '', nymTxnEndpoint: '' };
    await prisma.ledgers.createMany({
      data: [
        { id: ids.ethr, name: 'Ethereum Mainnet', indyNamespace: 'ethr:mainnet', ...ledger },
        { id: ids.notApplicable, name: 'NA', indyNamespace: null, ...ledger }
      ]
    });
    const db = prisma as unknown as PrismaService;
    service = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), {
      email: PRINCIPAL_EMAIL
    });
    checks = new ActivationChecks(
      service,
      new PrismaActivationReadings(db),
      { features: async (): Promise<Record<string, boolean>> => features },
      { email: PRINCIPAL_EMAIL },
      new OrganisationRoleHoldings(db, keycloak as unknown as ClientRegistrationService)
    );
  });

  beforeEach(async () => {
    process.env.MARKETPLACE_ENABLED = 'true';
    features = ALL_FEATURES;
    signIn = {};
    jest.clearAllMocks();
    await prisma.$executeRawUnsafe('TRUNCATE "foundational_designation_scopes", "foundational_designations" CASCADE');
    await prisma.org_invitations.deleteMany({});
    await prisma.user_org_roles.deleteMany({ where: { userId: ids.principal } });
    await prisma.user_org_roles.deleteMany({ where: { orgId: ids.authority, userId: { not: ids.officer } } });
    await prisma.organisation.update({ where: { id: ids.authority }, data: { idpId: null } });
    await setAgent(ids.authority, readyAgent);
    await setAgent(ids.other, null);
  });

  afterAll(async () => {
    delete process.env.MARKETPLACE_ENABLED;
    await prisma?.$disconnect();
  });

  const acceptedKindN = async (orgId: string): Promise<string> => {
    const { id } = await service.propose({
      kind: DesignationKind.NEW_ORGANISATION,
      proposedBy: ids.dorji,
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: SCOPE,
      orgId: null
    });
    await service.approve(id, ids.pema);
    await service.linkOrganisation(id, orgId, ids.officer);
    await service.accept(id, ids.officer);
    return id;
  };

  it('passes for an accepted Kind N designation, an organisation with a did:ethr agent, the principal granted and the entitlements', async () => {
    const id = await acceptedKindN(ids.authority);

    const report = await evaluate(id);

    expect(report.passed).toBe(true);
    expect(report.observation).toEqual({
      orgId: ids.authority,
      organisationName: 'Royal Registry',
      publishingDid: 'did:ethr:0xabc123',
      didMethod: 'ethr',
      ledgerId: ids.ethr
    });
    expect(resultOf(report, 'P2')?.observed).toEqual({ principal: 'GRANTED' });
  });

  it('passes for Kind E when the official is the only OWNER, with P8 after P1 to P6', async () => {
    const report = await evaluate(await accepted(ids.authority));

    expect(report.results.map((r) => [r.check, r.status])).toEqual([
      ['P1', 'PASSED'],
      ['P2', 'PASSED'],
      ['P3', 'PASSED'],
      ['P4', 'PASSED'],
      ['P5', 'PASSED'],
      ['P6', 'PASSED'],
      ['P8', 'PASSED']
    ]);
    expect(report.passed).toBe(true);
  });

  it('reads the designation from the register once', async () => {
    const id = await accepted(ids.authority);
    const get = jest.spyOn(service, 'get');

    await evaluate(id);

    expect(get).toHaveBeenCalledTimes(1);
    get.mockRestore();
  });

  it('changes nothing: the agent, DIDs, roles, invitations and designations are as they were', async () => {
    const id = await accepted(ids.authority);
    const snapshot = async (): Promise<string> =>
      JSON.stringify(
        await Promise.all([
          prisma.org_agents.findMany({ orderBy: { id: 'asc' } }),
          prisma.org_dids.findMany({ orderBy: { id: 'asc' } }),
          prisma.user_org_roles.findMany({ orderBy: [{ userId: 'asc' }, { orgId: 'asc' }] }),
          prisma.org_invitations.findMany({ orderBy: { id: 'asc' } }),
          prisma.foundational_designations.findMany({ orderBy: { id: 'asc' } }),
          prisma.$queryRaw`SELECT count(*)::int AS n FROM "audit_event"`
        ])
      );
    const before = await snapshot();

    await evaluate(id);
    features = {};
    await evaluate(id);

    expect(await snapshot()).toBe(before);
  });

  describe('P2 — the NDI principal', () => {
    it("is granted by the owner's pending VERIFIER invitation", async () => {
      const id = await accepted(ids.authority);

      expect(resultOf(await evaluate(id), 'P2')?.status).toBe('PASSED');
    });

    it('is not granted by an invitation to the address in another case, which step 4 cannot accept', async () => {
      const id = await accepted(ids.authority);
      await prisma.org_invitations.updateMany({ where: principalInvitation, data: { email: 'NDI-Service@NDI.bt' } });

      expect(resultOf(await evaluate(id), 'P2')).toMatchObject({
        status: 'FAILED',
        observed: { principal: 'NOT_GRANTED' }
      });
    });

    it('is granted by membership alone, once the invitation is accepted', async () => {
      const id = await accepted(ids.authority);
      await prisma.org_invitations.deleteMany({ where: principalInvitation });
      await prisma.user_org_roles.create({
        data: { userId: ids.principal, orgRoleId: ids.verifierRole, orgId: ids.authority }
      });

      expect(resultOf(await evaluate(id), 'P2')).toMatchObject({
        status: 'PASSED',
        observed: { principal: 'GRANTED' }
      });
    });

    it.each([
      [
        'no invitation was issued',
        async (): Promise<unknown> => prisma.org_invitations.deleteMany({ where: principalInvitation })
      ],
      [
        'the invitation was accepted and the principal was then removed',
        async (): Promise<unknown> =>
          prisma.org_invitations.updateMany({ where: principalInvitation, data: { status: 'accepted' } })
      ],
      [
        'the invitation was rejected',
        async (): Promise<unknown> =>
          prisma.org_invitations.updateMany({ where: principalInvitation, data: { status: 'rejected' } })
      ],
      [
        'the invitation was deleted',
        async (): Promise<unknown> =>
          prisma.org_invitations.updateMany({ where: principalInvitation, data: { deletedAt: new Date() } })
      ],
      [
        'the invitation is for another role',
        async (): Promise<unknown> =>
          prisma.org_invitations.updateMany({ where: principalInvitation, data: { orgRoles: [ids.ownerRole] } })
      ],
      [
        'the invitation is for another organisation',
        async (): Promise<unknown> =>
          prisma.org_invitations.updateMany({ where: principalInvitation, data: { orgId: ids.other } })
      ],
      [
        'the invitation is for another address',
        async (): Promise<unknown> =>
          prisma.org_invitations.updateMany({ where: principalInvitation, data: { email: 'dorji@ndi.bt' } })
      ]
    ])('E1 when %s', async (_name, change) => {
      const id = await accepted(ids.authority);
      await change();

      expect(resultOf(await evaluate(id), 'P2')).toMatchObject({
        status: 'FAILED',
        code: 'E1',
        observed: { principal: 'NOT_GRANTED' }
      });
    });

    it('E1 when the designation was proposed and approved but not accepted', async () => {
      const { id } = await service.propose({
        kind: DesignationKind.EXISTING_ORGANISATION,
        officialEmail: 'officer@agency.bt',
        officialName: 'Karma Wangmo',
        proposedBy: ids.dorji,
        legalBasis: 'Companies Act of Bhutan 2016, section 4',
        scope: SCOPE,
        orgId: ids.authority
      });
      await service.approve(id, ids.pema);

      const report = await evaluate(id);

      expect(resultOf(report, 'P1')?.status).toBe('PASSED');
      expect(resultOf(report, 'P2')).toMatchObject({ status: 'FAILED', code: 'E1', observed: { accepted: false } });
    });
  });

  describe('P8 — the official is the only OWNER (E16)', () => {
    const grant = async (userId: string, orgRoleId: string): Promise<void> => {
      await prisma.user_org_roles.create({ data: { userId, orgRoleId, orgId: ids.authority } });
    };
    const withClient = async (): Promise<void> => {
      await prisma.organisation.update({ where: { id: ids.authority }, data: { idpId: 'idp-authority' } });
    };

    it('refuses another account holding ADMIN in user_org_roles, naming it to NDI and keeping its email off the record', async () => {
      const id = await accepted(ids.authority);
      await grant(ids.dorji, ids.orgAdminRole);
      await grant(ids.dorji, ids.memberRole);

      const p8 = resultOf(await evaluate(id), 'P8');

      expect(p8).toMatchObject({ status: 'FAILED', code: 'E16' });
      expect(p8?.message).toBe(
        'Other accounts in Royal Registry have more than member access: dorji@ndi.bt (admin). Only Karma Wangmo can have more than member access before this is switched on.'
      );
      expect(p8?.observed).toEqual({
        keycloak: 'NO_CLIENT',
        officialIsOwner: { database: true, keycloak: null },
        othersCount: 1,
        others: [{ userId: ids.dorji, keycloakUserId: 'kc-dorji', database: ['admin'], keycloak: [] }]
      });
      expect(keycloak.getManagementToken).not.toHaveBeenCalled();
    });

    it('lets the NDI service principal keep VERIFIER and MEMBER, and refuses anything more', async () => {
      const id = await accepted(ids.authority);
      await grant(ids.principal, ids.verifierRole);
      await grant(ids.principal, ids.memberRole);

      expect(resultOf(await evaluate(id), 'P8')?.status).toBe('PASSED');

      await grant(ids.principal, ids.ownerRole);
      expect(resultOf(await evaluate(id), 'P8')?.message).toContain(`${PRINCIPAL_EMAIL} (owner)`);
    });

    it('refuses when the official no longer holds OWNER', async () => {
      const id = await accepted(ids.authority);
      await prisma.user_org_roles.updateMany({
        where: { orgId: ids.authority, userId: ids.officer },
        data: { orgRoleId: ids.memberRole }
      });
      try {
        expect(resultOf(await evaluate(id), 'P8')).toMatchObject({
          status: 'FAILED',
          code: 'E16',
          message: 'Karma Wangmo is not the owner of Royal Registry on the platform.'
        });
      } finally {
        await prisma.user_org_roles.updateMany({
          where: { orgId: ids.authority, userId: ids.officer },
          data: { orgRoleId: ids.ownerRole }
        });
      }
    });

    it('reads the Keycloak client of the organisation with the credentials of the official, every role but MEMBER', async () => {
      const id = await accepted(ids.authority);
      await withClient();
      signIn = { owner: [{ id: 'kc-officer' }], verifier: [{ id: 'kc-principal' }] };

      const p8 = resultOf(await evaluate(id), 'P8');

      expect(p8).toMatchObject({
        status: 'PASSED',
        observed: { keycloak: 'READ', officialIsOwner: { database: true, keycloak: true } }
      });
      expect(keycloak.getManagementToken).toHaveBeenCalledWith('officer-client-id', 'officer-client-secret', 5_000);
      expect(keycloak.getClientRoleUsers.mock.calls.map(([idpId, , role]) => [idpId, role]).sort()).toEqual([
        ['idp-authority', 'admin'],
        ['idp-authority', 'issuer'],
        ['idp-authority', 'owner'],
        ['idp-authority', 'verifier']
      ]);
    });

    it('refuses a role held only in Keycloak, matched to the platform account by its Keycloak id', async () => {
      const id = await accepted(ids.authority);
      await withClient();
      await grant(ids.dorji, ids.memberRole);
      signIn = { owner: [{ id: 'kc-officer' }, { id: 'kc-dorji', email: 'other-address@ndi.bt' }] };

      const p8 = resultOf(await evaluate(id), 'P8');

      expect(p8?.message).toContain('dorji@ndi.bt (owner)');
      expect(p8?.observed).toMatchObject({
        others: [{ userId: ids.dorji, keycloakUserId: 'kc-dorji', database: [], keycloak: ['owner'] }]
      });
    });

    it('refuses a Keycloak user with no platform account, and an official missing OWNER in Keycloak', async () => {
      const id = await accepted(ids.authority);
      await withClient();
      signIn = { admin: [{ id: 'kc-stray', email: 'stray@agency.bt' }] };

      const p8 = resultOf(await evaluate(id), 'P8');

      expect(p8?.message).toBe(
        'Karma Wangmo is not the owner of Royal Registry in its sign-in client. Other accounts in Royal Registry have more than member access: stray@agency.bt (admin). Only Karma Wangmo can have more than member access before this is switched on.'
      );
      expect(p8?.observed).toMatchObject({
        others: [{ userId: null, keycloakUserId: 'kc-stray', database: [], keycloak: ['admin'] }]
      });
    });

    it('refuses when Keycloak cannot be read', async () => {
      const id = await accepted(ids.authority);
      await withClient();
      signIn = new Error('timeout of 5000ms exceeded');

      expect(resultOf(await evaluate(id), 'P8')).toMatchObject({
        status: 'FAILED',
        code: 'E16',
        observed: { keycloak: 'UNREADABLE' }
      });
    });

    it('refuses as unreadable, not as a missing owner, when the role list is not a list', async () => {
      const id = await accepted(ids.authority);
      await withClient();
      signIn = { owner: [{ id: 'kc-officer' }] };
      keycloak.getAllClientRoles.mockResolvedValueOnce('<html>Down for maintenance</html>' as never);

      const p8 = resultOf(await evaluate(id), 'P8');

      expect(p8).toMatchObject({
        status: 'FAILED',
        code: 'E16',
        observed: { keycloak: 'UNREADABLE' },
        unreadable: true
      });
      expect(p8?.message).not.toContain('is not the owner');
    });
  });

  describe('P3 and P4 — the agent and the primary DID', () => {
    it('E2 with no agent row, or an agent still at spin-up status 0', async () => {
      const id = await accepted(ids.authority);
      for (const agent of [null, { agentSpinUpStatus: 0 }]) {
        await setAgent(ids.authority, agent);

        const report = await evaluate(id);

        expect(resultOf(report, 'P3')).toMatchObject({ status: 'FAILED', code: 'E2' });
        expect(resultOf(report, 'P4')?.status).toBe('NOT_CHECKED');
      }
    });

    it('E3 for a wallet with no DID, for did:polygon, and for did:ethr on the Not_Applicable ledger', async () => {
      const id = await accepted(ids.authority);
      for (const [agent, observed] of [
        [{ agentSpinUpStatus: 1 }, { method: null }],
        [{ ...readyAgent, orgDid: 'did:polygon:0x1', ledgerId: ids.notApplicable }, { method: 'polygon' }],
        [
          { ...readyAgent, ledgerId: ids.notApplicable },
          { namespace: 'ethr:mainnet', ledger: 'NA' }
        ],
        [
          { ...readyAgent, ledgerId: null },
          { namespace: 'ethr:mainnet', ledger: null }
        ]
      ] as const) {
        await setAgent(ids.authority, agent);

        const report = await evaluate(id);

        expect(resultOf(report, 'P3')?.status).toBe('PASSED');
        expect(resultOf(report, 'P4')).toMatchObject({ status: 'FAILED', code: 'E3', observed });
        expect(report.observation).toBeNull();
      }
    });
  });

  it('E4 names the entitlements the marketplace does not give', async () => {
    const id = await accepted(ids.authority);
    features = { schemaCreate: true, issuance: true, verification: false };

    expect(resultOf(await evaluate(id), 'P5')).toMatchObject({ code: 'E4', observed: { missing: ['verification'] } });
  });

  it('E5 names the authority that already holds the entity type', async () => {
    const incumbent = await accepted(ids.other);
    await service.activate(
      incumbent,
      { publishingDid: 'did:ethr:0xabc123', didMethodAtActivation: 'ethr', trustRegistryEntryId: 7 },
      ids.dorji
    );
    const id = await accepted(ids.authority);

    const p6 = resultOf(await evaluate(id), 'P6');

    expect(p6).toMatchObject({ status: 'FAILED', code: 'E5' });
    expect(p6?.observed).toMatchObject({ incumbent: { designationId: incumbent, organisationName: 'Other Registry' } });
  });

  it('records a refused attempt in the audit chain, naming each failed check', async () => {
    const id = await accepted(ids.authority);
    features = {};
    const report = await evaluate(id);
    const failed = report.results
      .filter((r) => 'FAILED' === r.status)
      .map(({ check, code, observed }) => ({ check, code, observed }));

    await service.recordActivationRefusal(id, ids.dorji, failed);

    expect(await auditOf(id)).toEqual([
      'DESIGNATION_PROPOSED',
      'DESIGNATION_APPROVED',
      'DESIGNATION_ACCEPTED',
      'DESIGNATION_NDI_ACCESS_GRANTED',
      'DESIGNATION_ACTIVATION_REFUSED'
    ]);
    const [entry] = await prisma.$queryRaw<{ detail: { failed: { check: string; code: string }[] } }[]>`
      SELECT "detail" FROM "audit_event" WHERE "subjectId" = ${id} AND "action" = 'DESIGNATION_ACTIVATION_REFUSED'`;
    expect(entry.detail.failed.map((f) => [f.check, f.code])).toEqual([['P5', 'E4']]);
  });
});
