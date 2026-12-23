import { AgentSpinUpStatus, AgentType, ORG_AGENT_MIGRATION_FROZEN_STATUSES, PrismaTables } from '@credebl/enum/enum';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  ICreateOrgAgent,
  ILedgers,
  IOrgAgent,
  IOrgAgentsResponse,
  IOrgLedgers,
  IStoreDidDetails,
  IStoreOrgAgentDetails,
  LedgerNameSpace,
  OrgDid
} from '../interface/agent-service.interface';
/* eslint-disable camelcase */
import {
  Prisma,
  ledgerConfig,
  ledgers,
  org_agents,
  org_agents_type,
  org_dids,
  organisation,
  platform_config,
  user
} from '@prisma/client';

import { PrismaService } from '@credebl/prisma-service';
import { ResponseMessages } from '@credebl/common/response-messages';

@Injectable()
export class AgentServiceRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger
  ) {}

  /**
   * Get platform config details
   * @returns
   */
  // eslint-disable-next-line camelcase
  async getPlatformConfigDetails(): Promise<platform_config> {
    try {
      return this.prisma.platform_config.findFirst();
    } catch (error) {
      this.logger.error(`[getPlatformConfigDetails] - error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getLedgerConfigByOrgId(): Promise<ledgerConfig[]> {
    try {
      const ledgerConfigData = await this.prisma.ledgerConfig.findMany();
      return ledgerConfigData;
    } catch (error) {
      this.logger.error(`[getGenesisUrl] - get genesis URL: ${JSON.stringify(error)}`);
      throw error;
    }
  }
  /**
   * Get genesis url
   * @param id
   * @returns
   */
  async getGenesisUrl(ledgerId: string[]): Promise<ledgers[]> {
    try {
      const genesisData = await this.prisma.ledgers.findMany({
        where: {
          id: {
            in: ledgerId
          }
        }
      });

      return genesisData;
    } catch (error) {
      this.logger.error(`[getGenesisUrl] - get genesis URL: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Get organization details
   * @param id
   * @returns
   */
  async getOrgDetails(id: string): Promise<organisation> {
    try {
      if (id) {
        const oranizationDetails = await this.prisma.organisation.findUnique({
          where: {
            id
          }
        });
        return oranizationDetails;
      }
    } catch (error) {
      this.logger.error(`[getOrgDetails] - get organization details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  async createOrgAgent(agentSpinUpStatus: number, userId: string, orgId: string): Promise<ICreateOrgAgent> {
    try {
      return this.prisma.org_agents.create({
        data: {
          agentSpinUpStatus,
          createdBy: userId,
          lastChangedBy: userId,
          orgId
        },
        select: {
          id: true
        }
      });
    } catch (error) {
      this.logger.error(`[createOrgAgent] - create agent details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  async removeOrgAgent(id: string): Promise<void> {
    try {
      if (id) {
        await this.prisma.org_agents.delete({
          where: {
            id
          }
        });
      }
    } catch (error) {
      this.logger.error(`[removeOrgAgent] - remove org agent details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  async getAgentDetailsByOrgId(orgId: string): Promise<org_agents> {
    try {
      const agentDetails = await this.prisma.org_agents.findFirst({
        where: {
          orgId
        }
      });
      return agentDetails;
    } catch (error) {
      this.logger.error(`[getAgentDetailsByOrgId] - get agent details by orgId: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Store agent details
   * @param storeAgentDetails
   * @returns
   */
  // eslint-disable-next-line camelcase
  async storeOrgAgentDetails(storeOrgAgentDetails: IStoreOrgAgentDetails): Promise<{
    orgId: string;
    agentSpinUpStatus: number;
    agentEndPoint: string;
    tenantId: string;
    walletName: string;
    id: string;
  }> {
    try {
      const { id, orgId, did, userId, ledgerId, didDoc, ...commonFields } = storeOrgAgentDetails;
      const firstLedgerId = Array.isArray(ledgerId) ? ledgerId[0] : null;
      const data = {
        ...commonFields,
        orgId,
        ledgerId: firstLedgerId,
        createdBy: userId,
        lastChangedBy: userId,
        didDocument: didDoc,
        orgDid: did
      };

      // eslint-disable-next-line camelcase
      const query = id
        ? this.prisma.org_agents.update({
            where: { id },
            data,
            select: {
              id: true,
              orgId: true,
              agentSpinUpStatus: true,
              agentEndPoint: true,
              tenantId: true,
              walletName: true
            }
          })
        : this.prisma.org_agents.create({
            data,
            select: {
              id: true,
              orgId: true,
              agentSpinUpStatus: true,
              agentEndPoint: true,
              tenantId: true,
              walletName: true
            }
          });

      return query;
    } catch (error) {
      this.logger.error(`[storeAgentDetails] - store agent details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Store DID details
   * @param storeDidDetails
   * @returns did details
   */
  // eslint-disable-next-line camelcase
  async storeDidDetails(storeDidDetails: IStoreDidDetails): Promise<org_dids> {
    try {
      const { orgId, did, didDocument, isPrimaryDid, userId, orgAgentId } = storeDidDetails;

      return this.prisma.org_dids.create({
        data: {
          orgId,
          did,
          didDocument,
          isPrimaryDid,
          createdBy: userId,
          lastChangedBy: userId,
          orgAgentId
        }
      });
    } catch (error) {
      this.logger.error(`[storeDidDetails] - Store DID details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Atomically persist a created DID together with the related org_agents updates.
   * Wrapping these writes in a single transaction prevents partial/inconsistent state (e.g. a DID
   * row stored in org_dids while org_agents is never updated) when one write fails after a
   * successful blockchain write. The agent-controller HTTP call and the read-only ledger lookup are
   * intentionally performed by the caller BEFORE this transaction - never inside it.
   *
   * Idempotent retry: when `existingDid` is supplied the DID was already stored by a prior attempt,
   * so we update that row instead of inserting and still apply the org_agents/spin-up updates the
   * earlier run may have failed to commit - reconciling partial state rather than failing.
   */
  // eslint-disable-next-line camelcase
  async persistDidWithUpdates(params: {
    createdDidDetails: IStoreDidDetails;
    existingDid: OrgDid | null;
    ledgerId: string | null;
    updateSpinupStatus: boolean;
  }): Promise<org_dids> {
    const { createdDidDetails, existingDid, ledgerId, updateSpinupStatus } = params;
    const { orgId, did, didDocument, isPrimaryDid, userId, orgAgentId } = createdDidDetails;
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Demote only the *other* DIDs so re-asserting an existing primary DID on retry does not
        // flip itself off. The partial unique index on org_dids(orgId) WHERE isPrimaryDid is the
        // DB-level backstop: two concurrent primary creations can't both end up live - the second
        // commit fails with a unique violation.
        if (isPrimaryDid) {
          await tx.org_dids.updateMany({ where: { orgId, NOT: { did } }, data: { isPrimaryDid: false } });
        }

        const storedDid = existingDid
          ? await tx.org_dids.update({
              where: { id: existingDid.id },
              data: { isPrimaryDid, didDocument, lastChangedBy: userId }
            })
          : await tx.org_dids.create({
              data: {
                orgId,
                did,
                didDocument,
                isPrimaryDid,
                createdBy: userId,
                lastChangedBy: userId,
                orgAgentId
              }
            });

        // Collapse the related org_agents writes into a single update - they all target the same
        // org_agents row (where: { orgId }), so one round-trip is enough.
        const orgAgentData = {
          ...(isPrimaryDid && storedDid.did && storedDid.didDocument
            ? { orgDid: storedDid.did, didDocument: storedDid.didDocument }
            : {}),
          ...(isPrimaryDid && ledgerId ? { ledgerId } : {}),
          ...(updateSpinupStatus ? { agentSpinUpStatus: AgentSpinUpStatus.DID_CREATED } : {})
        };
        if (0 < Object.keys(orgAgentData).length) {
          await tx.org_agents.update({ where: { orgId }, data: orgAgentData });
        }

        return storedDid;
      });
    } catch (error) {
      this.logger.error(`[persistDidWithUpdates] - Persist DID details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Set primary DID
   * @param did
   * @returns did details
   */
  // eslint-disable-next-line camelcase
  async setPrimaryDid(orgDid: string, orgId: string, didDocument: Prisma.JsonValue): Promise<org_agents> {
    try {
      return await this.prisma.org_agents.update({
        where: {
          orgId
        },
        data: {
          orgDid,
          didDocument
        }
      });
    } catch (error) {
      this.logger.error(`[setprimaryDid] - Update DID details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Update agent spinup status
   * @param orgId
   */
  // eslint-disable-next-line camelcase
  // TODO: Combine these org_agents update functions into one common update method.
  async updateAgentSpinupStatus(orgId: string): Promise<org_agents> {
    try {
      return await this.prisma.org_agents.update({
        where: {
          orgId
        },
        data: {
          agentSpinUpStatus: AgentSpinUpStatus.DID_CREATED
        }
      });
    } catch (error) {
      this.logger.error(`[updateAgentSpinupStatus] - Update agent spinup status: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  // TODO: Combine these org_agents update functions into one common update method.
  async updateLedgerId(orgId: string, ledgerId: string): Promise<org_agents> {
    try {
      return await this.prisma.org_agents.update({
        where: {
          orgId
        },
        data: {
          ledgerId
        }
      });
    } catch (error) {
      this.logger.error(`[updateLedgerId] - Update ledgerId: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Get agent details
   * @param orgId
   * @returns
   */
  // eslint-disable-next-line camelcase
  async getAgentDetails(orgId: string): Promise<IOrgAgent> {
    try {
      if (orgId) {
        return this.prisma.org_agents.findUnique({
          where: {
            orgId
          },
          select: {
            agentSpinUpStatus: true
          }
        });
      }
    } catch (error) {
      this.logger.error(`[getAgentDetails] - get agent details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  async platformAdminAgent(platformOrg: string): Promise<IOrgAgentsResponse> {
    return this.prisma.organisation.findFirstOrThrow({
      where: {
        name: platformOrg
      },
      select: {
        // eslint-disable-next-line camelcase
        org_agents: {
          select: {
            agentSpinUpStatus: true,
            agentEndPoint: true,
            apiKey: true
          }
        }
      }
    });
  }

  async getAgentTypeDetails(): Promise<string> {
    try {
      const { id } = await this.prisma.agents_type.findFirstOrThrow({
        where: {
          agent: AgentType.AFJ
        }
      });
      return id;
    } catch (error) {
      this.logger.error(`[getAgentTypeDetails] - get org agent health details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getLedgerDetails(name: string[] | string): Promise<IOrgLedgers[]> {
    try {
      let whereClause;

      if (Array.isArray(name)) {
        whereClause = {
          name: {
            in: name
          }
        };
      } else {
        whereClause = {
          name
        };
      }

      const ledgersDetails = await this.prisma.ledgers.findMany({
        where: whereClause,
        select: {
          id: true
        }
      });
      return ledgersDetails;
    } catch (error) {
      this.logger.error(`[getLedgerDetails] - get ledger details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrgAgentTypeDetails(agentType: string): Promise<string> {
    try {
      const { id } = await this.prisma.org_agents_type.findFirstOrThrow({
        where: {
          agent: agentType
        }
      });
      return id;
    } catch (error) {
      this.logger.error(`[getOrgAgentTypeDetails] - get org agent type details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getPlatfomOrg(orgName: string): Promise<string> {
    try {
      const { id } = await this.prisma.organisation.findFirstOrThrow({
        where: {
          name: orgName
        }
      });
      return id;
    } catch (error) {
      this.logger.error(`[getPlatfomOrg] - get platform org details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getAgentType(id: string): Promise<string> {
    try {
      const { agent } = await this.prisma.agents_type.findUnique({
        where: {
          id
        }
      });
      return agent;
    } catch (error) {
      this.logger.error(`[getAgentType] - get agent type details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getAgentTypeId(agentType: string): Promise<string> {
    try {
      const { id } = await this.prisma.agents_type.findFirstOrThrow({
        where: {
          agent: agentType
        }
      });
      return id;
    } catch (error) {
      this.logger.error(`[getAgentType] - get agent type details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Get agent details
   * @param orgId
   * @returns Agent health details
   */
  // eslint-disable-next-line camelcase
  async getOrgAgentDetails(orgId: string): Promise<org_agents> {
    try {
      if (orgId) {
        const oranizationAgentDetails = await this.prisma.org_agents.findUnique({
          where: {
            orgId
          }
        });
        return oranizationAgentDetails;
      }
    } catch (error) {
      this.logger.error(`[getOrgAgentDetails] - get org agent health details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  async getOrgAgentType(orgAgentId: string): Promise<org_agents_type> {
    try {
      const orgAgent = await this.prisma.org_agents_type.findUnique({
        where: {
          id: orgAgentId
        }
      });

      return orgAgent;
    } catch (error) {
      this.logger.error(`[getOrgAgentType] - error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getPlatfomAdminUser(platformAdminUserEmail: string): Promise<user> {
    try {
      const platformAdminUser = await this.prisma.user.findUnique({
        where: {
          email: platformAdminUserEmail
        }
      });
      return platformAdminUser;
    } catch (error) {
      this.logger.error(`[getPlatfomAdminUser] - get platform admin user: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // eslint-disable-next-line camelcase
  async getAgentApiKey(orgId: string): Promise<org_agents> {
    try {
      if (orgId) {
        const agent = await this.prisma.org_agents.findUnique({
          where: {
            orgId
          }
        });
        return agent;
      }
    } catch (error) {
      this.logger.error(`[getAgentApiKey] - get api key: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getLedgerByNameSpace(indyNamespace: string): Promise<LedgerNameSpace> {
    try {
      if (indyNamespace) {
        const ledgerDetails = await this.prisma.ledgers.findFirstOrThrow({
          where: {
            indyNamespace
          }
        });
        return ledgerDetails;
      }
    } catch (error) {
      this.logger.error(`[getLedgerByNameSpace] - get indy ledger: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async hasActiveDesignation(orgId: string): Promise<boolean> {
    return 0 < (await this.prisma.foundational_designations.count({ where: { orgId, status: 'ACTIVE' } }));
  }

  async getOrgDid(orgId: string, isPrimaryDid?: boolean): Promise<OrgDid[]> {
    try {
      const whereClause: { orgId: string; isPrimaryDid?: boolean } = { orgId };
      if (isPrimaryDid) {
        whereClause.isPrimaryDid = isPrimaryDid;
      }

      const orgDids = await this.prisma.org_dids.findMany({
        where: whereClause
      });

      return orgDids;
    } catch (error) {
      this.logger.error(`[getOrgDid] - get org DID: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async updateIsPrimaryDid(orgId: string, isPrimaryDid: boolean): Promise<Prisma.BatchPayload> {
    try {
      const updateOrgDid = await this.prisma.org_dids.updateMany({
        where: {
          orgId
        },
        data: {
          isPrimaryDid
        }
      });
      return updateOrgDid;
    } catch (error) {
      this.logger.error(`[getOrgDid] - get org DID: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async deleteOrgAgentByOrg(orgId: string): Promise<{
    orgDid: Prisma.BatchPayload;
    agentInvitation: Prisma.BatchPayload;
    // eslint-disable-next-line camelcase
    deleteOrgAgent: org_agents;
  }> {
    const tablesToCheck = [
      `${PrismaTables.CONNECTIONS}`,
      `${PrismaTables.CREDENTIALS}`,
      `${PrismaTables.PRESENTATIONS}`
    ];

    try {
      return await this.prisma.$transaction(async (prisma) => {
        const referenceCounts = await Promise.all(
          tablesToCheck.map((table) => prisma[table].count({ where: { orgId } }))
        );

        referenceCounts.forEach((count, index) => {
          if (0 < count) {
            throw new ConflictException(`Organization ID ${orgId} is referenced in the table ${tablesToCheck[index]}`);
          }
        });

        // Concurrently delete related records
        const [orgDid, agentInvitation] = await Promise.all([
          prisma.org_dids.deleteMany({ where: { orgId } }),
          prisma.agent_invitations.deleteMany({ where: { orgId } })
        ]);

        // Delete the organization agent
        const deleteOrgAgent = await prisma.org_agents.delete({ where: { orgId } });

        return { orgDid, agentInvitation, deleteOrgAgent };
      });
    } catch (error) {
      this.logger.error(`[deleteOrgAgentByOrg] - Error deleting org agent record: ${error.message}`);
      throw error;
    }
  }

  async deleteOrgAgentById(id: string): Promise<void> {
    try {
      await this.prisma.org_agents.delete({ where: { id } });
    } catch (error) {
      this.logger.error(`[deleteOrgAgentById] - Error deleting org agent record by id: ${error.message}`);
      throw error;
    }
  }

  async getLedger(name: string): Promise<ILedgers> {
    try {
      const ledgerData = await this.prisma.ledgers.findFirstOrThrow({
        where: {
          name
        }
      });
      return ledgerData;
    } catch (error) {
      this.logger.error(`[getLedger] - get org ledger: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * update tenant token
   * @param orgId
   * @param token
   * @returns updated org_agents
   * @throws NotFoundException if the orgId does not exist
   * @throws Error if there is an issue updating the org_agents
   */
  // eslint-disable-next-line camelcase
  async updateTenantToken(orgId: string, token: string): Promise<org_agents> {
    try {
      const updatedAgent = await this.prisma.org_agents.update({
        where: {
          orgId
        },
        data: {
          apiKey: token
        }
      });

      return updatedAgent;
    } catch (error) {
      this.logger.error(`[updateTenantToken] - Update tenant records details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   * Compare-and-set write for setDedicatedAgentToken: only persists the verified token if the row
   * still matches the endpoint/type it was verified against, so a concurrent storeOrgAgentDetails
   * cannot land a token verified against the old agent on the new one.
   * @throws ConflictException if no row matched (the row changed, or orgId does not exist)
   */
  async updateVerifiedTenantToken(
    orgId: string,
    expectedAgentEndPoint: string,
    expectedOrgAgentTypeId: string,
    token: string,
    lastChangedBy: string
  ): Promise<void> {
    try {
      const { count } = await this.prisma.org_agents.updateMany({
        where: {
          orgId,
          agentEndPoint: expectedAgentEndPoint,
          orgAgentTypeId: expectedOrgAgentTypeId
        },
        data: {
          apiKey: token,
          lastChangedBy,
          lastChangedDateTime: new Date()
        }
      });

      if (1 !== count) {
        throw new ConflictException(ResponseMessages.agent.error.agentRowChanged);
      }
    } catch (error) {
      // Never JSON.stringify the raw error: token is not on this path, but keep the convention.
      this.logger.error(`[updateVerifiedTenantToken] - ${error instanceof Error ? error.message : 'update failed'}`);
      throw error;
    }
  }

  async isOrgAgentMigrationFrozen(orgId: string): Promise<boolean> {
    const frozen = await this.prisma.org_agent_migrations.findFirst({
      where: { orgId, status: { in: [...ORG_AGENT_MIGRATION_FROZEN_STATUSES] } },
      select: { id: true }
    });
    return Boolean(frozen);
  }

  /**
   * Compare-and-set cutover of the same org_agents row from SHARED to DEDICATED (ADR-WM-009). Matches on
   * the shared row it was prepared against, so a concurrent change can never be overwritten.
   * @throws ConflictException if no row matched
   */
  async migrateOrgAgentToDedicated(params: {
    orgId: string;
    expectedAgentEndPoint: string;
    expectedTenantId: string;
    sharedOrgAgentTypeId: string;
    dedicatedOrgAgentTypeId: string;
    agentEndPoint: string;
    encryptedToken: string;
    walletName: string;
    lastChangedBy: string;
  }): Promise<void> {
    try {
      const { count } = await this.prisma.org_agents.updateMany({
        where: {
          orgId: params.orgId,
          orgAgentTypeId: params.sharedOrgAgentTypeId,
          agentEndPoint: params.expectedAgentEndPoint,
          tenantId: params.expectedTenantId
        },
        data: {
          orgAgentTypeId: params.dedicatedOrgAgentTypeId,
          agentEndPoint: params.agentEndPoint,
          apiKey: params.encryptedToken,
          tenantId: null,
          walletName: params.walletName,
          lastChangedBy: params.lastChangedBy,
          lastChangedDateTime: new Date()
        }
      });

      if (1 !== count) {
        throw new ConflictException(ResponseMessages.agent.error.agentRowChangedDuringMigration);
      }
    } catch (error) {
      this.logger.error(`[migrateOrgAgentToDedicated] - ${error instanceof Error ? error.message : 'update failed'}`);
      throw error;
    }
  }
}
