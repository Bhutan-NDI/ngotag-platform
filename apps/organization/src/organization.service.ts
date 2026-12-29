/* eslint-disable prefer-destructuring */
// eslint-disable-next-line camelcase
import { Prisma, RecordType, org_invitations, organisation, user } from '@prisma/client';
import {
  Injectable,
  Logger,
  ConflictException,
  InternalServerErrorException,
  HttpException,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  NotFoundException,
  Inject
} from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { CommonService, isValidWebhookUrl } from '@credebl/common';
import { resolveHttpStatus } from '@credebl/common/exception-normalisation';
import { INVITATION_ANSWER_TX_TIMEOUT_MS, OrganizationRepository } from '../repositories/organization.repository';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { OrgRolesService } from '@credebl/org-roles';
import { OrgRoles } from 'libs/org-roles/enums';
import { UserOrgRolesService } from '@credebl/user-org-roles';
import { ResponseMessages } from '@credebl/common/response-messages';
import { OrganizationInviteTemplate } from '../templates/organization-invitation.template';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { CreateOrganizationDto } from '../dtos/create-organization.dto';
import { BulkSendInvitationDto } from '../dtos/send-invitation.dto';
import { UpdateInvitationDto } from '../dtos/update-invitation.dt';
import { DidMethod, Invitation, Ledgers, PrismaTables, SessionType, TokenType, transition } from '@credebl/enum/enum';
import {
  IGetOrgById,
  IGetOrganization,
  IUpdateOrganization,
  IClientCredentials,
  ICreateConnectionUrl,
  IOrgRole,
  IDidList,
  IPrimaryDidDetails,
  IOrgDetails
} from '../interfaces/organization.interface';
import { UserActivityService } from '@credebl/user-activity';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { map } from 'rxjs/operators';
import { Cache } from 'cache-manager';
import { STORAGE_SERVICE, StorageService } from '@credebl/storage';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  IOrgCredentials,
  IOrganization,
  IOrganizationInvitations,
  IOrganizationDashboard,
  IDeleteOrganization,
  IOrgActivityCount,
  IAllOrgsNameId
} from '@credebl/common/interfaces/organization.interface';

import { ClientCredentialTokenPayloadDto } from '@credebl/client-registration/dtos/client-credential-token-payload.dto';
import { IAccessTokenData } from '@credebl/common/interfaces/interface';
import { IClientRoles } from '@credebl/client-registration/interfaces/client.interface';
import { HandoverAnswers } from './designations/handover-answers';
import { NdiAccessService } from './designations/ndi-access.service';
import { toRpc } from './organisation-invitations/organisation-invitations.controller';
import { toNumber } from '@credebl/common/cast.helper';
import { didLedgerNamespace } from '@credebl/common/common.utils';
import { UserActivityRepository } from 'libs/user-activity/repositories';
import { DeleteOrgInvitationsEmail } from '../templates/delete-organization-invitations.template';
import { IOrgRoles } from 'libs/org-roles/interfaces/org-roles.interface';
import { NATSClient } from '@credebl/common/NATSClient';
import { UserRepository } from 'apps/user/repositories/user.repository';
import * as jwt from 'jsonwebtoken';
import { ClientTokenDto } from '../dtos/client-token.dto';
import { EmailService } from '@credebl/common/email.service';
import { uuidRegex } from '@credebl/common/common.constant';

// Only the error's name is recorded: messages from Keycloak can carry URLs or user details.
const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'UnknownError');
// Shorter than the acceptance transaction, so a slow Keycloak fails the request before Prisma rolls back under it.
const KEYCLOAK_ROLE_GRANT_TIMEOUT_MS = INVITATION_ANSWER_TX_TIMEOUT_MS - 5_000;

