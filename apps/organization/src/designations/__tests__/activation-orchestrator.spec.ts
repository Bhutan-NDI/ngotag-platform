/** FLOW-ORG-02 steps 3 to 5 with fakes for the checks, the principal and the registry listing. */
import { didLedgerNamespace } from '@credebl/common/common.utils';
import { ActivationReport } from '../activation-checks';
import { ActivationLock } from '../activation-lock';
import {
  ActivationOrchestrator,
  ListingResult,
  PrincipalAcceptancePort,
  TrustRegistryListing,
  UndoResult
} from '../activation-orchestrator';
import { Designation, DesignationError, DesignationErrorCode } from '../designations.types';

const ID = '00000000-0000-0000-0000-0000000000d1';
const ORG = '00000000-0000-0000-0000-0000000000a1';
const BY = '00000000-0000-0000-0000-0000000000b1';
const DID = 'did:ethr:0xabc123';
const LEDGER = 'ledger-ethr';

const PASSED = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map((check) => ({
  check,
  status: 'PASSED',
  message: 'ok'
})) as ActivationReport['results'];

const report = (extra: Partial<ActivationReport> = {}): ActivationReport => ({
  designationId: ID,
  passed: true,
  results: PASSED,
  observation: { orgId: ORG, organisationName: 'Registry', publishingDid: DID, didMethod: 'ethr', ledgerId: LEDGER },
  ...extra
});

interface Setup {
  status?: string;
  report?: ActivationReport;
  principal?: () => Promise<'ACCEPTED' | 'ALREADY_ACCEPTED'>;
  listed?: ListingResult[];
  undone?: UndoResult | Error;
  locked?: boolean;
  agent?: { orgDid: string | null; ledgerId: string | null } | null;
  activate?: () => Promise<unknown>;
}

function build(setup: Setup = {}): {
  orchestrator: ActivationOrchestrator;
  designations: Record<string, jest.Mock>;
  checks: Record<string, jest.Mock>;
  readings: Record<string, jest.Mock>;
  principal: { accept: jest.Mock };
  listing: { list: jest.Mock; undo: jest.Mock };
  calls: string[];
} {
  const calls: string[] = [];
  const track =
    <T>(name: string, value: () => Promise<T>) =>
    async (): Promise<T> => {
      calls.push(name);
      return value();
    };
  const active = { id: ID, status: setup.status ?? 'PENDING' } as unknown as Designation;
  const designations = {
    get: jest.fn(async () => active),
    activate: jest.fn(
      track('activate', setup.activate ?? (async (): Promise<unknown> => ({ id: ID, status: 'ACTIVE' })))
    ),
    recordActivationRefusal: jest.fn(track('refusal', async () => undefined)),
    recordActivationRetry: jest.fn(track('retry', async () => undefined))
  };
  const checks = { evaluate: jest.fn(track('checks', async () => setup.report ?? report())) };
  const readings = {
    agentOf: jest.fn(
      track('didRead', async () =>
        'agent' in setup ? (setup.agent ?? null) : { orgDid: DID, ledgerId: LEDGER, agentSpinUpStatus: 2 }
      )
    )
  };
  const principal = { accept: jest.fn(track('accept', setup.principal ?? (async () => 'ACCEPTED' as const))) };
  const queue = [...(setup.listed ?? [{ result: 'CONFIRMED', entryId: 7 } as ListingResult])];
  const listing = {
    list: jest.fn(track('list', async () => queue.shift() ?? ({ result: 'CONFIRMED', entryId: 7 } as ListingResult))),
    undo: jest.fn(
      track('undo', async () => {
        if (setup.undone instanceof Error) {
          throw setup.undone;
        }
        return setup.undone ?? ({ result: 'UNDONE' } as UndoResult);
      })
    )
  };
  const orchestrator = new ActivationOrchestrator(
    designations as never,
    checks as never,
    readings as never,
    principal as PrincipalAcceptancePort,
    listing as TrustRegistryListing,
    {
      run: <T>(_id: string, work: () => Promise<T>, busy: () => T): Promise<T> =>
        setup.locked ? Promise.resolve(busy()) : work()
    } as ActivationLock
  );
  return { orchestrator, designations, checks, readings, principal, listing, calls };
}

const error = (code: string, message = 'refused'): Error => Object.assign(new Error(message), { code });

