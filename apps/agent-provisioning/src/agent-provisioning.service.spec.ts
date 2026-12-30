import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { execFile } from 'child_process';
import { AgentType } from '@credebl/enum/enum';
import { AgentProvisioningService } from './agent-provisioning.service';
import { IWalletProvision } from './interface/agent-provisioning.interfaces';

jest.mock('child_process', () => ({
  execFile: jest.fn()
}));

describe('AgentProvisioningService.walletProvision', () => {
  const execFileMock = execFile as unknown as jest.Mock;
  const payload: IWalletProvision = {
    orgId: 'org-id',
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
    indyLedger: '[]',
    protocol: 'https',
    credoImage: 'credo-controller:test',
    tenant: false,
    inboundEndpoint: 'https://inbound.example.com'
  };

  let service: AgentProvisioningService;
  let loggerMock: { log: jest.Mock; error: jest.Mock };

  beforeEach(() => {
    execFileMock.mockReset();
    process.env.AFJ_AGENT_SPIN_UP = '/scripts/start-agent.sh';
    process.env.AFJ_AGENT_ENDPOINT_PATH = '/endpoints/';

    loggerMock = { log: jest.fn(), error: jest.fn() };
    service = new AgentProvisioningService(loggerMock as unknown as Logger);
  });

  it('returns a clean RPC failure when the provisioning script exits non-zero', async () => {
    execFileMock.mockImplementation((_file, _args, callback) => {
      callback(new Error('Agent readiness check failed'), '', 'Agent did not become ready');
    });
    const endpointCheck = jest.spyOn(service, 'checkFileExistence');

    await expect(service.walletProvision(payload)).rejects.toThrow(RpcException);
    expect(endpointCheck).not.toHaveBeenCalled();
  });

  it('returns a clean RPC failure when a successful script produces no endpoint file', async () => {
    execFileMock.mockImplementation((_file, _args, callback) => {
      callback(null, 'Agent is ready', '');
    });
    jest.spyOn(service, 'checkFileExistence').mockResolvedValue(false);

    await expect(service.walletProvision(payload)).rejects.toThrow(RpcException);
  });

  it('passes the script path and its arguments separately and reads the endpoint file under the same name', async () => {
    execFileMock.mockImplementation((_file, _args, callback) => {
      callback(null, 'Agent is ready', '');
    });
    const endpointCheck = jest.spyOn(service, 'checkFileExistence').mockResolvedValue(false);

    await expect(service.walletProvision({ ...payload, containerName: '../Name' })).rejects.toThrow(RpcException);

    const [[file, args]] = execFileMock.mock.calls;
    expect(file).toBe(`${process.cwd()}/scripts/start-agent.sh`);
    expect(args).toHaveLength(27);
    expect(args[10]).toBe('___Name_org-id');
    expect(endpointCheck).toHaveBeenCalledWith(`${process.cwd()}/endpoints/org-id_${args[10]}.json`);
  });

  it('keeps passwords out of the logs and the RPC error when the script fails', async () => {
    const failure = Object.assign(new Error('Command failed: start wallet-password storage-password'), {
      code: 1,
      cmd: 'start wallet-password storage-password'
    });
    execFileMock.mockImplementation((_file, _args, callback) => {
      callback(failure, '', '');
    });

    const error = await service.walletProvision(payload).catch((caught) => caught);

    expect(error).toBeInstanceOf(RpcException);
    const visible = [error.message, JSON.stringify(error), JSON.stringify(loggerMock.log.mock.calls)]
      .concat(JSON.stringify(loggerMock.error.mock.calls))
      .join();
    expect(visible).toContain('code: 1');
    expect(visible).not.toContain('wallet-password');
    expect(visible).not.toContain('storage-password');
  });
});
