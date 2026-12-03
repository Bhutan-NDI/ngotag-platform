/**
 * Flow 1 Part 2 — "Build the identity anchor and Confirm your identity".
 *
 * Covers the task's DONE WHEN:
 * - an account confirms its identity once; the anchor and verified name are stored
 * - a second account for the same citizen is refused (also across a key rotation, and in a race)
 * - an automated check that the CID and the anchor appear in no log, error or response
 *
 * Constructed directly (not via Nest's TestingModule), with an in-memory stand-in for the user table
 * that enforces the same unique index as the migration.
 */
import { HttpException, Logger } from '@nestjs/common';
import { createHmac } from 'crypto';
import { IdentityAnchorKeyProvider, InMemoryIdentityAnchorKeyProvider } from '@credebl/identity-anchor';
import {
  IDENTITY_ALREADY_ANCHORED_EVENT,
  IdentityAnchorErrorCode,
  IdentityAnchorResult,
  IdentityAnchoringService
} from '../identity-anchoring.service';

const CID_A = '11512345678';
const CID_B = '10987654321';
const NAME = 'Karma Wangmo';
const K1 = Buffer.alloc(32, 7);
const K2 = Buffer.alloc(32, 9);
const anchorOf = (key: Buffer, cid: string): string => createHmac('sha256', key).update(cid).digest('hex');

interface AnchorValue {
  anchor: string;
  keyVersion: string;
}

interface Row {
  id: string;
  identityAnchor: string | null;
  identityAnchorKeyVersion: string | null;
  verifiedName: string | null;
}

class FakeUserTable {
  rows = new Map<string, Row>();
  raceOnNextSet = false;

  add(id: string, anchored?: { anchor: string; keyVersion: string }): void {
    this.rows.set(id, {
      id,
      identityAnchor: anchored?.anchor ?? null,
      identityAnchorKeyVersion: anchored?.keyVersion ?? null,
      verifiedName: anchored ? 'Someone' : null
    });
  }

  /**
   * Mirrors UserRepository.anchorIdentity: the check and the insert happen in one step (the real one runs in
   * a transaction behind an advisory lock), so nothing can interleave between them.
   */
  repository = {
    anchorIdentity: jest.fn(
      async (userId: string, candidates: AnchorValue[], current: AnchorValue, verifiedName: string) => {
        if (this.raceOnNextSet) {
          // Another account confirmed the same citizen just before this one.
          this.raceOnNextSet = false;
          this.add('race-winner', current);
        }
        const row = this.rows.get(userId);
        if (!row) {
          return { outcome: 'ACCOUNT_NOT_FOUND' as const };
        }
        const holds = (r: Row): AnchorValue | undefined =>
          candidates.find((c) => r.identityAnchor === c.anchor && r.identityAnchorKeyVersion === c.keyVersion);
        const others = [...this.rows.values()].filter((r) => r.id !== userId && holds(r)).map((r) => r.id);
        if (others.length) {
          return { outcome: 'IN_USE' as const, holderIds: others };
        }
        if (holds(row)) {
          return { outcome: 'ALREADY_ANCHORED' as const, keyVersion: row.identityAnchorKeyVersion };
        }
        if (row.identityAnchor) {
          return { outcome: 'ANCHORED_TO_ANOTHER' as const, keyVersion: row.identityAnchorKeyVersion };
        }
        Object.assign(row, {
          identityAnchor: current.anchor,
          identityAnchorKeyVersion: current.keyVersion,
          verifiedName
        });
        return { outcome: 'ANCHORED' as const };
      }
    ),
    moveIdentityAnchorToKey: jest.fn(async (id: string, from: AnchorValue, to: AnchorValue) => {
      const row = this.rows.get(id);
      if (!row || row.identityAnchor !== from.anchor || row.identityAnchorKeyVersion !== from.keyVersion) {
        return false; // the conditional update finds nothing: changed concurrently
      }
      Object.assign(row, { identityAnchor: to.anchor, identityAnchorKeyVersion: to.keyVersion });
      return true;
    })
  };
}

/** Everything that could leave the process: log lines, console/stdout output, errors and responses. */
class Observed {
  text: string[] = [];

  record(value: unknown): void {
    if (value instanceof HttpException) {
      this.text.push(value.message, JSON.stringify(value.getResponse()), value.stack ?? '');
    } else if (value instanceof Error) {
      this.text.push(value.message, value.stack ?? '');
    } else {
      this.text.push('string' === typeof value ? value : JSON.stringify(value));
    }
  }
}

