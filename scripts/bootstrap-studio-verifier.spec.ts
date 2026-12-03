import * as CryptoJS from 'crypto-js';
import * as jwt from 'jsonwebtoken';
import {
  AgentApi,
  BootstrapConfig,
  BootstrapRefusal,
  FoundAgent,
  FoundOrganisation,
  NewAgent,
  STUDIO_VERIFIER_NAME,
  StudioVerifierStore,
  bootstrapStudioVerifier,
  createAgentApi,
  didMatchesLedger,
  mergeAllowlist,
  readConfig
} from './bootstrap-studio-verifier';
import { AuditDetail } from '../libs/audit-chain/src';

const RETURN_URI = 'https://studio.qa.example.bt/profile/confirm-identity/return';
const DID = 'did:ethr:sepolia:0x1234abcd';
const LEDGER_ID = 'ledger-ethr-sepolia';
const DEDICATED_ID = 'org-agent-type-dedicated';
const agentToken = (role: string): string => jwt.sign({ role }, 'agent-signing-secret');
const AGENT_TOKEN = agentToken('RestRootAgent');

const config = (overrides: Partial<BootstrapConfig> = {}): BootstrapConfig => ({
  ledgerNamespace: 'ethr:sepolia',
  agentEndpoint: 'https://studio-agent.qa.example.bt',
  agentApiKey: AGENT_TOKEN,
  agentDid: DID,
  walletName: 'bhutan-ndi-studio',
  returnUri: RETURN_URI,
  operator: 'Operator One',
  secondPerson: 'Second Person',
  changeTicket: 'CHG-1',
  dryRun: false,
  ...overrides
});

interface FakeState {
  orgs: FoundOrganisation[];
  agents: (FoundAgent & { orgId: string; apiKey?: string })[];
  ledgers: Record<string, string>;
  audits: { orgId: string; detail: AuditDetail }[];
  writes: number;
}

const freshState = (): FakeState => ({
  orgs: [],
  agents: [],
  ledgers: { 'ethr:sepolia': LEDGER_ID },
  audits: [],
  writes: 0
});

// A simplified stand-in for the database's organisation_name_key().
const nameKey = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/0/g, 'o')
    .replace(/[1i]/g, 'l');

const fakeStore = (state: FakeState): StudioVerifierStore => ({
  lock: jest.fn(async () => undefined),
  findOrganisationsLike: async (name) => state.orgs.filter((org) => nameKey(org.name) === nameKey(name)),
  findLedgerId: async (namespace) => state.ledgers[namespace] ?? null,
  findAgentTypeIds: async () => ({ agentsTypeId: 'agents-type-afj', orgAgentTypeId: DEDICATED_ID }),
  findAgent: async (orgId) => state.agents.find((agent) => agent.orgId === orgId) ?? null,
  createOrganisation: async (): Promise<string> => {
    state.writes += 1;
    state.orgs.push({ id: 'studio-org-id', name: STUDIO_VERIFIER_NAME, isProtected: true, memberCount: 0 });
    return 'studio-org-id';
  },
  createAgent: async (agent: NewAgent): Promise<void> => {
    state.writes += 1;
    state.agents.push({
      id: 'studio-agent-id',
      orgId: agent.orgId,
      orgDid: agent.orgDid,
      agentEndPoint: agent.agentEndPoint,
      ledgerId: agent.ledgerId,
      orgAgentTypeId: agent.orgAgentTypeId,
      redirectUriAllowlist: agent.redirectUriAllowlist,
      apiKey: agent.encryptedApiKey
    });
  },
  setRedirectAllowlist: async (agentId, value): Promise<void> => {
    state.writes += 1;
    state.agents.find((agent) => agent.id === agentId).redirectUriAllowlist = value;
  },
  appendAudit: async (orgId, detail): Promise<void> => {
    state.audits.push({ orgId, detail });
  }
});

const fakeAgentApi = (
  initialized = true,
  holdsDid = true
): AgentApi & { isInitialized: jest.Mock; holdsDid: jest.Mock } => ({
  isInitialized: jest.fn(async () => initialized),
  holdsDid: jest.fn(async () => holdsDid),
  encryptApiKey: (apiKey: string) => `encrypted(${apiKey})`
});

const existingStudio = (state: FakeState, agent: Partial<FoundAgent> = {}): void => {
  state.orgs.push({ id: 'studio-org-id', name: STUDIO_VERIFIER_NAME, isProtected: true, memberCount: 0 });
  state.agents.push({
    id: 'studio-agent-id',
    orgId: 'studio-org-id',
    orgDid: DID,
    agentEndPoint: 'https://studio-agent.qa.example.bt',
    ledgerId: LEDGER_ID,
    orgAgentTypeId: DEDICATED_ID,
    redirectUriAllowlist: RETURN_URI,
    ...agent
  });
};

