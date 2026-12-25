/* eslint-disable camelcase -- access_token, refresh_token and expires_in are the gateway's wire names. */
import axios from 'axios';
import { Invitation } from '@credebl/enum/enum';

export const PRINCIPAL_TIMEOUT_MS = 10_000;
/** FLOW-ORG-01 §7.2: `POST /orgs/:orgId/proofs/oob` is given 15 s. */
export const PROOF_REQUEST_TIMEOUT_MS = 15_000;

export interface PrincipalSettings {
  email: string;
  password: string;
  /** The API gateway's base URL, as a browser would reach it. */
  gatewayUrl: string;
  timeoutMs: number;
}

/** FLOW-ORG-02 D23: the principal's own account. Null when any setting is missing. */
export function principalSettings(env: NodeJS.ProcessEnv = process.env): PrincipalSettings | null {
  const email = env.NDI_SERVICE_PRINCIPAL_EMAIL?.trim().toLowerCase();
  const password = env.NDI_SERVICE_PRINCIPAL_PASSWORD;
  const gatewayUrl = env.NDI_SERVICE_PRINCIPAL_GATEWAY_URL?.trim().replace(/\/+$/, '');
  if (!email || !password || !gatewayUrl) {
    return null;
  }
  const timeout = Number(env.NDI_SERVICE_PRINCIPAL_TIMEOUT_MS);
  return {
    email,
    password,
    gatewayUrl,
    timeoutMs: Number.isInteger(timeout) && 0 < timeout ? timeout : PRINCIPAL_TIMEOUT_MS
  };
}

/** Only a code or name: an axios error carries the request, and the request carries the password. */
const errorName = (error: unknown): string => {
  const e = error as { code?: unknown; name?: unknown };
  return String(e?.code ?? e?.name ?? 'unknown error');
};

/** The gateway refused the principal's sign-in, or its session could not be renewed. */
export class PrincipalSignInError extends Error {
  constructor(reason: string) {
    super(`The NDI service principal could not sign in: ${reason}`);
    this.name = 'PrincipalSignInError';
  }
}

/** Unreachable, a timeout, 408, 429 or 5xx: the same call may succeed later, or may already have landed. */
export class PrincipalGatewayUnavailableError extends Error {
  constructor(reason: string) {
    super(`The gateway is unavailable: ${reason}`);
    this.name = 'PrincipalGatewayUnavailableError';
  }
}

/** Any other answer that is not a success: the same call would be refused again. */
export class PrincipalGatewayRefusedError extends Error {
  constructor(
    readonly status: number,
    /** The gateway's own message (e.g. the organisation limit), for NDI's alert. */
    readonly reason: string
  ) {
    super(`The gateway refused the request (${status})${reason ? `: ${reason}` : ''}`);
    this.name = 'PrincipalGatewayRefusedError';
  }
}

/**
 * FLOW-ORG-01 step 4: an out-of-band proof request, as the gateway's `SendProofRequestPayload` takes it. Composed only
 * from an ACTIVE adopted proof request (EW-FLOW5-SD §4.3).
 */
export interface OutOfBandProofRequest {
  presentationDefinition: unknown;
  /** What the citizen is told the request is for. */
  comment: string;
  /** The NDI app reads goal_code as the verifier's public DID, and checks it in the Trust Registry. */
  goalCode: string;
  /** How long the citizen has to answer before the agent lets the request lapse. */
  expiresInSeconds: number;
}

/** What the gateway gives back for an out-of-band proof request. */
export interface OutOfBandInvitation {
  invitationUrl: string;
  deepLinkUrl: string | null;
  /** The proof record's thread, which the webhook and the poll name. */
  threadId: string | null;
}

export interface PrincipalGateway {
  /** Accepts a member invitation as the principal. Not idempotent: a second accept is refused. */
  acceptInvitation(orgId: string, invitationId: string): Promise<void>;
  /**
   * Sends an out-of-band proof request in the organisation's name, as the principal (D13), over presentation exchange.
   * Not idempotent: each call raises a request.
   */
  sendProofRequest(orgId: string, request: OutOfBandProofRequest): Promise<OutOfBandInvitation>;
}

export const PRINCIPAL_GATEWAY = 'PRINCIPAL_GATEWAY';
export const PRINCIPAL_SETTINGS = 'PRINCIPAL_SETTINGS';

interface Reply {
  status: number;
  data: unknown;
}
type Config = { headers?: Record<string, string>; timeout?: number; validateStatus?: () => boolean };

/** The slice of axios the gateway client uses; injectable so tests need no network. */
export interface HttpPost {
  post(url: string, body: unknown, config: Config): Promise<Reply>;
}

interface Session {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

/** A session is renewed this long before it ends. */
const SESSION_MARGIN_MS = 30_000;

const isOk = (status: number): boolean => 200 <= status && 300 > status;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && 'object' === typeof value && !Array.isArray(value);

/** The gateway's own words, which carry no secret, so NDI's alert can say why. */
const reasonOf = (data: unknown): string =>
  isRecord(data) && 'string' === typeof data.message ? data.message.slice(0, 200) : '';

const withReason = (what: string, data: unknown): string => {
  const reason = reasonOf(data);
  return reason ? `${what}: ${reason}` : what;
};

/**
 * FLOW-ORG-02 step 4, D13, D23: the platform's gateway, as the NDI service principal. It signs in once and then
 * refreshes, since every sign-in is a session against SESSIONS_LIMIT; it signs in again only when the refresh fails.
 */
export class HttpPrincipalGateway implements PrincipalGateway {
  private session: Session | null = null;
  private opening: Promise<Session> | null = null;

