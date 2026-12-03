/* eslint-disable camelcase */
/* eslint-disable no-console */
// Idempotently sets up the Bhutan NDI Studio verifier: protected organisation, agent link, redirect allowlist entry, audit record.
//
// Usage: DATABASE_URL=... CRYPTO_PRIVATE_KEY=... STUDIO_VERIFIER_LEDGER=... STUDIO_VERIFIER_AGENT_ENDPOINT=... \
//        STUDIO_VERIFIER_AGENT_API_KEY=... STUDIO_VERIFIER_AGENT_DID=... IDENTITY_RETURN_URI=... \
//        npx ts-node scripts/bootstrap-studio-verifier.ts \
//          --operator "<name>" --second-person "<name>" --change-ticket "<id>" [--dry-run]
// Prints the organisation ID to set as the user service's IDENTITY_VERIFIER_ORG_ID.

import * as CryptoJS from 'crypto-js';
import * as jwt from 'jsonwebtoken';
import { AgentRole, AgentSpinUpStatus, AgentType, OrgAgentType } from '../libs/enum/src/enum';
import { AuditDetail, append } from '../libs/audit-chain/src';
import { CommonConstants } from '../libs/common/src/common.constant';
import { Prisma, PrismaClient } from '@prisma/client';

const log = (msg: string): void => console.log(`[STUDIO-VERIFIER] ${msg}`);

export const STUDIO_VERIFIER_NAME = 'Bhutan NDI Studio';
export const STUDIO_VERIFIER_SLUG = 'bhutan-ndi-studio';
export const STUDIO_VERIFIER_DESCRIPTION =
  'Operated by Bhutan NDI. Asks Bhutan NDI Studio users to confirm their identity with their NDI wallet.';
export const STUDIO_RETURN_PATH = '/profile/confirm-identity/return';
export const DEFAULT_WALLET_NAME = 'bhutan-ndi-studio';
export const AUDIT_ACTION = 'STUDIO_VERIFIER_BOOTSTRAPPED';

// Not a user row and has no login: recorded as creator so no person or the root account owns the organisation.
export const NDI_SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000001';

export class BootstrapRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapRefusal';
  }
}

export interface BootstrapConfig {
  ledgerNamespace: string;
  agentEndpoint: string;
  agentApiKey: string;
  agentDid: string;
  walletName: string;
  returnUri: string;
  operator?: string;
  secondPerson?: string;
  changeTicket?: string;
  dryRun: boolean;
}

export const REQUIRED_ENV = [
  'STUDIO_VERIFIER_LEDGER',
  'STUDIO_VERIFIER_AGENT_ENDPOINT',
  'STUDIO_VERIFIER_AGENT_API_KEY',
  'STUDIO_VERIFIER_AGENT_DID',
  'IDENTITY_RETURN_URI'
] as const;

const flagValue = (argv: string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  const value = -1 === index ? undefined : argv[index + 1];
  return value && !value.startsWith('--') ? value.trim() : undefined;
};

// The user service sends IDENTITY_RETURN_URI as the redirectUri, so reading the same setting keeps the two equal.
export const checkReturnUri = (uri: string): void => {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new BootstrapRefusal('IDENTITY_RETURN_URI is not a valid URL');
  }
  if ('https:' !== url.protocol) {
    throw new BootstrapRefusal('IDENTITY_RETURN_URI must use https');
  }
  if (url.pathname !== STUDIO_RETURN_PATH || url.search || url.hash || url.username || url.password) {
    throw new BootstrapRefusal(`IDENTITY_RETURN_URI must be https://<Studio host>${STUDIO_RETURN_PATH}`);
  }
};

// Same rule as agent-service's assertEndpointTrusted: the agent's API key is sent there.
export const checkAgentEndpoint = (endpoint: string): void => {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new BootstrapRefusal('STUDIO_VERIFIER_AGENT_ENDPOINT is not a valid URL');
  }
  if ('https:' !== url.protocol) {
    throw new BootstrapRefusal('STUDIO_VERIFIER_AGENT_ENDPOINT must use https');
  }
};

