import { Injectable, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { RedisConnection, createRedisConnection } from '@credebl/redis-connection';
import { RedisStore, redisInsStore } from 'cache-manager-ioredis-yet';

/** The uploaded-file cache, on the issuance service's shared Redis connection. */
export const ISSUANCE_FILE_CACHE = 'ISSUANCE_FILE_CACHE';

/**
 * The bulk-issuance queue's prefix. The braces are a cluster hash tag: Bull's scripts and the work coordinator's keys
 * (queue.toKey) touch several keys at once, which a cluster allows only within one slot.
 */
export const BULK_ISSUANCE_PREFIX = '{bulk-issuance}';

export type BullClientType = 'client' | 'subscriber' | 'bclient';

/**
 * The issuance service's Redis connections: one shared by the queue and the file cache, plus the two Bull needs for
 * itself. Bull does not close connections it gets from createClient, so they are closed here.
 */
@Injectable()
export class IssuanceRedis implements OnApplicationShutdown {
  private readonly logger = new Logger(IssuanceRedis.name);
  private readonly shared = createRedisConnection();
  private readonly bullConnections: RedisConnection[] = [];
  readonly fileCache: RedisStore = redisInsStore(this.shared);

  constructor() {
    this.shared.on('error', (error: Error) => this.logger.warn(`Redis connection error: ${error?.message}`));
  }

  /** Bull's createClient. Its subscriber and blocking connections each need their own connection, which Bull refuses without both settings. */
  forBull(type: BullClientType): RedisConnection {
    if ('client' === type) {
      return this.shared;
    }
    const connection = createRedisConnection({ maxRetriesPerRequest: null, enableReadyCheck: false });
    this.bullConnections.push(connection);
    return connection;
  }

  async onApplicationShutdown(): Promise<void> {
    // quit() waits for a reply, so a connection that is not ready (Redis down) is dropped at once instead.
    await Promise.allSettled(
      [...this.bullConnections, this.shared].map((connection) =>
        'ready' === connection.status ? connection.quit().catch(() => connection.disconnect()) : connection.disconnect()
      )
    );
  }
}

@Module({
  providers: [
    IssuanceRedis,
    {
      provide: ISSUANCE_FILE_CACHE,
      useFactory: (redis: IssuanceRedis): RedisStore => redis.fileCache,
      inject: [IssuanceRedis]
    }
  ],
  exports: [IssuanceRedis, ISSUANCE_FILE_CACHE]
})
export class IssuanceRedisModule {}
