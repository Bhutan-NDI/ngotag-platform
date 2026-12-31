import * as CryptoJS from 'crypto-js';

// CryptoJS passphrase output is base64 that starts with "Salted__"
export const CIPHERTEXT_PREFIX = 'U2FsdGVkX1';

const decryptionKeys = (): string[] =>
  [process.env.CRYPTO_PRIVATE_KEY, process.env.CRYPTO_PRIVATE_KEY_SECONDARY].filter(Boolean);

const parseWithKey = (ciphertext: string, key: string): unknown => {
  try {
    return JSON.parse(CryptoJS.AES.decrypt(ciphertext, key).toString(CryptoJS.enc.Utf8));
  } catch (error) {
    return undefined;
  }
};

export const isCiphertext = (value: string): boolean =>
  'string' === typeof value && value.startsWith(CIPHERTEXT_PREFIX);

/**
 * Decrypts a JSON-encoded string with CRYPTO_PRIVATE_KEY, then with the optional CRYPTO_PRIVATE_KEY_SECONDARY.
 * This cipher does not detect a wrong key, which can give an empty or random result, so only a JSON string counts.
 * Returns undefined when no key fits.
 */
export const decryptJsonString = (ciphertext: string): string | undefined => {
  for (const key of decryptionKeys()) {
    const value = parseWithKey(ciphertext, key);
    if ('string' === typeof value) {
      return value;
    }
  }
  return undefined;
};