// Same rule as agent-service's assertTokenRole: GET /agent also accepts tenant tokens, which then fail at proof time.
export const checkAgentToken = (token: string): void => {
  let payload: jwt.JwtPayload | null;
  try {
    payload = jwt.decode(token) as jwt.JwtPayload | null;
  } catch {
    payload = null;
  }
  if (!payload?.role) {
    throw new BootstrapRefusal('STUDIO_VERIFIER_AGENT_API_KEY is not an agent token with a role');
  }
  if (AgentRole.RestRootAgent !== payload.role) {
    throw new BootstrapRefusal(`STUDIO_VERIFIER_AGENT_API_KEY must be a ${AgentRole.RestRootAgent} token`);
  }
};

// ethr and polygon DIDs name their network unless it is mainnet (did:ethr:sepolia:0x..., did:ethr:0x...).
export const didMatchesLedger = (did: string, ledgerNamespace: string): boolean => {
  const [method, network] = ledgerNamespace.split(':');
  if (!method || !network) {
    return false;
  }
  if ('ethr' === method || 'polygon' === method) {
    const parts = did.split(':');
    if ('did' !== parts[0] || method !== parts[1] || 3 > parts.length || 4 < parts.length || !parts[parts.length - 1]) {
      return false;
    }
    return (4 === parts.length ? parts[2] : 'mainnet') === network;
  }
  return did.startsWith(`did:indy:${ledgerNamespace}:`) && did.length > `did:indy:${ledgerNamespace}:`.length;
};

export const readConfig = (env: NodeJS.ProcessEnv, argv: string[]): BootstrapConfig => {
  const missing = REQUIRED_ENV.filter((name) => !env[name]?.trim());
  if (0 < missing.length) {
    throw new BootstrapRefusal(`Missing configuration: ${missing.join(', ')}`);
  }
  const config: BootstrapConfig = {
    ledgerNamespace: env.STUDIO_VERIFIER_LEDGER.trim(),
    agentEndpoint: env.STUDIO_VERIFIER_AGENT_ENDPOINT.trim().replace(/\/+$/, ''),
    agentApiKey: env.STUDIO_VERIFIER_AGENT_API_KEY.trim(),
    agentDid: env.STUDIO_VERIFIER_AGENT_DID.trim(),
    walletName: env.STUDIO_VERIFIER_WALLET_NAME?.trim() || DEFAULT_WALLET_NAME,
    returnUri: env.IDENTITY_RETURN_URI.trim(),
    operator: flagValue(argv, '--operator'),
    secondPerson: flagValue(argv, '--second-person'),
    changeTicket: flagValue(argv, '--change-ticket'),
    dryRun: argv.includes('--dry-run')
  };

  checkReturnUri(config.returnUri);
  checkAgentEndpoint(config.agentEndpoint);
  checkAgentToken(config.agentApiKey);
  if (!didMatchesLedger(config.agentDid, config.ledgerNamespace)) {
    throw new BootstrapRefusal(
      `STUDIO_VERIFIER_AGENT_DID is not a DID on the ${config.ledgerNamespace} ledger (STUDIO_VERIFIER_LEDGER)`
    );
  }
  if (!config.dryRun) {
    if (!config.operator || !config.secondPerson || !config.changeTicket) {
      throw new BootstrapRefusal('--operator, --second-person and --change-ticket are required (or use --dry-run)');
    }
    if (config.operator.toLowerCase() === config.secondPerson.toLowerCase()) {
      throw new BootstrapRefusal('The second person must be someone other than the operator');
    }
  }
  return config;
};

export const mergeAllowlist = (stored: string | null | undefined, uri: string): { value: string; changed: boolean } => {
  const entries = (stored || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => 0 < entry.length);
  if (entries.includes(uri)) {
    return { value: entries.join(','), changed: false };
  }
  return { value: [...new Set([...entries, uri])].join(','), changed: true };
};

export interface FoundOrganisation {
  id: string;
  name: string;
  isProtected: boolean;
  memberCount: number;
}

export interface FoundAgent {
  id: string;
  orgDid: string | null;
  agentEndPoint: string | null;
  ledgerId: string | null;
  orgAgentTypeId: string | null;
  redirectUriAllowlist: string | null;
}

export interface NewAgent {
  orgId: string;
  orgDid: string;
  agentEndPoint: string;
  encryptedApiKey: string;
  walletName: string;
  ledgerId: string;
  agentsTypeId: string;
  orgAgentTypeId: string;
  redirectUriAllowlist: string;
}

