import { Inject, Injectable } from '@nestjs/common';
import { AgentSpinUpStatus, Ledgers } from '@credebl/enum/enum';
import { didLedgerNamespace } from '@credebl/common/common.utils';
import { OrgRoles } from 'libs/org-roles/enums';
import { DesignationsService } from './designations.service';
import {
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationKind,
  DesignationStatus,
  Incumbent,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal
} from './designations.types';

export const ACTIVATION_READINGS = 'ACTIVATION_READINGS';
export const ENTITLEMENT_READER = 'ENTITLEMENT_READER';
export const ROLE_HOLDINGS = 'ROLE_HOLDINGS';

const DID_METHOD = 'ethr';
const REQUIRED_ENTITLEMENTS = ['schemaCreate', 'issuance', 'verification'];

/** As MarketplaceEntitlementGuard reads it: the marketplace is run only when MARKETPLACE_ENABLED is `true`. */
const marketplaceEnabled = (): boolean => 'true' === `${process.env.MARKETPLACE_ENABLED}`.toLowerCase();

/** Q7, P8: what NDI's service principal may hold; every other account but the official holds MEMBER only. */
const PRINCIPAL_MAY_HOLD: string[] = [OrgRoles.VERIFIER, OrgRoles.MEMBER];
const ANYONE_MAY_HOLD: string[] = [OrgRoles.MEMBER];
/** E16 names this many accounts in its message, and P8 lists this many in what goes on the audit chain. */
const MAX_NAMED_ACCOUNTS = 10;
const MAX_LISTED_ACCOUNTS = 50;

export interface AgentReading {
  agentSpinUpStatus: number | null;
  /** The primary DID: org_agents.orgDid. */
  orgDid: string | null;
  ledgerName: string | null;
  ledgerId: string | null;
}

/** What the checks read from the database. Read-only. */
export interface ActivationReadings {
  agentOf(orgId: string): Promise<AgentReading | null>;
}

export interface EntitlementReader {
  /** The marketplace features the organisation holds, by name. Throws when they cannot be read. */
  features(orgId: string): Promise<Record<string, boolean>>;
}

/** An account and the organisation's roles it holds, in one place. */
export interface RoleHolder {
  /** The platform account; null for a Keycloak user that matches none. */
  userId: string | null;
  keycloakUserId: string | null;
  /** To recognise NDI's service principal, and to name the account to NDI. Never in `observed`, which is audited. */
  email: string | null;
  roles: string[];
}

/** P8's readings. Read-only. */
export interface RoleHoldings {
  /** The organisation's rows in user_org_roles, by account. */
  inDatabase(orgId: string): Promise<RoleHolder[]>;
  /**
   * Who holds each of the organisation's Keycloak client roles but MEMBER, by account; null when the organisation has
   * no client. Throws when Keycloak cannot be read.
   */
  inIdentityProvider(orgId: string, officialId: string): Promise<RoleHolder[] | null>;
}

export type ActivationCheckId = 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P8';
export type ActivationFailureCode = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E16';
export type ActivationCheckStatus = 'PASSED' | 'FAILED' | 'NOT_CHECKED';

export interface ActivationCheckResult {
  check: ActivationCheckId;
  status: ActivationCheckStatus;
  /** Set when the check failed, except P1. */
  code?: ActivationFailureCode;
  /** For NDI (FLOW-ORG-02 §6). */
  message: string;
  observed?: Record<string, unknown>;
  /** Failed only because what it reads could not be read (P5's marketplace, when run; P8's Keycloak): transient. */
  unreadable?: true;
}

/** What steps 4a and 5 need, as observed at step 3. Present only when the agent and DID checks passed. */
export interface ActivationObservation {
  orgId: string;
  organisationName: string | null;
  publishingDid: string;
  didMethod: string;
  ledgerId: string;
}

export interface ActivationReport {
  designationId: string;
  /** Every check passed. */
  passed: boolean;
  results: ActivationCheckResult[];
  observation: ActivationObservation | null;
}

const passed = (
  check: ActivationCheckId,
  message: string,
  observed?: Record<string, unknown>
): ActivationCheckResult => ({
  check,
  status: 'PASSED',
  message,
  observed
});

