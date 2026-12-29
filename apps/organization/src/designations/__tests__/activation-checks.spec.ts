/** FLOW-ORG-02 step 3 (P1–P6, E1–E5) with fake readings: each check on its own, all failures together, nothing written. */
import { CommonConstants } from '@credebl/common/common.constant';
import {
  ActivationCheckResult,
  ActivationChecks,
  ActivationReadings,
  ActivationReport,
  AgentReading,
  EntitlementReader,
  RoleHolder,
  RoleHoldings
} from '../activation-checks';
import { DesignationsService } from '../designations.service';
import { Designation, DesignationError, DesignationErrorCode } from '../designations.types';
import { MarketplaceEntitlementReader } from '../marketplace-entitlements';

const ORG = '00000000-0000-0000-0000-0000000000a1';
const ID = '00000000-0000-0000-0000-0000000000d1';
const PRINCIPAL = 'ndi-service@ndi.bt';
const ETHR = 'did:ethr:0xabc123';
const OFFICIAL = 'user-officer';

/** P8's readings after a complete handover: the official OWNER, NDI's principal VERIFIER, NDI staff MEMBER. */
const handedOver = (): RoleHolder[] => [
  { userId: OFFICIAL, keycloakUserId: 'kc-officer', email: 'officer@agency.bt', roles: ['owner'] },
  { userId: 'user-principal', keycloakUserId: 'kc-principal', email: PRINCIPAL, roles: ['verifier', 'member'] },
  { userId: 'user-staff', keycloakUserId: 'kc-staff', email: 'staff@ndi.bt', roles: ['member'] }
];
/** Keycloak lists who holds each role but MEMBER. */
const inKeycloak = (holders: RoleHolder[]): RoleHolder[] =>
  holders
    .map((holder) => ({ ...holder, roles: holder.roles.filter((role) => 'member' !== role) }))
    .filter((holder) => holder.roles.length);

const designation = (extra: Partial<Designation> = {}): Designation =>
  ({
    id: ID,
    status: 'PENDING',
    kind: 'NEW_ORGANISATION',
    orgId: ORG,
    approvedBy: 'user-approver',
    acceptedBy: 'user-officer',
    scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }],
    ...extra
  }) as unknown as Designation;

const healthyAgent: AgentReading = {
  agentSpinUpStatus: 2,
  orgDid: ETHR,
  ledgerId: 'ledger-ethr',
  ledgerName: 'Ethereum Mainnet'
};

interface Setup {
  designation?: Designation | null;
  name?: string | null;
  agent?: AgentReading | null;
  granted?: boolean;
  features?: Record<string, boolean> | Error;
  incumbent?: unknown;
  principalEmail?: string | null;
  database?: RoleHolder[];
  keycloak?: RoleHolder[] | null | Error;
}

function build(setup: Setup = {}): {
  checks: ActivationChecks;
  designations: Record<string, jest.Mock>;
  readings: Record<string, jest.Mock>;
  entitlements: Record<string, jest.Mock>;
  holdings: Record<string, jest.Mock>;
} {
  const found = 'designation' in setup ? setup.designation : designation();
  const designations = {
    get: jest.fn(async () => {
      if (!found) {
        throw new DesignationError(DesignationErrorCode.NOT_FOUND, 'No such designation.');
      }
      return found;
    }),
    organisationName: jest.fn(async () => ('name' in setup ? setup.name : 'Royal Registry')),
    ndiAccessGranted: jest.fn(async () => setup.granted ?? true),
    findIncumbent: jest.fn(async () => setup.incumbent ?? null)
  };
  const readings = {
    agentOf: jest.fn(async () => ('agent' in setup ? setup.agent : healthyAgent))
  };
  const entitlements = {
    features: jest.fn(async () => {
      const features = setup.features ?? { schemaCreate: true, issuance: true, verification: true };
      if (features instanceof Error) {
        throw features;
      }
      return features;
    })
  };
  const holdings = {
    inDatabase: jest.fn(async () => setup.database ?? handedOver()),
    inIdentityProvider: jest.fn(async () => {
      const keycloak = 'keycloak' in setup ? setup.keycloak : inKeycloak(setup.database ?? handedOver());
      if (keycloak instanceof Error) {
        throw keycloak;
      }
      return keycloak;
    })
  };
  const checks = new ActivationChecks(
    designations as unknown as DesignationsService,
    readings as unknown as ActivationReadings,
    entitlements as unknown as EntitlementReader,
    { email: 'principalEmail' in setup ? setup.principalEmail : PRINCIPAL },
    holdings as unknown as RoleHoldings
  );
  return { checks, designations, readings, entitlements, holdings };
}