interface Harness {
  table: FakeUserTable;
  observed: Observed;
  confirm: (
    userId: string,
    attributes: { cid: unknown; name: unknown }
  ) => Promise<IdentityAnchorResult | HttpException>;
}

function setUp(provider: IdentityAnchorKeyProvider = new InMemoryIdentityAnchorKeyProvider({ v1: K1 }, 'v1')): Harness {
  const table = new FakeUserTable();
  const observed = new Observed();
  const capture = (...args: unknown[]): void => args.forEach((a) => observed.record(a));
  const logger = {
    log: jest.fn(capture),
    warn: jest.fn(capture),
    error: jest.fn(capture),
    debug: jest.fn(capture),
    verbose: jest.fn(capture)
  };
  const service = new IdentityAnchoringService(provider, table.repository as never, logger as unknown as Logger);

  const confirm = async (
    userId: string,
    attributes: { cid: unknown; name: unknown }
  ): Promise<IdentityAnchorResult | HttpException> => {
    try {
      const result = await service.anchorVerifiedIdentity(userId, attributes);
      observed.record(result);
      return result;
    } catch (error) {
      observed.record(error);
      return error;
    }
  };
  return { table, observed, confirm };
}

const codeOf = (outcome: unknown): string | undefined =>
  outcome instanceof HttpException ? (outcome.getResponse() as { code: string }).code : undefined;

