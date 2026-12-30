import { ClientsModule, Transport } from '@nestjs/microservices';
import { Logger, Module } from '@nestjs/common';

import { CommonModule } from '@credebl/common';
import { OrgRolesRepository } from 'libs/org-roles/repositories';
import { OrgRolesService } from '@credebl/org-roles';
import { OrganizationController } from './organization.controller';
import { OrganizationRepository } from '../repositories/organization.repository';
import { OrganizationService } from './organization.service';
import { InvitedRegistrationService } from './designations/invited-registration.service';
import { PrismaService } from '@credebl/prisma-service';
import { UserActivityRepository } from 'libs/user-activity/repositories';
import { UserActivityService } from '@credebl/user-activity';
import { UserOrgRolesRepository } from 'libs/user-org-roles/repositories';
import { UserOrgRolesService } from '@credebl/user-org-roles';
import { UserRepository } from 'apps/user/repositories/user.repository';
import { CacheModule } from '@nestjs/cache-manager';
import { getNatsOptions } from '@credebl/common/nats.config';
import { ClientRegistrationService } from '@credebl/client-registration';
import { KeycloakUrlService } from '@credebl/keycloak-url';

import { StorageModule } from '@credebl/storage';
import { CommonConstants } from '@credebl/common/common.constant';
import { GlobalConfigModule } from '@credebl/config/global-config.module';
import { ConfigModule as PlatformConfig } from '@credebl/config/config.module';
import { LoggerModule } from '@credebl/logger/logger.module';
import { ContextInterceptorModule } from '@credebl/context/contextInterceptorModule';
import { NATSClient } from '@credebl/common/NATSClient';
import { OrganisationInvitationsController } from './organisation-invitations/organisation-invitations.controller';
import { OrganisationInvitationsService } from './organisation-invitations/organisation-invitations.service';
import { OrganisationInvitationExpiryScheduler } from './organisation-invitations/organisation-invitation-expiry.scheduler';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaOrganisationInvitationStore } from './organisation-invitations/organisation-invitations.repository';
import {
  AnchoredIdentityCheck,
  ChainedInvitationAudit,
  EmailInvitationNotifier,
  MarkedRootAccountPolicy
} from './organisation-invitations/organisation-invitations.adapters';
import {
  IDENTITY_CONFIRMATION_CHECK,
  INVITATION_AUDIT,
  INVITATION_DESIGNATIONS,
  INVITATION_NOTIFIER,
  ORGANISATION_INVITATION_STORE,
  ROOT_ACCOUNT_POLICY
} from './organisation-invitations/organisation-invitations.types';
import { DesignationsService } from './designations/designations.service';
import { PrismaDesignationStore } from './designations/designations.repository';
import {
  DESIGNATION_STORE,
  HANDOVER_NOTIFIER,
  NDI_SERVICE_PRINCIPAL,
  NdiServicePrincipal
} from './designations/designations.types';
import { DesignationsController } from './designations/designations.controller';
import { AdoptionDraftsService } from './designations/adoption-drafts.service';
import { DESIGNATION_NOTIFIER, DesignationDecisionsService } from './designations/designation-decisions.service';
import { EmailDesignationNotifier } from './designations/designation-notifier';
import { RegisterInvitationDesignations } from './designations/invitation-designations.adapter';
import { PlatformDesignations } from './designations/platform-designations';
import { EmailHandoverNotifier } from './designations/handover-notifier';
import { HandoverAnswers } from './designations/handover-answers';
import { NdiAccessService } from './designations/ndi-access.service';
import {
  ACTIVATION_READINGS,
  ActivationChecks,
  ENTITLEMENT_READER,
  ROLE_HOLDINGS
} from './designations/activation-checks';
import { ActivationLock } from './designations/activation-lock';
import { ActivationRetryCandidates } from './designations/activation-retry-candidates.repository';
import { ActivationRetryScheduler } from './designations/activation-retry.scheduler';
import {
  ActivationOrchestrator,
  PRINCIPAL_ACCEPTANCE,
  TRUST_REGISTRY_LISTING
} from './designations/activation-orchestrator';
import { PrismaActivationReadings } from './designations/activation-readings.repository';
import { MarketplaceEntitlementReader } from './designations/marketplace-entitlements';
import { OrganisationRoleHoldings } from './designations/organisation-role-holdings';
import { TRUST_REGISTRY_CLIENT, TrustRegistryClient, createTrustRegistryClient } from '@credebl/trust-registry';
import { TrustRegistryDesignationListing } from './designations/trust-registry-designation-listing';
import { TrustRegistryListings } from './designations/trust-registry-listings';
import { TrustRegistrySync } from './designations/trust-registry-sync';
import { TrustRegistryRetryScheduler } from './designations/trust-registry-retry.scheduler';
import { PRINCIPAL_GRANTS, PrincipalAcceptance, PrismaPrincipalGrants } from './designations/principal-acceptance';
import {
  HttpPrincipalGateway,
  PRINCIPAL_GATEWAY,
  PRINCIPAL_SETTINGS,
  PrincipalGateway,
  PrincipalSettings,
  principalSettings
} from './designations/principal-gateway';

