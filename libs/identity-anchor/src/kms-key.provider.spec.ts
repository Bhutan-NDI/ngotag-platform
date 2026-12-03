import { GenerateMacCommand } from '@aws-sdk/client-kms';
import { createHmac } from 'crypto';
import { IdentityAnchorKeyUnavailableError, computeIdentityAnchors } from './identity-anchor';
import {
  IdentityAnchorKeyConfigError,
  KmsIdentityAnchorKeyProvider,
  UnconfiguredIdentityAnchorKeyProvider,
  createIdentityAnchorKeyProvider,
  readKmsIdentityAnchorKeyConfig
} from './kms-key.provider';

const KEY_V2 = 'arn:aws:kms:ap-south-1:111122223333:key/2b0c7d3e-0000-4000-8000-000000000002';
const KEY_V1 = 'arn:aws:kms:ap-south-1:111122223333:key/1a0c7d3e-0000-4000-8000-000000000001';
const CID = '11512345678';

/** A fake KMS that computes a real HMAC with a per-key secret, so results are checkable. */
function fakeKms(): { send: jest.Mock } {
  const secrets: Record<string, Buffer> = { [KEY_V1]: Buffer.alloc(32, 1), [KEY_V2]: Buffer.alloc(32, 2) };
  return {
    send: jest.fn(async (command: GenerateMacCommand) => {
      const { KeyId, Message, MacAlgorithm } = command.input;
      return {
        KeyId,
        MacAlgorithm,
        Mac: new Uint8Array(createHmac('sha256', secrets[KeyId]).update(Message).digest())
      };
    })
  };
}

describe('readKmsIdentityAnchorKeyConfig', () => {
  it('returns null when ANCHOR_KMS_KEY_ID is not set', () => {
    expect(readKmsIdentityAnchorKeyConfig({})).toBeNull();
    expect(readKmsIdentityAnchorKeyConfig({ ANCHOR_KMS_KEY_ID: '  ' })).toBeNull();
  });

  it('reads the current key, previous keys and region', () => {
    expect(
      readKmsIdentityAnchorKeyConfig({
        ANCHOR_KMS_KEY_ID: ` ${KEY_V2} `,
        ANCHOR_KMS_PREVIOUS_KEY_IDS: ` ${KEY_V1}, ,${KEY_V2},${KEY_V1}`,
        ANCHOR_KMS_REGION: 'ap-south-1'
      })
    ).toEqual({ currentKeyId: KEY_V2, previousKeyIds: [KEY_V1], region: 'ap-south-1' });
  });

  it('accepts a bare key ID', () => {
    expect(
      readKmsIdentityAnchorKeyConfig({ ANCHOR_KMS_KEY_ID: '1a0c7d3e-0000-4000-8000-000000000001' })?.currentKeyId
    ).toBe('1a0c7d3e-0000-4000-8000-000000000001');
  });

  it.each([['alias/identity-anchor'], ['arn:aws:kms:ap-south-1:111122223333:alias/identity-anchor']])(
    'refuses an alias (%s), because the stored key version must not change meaning',
    (alias) => {
      expect(() => readKmsIdentityAnchorKeyConfig({ ANCHOR_KMS_KEY_ID: alias })).toThrow(IdentityAnchorKeyConfigError);
      expect(() =>
        readKmsIdentityAnchorKeyConfig({ ANCHOR_KMS_KEY_ID: KEY_V2, ANCHOR_KMS_PREVIOUS_KEY_IDS: alias })
      ).toThrow(IdentityAnchorKeyConfigError);
    }
  );

  it('refuses a key ID longer than the key-version column', () => {
    expect(() => readKmsIdentityAnchorKeyConfig({ ANCHOR_KMS_KEY_ID: 'k'.repeat(101) })).toThrow(
      IdentityAnchorKeyConfigError
    );
  });
});

