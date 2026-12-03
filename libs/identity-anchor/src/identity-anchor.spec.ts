import { createHmac } from 'crypto';
import {
  IdentityAnchorKeyUnavailableError,
  InvalidCitizenshipIdError,
  computeIdentityAnchors,
  normaliseCitizenshipId
} from './identity-anchor';
import { IdentityAnchorKeyProvider } from './identity-anchor-key.provider';
import { InMemoryIdentityAnchorKeyProvider } from './in-memory-key.provider';

const CID = '11512345678';
const K1 = Buffer.alloc(32, 1);
const K2 = Buffer.alloc(32, 2);
const hmacHex = (key: Buffer, cid: string): string => createHmac('sha256', key).update(cid).digest('hex');

describe('computeIdentityAnchors', () => {
  const provider = new InMemoryIdentityAnchorKeyProvider({ v1: K1 }, 'v1');

  it('computes HMAC-SHA256(K, CID) as 64 lowercase hex characters, tagged with the key version', async () => {
    const { current } = await computeIdentityAnchors(provider, CID);

    expect(current).toEqual({ anchor: hmacHex(K1, CID), keyVersion: 'v1' });
    expect(current.anchor).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for one citizen and different for another', async () => {
    const a = await computeIdentityAnchors(provider, CID);
    const b = await computeIdentityAnchors(provider, ` ${CID} `);
    const c = await computeIdentityAnchors(provider, '11512345679');

    expect(b.current.anchor).toBe(a.current.anchor);
    expect(c.current.anchor).not.toBe(a.current.anchor);
  });

  it('returns an anchor for every active key version, current first, so rotation keeps uniqueness', async () => {
    const rotating = new InMemoryIdentityAnchorKeyProvider({ v1: K1, v2: K2 }, 'v2');

    const { current, all } = await computeIdentityAnchors(rotating, CID);

    expect(current).toEqual({ anchor: hmacHex(K2, CID), keyVersion: 'v2' });
    expect(all).toEqual([
      { anchor: hmacHex(K2, CID), keyVersion: 'v2' },
      { anchor: hmacHex(K1, CID), keyVersion: 'v1' }
    ]);
  });

  it.each([['1151234567'], ['115123456789'], ['1151234567a'], [''], [undefined], [null], [{}]])(
    'refuses an invalid citizenship ID (%p) without echoing it',
    async (bad) => {
      const error = await computeIdentityAnchors(provider, bad).catch((e) => e);

      expect(error).toBeInstanceOf(InvalidCitizenshipIdError);
      if ('string' === typeof bad && bad) {
        expect(error.message).not.toContain(bad);
      }
    }
  );

  it('accepts a numeric CID', () => {
    expect(normaliseCitizenshipId(11512345678)).toBe(CID);
  });

  it('hides a key-provider failure behind a fixed message, even when the cause echoes the CID', async () => {
    const leaky: IdentityAnchorKeyProvider = {
      currentKeyVersion: () => 'v1',
      activeKeyVersions: () => ['v1'],
      mac: async (_v, message) => {
        throw new Error(`KMS rejected GenerateMac for ${message.toString()}`);
      }
    };

    const error = await computeIdentityAnchors(leaky, CID).catch((e) => e);

    expect(error).toBeInstanceOf(IdentityAnchorKeyUnavailableError);
    expect(JSON.stringify({ message: error.message, stack: error.stack, cause: error.cause })).not.toContain(CID);
  });
});

describe('InMemoryIdentityAnchorKeyProvider', () => {
  const original = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = original;
  });

  it('refuses to start in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => new InMemoryIdentityAnchorKeyProvider({ v1: K1 }, 'v1')).toThrow(/must not be used in production/);
  });

  it('refuses a current version with no key', () => {
    expect(() => new InMemoryIdentityAnchorKeyProvider({ v1: K1 }, 'v2')).toThrow();
  });
});
