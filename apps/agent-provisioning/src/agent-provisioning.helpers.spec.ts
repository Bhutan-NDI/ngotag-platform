import { execFileSync } from 'child_process';
import { AgentType } from '@credebl/enum/enum';
import { buildSpinUpArguments, toSafeContainerName } from './agent-provisioning.helpers';
import { IWalletProvision } from './interface/agent-provisioning.interfaces';

const orgId = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('toSafeContainerName', () => {
  it.each(['Bhutan_Telecom', 'agent-container', '_name', 'Org2026'])('leaves the valid name %s unchanged', (name) => {
    expect(toSafeContainerName(name, orgId)).toBe(name);
  });

  it.each([
    ['Druk_&_Sons', 'Druk___Sons_0f8fad5b'],
    [`Dev's_Shop_(Pvt._Ltd.)`, 'Dev_s_Shop__Pvt__Ltd___0f8fad5b'],
    ['../../etc/name', '______etc_name_0f8fad5b'],
    ['-option', '_option_0f8fad5b'],
    ['two\nlines"', 'two_lines__0f8fad5b']
  ])('derives a safe name from %j', (name, expected) => {
    expect(toSafeContainerName(name, orgId)).toBe(expected);
  });

  it('accepts a Dzongkha name and keeps two of them apart', () => {
    const first = toSafeContainerName('འབྲུག', orgId);
    const second = toSafeContainerName('འབྲུག', '7c9e6679-7425-40de-944b-e07fc1f90ae7');

    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(first).not.toBe(second);
  });
});

describe('buildSpinUpArguments', () => {
  const ledgers = [{ genesisTransactions: 'https://ledger.example.com/genesis', indyNamespace: 'indicio:demonet' }];
  const payload: IWalletProvision = {
    orgId,
    externalIp: 'agent.example.com',
    walletName: 'wallet',
    walletPassword: 'wallet-password',
    seed: 'seed',
    webhookEndpoint: 'https://webhook.example.com',
    walletStorageHost: 'postgres',
    walletStoragePort: '5432',
    walletStorageUser: 'wallet-user',
    walletStoragePassword: 'storage-password',
    internalIp: '127.0.0.1',
    containerName: 'agent-container',
    agentType: AgentType.AFJ,
    orgName: 'Organisation',
    indyLedger: JSON.stringify(ledgers).replace(/"/g, '\\"'),
    protocol: 'https',
    credoImage: 'credo-controller:test',
    tenant: false,
    inboundEndpoint: ''
  };

  it('keeps an empty value in its position', () => {
    const args = buildSpinUpArguments(payload, 'agent-container');

    expect(args).toHaveLength(27);
    expect(args[10]).toBe('agent-container');
    expect(args[12]).toBe('false');
    expect(args[15]).toBe('');
  });

  it('passes the ledger list as valid JSON', () => {
    expect(JSON.parse(buildSpinUpArguments(payload, 'agent-container')[14])).toEqual(ledgers);
  });

  it('delivers shell characters to a script as plain text and keeps the password valid inside JSON', () => {
    const walletPassword = 'a"b\\c $(echo changed) `echo changed` ; $HOME\n';
    const seed = '$(echo${IFS}changed)';
    const args = buildSpinUpArguments({ ...payload, walletPassword, seed }, 'agent-container');
    const script = 'cat <<END\n{ "password": "$4" }\nEND\nprintf "%s" "$5"';

    const [json, receivedSeed] = execFileSync('/bin/sh', ['-c', script, 'script', ...args], { encoding: 'utf8' }).split(
      '\n'
    );

    expect(JSON.parse(json)).toEqual({ password: walletPassword });
    expect(receivedSeed).toBe(seed);
  });
});