// Everything the script reads and writes, inside one transaction; injectable so it can be tested without a database.
export interface StudioVerifierStore {
  lock: () => Promise<void>;
  findOrganisationsLike: (name: string) => Promise<FoundOrganisation[]>;
  findLedgerId: (namespace: string) => Promise<string | null>;
  findAgentTypeIds: () => Promise<{ agentsTypeId: string; orgAgentTypeId: string }>;
  findAgent: (orgId: string) => Promise<FoundAgent | null>;
  createOrganisation: () => Promise<string>;
  createAgent: (agent: NewAgent) => Promise<void>;
  setRedirectAllowlist: (agentId: string, value: string) => Promise<void>;
  appendAudit: (orgId: string, detail: AuditDetail) => Promise<void>;
}

export interface AgentApi {
  isInitialized: (endpoint: string, apiKey: string) => Promise<boolean>;
  holdsDid: (endpoint: string, apiKey: string, did: string) => Promise<boolean>;
  encryptApiKey: (apiKey: string) => string;
}

export type BootstrapStep = 'ORGANISATION_CREATED' | 'AGENT_LINKED' | 'REDIRECT_URI_REGISTERED';

export interface BootstrapResult {
  orgId: string | null;
  steps: BootstrapStep[];
}

const findStudioOrganisation = async (store: StudioVerifierStore): Promise<FoundOrganisation | null> => {
  const found = await store.findOrganisationsLike(STUDIO_VERIFIER_NAME);
  if (0 === found.length) {
    return null;
  }
  const [org] = found;
  if (1 < found.length || org.name !== STUDIO_VERIFIER_NAME || !org.isProtected) {
    const names = found.map((match) => `"${match.name}" (${match.id})`).join(', ');
    throw new BootstrapRefusal(`Other organisations already use this name or one close to it: ${names}`);
  }
  if (0 < org.memberCount) {
    throw new BootstrapRefusal(`${STUDIO_VERIFIER_NAME} (${org.id}) has members; it must have none`);
  }
  return org;
};

// Never relinks: an organisation already tied to another agent, DID or ledger is left for a person to look at.
const checkExistingAgent = (
  agent: FoundAgent,
  config: BootstrapConfig,
  ledgerId: string,
  dedicatedTypeId: string
): void => {
  const mismatches = [
    agent.orgDid !== config.agentDid && 'DID',
    (agent.agentEndPoint || '').replace(/\/+$/, '') !== config.agentEndpoint && 'agent endpoint',
    agent.ledgerId !== ledgerId && 'ledger',
    agent.orgAgentTypeId !== dedicatedTypeId && 'agent type (not dedicated)'
  ].filter(Boolean);
  if (0 < mismatches.length) {
    throw new BootstrapRefusal(
      `${STUDIO_VERIFIER_NAME} is already linked to an agent that differs in: ${mismatches.join(', ')}. Not changing it.`
    );
  }
};

