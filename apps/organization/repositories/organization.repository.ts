/* eslint-disable prefer-destructuring */
/* eslint-disable camelcase */

import { ConflictException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import {
  IAllOrgsNameId,
  IDeleteOrganization,
  IOrganization,
  IOrganizationDashboard,
  IOrganizationInvitations
} from '@credebl/common/interfaces/organization.interface';
import {
  IDidDetails,
  IDidList,
  IGetDids,
  IGetOrgById,
  IGetOrganization,
  ILedgerDetails,
  ILedgerNameSpace,
  IOrgDetails,
  IOrgRoleDetails,
  IPrimaryDidDetails,
  IUpdateOrganization,
  OrgInvitation
} from '../interfaces/organization.interface';
import { Invitation, ORG_AGENT_MIGRATION_TERMINAL_STATUSES, PrismaTables, SortValue } from '@credebl/enum/enum';
// eslint-disable-next-line camelcase
import {
  Prisma,
  agent_invitations,
  org_agents,
  org_invitations,
  org_roles,
  organisation,
  user,
  user_org_roles
} from '@prisma/client';

import { CreateOrganizationDto } from '../dtos/create-organization.dto';
import { append } from '@credebl/audit-chain';
import { memberInvitationAuditEntry } from '../src/member-invitation-audit';
import { IOrgRoles } from 'libs/org-roles/interfaces/org-roles.interface';
import { OrgRoles } from 'libs/org-roles/enums';
import { PrismaService } from '@credebl/prisma-service';
import { ResponseMessages } from '@credebl/common/response-messages';
import { UserOrgRolesService } from '@credebl/user-org-roles';

// Above Prisma's 5 s default: an acceptance waits on Keycloak, and a reject or revoke may wait on that acceptance's row lock.
export const INVITATION_ANSWER_TX_TIMEOUT_MS = 15_000;

@Injectable()
export class OrganizationRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
    private readonly userOrgRoleService: UserOrgRolesService
  ) {}

  async getPlatformConfigDetails(): Promise<object> {
    try {
      const platformConfigdetails = await this.prisma.platform_config.findMany();
      return platformConfigdetails;
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   *
   * @param name
   * @returns Organization exist details
   */

  async checkOrganizationNameExist(name: string): Promise<organisation> {
    try {
      return this.prisma.organisation.findFirst({
        where: {
          name
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // Uses the database's own name key, so the API refuses exactly the names the reserved-name trigger refuses.
  async isReservedOrganisationName(name: string, excludeOrgId?: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "organisation"
      WHERE "isProtected"
        AND organisation_name_key("name") = organisation_name_key(${name})
        AND "id"::text <> ${excludeOrgId ?? ''}
      LIMIT 1`;
    return 0 < rows.length;
  }

  async checkOrganizationSlugExist(orgSlug: string): Promise<organisation> {
    try {
      return this.prisma.organisation.findUnique({
        where: {
          orgSlug
        }
      });
    } catch (error) {
      this.logger.error(`error in checkOrganizationSlugExist: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   *
   * @body CreateOrganizationDto
   * @returns create Organization
   */

  async createOrganization(
    createOrgDto: CreateOrganizationDto,
    linkInvitation?: (tx: Prisma.TransactionClient, orgId: string) => Promise<void>
  ): Promise<organisation> {
    try {
      const data = {
        name: createOrgDto.name,
        logoUrl: createOrgDto.logo,
        description: createOrgDto.description,
        website: createOrgDto.website,
        orgSlug: createOrgDto.orgSlug,
        publicProfile: false,
        registrationNumber: createOrgDto.registrationNumber,
        countryId: createOrgDto.countryId,
        cityId: createOrgDto.cityId,
        stateId: createOrgDto.stateId,
        createdBy: createOrgDto.createdBy,
        lastChangedBy: createOrgDto.lastChangedBy
      };
      if (!linkInvitation) {
        return await this.prisma.organisation.create({ data });
      }
      // One transaction, so an organisation never exists without the invitation that allowed it.
      return await this.prisma.$transaction(async (tx) => {
        const org = await tx.organisation.create({ data });
        await linkInvitation(tx, org.id);
        return org;
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   *
   * @body updateOrgDto
   * @returns update Organization
   */

  async updateOrganization(updateOrgDto: IUpdateOrganization): Promise<organisation> {
    try {
      return this.prisma.organisation.update({
        where: {
          id: String(updateOrgDto.orgId)
        },
        data: {
          name: updateOrgDto.name,
          logoUrl: updateOrgDto.logo,
          description: updateOrgDto.description,
          website: updateOrgDto.website,
          orgSlug: updateOrgDto.orgSlug,
          publicProfile: updateOrgDto.isPublic,
          lastChangedBy: updateOrgDto.userId,
          countryId: updateOrgDto.countryId,
          stateId: updateOrgDto.stateId,
          cityId: updateOrgDto.cityId
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getMarketplaceMaxUsers(orgId: string): Promise<number | null> {
    const subscription = await this.prisma.marketplace_subscription.findFirst({
      where: {
        orgId,
        deletedAt: null
      },
      orderBy: {
        createDateTime: 'desc'
      },
      select: {
        offerId: true,
        planId: true
      }
    });

    if (!subscription) {
      return null;
    }

    const plan = await this.prisma.marketplace_plan.findUnique({
      where: {
        offerId_planId: {
          offerId: subscription.offerId,
          planId: subscription.planId
        }
      },
      select: {
        maxUsers: true
      }
    });

    return plan?.maxUsers ?? null;
  }

  async getMarketplaceMaxOrganizationsByUser(userId: string): Promise<number | null> {
    const subscription = await this.prisma.marketplace_subscription.findFirst({
      where: {
        localUserId: userId,
        deletedAt: null
      },
      orderBy: {
        createDateTime: 'desc'
      },
      select: {
        offerId: true,
        planId: true
      }
    });

    if (!subscription) {
      return null;
    }

    const plan = await this.prisma.marketplace_plan.findUnique({
      where: {
        offerId_planId: {
          offerId: subscription.offerId,
          planId: subscription.planId
        }
      },
      select: {
        maxOrganizations: true
      }
    });

    return plan?.maxOrganizations ?? null;
  }

  async getOrganizationUserCount(orgId: string): Promise<number> {
    const users = await this.prisma.user_org_roles.findMany({
      where: {
        orgId
      },
      distinct: ['userId'],
      select: {
        userId: true
      }
    });

    return users.length;
  }

  async getPendingOrganizationInvitationCount(orgId: string): Promise<number> {
    return this.prisma.org_invitations.count({
      where: {
        orgId,
        status: Invitation.PENDING
      }
    });
  }

  async getAgentInvitationDetails(orgId: string): Promise<agent_invitations> {
    try {
      const response = await this.prisma.agent_invitations.findUnique({
        where: {
          id: orgId
        }
      });
      return response;
    } catch (error) {
      this.logger.error(`error in getting agent invitation details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async updateConnectionInvitationDetails(orgId: string, connectionInvitation: string): Promise<Prisma.BatchPayload> {
    try {
      const temp = await this.prisma.agent_invitations.updateMany({
        where: { orgId },
        data: {
          connectionInvitation
        }
      });
      return temp;
    } catch (error) {
      this.logger.error(`Error in updating connection invitation details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   *
   * @body userOrgRoleDto
   * @returns create userOrgRole
   */

  // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
  async createUserOrgRole(userOrgRoleDto): Promise<user_org_roles> {
    try {
      return this.prisma.user_org_roles.create({
        data: {
          userId: userOrgRoleDto.userId,
          orgRoleId: userOrgRoleDto.orgRoleId,
          orgId: userOrgRoleDto.orgId
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  /**
   *
   * @body sendInvitationDto
   * @returns orgInvitaionDetails
   */

  async createSendInvitation(
    email: string,
    orgId: string,
    userId: string,
    orgRoleId: string[]
  ): Promise<org_invitations> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.org_invitations.create({
          data: {
            email,
            user: { connect: { id: userId } },
            organisation: { connect: { id: orgId } },
            orgRoles: orgRoleId,
            status: Invitation.PENDING,
            createdBy: userId,
            lastChangedBy: userId
          }
        });
        await append(tx, memberInvitationAuditEntry('SENT', created, userId, { orgRoleIds: orgRoleId }));
        return created;
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   *
   * @param orgId
   * @returns OrganizationDetails
   */

  async getOrganizationDetails(orgId: string): Promise<organisation> {
    try {
      if (!orgId) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
      }
      const orgDetails = await this.prisma.organisation.findFirst({
        where: {
          id: orgId
        }
      });

      return orgDetails;
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  async getOrganizationOwnerDetails(orgId: string, role: string): Promise<IOrganization> {
    try {
      return this.prisma.organisation.findFirstOrThrow({
        where: {
          id: orgId
        },
        include: {
          userOrgRoles: {
            where: {
              orgRole: {
                name: role
              }
            },
            include: {
              user: {
                select: {
                  email: true,
                  username: true,
                  id: true,
                  firstName: true,
                  lastName: true,
                  isEmailVerified: true
                }
              },
              orgRole: true
            }
          }
        }
      });
    } catch (error) {
      this.logger.error(`error in getOrganizationOwnerDetails: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getAllOrgInvitations(
    email: string,
    status: string,
    pageNumber: number,
    pageSize: number,
    search = ''
  ): Promise<IOrganizationInvitations> {
    this.logger.log(search);
    const query = {
      email,
      status
    };
    return this.getOrgInvitationsPagination(query, pageNumber, pageSize);
  }

  async updateOrganizationById(data: object, orgId: string, onlyIf: { idpId?: null } = {}): Promise<organisation> {
    try {
      const orgDetails = await this.prisma.organisation.update({
        where: { ...onlyIf, id: orgId },
        data
      });
      return orgDetails;
    } catch (error) {
      this.logger.error(`Error in updateOrganizationById: ${error.message}`);
      throw error;
    }
  }

  async getOrgInvitations(queryObject: object): Promise<org_invitations[]> {
    try {
      return this.prisma.org_invitations.findMany({
        where: {
          ...queryObject
        },
        include: {
          organisation: true
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  async getOrgInvitationsCount(orgId: string): Promise<number> {
    try {
      return this.prisma.org_invitations.count({
        where: {
          orgId
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  async getOrgInvitationsPagination(
    queryObject: object,
    pageNumber: number,
    pageSize: number
  ): Promise<IOrganizationInvitations> {
    try {
      const result = await this.prisma.$transaction([
        this.prisma.org_invitations.findMany({
          where: {
            ...queryObject
          },
          select: {
            id: true,
            orgId: true,
            email: true,
            userId: true,
            status: true,
            createDateTime: true,
            createdBy: true,
            organisation: {
              select: {
                id: true,
                name: true,
                logoUrl: true
              }
            },
            orgRoles: true
          },
          take: pageSize,
          skip: (pageNumber - 1) * pageSize,
          orderBy: {
            createDateTime: 'desc'
          }
        }),
        this.prisma.org_invitations.count({
          where: {
            ...queryObject
          }
        })
      ]);

      const invitations = result[0];
      const totalCount = result[1];
      const totalPages = Math.ceil(totalCount / pageSize);

      return { totalPages, invitations };
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  async getInvitationsByOrgId(
    orgId: string,
    pageNumber: number,
    pageSize: number,
    search = ''
  ): Promise<IOrganizationInvitations> {
    try {
      const query = {
        orgId,
        OR: [
          { email: { contains: search, mode: 'insensitive' } },
          { status: { contains: search, mode: 'insensitive' } }
        ]
      };

      return this.getOrgInvitationsPagination(query, pageNumber, pageSize);
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getUser(id: string): Promise<user> {
    try {
      const getUserById = await this.prisma.user.findUnique({
        where: {
          id
        }
      });
      return getUserById;
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrganization(queryObject: object): Promise<IGetOrgById> {
    try {
      return this.prisma.organisation.findFirst({
        where: {
          ...queryObject
        },
        select: {
          id: true,
          name: true,
          description: true,
          orgSlug: true,
          logoUrl: true,
          website: true,
          publicProfile: true,
          cityId: true,
          countryId: true,
          stateId: true,
          schema: {
            select: {
              id: true,
              name: true
            }
          },
          userOrgRoles: {
            select: {
              orgRole: true
            }
          },
          org_agents: {
            select: {
              id: true,
              orgDid: true,
              didDocument: true,
              walletName: true,
              agentEndPoint: true,
              agentSpinUpStatus: true,
              agentsTypeId: true,
              orgAgentTypeId: true,
              createDateTime: true,
              tenantId: true,
              agent_invitations: {
                where: {
                  multiUse: true
                },
                orderBy: {
                  lastChangedDateTime: SortValue.DESC
                },
                take: 1,
                select: {
                  id: true,
                  connectionInvitation: true,
                  multiUse: true
                }
              },
              org_agent_type: true,
              ledgers: {
                select: {
                  id: true,
                  name: true,
                  networkType: true
                }
              }
            }
          }
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  async getOrgDashboard(orgId: string): Promise<IOrganizationDashboard> {
    const query = {
      where: {
        orgId
      }
    };

    try {
      const usersCount = await this.prisma.user.count({
        where: {
          userOrgRoles: {
            some: {
              orgId
            }
          }
        }
      });

      const schemasCount = await this.prisma.schema.count({
        where: {
          orgId,
          isSchemaArchived: false
        }
      });

      const credentialsCount = await this.prisma.credentials.count({
        ...query
      });

      const presentationsCount = await this.prisma.presentations.count({
        ...query
      });

      return {
        usersCount,
        schemasCount,
        credentialsCount,
        presentationsCount
      };
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /**
   *
   * @param id
   * @returns Invitation details
   */
  async getInvitationById(id: string): Promise<org_invitations> {
    try {
      return this.prisma.org_invitations.findUnique({
        where: {
          id
        },
        include: {
          organisation: true
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getUnregisteredClientOrgs(): Promise<organisation[]> {
    try {
      const recordsWithNullIdpId = await this.prisma.organisation.findMany({
        where: {
          idpId: null
        },
        include: {
          userOrgRoles: {
            include: {
              user: {
                select: {
                  email: true,
                  username: true,
                  id: true,
                  keycloakUserId: true,
                  isEmailVerified: true
                }
              },
              orgRole: true
            }
          }
        }
      });

      return recordsWithNullIdpId;
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  /** Moves the invitation on only from the status it was read in, so a concurrent answer is refused. */
  private async answerOrgInvitation(
    tx: Prisma.TransactionClient,
    invitation: org_invitations,
    status: Invitation,
    userId: string
  ): Promise<void> {
    const { count } = await tx.org_invitations.updateMany({
      where: { id: invitation.id, status: invitation.status },
      data: { status, lastChangedBy: userId, lastChangedDateTime: new Date() }
    });
    if (1 !== count) {
      throw new ConflictException(ResponseMessages.organisation.error.invitationAlreadyAnswered);
    }
  }

  /** Status, member roles, any identity-provider grant and the audit record are saved together or not at all. */
  async acceptOrgInvitation(
    invitation: org_invitations,
    userId: string,
    roles: { roleId: string; idpRoleId?: string }[],
    grantIdpRoles?: () => Promise<void>
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await this.answerOrgInvitation(tx, invitation, Invitation.ACCEPTED, userId);
        for (const { roleId, idpRoleId } of roles) {
          await tx.user_org_roles.create({
            data: {
              orgRole: { connect: { id: roleId } },
              user: { connect: { id: userId } },
              organisation: { connect: { id: invitation.orgId } },
              ...(idpRoleId ? { idpRoleId } : {})
            }
          });
        }
        // After the claim, so a revoked or answered invitation never reaches Keycloak; before append(), which must be last.
        if (grantIdpRoles) {
          await grantIdpRoles();
        }
        await append(
          tx,
          memberInvitationAuditEntry('ACCEPTED', invitation, userId, { orgRoleIds: roles.map((r) => r.roleId) })
        );
      },
      { timeout: INVITATION_ANSWER_TX_TIMEOUT_MS }
    );
  }

  async rejectOrgInvitation(invitation: org_invitations, userId: string): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await this.answerOrgInvitation(tx, invitation, Invitation.REJECTED, userId);
        await append(tx, memberInvitationAuditEntry('REJECTED', invitation, userId));
      },
      { timeout: INVITATION_ANSWER_TX_TIMEOUT_MS }
    );
  }

  async getOrganizations(
    queryObject: object,
    filterOptions: object,
    pageNumber: number,
    pageSize: number,
    role?: string,
    userId?: string,
    allOrganisations = false
  ): Promise<IGetOrganization> {
    try {
      const sortByName = SortValue.DESC;
      // Every organisation when allOrganisations is set (a platform admin), otherwise only those
      // the user holds a role in. The selected userOrgRoles still list only the user's own roles, and the service
      // trims an organisation the admin holds none in to its directory entry.
      const membership = allOrganisations
        ? {}
        : {
            userOrgRoles: {
              some: {
                orgRole: {
                  name: role
                },
                userId
              }
            }
          };
      const result = await this.prisma.$transaction([
        this.prisma.organisation.findMany({
          where: {
            ...queryObject,
            ...membership
          },
          select: {
            id: true,
            name: true,
            description: true,
            logoUrl: true,
            orgSlug: true,
            createDateTime: true,
            countryId: true,
            stateId: true,
            cityId: true,
            appLaunchDetails: true,
            userOrgRoles: {
              where: {
                orgRole: {
                  name: role
                },
                ...filterOptions
              },
              select: {
                id: true,
                orgRole: {
                  select: {
                    id: true,
                    name: true,
                    description: true
                  }
                }
              }
            },
            org_agents: {
              select: {
                orgDid: true,
                tenantId: true
              }
            }
          },
          take: pageSize,
          skip: (pageNumber - 1) * pageSize,
          orderBy: {
            createDateTime: sortByName
          }
        }),
        this.prisma.organisation.count({
          where: {
            ...queryObject,
            ...membership
          }
        })
      ]);
      const organizations = result[0];
      const totalCount = result[1];
      const totalPages = Math.ceil(totalCount / pageSize);

      return { totalCount, totalPages, organizations };
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }

  async isPlatformAdmin(userId: string): Promise<boolean> {
    const count = await this.prisma.user_org_roles.count({
      where: { userId, orgRole: { name: OrgRoles.PLATFORM_ADMIN } }
    });
    return 0 < count;
  }

  async userOrganizationCount(userId: string): Promise<number> {
    const getOrgCount = await this.prisma.organisation.count({
      where: {
        userOrgRoles: {
          some: { userId }
        }
      }
    });
    return getOrgCount;
  }
  /**
   *
   * @param name
   * @returns Organization exist details
   */

  async checkOrganizationExist(name: string, orgId: string): Promise<organisation> {
    try {
      return this.prisma.organisation.findUnique({
        where: {
          id: orgId,
          name
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrgProfile(id: string): Promise<organisation> {
    try {
      return this.prisma.organisation.findUnique({
        where: {
          id
        }
      });
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw error;
    }
  }
  async getOrgAndOwnerUser(orgId: string): Promise<user_org_roles> {
    try {
      return this.prisma.user_org_roles.findFirst({
        where: {
          orgId,
          orgRole: {
            name: 'owner'
          }
        },
        include: {
          user: {
            select: {
              id: true,
              keycloakUserId: true
            }
          }
        }
      });
    } catch (error) {
      this.logger.error(`Error in fetch in organization with admin details`);
      throw error;
    }
  }
  async getCredDefByOrg(orgId: string): Promise<
    {
      tag: string;
      credentialDefinitionId: string;
      schemaLedgerId: string;
      revocable: boolean;
    }[]
  > {
    try {
      return this.prisma.credential_definition.findMany({
        where: {
          orgId
        },
        select: {
          tag: true,
          credentialDefinitionId: true,
          schemaLedgerId: true,
          revocable: true,
          createDateTime: true
        },
        orderBy: {
          createDateTime: 'desc'
        }
      });
    } catch (error) {
      this.logger.error(`Error in getting agent DID: ${error}`);
      throw error;
    }
  }

  async getAgentEndPoint(orgId: string): Promise<org_agents> {
    try {
      const agentDetails = await this.prisma.org_agents.findFirstOrThrow({
        where: {
          orgId
        }
      });

      if (!agentDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.notFound);
      }

      return agentDetails;
    } catch (error) {
      this.logger.error(`Error in get getAgentEndPoint: ${error.message} `);
      throw error;
    }
  }

  async getEcosystemIdsByTenantId(tenantId: string): Promise<string[]> {
    try {
      const orgAgent = await this.prisma.org_agents.findFirst({
        where: { tenantId },
        select: { orgId: true }
      });

      if (!orgAgent) {
        return [];
      }

      const ecosystemOrgs = await this.prisma.ecosystem_orgs.findMany({
        where: { orgId: orgAgent.orgId },
        select: { ecosystemId: true }
      });

      return ecosystemOrgs.map((e) => e.ecosystemId);
    } catch (error) {
      this.logger.error(`Error in getEcosystemIdsByTenantId: ${error.message}`);
      throw error;
    }
  }

  /**
   * Invitations that name this organisation as the one they brought on. Their rows are permanent control
   * evidence (FLOW-ONB-02 Annex C), so such an organisation is never deleted.
   */
  async countInvitationsNamingOrg(orgId: string): Promise<number> {
    return this.prisma.organisation_invitations.count({ where: { registeredOrgId: orgId } });
  }

  async hasActiveDesignation(orgId: string): Promise<boolean> {
    return 0 < (await this.prisma.foundational_designations.count({ where: { orgId, status: 'ACTIVE' } }));
  }

  /** Designations naming this organisation, in any state: the register keeps them for good (orgId is RESTRICT). */
  async countDesignationsNamingOrg(orgId: string): Promise<number> {
    return this.prisma.foundational_designations.count({ where: { orgId } });
  }

  async deleteOrg(id: string): Promise<{
    deletedUserActivity: Prisma.BatchPayload;
    deletedUserOrgRole: Prisma.BatchPayload;
    deletedOrgInvitations: Prisma.BatchPayload;
    deletedNotification: Prisma.BatchPayload;
    deleteOrg: IDeleteOrganization;
  }> {
    const tablesToCheck = [
      `${PrismaTables.ORG_DIDS}`,
      `${PrismaTables.AGENT_INVITATIONS}`,
      `${PrismaTables.CONNECTIONS}`,
      `${PrismaTables.CREDENTIALS}`,
      `${PrismaTables.PRESENTATIONS}`,
      `${PrismaTables.FILE_UPLOAD}`
    ];

    try {
      return await this.prisma.$transaction(async (prisma) => {
        // A move that is still running would carry on against an organisation that no longer exists.
        const activeMigrations = await prisma.org_agent_migrations.count({
          where: {
            orgId: id,
            status: { notIn: [...ORG_AGENT_MIGRATION_TERMINAL_STATUSES] }
          }
        });
        if (0 < activeMigrations) {
          throw new ConflictException(ResponseMessages.organisation.error.orgMigrationInProgress);
        }

        // Checked again here, in the deleting transaction, after deleteOrganization's early check.
        if (0 < (await prisma.organisation_invitations.count({ where: { registeredOrgId: id } }))) {
          throw new ConflictException(ResponseMessages.organisation.error.orgNamedByInvitation);
        }

        if (0 < (await prisma.foundational_designations.count({ where: { orgId: id } }))) {
          throw new ConflictException(ResponseMessages.organisation.error.orgNamedByDesignation);
        }

        // If an org_agents record exists, allow deletion only if it is an incomplete
        // orphan (no tenantId — wallet creation failed before Credo was called).
        // A fully provisioned wallet must be deleted via DELETE /orgs/:orgId/agents/wallet first.
        const orgAgent = await prisma.org_agents.findUnique({ where: { orgId: id } });
        if (orgAgent) {
          if (orgAgent.tenantId) {
            throw new ConflictException(`Organization ID ${id} is referenced in the table ${PrismaTables.ORG_AGENTS}`);
          }
          // Orphaned incomplete record — clean it up automatically
          await prisma.org_agents.delete({ where: { orgId: id } });
        }

        // Check for references in all other tables in parallel
        const referenceCounts = await Promise.all(
          tablesToCheck.map((table) => prisma[table].count({ where: { orgId: id } }))
        );

        referenceCounts.forEach((count, index) => {
          if (0 < count) {
            throw new ConflictException(`Organization ID ${id} is referenced in the table ${tablesToCheck[index]}`);
          }
        });

        const deletedNotification = await prisma.notification.deleteMany({ where: { orgId: id } });

        const deletedUserActivity = await prisma.user_activity.deleteMany({ where: { orgId: id } });

        const deletedUserOrgRole = await prisma.user_org_roles.deleteMany({ where: { orgId: id } });

        const deletedOrgInvitations = await prisma.org_invitations.deleteMany({ where: { orgId: id } });

        await this.prisma.schema.updateMany({
          where: { orgId: id },
          data: { orgId: null }
        });

        await this.prisma.credential_definition.updateMany({
          where: { orgId: id },
          data: { orgId: null }
        });

        // If no references are found, delete the organization
        const deleteOrg = await prisma.organisation.delete({ where: { id } });

        return { deletedUserActivity, deletedUserOrgRole, deletedOrgInvitations, deletedNotification, deleteOrg };
      });
      // return result;
    } catch (error) {
      this.logger.error(`Error in deleteOrg: ${error}`);
      throw error;
    }
  }

  /** FLOW-ORG-02 A1a: whether this invitation is a designation's handover, which only A3 revokes. */
  async isHandoverInvitation(invitationId: string): Promise<boolean> {
    const count = await this.prisma.foundational_designations.count({ where: { handoverInvitationId: invitationId } });
    return 0 < count;
  }

  /** Deletes a still-pending invitation; the audit record outlives the row. */
  async revokeOrgInvitation(invitation: org_invitations, userId: string): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        const { count } = await tx.org_invitations.deleteMany({
          where: { id: invitation.id, status: Invitation.PENDING }
        });
        if (1 !== count) {
          throw new ConflictException(ResponseMessages.organisation.error.invitationAlreadyAnswered);
        }
        await append(tx, memberInvitationAuditEntry('REVOKED', invitation, userId));
      },
      { timeout: INVITATION_ANSWER_TX_TIMEOUT_MS }
    );
  }

  // eslint-disable-next-line camelcase
  async getAllOrganizationDid(orgId: string): Promise<IDidList[]> {
    try {
      return this.prisma.org_dids.findMany({
        where: {
          orgId
        },
        select: {
          id: true,
          createDateTime: true,
          did: true,
          lastChangedDateTime: true,
          isPrimaryDid: true
        }
      });
    } catch (error) {
      this.logger.error(`error in getAllOrganizationDid: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // Demotes the org's previous primary DID (previousDidId) in the SAME transaction as promoting
  // the new one and updating org_agents -- previously, the demotion ran as its own separate write
  // (setPreviousDidFlase, now removed) BEFORE this transaction even started. If this transaction
  // then failed for any reason (an invalid row id, a uniqueness conflict, a transient DB error),
  // the org was left with the old DID already demoted and no replacement -- no primary DID at
  // all. All three writes now either all commit together or none do. See the #76 review.
  //
  // Demote must run before promote: org_dids_one_primary_per_org_unique (partial unique index on
  // orgId WHERE isPrimaryDid) is checked per-statement, so promoting first would briefly flag two
  // rows primary for the same org and throw P2002.
  async setOrgsPrimaryDid(primaryDidDetails: IPrimaryDidDetails): Promise<string> {
    try {
      const { did, didDocument, id, orgId, networkId, previousDidId } = primaryDidDetails;
      await this.prisma.$transaction([
        // Conditional: an org setting its very first primary DID has nothing to demote.
        ...(previousDidId
          ? [
              this.prisma.org_dids.update({
                where: {
                  id: previousDidId
                },
                data: {
                  isPrimaryDid: false
                }
              })
            ]
          : []),
        this.prisma.org_dids.update({
          where: {
            id
          },
          data: {
            isPrimaryDid: true
          }
        }),
        this.prisma.org_agents.update({
          where: {
            orgId
          },
          data: {
            orgDid: did,
            didDocument,
            ledgerId: networkId
          }
        })
      ]);
      return ResponseMessages.organisation.success.didDetails;
    } catch (error) {
      this.logger.error(`[setOrgsPrimaryDid] - Update DID details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // Scoped by orgId, not just did: setPrimaryDid's own caller-supplied `id` is validated against
  // this row's real id before it's ever used to update org_dids, so a did that genuinely belongs
  // to this org but an id that (by mistake or by a malicious caller) references a DIFFERENT org's
  // row is rejected instead of silently corrupting that other org's DID/ledger data. Scoping the
  // query itself by orgId (not relying solely on the separate ensureDidBelongsToOrg check) is the
  // same defense-in-depth this file already applies elsewhere. See the #76 review.
  // eslint-disable-next-line camelcase
  async getDidDetailsByDid(orgId: string, did: string): Promise<IDidDetails> {
    try {
      return this.prisma.org_dids.findFirstOrThrow({
        where: {
          orgId,
          did
        }
      });
    } catch (error) {
      this.logger.error(`[getDidDetailsByDid] - get DID details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  // excludeId is the row about to be promoted -- without excluding it, a pre-existing
  // "multi-primary-DID" corruption state (more than one org_dids row already flagged
  // isPrimaryDid: true for the org, e.g. the exact state the v2.2.0 runbook's DAT-1 step
  // remediates via this same endpoint) can return the TARGET row itself whenever it's already
  // flagged primary. setOrgsPrimaryDid would then run two org_dids.update({ where: { id } })
  // operations in the same $transaction -- one setting isPrimaryDid: true (the promotion), one
  // setting it false (the "demotion") -- and since Prisma's array $transaction runs sequentially,
  // the demotion wins, leaving the row org_agents now points at flagged NOT primary. See the #76
  // review.
  async getPerviousPrimaryDid(orgId: string, excludeId: string): Promise<IDidDetails | null> {
    try {
      return this.prisma.org_dids.findFirst({
        where: {
          orgId,
          isPrimaryDid: true,
          id: { not: excludeId }
        }
      });
    } catch (error) {
      this.logger.error(`[getPerviousPrimaryDid] - get DID details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getDids(orgId: string): Promise<IGetDids[]> {
    try {
      return this.prisma.org_dids.findMany({
        where: {
          orgId
        }
      });
    } catch (error) {
      this.logger.error(`[getDids] - get all DIDs: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrgInvitationsByOrg(orgId: string): Promise<OrgInvitation[]> {
    try {
      return this.prisma.org_invitations.findMany({
        where: {
          orgId
        }
      });
    } catch (error) {
      this.logger.error(`[getOrgInvitationsByOrg] - get organization invitations: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getNetworkByNameSpace(nameSpace: string): Promise<ILedgerNameSpace> {
    try {
      return this.prisma.ledgers.findFirstOrThrow({
        where: {
          indyNamespace: nameSpace
        }
      });
    } catch (error) {
      this.logger.error(`[getNetworkByIndyNameSpace] - get network by namespace: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getLedger(name: string): Promise<ILedgerDetails> {
    try {
      const ledgerData = await this.prisma.ledgers.findFirstOrThrow({
        where: {
          name
        }
      });
      return ledgerData;
    } catch (error) {
      this.logger.error(`[getLedger] - get ledger details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrgRole(id: string[]): Promise<IOrgRoleDetails[]> {
    try {
      const orgRoleData = await this.prisma.org_roles.findMany({
        where: {
          id: {
            in: id
          }
        }
      });
      return orgRoleData;
    } catch (error) {
      this.logger.error(`[getOrgRole] - get org role details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getUserOrgRole(userId: string, orgId: string): Promise<string[]> {
    try {
      const userOrgRoleDetails = await this.prisma.user_org_roles.findMany({
        where: {
          userId,
          orgId
        },
        select: {
          orgRoleId: true
        }
      });
      // Map the result to an array of orgRoleId
      const orgRoleIds = userOrgRoleDetails.map((role) => role.orgRoleId);

      return orgRoleIds;
    } catch (error) {
      this.logger.error(`[getUserOrgRole] - get user org role details: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getAgentTypeByAgentTypeId(orgAgentTypeId: string): Promise<string> {
    try {
      const { agent } = await this.prisma.org_agents_type.findFirst({
        where: {
          id: orgAgentTypeId
        }
      });

      return agent;
    } catch (error) {
      this.logger.error(`[getAgentTypeByAgentTypeId] - error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrgRoles(roleName: string): Promise<org_roles> {
    try {
      const orgRoleDetails = await this.prisma.org_roles.findFirstOrThrow({
        where: {
          name: roleName
        }
      });

      return orgRoleDetails;
    } catch (error) {
      this.logger.error(`[getOrgRoles] - error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getAllOrgRolesDetails(): Promise<IOrgRoles[]> {
    try {
      const orgRoleDetails = await this.prisma.org_roles.findMany();
      return orgRoleDetails;
    } catch (error) {
      this.logger.error(`[getAllOrgRolesDetails] - error: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getOrgRolesById(orgRoles: string[]): Promise<object[]> {
    try {
      const roleDetails = await this.prisma.org_roles.findMany({
        where: {
          id: {
            in: orgRoles
          }
        },
        select: {
          id: true,
          name: true,
          description: true
        }
      });
      return roleDetails;
    } catch (error) {
      this.logger.error(`[getOrgRolesById] - error: ${JSON.stringify(error)}`);
    }
  }

  async getOrganisationsByIds(organisationIds: string[]): Promise<object[]> {
    try {
      const organisations = await this.prisma.organisation.findMany({
        where: {
          id: {
            in: organisationIds
          }
        },
        select: {
          id: true,
          name: true,
          orgSlug: true
        }
      });

      return organisations;
    } catch (error) {
      this.logger.error(`Error fetching organisations: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async handleGetOrganisationData(data: { orgIds: string[]; search: string }): Promise<IOrgDetails> {
    try {
      const { orgIds, search } = data;

      // Fetch organisation data with optional search filtering
      const organisations = await this.prisma.organisation.findMany({
        where: {
          id: { in: orgIds },
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            // eslint-disable-next-line camelcase
            { org_agents: { some: { orgDid: { contains: search, mode: 'insensitive' } } } }
          ]
        },
        select: {
          id: true,
          name: true,
          orgSlug: true
        }
      });

      // Fetch org_agents data
      const orgAgents = await this.prisma.org_agents.findMany({
        where: {
          orgId: { in: orgIds },
          ...(search && { orgDid: { contains: search, mode: 'insensitive' } })
        }
      });

      const userOrgRoles = await this.prisma.user_org_roles.findMany({
        where: {
          orgId: { in: orgIds }
        }
      });

      return {
        organisations,
        orgAgents,
        userOrgRoles
      };
    } catch (error) {
      this.logger.error(`Error in handleGetOrganisationData: ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async getAllOrganizations(
    search: string,
    pageNumber: number,
    orgId: string,
    pageSize: number
  ): Promise<IAllOrgsNameId> {
    try {
      const result = await this.prisma.$transaction([
        this.prisma.organisation.findMany({
          where: {
            name: { contains: search, mode: 'insensitive' },
            id: { not: orgId }
          },
          take: pageSize,
          select: {
            id: true,
            name: true
          },
          skip: (pageNumber - 1) * pageSize,
          orderBy: {
            createDateTime: 'desc'
          }
        }),
        this.prisma.organisation.count({
          where: {
            name: { contains: search, mode: 'insensitive' }
          }
        })
      ]);

      const orgs = result[0];
      const totalCount = result[1];
      const totalPages = Math.ceil(totalCount / pageSize);

      return { totalPages, orgs };
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new InternalServerErrorException(error);
    }
  }
}
