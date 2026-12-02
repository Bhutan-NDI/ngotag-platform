import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { CommonConstants } from '@credebl/common/common.constant';
import { NATSClient } from '@credebl/common/NATSClient';
import { getNatsOptions } from '@credebl/common/nats.config';
import { OrganisationInvitationsController } from './organisation-invitations.controller';
import { OrganisationInvitationsService } from './organisation-invitations.service';

@Module({
  imports: [
    ClientsModule.register([
      {
        name: 'NATS_CLIENT',
        transport: Transport.NATS,
        options: getNatsOptions(
          CommonConstants.ORGANIZATION_SERVICE,
          process.env.API_GATEWAY_NKEY_SEED,
          process.env.NATS_CREDS_FILE
        )
      }
    ])
  ],
  controllers: [OrganisationInvitationsController],
  providers: [OrganisationInvitationsService, NATSClient],
  // UserController serves GET /users/organisation-invitations (see there for why).
  exports: [OrganisationInvitationsService]
})
export class OrganisationInvitationsModule {}
