/** An in-memory NDI Trust Registry for the database tests of the sync component and its callers. */
import {
  NewTrustRegistryEntry,
  TrustRegistryClient,
  TrustRegistryEntry,
  TrustRegistryEntryChange,
  TrustRegistryRefusedError,
  TrustRegistryUnavailableError
} from '@credebl/trust-registry';

export type Operation = 'find' | 'create' | 'update' | 'validate';

/** The registry, in memory. Failures are queued per operation; `landsThenTimesOut` writes the entry, then fails. */
export class FakeRegistry implements TrustRegistryClient {
  entries = new Map<number, TrustRegistryEntry>();
  calls: string[] = [];
  failures: Partial<Record<Operation, Error[]>> = {};
  landsThenTimesOut = false;
  /** When set, `validate` answers this for every DID instead of reading the entries. */
  validateAnswer: boolean | null = null;
  /** Runs at the start of a create or update, while the listing's row is locked. */
  onWrite: (() => Promise<void>) | null = null;
  private nextId = 100;

  async currentStatus(dids: string[]): Promise<Record<string, boolean>> {
    this.record('validate');
    return Object.fromEntries(
      dids.map((did) => [
        did,
        this.validateAnswer ?? [...this.entries.values()].some((e) => e.publicDid === did && 'CURRENT' === e.status)
      ])
    );
  }

  async allCurrent(dids: string[]): Promise<boolean> {
    return Object.values(await this.currentStatus(dids)).every(Boolean);
  }

  async hasRegistryRecord(publicDid: string): Promise<boolean> {
    return Boolean(await this.findEntry(publicDid));
  }

  async findEntry(publicDid: string): Promise<TrustRegistryEntry | null> {
    this.record('find');
    const found = [...this.entries.values()].find((entry) => entry.publicDid === publicDid);
    return found ? { ...found } : null;
  }

  async createEntry(entry: NewTrustRegistryEntry): Promise<TrustRegistryEntry> {
    await this.onWrite?.();
    if (this.landsThenTimesOut) {
      this.landsThenTimesOut = false;
      this.calls.push('create');
      this.add(entry.orgName, entry.publicDid, 'CURRENT');
      throw new TrustRegistryUnavailableError('organization: ECONNABORTED', true);
    }
    this.record('create');
    return this.add(entry.orgName, entry.publicDid, 'CURRENT');
  }

  async updateEntry(id: number, change: TrustRegistryEntryChange): Promise<TrustRegistryEntry> {
    await this.onWrite?.();
    this.record('update', `update ${id} ${JSON.stringify(change)}`);
    const entry = this.entries.get(id);
    if (!entry) {
      throw new TrustRegistryRefusedError(404, 'Organization not found');
    }
    Object.assign(entry, change);
    return { ...entry };
  }

  add(orgName: string, publicDid: string, status: 'CURRENT' | 'TERMINATED'): TrustRegistryEntry {
    const entry = { id: this.nextId++, orgName, publicDid, status };
    this.entries.set(entry.id, entry);
    return { ...entry };
  }

  entryFor(publicDid: string): TrustRegistryEntry | undefined {
    return [...this.entries.values()].find((entry) => entry.publicDid === publicDid);
  }

  writes(): string[] {
    return this.calls.filter((call) => call.startsWith('create') || call.startsWith('update'));
  }

  private record(operation: Operation, call: string = operation): void {
    this.calls.push(call);
    const failure = this.failures[operation]?.shift();
    if (failure) {
      throw failure;
    }
  }
}

export const unreachable = (): Error => new TrustRegistryUnavailableError('organization answered 503');
/** A create that went out and was answered 503: it may have landed. */
export const unanswered = (): Error => new TrustRegistryUnavailableError('organization answered 503', true);
