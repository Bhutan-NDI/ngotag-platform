/** FLOW-ORG-02 step 3 (P1–P6, E1–E5) with fake readings: each check on its own, all failures together, nothing written. */
import { CommonConstants } from '@credebl/common/common.constant';
import {
  ActivationCheckResult,
  ActivationChecks,
  ActivationReadings,
  ActivationReport,
  AgentReading,
  EntitlementReader
} from '../activation-checks';
import { DesignationsService } from '../designations.service';
import { Designation, DesignationError, DesignationErrorCode } from '../designations.types';
import { MarketplaceEntitlementReader } from '../marketplace-entitlements';

const ORG = '00000000-0000-0000-0000-0000000000a1';
const ID = '00000000-0000-0000-0000-0000000000d1';
const PRINCIPAL = 'ndi-service@ndi.bt';
const ETHR = 'did:ethr:0xabc123';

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
}

function build(setup: Setup = {}): {
  checks: ActivationChecks;
  designations: Record<string, jest.Mock>;
  readings: Record<string, jest.Mock>;
  entitlements: Record<string, jest.Mock>;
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
  const checks = new ActivationChecks(
    designations as unknown as DesignationsService,
    readings as unknown as ActivationReadings,
    entitlements as unknown as EntitlementReader,
    { email: 'principalEmail' in setup ? setup.principalEmail : PRINCIPAL }
  );
  return { checks, designations, readings, entitlements };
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
    });

    it('E4, unreadable, when the marketplace cannot be reached: it never passes on an error', async () => {
      const p5 = result(await build({ features: new Error('timeout') }).checks.evaluate(ID), 'P5');

      expect(p5).toMatchObject({ status: 'FAILED', code: 'E4', observed: { unreadable: true } });
    });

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

  describe('P8 — who holds OWNER (Kind E)', () => {
    it('is not checked for Kind E yet, so the report cannot pass, though everything else does', async () => {
      const report = await build({
        designation: designation({ kind: 'EXISTING_ORGANISATION' as never })
      }).checks.evaluate(ID);

      expect(result(report, 'P8')).toMatchObject({ status: 'NOT_CHECKED' });
      expect(report.results.filter((r) => 'P8' !== r.check).every((r) => 'PASSED' === r.status)).toBe(true);
      expect(report.passed).toBe(false);
      expect(report.observation).not.toBeNull();
    });

    it('is not part of a Kind N report, which passes', async () => {
      const report = await build().checks.evaluate(ID);

      expect(report.results.map((r) => r.check)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
      expect(report.passed).toBe(true);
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