const failed = (
  check: ActivationCheckId,
  code: ActivationFailureCode | undefined,
  message: string,
  observed?: Record<string, unknown>
): ActivationCheckResult => ({ check, status: 'FAILED', code, message, observed });

const notChecked = (check: ActivationCheckId, message: string): ActivationCheckResult => ({
  check,
  status: 'NOT_CHECKED',
  message
});

/** An account other than the official holding more than it may, by where. */
interface ExcessHolder {
  userId: string | null;
  keycloakUserId: string | null;
  email: string | null;
  database: string[];
  keycloak: string[];
}

const sortedUnique = (roles: string[]): string[] => [...new Set(roles)].sort();

/** FLOW-ORG-02 step 3: the read-only checks P1–P6, and P8 for Kind E, all reported together. Nothing is written here. */
@Injectable()
export class ActivationChecks {
  constructor(
    private readonly designations: DesignationsService,
    @Inject(ACTIVATION_READINGS) private readonly readings: ActivationReadings,
    @Inject(ENTITLEMENT_READER) private readonly entitlements: EntitlementReader,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal,
    @Inject(ROLE_HOLDINGS) private readonly roleHoldings: RoleHoldings
  ) {}

  async evaluate(designationId: string): Promise<ActivationReport> {
    const designation = await this.designations.get(designationId);
    if (DesignationStatus.PENDING !== designation.status) {
      throw new DesignationError(DesignationErrorCode.WRONG_STATE, `This designation is ${designation.status}.`);
    }
    const { orgId } = designation;
    const name = orgId ? await this.designations.organisationName(orgId) : null;
    const organisation = name ?? 'The organisation';

    const p1 = designation.approvedBy
      ? passed('P1', 'Two administrators approved it.')
      : failed('P1', undefined, 'This designation has not been approved yet.');
    const isKindE = DesignationKind.EXISTING_ORGANISATION === designation.kind;
    const [p2, agent, p5, p6, p8] = await Promise.all([
      this.accepted(designation, organisation),
      orgId ? this.readings.agentOf(orgId) : null,
      this.entitled(orgId, organisation),
      this.noIncumbent(designation),
      isKindE ? this.soleOwner(designation, organisation) : null
    ]);
    const p3 = this.agent(orgId, agent, organisation);
    const p4 = this.did(agent, 'PASSED' === p3.status);
    const results = [p1, p2, p3, p4, p5, p6, ...(p8 ? [p8] : [])];

    const observation =
      orgId && agent?.orgDid && agent.ledgerId && 'PASSED' === p3.status && 'PASSED' === p4.status
        ? {
            orgId,
            organisationName: name,
            publishingDid: agent.orgDid,
            didMethod: DID_METHOD,
            ledgerId: agent.ledgerId
          }
        : null;
    return { designationId, passed: results.every((r) => 'PASSED' === r.status), results, observation };
  }

  /** P2 (E1): accepted by the organisation, and NDI's service principal holds or has been offered VERIFIER there. */
  private async accepted(designation: Designation, organisation: string): Promise<ActivationCheckResult> {
    const { acceptedBy, orgId } = designation;
    if (!acceptedBy || !orgId) {
      return failed('P2', 'E1', `This designation is waiting for ${organisation} to accept it.`, {
        accepted: Boolean(acceptedBy),
        organisationLinked: Boolean(orgId)
      });
    }
    if (!this.principal.email) {
      return failed('P2', 'E1', "The NDI service principal is not configured, so its access can't be checked.", {
        principal: 'NOT_CONFIGURED'
      });
    }
    if (!(await this.designations.ndiAccessGranted(designation))) {
      return failed('P2', 'E1', `${organisation} has not granted the NDI service principal its VERIFIER role.`, {
        principal: 'NOT_GRANTED'
      });
    }
    return passed('P2', 'Accepted, and the NDI service principal has been granted VERIFIER.', { principal: 'GRANTED' });
  }

