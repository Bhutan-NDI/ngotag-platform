import { CommonService } from '@credebl/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { ConfigModule } from '@nestjs/config';
import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { IdentityConfirmationController } from './identity-confirmation.controller';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { getNatsOptions } from '@credebl/common/nats.config';
import { CommonConstants } from '@credebl/common/common.constant';
import { NATSClient } from '@credebl/common/NATSClient';
import { OrganisationInvitationsModule } from '../organisation-invitations/organisation-invitations.module';

@Module({
  imports: [
    HttpModule,
    OrganisationInvitationsModule,
    ConfigModule.forRoot(),
    ClientsModule.register([
      {
        name: 'NATS_CLIENT',
        transport: Transport.NATS,
        options: getNatsOptions(
          CommonConstants.USER_SERVICE,
          process.env.API_GATEWAY_NKEY_SEED,
          process.env.NATS_CREDS_FILE
        )
      }
    ])
  ],
  controllers: [UserController, IdentityConfirmationController],
  providers: [UserService, CommonService, NATSClient]
})
export class UserModule {}
