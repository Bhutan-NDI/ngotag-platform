import { Module } from '@nestjs/common';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { CommonConstants } from '@credebl/common/common.constant';
import { NATSClient } from '@credebl/common/NATSClient';
import { getNatsOptions } from '@credebl/common/nats.config';
import { AdoptionsController } from './adoptions.controller';
import { DesignationsController, PlatformDesignationsController } from './designations.controller';
import { DesignationsService } from './designations.service';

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
  controllers: [PlatformDesignationsController, DesignationsController, AdoptionsController],
  providers: [DesignationsService, NATSClient]
})
export class DesignationsModule {}