  /** P3 (E2): the organisation has a provisioned agent and wallet. */
  private agent(orgId: string | null, agent: AgentReading | null, organisation: string): ActivationCheckResult {
    if (!orgId) {
      return notChecked('P3', 'No organisation is linked to this designation yet.');
    }
    if (!agent || null === agent.agentSpinUpStatus || AgentSpinUpStatus.WALLET_CREATED > agent.agentSpinUpStatus) {
      return failed(
        'P3',
        'E2',
        `${organisation} has not finished setting up. They need to complete provisioning before this can be activated.`,
        { agentSpinUpStatus: agent?.agentSpinUpStatus ?? null }
      );
    }
    return passed('P3', 'The organisation has an agent and a wallet.', { agentSpinUpStatus: agent.agentSpinUpStatus });
  }

  /** P4 (E3): the primary DID is did:ethr, and its ledger is a seeded one, not Not_Applicable. */
  private did(agent: AgentReading | null, agentReady: boolean): ActivationCheckResult {
    if (!agentReady || !agent) {
      return notChecked('P4', 'The organisation has no agent yet, so its DID was not checked.');
    }
    const did = agent.orgDid;
    const method = did?.split(':')[1] ?? null;
    const namespace = didLedgerNamespace(did);
    const observed = { did, method, namespace, ledger: agent.ledgerName };
    if (DID_METHOD !== method) {
      return failed(
        'P4',
        'E3',
        `This organisation's issuing identity is ${method ?? 'not set'}. A foundational issuer must use did:ethr on the national network.`,
        observed
      );
    }
    if (!agent.ledgerId || !agent.ledgerName || Ledgers.Not_Applicable === agent.ledgerName) {
      return failed(
        'P4',
        'E3',
        `The primary DID's network (${namespace ?? 'unknown'}) is not a seeded ledger. A foundational issuer must use did:ethr on the national network.`,
        observed
      );
    }
    return passed('P4', 'The primary DID is did:ethr on a seeded ledger.', observed);
  }

  /** P5 (E4): schemaCreate, issuance and verification are read from the marketplace, not inferred. */
  private async entitled(orgId: string | null, organisation: string): Promise<ActivationCheckResult> {
    if (!orgId) {
      return notChecked('P5', 'No organisation is linked to this designation yet.');
    }
    let features: Record<string, boolean>;
    try {
      features = await this.entitlements.features(orgId);
    } catch {
      const unread = failed('P5', 'E4', `The marketplace entitlements of ${organisation} could not be read.`, {
        unreadable: true
      });
      // Worth waiting for only when a marketplace is run. Without one, P5 could never be read, so it refuses.
      return marketplaceEnabled() ? { ...unread, unreadable: true } : unread;
    }
    const missing = REQUIRED_ENTITLEMENTS.filter((feature) => true !== features?.[feature]);
    return missing.length
      ? failed('P5', 'E4', `${organisation} is missing: ${missing.join(', ')}.`, { missing })
      : passed('P5', 'The organisation holds the three entitlements.');
  }