@Module({
  imports: [
    ClientsModule.register([
      {
        name: 'NATS_CLIENT',
        transport: Transport.NATS,
        options: getNatsOptions(
          CommonConstants.ORGANIZATION_SERVICE,
          process.env.ORGANIZATION_NKEY_SEED,
          process.env.NATS_CREDS_FILE
        )
      }
    ]),
    CommonModule,
    StorageModule,
    GlobalConfigModule,
    LoggerModule,
    PlatformConfig,
    ContextInterceptorModule,
    CacheModule.register(),
    ScheduleModule.forRoot()
  ],
  controllers: [OrganizationController, OrganisationInvitationsController, DesignationsController],
  providers: [
    OrganizationService,
    InvitedRegistrationService,
    OrganizationRepository,
    PrismaService,
    Logger,
    OrgRolesService,
    UserOrgRolesService,
    OrgRolesRepository,
    UserActivityRepository,
    UserActivityRepository,
    UserOrgRolesRepository,
    UserRepository,
    UserActivityService,
    ClientRegistrationService,
    KeycloakUrlService,
    NATSClient,
    // Kind O and Kind A invitations (FLOW-ONB-02)
    OrganisationInvitationsService,
    OrganisationInvitationExpiryScheduler,
    {
      provide: ORGANISATION_INVITATION_STORE,
      useFactory: (prisma: PrismaService): PrismaOrganisationInvitationStore =>
        new PrismaOrganisationInvitationStore(prisma),
      inject: [PrismaService]
    },
    { provide: ROOT_ACCOUNT_POLICY, useClass: MarkedRootAccountPolicy },
    { provide: IDENTITY_CONFIRMATION_CHECK, useClass: AnchoredIdentityCheck },
    { provide: INVITATION_AUDIT, useClass: ChainedInvitationAudit },
    { provide: INVITATION_NOTIFIER, useClass: EmailInvitationNotifier },
    { provide: INVITATION_DESIGNATIONS, useClass: RegisterInvitationDesignations },
    // The designation register and the authority's decision on it
    DesignationsService,
    DesignationDecisionsService,
    NdiAccessService,
    AdoptionDraftsService,
    // NDI's service account, which accepts through the gateway what an authority's owner grants it
    { provide: PRINCIPAL_SETTINGS, useFactory: (): PrincipalSettings | null => principalSettings() },
    {
      provide: PRINCIPAL_GATEWAY,
      useFactory: (settings: PrincipalSettings | null): PrincipalGateway | null =>
        settings ? new HttpPrincipalGateway(settings) : null,
      inject: [PRINCIPAL_SETTINGS]
    },
    {
      provide: PRINCIPAL_GRANTS,
      useFactory: (prisma: PrismaService): PrismaPrincipalGrants => new PrismaPrincipalGrants(prisma),
      inject: [PrismaService]
    },
    { provide: PRINCIPAL_ACCEPTANCE, useClass: PrincipalAcceptance },
    // Activation (FLOW-ORG-02 steps 3 to 5)
    ActivationOrchestrator,
    ActivationLock,
    ActivationRetryCandidates,
    ActivationRetryScheduler,
    ActivationChecks,
    { provide: ACTIVATION_READINGS, useClass: PrismaActivationReadings },
    { provide: ENTITLEMENT_READER, useClass: MarketplaceEntitlementReader },
    { provide: ROLE_HOLDINGS, useClass: OrganisationRoleHoldings },
    // Step 4a (EW-FLOW4-SD §7.2, §7.3). Without the TRUST_REGISTRY_* settings every registry call fails closed, so
    // activation stops at the listing and retries, as it did before this was connected.
    {
      provide: TRUST_REGISTRY_CLIENT,
      useFactory: (): TrustRegistryClient => createTrustRegistryClient(process.env, new Logger('TrustRegistry'))
    },
    TrustRegistryListings,
    TrustRegistrySync,
    TrustRegistryRetryScheduler,
    { provide: TRUST_REGISTRY_LISTING, useClass: TrustRegistryDesignationListing },
    {
      provide: DESIGNATION_STORE,
      useFactory: (prisma: PrismaService): PrismaDesignationStore => new PrismaDesignationStore(prisma),
      inject: [PrismaService]
    },
    { provide: INVITATION_DESIGNATIONS, useClass: RegisterInvitationDesignations },
    // The Platform Admins' Kind E endpoints (FLOW-ORG-02 A1, A1a, A3, E12)
    PlatformDesignations,
    { provide: HANDOVER_NOTIFIER, useClass: EmailHandoverNotifier },
    // The official's answer to a handover invitation (A1a, E14)
    HandoverAnswers,
    {
      provide: NDI_SERVICE_PRINCIPAL,
      useFactory: (): NdiServicePrincipal => ({
        email: process.env.NDI_SERVICE_PRINCIPAL_EMAIL?.trim().toLowerCase() || null
      })
    },
    { provide: DESIGNATION_NOTIFIER, useClass: EmailDesignationNotifier }
  ],
  exports: [OrganizationRepository]
})
export class OrganizationModule {}