describe('IdentityAnchoringService', () => {
  it('confirms an account once, storing the anchor, key version and verified name', async () => {
    const { table, confirm } = setUp();
    table.add('user-1');

    const result = await confirm('user-1', { cid: CID_A, name: `  ${NAME} ` });

    expect(result).toEqual({ status: 'CONFIRMED', verifiedName: NAME });
    expect(table.rows.get('user-1')).toEqual({
      id: 'user-1',
      identityAnchor: anchorOf(K1, CID_A),
      identityAnchorKeyVersion: 'v1',
      verifiedName: NAME
    });
  });

  it('is idempotent when the same citizen confirms the same account again', async () => {
    const { table, confirm } = setUp();
    table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });

    expect(await confirm('user-1', { cid: CID_A, name: NAME })).toEqual({ status: 'ALREADY_CONFIRMED' });
    expect(table.rows.get('user-1')).toMatchObject({ identityAnchor: anchorOf(K1, CID_A), verifiedName: 'Someone' });
    expect(table.repository.moveIdentityAnchorToKey).not.toHaveBeenCalled();
  });

  describe('a rescan after a key rotation (ADR-001 Locked in)', () => {
    const rotated = (): InMemoryIdentityAnchorKeyProvider =>
      new InMemoryIdentityAnchorKeyProvider({ v1: K1, v2: K2 }, 'v2');

    it('moves the anchor to the current key, keeping the verified name', async () => {
      const { table, confirm } = setUp(rotated());
      table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });

      expect(await confirm('user-1', { cid: CID_A, name: NAME })).toEqual({ status: 'ALREADY_CONFIRMED' });
      expect(table.repository.moveIdentityAnchorToKey).toHaveBeenCalledWith(
        'user-1',
        { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' },
        { anchor: anchorOf(K2, CID_A), keyVersion: 'v2' }
      );
      expect(table.rows.get('user-1')).toMatchObject({
        identityAnchor: anchorOf(K2, CID_A),
        identityAnchorKeyVersion: 'v2',
        verifiedName: 'Someone'
      });
    });

    it('so that, once every account has moved, the previous key holds no anchors and can be retired', async () => {
      const { table, confirm } = setUp(rotated());
      table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });
      table.add('user-2', { anchor: anchorOf(K1, CID_B), keyVersion: 'v1' });

      await confirm('user-1', { cid: CID_A, name: NAME });
      await confirm('user-2', { cid: CID_B, name: NAME });

      expect([...table.rows.values()].filter((r) => 'v1' === r.identityAnchorKeyVersion)).toHaveLength(0);
    });

    it('does not overwrite an anchor that changed concurrently', async () => {
      const { table, confirm } = setUp(rotated());
      table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });
      table.repository.anchorIdentity.mockImplementationOnce(async () => {
        // Seen under v1, then moved by a parallel request before this one moves it.
        Object.assign(table.rows.get('user-1'), {
          identityAnchor: anchorOf(K2, CID_A),
          identityAnchorKeyVersion: 'v2'
        });
        return { outcome: 'ALREADY_ANCHORED' as const, keyVersion: 'v1' };
      });

      expect(await confirm('user-1', { cid: CID_A, name: NAME })).toEqual({ status: 'ALREADY_CONFIRMED' });
      expect(table.rows.get('user-1')?.identityAnchor).toBe(anchorOf(K2, CID_A));
    });

    it('still confirms the person if the move fails, and logs neither anchor', async () => {
      const { table, observed, confirm } = setUp(rotated());
      table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });
      table.repository.moveIdentityAnchorToKey.mockRejectedValueOnce(
        Object.assign(new Error(`update failed for ${anchorOf(K2, CID_A)}`), { code: 'P1001' })
      );

      expect(await confirm('user-1', { cid: CID_A, name: NAME })).toEqual({ status: 'ALREADY_CONFIRMED' });
      const text = observed.text.join('\n');
      expect(text).toContain('P1001');
      expect(text).not.toContain(anchorOf(K1, CID_A));
      expect(text).not.toContain(anchorOf(K2, CID_A));
    });
  });

  it('refuses a second account for the same citizen', async () => {
    const { table, confirm } = setUp();
    table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });
    table.add('user-2');

    const outcome = await confirm('user-2', { cid: CID_A, name: NAME });

    expect(outcome).toBeInstanceOf(HttpException);
    expect((outcome as HttpException).getStatus()).toBe(409);
    expect(codeOf(outcome)).toBe(IdentityAnchorErrorCode.IDENTITY_IN_USE);
    expect(table.rows.get('user-2')?.identityAnchor).toBeNull();
  });

  it('logs the refusal to the security log with both account IDs, and tells the person neither (FLOW-ONB-02 §10)', async () => {
    const { table, observed, confirm } = setUp();
    table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });
    table.add('user-2');

    const outcome = await confirm('user-2', { cid: CID_A, name: NAME });

    const securityLine = observed.text.find((line) => line.includes(IDENTITY_ALREADY_ANCHORED_EVENT));
    expect(securityLine).toContain('account user-2');
    expect(securityLine).toContain('account user-1');
    expect(JSON.stringify((outcome as HttpException).getResponse())).not.toContain('user-1');
  });

  it('refuses a second account for the same citizen after a key rotation (old anchor still on record)', async () => {
    const { table, confirm } = setUp(new InMemoryIdentityAnchorKeyProvider({ v1: K1, v2: K2 }, 'v2'));
    table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });
    table.add('user-2');

    const outcome = await confirm('user-2', { cid: CID_A, name: NAME });

    expect(codeOf(outcome)).toBe(IdentityAnchorErrorCode.IDENTITY_IN_USE);
  });

  it('refuses when another account confirmed the same citizen just before (one transaction decides)', async () => {
    const { table, observed, confirm } = setUp();
    table.add('user-2');
    table.raceOnNextSet = true;

    expect(codeOf(await confirm('user-2', { cid: CID_A, name: NAME }))).toBe(IdentityAnchorErrorCode.IDENTITY_IN_USE);
    expect(observed.text.find((line) => line.includes(IDENTITY_ALREADY_ANCHORED_EVENT))).toContain(
      'account race-winner'
    );
  });

  it('refuses to re-point an account already confirmed to a different citizen', async () => {
    const { table, confirm } = setUp();
    table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });

    const outcome = await confirm('user-1', { cid: CID_B, name: NAME });

    expect(codeOf(outcome)).toBe(IdentityAnchorErrorCode.ACCOUNT_ALREADY_CONFIRMED);
    expect(table.rows.get('user-1')?.identityAnchor).toBe(anchorOf(K1, CID_A));
  });

  it('two confirmations of the same account and citizen at once both succeed (no "different identity")', async () => {
    const { table, confirm } = setUp();
    table.add('user-1');

    const results = await Promise.all([
      confirm('user-1', { cid: CID_A, name: NAME }),
      confirm('user-1', { cid: CID_A, name: NAME })
    ]);

    expect(results).toEqual(
      expect.arrayContaining([{ status: 'CONFIRMED', verifiedName: NAME }, { status: 'ALREADY_CONFIRMED' }])
    );
    expect(table.rows.get('user-1')?.identityAnchor).toBe(anchorOf(K1, CID_A));
  });

  it('an account anchored under a retired key is asked to reconfirm, never told "a different identity"', async () => {
    const { table, confirm } = setUp(new InMemoryIdentityAnchorKeyProvider({ v2: K2 }, 'v2'));
    table.add('user-1', { anchor: anchorOf(K1, CID_A), keyVersion: 'v1' });

    const outcome = await confirm('user-1', { cid: CID_A, name: NAME });

    expect(codeOf(outcome)).toBe(IdentityAnchorErrorCode.RECONFIRMATION_REQUIRED);
    expect((outcome as HttpException).getStatus()).toBe(409);
    expect(table.rows.get('user-1')?.identityAnchor).toBe(anchorOf(K1, CID_A));
  });

  it('reports a missing account', async () => {
    const { confirm } = setUp();
    expect(codeOf(await confirm('no-such-user', { cid: CID_A, name: NAME }))).toBe(
      IdentityAnchorErrorCode.ACCOUNT_NOT_FOUND
    );
  });

  it.each([
    ['a malformed CID', { cid: '1234', name: NAME }],
    ['a missing CID', { cid: undefined, name: NAME }],
    ['a missing name', { cid: CID_A, name: '' }],
    ['a non-string name', { cid: CID_A, name: 42 }]
  ])('refuses %s as an invalid proof', async (_label, attributes) => {
    const { table, confirm } = setUp();
    table.add('user-1');

    const outcome = await confirm('user-1', attributes);

    expect((outcome as HttpException).getStatus()).toBe(400);
    expect(codeOf(outcome)).toBe(IdentityAnchorErrorCode.INVALID_PROOF);
    expect(table.rows.get('user-1')?.identityAnchor).toBeNull();
  });

  it('reports the key being unavailable as a temporary failure and leaves the account unchanged', async () => {
    const { table, confirm } = setUp({
      currentKeyVersion: () => 'v1',
      activeKeyVersions: () => ['v1'],
      mac: async (_v, message) => {
        throw new Error(`KMS timeout computing MAC over ${message.toString()}`);
      }
    });
    table.add('user-1');

    const outcome = await confirm('user-1', { cid: CID_A, name: NAME });

    expect((outcome as HttpException).getStatus()).toBe(503);
    expect(codeOf(outcome)).toBe(IdentityAnchorErrorCode.KEY_UNAVAILABLE);
    expect(table.rows.get('user-1')?.identityAnchor).toBeNull();
  });

  describe('the CID and the anchor appear in no log, error or response (ADR-001 Decision 6)', () => {
    let stdout: jest.SpyInstance;
    let stderr: jest.SpyInstance;
    let consoleSpies: jest.SpyInstance[];
    const written: string[] = [];

    beforeEach(() => {
      written.length = 0;
      const sink = (chunk: unknown): boolean => {
        written.push(String(chunk));
        return true;
      };
      stdout = jest.spyOn(process.stdout, 'write').mockImplementation(sink as never);
      stderr = jest.spyOn(process.stderr, 'write').mockImplementation(sink as never);
      consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation((...args) => void written.push(args.map(String).join(' ')))
      );
    });

    afterEach(() => {
      stdout.mockRestore();
      stderr.mockRestore();
      consoleSpies.forEach((s) => s.mockRestore());
    });

    it('across every outcome: confirmed, already confirmed, in use, re-point, rotation, race, invalid and key failure', async () => {
      const rotating = new InMemoryIdentityAnchorKeyProvider({ v1: K1, v2: K2 }, 'v2');
      const { table, observed, confirm } = setUp(rotating);
      table.add('fresh');
      table.add('second');
      table.add('race');
      table.add('holder-v1', { anchor: anchorOf(K1, CID_B), keyVersion: 'v1' });

      await confirm('fresh', { cid: CID_A, name: NAME }); // confirmed (v2)
      await confirm('fresh', { cid: CID_A, name: NAME }); // already confirmed
      await confirm('second', { cid: CID_A, name: NAME }); // in use
      await confirm('fresh', { cid: CID_B, name: NAME }); // in use by holder-v1, across rotation
      await confirm('holder-v1', { cid: CID_A, name: NAME }); // in use by 'fresh'
      await confirm('holder-v1', { cid: CID_B, name: NAME }); // rescan: moved from v1 to v2
      table.raceOnNextSet = true;
      await confirm('race', { cid: '11111111111', name: NAME }); // race
      await confirm('second', { cid: `${CID_A}9`, name: NAME }); // invalid CID

      const failing = setUp({
        currentKeyVersion: () => 'v1',
        activeKeyVersions: () => ['v1'],
        mac: async (_v, message) => {
          throw new Error(`KMS error for ${message.toString()}`);
        }
      });
      failing.table.add('user-x');
      await failing.confirm('user-x', { cid: CID_A, name: NAME });

      const everything = [...observed.text, ...failing.observed.text, ...written].join('\n');
      const secrets = [
        CID_A,
        CID_B,
        '11111111111',
        ...[K1, K2].flatMap((k) => [anchorOf(k, CID_A), anchorOf(k, CID_B), anchorOf(k, '11111111111')])
      ];

      expect(observed.text.length).toBeGreaterThan(0); // the check is looking at real output
      for (const secret of secrets) {
        expect(everything).not.toContain(secret);
      }
    });
  });
});
