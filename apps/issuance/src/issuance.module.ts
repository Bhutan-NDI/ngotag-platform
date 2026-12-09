import { BULK_ISSUANCE_JOB_OPTIONS } from './bulk-issuance-job-options';
import { CommonModule } from '@credebl/common';
import { PrismaService } from '@credebl/prisma-service';
import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ClientsModule, Transport } from '@nestjs/microservices';
import { IssuanceController } from './issuance.controller';
import { IssuanceRepository } from './issuance.repository';
import { IssuanceService } from './issuance.service';
import { getNatsOptions } from '@credebl/common/nats.config';
import { OutOfBandIssuance } from '../templates/out-of-band-issuance.template';
import { EmailDto } from '@credebl/common/dtos/email.dto';
import { BullModule, BullRootModuleOptions } from '@nestjs/bull';
import { CacheModule } from '@nestjs/cache-manager';
import { IssuanceWorkCoordinator } from './issuance-work.coordinator';
import { BulkIssuanceProcessor } from './issuance.processor';
import { BulkIssuanceDrain } from './bulk-issuance-drain';
import { StorageModule } from '@credebl/storage';
import { UserActivityRepository } from 'libs/user-activity/repositories';
import { CommonConstants, MICRO_SERVICE_NAME } from '@credebl/common/common.constant';
import { LoggerModule } from '@credebl/logger/logger.module';
import { ConfigModule as PlatformConfig } from '@credebl/config/config.module';
import { ContextInterceptorModule } from '@credebl/context/contextInterceptorModule';
import { GlobalConfigModule } from '@credebl/config/global-config.module';
import { NATSClient } from '@credebl/common/NATSClient';
import { BULK_ISSUANCE_PREFIX, BullClientType, IssuanceRedis, IssuanceRedisModule } from './issuance-redis';
import { RedisClient } from '@credebl/common/redis-connection';

@Module({
  imports: [
    ConfigModule.forRoot(),
    ClientsModule.register([
      {
        name: 'NATS_CLIENT',
        transport: Transport.NATS,
        options: getNatsOptions(
          CommonConstants.ISSUANCE_SERVICE,
          process.env.ISSUANCE_NKEY_SEED,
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
    IssuanceRedisModule,
    BullModule.forRootAsync({
      imports: [IssuanceRedisModule],
      inject: [IssuanceRedis],
      useFactory: (redis: IssuanceRedis): BullRootModuleOptions => ({
        createClient: (type: BullClientType): RedisClient => redis.forBull(type)
      })
    }),
    BullModule.registerQueue({
      name: 'bulk-issuance',
      prefix: BULK_ISSUANCE_PREFIX,
      defaultJobOptions: BULK_ISSUANCE_JOB_OPTIONS,
      settings: { maxStalledCount: 0 }
    })
  ],
  controllers: [IssuanceController],
  providers: [
    IssuanceService,
    IssuanceRepository,
    UserActivityRepository,
    PrismaService,
    Logger,
    OutOfBandIssuance,
    EmailDto,
    BulkIssuanceProcessor,
    BulkIssuanceDrain,
    IssuanceWorkCoordinator,
    NATSClient,
    {
      provide: MICRO_SERVICE_NAME,
      useValue: 'IssuanceService'
    }
  ],
  exports: [CacheModule]
})
export class IssuanceModule {}
