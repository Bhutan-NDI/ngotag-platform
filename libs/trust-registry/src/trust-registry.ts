/* eslint-disable camelcase -- client_id, access_token, expires_in… are the OAuth wire names. */
import axios from 'axios';

/**
 * NDI Trust Registry client (EW-FLOW4-SD §7.1).
 *
 * The registry is run by NDI core, one per environment (dev, qa, staging, and core for production). Both routes
 * live under its `organization` controller, below the base URL the NDI wallet uses (`…/trust-registry/`):
 *   - `GET organization/validate?publicDID=<did>&publicDID=<did>&status=CURRENT` answers
 *     `{ statusCode: 200, message, data: { "<did>": true | false } }`. This is the trust decision, read the way
 *     NDI's verifier service reads it (its TRUST_REGISTRY_SERVICE_URL is `…/trust-registry/organization`).
 *   - `GET organization?publicDid=<did>` answers 200 with `{ statusCode: 200, message, data: { total, data } }`
 *     when the registry holds a record for that DID, whatever its status, and 404 with its own
 *     `{ statusCode: 404, message }` when it doesn't. The NDI wallet uses it before it talks to an
 *     organisation. It is not a trust decision: a revoked organisation still has a record.
 *   - `POST organization` creates an entry and answers 201 with `{ statusCode: 201, message, data: <entry> }`.
 *   - `PATCH organization/:id` changes an entry's name or status and answers 200 with the entry itself, unwrapped.
 *     It ignores `CredentialMap`, so an existing entry keeps its credential entries.
 * All need a bearer token from NDI core's client-credentials login. An error answer is
 * `{ statusCode, timestamp, message }`, with no error code.
 *
 * The writes are FLOW-ORG-02 step 4a and E20 (EW-FLOW4-SD §7.2). The client sorts every failure into the spec's cases:
 *   - TrustRegistryUnavailableError (E17, retried): unreachable, a timeout, a 5xx, a 404 for the route itself (a wrong
 *     base URL), or an answer that isn't what the registry sends.
 *   - TrustRegistryDidOfAnotherOrganisationError (E18, not retried): a write refused because the DID is held as an
 *     identifier of another entry. Matched on the registry's message, which is all it sends.
 *   - TrustRegistryRefusedError (E19, not retried): any other 4xx, or a 401 or 403 that persists after the token is
 *     renewed, on any call.
 * 408 and 429 are not refusals of the request, so they count as unavailable and are retried.
 * An unavailable write also says whether it may have been applied (`writeMayHaveLanded`): a create that may have
 * landed is one whose entry a later lookup can find.
 *
 * Fails closed: if the registry cannot be reached, answers oddly, refuses, or is not configured, every call throws a
 * TrustRegistryError. Nothing is ever reported trusted on an error.
 */