@Injectable()
export class OrganizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commonService: CommonService,
    @Inject('NATS_CLIENT') private readonly organizationServiceProxy: ClientProxy,
    private readonly organizationRepository: OrganizationRepository,
    private readonly orgRoleService: OrgRolesService,
    private readonly userOrgRoleService: UserOrgRolesService,
    @Inject(STORAGE_SERVICE) private readonly storageService: StorageService,
    private readonly userActivityService: UserActivityService,
    private readonly logger: Logger,
    // TODO: Remove duplicate, unused variable
    @Inject(CACHE_MANAGER) private cacheService: Cache,
    private readonly clientRegistrationService: ClientRegistrationService,
    private readonly userActivityRepository: UserActivityRepository,
    private readonly natsClient: NATSClient,
    private readonly userRepository: UserRepository,
    private readonly emailService: EmailService,
    private readonly handovers: HandoverAnswers,
    private readonly ndiAccess: NdiAccessService
  ) {}

  async getPlatformConfigDetails(): Promise<object> {
    try {
      const getPlatformDetails = await this.organizationRepository.getPlatformConfigDetails();
      return getPlatformDetails;
    } catch (error) {
      this.logger.error(`In fetch getPlatformConfigDetails : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   *
   * @param registerOrgDto
   * @returns
   */

  // eslint-disable-next-line camelcase
  async createOrganization(
    createOrgDto: CreateOrganizationDto,
    userId: string,
    keycloakUserId: string,
    linkInvitation?: (tx: Prisma.TransactionClient, orgId: string) => Promise<void>
  ): Promise<organisation> {
    try {
      // Checked before anything is created; the notification service checks it again when it stores the address
      if (createOrgDto.notificationWebhook && !(await isValidWebhookUrl(createOrgDto.notificationWebhook)).isSafe) {
        throw new BadRequestException(ResponseMessages.notification.error.invalidUrl);
      }

      const userOrgCount = await this.organizationRepository.userOrganizationCount(userId);

      if (userOrgCount >= toNumber(`${process.env.MAX_ORG_LIMIT}`)) {
        throw new BadRequestException(ResponseMessages.organisation.error.MaximumOrgsLimit);
      }

      // Enforce the marketplace plan organization limit after the platform-wide MAX_ORG_LIMIT.
      // An invited organisation is not part of the official's own subscription, if they have one.
      if (!linkInvitation) {
        await this.assertMarketplaceOrganizationLimit(userId, userOrgCount);
      }

      const organizationExist = await this.organizationRepository.checkOrganizationNameExist(createOrgDto.name);

      if (organizationExist) {
        throw new ConflictException(ResponseMessages.organisation.error.exists);
      }

      if (await this.organizationRepository.isReservedOrganisationName(createOrgDto.name)) {
        throw new ConflictException(ResponseMessages.organisation.error.reservedOrgName);
      }

      const orgSlug = this.createOrgSlug(createOrgDto.name);

      const isOrgSlugExist = await this.organizationRepository.checkOrganizationSlugExist(orgSlug);

      if (isOrgSlugExist) {
        throw new ConflictException(ResponseMessages.organisation.error.exists);
      }

      createOrgDto.orgSlug = orgSlug;
      createOrgDto.createdBy = userId;
      createOrgDto.lastChangedBy = userId;

      if (await this.isValidBase64(createOrgDto?.logo)) {
        const imageUrl = await this.uploadFileToAzure(createOrgDto.logo);
        createOrgDto.logo = imageUrl;
      } else {
        createOrgDto.logo = '';
      }

      const organizationDetails = await this.organizationRepository.createOrganization(createOrgDto, linkInvitation);

      return await this.completeRegistration(organizationDetails, createOrgDto, userId, keycloakUserId);
    } catch (error) {
      this.logger.error(`In create organization : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /** Sets up a saved organisation's Keycloak client and its owner, then its webhook and first activity. */
  async completeRegistration(
    organizationDetails: organisation,
    createOrgDto: CreateOrganizationDto,
    userId: string,
    keycloakUserId: string,
    isRetry = false
  ): Promise<organisation> {
    // To return selective object data
    delete organizationDetails.lastChangedBy;
    delete organizationDetails.lastChangedDateTime;
    delete organizationDetails.orgSlug;
    delete organizationDetails.website;

    try {
      const orgCredentials = await this.registerToKeycloak(
        organizationDetails.name,
        organizationDetails.id,
        keycloakUserId,
        userId,
        false
      );

      const { clientId, idpId } = orgCredentials;

      const updateOrgData = {
        clientId,
        idpId
      };

      // A retry replaces the first attempt's client, so a first attempt that ends late must not save its own over it.
      const updatedOrg = await this.organizationRepository.updateOrganizationById(
        updateOrgData,
        organizationDetails.id,
        isRetry ? {} : { idpId: null }
      );

      if (!updatedOrg) {
        throw new InternalServerErrorException(ResponseMessages.organisation.error.credentialsNotUpdate);
      }
    } catch (error) {
      this.logger.error(`Error In creating client : ${JSON.stringify(error)}`);
      throw new InternalServerErrorException('Unable to create client');
    }

    if (createOrgDto.notificationWebhook) {
      await this.storeOrgWebhookEndpoint(organizationDetails.id, createOrgDto.notificationWebhook);
    }

    await this.userActivityService.createActivity(
      userId,
      organizationDetails.id,
      `${organizationDetails.name} organization created`,
      'Get started with inviting users to join organization'
    );

    return organizationDetails;
  }

  private async ensureOrganizationExists(orgId: string): Promise<void> {
    const organizationExist = await this.organizationRepository.getOrgProfile(orgId);
    if (!organizationExist) {
      throw new NotFoundException(ResponseMessages.organisation.error.notFound);
    }
  }
  private async ensureNotExistingPrimaryDid(orgId: string, did: string): Promise<void> {
    const orgAgentDetails = await this.organizationRepository.getAgentEndPoint(orgId);
    if (orgAgentDetails.orgDid === did) {
      throw new ConflictException(ResponseMessages.organisation.error.primaryDid);
    }
  }
  private async ensureDidBelongsToOrg(orgId: string, did: string): Promise<void> {
    const organizationDidList = await this.organizationRepository.getAllOrganizationDid(orgId);
    const isDidMatch = organizationDidList.some((item) => item.did === did);
    if (!isDidMatch) {
      throw new NotFoundException(ResponseMessages.organisation.error.didNotFound);
    }
  }
  /**
   *
   * @param registerOrgDto
   * @returns
   */

  // eslint-disable-next-line camelcase
  async setPrimaryDid(orgId: string, did: string, id: string): Promise<string> {
    try {
      await this.ensureOrganizationExists(orgId);
      await this.ensureNotExistingPrimaryDid(orgId, did);
      if (DidMethod.ETHEREUM !== did.split(':')[1] && (await this.organizationRepository.hasActiveDesignation(orgId))) {
        throw new BadRequestException(ResponseMessages.organisation.error.designatedPrimaryDidMethod);
      }

      //check user DID exist in the organization's did list
      await this.ensureDidBelongsToOrg(orgId, did);
      const didDetails = await this.organizationRepository.getDidDetailsByDid(orgId, did);

      if (!didDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.didNotFound);
      }

      // The `id` parameter is caller-supplied and, before this check, was trusted blindly:
      // getDidDetailsByDid resolves the row from (orgId, did) alone, but the row actually updated
      // below is looked up by `id`, not `did`. A caller who knows (or guesses) another org's
      // org_dids.id -- while passing a did/orgId pair that legitimately belongs to THEIR own org --
      // could otherwise flip isPrimaryDid on a row belonging to a completely different
      // organization. Validating that the supplied id matches the row this did/orgId pair actually
      // resolves to closes that gap without changing the API's shape. See the #76 review.
      if (didDetails.id !== id) {
        throw new BadRequestException(ResponseMessages.organisation.error.didIdMismatch);
      }

      const dids = await this.organizationRepository.getDids(orgId);
      const noPrimaryDid = dids.every((orgDids) => false === orgDids.isPrimaryDid);

      const nameSpace = didLedgerNamespace(did);

      // Resolved (and, for a namespaced DID, validated via getNetworkByNameSpace's own
      // findFirstOrThrow) BEFORE the previous primary DID is demoted below -- getNetworkByNameSpace
      // throws outright if the resolved namespace has no seeded ledger row (e.g. a did:ethr DID
      // whose network segment doesn't match one of the seeded ethr:* rows). Resolving it first
      // means that throw aborts the whole call before any destructive write happens, leaving the
      // org's existing primary DID untouched. Doing this after setPreviousDidFlase (the original
      // order) would instead have already demoted the current primary DID by the time the throw
      // happened, and setOrgsPrimaryDid below would never run to replace it -- leaving the org with
      // no primary DID at all. See the #76 review.
      let network;
      if (null !== nameSpace) {
        network = await this.organizationRepository.getNetworkByNameSpace(nameSpace);
      } else {
        network = await this.organizationRepository.getLedger(Ledgers.Not_Applicable);
        if (!network) {
          throw new NotFoundException(ResponseMessages.agent.error.noLedgerFound);
        }
      }

      let existingPrimaryDid;
      if (!noPrimaryDid) {
        // excludeId (id) prevents this from ever returning the row being promoted -- see
        // getPerviousPrimaryDid's own comment. A null result here is a legitimate outcome, not an
        // error: it means the only org_dids row currently flagged primary IS the target row (a
        // pre-existing multi-primary-DID corruption state), so there is nothing else to demote.
        existingPrimaryDid = await this.organizationRepository.getPerviousPrimaryDid(orgId, id);
      }

      // previousDidId is threaded through so setOrgsPrimaryDid can demote the old primary DID in
      // the SAME transaction as promoting the new one and syncing org_agents -- the old,
      // separate setPreviousDidFlase call ran BEFORE this point, outside any transaction with the
      // writes below, so a failure in setOrgsPrimaryDid could leave the org with its previous DID
      // already demoted and no primary DID at all. See the #76 review.
      const primaryDidDetails: IPrimaryDidDetails = {
        did,
        orgId,
        id,
        didDocument: didDetails.didDocument,
        networkId: network?.id ?? null,
        previousDidId: existingPrimaryDid?.id
      };

      await this.organizationRepository.setOrgsPrimaryDid(primaryDidDetails);

      return ResponseMessages.organisation.success.primaryDid;
    } catch (error) {
      this.logger.error(`In setPrimaryDid method: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   *
   * @param orgId
   * @returns organization client credentials
   */
  async createOrgCredentials(orgId: string, userId: string, keycloakUserId: string): Promise<IOrgCredentials> {
    try {
      const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

      if (!organizationDetails) {
        throw new ConflictException(ResponseMessages.organisation.error.orgNotFound);
      }

      let updateOrgData = {};
      let generatedClientSecret = '';

      if (organizationDetails.idpId) {
        const userDetails = await this.organizationRepository.getUser(userId);
        const token = await this.clientRegistrationService.getManagementToken(
          userDetails.clientId,
          userDetails.clientSecret
        );

        generatedClientSecret = await this.clientRegistrationService.generateClientSecret(
          organizationDetails.idpId,
          token
        );

        updateOrgData = {
          clientSecret: this.maskString(generatedClientSecret)
        };
      } else {
        try {
          const orgCredentials = await this.registerToKeycloak(
            organizationDetails.name,
            organizationDetails.id,
            keycloakUserId,
            userId,
            true
          );

          const { clientId, idpId, clientSecret } = orgCredentials;

          generatedClientSecret = clientSecret;

          updateOrgData = {
            clientId,
            clientSecret: this.maskString(clientSecret),
            idpId
          };
        } catch (error) {
          this.logger.error(`Error In creating client : ${JSON.stringify(error)}`);
          throw new InternalServerErrorException('Unable to create client');
        }
      }

      const updatedOrg = await this.organizationRepository.updateOrganizationById(updateOrgData, orgId);

      if (!updatedOrg) {
        throw new InternalServerErrorException(ResponseMessages.organisation.error.credentialsNotUpdate);
      }

      return {
        idpId: updatedOrg.idpId,
        clientId: updatedOrg.clientId,
        clientSecret: generatedClientSecret
      };
    } catch (error) {
      this.logger.error(`In createOrgCredentials : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Register the organization to keycloak
   * @param orgName
   * @param orgId
   * @returns client credentials
   */
  async registerToKeycloak(
    orgName: string,
    orgId: string,
    keycloakUserId: string,
    userId: string,
    shouldUpdateRole: boolean
  ): Promise<IOrgCredentials> {
    const userDetails = await this.organizationRepository.getUser(userId);
    const token = await this.clientRegistrationService.getManagementToken(
      userDetails.clientId,
      userDetails.clientSecret
    );
    const orgDetails = await this.clientRegistrationService.createClient(orgName, orgId, token);

    // ALLOW_PROOF_TEMPLATE/ALLOW_VERIFIER are created here (like every other role) so they can
    // be assigned/revoked later via the existing updateUserRoles flow; they are not granted to
    // the creating user automatically.
    const orgRolesList = [
      OrgRoles.OWNER,
      OrgRoles.ADMIN,
      OrgRoles.ISSUER,
      OrgRoles.VERIFIER,
      OrgRoles.MEMBER,
      OrgRoles.ALLOW_PROOF_TEMPLATE,
      OrgRoles.ALLOW_VERIFIER
    ];

    for (const role of orgRolesList) {
      await this.clientRegistrationService.createClientRole(orgDetails.idpId, token, role, role);
    }

    const ownerRoleClient = await this.clientRegistrationService.getClientSpecificRoles(
      orgDetails.idpId,
      token,
      OrgRoles.OWNER
    );

    const payload = [
      {
        id: ownerRoleClient.id,
        name: ownerRoleClient.name
      }
    ];

    const ownerRoleData = await this.orgRoleService.getRole(OrgRoles.OWNER);

    if (!shouldUpdateRole) {
      await Promise.all([
        this.clientRegistrationService.createUserClientRole(orgDetails.idpId, token, keycloakUserId, payload),
        this.userOrgRoleService.createUserOrgRole(userId, ownerRoleData.id, orgId, ownerRoleClient.id)
      ]);
    } else {
      const roleIdList = [
        {
          roleId: ownerRoleData.id,
          idpRoleId: ownerRoleClient.id
        }
      ];

      await Promise.all([
        this.clientRegistrationService.createUserClientRole(orgDetails.idpId, token, keycloakUserId, payload),
        this.userOrgRoleService.deleteOrgRoles(userId, orgId),
        this.userOrgRoleService.updateUserOrgRole(userId, orgId, roleIdList)
      ]);
    }

    return orgDetails;
  }

  async deleteClientCredentials(orgId: string, user: user): Promise<string> {
    const getUser = await this.organizationRepository.getUser(user?.id);
    const token = await this.clientRegistrationService.getManagementToken(getUser.clientId, getUser.clientSecret);

    const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

    if (!organizationDetails) {
      throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
    }

    try {
      await this.clientRegistrationService.deleteClient(organizationDetails.idpId, token);
      const updateOrgData = {
        clientId: null,
        clientSecret: null,
        idpId: null
      };

      await this.organizationRepository.updateOrganizationById(updateOrgData, orgId);
    } catch (error) {
      throw new InternalServerErrorException('Unable to delete client credentails');
    }

    return ResponseMessages.organisation.success.deleteCredentials;
  }

  /**
   * Mask string and display last 5 characters
   * @param inputString
   * @returns
   */
  maskString(inputString: string): string {
    if (5 <= inputString.length) {
      // Extract the last 5 characters
      const lastFiveCharacters = inputString.slice(-8);

      // Create a masked string with '*' characters
      const maskedString = '*'.repeat(inputString.length - 8) + lastFiveCharacters;

      return maskedString;
    } else {
      // If the inputString is less than 5 characters, return the original string
      return inputString;
    }
  }

  async isValidBase64(value: string): Promise<boolean> {
    try {
      if (!value || 'string' !== typeof value) {
        return false;
      }

      const base64Regex = /^data:image\/([a-zA-Z]*);base64,([^\"]*)$/;
      const matches = value.match(base64Regex);
      return Boolean(matches) && 3 === matches.length;
    } catch (error) {
      return false;
    }
  }

  async uploadFileToAzure(orgLogo: string): Promise<string> {
    try {
      const updatedOrglogo = orgLogo.split(',')[1];
      const imgData = Buffer.from(updatedOrglogo, 'base64');
      const logoUrl = await this.storageService.uploadUserCertificate(
        imgData,
        'png',
        'orgLogo',
        // Provider-agnostic: each provider resolves its own logo container/bucket.
        undefined,
        'base64',
        'orgLogos'
      );
      return logoUrl;
    } catch (error) {
      this.logger.error(`In getting imageUrl : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   *
   * @param orgName
   * @returns OrgSlug
   */
  createOrgSlug(orgName: string): string {
    return orgName
      .toLowerCase() // Convert the input to lowercase
      .replace(/\s+/g, '-') // Replace spaces with hyphens
      .replace(/[^a-z0-9-]/g, '') // Remove non-alphanumeric characters except hyphens
      .replace(/--+/g, '-'); // Replace multiple consecutive hyphens with a single hyphen
  }

  /**
   *
   * @param registerOrgDto
   * @returns
   */

  // eslint-disable-next-line camelcase
  async updateOrganization(updateOrgDto: IUpdateOrganization, userId: string, orgId: string): Promise<organisation> {
    try {
      const currentOrg = await this.organizationRepository.getOrganizationDetails(orgId);
      const isRename = Boolean(updateOrgDto.name) && updateOrgDto.name !== currentOrg?.name;
      if (isRename && currentOrg?.isProtected) {
        throw new ForbiddenException(ResponseMessages.organisation.error.protectedOrgRename);
      }
      if (isRename && (await this.organizationRepository.isReservedOrganisationName(updateOrgDto.name, orgId))) {
        throw new ConflictException(ResponseMessages.organisation.error.reservedOrgName);
      }

      const organizationExist = await this.organizationRepository.checkOrganizationNameExist(updateOrgDto.name);

      if (organizationExist && organizationExist.id !== orgId) {
        throw new ConflictException(ResponseMessages.organisation.error.exists);
      }

      const orgSlug = await this.createOrgSlug(updateOrgDto.name);
      updateOrgDto.orgSlug = orgSlug;
      updateOrgDto.userId = userId;

      if (await this.isValidBase64(updateOrgDto.logo)) {
        const imageUrl = await this.uploadFileToAzure(updateOrgDto.logo);
        updateOrgDto.logo = imageUrl;
      } else {
        delete updateOrgDto.logo;
      }

      let organizationDetails;
      const checkAgentIsExists = await this.organizationRepository.getAgentInvitationDetails(orgId);

      if (!checkAgentIsExists?.connectionInvitation && !checkAgentIsExists?.agentId) {
        organizationDetails = await this.organizationRepository.updateOrganization(updateOrgDto);
      } else if (
        organizationDetails?.logoUrl !== organizationExist?.logoUrl ||
        organizationDetails?.name !== organizationExist?.name
      ) {
        const invitationData = await this._createConnection(updateOrgDto?.logo, updateOrgDto?.name, orgId);
        await this.organizationRepository.updateConnectionInvitationDetails(
          orgId,
          invitationData?.connectionInvitation
        );
      }

      await this.userActivityService.createActivity(
        userId,
        organizationDetails.id,
        `${organizationDetails.name} organization updated`,
        'Organization details updated successfully'
      );
      return organizationDetails;
    } catch (error) {
      this.logger.error(`In update organization : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async _createConnection(orgName: string, logoUrl: string, orgId: string): Promise<ICreateConnectionUrl> {
    const pattern = { cmd: 'create-connection-invitation' };

    const payload = {
      createOutOfBandConnectionInvitation: {
        orgName,
        logoUrl,
        orgId
      }
    };
    const connectionInvitationData = await this.natsClient
      .send<ICreateConnectionUrl>(this.organizationServiceProxy, pattern, payload)

      .catch((error) => {
        this.logger.error(`catch: ${JSON.stringify(error)}`);
        throw new HttpException(
          {
            status: error.status,
            error: error.message
          },
          error.status
        );
      });

    return connectionInvitationData;
  }

  async countTotalOrgs(userId: string): Promise<number> {
    try {
      const getOrgs = await this.organizationRepository.userOrganizationCount(userId);
      return getOrgs;
    } catch (error) {
      this.logger.error(`In fetch getOrganizations : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * @returns Get created organizations details
   */

  async getOrganizations(
    userId: string,
    pageNumber: number,
    pageSize: number,
    search: string,
    role?: string
  ): Promise<IGetOrganization> {
    try {
      const query = {
        userOrgRoles: {
          some: { userId }
        },
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } }
        ]
      };

      const filterOptions = { userId };

      const getOrgs = await this.organizationRepository.getOrganizations(
        query,
        filterOptions,
        pageNumber,
        pageSize,
        role,
        userId
      );

      const { organizations } = getOrgs;

      if (!organizations?.length) {
        throw new NotFoundException(ResponseMessages.organisation.error.organizationNotFound);
      }
      const updatedOrgs = organizations.map((org) => ({
        ...org
      }));

      return {
        totalCount: getOrgs.totalCount,
        totalPages: getOrgs.totalPages,
        organizations: updatedOrgs
      };
    } catch (error) {
      this.logger.error(`In fetch getOrganizations : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Method used for generate access token based on client-id and client secret
   * @param clientCredentials
   * @returns session and access token both
   */
  async clientLoginCredentails(clientCredentials: IClientCredentials): Promise<IAccessTokenData> {
    const { clientId, clientSecret } = clientCredentials;
    // This method used to authenticate the requested user on keycloak
    const authenticationResult = await this.authenticateClientKeycloak(clientId, clientSecret);
    // If the client id is not in uuid format then it will directly authenticate on keycloak without creating session because it is used by trust-service (other associated application) to authenticate and create session is not required for services
    //TODO: We will UUID validator here
    if (!uuidRegex.test(clientId)) {
      return authenticationResult;
    }
    let addSessionDetails;
    // Fetch owner organization details for getting the user id
    const orgRoleDetails = await this.organizationRepository.getOrgAndOwnerUser(clientId);
    // called seprate method to delete exp session
    this.userRepository.deleteInactiveSessions(orgRoleDetails['user'].id);

    // Fetch the total number of sessions for the requested user to check and restrict the creation of multiple sessions.
    const userSessionDetails = await this.userRepository.fetchUserSessions(orgRoleDetails['user'].id);
    if (Number(process.env.SESSIONS_LIMIT) <= userSessionDetails?.length) {
      throw new BadRequestException(ResponseMessages.user.error.sessionLimitReached);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const decodedToken: any = jwt.decode(authenticationResult?.access_token);
    const expiresAt = new Date(decodedToken.exp * 1000);
    // Session payload
    const sessionData = {
      sessionToken: authenticationResult?.access_token,
      userId: orgRoleDetails['user'].id,
      expires: authenticationResult?.expires_in,
      sessionType: SessionType.ORG_SESSION,
      expiresAt
    };
    // Note:
    // Fetch account details to check whether the requested user account exists
    // If the account exists, update it with the latest details and create a new session
    // Otherwise, create a new account and also create the new session
    const fetchAccountDetails = await this.userRepository.checkAccountDetails(orgRoleDetails['user'].id);
    if (fetchAccountDetails) {
      const finalSessionData = { ...sessionData, accountId: fetchAccountDetails.id };
      addSessionDetails = await this.userRepository.createSession(finalSessionData);
    } else {
      // Note:
      // This else block is mostly used for already registered users on the platform to create their account & session in the database.
      // Once all users are migrated or created their accounts and sessions in the DB, this code can be removed.
      const accountData = {
        userId: orgRoleDetails['user'].id,
        keycloakUserId: orgRoleDetails['user'].keycloakUserId,
        type: TokenType.BEARER_TOKEN
      };

      await this.userRepository.addAccountDetails(accountData).then(async (response) => {
        const finalSessionData = { ...sessionData, accountId: response.id };
        addSessionDetails = await this.userRepository.createSession(finalSessionData);
      });
    }
    // Response: add session id
    const finalResponse = {
      ...authenticationResult,
      sessionId: addSessionDetails.id
    };
    return finalResponse;
  }

  async authenticateClientKeycloak(clientId: string, clientSecret: string): Promise<IAccessTokenData> {
    try {
      const payload = new ClientCredentialTokenPayloadDto(clientId, clientSecret);

      try {
        const mgmtTokenResponse = await this.clientRegistrationService.getToken(payload);
        return mgmtTokenResponse;
      } catch (error) {
        throw new UnauthorizedException(ResponseMessages.organisation.error.invalidClient);
      }
    } catch (error) {
      this.logger.error(`Error in authenticateClientKeycloak : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getEcosystemIdsByTenantId(tenantId: string): Promise<string[]> {
    try {
      return this.organizationRepository.getEcosystemIdsByTenantId(tenantId);
    } catch (error) {
      this.logger.error(`Error in getEcosystemIdsByTenantId: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Description: get public organizations
   * @param
   * @returns Get public organizations details
   */

  async getPublicOrganizations(pageNumber: number, pageSize: number, search: string): Promise<IGetOrganization> {
    try {
      const query = {
        publicProfile: true,
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } }
        ]
      };

      const filterOptions = {};

      return this.organizationRepository.getOrganizations(query, filterOptions, pageNumber, pageSize);
    } catch (error) {
      this.logger.error(`In fetch getPublicOrganizations : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getPublicProfile(payload: { orgSlug: string }): Promise<IGetOrgById> {
    const { orgSlug } = payload;
    try {
      const query = {
        orgSlug,
        publicProfile: true
      };

      const organizationDetails = await this.organizationRepository.getOrganization(query);
      if (!organizationDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgProfileNotFound);
      }

      const credDefs = await this.organizationRepository.getCredDefByOrg(organizationDetails.id);
      organizationDetails['credential_definitions'] = credDefs;
      return organizationDetails;
    } catch (error) {
      this.logger.error(`get user: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Description: get organization
   * @param orgId Registration Details
   * @returns Get created organization details
   */

  async getOrganization(orgId: string): Promise<IGetOrgById> {
    try {
      const query = {
        id: orgId
      };

      const organizationDetails = await this.organizationRepository.getOrganization(query);
      return organizationDetails;
    } catch (error) {
      this.logger.error(`In create organization : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   * Description: get invitation
   * @param orgId Registration Details
   * @returns Get created invitation details
   */

  async getInvitationsByOrgId(
    orgId: string,
    pageNumber: number,
    pageSize: number,
    search: string
  ): Promise<IOrganizationInvitations> {
    try {
      const getOrganization = await this.organizationRepository.getInvitationsByOrgId(
        orgId,
        pageNumber,
        pageSize,
        search
      );
      for await (const item of getOrganization['invitations']) {
        const getOrgRoles = await this.orgRoleService.getOrgRolesByIds(item['orgRoles']);
        (item['orgRoles'] as object) = getOrgRoles;
      }
      return getOrganization;
    } catch (error) {
      this.logger.error(`In create organization : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   *
   * @returns organization roles
   */

  async getOrgRoles(orgId: string, user: user): Promise<IClientRoles[]> {
    try {
      if (!orgId) {
        throw new BadRequestException(ResponseMessages.organisation.error.orgIdIsRequired);
      }

      const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

      if (!organizationDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
      }

      if (!organizationDetails.idpId) {
        return this.orgRoleService.getOrgRoles();
      }

      const getUser = await this.organizationRepository.getUser(user?.id);
      const token = await this.clientRegistrationService.getManagementToken(getUser?.clientId, getUser?.clientSecret);

      return this.clientRegistrationService.getAllClientRoles(organizationDetails.idpId, token);
    } catch (error) {
      this.logger.error(`In getOrgRoles : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   *
   * @param email
   * @returns
   */
  async verifyInvitationPending(invitationId: string, email: string): Promise<{ valid: boolean }> {
    try {
      const invitation = await this.organizationRepository.getInvitationById(invitationId);
      const valid =
        Boolean(invitation) &&
        invitation.status === Invitation.PENDING &&
        invitation.email?.toLowerCase() === email.toLowerCase();
      return { valid };
    } catch (error) {
      this.logger.error(`error in verifyInvitationPending: ${JSON.stringify(error)}`);
      return { valid: false };
    }
  }

  async checkInvitationExist(email: string, orgId: string): Promise<boolean> {
    try {
      const query = {
        email,
        orgId
      };

      const invitations = await this.organizationRepository.getOrgInvitations(query);

      let isPendingInvitation = false;
      let isAcceptedInvitation = false;

      for (const invitation of invitations) {
        if (invitation.status === Invitation.PENDING) {
          isPendingInvitation = true;
        }
        if (invitation.status === Invitation.ACCEPTED) {
          isAcceptedInvitation = true;
        }
      }

      if (isPendingInvitation || isAcceptedInvitation) {
        return true;
      }

      return false;
    } catch (error) {
      this.logger.error(`error: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async createInvitationByOrgRoles(
    bulkInvitationDto: BulkSendInvitationDto,
    userEmail: string,
    userId: string,
    orgName: string
  ): Promise<void> {
    const { invitations, orgId } = bulkInvitationDto;

    for (const invitation of invitations) {
      const { orgRoleId, email } = invitation;

      const isUserExist = await this.checkUserExistInPlatform(email);

      const userData = await this.getUserFirstName(userEmail);

      const { firstName } = userData;
      const orgRolesDetails = await this.orgRoleService.getOrgRolesByIds(orgRoleId);

      if (0 === orgRolesDetails.length) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgRoleIdNotFound);
      }

      const isInvitationExist = await this.checkInvitationExist(email, orgId);

      if (!isInvitationExist && userEmail !== invitation.email) {
        const createdInvitation = await this.organizationRepository.createSendInvitation(
          email,
          String(orgId),
          String(userId),
          orgRoleId
        );

        try {
          await this.sendInviteEmailTemplate(
            email,
            orgName,
            orgRolesDetails,
            firstName,
            isUserExist,
            createdInvitation.id
          );
        } catch (error) {
          throw new InternalServerErrorException(ResponseMessages.user.error.emailSend);
        }
      }
    }
  }

  async createInvitationByClientRoles(
    bulkInvitationDto: BulkSendInvitationDto,
    userEmail: string,
    userId: string,
    orgName: string,
    idpId: string
  ): Promise<void> {
    const { invitations, orgId } = bulkInvitationDto;

    const userDetails = await this.organizationRepository.getUser(userId);
    const token = await this.clientRegistrationService.getManagementToken(
      userDetails.clientId,
      userDetails.clientSecret
    );
    const clientRolesList = await this.clientRegistrationService.getAllClientRoles(idpId, token);
    const orgRoles = await this.orgRoleService.getOrgRoles();

    for (const invitation of invitations) {
      const { orgRoleId, email } = invitation;

      const isUserExist = await this.checkUserExistInPlatform(email);

      const userData = await this.getUserFirstName(userEmail);

      const { firstName } = userData;

      const matchedRoles = clientRolesList
        .filter((role) => orgRoleId.includes(role.id.trim()))
        .map((role) => role.name);

      if (orgRoleId.length !== matchedRoles.length) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgRoleIdNotFound);
      }

      const filteredOrgRoles = orgRoles.filter((role) => matchedRoles.includes(role.name.trim()));

      const isInvitationExist = await this.checkInvitationExist(email, orgId);

      if (!isInvitationExist && userEmail !== invitation.email) {
        const createdInvitation = await this.organizationRepository.createSendInvitation(
          email,
          String(orgId),
          String(userId),
          filteredOrgRoles.map((role) => role.id)
        );

        try {
          await this.sendInviteEmailTemplate(
            email,
            orgName,
            filteredOrgRoles,
            firstName,
            isUserExist,
            createdInvitation.id
          );
        } catch (error) {
          throw new InternalServerErrorException(ResponseMessages.user.error.emailSend);
        }
      }
    }
  }

  /**
   *
   * @body sendInvitationDto
   * @returns createInvitation
   */

  async createInvitation(bulkInvitationDto: BulkSendInvitationDto, userId: string, userEmail: string): Promise<string> {
    const { orgId } = bulkInvitationDto;

    try {
      const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

      if (!organizationDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
      }

      await this.assertMarketplaceUserLimitAllowsInvitations(bulkInvitationDto, userEmail);

      if (!organizationDetails.idpId) {
        await this.createInvitationByOrgRoles(bulkInvitationDto, userEmail, userId, organizationDetails.name);
      } else {
        await this.createInvitationByClientRoles(
          bulkInvitationDto,
          userEmail,
          userId,
          organizationDetails.name,
          organizationDetails.idpId
        );
      }

      await this.userActivityService.createActivity(
        userId,
        organizationDetails.id,
        `Invitations sent for ${organizationDetails.name}`,
        'Get started with user role management once invitations accepted'
      );
      return ResponseMessages.organisation.success.createInvitation;
    } catch (error) {
      this.logger.error(`In send Invitation : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  /**
   *
   * @param email
   * @param orgName
   * @param orgRolesDetails
   * @returns true/false
   */

  async sendInviteEmailTemplate(
    email: string,
    orgName: string,
    orgRolesDetails: object[],
    firstName: string,
    isUserExist: boolean,
    invitationId?: string
  ): Promise<boolean> {
    const platformConfigData = await this.prisma.platform_config.findMany();

    const urlEmailTemplate = new OrganizationInviteTemplate();
    const emailData = new EmailDto();
    emailData.emailFrom = platformConfigData[0].emailFrom;
    emailData.emailTo = email;
    emailData.emailSubject = `Invitation to join “${orgName}” on ${process.env.PLATFORM_NAME}`;

    emailData.emailHtml = await urlEmailTemplate.sendInviteEmailTemplate(
      email,
      orgName,
      orgRolesDetails,
      firstName,
      isUserExist,
      invitationId
    );

    //Email is sent to user for the verification through emailData
    const isEmailSent = await this.emailService.sendEmail(emailData);

    return isEmailSent;
  }

  async checkUserExistInPlatform(email: string): Promise<boolean> {
    const pattern = { cmd: 'get-user-by-mail' };
    const payload = { email };

    const userData: user = await this.natsClient
      .send<user>(this.organizationServiceProxy, pattern, payload)

      .catch((error) => {
        this.logger.error(`catch: ${JSON.stringify(error)}`);
        throw new HttpException(
          {
            status: error.status,
            error: error.message
          },
          error.status
        );
      });
    if (userData?.isEmailVerified) {
      return true;
    }
    return false;
  }

  async getUserFirstName(userEmail: string): Promise<user> {
    const pattern = { cmd: 'get-user-by-mail' };
    const payload = { email: userEmail };

    const userData = await this.natsClient
      .send<user>(this.organizationServiceProxy, pattern, payload)

      .catch((error) => {
        this.logger.error(`catch: ${JSON.stringify(error)}`);
        throw new HttpException(
          {
            status: error.status,
            error: error.message
          },
          error.status
        );
      });
    return userData;
  }

  async getUserUserId(userId: string): Promise<user> {
    const pattern = { cmd: 'get-user-by-user-id' };
    // const payload = { id: userId };

    const userData = await this.natsClient.send<user>(this.organizationServiceProxy, pattern, userId).catch((error) => {
      this.logger.error(`catch: ${JSON.stringify(error)}`);
      throw new HttpException(
        {
          status: error.status,
          error: error.error,
          message: error.message
        },
        error.status
      );
    });
    return userData;
  }

  async fetchUserInvitation(
    email: string,
    status: string,
    pageNumber: number,
    pageSize: number,
    search = ''
  ): Promise<IOrganizationInvitations> {
    try {
      return this.organizationRepository.getAllOrgInvitations(email, status, pageNumber, pageSize, search);
    } catch (error) {
      this.logger.error(`In fetchUserInvitation : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async updateClientInvitation(
    // eslint-disable-next-line camelcase
    invitation: org_invitations,
    idpId: string,
    userId: string,
    keycloakUserId: string
  ): Promise<void> {
    const userDetails = await this.organizationRepository.getUser(userId);
    const token = await this.clientRegistrationService.getManagementToken(
      userDetails.clientId,
      userDetails.clientSecret
    );
    const clientRolesList = await this.clientRegistrationService.getAllClientRoles(idpId, token);

    const orgRoles = await this.orgRoleService.getOrgRolesByIds(invitation.orgRoles);

    const rolesPayload: { roleId: string; name: string; idpRoleId: string }[] = orgRoles.map((orgRole: IOrgRole) => {
      let roleObj: { roleId: string; name: string; idpRoleId: string } = null;

      for (let index = 0; index < clientRolesList.length; index++) {
        if (clientRolesList[index].name === orgRole.name) {
          roleObj = {
            roleId: orgRole.id,
            name: orgRole.name,
            idpRoleId: clientRolesList[index].id
          };
          break;
        }
      }

      return roleObj;
    });

    if (rolesPayload.some((role) => !role)) {
      throw new NotFoundException(ResponseMessages.organisation.error.invitationRoleNotInIdp);
    }

    // Keycloak is called inside the acceptance transaction, so a failure there leaves the invitation pending.
    let keycloakRoles: 'none' | 'requested' | 'granted' = 'none';
    try {
      await this.organizationRepository.acceptOrgInvitation(
        invitation,
        userId,
        rolesPayload.map(({ roleId, idpRoleId }) => ({ roleId, idpRoleId })),
        async () => {
          keycloakRoles = 'requested';
          await this.clientRegistrationService.createUserClientRole(
            idpId,
            token,
            keycloakUserId,
            rolesPayload.map((role) => ({ id: role.idpRoleId, name: role.name })),
            KEYCLOAK_ROLE_GRANT_TIMEOUT_MS
          );
          keycloakRoles = 'granted';
        }
      );
    } catch (error) {
      // Failed attempts are logged, not audited; "requested" or "granted" means Keycloak may hold roles to clean up.
      this.logger.error(
        `Accepting org invitation failed: invitationId=${invitation.id} userId=${userId} error=${errorName(
          error
        )} keycloakRoles=${keycloakRoles}`
      );
      throw error;
    }
  }

  /**
   *
   * @param payload
   * @returns Updated invitation response
   */
  private async assertMarketplaceOrganizationLimit(userId: string, currentOrgCount: number): Promise<void> {
    const maxOrganizations = await this.organizationRepository.getMarketplaceMaxOrganizationsByUser(userId);

    if (!maxOrganizations) {
      return;
    }

    if (currentOrgCount >= maxOrganizations) {
      throw new BadRequestException({
        code: 'marketplace_org_limit_reached',
        message: `Marketplace plan allows ${maxOrganizations} organization${
          1 === maxOrganizations ? '' : 's'
        } for this subscription`
      });
    }
  }

  private async assertMarketplaceUserLimitAllowsInvitations(
    bulkInvitationDto: BulkSendInvitationDto,
    senderEmail: string
  ): Promise<void> {
    const { invitations = [], orgId } = bulkInvitationDto;
    const maxUsers = await this.organizationRepository.getMarketplaceMaxUsers(orgId);

    if (!maxUsers) {
      return;
    }

    const newInviteEmails = new Set<string>();

    for (const invitation of invitations) {
      const email = invitation.email?.trim().toLowerCase();
      if (!email || email === senderEmail?.trim().toLowerCase()) {
        continue;
      }

      const isInvitationExist = await this.checkInvitationExist(invitation.email, orgId);
      if (!isInvitationExist) {
        newInviteEmails.add(email);
      }
    }

    if (!newInviteEmails.size) {
      return;
    }

    const [activeUsers, pendingInvitations] = await Promise.all([
      this.organizationRepository.getOrganizationUserCount(orgId),
      this.organizationRepository.getPendingOrganizationInvitationCount(orgId)
    ]);

    if (activeUsers + pendingInvitations + newInviteEmails.size > maxUsers) {
      throw new BadRequestException({
        code: 'marketplace_user_limit_reached',
        message: `Marketplace plan allows ${maxUsers} Studio user${1 === maxUsers ? '' : 's'} for this organization`
      });
    }
  }

  private async assertMarketplaceUserLimitAllowsAcceptance(orgId: string, userId: string): Promise<void> {
    const maxUsers = await this.organizationRepository.getMarketplaceMaxUsers(orgId);

    if (!maxUsers) {
      return;
    }

    const isExistingOrgUser = await this.userOrgRoleService.checkUserOrgExist(userId, orgId);
    if (isExistingOrgUser) {
      return;
    }

    const activeUsers = await this.organizationRepository.getOrganizationUserCount(orgId);
    if (activeUsers + 1 > maxUsers) {
      throw new BadRequestException({
        code: 'marketplace_user_limit_reached',
        message: `Marketplace plan allows ${maxUsers} Studio user${1 === maxUsers ? '' : 's'} for this organization`
      });
    }
  }

  async updateOrgInvitation(payload: UpdateInvitationDto): Promise<string> {
    try {
      const { orgId, status, invitationId, userId, keycloakUserId, email } = payload;
      const invitation = await this.organizationRepository.getInvitationById(String(invitationId));
      // FLOW-ORG-02 A1a: a designation's handover to its official, answered by HandoverAnswers below.
      const handover = Boolean(invitation) && (await this.organizationRepository.isHandoverInvitation(invitation.id));

      // An official who is already a member gains no organisation, so the organisation limits do not apply to them.
      const memberAlready =
        handover && Invitation.ACCEPTED === status && (await this.userOrgRoleService.checkUserOrgExist(userId, orgId));
      if (Invitation.ACCEPTED === payload.status && !memberAlready) {
        const userOrgCount = await this.organizationRepository.userOrganizationCount(userId);

        if (userOrgCount >= toNumber(`${process.env.MAX_ORG_LIMIT}`)) {
          throw new BadRequestException(ResponseMessages.organisation.error.MaximumOrgsLimit);
        }

        // Enforce the marketplace plan organization limit after the platform-wide MAX_ORG_LIMIT.
        await this.assertMarketplaceOrganizationLimit(userId, userOrgCount);

        await this.assertMarketplaceUserLimitAllowsAcceptance(orgId, userId);
      }
      if (!invitation || (invitation && invitation.email !== email)) {
        throw new NotFoundException(ResponseMessages.user.error.invitationNotFound);
      }

      if (invitation.orgId !== orgId) {
        throw new NotFoundException(ResponseMessages.user.error.invalidOrgId);
      }

      const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

      if (!organizationDetails) {
        throw new ConflictException(ResponseMessages.organisation.error.orgNotFound);
      }

      const invitationStatus = invitation.status as Invitation;
      if (!transition(invitationStatus, payload.status)) {
        throw new BadRequestException(
          `${ResponseMessages.user.error.invitationStatusUpdateInvalid} ${invitation.status}`
        );
      }

      if (handover) {
        if (status === Invitation.REJECTED) {
          await this.handovers.decline(invitation, userId);
          return ResponseMessages.user.success.invitationReject;
        }
        await this.handovers.accept(invitation, { userId, keycloakUserId }, organizationDetails.idpId);
        return ResponseMessages.user.success.invitationAccept;
      }

      if (status === Invitation.REJECTED) {
        await this.organizationRepository.rejectOrgInvitation(invitation, userId);
        return ResponseMessages.user.success.invitationReject;
      }

      if (organizationDetails.idpId) {
        await this.updateClientInvitation(invitation, organizationDetails.idpId, userId, keycloakUserId);
      } else {
        await this.organizationRepository.acceptOrgInvitation(
          invitation,
          userId,
          invitation.orgRoles.map((roleId) => ({ roleId }))
        );
      }

      return ResponseMessages.user.success.invitationAccept;
    } catch (error) {
      this.logger.error(`In updateOrgInvitation : ${error}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async updateUserClientRoles(
    // eslint-disable-next-line camelcase
    roleIds: string[],
    idpId: string,
    userId: string,
    orgId: string,
    changedBy: string
  ): Promise<boolean> {
    const userDetails = await this.organizationRepository.getUser(userId);
    const token = await this.clientRegistrationService.getManagementToken(
      userDetails.clientId,
      userDetails.clientSecret
    );
    const clientRolesList = await this.clientRegistrationService.getAllClientRoles(idpId, token);
    const orgRoles = await this.orgRoleService.getOrgRoles();

    const matchedClientRoles = clientRolesList.filter((role) => roleIds.includes(role.id.trim()));

    if (roleIds.length !== matchedClientRoles.length) {
      throw new NotFoundException(ResponseMessages.organisation.error.orgRoleIdNotFound);
    }

    const rolesPayload: { roleId: string; name: string; idpRoleId: string }[] = matchedClientRoles.map(
      (clientRole: IClientRoles) => {
        let roleObj: { roleId: string; name: string; idpRoleId: string } = null;

        for (let index = 0; index < orgRoles.length; index++) {
          if (orgRoles[index].name === clientRole.name) {
            roleObj = {
              roleId: orgRoles[index].id,
              name: orgRoles[index].name,
              idpRoleId: clientRole.id
            };
            break;
          }
        }

        return roleObj;
      }
    );

    // A client role with no org_roles row would make the mapping below throw — after the user's
    // existing roles were already deleted. Refuse up front, before anything is touched.
    if (rolesPayload.some((role) => null === role)) {
      throw new NotFoundException(ResponseMessages.organisation.error.orgRoleIdNotFound);
    }

    const roleNames = rolesPayload.map((role) => role.name);
    if (await this.endedNdiAccess(orgId, userId, roleNames, changedBy)) {
      return true;
    }

    const userData = await this.getUserUserId(userId);

    const [, deletedUserRoleRecords] = await Promise.all([
      this.clientRegistrationService.deleteUserClientRoles(idpId, token, userData.keycloakUserId),
      this.userOrgRoleService.deleteOrgRoles(userId, orgId)
    ]);

    if (0 === deletedUserRoleRecords['count']) {
      throw new InternalServerErrorException(ResponseMessages.organisation.error.updateUserRoles);
    }

    const [, isUserRoleUpdated] = await Promise.all([
      this.clientRegistrationService.createUserClientRole(
        idpId,
        token,
        userData.keycloakUserId,
        rolesPayload.map((role) => ({ id: role.idpRoleId, name: role.name }))
      ),
      this.userOrgRoleService.updateUserOrgRole(userId, orgId, rolesPayload)
    ]);

    return isUserRoleUpdated;
  }

  /** Without VERIFIER, NDI's account can't send requests, so the change removes it as the authority's own control does. */
  private async endedNdiAccess(
    orgId: string,
    userId: string,
    roleNames: string[],
    changedBy: string
  ): Promise<boolean> {
    if (roleNames.includes(OrgRoles.VERIFIER)) {
      return false;
    }
    try {
      return await this.ndiAccess.removeMember(changedBy, orgId, userId);
    } catch (error) {
      this.logger.error(`Could not end NDI's access to organisation ${orgId}: ${errorName(error)}`);
      throw toRpc(error);
    }
  }

  /**
   *
   * @param orgId
   * @param roleIds
   * @param userId
   * @returns
   */
  async updateUserRoles(orgId: string, roleIds: string[], userId: string, changedBy: string): Promise<boolean> {
    try {
      const isUserExistForOrg = await this.userOrgRoleService.checkUserOrgExist(userId, orgId);

      if (!isUserExistForOrg) {
        throw new NotFoundException(ResponseMessages.organisation.error.userNotFound);
      }

      const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

      if (!organizationDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
      }

      if (!organizationDetails.idpId) {
        const isRolesExist = await this.orgRoleService.getOrgRolesByIds(roleIds);

        if (isRolesExist && 0 === isRolesExist.length) {
          throw new NotFoundException(ResponseMessages.organisation.error.rolesNotExist);
        }

        const roleNames = (isRolesExist as { name: string }[] | undefined)?.map((role) => role.name);
        if (roleNames && (await this.endedNdiAccess(orgId, userId, roleNames, changedBy))) {
          return true;
        }

        const deleteUserRecords = await this.userOrgRoleService.deleteOrgRoles(userId, orgId);

        if (0 === deleteUserRecords['count']) {
          throw new InternalServerErrorException(ResponseMessages.organisation.error.updateUserRoles);
        }

        for (const role of roleIds) {
          this.userOrgRoleService.createUserOrgRole(userId, role, orgId);
        }

        return true;
      } else {
        return this.updateUserClientRoles(
          roleIds,
          organizationDetails.idpId,
          userId,
          organizationDetails.id,
          changedBy
        );
      }
    } catch (error) {
      if (error instanceof RpcException) {
        throw error;
      }
      this.logger.error(`Error in updateUserRoles: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrgDashboard(orgId: string): Promise<IOrganizationDashboard> {
    try {
      return this.organizationRepository.getOrgDashboard(orgId);
    } catch (error) {
      this.logger.error(`In create organization : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrganizationActivityCount(orgId: string, userId: string): Promise<IOrgActivityCount> {
    try {
      const [verificationRecordsCount, issuanceRecordsCount, connectionRecordsCount, orgInvitationsCount, orgUsers] =
        await Promise.all([
          this._getVerificationRecordsCount(orgId, userId),
          this._getIssuanceRecordsCount(orgId, userId),
          this._getConnectionRecordsCount(orgId, userId),
          this.organizationRepository.getOrgInvitationsCount(orgId),
          this.organizationRepository.getOrgDashboard(orgId)
        ]);

      const orgUsersCount = orgUsers?.['usersCount'];

      return {
        verificationRecordsCount,
        issuanceRecordsCount,
        connectionRecordsCount,
        orgUsersCount,
        orgInvitationsCount
      };
    } catch (error) {
      this.logger.error(`In fetch organization references count : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async _getEcosystemsCount(orgId: string, userId: string): Promise<number> {
    const pattern = { cmd: 'get-ecosystem-records' };

    const payload = {
      orgId,
      userId
    };
    const ecosystemsCount = await (
      this.natsClient.send<string>(this.organizationServiceProxy, pattern, payload) as unknown as Promise<number>
    ).catch((error) => {
      this.logger.error(`catch: ${JSON.stringify(error)}`);
      throw new HttpException(
        {
          status: error.status,
          error: error.message
        },
        error.status
      );
    });

    return ecosystemsCount;
  }

  async _getConnectionRecordsCount(orgId: string, userId: string): Promise<number> {
    const pattern = { cmd: 'get-connection-records' };

    const payload = {
      orgId,
      userId
    };
    const connectionsCount = await this.natsClient
      .send<number>(this.organizationServiceProxy, pattern, payload)

      .catch((error) => {
        this.logger.error(`catch: ${JSON.stringify(error)}`);
        throw new HttpException(
          {
            status: error.status,
            error: error.message
          },
          error.status
        );
      });

    return connectionsCount;
  }

  async _getIssuanceRecordsCount(orgId: string, userId: string): Promise<number> {
    const pattern = { cmd: 'get-issuance-records' };

    const payload = {
      orgId,
      userId
    };
    const issuanceCount = await this.natsClient
      .send<number>(this.organizationServiceProxy, pattern, payload)

      .catch((error) => {
        this.logger.error(`catch: ${JSON.stringify(error)}`);
        throw new HttpException(
          {
            status: error.status,
            error: error.message
          },
          error.status
        );
      });

    return issuanceCount;
  }

  async _getVerificationRecordsCount(orgId: string, userId: string): Promise<number> {
    const pattern = { cmd: 'get-verification-records' };

    const payload = {
      orgId,
      userId
    };
    const verificationCount = await this.natsClient
      .send<number>(this.organizationServiceProxy, pattern, payload)

      .catch((error) => {
        this.logger.error(`catch: ${JSON.stringify(error)}`);
        throw new HttpException(
          {
            status: error.status,
            error: error.message
          },
          error.status
        );
      });

    return verificationCount;
  }

  async getOrgPofile(orgId: string): Promise<organisation> {
    try {
      const orgProfile = await this.organizationRepository.getOrgProfile(orgId);
      if (!orgProfile.logoUrl || '' === orgProfile.logoUrl) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgProfile);
      }
      return orgProfile;
    } catch (error) {
      this.logger.error(`get organization profile : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async fetchOrgCredentials(orgId: string): Promise<IOrgCredentials> {
    try {
      const orgCredentials = await this.organizationRepository.getOrganizationDetails(orgId);
      if (!orgCredentials.clientId) {
        throw new NotFoundException(ResponseMessages.organisation.error.notExistClientCred);
      }
      return {
        clientId: orgCredentials.clientId,
        clientSecret: orgCredentials.clientSecret
      };
    } catch (error) {
      this.logger.error(`Error in fetchOrgCredentials : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrgDetails(orgId: string): Promise<organisation> {
    try {
      const orgDetails = await this.organizationRepository.getOrganizationDetails(orgId);
      return orgDetails;
    } catch (error) {
      this.logger.error(`in getting organization details : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrgOwner(orgId: string): Promise<IOrganization> {
    try {
      const orgDetails = await this.organizationRepository.getOrganizationOwnerDetails(orgId, OrgRoles.OWNER);
      return orgDetails;
    } catch (error) {
      this.logger.error(`get organization profile : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async deleteOrganization(orgId: string, user: user): Promise<IDeleteOrganization> {
    try {
      const organizationDetails = await this.organizationRepository.getOrganizationDetails(orgId);

      if (!organizationDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
      }
      // Before any Keycloak role is removed or member emailed: an invitation's rows are permanent control
      // evidence (FLOW-ONB-02 Annex C), so the organisation it brought on is never deleted.
      if (0 < (await this.organizationRepository.countInvitationsNamingOrg(orgId))) {
        throw new ConflictException(ResponseMessages.organisation.error.orgNamedByInvitation);
      }
      if (0 < (await this.organizationRepository.countDesignationsNamingOrg(orgId))) {
        throw new ConflictException(ResponseMessages.organisation.error.orgNamedByDesignation);
      }

      // Refused before any Keycloak role is removed or member emailed; the database refuses it too.
      if (organizationDetails.isProtected) {
        throw new ForbiddenException(ResponseMessages.organisation.error.protectedOrgDelete);
      }

      const getUser = await this.organizationRepository.getUser(user?.id);
      const token = await this.clientRegistrationService.getManagementToken(getUser?.clientId, getUser?.clientSecret);

      const organizationInvitationDetails = await this.organizationRepository.getOrgInvitationsByOrg(orgId);

      const arrayEmail = organizationInvitationDetails.map((userData) => userData.email);
      this.logger.debug(`arrayEmail ::: ${JSON.stringify(arrayEmail)}`);

      // Fetch Keycloak IDs only if there are emails to process
      const keycloakUserIds =
        0 < arrayEmail.length
          ? (await this.getUserKeycloakIdByEmail(arrayEmail)).response.map((user) => user.keycloakUserId)
          : [];

      this.logger.log('Keycloak User Ids');

      // Delete user client roles in parallel
      const deleteUserRolesPromises = keycloakUserIds.map((keycloakUserId) =>
        this.clientRegistrationService.deleteUserClientRoles(organizationDetails?.idpId, token, keycloakUserId)
      );
      deleteUserRolesPromises.push(
        this.clientRegistrationService.deleteUserClientRoles(organizationDetails?.idpId, token, getUser?.keycloakUserId)
      );

      this.logger.debug(`deleteUserRolesPromises ::: ${JSON.stringify(deleteUserRolesPromises)}`);

      const deleteUserRolesResults = await Promise.allSettled(deleteUserRolesPromises);

      // Check for failures in deleting user roles
      const deletionFailures = deleteUserRolesResults.filter((result) => 'rejected' === result?.status);

      if (0 < deletionFailures.length) {
        this.logger.error(`deletionFailures ::: ${JSON.stringify(deletionFailures)}`);
        throw new NotFoundException(ResponseMessages.organisation.error.orgDataNotFoundInkeycloak);
      }

      const deletedOrgInvitationInfo: { email?: string; orgName?: string; orgRoleNames?: string[] }[] = [];
      const userIds = (await this.getUserKeycloakIdByEmail(arrayEmail)).response.map((user) => user.id);
      await Promise.all(
        userIds.map(async (userId) => {
          const userOrgRoleIds = await this.organizationRepository.getUserOrgRole(userId, orgId);
          this.logger.debug(`userOrgRoleIds ::::: ${JSON.stringify(userOrgRoleIds)}`);

          const userDetails = await this.organizationRepository.getUser(userId);
          this.logger.debug(`userDetails ::::: ${JSON.stringify(userDetails)}`);

          const orgRoles = await this.organizationRepository.getOrgRole(userOrgRoleIds);
          this.logger.debug(`orgRoles ::::: ${JSON.stringify(orgRoles)}`);

          const orgRoleNames = orgRoles.map((orgRoleName) => orgRoleName.name);
          const sendEmail = await this.sendEmailForOrgInvitationsMember(
            userDetails?.email,
            organizationDetails?.name,
            orgRoleNames
          );
          const newInvitation = {
            email: userDetails.email,
            orgName: organizationDetails?.name,
            orgRoleNames
          };

          // Step 3: Push the data into the array
          deletedOrgInvitationInfo.push(newInvitation);

          this.logger.log(
            `email: ${userDetails.email}, orgName: ${organizationDetails?.name}, orgRoles: ${JSON.stringify(orgRoleNames)}, sendEmail: ${sendEmail}`
          );
        })
      );

      // Delete organization data
      const { deletedUserActivity, deletedUserOrgRole, deleteOrg, deletedOrgInvitations, deletedNotification } =
        await this.organizationRepository.deleteOrg(orgId);

      this.logger.debug(`deletedUserActivity ::: ${JSON.stringify(deletedUserActivity)}`);
      this.logger.debug(`deletedUserOrgRole ::: ${JSON.stringify(deletedUserOrgRole)}`);
      this.logger.debug(`deleteOrg ::: ${JSON.stringify(deleteOrg)}`);
      this.logger.debug(`deletedOrgInvitations ::: ${JSON.stringify(deletedOrgInvitations)}`);

      const deletions = [
        { records: deletedUserActivity.count, tableName: `${PrismaTables.USER_ACTIVITY}` },
        { records: deletedUserOrgRole.count, tableName: `${PrismaTables.USER_ORG_ROLES}` },
        {
          records: deletedOrgInvitations.count,
          deletedOrgInvitationInfo,
          tableName: `${PrismaTables.ORG_INVITATIONS}`
        },
        { records: deletedNotification.count, tableName: `${PrismaTables.NOTIFICATION}` },
        { records: deleteOrg ? 1 : 0, tableName: `${PrismaTables.ORGANIZATION}` }
      ];

      // Log deletion activities in parallel
      await Promise.all(
        deletions.map(async ({ records, tableName, deletedOrgInvitationInfo }) => {
          if (records) {
            const txnMetadata: {
              deletedRecordsCount: number;
              deletedRecordInTable: string;
              deletedOrgInvitationInfo?: object[];
            } = {
              deletedRecordsCount: records,
              deletedRecordInTable: tableName
            };

            if (deletedOrgInvitationInfo) {
              txnMetadata.deletedOrgInvitationInfo = deletedOrgInvitationInfo;
            }

            const recordType = RecordType.ORGANIZATION;
            await this.userActivityRepository._orgDeletedActivity(orgId, user, txnMetadata, recordType);
          }
        })
      );

      return deleteOrg;
    } catch (error) {
      this.logger.error(`delete organization: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ?? error);
    }
  }

  async sendEmailForOrgInvitationsMember(email: string, orgName: string, orgRole: string[]): Promise<boolean> {
    const platformConfigData = await this.prisma.platform_config.findMany();
    const urlEmailTemplate = new DeleteOrgInvitationsEmail();
    const emailData = new EmailDto();
    emailData.emailFrom = platformConfigData[0].emailFrom;
    emailData.emailTo = email;
    emailData.emailSubject = `Removal of participation of “${orgName}”`;

    emailData.emailHtml = urlEmailTemplate.sendDeleteOrgMemberEmailTemplate(email, orgName, orgRole);

    //Email is sent to user for the verification through emailData
    const isEmailSent = await this.emailService.sendEmail(emailData);

    return isEmailSent;
  }

  async getUserKeycloakIdByEmail(userEmails: string[]): Promise<{
    response;
  }> {
    try {
      const pattern = {
        cmd: 'get-user-keycloak-id'
      };

      return this.organizationServiceProxy
        .send(pattern, userEmails)
        .pipe(
          map((response: string) => ({
            response
          }))
        )
        .toPromise()
        .catch((error) => {
          this.logger.error(`getUserKeycloakIdByEmail catch: ${JSON.stringify(error)}`);
          throw new HttpException(
            {
              status: error?.statusCode,
              error: error?.message
            },
            error.error
          );
        });
    } catch (error) {
      this.logger.error(`[getUserKeycloakIdByEmail] - error in get keycloak id by email : ${JSON.stringify(error)}`);
      throw error;
    }
  }

  async _getOrgAgentApiKey(orgId: string): Promise<string> {
    const pattern = { cmd: 'get-org-agent-api-key' };
    const payload = { orgId };

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const message = await this.organizationServiceProxy.send(pattern, payload).toPromise();
      return message;
    } catch (error) {
      this.logger.error(`catch: ${JSON.stringify(error)}`);
      const status = resolveHttpStatus(error?.status, error?.code);
      throw new HttpException(
        {
          status,
          error: error.message
        },
        status
      );
    }
  }

  async registerOrgsMapUsers(): Promise<string> {
    try {
      const unregisteredOrgsList = await this.organizationRepository.getUnregisteredClientOrgs();

      if (!unregisteredOrgsList || 0 === unregisteredOrgsList.length) {
        throw new NotFoundException('Unregistered client organizations not found');
      }

      for (const org of unregisteredOrgsList) {
        const userOrgRoles = 0 < org['userOrgRoles'].length && org['userOrgRoles'];

        const ownerUserList =
          0 < org['userOrgRoles'].length &&
          userOrgRoles.filter((userOrgRole) => userOrgRole.orgRole.name === OrgRoles.OWNER);

        const ownerUser = 0 < ownerUserList.length && ownerUserList[0].user;

        const orgObj = {
          id: org.id,
          idpId: org.idpId,
          name: org.name,
          ownerId: ownerUser.id,
          ownerEmail: ownerUser.email,
          ownerKeycloakId: ownerUser.keycloakUserId
        };

        if (orgObj.ownerKeycloakId) {
          const orgCredentials = await this.registerToKeycloak(
            orgObj.name,
            orgObj.id,
            orgObj.ownerKeycloakId,
            orgObj.ownerId,
            true
          );

          const { clientId, idpId, clientSecret } = orgCredentials;

          const updateOrgData = {
            clientId,
            clientSecret: this.maskString(clientSecret),
            idpId
          };

          const updatedOrg = await this.organizationRepository.updateOrganizationById(updateOrgData, orgObj.id);

          this.logger.log(`updatedOrg::`, updatedOrg);

          const usersToRegisterList = userOrgRoles.filter((userOrgRole) => null !== userOrgRole.user.keycloakUserId);

          const userDetails = await this.organizationRepository.getUser(orgObj.ownerId);
          const token = await this.clientRegistrationService.getManagementToken(
            userDetails.clientId,
            userDetails.clientSecret
          );
          const clientRolesList = await this.clientRegistrationService.getAllClientRoles(idpId, token);

          const deletedUserDetails: string[] = [];
          for (const userRole of usersToRegisterList) {
            const user = userRole.user;

            const matchedClientRoles = clientRolesList
              .filter((role) => userRole.orgRole.name === role.name)
              .map((clientRole) => ({ roleId: userRole.orgRole.id, idpRoleId: clientRole.id, name: clientRole.name }));

            if (!deletedUserDetails.includes(user.id)) {
              const [, deletedUserRoleRecords] = await Promise.all([
                this.clientRegistrationService.deleteUserClientRoles(idpId, token, user.keycloakUserId),
                this.userOrgRoleService.deleteOrgRoles(user.id, orgObj.id)
              ]);

              this.logger.log(`deletedUserRoleRecords::`, deletedUserRoleRecords);

              deletedUserDetails.push(user.id);
            }

            await Promise.all([
              this.clientRegistrationService.createUserClientRole(
                idpId,
                token,
                user.keycloakUserId,
                matchedClientRoles.map((role) => ({ id: role.idpRoleId, name: role.name }))
              ),
              this.userOrgRoleService.updateUserOrgRole(
                user.id,
                orgObj.id,
                matchedClientRoles.map((role) => ({ roleId: role.roleId, idpRoleId: role.idpRoleId }))
              )
            ]);
            this.logger.log(`Organization client created and users mapped to roles`);
          }
        }
      }

      return '';
    } catch (error) {
      this.logger.error(`Error in registerOrgsMapUsers: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async deleteOrganizationInvitation(orgId: string, invitationId: string, userId: string): Promise<boolean> {
    try {
      // The audit record names who revoked it, so an unattributed request is refused.
      if (!userId) {
        throw new BadRequestException(ResponseMessages.organisation.error.invitationActorRequired);
      }

      const invitationDetails = await this.organizationRepository.getInvitationById(invitationId);

      // Check invitation is present
      if (!invitationDetails) {
        throw new NotFoundException(ResponseMessages.user.error.invitationNotFound);
      }

      // Check if delete process initiated by the org who has created invitation
      if (orgId !== invitationDetails.orgId) {
        throw new ForbiddenException(ResponseMessages.organisation.error.deleteOrgInvitation);
      }

      // Check if invitation is already accepted/rejected
      if (Invitation.PENDING !== invitationDetails.status) {
        throw new BadRequestException(ResponseMessages.organisation.error.invitationStatusInvalid);
      }

      // FLOW-ORG-02 A1a: the organisation's own owners and admins cannot cancel NDI's handover to the official.
      if (await this.organizationRepository.isHandoverInvitation(invitationId)) {
        throw new ConflictException(ResponseMessages.organisation.error.handoverInvitationRevoke);
      }

      await this.organizationRepository.revokeOrgInvitation(invitationDetails, userId);

      return true;
    } catch (error) {
      this.logger.error(`delete organization invitation: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async storeOrgWebhookEndpoint(orgId: string, notificationWebhook: string): Promise<string> {
    const pattern = { cmd: 'register-org-webhook-endpoint-for-notification' };
    const payload = {
      orgId,
      notificationWebhook
    };

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const message = await this.natsClient.send<any>(this.organizationServiceProxy, pattern, payload);
      return message;
    } catch (error) {
      this.logger.error(`catch: ${JSON.stringify(error)}`);
      throw new HttpException(
        {
          status: error.status,
          error: error.message
        },
        error.status
      );
    }
  }

  /**
   *
   * @param orgId
   * @returns fetch organization did list
   */
  async getOrgDidList(orgId: string): Promise<IDidList[]> {
    try {
      return await this.organizationRepository.getAllOrganizationDid(orgId);
    } catch (error) {
      this.logger.error(`get Org dids: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getAgentTypeByAgentTypeId(orgAgentTypeId: string): Promise<string> {
    try {
      return await this.organizationRepository.getAgentTypeByAgentTypeId(orgAgentTypeId);
    } catch (error) {
      this.logger.error(`get getAgentTypeByAgentTypeId error: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrgRolesDetails(roleName: string): Promise<object> {
    try {
      const orgRoleDetails = await this.organizationRepository.getOrgRoles(roleName);
      return orgRoleDetails;
    } catch (error) {
      this.logger.error(`in getting organization role details : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getAllOrgRoles(): Promise<IOrgRoles[]> {
    try {
      const orgRoleDetails = await this.organizationRepository.getAllOrgRolesDetails();
      return orgRoleDetails;
    } catch (error) {
      this.logger.error(`in getting all organization roles : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrgRolesDetailsByIds(orgRoles: string[]): Promise<object[]> {
    try {
      const orgRoleDetails = await this.organizationRepository.getOrgRolesById(orgRoles);
      return orgRoleDetails;
    } catch (error) {
      this.logger.error(`in getting org roles by id : ${JSON.stringify(error)}`);
    }
  }

  async getOrganisationsByIds(organisationIds): Promise<object[]> {
    try {
      return await this.organizationRepository.getOrganisationsByIds(organisationIds);
    } catch (error) {
      this.logger.error(`get getOrganisationsByIds error: ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async getOrgAgentDetailsForEcosystem(data: { orgIds: string[]; search: string }): Promise<IOrgDetails> {
    try {
      const getAllOrganizationDetails = await this.organizationRepository.handleGetOrganisationData(data);

      if (!getAllOrganizationDetails) {
        throw new NotFoundException(ResponseMessages.ledger.error.NotFound);
      }

      return getAllOrganizationDetails;
    } catch (error) {
      this.logger.error(`Error in getOrgAgentDetailsForEcosystem: ${error}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  async generateClientApiToken(generateTokenDetails: ClientTokenDto): Promise<{ token: string }> {
    try {
      // Fetch organization and fail fast if not found
      const orgDetails = await this.organizationRepository.getOrganizationDetails(generateTokenDetails.orgId);
      if (!orgDetails) {
        throw new NotFoundException(ResponseMessages.organisation.error.orgNotFound);
      }

      // Compose keys
      const clientIdKey = `${generateTokenDetails.clientAlias}_KEYCLOAK_MANAGEMENT_CLIENT_ID`;
      const clientSecretKey = `${generateTokenDetails.clientAlias}_KEYCLOAK_MANAGEMENT_CLIENT_SECRET`;

      // Fetch env vars once
      const encryptedClientId = process.env[clientIdKey];
      const encryptedClientSecret = process.env[clientSecretKey];

      // Fail fast if not present
      if (!encryptedClientId || !encryptedClientSecret) {
        throw new NotFoundException(ResponseMessages.organisation.error.invalidClientCredentials);
      }

      // Decrypt env vars once
      const decryptedClientId = await this.commonService.decryptPassword(encryptedClientId);
      if (!decryptedClientId) {
        throw new NotFoundException(ResponseMessages.organisation.error.invalidClientCredentials);
      }
      const decryptedSecret = await this.commonService.decryptPassword(encryptedClientSecret);
      if (!decryptedSecret) {
        throw new NotFoundException(ResponseMessages.organisation.error.invalidClientCredentials);
      }

      // Guard clauses for validation
      if (generateTokenDetails.clientAlias.toLowerCase() !== decryptedClientId.toLowerCase()) {
        throw new NotFoundException(ResponseMessages.organisation.error.invalidClientCredentials);
      }
      if (generateTokenDetails.clientSecret !== decryptedSecret) {
        throw new NotFoundException(ResponseMessages.organisation.error.invalidClientCredentials);
      }

      // Generate admin token
      const adminTokenDetails =
        await this.clientRegistrationService.generateTokenUsingAdminCredentials(generateTokenDetails);
      if (!adminTokenDetails?.access_token) {
        throw new InternalServerErrorException(ResponseMessages.organisation.error.adminTokenDetails);
      }

      // Fetch client details
      const clientDetails = await this.clientRegistrationService.fetchClientDetails(
        generateTokenDetails.orgId,
        adminTokenDetails.access_token
      );
      if (!clientDetails?.length) {
        throw new NotFoundException(ResponseMessages.organisation.error.clientDetails);
      }

      // Authenticate client
      const { secret } = clientDetails[0];
      const authenticationResult = await this.authenticateClientKeycloak(generateTokenDetails.orgId, secret);

      return { token: authenticationResult.access_token };
    } catch (error) {
      this.logger.error(`in generating issuer api token: ${JSON.stringify(error)}`);
      throw new RpcException(error.response || error);
    }
  }

  async getAllOrganisation(pageNumber: number, pageSize: number, orgId: string, search = ''): Promise<IAllOrgsNameId> {
    try {
      return await this.organizationRepository.getAllOrganizations(search, pageNumber, orgId, pageSize);
    } catch (error) {
      this.logger.error(`In getAllOrganisation : ${JSON.stringify(error)}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }
}