describe('bootstrapStudioVerifier', () => {
  it('creates the organisation, links its agent, registers the return route and writes one audit record', async () => {
    const state = freshState();
    const agentApi = fakeAgentApi();

    const result = await bootstrapStudioVerifier(fakeStore(state), agentApi, config());

    expect(result).toEqual({
      orgId: 'studio-org-id',
      steps: ['ORGANISATION_CREATED', 'AGENT_LINKED', 'REDIRECT_URI_REGISTERED']
    });
    expect(agentApi.isInitialized).toHaveBeenCalledWith('https://studio-agent.qa.example.bt', AGENT_TOKEN);
    expect(state.agents).toEqual([
      expect.objectContaining({
        orgId: 'studio-org-id',
        orgDid: DID,
        ledgerId: LEDGER_ID,
        orgAgentTypeId: DEDICATED_ID,
        redirectUriAllowlist: RETURN_URI,
        apiKey: `encrypted(${AGENT_TOKEN})`
      })
    ]);
    expect(state.audits).toEqual([
      {
        orgId: 'studio-org-id',
        detail: {
          steps: ['ORGANISATION_CREATED', 'AGENT_LINKED', 'REDIRECT_URI_REGISTERED'],
          operator: 'Operator One',
          secondPerson: 'Second Person',
          changeTicket: 'CHG-1',
          ledger: 'ethr:sepolia',
          did: DID,
          studioHost: 'studio.qa.example.bt'
        }
      }
    ]);
  });

  it('changes nothing on a second run', async () => {
    const state = freshState();
    await bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config());
    const writesAfterFirstRun = state.writes;
    const agentApi = fakeAgentApi();

    const result = await bootstrapStudioVerifier(fakeStore(state), agentApi, config());

    expect(result).toEqual({ orgId: 'studio-org-id', steps: [] });
    expect(state.writes).toBe(writesAfterFirstRun);
    expect(state.audits).toHaveLength(1);
    expect(agentApi.isInitialized).not.toHaveBeenCalled();
  });

  it('adds the return route to an existing allowlist and keeps the other entries', async () => {
    const state = freshState();
    existingStudio(state, { redirectUriAllowlist: 'https://other.example.bt/return' });

    const result = await bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config());

    expect(result.steps).toEqual(['REDIRECT_URI_REGISTERED']);
    expect(state.agents[0].redirectUriAllowlist).toBe(`https://other.example.bt/return,${RETURN_URI}`);
    expect(state.audits).toHaveLength(1);
  });

  it('links the agent when the organisation exists without one', async () => {
    const state = freshState();
    state.orgs.push({ id: 'studio-org-id', name: STUDIO_VERIFIER_NAME, isProtected: true, memberCount: 0 });

    const result = await bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config());

    expect(result.steps).toEqual(['AGENT_LINKED', 'REDIRECT_URI_REGISTERED']);
    expect(state.orgs).toHaveLength(1);
  });

  it('reports what it would do on a dry run and writes nothing', async () => {
    const state = freshState();

    const result = await bootstrapStudioVerifier(
      fakeStore(state),
      fakeAgentApi(),
      config({ dryRun: true, operator: undefined, secondPerson: undefined, changeTicket: undefined })
    );

    expect(result).toEqual({ orgId: null, steps: ['ORGANISATION_CREATED', 'AGENT_LINKED', 'REDIRECT_URI_REGISTERED'] });
    expect(state.writes).toBe(0);
    expect(state.audits).toHaveLength(0);
  });

  it.each([
    ['an unprotected organisation with the same name', { name: STUDIO_VERIFIER_NAME, isProtected: false }],
    ['a look-alike name', { name: 'Bhutan NDl Studio', isProtected: false }]
  ])('refuses when %s exists', async (_label, org) => {
    const state = freshState();
    state.orgs.push({ id: 'other-org', memberCount: 0, ...org });

    await expect(bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config())).rejects.toThrow(BootstrapRefusal);
    expect(state.writes).toBe(0);
  });

  it('refuses when the organisation has members', async () => {
    const state = freshState();
    existingStudio(state);
    state.orgs[0].memberCount = 1;

    await expect(bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config())).rejects.toThrow(/has members/);
  });

  it.each([
    ['DID', { orgDid: 'did:ethr:sepolia:0xother' }],
    ['agent endpoint', { agentEndPoint: 'https://another-agent.example.bt' }],
    ['ledger', { ledgerId: 'ledger-indicio-demonet' }],
    ['agent type', { orgAgentTypeId: 'org-agent-type-shared' }]
  ])('never relinks an agent that differs in %s', async (what, agent) => {
    const state = freshState();
    existingStudio(state, agent);

    await expect(bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config())).rejects.toThrow(what);
    expect(state.writes).toBe(0);
  });

  it('accepts a stored endpoint that only differs by a trailing slash', async () => {
    const state = freshState();
    existingStudio(state, { agentEndPoint: 'https://studio-agent.qa.example.bt/' });

    await expect(bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config())).resolves.toEqual({
      orgId: 'studio-org-id',
      steps: []
    });
  });

  it('refuses a ledger that is not configured in the database', async () => {
    const state = freshState();

    await expect(
      bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(), config({ ledgerNamespace: 'polygon:testnet' }))
    ).rejects.toThrow(/No active ledger/);
  });

  it('refuses an agent that is not initialised, before writing anything', async () => {
    const state = freshState();

    await expect(bootstrapStudioVerifier(fakeStore(state), fakeAgentApi(false), config())).rejects.toThrow(
      /not reachable or not initialised/
    );
    expect(state.writes).toBe(0);
  });

  it('refuses an agent that does not hold the DID, before writing anything', async () => {
    const state = freshState();
    const agentApi = fakeAgentApi(true, false);

    await expect(bootstrapStudioVerifier(fakeStore(state), agentApi, config())).rejects.toThrow(
      /does not hold STUDIO_VERIFIER_AGENT_DID/
    );
    expect(agentApi.holdsDid).toHaveBeenCalledWith('https://studio-agent.qa.example.bt', AGENT_TOKEN, DID);
    expect(state.writes).toBe(0);
  });
});