export interface TrustRegistrySettings {
  /** e.g. https://qa.bhutanndi.com/trust-registry/ */
  baseUrl: string;
  /** NDI core's token endpoint (client-credentials). */
  authUrl: string;
  clientId: string;
  clientSecret: string;
  /** Per request. The flow specs give 10 s for every Trust Registry call. */
  timeoutMs: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;

/** Reads the settings for this environment, or null when any required one is missing. */
export function trustRegistrySettings(env: NodeJS.ProcessEnv = process.env): TrustRegistrySettings | null {
  const baseUrl = env.TRUST_REGISTRY_URL?.trim();
  const authUrl = env.TRUST_REGISTRY_AUTH_URL?.trim();
  const clientId = env.TRUST_REGISTRY_CLIENT_ID?.trim();
  const clientSecret = env.TRUST_REGISTRY_CLIENT_SECRET?.trim();
  if (!baseUrl || !authUrl || !clientId || !clientSecret) {
    return null;
  }
  const timeout = Number(env.TRUST_REGISTRY_TIMEOUT_MS);
  return {
    baseUrl: baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`,
    authUrl,
    clientId,
    clientSecret,
    timeoutMs: Number.isInteger(timeout) && 0 < timeout ? timeout : DEFAULT_TIMEOUT_MS
  };
}

/** Only a code or name, never a message: axios errors can carry the request, including the secret. */
function errorName(error: unknown): string {
  const e = error as { code?: unknown; name?: unknown };
  return String(e?.code ?? e?.name ?? 'unknown error');
}

/**
 * A refused connection or a failed DNS lookup: a request that meets one was never sent. Every other network error may
 * have come after the request went out, so it counts as sent (Dev, docs #33).
 */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

const wasSent = (error: unknown): boolean => !NEVER_SENT.has(String((error as { code?: unknown })?.code));

/** Every failure of a Trust Registry call. */
export class TrustRegistryError extends Error {}

/** E17: the registry could not be reached or answered oddly. Retried. */
export class TrustRegistryUnavailableError extends TrustRegistryError {
  constructor(
    reason: string,
    /**
     * Set only by a write that went out and may have been applied, though no readable answer said so: a timeout or a
     * dropped connection once it was sent, a 408 or 5xx, or a 2xx that isn't the entry. A failed login, a refused
     * connection or failed DNS lookup, a 429, a 404 for the route itself and every read leave it false: nothing was
     * written.
     */
    readonly writeMayHaveLanded = false
  ) {
    super(`Trust Registry unavailable: ${reason}`);
    this.name = 'TrustRegistryUnavailableError';
  }
}

/** E19: the registry refused the request. The same request would be refused again, so it is not retried. */
export class TrustRegistryRefusedError extends TrustRegistryError {
  constructor(
    readonly status: number,
    /** The registry's own message, for NDI's alert. */
    readonly reason: string
  ) {
    super(`Trust Registry refused the request (${status})${reason ? `: ${reason}` : ''}`);
    this.name = 'TrustRegistryRefusedError';
  }
}

/** The registry's message when a write names a DID held as an identifier of another entry. */
export const DID_OF_ANOTHER_ORGANIZATION = 'publicDid is already registered as an identifier of another organization';

/** E18: the DID is listed for another organisation. Not retried; NDI resolves it outside the system. */
export class TrustRegistryDidOfAnotherOrganisationError extends TrustRegistryRefusedError {
  constructor(status: number) {
    super(status, DID_OF_ANOTHER_ORGANIZATION);
    this.name = 'TrustRegistryDidOfAnotherOrganisationError';
  }
}

export type TrustRegistryEntryStatus = 'CURRENT' | 'TERMINATED';
const ENTRY_STATUSES: readonly string[] = ['CURRENT', 'TERMINATED'];

/** An organisation's entry in the registry, as far as ngotag reads it. */
export interface TrustRegistryEntry {
  id: number;
  orgName: string;
  publicDid: string;
  status: TrustRegistryEntryStatus;
}

/** The registry's CredentialMap holds at most this many entries, unique by credential type (FLOW-ORG-02 AC-24). */
export const MAX_CREDENTIAL_TYPES = 10;

export interface NewTrustRegistryEntry {
  orgName: string;
  publicDid: string;
  /** Each distinct type becomes one credential entry, able to issue and verify. */
  credentialTypes: string[];
}

export interface TrustRegistryEntryChange {
  orgName?: string;
  status?: TrustRegistryEntryStatus;
}

export interface TrustRegistryClient {
  /** Each DID asked about, mapped to whether the registry says it is CURRENT. A DID it leaves out is false. */
  currentStatus(dids: string[]): Promise<Record<string, boolean>>;
  /** True only if every DID is CURRENT (and at least one was given). */
  allCurrent(dids: string[]): Promise<boolean>;
  /**
   * Whether the registry holds a record for this public DID, whatever its status (what the NDI wallet
   * checks). Not a trust decision: use `allCurrent` for that.
   */
  hasRegistryRecord(publicDid: string): Promise<boolean>;
  /**
   * The entry whose `publicDid` is this DID, whatever its status, or null when the registry has none. The registry
   * searches only an entry's `publicDid`, not the DIDs it holds as identifiers, so a write can still be refused (E18).
   */
  findEntry(publicDid: string): Promise<TrustRegistryEntry | null>;
  /**
   * Creates a CURRENT entry with no vLEI. Not idempotent: after a TrustRegistryUnavailableError the entry may still
   * have been written, so look it up with `findEntry` before trying again (FLOW-ORG-02 AC-22).
   */
  createEntry(entry: NewTrustRegistryEntry): Promise<TrustRegistryEntry>;
  /** Changes an entry's name, status or both: step 4a's update, and E20's undo (TERMINATED, or the prior values). */
  updateEntry(id: number, change: TrustRegistryEntryChange): Promise<TrustRegistryEntry>;
}

export const TRUST_REGISTRY_CLIENT = 'TRUST_REGISTRY_CLIENT';

type HttpConfig = { headers?: Record<string, string>; timeout?: number; validateStatus?: () => boolean };

/** The slice of axios the client uses; injectable so tests need no network. */
export interface HttpGetPost {
  get(url: string, config: HttpConfig & { params?: URLSearchParams }): Promise<{ status: number; data: unknown }>;
  post(url: string, body: string, config: HttpConfig): Promise<{ status: number; data: unknown }>;
  patch(url: string, body: string, config: HttpConfig): Promise<{ status: number; data: unknown }>;
}

interface Logger {
  warn(message: string): void;
}

/** The routes, relative to the base URL (see the top of this file). */
export const VALIDATE_PATH = 'organization/validate';
export const ORGANIZATION_PATH = 'organization';

/** A token is renewed this long before it expires (NDI's verifier service uses 5 minutes). */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const MIN_TOKEN_LIFETIME_MS = 30 * 1000;

const isOk = (status: number): boolean => 200 <= status && 300 > status;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && 'object' === typeof value && !Array.isArray(value);

/**
 * The registry's own "no record" answer, as opposed to a 404 for a route that isn't there (a wrong base URL):
 * a proxy's HTML page, or NestJS's "Cannot GET …" for an unknown route. Those mean misconfiguration, not
 * "not listed", so they fail closed.
 */
const isNoRecordAnswer = (data: unknown): boolean =>
  isPlainObject(data) && 404 === Number(data.statusCode) && !/^Cannot [A-Z]+ /.test(String(data.message ?? ''));

const trimmedDid = (did: unknown): string => ('string' === typeof did ? did.trim() : '');

const requiredDid = (did: unknown): string => {
  const value = trimmedDid(did);
  if (!value) {
    throw new RangeError('A Trust Registry call needs a DID');
  }
  return value;
};

const requiredName = (name: unknown): string => {
  const value = 'string' === typeof name ? name.trim() : '';
  if (!value) {
    throw new RangeError('A Trust Registry entry needs a name');
  }
  return value;
};

/** The registry's message in an error answer, kept short for NDI's alert. A validation error sends a list. */
const registryMessage = (data: unknown): string => {
  if (!isPlainObject(data)) {
    return '';
  }
  const message = Array.isArray(data.message) ? data.message.join('; ') : data.message;
  return 'string' === typeof message ? message.trim().slice(0, 300) : '';
};

/** An entry as the registry sends it, or null when the answer isn't one. */
const asEntry = (data: unknown): TrustRegistryEntry | null => {
  if (!isPlainObject(data)) {
    return null;
  }
  const { id, orgName, publicDid, status } = data;
  if (
    !Number.isInteger(id) ||
    0 >= (id as number) ||
    'string' !== typeof orgName ||
    'string' !== typeof publicDid ||
    !ENTRY_STATUSES.includes(status as string)
  ) {
    return null;
  }
  return { id: id as number, orgName, publicDid, status: status as TrustRegistryEntryStatus };
};

/**
 * Throws the error a non-2xx answer stands for (see the top of this file). A 401 or 403 never reaches here:
 * `authorisedRequest` has already renewed the token or refused.
 */
function refuseUnlessOk(label: string, status: number, data: unknown, write = false): void {
  if (isOk(status)) {
    return;
  }
  if (404 === status && !isNoRecordAnswer(data)) {
    throw new TrustRegistryUnavailableError(`${label} answered 404 for the route itself (check TRUST_REGISTRY_URL)`);
  }
  if (400 <= status && 500 > status && 408 !== status && 429 !== status) {
    const reason = registryMessage(data);
    if (400 === status && DID_OF_ANOTHER_ORGANIZATION === reason) {
      throw new TrustRegistryDidOfAnotherOrganisationError(status);
    }
    throw new TrustRegistryRefusedError(status, reason);
  }
  // A 429 turns the request away unread; a 408 or 5xx may come after a write was applied.
  throw new TrustRegistryUnavailableError(`${label} answered ${status}`, write && 429 !== status);
}

export class HttpTrustRegistryClient implements TrustRegistryClient {
  private token: { value: string; renewAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(
    private readonly settings: TrustRegistrySettings,
    private readonly http: HttpGetPost = axios,
    private readonly logger?: Logger,
    private readonly now: () => number = Date.now
  ) {}

  async currentStatus(dids: string[]): Promise<Record<string, boolean>> {
    // DIDs are matched exactly (and case-sensitively) by the registry, so only surrounding spaces are removed.
    const unique = [...new Set((dids ?? []).map(trimmedDid).filter(Boolean))];
    if (!unique.length) {
      return {};
    }
    const params = new URLSearchParams();
    unique.forEach((did) => params.append('publicDID', did));
    params.append('status', 'CURRENT');

    const { status, data: body } = await this.authorisedRequest('GET', VALIDATE_PATH, { params });
    // The answer is wrapped: { statusCode, message, data: { "<did>": true | false } }.
    const answer = (body as { data?: unknown })?.data;
    if (!isOk(status) || !isPlainObject(answer)) {
      throw new TrustRegistryUnavailableError(`${VALIDATE_PATH} answered ${status} without a DID map`);
    }
    return Object.fromEntries(unique.map((did) => [did, true === answer[did]]));
  }

  async allCurrent(dids: string[]): Promise<boolean> {
    const statuses = await this.currentStatus(dids);
    const values = Object.values(statuses);
    return 0 < values.length && values.every(Boolean);
  }

  async hasRegistryRecord(publicDid: string): Promise<boolean> {
    const did = trimmedDid(publicDid);
    if (!did) {
      return false;
    }
    const { status, data } = await this.authorisedRequest('GET', ORGANIZATION_PATH, {
      params: new URLSearchParams({ publicDid: did })
    });
    if (404 === status) {
      if (isNoRecordAnswer(data)) {
        return false;
      }
      throw new TrustRegistryUnavailableError(
        `${ORGANIZATION_PATH} answered 404 for the route itself (check TRUST_REGISTRY_URL)`
      );
    }
    if (!isOk(status)) {
      throw new TrustRegistryUnavailableError(`${ORGANIZATION_PATH} answered ${status}`);
    }
    // Found is { statusCode: 200, message, data: { total, data } }; anything else is an odd answer.
    if (200 !== Number((data as { statusCode?: unknown })?.statusCode)) {
      throw new TrustRegistryUnavailableError(`${ORGANIZATION_PATH} answered ${status} without statusCode 200`);
    }
    return true;
  }

  async findEntry(publicDid: string): Promise<TrustRegistryEntry | null> {
    const did = requiredDid(publicDid);
    const { status, data } = await this.authorisedRequest('GET', ORGANIZATION_PATH, {
      params: new URLSearchParams({ publicDid: did })
    });
    if (404 === status && isNoRecordAnswer(data)) {
      return null;
    }
    refuseUnlessOk(ORGANIZATION_PATH, status, data);
    // Found is { statusCode: 200, message, data: { total, data: <entry> } }: one entry, because publicDid is unique.
    const found = isPlainObject(data) && isPlainObject(data.data) ? data.data.data : undefined;
    const entry = asEntry(Array.isArray(found) && 1 === found.length ? found[0] : found);
    if (200 !== Number((data as { statusCode?: unknown })?.statusCode) || !entry || entry.publicDid !== did) {
      throw new TrustRegistryUnavailableError(`${ORGANIZATION_PATH} answered ${status} without the entry`);
    }
    return entry;
  }

  async createEntry({ orgName, publicDid, credentialTypes }: NewTrustRegistryEntry): Promise<TrustRegistryEntry> {
    const did = requiredDid(publicDid);
    const name = requiredName(orgName);
    const types = [
      ...new Set((credentialTypes ?? []).map((type) => ('string' === typeof type ? type.trim() : '')).filter(Boolean))
    ];
    if (!types.length || MAX_CREDENTIAL_TYPES < types.length) {
      throw new RangeError(
        `A Trust Registry entry names 1 to ${MAX_CREDENTIAL_TYPES} credential types, not ${types.length}`
      );
    }
    const body = {
      orgName: name,
      publicDid: did,
      status: 'CURRENT',
      CredentialMap: types.map((credentialType) => ({ credentialType, canIssue: true, canVerify: true }))
    };
    const { status, data } = await this.authorisedRequest('POST', ORGANIZATION_PATH, { body });
    refuseUnlessOk(ORGANIZATION_PATH, status, data, true);
    // Created is { statusCode: 201, message, data: <entry> }.
    const entry = asEntry(isPlainObject(data) ? data.data : undefined);
    if (!entry || entry.publicDid !== did) {
      throw new TrustRegistryUnavailableError(
        `${ORGANIZATION_PATH} answered ${status} without the entry it created`,
        true
      );
    }
    return entry;
  }

  async updateEntry(id: number, change: TrustRegistryEntryChange): Promise<TrustRegistryEntry> {
    if (!Number.isInteger(id) || 0 >= id) {
      throw new RangeError('A Trust Registry entry id is a positive integer');
    }
    const body: Record<string, string> = {};
    if (undefined !== change?.orgName) {
      body.orgName = requiredName(change.orgName);
    }
    if (undefined !== change?.status) {
      if (!ENTRY_STATUSES.includes(change.status)) {
        throw new RangeError(`A Trust Registry entry's status is ${ENTRY_STATUSES.join(' or ')}`);
      }
      body.status = change.status;
    }
    if (!Object.keys(body).length) {
      throw new RangeError('A Trust Registry update needs a name or a status');
    }
    const label = `${ORGANIZATION_PATH}/:id`;
    const { status, data } = await this.authorisedRequest('PATCH', `${ORGANIZATION_PATH}/${id}`, { body, label });
    refuseUnlessOk(label, status, data, true);
    // PATCH answers with the entry itself; the usual envelope is accepted too.
    const entry = asEntry(data) ?? asEntry(isPlainObject(data) ? data.data : undefined);
    if (!entry || entry.id !== id) {
      throw new TrustRegistryUnavailableError(`${label} answered ${status} without the entry`, true);
    }
    return entry;
  }

  /**
   * One call with the bearer token; on 401 the token is renewed and the call tried once more. A 401 or 403 that
   * persists is a refusal (E19), on any call.
   */
  private async authorisedRequest(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    options: { params?: URLSearchParams; body?: object; label?: string } = {}
  ): Promise<{ status: number; data: unknown }> {
    const url = `${this.settings.baseUrl}${path}`;
    const label = options.label ?? path;
    for (const attempt of [1, 2]) {
      const token = await this.accessToken();
      const config = {
        headers: { Authorization: `Bearer ${token}` },
        timeout: this.settings.timeoutMs,
        validateStatus: () => true
      };
      let response: { status: number; data: unknown };
      try {
        if ('GET' === method) {
          response = await this.http.get(url, { ...config, params: options.params });
        } else {
          const json = { ...config, headers: { ...config.headers, 'Content-Type': 'application/json' } };
          const body = JSON.stringify(options.body ?? {});
          response = 'POST' === method ? await this.http.post(url, body, json) : await this.http.patch(url, body, json);
        }
      } catch (error) {
        // A write that went out may have been applied though no answer came back. The login is above, outside this.
        throw new TrustRegistryUnavailableError(`${label}: ${errorName(error)}`, 'GET' !== method && wasSent(error));
      }
      if (401 === response.status && 1 === attempt) {
        this.token = null;
        continue;
      }
      if (401 === response.status || 403 === response.status) {
        throw new TrustRegistryRefusedError(response.status, `${label} refused the service token`);
      }
      return response;
    }
    throw new TrustRegistryUnavailableError(`${label}: no answer`);
  }

  /** Shares one login between concurrent calls and reuses the token until shortly before it expires. */
  private async accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.renewAt) {
      return this.token.value;
    }
    if (!this.pendingToken) {
      this.pendingToken = this.login().finally(() => {
        this.pendingToken = null;
      });
    }
    return this.pendingToken;
  }

  private async login(): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.settings.clientId,
      client_secret: this.settings.clientSecret,
      grant_type: 'client_credentials'
    }).toString();

    let response: { status: number; data: unknown };
    try {
      response = await this.http.post(this.settings.authUrl, body, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: this.settings.timeoutMs,
        validateStatus: () => true
      });
    } catch (error) {
      throw new TrustRegistryUnavailableError(`login: ${errorName(error)}`);
    }
    const data = response.data as { access_token?: unknown; expires_in?: unknown };
    if (!isOk(response.status) || 'string' !== typeof data?.access_token || !data.access_token) {
      this.logger?.warn(`Trust Registry login refused (${response.status})`);
      throw new TrustRegistryUnavailableError(`login answered ${response.status}`);
    }
    const lifetimeMs = Number(data.expires_in) * 1000;
    const usableMs = Number.isFinite(lifetimeMs) ? Math.max(MIN_TOKEN_LIFETIME_MS, lifetimeMs - TOKEN_MARGIN_MS) : 0;
    this.token = { value: data.access_token, renewAt: this.now() + usableMs };
    return data.access_token;
  }
}

