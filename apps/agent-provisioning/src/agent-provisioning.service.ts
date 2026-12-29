import * as dotenv from 'dotenv';
import * as fs from 'fs';

import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import { AgentType } from '@credebl/enum/enum';
import { IWalletProvision } from './interface/agent-provisioning.interfaces';
import { RpcException } from '@nestjs/microservices';
import { execFile } from 'child_process';
import { buildSpinUpArguments, toSafeContainerName } from './agent-provisioning.helpers';

dotenv.config();

@Injectable()
export class AgentProvisioningService {
  constructor(private readonly logger: Logger) {}

  /**
   * Description: Wallet provision
   * @param payload
   * @returns Get DID and verkey
   */
  async walletProvision(payload: IWalletProvision): Promise<object> {
    try {
      const { orgId, agentType } = payload;
      if (agentType === AgentType.AFJ) {
        const containerName = toSafeContainerName(payload.containerName, orgId);
        const spinUpScript = process.cwd() + process.env.AFJ_AGENT_SPIN_UP;
        await new Promise<void>((resolve, reject) => {
          // No shell: values from the payload must never be interpreted as commands
          execFile(spinUpScript, buildSpinUpArguments(payload, containerName), (err, stdout, stderr) => {
            this.logger.log(`shell script output: ${stdout}`);
            if (stderr) {
              this.logger.log(`shell script error: ${stderr}`);
            }

            if (err) {
              // err.message and err.cmd hold the full argument list, passwords included
              const failure = `Agent provisioning script failed (code: ${err.code ?? 'none'}, signal: ${err.signal ?? 'none'})`;
              this.logger.error(failure);
              reject(new Error(failure));
              return;
            }

            resolve();
          });
        });

        const agentEndpointPath = `${process.cwd()}${process.env.AFJ_AGENT_ENDPOINT_PATH}${orgId}_${containerName}.json`;
        const agentEndPointExists = await this.checkFileExistence(agentEndpointPath);

        if (!agentEndPointExists) {
          this.logger.log('Agent endpoint file does not exist');
          throw new NotFoundException(`Agent endpoint file does not exist: ${agentEndpointPath}`);
        }

        this.logger.log('Agent endpoint file exists');
        const agentEndPoint = fs.readFileSync(agentEndpointPath, 'utf8');

        let parsedEndpoint;
        try {
          parsedEndpoint = JSON.parse(agentEndPoint);
        } catch (parseError) {
          this.logger.error(`Failed to parse agent endpoint file: ${parseError.message}`);
          throw new Error(`Invalid JSON in agent endpoint file: ${agentEndpointPath}`);
        }

        if (!parsedEndpoint.CONTROLLER_ENDPOINT) {
          this.logger.error('CONTROLLER_ENDPOINT key missing in agent endpoint file');
          throw new Error(`Missing CONTROLLER_ENDPOINT in: ${agentEndpointPath}`);
        }

        return {
          agentEndPoint: parsedEndpoint.CONTROLLER_ENDPOINT
        };
      } else if (agentType === AgentType.ACAPY) {
        // TODO: ACA-PY Agent Spin-Up
      }
    } catch (error) {
      this.logger.error(`[walletProvision] - error in wallet provision: ${JSON.stringify(error)}`);
      throw new RpcException(error);
    }
  }

  async checkFileExistence(filePath: string): Promise<boolean> {
    try {
      await fs.accessSync(filePath);
      return true; // File exists
    } catch (error) {
      return false; // File does not exist
    }
  }
}