describe('KmsIdentityAnchorKeyProvider', () => {
  it('calls GenerateMac with HMAC_SHA_256 on the requested key and returns the 32-byte MAC', async () => {
    const kms = fakeKms();
    const provider = new KmsIdentityAnchorKeyProvider({ currentKeyId: KEY_V2, previousKeyIds: [] }, kms);

    const mac = await provider.mac(KEY_V2, Buffer.from(CID));

    expect(kms.send).toHaveBeenCalledTimes(1);
    expect(kms.send.mock.calls[0][0]).toBeInstanceOf(GenerateMacCommand);
    expect(kms.send.mock.calls[0][0].input).toEqual({
      KeyId: KEY_V2,
      MacAlgorithm: 'HMAC_SHA_256',
      Message: Buffer.from(CID)
    });
    expect(mac).toEqual(createHmac('sha256', Buffer.alloc(32, 2)).update(CID).digest());
  });

  it('lists the current key first, then the previous keys', () => {
    const provider = new KmsIdentityAnchorKeyProvider({ currentKeyId: KEY_V2, previousKeyIds: [KEY_V1] }, fakeKms());

    expect(provider.currentKeyVersion()).toBe(KEY_V2);
    expect(provider.activeKeyVersions()).toEqual([KEY_V2, KEY_V1]);
  });

  it('never sends a key it was not configured with', async () => {
    const kms = fakeKms();
    const provider = new KmsIdentityAnchorKeyProvider({ currentKeyId: KEY_V2, previousKeyIds: [] }, kms);

    await expect(provider.mac(KEY_V1, Buffer.from(CID))).rejects.toThrow('Unknown identity anchor key version');
    expect(kms.send).not.toHaveBeenCalled();
  });

  it('refuses a response without a 32-byte MAC', async () => {
    const provider = new KmsIdentityAnchorKeyProvider(
      { currentKeyId: KEY_V2, previousKeyIds: [] },
      { send: jest.fn(async () => ({ Mac: new Uint8Array(16) })) }
    );

    await expect(provider.mac(KEY_V2, Buffer.from(CID))).rejects.toThrow('KMS returned no HMAC-SHA256 value');
  });

  it('computes anchors under every active key, through computeIdentityAnchors', async () => {
    const provider = new KmsIdentityAnchorKeyProvider({ currentKeyId: KEY_V2, previousKeyIds: [KEY_V1] }, fakeKms());

    const { current, all } = await computeIdentityAnchors(provider, CID);

    expect(current).toEqual({
      anchor: createHmac('sha256', Buffer.alloc(32, 2)).update(CID).digest('hex'),
      keyVersion: KEY_V2
    });
    expect(all.map((a) => a.keyVersion)).toEqual([KEY_V2, KEY_V1]);
  });

  it('hides a KMS failure (which may echo the request) behind the fixed "key unavailable" error', async () => {
    const provider = new KmsIdentityAnchorKeyProvider(
      { currentKeyId: KEY_V2, previousKeyIds: [] },
      {
        send: jest.fn(async (command: GenerateMacCommand) => {
          throw Object.assign(
            new Error(`AccessDeniedException for message ${Buffer.from(command.input.Message).toString()}`),
            {
              name: 'AccessDeniedException'
            }
          );
        })
      }
    );

    const error = await computeIdentityAnchors(provider, CID).catch((e) => e);

    expect(error).toBeInstanceOf(IdentityAnchorKeyUnavailableError);
    expect(`${error.message}\n${error.stack}`).not.toContain(CID);
  });
});

describe('createIdentityAnchorKeyProvider', () => {
  it('fails closed when no key is configured: the service starts, confirmation is unavailable', async () => {
    const logger = { warn: jest.fn() };

    const provider = createIdentityAnchorKeyProvider({}, logger);

    expect(provider).toBeInstanceOf(UnconfiguredIdentityAnchorKeyProvider);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ANCHOR_KMS_KEY_ID is not set'));
    await expect(computeIdentityAnchors(provider, CID)).rejects.toBeInstanceOf(IdentityAnchorKeyUnavailableError);
  });

  it('builds a KMS provider when the key is configured', () => {
    const provider = createIdentityAnchorKeyProvider({ ANCHOR_KMS_KEY_ID: KEY_V2, ANCHOR_KMS_REGION: 'ap-south-1' });

    expect(provider).toBeInstanceOf(KmsIdentityAnchorKeyProvider);
    expect(provider.currentKeyVersion()).toBe(KEY_V2);
  });

  it('refuses to start with an alias configured', () => {
    expect(() => createIdentityAnchorKeyProvider({ ANCHOR_KMS_KEY_ID: 'alias/identity-anchor' })).toThrow(
      IdentityAnchorKeyConfigError
    );
  });
});