/** Used when the settings are missing: every call fails closed. */
export class UnconfiguredTrustRegistryClient implements TrustRegistryClient {
  private fail(): never {
    throw new TrustRegistryUnavailableError(
      'not configured (set TRUST_REGISTRY_URL, TRUST_REGISTRY_AUTH_URL, TRUST_REGISTRY_CLIENT_ID, TRUST_REGISTRY_CLIENT_SECRET)'
    );
  }

  async currentStatus(): Promise<Record<string, boolean>> {
    return this.fail();
  }

  async allCurrent(): Promise<boolean> {
    return this.fail();
  }

  async hasRegistryRecord(): Promise<boolean> {
    return this.fail();
  }

  async findEntry(): Promise<TrustRegistryEntry | null> {
    return this.fail();
  }

  async createEntry(): Promise<TrustRegistryEntry> {
    return this.fail();
  }

  async updateEntry(): Promise<TrustRegistryEntry> {
    return this.fail();
  }
}

export function createTrustRegistryClient(
  env: NodeJS.ProcessEnv,
  logger?: Logger,
  http?: HttpGetPost
): TrustRegistryClient {
  const settings = trustRegistrySettings(env);
  if (!settings) {
    logger?.warn('Trust Registry is not configured: every check will fail closed');
    return new UnconfiguredTrustRegistryClient();
  }
  return new HttpTrustRegistryClient(settings, http, logger);
}