describe('ActivationOrchestrator', () => {
  it('checks, accepts, lists, reads the DID again, then activates, in that order', async () => {
    const { orchestrator, designations, calls } = build();

    const result = await orchestrator.submit(ID, BY);

    expect(result).toMatchObject({ outcome: 'ACTIVATED', designation: { status: 'ACTIVE' } });
    expect(calls).toEqual(['checks', 'accept', 'list', 'didRead', 'activate']);
    expect(designations.activate).toHaveBeenCalledWith(
      ID,
      {
        publishingDid: DID,
        didMethodAtActivation: 'ethr',
        trustRegistryEntryId: 7,
        checksPassed: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']
      },
      BY
    );
    expect(designations.recordActivationRefusal).not.toHaveBeenCalled();
  });

  it('accepts as the principal in the organisation the checks observed', async () => {
    const { orchestrator, principal, listing } = build();

    await orchestrator.submit(ID, BY);

    expect(principal.accept).toHaveBeenCalledWith(ORG);
    expect(listing.list).toHaveBeenCalledWith(ID, report().observation, BY);
  });

  it('answers ALREADY_ACTIVE for an active designation, without checking or listing again', async () => {
    const { orchestrator, calls } = build({ status: 'ACTIVE' });

    expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'ALREADY_ACTIVE' });
    expect(calls).toEqual([]);
  });

  it('lets a withdrawn designation’s refusal through, and does nothing else', async () => {
    const { orchestrator, checks, calls } = build();
    checks.evaluate.mockRejectedValueOnce(new DesignationError(DesignationErrorCode.WRONG_STATE, 'WITHDRAWN'));

    await expect(orchestrator.submit(ID, BY)).rejects.toBeInstanceOf(DesignationError);
    expect(calls).toEqual([]);
  });

  describe('step 3, a check that does not pass', () => {
    const failing = report({
      passed: false,
      observation: null,
      results: [
        {
          check: 'P2',
          status: 'FAILED',
          code: 'E1',
          message: 'Waiting for Registry.',
          observed: { principal: 'NOT_GRANTED' }
        },
        { check: 'P8', status: 'NOT_CHECKED', message: 'Not checked yet.' }
      ]
    });

    it('refuses, records every check that did not pass, and goes no further', async () => {
      const { orchestrator, designations, calls } = build({ report: failing });

      const result = await orchestrator.submit(ID, BY);

      expect(result).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS', reason: 'Waiting for Registry.' });
      expect(designations.recordActivationRefusal).toHaveBeenCalledWith(
        ID,
        BY,
        [
          { check: 'P2', code: 'E1', observed: { principal: 'NOT_GRANTED' } },
          { check: 'P8', code: undefined, observed: undefined }
        ],
        undefined
      );
      expect(calls).toEqual(['checks', 'refusal']);
    });

    it('does not go on when a check failed even though the DID was observed, as with an incumbent (E5)', async () => {
      const incumbent = report({
        passed: false,
        results: [{ check: 'P6', status: 'FAILED', code: 'E5', message: 'Another authority holds it.' }]
      });
      const { orchestrator, calls } = build({ report: incumbent });

      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS' });
      expect(calls).toEqual(['checks', 'refusal']);
    });

    describe('a check that could not read what it checks (Dev, #237)', () => {
      const unreadableP5 = {
        check: 'P5',
        status: 'FAILED',
        code: 'E4',
        message: 'The marketplace entitlements of Registry could not be read.',
        observed: { unreadable: true },
        unreadable: true
      } as ActivationReport['results'][number];

      it('asks to retry when nothing else stopped it, recording the attempt, not a refusal', async () => {
        const { orchestrator, designations, calls } = build({
          report: report({ passed: false, results: [...PASSED.filter((r) => 'P5' !== r.check), unreadableP5] })
        });

        expect(await orchestrator.submit(ID, BY)).toEqual({
          outcome: 'RETRY',
          step: 'CHECKS',
          reason: 'The marketplace entitlements of Registry could not be read.'
        });
        expect(calls).toEqual(['checks', 'retry']);
        expect(designations.recordActivationRetry).toHaveBeenCalledWith(
          ID,
          BY,
          expect.objectContaining({
            step: 'CHECKS',
            checks: expect.arrayContaining([{ check: 'P5', status: 'FAILED' }]),
            didMethod: 'ethr'
          })
        );
      });

      it('records the attempt without the DID when nothing was observed', async () => {
        const { orchestrator, designations } = build({
          report: report({ passed: false, observation: null, results: [unreadableP5] })
        });

        expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'RETRY', step: 'CHECKS' });
        const [[, , detail]] = designations.recordActivationRetry.mock.calls;
        expect(detail).not.toHaveProperty('didMethod');
        expect(detail).not.toHaveProperty('ledgerNamespace');
      });

      it('still refuses when another check failed too', async () => {
        const { orchestrator, calls } = build({
          report: report({
            passed: false,
            results: [unreadableP5, { check: 'P6', status: 'FAILED', code: 'E5', message: 'Another holds it.' }]
          })
        });

        expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS' });
        expect(calls).toEqual(['checks', 'refusal']);
      });

      it('still refuses when a check was not run', async () => {
        const { orchestrator } = build({
          report: report({
            passed: false,
            results: [unreadableP5, { check: 'P8', status: 'NOT_CHECKED', message: 'Not checked yet.' }]
          })
        });

        expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS' });
      });
    });

    it('does not go on when every check passed but there is nothing observed to list', async () => {
      const { orchestrator, calls } = build({ report: report({ observation: null }) });

      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'REFUSED', step: 'CHECKS' });
      expect(calls).not.toContain('accept');
    });
  });

  describe('step 4, the principal accepts', () => {
    it.each(['NOT_CONFIGURED', 'NO_GRANT', 'REFUSED'])('refuses on %s, records it and does not list', async (code) => {
      const { orchestrator, designations, calls } = build({
        principal: async () => {
          throw error(code, `because ${code}`);
        }
      });

      const result = await orchestrator.submit(ID, BY);

      expect(result).toMatchObject({ outcome: 'REFUSED', step: 'PRINCIPAL', code, reason: `because ${code}` });
      expect(designations.recordActivationRefusal).toHaveBeenCalledWith(
        ID,
        BY,
        [{ check: 'PRINCIPAL', code, observed: { reason: `because ${code}` } }],
        undefined
      );
      expect(calls).toEqual(['checks', 'accept', 'refusal']);
    });

    it.each(['UNAVAILABLE', 'SIGN_IN_FAILED'])('asks to retry on %s, without recording a refusal', async (code) => {
      const { orchestrator, designations, calls } = build({
        principal: async () => {
          throw error(code, 'gateway said no');
        }
      });

      expect(await orchestrator.submit(ID, BY)).toEqual({
        outcome: 'RETRY',
        step: 'PRINCIPAL',
        reason: 'gateway said no'
      });
      expect(designations.recordActivationRefusal).not.toHaveBeenCalled();
      expect(designations.recordActivationRetry).toHaveBeenCalledWith(
        ID,
        BY,
        expect.objectContaining({ step: 'PRINCIPAL', reason: 'gateway said no' })
      );
      expect(calls).toEqual(['checks', 'accept', 'retry']);
    });

    it('does not swallow an error it does not know', async () => {
      const { orchestrator, calls } = build({
        principal: async () => {
          throw new TypeError('boom');
        }
      });

      await expect(orchestrator.submit(ID, BY)).rejects.toThrow('boom');
      expect(calls).not.toContain('list');
    });
  });

  describe('step 4a, the registry listing', () => {
    it('asks to retry when the registry cannot be reached (E17), recording the attempt and its checks', async () => {
      const { orchestrator, designations, calls } = build({ listed: [{ result: 'RETRY', reason: 'timeout' }] });

      expect(await orchestrator.submit(ID, BY)).toEqual({ outcome: 'RETRY', step: 'LISTING', reason: 'timeout' });
      expect(designations.recordActivationRefusal).not.toHaveBeenCalled();
      expect(designations.recordActivationRetry).toHaveBeenCalledWith(ID, BY, {
        step: 'LISTING',
        reason: 'timeout',
        checks: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map((check) => ({ check, status: 'PASSED' })),
        didMethod: 'ethr',
        ledgerNamespace: didLedgerNamespace(DID)
      });
      expect(calls).toEqual(['checks', 'accept', 'list', 'retry']);
    });

    it.each(['E18', 'E19', 'E21'] as const)(
      'refuses on %s, records it, and neither undoes nor activates',
      async (code) => {
        const { orchestrator, designations, listing, calls } = build({
          listed: [{ result: 'REFUSED', code, reason: `registry: ${code}` }]
        });

        const result = await orchestrator.submit(ID, BY);

        expect(result).toMatchObject({ outcome: 'REFUSED', step: 'LISTING', code, reason: `registry: ${code}` });
        expect(designations.recordActivationRefusal).toHaveBeenCalledWith(
          ID,
          BY,
          [{ check: 'LISTING', code, observed: { reason: `registry: ${code}` } }],
          undefined
        );
        expect(listing.undo).not.toHaveBeenCalled();
        expect(calls).not.toContain('activate');
      }
    );

    it('keeps links out of what it records', async () => {
      const { orchestrator, designations } = build({
        listed: [{ result: 'REFUSED', code: 'E19', reason: 'see https://registry.example/err?token=abc' }]
      });

      await orchestrator.submit(ID, BY);

      const [[, , failed]] = designations.recordActivationRefusal.mock.calls;
      expect(JSON.stringify(failed)).not.toContain('registry.example');
    });

    it('resumes on a second submit, listing again and then activating', async () => {
      const { orchestrator, listing } = build({
        listed: [
          { result: 'RETRY', reason: 'timeout' },
          { result: 'CONFIRMED', entryId: 9 }
        ]
      });

      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'RETRY' });
      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'ACTIVATED' });
      expect(listing.list).toHaveBeenCalledTimes(2);
    });
  });

  describe('step 5, after the listing is written', () => {
    it.each([
      ['a different DID', { orgDid: 'did:ethr:0xother', ledgerId: LEDGER }],
      ['a different ledger', { orgDid: DID, ledgerId: 'ledger-other' }],
      ['no DID at all', { orgDid: null, ledgerId: null }],
      ['no agent', null]
    ])('puts the listing back when the primary DID has become %s', async (_name, agent) => {
      const { orchestrator, designations, listing, calls } = build({ agent });

      const result = await orchestrator.submit(ID, BY);

      expect(result).toMatchObject({ outcome: 'REFUSED', step: 'DID' });
      expect(listing.undo).toHaveBeenCalledWith(ID, BY);
      expect(designations.activate).not.toHaveBeenCalled();
      expect(calls).toEqual(['checks', 'accept', 'list', 'didRead', 'refusal', 'undo']);
    });

    it.each([DesignationErrorCode.ALREADY_ACTIVE, DesignationErrorCode.WRONG_STATE])(
      'puts the listing back when the register refuses with %s (E20)',
      async (code) => {
        const { orchestrator, designations, listing } = build({
          activate: async () => {
            throw new DesignationError(code, 'the register said no');
          }
        });

        const result = await orchestrator.submit(ID, BY);

        expect(result).toMatchObject({ outcome: 'REFUSED', step: 'ACTIVATION', code, reason: 'the register said no' });
        expect(listing.undo).toHaveBeenCalledWith(ID, BY);
        expect(designations.recordActivationRefusal).toHaveBeenCalledWith(
          ID,
          BY,
          [{ check: 'ACTIVATION', code, observed: { reason: 'the register said no' } }],
          undefined
        );
      }
    );

    it('reports the undo as outstanding when the registry will not take it yet', async () => {
      const { orchestrator } = build({
        agent: null,
        undone: { result: 'RETRY', reason: 'registry timed out' }
      });

      expect(await orchestrator.submit(ID, BY)).toEqual({
        outcome: 'UNDO_PENDING',
        step: 'DID',
        reason: 'registry timed out'
      });
    });

    it('reports the undo as outstanding when it throws', async () => {
      const { orchestrator } = build({ agent: null, undone: new Error('connection reset') });

      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'UNDO_PENDING', reason: 'connection reset' });
    });

    it('does not undo when the register fails in a way it cannot read, because the activation may have landed', async () => {
      const { orchestrator, listing } = build({
        activate: async () => {
          throw new Error('connection lost');
        }
      });

      await expect(orchestrator.submit(ID, BY)).rejects.toThrow('connection lost');
      expect(listing.undo).not.toHaveBeenCalled();
    });
  });

  describe('putting the listing back', () => {
    it.each([
      [
        'the register refuses',
        {
          activate: async (): Promise<unknown> =>
            Promise.reject(new DesignationError(DesignationErrorCode.WRONG_STATE, 'moved on'))
        }
      ],
      ['the DID has moved', { agent: null }]
    ])('leaves it alone when %s but another run has activated the designation', async (_name, setup) => {
      const { orchestrator, designations, listing } = build(setup);
      designations.get
        .mockResolvedValueOnce({ id: ID, status: 'PENDING' })
        .mockResolvedValueOnce({ id: ID, status: 'ACTIVE' });

      expect(await orchestrator.submit(ID, BY)).toMatchObject({
        outcome: 'ALREADY_ACTIVE',
        designation: { status: 'ACTIVE' }
      });
      expect(listing.undo).not.toHaveBeenCalled();
      expect(designations.recordActivationRefusal).not.toHaveBeenCalled();
    });

    it('still undoes when the refusal cannot be recorded, then reports that failure', async () => {
      const { orchestrator, designations, listing } = build({ agent: null });
      designations.recordActivationRefusal.mockRejectedValueOnce(new Error('audit write failed'));

      await expect(orchestrator.submit(ID, BY)).rejects.toThrow('audit write failed');
      expect(listing.undo).toHaveBeenCalledWith(ID, BY);
    });
  });

  describe('a submission by the retry job (Dev, #237)', () => {
    const VIA = 'ACTIVATION_RETRY_JOB';

    it('marks the activation it records, made in the name of the submitter', async () => {
      const { orchestrator, designations } = build();

      await orchestrator.submit(ID, BY, VIA);

      expect(designations.activate).toHaveBeenCalledWith(ID, expect.objectContaining({ submittedVia: VIA }), BY);
    });

    it('marks the retry it records', async () => {
      const { orchestrator, designations } = build({ listed: [{ result: 'RETRY', reason: 'timeout' }] });

      await orchestrator.submit(ID, BY, VIA);

      expect(designations.recordActivationRetry).toHaveBeenCalledWith(
        ID,
        BY,
        expect.objectContaining({ step: 'LISTING', submittedVia: VIA })
      );
    });

    it('marks the refusal it records, also when the listing is put back', async () => {
      const refused = build({ listed: [{ result: 'REFUSED', code: 'E19', reason: 'no' }] });
      await refused.orchestrator.submit(ID, BY, VIA);
      expect(refused.designations.recordActivationRefusal).toHaveBeenCalledWith(ID, BY, expect.any(Array), VIA);

      const moved = build({ agent: { orgDid: 'did:ethr:0xswitched', ledgerId: LEDGER } });
      await moved.orchestrator.submit(ID, BY, VIA);
      expect(moved.designations.recordActivationRefusal).toHaveBeenCalledWith(ID, BY, expect.any(Array), VIA);
    });

    it('marks nothing on a submission a person made', async () => {
      const { orchestrator, designations } = build({ listed: [{ result: 'RETRY', reason: 'timeout' }] });

      await orchestrator.submit(ID, BY);

      expect(designations.recordActivationRetry.mock.calls[0][2]).not.toHaveProperty('submittedVia');
    });
  });

  describe('submitting twice', () => {
    it('does nothing and asks to retry while another instance is activating the designation', async () => {
      const { orchestrator, calls } = build({ locked: true });

      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'RETRY', step: 'ACTIVATION' });
      expect(calls).toEqual([]);
    });

    it('shares one run between two submits of the same designation made together', async () => {
      const { orchestrator, listing } = build();

      const [first, second] = await Promise.all([orchestrator.submit(ID, BY), orchestrator.submit(ID, BY)]);

      expect(second).toBe(first);
      expect(listing.list).toHaveBeenCalledTimes(1);
    });

    it('runs again once the earlier one has finished', async () => {
      const { orchestrator, checks } = build();

      await orchestrator.submit(ID, BY);
      await orchestrator.submit(ID, BY);

      expect(checks.evaluate).toHaveBeenCalledTimes(2);
    });

    it('does not make a failed run block the next one', async () => {
      const { orchestrator, checks } = build();
      checks.evaluate.mockRejectedValueOnce(new Error('db down'));

      await expect(orchestrator.submit(ID, BY)).rejects.toThrow('db down');
      expect(await orchestrator.submit(ID, BY)).toMatchObject({ outcome: 'ACTIVATED' });
    });
  });
});