  /**
   * P8 (E16), Kind E: the official who accepted the designation is the organisation's only OWNER, and every other
   * account holds MEMBER only, NDI's service principal its VERIFIER too (Q7). Both the database and the organisation's
   * Keycloak client are read, because OrgRolesGuard authorises from the token's roles first. The principal is matched
   * by email, as at the handover. Accounts are named by email in the message, which goes only to NDI and the official,
   * and by id in `observed`, which is kept on the audit chain.
   */
  private async soleOwner(designation: Designation, organisation: string): Promise<ActivationCheckResult> {
    const { orgId, acceptedBy: officialId } = designation;
    if (!orgId || !officialId) {
      return notChecked(
        'P8',
        'The official has not accepted this designation yet, so who holds OWNER was not checked.'
      );
    }
    const official = designation.officialName ?? 'the official';
    const database = await this.roleHoldings.inDatabase(orgId);
    let keycloak: RoleHolder[] | null;
    try {
      keycloak = await this.roleHoldings.inIdentityProvider(orgId, officialId);
    } catch {
      return {
        ...failed(
          'P8',
          'E16',
          `The roles in the sign-in client of ${organisation} could not be read, so it cannot be confirmed that only ${official} has more than member access.`,
          { keycloak: 'UNREADABLE' }
        ),
        unreadable: true
      };
    }

    const officialOwns = (holders: RoleHolder[]): boolean =>
      holders.some((holder) => officialId === holder.userId && holder.roles.includes(OrgRoles.OWNER));
    const ownsInDatabase = officialOwns(database);
    const ownsInKeycloak = null === keycloak ? null : officialOwns(keycloak);
    const others = this.excess(officialId, database, keycloak ?? []);
    const observed = {
      keycloak: null === keycloak ? 'NO_CLIENT' : 'READ',
      officialIsOwner: { database: ownsInDatabase, keycloak: ownsInKeycloak },
      othersCount: others.length,
      others: others
        .slice(0, MAX_LISTED_ACCOUNTS)
        .map(({ userId, keycloakUserId, database: inDatabase, keycloak: inKeycloak }) => ({
          userId,
          keycloakUserId,
          database: inDatabase,
          keycloak: inKeycloak
        }))
    };

    const problems: string[] = [];
    if (!ownsInDatabase || false === ownsInKeycloak) {
      const where = ownsInDatabase ? ' in its sign-in client' : false === ownsInKeycloak ? '' : ' on the platform';
      problems.push(`${official} is not the owner of ${organisation}${where}.`);
    }
    if (others.length) {
      const named = others.slice(0, MAX_NAMED_ACCOUNTS).map((holder) => {
        const name = holder.email ?? (holder.userId ? 'an account with no email' : 'a sign-in account with no email');
        return `${name} (${sortedUnique([...holder.database, ...holder.keycloak]).join(', ')})`;
      });
      const more = others.length > MAX_NAMED_ACCOUNTS ? ` and ${others.length - MAX_NAMED_ACCOUNTS} more` : '';
      problems.push(
        `Other accounts in ${organisation} have more than member access: ${named.join('; ')}${more}. Only ${official} can have more than member access before this is switched on.`
      );
    }
    if (problems.length) {
      return failed('P8', 'E16', problems.join(' '), observed);
    }
    return passed(
      'P8',
      null === keycloak
        ? 'The official is the only OWNER and every other account holds MEMBER only. The organisation has no sign-in client.'
        : 'The official is the only OWNER and every other account holds MEMBER only, on the platform and in its sign-in client.',
      observed
    );
  }

  /** Every account but the official's holding a role it may not, with those roles from each place. */
  private excess(officialId: string, database: RoleHolder[], keycloak: RoleHolder[]): ExcessHolder[] {
    const principalEmail = this.principal.email?.toLowerCase() ?? null;
    const notAllowed = (holder: RoleHolder): string[] => {
      const isPrincipal = null !== principalEmail && principalEmail === holder.email?.toLowerCase();
      const allowed = isPrincipal ? PRINCIPAL_MAY_HOLD : ANYONE_MAY_HOLD;
      return sortedUnique(holder.roles.filter((role) => !allowed.includes(role)));
    };
    const byAccount = new Map<string, ExcessHolder>();
    const add = (holder: RoleHolder, where: 'database' | 'keycloak'): void => {
      if (officialId === holder.userId) {
        return;
      }
      const roles = notAllowed(holder);
      if (!roles.length) {
        return;
      }
      const key = holder.userId ?? `keycloak:${holder.keycloakUserId}`;
      const entry = byAccount.get(key) ?? {
        userId: holder.userId,
        keycloakUserId: holder.keycloakUserId,
        email: holder.email,
        database: [],
        keycloak: []
      };
      entry[where] = roles;
      entry.keycloakUserId = entry.keycloakUserId ?? holder.keycloakUserId;
      byAccount.set(key, entry);
    };
    database.forEach((holder) => add(holder, 'database'));
    keycloak.forEach((holder) => add(holder, 'keycloak'));
    return [...byAccount.values()].sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));
  }

  /** P6 (E5): no other designation is ACTIVE for an entity type in scope. */
  private async noIncumbent(designation: Designation): Promise<ActivationCheckResult> {
    const incumbent: Incumbent | null = await this.designations.findIncumbent(designation);
    return incumbent
      ? failed(
          'P6',
          'E5',
          `${incumbent.organisationName ?? 'Another authority'} is already the foundational issuer for ${incumbent.entityType}. Only one authority can be, so this designation can't be switched on.`,
          { incumbent }
        )
      : passed('P6', 'No other authority holds an entity type in scope.');
  }
}