const result = (report: ActivationReport, check: string): ActivationCheckResult | undefined =>
  report.results.find((r) => check === r.check);

describe('ActivationChecks', () => {
  it('passes every check for an accepted designation with a ready organisation, and returns what steps 4a and 5 use', async () => {
    const { checks } = build();

    const report = await checks.evaluate(ID);

    expect(report.passed).toBe(true);
    expect(report.results.map((r) => [r.check, r.status])).toEqual([
      ['P1', 'PASSED'],
      ['P2', 'PASSED'],
      ['P3', 'PASSED'],
      ['P4', 'PASSED'],
      ['P5', 'PASSED'],
      ['P6', 'PASSED']
    ]);
    expect(report.observation).toEqual({
      orgId: ORG,
      organisationName: 'Royal Registry',
      publishingDid: ETHR,
      didMethod: 'ethr',
      ledgerId: 'ledger-ethr'
    });
  });

  it('reports every failing check together, not only the first', async () => {
    const { checks } = build({
      designation: designation({ acceptedBy: null }),
      agent: { ...healthyAgent, orgDid: 'did:polygon:0x1', ledgerName: 'NA' },
      features: { schemaCreate: true },
      incumbent: {
        designationId: 'other',
        orgId: 'o',
        organisationName: 'Rival',
        entityType: 'PRIVATE_LIMITED_COMPANY'
      }
    });

    const report = await checks.evaluate(ID);

    expect(report.passed).toBe(false);
    expect(report.results.filter((r) => 'FAILED' === r.status).map((r) => [r.check, r.code])).toEqual([
      ['P2', 'E1'],
      ['P4', 'E3'],
      ['P5', 'E4'],
      ['P6', 'E5']
    ]);
    expect(report.observation).toBeNull();
  });

  it('refuses a designation that is not PENDING, and one that does not exist', async () => {
    const withdrawn = await build({ designation: designation({ status: 'WITHDRAWN' as never }) })
      .checks.evaluate(ID)
      .catch((e) => e);
    expect(withdrawn).toBeInstanceOf(DesignationError);
    expect(withdrawn.code).toBe(DesignationErrorCode.WRONG_STATE);

    const missing = await build({ designation: null })
      .checks.evaluate(ID)
      .catch((e) => e);
    expect(missing.code).toBe(DesignationErrorCode.NOT_FOUND);
  });

  describe('P1 and P2 — accepted, and the NDI principal granted', () => {
    it('P1 fails with no code when the designation was not approved', async () => {
      const report = await build({ designation: designation({ approvedBy: null }) }).checks.evaluate(ID);

      expect(result(report, 'P1')).toMatchObject({ status: 'FAILED', code: undefined });
    });

    it('E1 when it has not been accepted, or its organisation is not linked, and the grant is not looked up', async () => {
      for (const extra of [{ acceptedBy: null }, { orgId: null }]) {
        const { checks, designations } = build({ designation: designation(extra) });

        const p2 = result(await checks.evaluate(ID), 'P2');

        expect(p2).toMatchObject({ status: 'FAILED', code: 'E1' });
        expect(p2?.message).toMatch(/waiting for .* to accept/);
        expect(designations.ndiAccessGranted).not.toHaveBeenCalled();
      }
    });

    it('E1 when the organisation has not granted the principal VERIFIER', async () => {
      const p2 = result(await build({ granted: false }).checks.evaluate(ID), 'P2');

      expect(p2).toMatchObject({ status: 'FAILED', code: 'E1', observed: { principal: 'NOT_GRANTED' } });
    });

    it('E1 when the principal is not configured, so access cannot be checked', async () => {
      const { checks, designations } = build({ principalEmail: null });

      expect(result(await checks.evaluate(ID), 'P2')).toMatchObject({
        status: 'FAILED',
        code: 'E1',
        observed: { principal: 'NOT_CONFIGURED' }
      });
      expect(designations.ndiAccessGranted).not.toHaveBeenCalled();
    });

    it('passes when the register says the principal holds or has been offered VERIFIER', async () => {
      const { checks, designations } = build();

      expect(result(await checks.evaluate(ID), 'P2')).toMatchObject({
        status: 'PASSED',
        observed: { principal: 'GRANTED' }
      });
      expect(designations.ndiAccessGranted).toHaveBeenCalledWith(expect.objectContaining({ id: ID, orgId: ORG }));
    });
  });

  describe('P3 and P4 — the agent, and the primary DID', () => {
    it('E2 with no agent, or no wallet yet, and the DID is then not checked', async () => {
      for (const agent of [
        null,
        { ...healthyAgent, agentSpinUpStatus: 0 },
        { ...healthyAgent, agentSpinUpStatus: null }
      ]) {
        const report = await build({ agent }).checks.evaluate(ID);

        expect(result(report, 'P3')).toMatchObject({ status: 'FAILED', code: 'E2' });
        expect(result(report, 'P4')?.status).toBe('NOT_CHECKED');
        expect(report.observation).toBeNull();
      }
    });

    it('P3 passes with a wallet and no DID, and P4 then fails E3 with no method', async () => {
      const report = await build({
        agent: { ...healthyAgent, agentSpinUpStatus: 1, orgDid: null, ledgerId: null, ledgerName: null }
      }).checks.evaluate(ID);

      expect(result(report, 'P3')?.status).toBe('PASSED');
      expect(result(report, 'P4')).toMatchObject({ status: 'FAILED', code: 'E3', observed: { method: null } });
    });

    it.each([
      ['did:polygon:0x1', 'polygon'],
      ['did:key:z6Mk', 'key'],
      ['did:web:example.bt', 'web']
    ])('E3 for %s, naming the method', async (orgDid, method) => {
      const p4 = result(await build({ agent: { ...healthyAgent, orgDid } }).checks.evaluate(ID), 'P4');

      expect(p4).toMatchObject({ status: 'FAILED', code: 'E3', observed: { did: orgDid, method } });
      expect(p4?.message).toContain(`issuing identity is ${method}`);
    });

    it('E3 when the did:ethr ledger is Not_Applicable or missing, naming the namespace', async () => {
      for (const ledger of [
        { ledgerId: 'na', ledgerName: 'NA' },
        { ledgerId: null, ledgerName: null }
      ]) {
        const p4 = result(
          await build({ agent: { ...healthyAgent, orgDid: 'did:ethr:sepolia:0xabc', ...ledger } }).checks.evaluate(ID),
          'P4'
        );

        expect(p4).toMatchObject({ status: 'FAILED', code: 'E3', observed: { namespace: 'ethr:sepolia' } });
        expect(p4?.message).toContain('ethr:sepolia');
      }
    });
  });

  describe('P5 — entitlements', () => {
    const marketplace = process.env.MARKETPLACE_ENABLED;
    afterEach(() => {
      if (marketplace === undefined) {
        delete process.env.MARKETPLACE_ENABLED;
      } else {
        process.env.MARKETPLACE_ENABLED = marketplace;
      }
    });

    it('E4 names what is missing, including a feature that is not exactly true', async () => {
      const report = await build({
        features: { schemaCreate: true, issuance: false, verification: 'yes' as never }
      }).checks.evaluate(ID);

      expect(result(report, 'P5')).toMatchObject({
        status: 'FAILED',
        code: 'E4',
        observed: { missing: ['issuance', 'verification'] }
      });
      expect(result(report, 'P5')?.message).toBe('Royal Registry is missing: issuance, verification.');
      // Read and missing: a refusal, not something to retry.
      expect(result(report, 'P5')).not.toHaveProperty('unreadable');
    });

    it('E4, unreadable, when the marketplace cannot be reached: it never passes on an error', async () => {
      process.env.MARKETPLACE_ENABLED = 'TRUE';
      const p5 = result(await build({ features: new Error('timeout') }).checks.evaluate(ID), 'P5');

      expect(p5).toMatchObject({ status: 'FAILED', code: 'E4', observed: { unreadable: true }, unreadable: true });
    });

    it.each([undefined, 'false', ''])(
      'E4, not to be retried, when no marketplace is run (MARKETPLACE_ENABLED %p) (Dev, #237)',
      async (enabled) => {
        if (enabled === undefined) {
          delete process.env.MARKETPLACE_ENABLED;
        } else {
          process.env.MARKETPLACE_ENABLED = enabled;
        }
        const p5 = result(await build({ features: new Error('no marketplace') }).checks.evaluate(ID), 'P5');

        expect(p5).toMatchObject({ status: 'FAILED', code: 'E4', observed: { unreadable: true } });
        expect(p5).not.toHaveProperty('unreadable');
      }
    );

    it('is not checked until an organisation is linked', async () => {
      const { checks, entitlements } = build({ designation: designation({ orgId: null }) });

      expect(result(await checks.evaluate(ID), 'P5')?.status).toBe('NOT_CHECKED');
      expect(entitlements.features).not.toHaveBeenCalled();
    });
  });

  it('E5 names the incumbent', async () => {
    const incumbent = {
      designationId: 'd2',
      orgId: 'o2',
      organisationName: 'Rival Registry',
      entityType: 'PRIVATE_LIMITED_COMPANY'
    };

    const p6 = result(await build({ incumbent }).checks.evaluate(ID), 'P6');

    expect(p6).toMatchObject({ status: 'FAILED', code: 'E5', observed: { incumbent } });
    expect(p6?.message).toContain('Rival Registry is already the foundational issuer for PRIVATE_LIMITED_COMPANY');
  });

  describe('P8 — the official is the only OWNER (Kind E, E16)', () => {
    const kindE = (extra: Partial<Designation> = {}): Designation =>
      designation({ kind: 'EXISTING_ORGANISATION' as never, officialName: 'Karma Wangmo', ...extra } as never);
    const p8 = async (setup: Setup = {}): Promise<ActivationCheckResult | undefined> =>
      result(await build({ designation: kindE(), ...setup }).checks.evaluate(ID), 'P8');
    const staff = (roles: string[], extra: Partial<RoleHolder> = {}): RoleHolder => ({
      userId: 'user-staff',
      keycloakUserId: 'kc-staff',
      email: 'staff@ndi.bt',
      roles,
      ...extra
    });
    const withStaff = (holder: RoleHolder): RoleHolder[] => [
      ...handedOver().filter((h) => 'user-staff' !== h.userId),
      holder
    ];

    it('passes after a complete handover, in the database and in Keycloak, and the report passes', async () => {
      const { checks, holdings } = build({ designation: kindE() });

      const report = await checks.evaluate(ID);

      expect(result(report, 'P8')).toEqual({
        check: 'P8',
        status: 'PASSED',
        message:
          'The official is the only OWNER and every other account holds MEMBER only, on the platform and in its sign-in client.',
        observed: {
          keycloak: 'READ',
          officialIsOwner: { database: true, keycloak: true },
          othersCount: 0,
          others: []
        }
      });
      expect(report.passed).toBe(true);
      expect(holdings.inDatabase).toHaveBeenCalledWith(ORG);
      expect(holdings.inIdentityProvider).toHaveBeenCalledWith(ORG, OFFICIAL);
    });

    it('reads the database alone for an organisation with no sign-in client', async () => {
      expect(await p8({ keycloak: null })).toMatchObject({
        status: 'PASSED',
        message:
          'The official is the only OWNER and every other account holds MEMBER only. The organisation has no sign-in client.',
        observed: { keycloak: 'NO_CLIENT', officialIsOwner: { database: true, keycloak: null } }
      });
    });

    it.each(['owner', 'admin', 'issuer', 'verifier', 'super_admin', 'ALLOW_VERIFIER'])(
      'refuses another account holding %s in the database and in Keycloak, naming it to NDI',
      async (role) => {
        const database = withStaff(staff([role]));

        const found = await p8({ database });

        expect(found).toMatchObject({ status: 'FAILED', code: 'E16' });
        expect(found?.message).toBe(
          `Other accounts in Royal Registry have more than member access: staff@ndi.bt (${role}). Only Karma Wangmo can have more than member access before this is switched on.`
        );
        expect(found?.observed).toEqual({
          keycloak: 'READ',
          officialIsOwner: { database: true, keycloak: true },
          othersCount: 1,
          others: [{ userId: 'user-staff', keycloakUserId: 'kc-staff', database: [role], keycloak: [role] }]
        });
      }
    );

    it('refuses a role held only in Keycloak, as when a step-down write failed', async () => {
      const found = await p8({ keycloak: inKeycloak(withStaff(staff(['admin', 'owner']))) });

      expect(found).toMatchObject({ status: 'FAILED', code: 'E16' });
      expect(found?.message).toContain('staff@ndi.bt (admin, owner)');
      expect(found?.observed).toMatchObject({
        others: [{ userId: 'user-staff', database: [], keycloak: ['admin', 'owner'] }]
      });
    });

    it('refuses a Keycloak user that matches no platform account, listing it by its Keycloak id', async () => {
      const stray: RoleHolder = { userId: null, keycloakUserId: 'kc-stray', email: null, roles: ['owner'] };

      const found = await p8({ keycloak: [...inKeycloak(handedOver()), stray] });

      expect(found?.message).toContain('a sign-in account with no email (owner)');
      expect(found?.observed).toMatchObject({
        others: [{ userId: null, keycloakUserId: 'kc-stray', database: [], keycloak: ['owner'] }]
      });
    });

    it('lets the NDI service principal keep VERIFIER and MEMBER, matched by email in any case, but not more', async () => {
      const principal: RoleHolder = {
        userId: 'user-principal',
        keycloakUserId: 'kc-principal',
        email: 'NDI-Service@NDI.bt',
        roles: ['verifier', 'member', 'admin']
      };
      const database = [...handedOver().filter((h) => 'user-principal' !== h.userId), principal];

      const found = await p8({ database });

      expect(found?.message).toContain('NDI-Service@NDI.bt (admin)');
      expect(found?.observed).toMatchObject({
        others: [{ userId: 'user-principal', database: ['admin'], keycloak: ['admin'] }]
      });
    });

    it('treats the principal like anyone else when none is configured', async () => {
      const found = await p8({ principalEmail: null });

      expect(found?.message).toContain(`${PRINCIPAL} (verifier)`);
    });

    it('lets the official hold other roles besides OWNER', async () => {
      const database = handedOver().map((h) => (OFFICIAL === h.userId ? { ...h, roles: ['owner', 'issuer'] } : h));

      expect(await p8({ database })).toMatchObject({ status: 'PASSED' });
    });

    it.each([
      ['anywhere', [], [], 'Karma Wangmo is not the owner of Royal Registry.'],
      ['on the platform', [], ['owner'], 'Karma Wangmo is not the owner of Royal Registry on the platform.'],
      ['in Keycloak', ['owner'], [], 'Karma Wangmo is not the owner of Royal Registry in its sign-in client.']
    ])('refuses when the official is not the owner %s', async (_where, inDatabase, inSignIn, message) => {
      const officer = { userId: OFFICIAL, keycloakUserId: 'kc-officer', email: 'officer@agency.bt' };
      const rest = handedOver().filter((h) => OFFICIAL !== h.userId);
      const database = [...rest, { ...officer, roles: inDatabase.length ? inDatabase : ['member'] }];
      const keycloak = [...inKeycloak(rest), ...(inSignIn.length ? [{ ...officer, roles: inSignIn }] : [])];

      const found = await p8({ database, keycloak });

      expect(found).toMatchObject({ status: 'FAILED', code: 'E16', message });
    });

    it('gives both reasons together when the official is not the owner and others hold more', async () => {
      const database = [
        { userId: OFFICIAL, keycloakUserId: 'kc-officer', email: 'officer@agency.bt', roles: ['member'] },
        staff(['owner'])
      ];

      const found = await p8({ database });

      expect(found?.message).toBe(
        'Karma Wangmo is not the owner of Royal Registry. Other accounts in Royal Registry have more than member access: staff@ndi.bt (owner). Only Karma Wangmo can have more than member access before this is switched on.'
      );
    });

    it('refuses when Keycloak cannot be read, rather than passing on the database alone', async () => {
      const found = await p8({ keycloak: new Error('timeout of 5000ms exceeded') });

      expect(found).toEqual({
        check: 'P8',
        status: 'FAILED',
        code: 'E16',
        message:
          'The roles in the sign-in client of Royal Registry could not be read, so it cannot be confirmed that only Karma Wangmo has more than member access.',
        observed: { keycloak: 'UNREADABLE' },
        unreadable: true
      });
    });

    it('names ten accounts in the message and lists fifty for the audit chain, with the full count', async () => {
      const many = Array.from({ length: 60 }, (_, i) =>
        staff(['admin'], {
          userId: `user-${String(i).padStart(2, '0')}`,
          keycloakUserId: null,
          email: `staff${String(i).padStart(2, '0')}@ndi.bt`
        })
      );

      const found = await p8({ database: [...handedOver(), ...many], keycloak: inKeycloak(handedOver()) });

      expect(found?.message).toContain('staff09@ndi.bt (admin) and 50 more.');
      expect(found?.message).not.toContain('staff10@ndi.bt');
      expect(found?.observed).toMatchObject({ othersCount: 60 });
      expect((found?.observed as { others: unknown[] }).others).toHaveLength(50);
    });

    it('keeps emails out of what is recorded on the audit chain', async () => {
      const found = await p8({ database: withStaff(staff(['admin'])) });

      expect(JSON.stringify(found?.observed)).not.toMatch(/@/);
    });

    it('is not checked before the official accepts, and calls neither place', async () => {
      const { checks, holdings } = build({ designation: kindE({ acceptedBy: null } as never) });

      const report = await checks.evaluate(ID);

      expect(result(report, 'P8')).toMatchObject({ status: 'NOT_CHECKED' });
      expect(report.passed).toBe(false);
      expect(holdings.inDatabase).not.toHaveBeenCalled();
      expect(holdings.inIdentityProvider).not.toHaveBeenCalled();
    });

    it('is not part of a Kind N report, which passes without reading the roles', async () => {
      const { checks, holdings } = build();

      const report = await checks.evaluate(ID);

      expect(report.results.map((r) => r.check)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
      expect(report.passed).toBe(true);
      expect(holdings.inDatabase).not.toHaveBeenCalled();
    });
  });

  it('loads the designation once and starts the independent reads together', async () => {
    let release!: (features: Record<string, boolean>) => void;
    const pending = new Promise<Record<string, boolean>>((resolve) => (release = resolve));
    const { checks, designations, readings, entitlements } = build();
    entitlements.features.mockReturnValue(pending);

    const report = checks.evaluate(ID);
    await new Promise((resolve) => setImmediate(resolve));

    expect(entitlements.features).toHaveBeenCalled();
    expect(readings.agentOf).toHaveBeenCalled();
    expect(designations.ndiAccessGranted).toHaveBeenCalled();
    expect(designations.findIncumbent).toHaveBeenCalled();
    release({ schemaCreate: true, issuance: true, verification: true });
    await report;
    expect(designations.get).toHaveBeenCalledTimes(1);
    expect(designations.findIncumbent).toHaveBeenCalledWith(expect.objectContaining({ id: ID }));
  });

  it('writes nothing: it only calls the read methods', async () => {
    const { checks, designations, readings } = build();

    await checks.evaluate(ID);

    expect(Object.keys(designations)).toEqual(['get', 'organisationName', 'ndiAccessGranted', 'findIncumbent']);
    expect(Object.keys(readings)).toEqual(['agentOf']);
  });
});

describe('MarketplaceEntitlementReader', () => {
  const reader = (
    answer: unknown,
    fail?: Error
  ): { natsClient: { send: jest.Mock }; reader: MarketplaceEntitlementReader } => {
    const natsClient = {
      send: jest.fn(async () => {
        if (fail) {
          throw fail;
        }
        return answer;
      })
    };
    return { natsClient, reader: new MarketplaceEntitlementReader({} as never, natsClient as never) };
  };

  it('asks the marketplace for the organisation and returns its features', async () => {
    const { natsClient, reader: subject } = reader({
      orgId: ORG,
      features: { schemaCreate: true },
      blockedReason: null
    });

    await expect(subject.features(ORG)).resolves.toEqual({ schemaCreate: true });
    expect(natsClient.send).toHaveBeenCalledWith(
      expect.anything(),
      { cmd: CommonConstants.MARKETPLACE_GET_ENTITLEMENTS },
      { orgId: ORG }
    );
  });

  it.each([[undefined], [null], [{}], [{ features: 'all' }]])(
    'throws on an answer without features: %j',
    async (answer) => {
      await expect(reader(answer).reader.features(ORG)).rejects.toThrow('without entitlements');
    }
  );

  describe('when the marketplace does not answer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('gives up after 10 s, so P5 can report it unreadable', async () => {
      const { natsClient, reader: subject } = reader(null);
      natsClient.send.mockReturnValue(new Promise(() => undefined));

      const call = expect(subject.features(ORG)).rejects.toThrow('did not answer in time');
      await jest.advanceTimersByTimeAsync(9_999);
      expect(jest.getTimerCount()).toBe(1);
      await jest.advanceTimersByTimeAsync(1);

      await call;
    });

    it('leaves no timer behind once it has an answer', async () => {
      const { reader: subject } = reader({ features: { schemaCreate: true } });

      await subject.features(ORG);

      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('lets a failed call through, so P5 reports it unreadable', async () => {
    await expect(reader(null, new Error('no responders')).reader.features(ORG)).rejects.toThrow('no responders');
  });
});