describe('readConfig', () => {
  const env = {
    STUDIO_VERIFIER_LEDGER: 'ethr:sepolia',
    STUDIO_VERIFIER_AGENT_ENDPOINT: 'https://studio-agent.qa.example.bt/',
    STUDIO_VERIFIER_AGENT_API_KEY: AGENT_TOKEN,
    STUDIO_VERIFIER_AGENT_DID: DID,
    IDENTITY_RETURN_URI: RETURN_URI
  };
  const people = ['--operator', 'Operator One', '--second-person', 'Second Person', '--change-ticket', 'CHG-1'];

  it('reads the settings and the people named for the run', () => {
    expect(readConfig(env, ['node', 'script', ...people])).toEqual(config());
  });

  it('names every missing setting and never falls back to a default ledger', () => {
    expect(() => readConfig({ IDENTITY_RETURN_URI: RETURN_URI }, people)).toThrow(
      'Missing configuration: STUDIO_VERIFIER_LEDGER, STUDIO_VERIFIER_AGENT_ENDPOINT, STUDIO_VERIFIER_AGENT_API_KEY, STUDIO_VERIFIER_AGENT_DID'
    );
  });

  it('needs the operator, a different second person and the change ticket unless it is a dry run', () => {
    expect(() => readConfig(env, ['--operator', 'Operator One'])).toThrow(/--second-person/);
    expect(() =>
      readConfig(env, ['--operator', 'Operator One', '--second-person', 'operator one', '--change-ticket', 'CHG-1'])
    ).toThrow(/someone other than the operator/);
    expect(readConfig(env, ['--dry-run']).dryRun).toBe(true);
  });

  it.each([
    ['http://studio.qa.example.bt/profile/confirm-identity/return', /https/],
    ['https://studio.qa.example.bt/profile', /must be https:\/\/<Studio host>/],
    [`${RETURN_URI}?next=/admin`, /must be https:\/\/<Studio host>/],
    ['not a url', /not a valid URL/]
  ])('refuses the return route %s', (uri, error) => {
    expect(() => readConfig({ ...env, IDENTITY_RETURN_URI: uri }, people)).toThrow(error);
  });

  it.each([
    ['http://studio-agent.qa.example.bt', /must use https/],
    ['http://127.0.0.1:8001', /must use https/],
    ['studio-agent.qa.example.bt', /not a valid URL/]
  ])('refuses the agent endpoint %s', (endpoint, error) => {
    expect(() => readConfig({ ...env, STUDIO_VERIFIER_AGENT_ENDPOINT: endpoint }, people)).toThrow(error);
  });

  it.each([
    ['a key that is not a token', 'agent-api-key', /not an agent token with a role/],
    ['a token without a role', jwt.sign({ sub: 'x' }, 's'), /not an agent token with a role/],
    ['a tenant token', agentToken('RestTenantAgent'), /must be a RestRootAgent token/],
    ['a base wallet token', agentToken('RestRootAgentWithTenants'), /must be a RestRootAgent token/]
  ])('refuses %s as the agent key', (_, key, error) => {
    expect(() => readConfig({ ...env, STUDIO_VERIFIER_AGENT_API_KEY: key }, people)).toThrow(error);
  });

  it('refuses an agent DID that is not on the configured ledger', () => {
    expect(() => readConfig({ ...env, STUDIO_VERIFIER_LEDGER: 'indicio:demonet' }, people)).toThrow(
      /not a DID on the indicio:demonet ledger/
    );
  });
});

