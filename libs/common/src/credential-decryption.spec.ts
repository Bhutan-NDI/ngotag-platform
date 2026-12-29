import * as CryptoJS from 'crypto-js';
import { BadRequestException } from '@nestjs/common';
import { CommonService } from './common.service';
import { decryptClientCredential, encryptClientCredential } from './cast.helper';

const encryptWith = (value: unknown, key: string): string =>
  CryptoJS.AES.encrypt(JSON.stringify(value), key).toString();

describe('reading encrypted values with two keys', () => {
  const service = new CommonService(null);
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.CRYPTO_PRIVATE_KEY = 'first-key';
    delete process.env.CRYPTO_PRIVATE_KEY_SECONDARY;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('reads its own values with one key, as before', async () => {
    expect(service.decryptPassword(service.dataEncryption('secret'))).toBe('secret');
    await expect(encryptClientCredential('secret').then(decryptClientCredential)).resolves.toBe('secret');
  });

  it.each([
    ['CRYPTO_PRIVATE_KEY', 'first-key'],
    ['CRYPTO_PRIVATE_KEY_SECONDARY', 'second-key']
  ])('reads a value written with %s when both are set', async (_name, key) => {
    process.env.CRYPTO_PRIVATE_KEY_SECONDARY = 'second-key';
    const encrypted = encryptWith('secret', key);

    expect(service.decryptPassword(encrypted)).toBe('secret');
    await expect(decryptClientCredential(encrypted)).resolves.toBe('secret');
  });

  it('writes with CRYPTO_PRIVATE_KEY only', async () => {
    process.env.CRYPTO_PRIVATE_KEY_SECONDARY = 'second-key';
    const written = [service.dataEncryption('secret'), await encryptClientCredential('secret')];

    delete process.env.CRYPTO_PRIVATE_KEY_SECONDARY;
    expect(written.map((value) => service.decryptPassword(value))).toEqual(['secret', 'secret']);
  });

  it('fails for every value written with an unknown key and never returns the input or random text', async () => {
    process.env.CRYPTO_PRIVATE_KEY_SECONDARY = 'second-key';

    for (let i = 0; 300 > i; i++) {
      const encrypted = encryptWith(`secret-${i}`, 'unknown-key');
      await expect(decryptClientCredential(encrypted)).rejects.toThrow('cannot be decrypted');
    }
    expect(() => service.decryptPassword(encryptWith('secret', 'unknown-key'))).toThrow(BadRequestException);
  });

  it('still returns an old plain-text credential as it is', async () => {
    await expect(decryptClientCredential('plain-webhook-secret')).resolves.toBe('plain-webhook-secret');
  });

  it.each([undefined, null, ''])('fails when the credential is %p', async (value) => {
    await expect(decryptClientCredential(value)).rejects.toThrow('no value to decrypt');
  });

  it('still accepts a password that a client encrypted as a JSON number', () => {
    expect(service.decryptPassword(encryptWith(123456, 'first-key'))).toBe(123456);
  });

  it.each([undefined, null, '', 'not encrypted'])('rejects %p as a password', (value) => {
    expect(() => service.decryptPassword(value)).toThrow(BadRequestException);
  });
});
