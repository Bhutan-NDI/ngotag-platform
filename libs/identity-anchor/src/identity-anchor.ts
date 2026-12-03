import { IdentityAnchorKeyProvider } from './identity-anchor-key.provider';

/**
 * Computing identity anchors: anchor = HMAC-SHA256(K, CID), hex-encoded (ADR-001 Decisions 2 and 3).
 *
 * Rules this module keeps (ADR-001 Decision 6):
 * - The CID exists only in memory for the duration of the call. It is never logged, never put in an
 *   error message, and never returned.
 * - Errors thrown from here carry a fixed message, never the input or the underlying cause's text,
 *   because callers routinely log error messages.
 */

/** Bhutanese citizenship IDs are 11 digits. */
const CID_PATTERN = /^\d{11}$/;

export class InvalidCitizenshipIdError extends Error {
  constructor() {
    super('The identity proof did not contain a valid citizenship ID');
    this.name = 'InvalidCitizenshipIdError';
  }
}

export class IdentityAnchorKeyUnavailableError extends Error {
  constructor() {
    // Deliberately drops the cause: a KMS/SDK error can echo the request it failed on.
    super('The identity anchor key is unavailable');
    this.name = 'IdentityAnchorKeyUnavailableError';
  }
}

export interface IdentityAnchor {
  anchor: string;
  keyVersion: string;
}

export interface ComputedIdentityAnchors {
  /** The anchor to store, under the current key version. */
  current: IdentityAnchor;
  /** The anchors for every active key version (current included), for the uniqueness check. */
  all: IdentityAnchor[];
}

export function normaliseCitizenshipId(rawCid: unknown): string {
  const cid = 'string' === typeof rawCid ? rawCid.trim() : 'number' === typeof rawCid ? String(rawCid) : '';
  if (!CID_PATTERN.test(cid)) {
    throw new InvalidCitizenshipIdError();
  }
  return cid;
}

export async function computeIdentityAnchors(
  keyProvider: IdentityAnchorKeyProvider,
  rawCid: unknown
): Promise<ComputedIdentityAnchors> {
  const message = Buffer.from(normaliseCitizenshipId(rawCid), 'utf8');
  try {
    const currentVersion = keyProvider.currentKeyVersion();
    const versions = [currentVersion, ...keyProvider.activeKeyVersions().filter((v) => v !== currentVersion)];
    const all: IdentityAnchor[] = [];
    for (const keyVersion of versions) {
      const mac = await keyProvider.mac(keyVersion, message);
      all.push({ anchor: mac.toString('hex'), keyVersion });
    }
    return { current: all[0], all };
  } catch {
    throw new IdentityAnchorKeyUnavailableError();
  } finally {
    message.fill(0);
  }
}
