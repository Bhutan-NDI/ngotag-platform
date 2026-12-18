import { Inject, Injectable } from '@nestjs/common';
import { AgentSpinUpStatus, Ledgers } from '@credebl/enum/enum';
import { didLedgerNamespace } from '@credebl/common/common.utils';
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

const DID_METHOD = 'ethr';
const REQUIRED_ENTITLEMENTS = ['schemaCreate', 'issuance', 'verification'];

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

export type ActivationCheckId = 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P8';
export type ActivationFailureCode = 'E1' | 'E2' | 'E3' | 'E4' | 'E5';
export type ActivationCheckStatus = 'PASSED' | 'FAILED' | 'NOT_CHECKED';

export interface ActivationCheckResult {
  check: ActivationCheckId;
  status: ActivationCheckStatus;
  /** Set when the check failed, except P1. */
  code?: ActivationFailureCode;
  /** For NDI (FLOW-ORG-02 §6). */
  message: string;
  observed?: Record<string, unknown>;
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

/** FLOW-ORG-02 step 3: the read-only checks P1–P6, all reported together. Nothing is written here. */
@Injectable()
export class ActivationChecks {
  constructor(
    private readonly designations: DesignationsService,
    @Inject(ACTIVATION_READINGS) private readonly readings: ActivationReadings,
    @Inject(ENTITLEMENT_READER) private readonly entitlements: EntitlementReader,
    @Inject(NDI_SERVICE_PRINCIPAL) private readonly principal: NdiServicePrincipal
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
    const [p2, agent, p5, p6] = await Promise.all([
      this.accepted(designation, organisation),
      orgId ? this.readings.agentOf(orgId) : null,
      this.entitled(orgId, organisation),
      this.noIncumbent(designation)
    ]);
    const p3 = this.agent(orgId, agent, organisation);
    const p4 = this.did(agent, 'PASSED' === p3.status);
    const results = [p1, p2, p3, p4, p5, p6];
    if (DesignationKind.EXISTING_ORGANISATION === designation.kind) {
      results.push(
        notChecked('P8', "Who holds OWNER in the organisation is not checked yet: the ownership handover isn't built.")
      );
    }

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
      return failed('P5', 'E4', `The marketplace entitlements of ${organisation} could not be read.`, {
        unreadable: true
      });
    }
    const missing = REQUIRED_ENTITLEMENTS.filter((feature) => true !== features?.[feature]);
    return missing.length
      ? failed('P5', 'E4', `${organisation} is missing: ${missing.join(', ')}.`, { missing })
      : passed('P5', 'The organisation holds the three entitlements.');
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