describe('didMatchesLedger', () => {
  it.each([
    ['did:ethr:sepolia:0xabc', 'ethr:sepolia', true],
    ['did:ethr:0xabc', 'ethr:mainnet', true],
    ['did:ethr:mainnet:0xabc', 'ethr:mainnet', true],
    ['did:ethr:0xabc', 'ethr:sepolia', false],
    ['did:polygon:testnet:0xabc', 'polygon:testnet', true],
    ['did:polygon:0xabc', 'polygon:mainnet', true],
    ['did:polygon:testnet:0xabc', 'ethr:sepolia', false],
    ['did:indy:indicio:testnet:Abc123', 'indicio:testnet', true],
    ['did:indy:indicio:demonet:Abc123', 'indicio:testnet', false],
    ['did:ethr:sepolia:', 'ethr:sepolia', false],
    ['did:ethr:sepolia:0xabc', 'no_ledger', false]
  ])('%s on %s is %s', (did, namespace, expected) => {
    expect(didMatchesLedger(did, namespace)).toBe(expected);
  });
});

describe('mergeAllowlist', () => {
  it('adds the route once and reports whether it changed', () => {
    expect(mergeAllowlist(null, RETURN_URI)).toEqual({ value: RETURN_URI, changed: true });
    expect(mergeAllowlist(` https://a.example.bt , ${RETURN_URI}`, RETURN_URI)).toEqual({
      value: `https://a.example.bt,${RETURN_URI}`,
      changed: false
    });
  });
});

describe('createAgentApi', () => {
  const respond = (ok: boolean, body: object): typeof fetch =>
    jest.fn(async () => ({ ok, json: async () => body }) as Response);

  it('checks the agent with its API key, like agent-configure', async () => {
    const fetchFn = respond(true, { isInitialized: true });

    await expect(createAgentApi('crypto-key', fetchFn).isInitialized('https://agent', 'key')).resolves.toBe(true);
    expect(fetchFn).toHaveBeenCalledWith('https://agent/agent', {
      headers: { authorization: 'key' },
      signal: expect.any(AbortSignal)
    });
  });

  it('finds the DID among the DIDs the agent created', async () => {
    const fetchFn = respond(true, [{ did: 'did:ethr:sepolia:0xother' }, { did: DID }]);

    await expect(createAgentApi('k', fetchFn).holdsDid('https://agent', 'key', DID)).resolves.toBe(true);
    expect(fetchFn).toHaveBeenCalledWith('https://agent/dids', {
      headers: { authorization: 'key' },
      signal: expect.any(AbortSignal)
    });
  });

  it('treats a missing DID, a failed list or an error as not held', async () => {
    const failing = jest.fn(async () => {
      throw new Error('TimeoutError');
    }) as unknown as typeof fetch;

    await expect(
      createAgentApi('k', respond(true, [{ did: 'did:ethr:sepolia:0xother' }])).holdsDid('u', 'k', DID)
    ).resolves.toBe(false);
    await expect(createAgentApi('k', respond(true, {})).holdsDid('u', 'k', DID)).resolves.toBe(false);
    await expect(createAgentApi('k', respond(false, [{ did: DID }])).holdsDid('u', 'k', DID)).resolves.toBe(false);
    await expect(createAgentApi('k', failing).holdsDid('u', 'k', DID)).resolves.toBe(false);
  });

  it('treats an error or an uninitialised agent as not ready', async () => {
    const failing = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;

    await expect(createAgentApi('k', respond(true, { isInitialized: false })).isInitialized('u', 'k')).resolves.toBe(
      false
    );
    await expect(createAgentApi('k', respond(false, {})).isInitialized('u', 'k')).resolves.toBe(false);
    await expect(createAgentApi('k', failing).isInitialized('u', 'k')).resolves.toBe(false);
  });

  it('encrypts the API key the way agent-service decrypts it', () => {
    const encrypted = createAgentApi('crypto-key').encryptApiKey('agent-api-key');

    expect(JSON.parse(CryptoJS.AES.decrypt(encrypted, 'crypto-key').toString(CryptoJS.enc.Utf8))).toBe('agent-api-key');
  });
});
