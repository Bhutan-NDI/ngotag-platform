/**
 * The platform key K that turns a citizenship ID (CID) into an identity anchor.
 *
 * ADR-001 Decision 2: K lives in a KMS/HSM, never in the database or in application configuration.
 * Anyone holding both K and the user table can reverse every anchor (an 11-digit CID is trivial to
 * brute-force), so this interface deliberately exposes only "compute a MAC with key version V" and
 * never the key material itself.
 *
 * Implementations:
 * - KMS-backed (production): pending "Part 2 — DevSecOps: Set up the platform key for the identity anchor".
 * - InMemoryIdentityAnchorKeyProvider: tests and local development only; refuses to start in production.
 */
export const IDENTITY_ANCHOR_KEY_PROVIDER = Symbol('IDENTITY_ANCHOR_KEY_PROVIDER');

export interface IdentityAnchorKeyProvider {
  /** The key version new anchors are computed with. */
  currentKeyVersion(): string;

  /**
   * Every key version whose anchors may still be stored, current version included.
   * Uniqueness is checked against all of them, so that a key rotation cannot let one citizen
   * hold a second account under the new key while their old anchor is still on record.
   */
  activeKeyVersions(): string[];

  /** HMAC-SHA256 of `message` under the given key version. */
  mac(keyVersion: string, message: Buffer): Promise<Buffer>;
}
