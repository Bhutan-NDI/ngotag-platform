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
 * Both need a bearer token from NDI core's client-credentials login.
 *
 * Fails closed: if the registry cannot be reached, answers oddly, or is not configured, every call throws
 * TrustRegistryUnavailableError. Nothing is ever reported trusted on an error.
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

export class TrustRegistryUnavailableError extends Error {
  constructor(reason: string) {
    super(`Trust Registry unavailable: ${reason}`);
    this.name = 'TrustRegistryUnavailableError';
  }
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
}

export const TRUST_REGISTRY_CLIENT = 'TRUST_REGISTRY_CLIENT';

/** The slice of axios the client uses; injectable so tests need no network. */
export interface HttpGetPost {
  get(
    url: string,
    config: {
      params?: URLSearchParams;
      headers?: Record<string, string>;
      timeout?: number;
      validateStatus?: () => boolean;
    }
  ): Promise<{ status: number; data: unknown }>;
  post(
    url: string,
    body: string,
    config: { headers?: Record<string, string>; timeout?: number; validateStatus?: () => boolean }
  ): Promise<{ status: number; data: unknown }>;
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

    const { status, data: body } = await this.authorisedGet(VALIDATE_PATH, params);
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
    const { status, data } = await this.authorisedGet(ORGANIZATION_PATH, new URLSearchParams({ publicDid: did }));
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

  /** One GET with the bearer token; on 401 the token is renewed and the call tried once more. */
  private async authorisedGet(path: string, params: URLSearchParams): Promise<{ status: number; data: unknown }> {
    const url = `${this.settings.baseUrl}${path}`;
    for (const attempt of [1, 2]) {
      const token = await this.accessToken();
      let response: { status: number; data: unknown };
      try {
        response = await this.http.get(url, {
          params,
          headers: { Authorization: `Bearer ${token}` },
          timeout: this.settings.timeoutMs,
          validateStatus: () => true
        });
      } catch (error) {
        throw new TrustRegistryUnavailableError(`${path}: ${errorName(error)}`);
      }
      if (401 === response.status && 1 === attempt) {
        this.token = null;
        continue;
      }
      if (401 === response.status || 403 === response.status) {
        throw new TrustRegistryUnavailableError(`${path} refused the service token (${response.status})`);
      }
      return response;
    }
    throw new TrustRegistryUnavailableError(`${path}: no answer`);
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
