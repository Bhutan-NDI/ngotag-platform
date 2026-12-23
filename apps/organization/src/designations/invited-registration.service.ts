import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { Prisma, organisation } from '@prisma/client';
import { ClientRegistrationService } from '@credebl/client-registration';
import { PrismaService } from '@credebl/prisma-service';
import { UserOrgRolesService } from '@credebl/user-org-roles';
import { CreateOrganizationDto } from '../../dtos/create-organization.dto';
import { OrganizationRepository } from '../../repositories/organization.repository';
import {
  InvitationKind,
  InvitationPurpose,
  InvitationStatus
} from '../organisation-invitations/organisation-invitations.types';
import { OrganizationService } from '../organization.service';
import { DesignationsService } from './designations.service';
import { DesignationError, DesignationStatus } from './designations.types';

// Long enough for the Keycloak calls that set up an organisation's client and roles.
const REGISTRATION_TIMEOUT_MS = 60_000;

const ALREADY_USED = 'This invitation has already been used to register an organisation.';

type HeldInvitation = Prisma.organisation_invitationsGetPayload<{
  include: { designation: { select: { status: true } }; registeredOrg: true };
}>;

/** Registers the one organisation an accepted foundational-issuer invitation names, for the official who accepted it. */
@Injectable()
export class InvitedRegistrationService {
  private readonly logger = new Logger(InvitedRegistrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: OrganizationService,
    private readonly organizationRepository: OrganizationRepository,
    private readonly designations: DesignationsService,
    private readonly clients: ClientRegistrationService,
    private readonly userOrgRoles: UserOrgRolesService
  ) {}

  async register(createOrgDto: CreateOrganizationDto, userId: string, keycloakUserId: string): Promise<organisation> {
    const { invitationId } = createOrgDto;
    try {
      return await this.oneAtATime(invitationId, async () => {
        const invitation = await this.heldBy(userId, invitationId);
        if (invitation.registeredOrg) {
          return this.finish(invitation.registeredOrg, createOrgDto, userId, keycloakUserId);
        }
        if (DesignationStatus.PENDING !== invitation.designation?.status) {
          throw new ConflictException('The designation this invitation is for is no longer open.');
        }
        if (createOrgDto.name !== invitation.orgName) {
          throw new BadRequestException(`This invitation is to register "${invitation.orgName}".`);
        }
        return this.organizations.createOrganization(createOrgDto, userId, keycloakUserId, (tx, orgId) =>
          this.link(tx, invitation, orgId, userId)
        );
      });
    } catch (error) {
      if (error instanceof RpcException) {
        throw error;
      }
      this.logger.warn(`Registration by invitation ${invitationId} failed: ${error?.name ?? 'unknown error'}`);
      throw new RpcException(error.response ? error.response : error);
    }
  }

  // The transaction only holds the lock: a second request must not touch a Keycloak client the first is still creating.
  private oneAtATime<T>(invitationId: string, work: () => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${`invited-registration:${invitationId}`})) AS "locked"`;
        if (!locked) {
          throw new ConflictException('This organisation is already being registered. Try again in a moment.');
        }
        return work();
      },
      { timeout: REGISTRATION_TIMEOUT_MS }
    );
  }

  private async heldBy(userId: string, invitationId: string): Promise<HeldInvitation> {
    const invitation = await this.prisma.organisation_invitations.findFirst({
      where: {
        id: invitationId,
        kind: InvitationKind.ORGANISATION,
        purpose: InvitationPurpose.FOUNDATIONAL_ISSUER,
        status: InvitationStatus.ACCEPTED,
        acceptedBy: userId
      },
      include: { designation: { select: { status: true } }, registeredOrg: true }
    });
    if (!invitation) {
      throw new ForbiddenException('You do not have an accepted invitation to register this organisation.');
    }
    return invitation;
  }

  /** Records the new organisation on the invitation and its designation; a refusal rolls the organisation back too. */
  private async link(
    tx: Prisma.TransactionClient,
    invitation: HeldInvitation,
    orgId: string,
    userId: string
  ): Promise<void> {
    const { count } = await tx.organisation_invitations.updateMany({
      where: { id: invitation.id, status: InvitationStatus.ACCEPTED, acceptedBy: userId, registeredOrgId: null },
      data: { registeredOrgId: orgId, lastChangedBy: userId, lastChangedDateTime: new Date() }
    });
    if (1 !== count) {
      throw new ConflictException(ALREADY_USED);
    }
    try {
      await this.designations.linkOrganisation(invitation.designationId, orgId, userId, { tx });
    } catch (error) {
      // The organisation routes answer with Nest's error body, which a designation error does not carry.
      throw error instanceof DesignationError ? new ConflictException(error.message) : error;
    }
  }

  /** Finishes an organisation whose Keycloak set-up failed part-way, so the official keeps it and can carry on. */
  private async finish(
    org: organisation,
    createOrgDto: CreateOrganizationDto,
    userId: string,
    keycloakUserId: string
  ): Promise<organisation> {
    // Other members mean it was set up before, so finishing it again could hand ownership back to a former owner.
    const others = await this.prisma.user_org_roles.count({ where: { orgId: org.id, userId: { not: userId } } });
    if (org.idpId || 0 < others) {
      throw new ConflictException(ALREADY_USED);
    }
    try {
      const { clientId, clientSecret } = await this.organizationRepository.getUser(userId);
      const token = await this.clients.getManagementToken(clientId, clientSecret);
      // Keycloak refuses a second client with the same id, so what the failed attempt left is replaced.
      const [unfinished] = await this.clients.fetchClientDetails(org.id, token);
      if (unfinished) {
        await this.clients.deleteClient(unfinished.id, token);
      }
      await this.userOrgRoles.deleteOrgRoles(userId, org.id);
    } catch (error) {
      this.logger.error(`Organisation ${org.id} could not be finished: ${error?.name ?? 'unknown error'}`);
      throw new InternalServerErrorException('Unable to create client');
    }
    return this.organizations.completeRegistration(org, createOrgDto, userId, keycloakUserId, true);
  }
}