export const bootstrapStudioVerifier = async (
  store: StudioVerifierStore,
  agentApi: AgentApi,
  config: BootstrapConfig
): Promise<BootstrapResult> => {
  await store.lock();

  const ledgerId = await store.findLedgerId(config.ledgerNamespace);
  if (!ledgerId) {
    throw new BootstrapRefusal(`No active ledger with namespace ${config.ledgerNamespace}`);
  }
  const { agentsTypeId, orgAgentTypeId } = await store.findAgentTypeIds();

  const org = await findStudioOrganisation(store);
  const agent = org ? await store.findAgent(org.id) : null;
  if (agent) {
    checkExistingAgent(agent, config, ledgerId, orgAgentTypeId);
  } else {
    if (!(await agentApi.isInitialized(config.agentEndpoint, config.agentApiKey))) {
      throw new BootstrapRefusal('The agent at STUDIO_VERIFIER_AGENT_ENDPOINT is not reachable or not initialised');
    }
    // Catches a wrong or not-yet-created DID before it is linked and registered on the Trust Registry.
    if (!(await agentApi.holdsDid(config.agentEndpoint, config.agentApiKey, config.agentDid))) {
      throw new BootstrapRefusal(
        'The agent does not hold STUDIO_VERIFIER_AGENT_DID; create the DID on the agent first'
      );
    }
  }
  const allowlist = mergeAllowlist(agent?.redirectUriAllowlist, config.returnUri);

  const steps: BootstrapStep[] = [];
  if (!org) {
    steps.push('ORGANISATION_CREATED');
  }
  if (!agent) {
    steps.push('AGENT_LINKED');
  }
  if (allowlist.changed) {
    steps.push('REDIRECT_URI_REGISTERED');
  }
  if (0 === steps.length || config.dryRun) {
    return { orgId: org?.id ?? null, steps };
  }

  const orgId = org?.id ?? (await store.createOrganisation());
  if (agent) {
    await store.setRedirectAllowlist(agent.id, allowlist.value);
  } else {
    await store.createAgent({
      orgId,
      orgDid: config.agentDid,
      agentEndPoint: config.agentEndpoint,
      encryptedApiKey: agentApi.encryptApiKey(config.agentApiKey),
      walletName: config.walletName,
      ledgerId,
      agentsTypeId,
      orgAgentTypeId,
      redirectUriAllowlist: allowlist.value
    });
  }

  // Last in the transaction: the audit chain's lock is held until commit.
  await store.appendAudit(orgId, {
    steps,
    operator: config.operator ?? null,
    secondPerson: config.secondPerson ?? null,
    changeTicket: config.changeTicket ?? null,
    ledger: config.ledgerNamespace,
    did: config.agentDid,
    studioHost: new URL(config.returnUri).host
  });
  return { orgId, steps };
};

