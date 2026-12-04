import { ClientsModule, Transport } from '@nestjs/microservices';
import { Logger, Module } from '@nestjs/common';
import { OrgRolesModule, OrgRolesService } from '@credebl/org-roles';

import { ClientRegistrationService } from '@credebl/client-registration';
import { CommonConstants } from '@credebl/common/common.constant';
import { CommonModule } from '@credebl/common';
import { ContextInterceptorModule } from '@credebl/context/contextInterceptorModule';
import { FidoModule } from './fido/fido.module';
import { GlobalConfigModule } from '@credebl/config/global-config.module';
import {
  IDENTITY_ANCHOR_KEY_PROVIDER,
  IdentityAnchorKeyProvider,
  createIdentityAnchorKeyProvider
} from '@credebl/identity-anchor';
import { IdentityAnchoringService } from './identity-anchor/identity-anchoring.service';
import { IdentityConfirmationController } from './identity-confirmation/identity-confirmation.controller';
import { IdentityConfirmationService } from './identity-confirmation/identity-confirmation.service';
import { PrismaIdentityConfirmationStore } from './identity-confirmation/identity-confirmation.repository';
import { NatsIdentityVerificationGateway } from './identity-confirmation/identity-verification.gateway';
import {
  IDENTITY_CONFIRMATION_STORE,
  IDENTITY_VERIFICATION_GATEWAY
} from './identity-confirmation/identity-confirmation.types';
import { IDENTITY_PROOF_SETTINGS, identityProofSettings } from './identity-confirmation/identity-proof';
import { KeycloakUrlService } from '@credebl/keycloak-url';
import { LoggerModule } from '@credebl/logger/logger.module';
import { NATSClient } from '@credebl/common/NATSClient';
import { OrgRolesRepository } from 'libs/org-roles/repositories';
import { ConfigModule as PlatformConfig } from '@credebl/config/config.module';
import { PrismaService } from '@credebl/prisma-service';
import { SupabaseService } from '@credebl/supabase';
import { UserActivityRepository } from 'libs/user-activity/repositories';
import { UserActivityService } from '@credebl/user-activity';
import { UserController } from './user.controller';
import { UserDevicesRepository } from '../repositories/user-device.repository';
import { UserOrgRolesRepository } from 'libs/user-org-roles/repositories';
import { UserOrgRolesService } from '@credebl/user-org-roles';
import { UserRepository } from '../repositories/user.repository';
import { UserService } from './user.service';
import { getNatsOptions } from '@credebl/common/nats.config';

@Module({
  imports: [
    ClientsModule.register([
      {
        name: 'NATS_CLIENT',
        transport: Transport.NATS,
        options: getNatsOptions(CommonConstants.USER_SERVICE, process.env.USER_NKEY_SEED, process.env.NATS_CREDS_FILE)
      }
    ]),

    CommonModule,
    GlobalConfigModule,
    LoggerModule,
    PlatformConfig,
    ContextInterceptorModule,
    FidoModule,
    OrgRolesModule
  ],
  controllers: [UserController, IdentityConfirmationController],
  providers: [
    UserService,
    UserRepository,
    PrismaService,
    Logger,
    ClientRegistrationService,
    SupabaseService,
    KeycloakUrlService,
    OrgRolesService,
    UserOrgRolesService,
    OrgRolesRepository,
    UserOrgRolesRepository,
    UserActivityService,
    UserActivityRepository,
    UserDevicesRepository,
    NATSClient,
    {
      // AWS KMS when ANCHOR_KMS_KEY_ID is set; otherwise identity confirmation fails closed (503)
      // and the rest of the user service is unaffected.
      provide: IDENTITY_ANCHOR_KEY_PROVIDER,
      useFactory: (logger: Logger): IdentityAnchorKeyProvider => createIdentityAnchorKeyProvider(process.env, logger),
      inject: [Logger]
    },
    IdentityAnchoringService,
    // "Confirm your identity": off (503) until IDENTITY_VERIFIER_ORG_ID, IDENTITY_PROOF_SCHEMA_URL and
    // IDENTITY_PROOF_ISSUER_DIDS are set; the rest of the user service is unaffected.
    { provide: IDENTITY_PROOF_SETTINGS, useValue: identityProofSettings },
    { provide: IDENTITY_CONFIRMATION_STORE, useClass: PrismaIdentityConfirmationStore },
    { provide: IDENTITY_VERIFICATION_GATEWAY, useClass: NatsIdentityVerificationGateway },
    IdentityConfirmationService
  ],
  exports: [UserRepository]
})
export class UserModule {}
