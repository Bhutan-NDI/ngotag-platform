import { createHmac } from 'crypto';
import { IdentityAnchorKeyProvider } from './identity-anchor-key.provider';

/**
 * TEST / LOCAL DEVELOPMENT ONLY. Holds key material in process memory, which ADR-001 Decision 2
 * forbids outside tests. The constructor refuses to run when NODE_ENV is "production".
 */
export class InMemoryIdentityAnchorKeyProvider implements IdentityAnchorKeyProvider {
  private readonly keys: Map<string, Buffer>;

  constructor(
    keys: Record<string, Buffer>,
    private readonly current: string
  ) {
    if ('production' === process.env.NODE_ENV) {
      throw new Error('InMemoryIdentityAnchorKeyProvider must not be used in production');
    }
    if (!keys[current]) {
      throw new Error('The current key version has no key');
    }
    this.keys = new Map(Object.entries(keys));
  }

  currentKeyVersion(): string {
    return this.current;
  }

  activeKeyVersions(): string[] {
    return [...this.keys.keys()];
  }

  async mac(keyVersion: string, message: Buffer): Promise<Buffer> {
    const key = this.keys.get(keyVersion);
    if (!key) {
      throw new Error('Unknown identity anchor key version');
    }
    return createHmac('sha256', key).update(message).digest();
  }
}