export const createPrismaStore = (tx: Prisma.TransactionClient): StudioVerifierStore => ({
  lock: async (): Promise<void> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('bootstrap:studio-verifier', 0))`;
  },
  // organisation_name_key folds case, spacing and look-alike characters, the same test that reserves protected names.
  findOrganisationsLike: (name) => tx.$queryRaw<FoundOrganisation[]>`
    SELECT o."id", o."name", o."isProtected",
      (SELECT count(*)::int FROM "user_org_roles" r WHERE r."orgId" = o."id") AS "memberCount"
    FROM "organisation" o
    WHERE organisation_name_key(o."name") = organisation_name_key(${name})`,
  findLedgerId: async (namespace): Promise<string | null> => {
    const ledgers = await tx.ledgers.findMany({
      where: { indyNamespace: namespace, isActive: true },
      select: { id: true }
    });
    if (1 < ledgers.length) {
      throw new BootstrapRefusal(`More than one active ledger has namespace ${namespace}`);
    }
    return ledgers[0]?.id ?? null;
  },
  findAgentTypeIds: async (): Promise<{ agentsTypeId: string; orgAgentTypeId: string }> => {
    const [agentsType, orgAgentType] = await Promise.all([
      tx.agents_type.findFirst({ where: { agent: AgentType.AFJ }, select: { id: true } }),
      tx.org_agents_type.findFirst({ where: { agent: OrgAgentType.DEDICATED }, select: { id: true } })
    ]);
    if (!agentsType || !orgAgentType) {
      throw new BootstrapRefusal('The agents_type or org_agents_type master data is missing');
    }
    return { agentsTypeId: agentsType.id, orgAgentTypeId: orgAgentType.id };
  },
  findAgent: (orgId) =>
    tx.org_agents.findFirst({
      where: { orgId },
      select: {
        id: true,
        orgDid: true,
        agentEndPoint: true,
        ledgerId: true,
        orgAgentTypeId: true,
        redirectUriAllowlist: true
      }
    }),
  createOrganisation: async (): Promise<string> => {
    const created = await tx.organisation.create({
      data: {
        name: STUDIO_VERIFIER_NAME,
        description: STUDIO_VERIFIER_DESCRIPTION,
        orgSlug: STUDIO_VERIFIER_SLUG,
        isProtected: true,
        publicProfile: false,
        createdBy: NDI_SYSTEM_ACTOR_ID,
        lastChangedBy: NDI_SYSTEM_ACTOR_ID
      },
      select: { id: true }
    });
    return created.id;
  },
  // Same row the agent-configure path stores for a dedicated agent.
  createAgent: async (agent): Promise<void> => {
    await tx.org_agents.create({
      data: {
        orgId: agent.orgId,
        orgDid: agent.orgDid,
        isDidPublic: true,
        agentSpinUpStatus: AgentSpinUpStatus.DID_CREATED,
        agentEndPoint: agent.agentEndPoint,
        apiKey: agent.encryptedApiKey,
        walletName: agent.walletName,
        ledgerId: agent.ledgerId,
        agentsTypeId: agent.agentsTypeId,
        orgAgentTypeId: agent.orgAgentTypeId,
        redirectUriAllowlist: agent.redirectUriAllowlist,
        createdBy: NDI_SYSTEM_ACTOR_ID,
        lastChangedBy: NDI_SYSTEM_ACTOR_ID
      }
    });
  },
  setRedirectAllowlist: async (agentId, value): Promise<void> => {
    await tx.org_agents.update({
      where: { id: agentId },
      data: { redirectUriAllowlist: value, lastChangedBy: NDI_SYSTEM_ACTOR_ID, lastChangedDateTime: new Date() }
    });
  },
  appendAudit: async (orgId, detail): Promise<void> => {
    await append(tx, {
      principalType: 'ORGANISATION',
      principalId: orgId,
      actorType: 'SYSTEM',
      action: AUDIT_ACTION,
      subjectType: 'organisation',
      subjectId: orgId,
      detail
    });
  }
});

// A hung agent would otherwise hold the transaction until its 30 s timeout.
const agentRequest = (apiKey: string): RequestInit => ({
  headers: { authorization: apiKey },
  signal: AbortSignal.timeout(Number(CommonConstants.AGENT_TOKEN_PROBE_TIMEOUT_MS))
});

export const createAgentApi = (cryptoKey: string, fetchFn: typeof fetch = fetch): AgentApi => ({
  // Same health check and key encryption as the agent-configure path in agent-service.
  isInitialized: async (endpoint, apiKey): Promise<boolean> => {
    try {
      const response = await fetchFn(`${endpoint}${CommonConstants.URL_AGENT_STATUS}`, agentRequest(apiKey));
      return response.ok && true === ((await response.json()) as { isInitialized?: boolean }).isInitialized;
    } catch {
      return false;
    }
  },
  // GET /dids lists the DIDs the agent's wallet created; GET /dids/:did would import the DID instead of checking it.
  holdsDid: async (endpoint, apiKey, did): Promise<boolean> => {
    try {
      const response = await fetchFn(`${endpoint}${CommonConstants.URL_AGENT_GET_DID}`, agentRequest(apiKey));
      const records = response.ok ? ((await response.json()) as { did?: string }[]) : [];
      return Array.isArray(records) && records.some((record) => record?.did === did);
    } catch {
      return false;
    }
  },
  encryptApiKey: (apiKey) => CryptoJS.AES.encrypt(JSON.stringify(apiKey), cryptoKey).toString()
});

const main = async (): Promise<void> => {
  const config = readConfig(process.env, process.argv);
  const cryptoKey = process.env.CRYPTO_PRIVATE_KEY;
  const databaseUrl = process.env.DATABASE_URL;
  const missing = [!cryptoKey && 'CRYPTO_PRIVATE_KEY', !databaseUrl && 'DATABASE_URL'].filter(Boolean);
  if (0 < missing.length) {
    throw new BootstrapRefusal(`Missing configuration: ${missing.join(', ')}`);
  }

  // Direct connection, not the schema's POOL_DATABASE_URL: the advisory lock and 30 s transaction need one session.
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    log(`${config.dryRun ? 'DRY RUN — ' : ''}ledger ${config.ledgerNamespace}, agent DID ${config.agentDid}`);
    const result = await prisma.$transaction(
      (tx) => bootstrapStudioVerifier(createPrismaStore(tx), createAgentApi(cryptoKey), config),
      { timeout: 30000 }
    );

    if (0 === result.steps.length) {
      log('Already in place; nothing changed');
    } else {
      log(`${config.dryRun ? 'Would do' : 'Done'}: ${result.steps.join(', ')}`);
    }
    if (result.orgId) {
      console.log(`IDENTITY_VERIFIER_ORG_ID=${result.orgId}`);
    }
  } finally {
    await prisma.$disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof BootstrapRefusal ? `[STUDIO-VERIFIER] REFUSED: ${error.message}` : error);
    process.exit(1);
  });
}