  constructor(
    private readonly settings: PrincipalSettings,
    private readonly http: HttpPost = axios,
    private readonly now: () => number = Date.now
  ) {}

  async acceptInvitation(orgId: string, invitationId: string): Promise<void> {
    const url = `${this.settings.gatewayUrl}/users/org-invitations/${encodeURIComponent(invitationId)}`;
    this.require(await this.signedIn(url, { orgId, status: Invitation.ACCEPTED }, this.settings.timeoutMs));
  }

  async sendProofRequest(orgId: string, request: OutOfBandProofRequest): Promise<OutOfBandInvitation> {
    const url = `${this.settings.gatewayUrl}/orgs/${encodeURIComponent(orgId)}/proofs/oob?requestType=presentationExchange`;
    const timeoutMs = Math.max(this.settings.timeoutMs, PROOF_REQUEST_TIMEOUT_MS);
    const reply = await this.signedIn(url, request, timeoutMs);
    this.require(reply);
    const data = isRecord(reply.data) && isRecord(reply.data.data) ? reply.data.data : null;
    if (!data || 'string' !== typeof data.invitationUrl || !data.invitationUrl) {
      throw new PrincipalGatewayRefusedError(reply.status, 'the gateway answered without an invitation');
    }
    return {
      invitationUrl: data.invitationUrl,
      deepLinkUrl: 'string' === typeof data.deepLinkURL ? data.deepLinkURL : null,
      threadId: 'string' === typeof data.proofRecordThId ? data.proofRecordThId : null
    };
  }

  /** The call with the principal's session, renewed once if the gateway refuses it. */
  private async signedIn(url: string, body: unknown, timeoutMs: number): Promise<Reply> {
    let reply = await this.send(url, body, await this.bearer(), timeoutMs);
    if (401 === reply.status) {
      reply = await this.send(url, body, await this.renew(), timeoutMs);
    }
    if (401 === reply.status) {
      throw new PrincipalSignInError('the gateway refused its session after it was renewed');
    }
    return reply;
  }

  private require({ status, data }: Reply): void {
    if (isOk(status)) {
      return;
    }
    if (408 === status || 429 === status || 500 <= status) {
      throw new PrincipalGatewayUnavailableError(withReason(String(status), data));
    }
    throw new PrincipalGatewayRefusedError(status, reasonOf(data));
  }

  private async send(url: string, body: unknown, token: string, timeoutMs: number): Promise<Reply> {
    try {
      return await this.http.post(url, body, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: timeoutMs,
        validateStatus: () => true
      });
    } catch (error) {
      throw new PrincipalGatewayUnavailableError(errorName(error));
    }
  }

  private async bearer(): Promise<string> {
    const { session } = this;
    if (session && this.now() < session.expiresAt - SESSION_MARGIN_MS) {
      return session.accessToken;
    }
    return this.renew();
  }

  /** One renewal at a time, so concurrent calls never open two sessions. */
  private async renew(): Promise<string> {
    this.opening ??= this.open().finally(() => {
      this.opening = null;
    });
    return (await this.opening).accessToken;
  }

  private async open(): Promise<Session> {
    const refreshToken = this.session?.refreshToken;
    const renewed = refreshToken ? await this.token('/auth/refresh-token', { refreshToken }) : null;
    this.session = renewed && 'string' !== typeof renewed ? renewed : await this.signIn();
    return this.session;
  }

  private signIn(): Promise<Session> {
    const { email, password } = this.settings;
    return this.tokenOrFail('/auth/signin', { email, password, isPasswordEncrypted: false });
  }

  private async tokenOrFail(path: string, body: unknown): Promise<Session> {
    const session = await this.token(path, body);
    if ('string' === typeof session) {
      throw new PrincipalSignInError(session);
    }
    return session;
  }

  /** A session from the gateway's answer, or why it gave none; an unreachable gateway is thrown. */
  private async token(path: string, body: unknown): Promise<Session | string> {
    let reply: Reply;
    try {
      reply = await this.http.post(`${this.settings.gatewayUrl}${path}`, body, {
        timeout: this.settings.timeoutMs,
        validateStatus: () => true
      });
    } catch (error) {
      throw new PrincipalGatewayUnavailableError(errorName(error));
    }
    if (408 === reply.status || 429 === reply.status || 500 <= reply.status) {
      throw new PrincipalGatewayUnavailableError(withReason(String(reply.status), reply.data));
    }
    const data = isRecord(reply.data) && isRecord(reply.data.data) ? reply.data.data : null;
    if (!isOk(reply.status) || !data) {
      return withReason(`the gateway answered ${reply.status}`, reply.data);
    }
    const { access_token, refresh_token, expires_in } = data;
    const seconds = Number(expires_in);
    if ('string' !== typeof access_token || 'string' !== typeof refresh_token || !(0 < seconds)) {
      return 'the gateway did not give a session';
    }
    const lifetimeMs = seconds * 1000;
    return { accessToken: access_token, refreshToken: refresh_token, expiresAt: this.now() + lifetimeMs };
  }
}
