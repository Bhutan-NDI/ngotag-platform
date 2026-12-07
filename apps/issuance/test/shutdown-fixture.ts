// A minimal issuance worker for the SIGTERM test (bulk-issuance-drain.redis.spec.ts): the real Redis wiring, queue
// settings and shutdown hooks, with a processor that takes SHUTDOWN_FIXTURE_JOB_MS per job instead of issuing. It
// reports what happens as one JSON object per line on stdout.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BullModule, BullRootModuleOptions, InjectQueue, Process, Processor, getQueueToken } from '@nestjs/bull';
import { Job, Queue } from 'bull';
import { BULK_ISSUANCE_PREFIX, BullClientType, IssuanceRedis, IssuanceRedisModule } from '../src/issuance-redis';
import { BulkIssuanceDrain } from '../src/bulk-issuance-drain';
import { RedisClient } from '@credebl/common/redis-connection';

const QUEUE = process.env.SHUTDOWN_FIXTURE_QUEUE;
const JOB_MS = Number(process.env.SHUTDOWN_FIXTURE_JOB_MS ?? 3000);
const report = (event: Record<string, unknown>): boolean => process.stdout.write(`${JSON.stringify(event)}\n`);

@Processor(QUEUE)
class SlowProcessor {
  @Process()
  async run(job: Job): Promise<void> {
    report({ event: 'job-started', id: job.id });
    await new Promise((resolve) => setTimeout(resolve, JOB_MS));
    report({ event: 'job-finished', id: job.id });
  }
}

class Enqueuer {
  constructor(@InjectQueue(QUEUE) readonly queue: Queue) {}
}

@Module({
  imports: [
    IssuanceRedisModule,
    BullModule.forRootAsync({
      imports: [IssuanceRedisModule],
      inject: [IssuanceRedis],
      useFactory: (redis: IssuanceRedis): BullRootModuleOptions => ({
        createClient: (type: BullClientType): RedisClient => redis.forBull(type)
      })
    }),
    BullModule.registerQueue({ name: QUEUE, prefix: BULK_ISSUANCE_PREFIX, settings: { maxStalledCount: 0 } })
  ],
  providers: [
    SlowProcessor,
    Enqueuer,
    // SHUTDOWN_FIXTURE_DRAIN=false leaves the drain out, to show the failure it fixes.
    ...('false' === process.env.SHUTDOWN_FIXTURE_DRAIN
      ? []
      : [
          {
            provide: BulkIssuanceDrain,
            useFactory: (queue: Queue): BulkIssuanceDrain => new BulkIssuanceDrain(queue),
            inject: [getQueueToken(QUEUE)]
          }
        ])
  ]
})
class FixtureModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(FixtureModule, { logger: ['error', 'warn'] });
  app.enableShutdownHooks();
  const { queue } = app.get(Enqueuer);
  for (let i = 0; i < Number(process.env.SHUTDOWN_FIXTURE_JOBS ?? 1); i++) {
    await queue.add({});
  }
  report({ event: 'ready' });
}

process.on('exit', (code) => report({ event: 'exit', code }));
main().catch((error) => {
  report({ event: 'startup-failed', message: error?.message });
  process.exit(2);
});
