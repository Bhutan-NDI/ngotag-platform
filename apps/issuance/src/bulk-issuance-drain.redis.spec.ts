// Runs against a real Redis only when REDIS_TEST_HOST is set; REDIS_TEST_PORT and REDIS_TEST_CLUSTER work like the
// REDIS_* settings. The case this guards is a cluster (on a plain Redis the running job finished without the drain too):
//   REDIS_TEST_HOST=127.0.0.1 REDIS_TEST_PORT=7000 REDIS_TEST_CLUSTER=true pnpm jest bulk-issuance-drain.redis
// Each run starts apps/issuance/test/shutdown-fixture.ts in a child process, sends it SIGTERM while its first job is
// running, and checks the job was recorded as completed and the next one was left waiting. Each run uses its own queue
// and removes it afterwards.
import * as Queue from 'bull';
import { ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { RedisClient, createRedisClient, readRedisSettings } from '@credebl/common/redis-connection';
import { BULK_ISSUANCE_PREFIX, BullClientType } from './issuance-redis';

const describeWithRedis = process.env.REDIS_TEST_HOST ? describe : describe.skip;
const ROOT = join(__dirname, '../../..');
const FIXTURE = join(ROOT, 'apps/issuance/test/shutdown-fixture.ts');
const JOB_MS = 3000;
// The review of #176 saw the failure in 5 of 8 runs; it was 8 of 8 on a local 3-node cluster without the drain.
const RUNS = 5;

interface Run {
  events: { event: string; id?: string }[];
  /** Nest's log lines, which share stdout with the fixture's events. */
  logs: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function redisEnv(): Record<string, string> {
  return {
    REDIS_HOST: process.env.REDIS_TEST_HOST,
    REDIS_PORT: process.env.REDIS_TEST_PORT ?? '',
    REDIS_CLUSTER: process.env.REDIS_TEST_CLUSTER ?? ''
  };
}

/** Starts the fixture, sends SIGTERM once its first job has been running for a second, and waits for it to exit. */
function runAndTerminate(queueName: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(
      process.execPath,
      ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register', FIXTURE],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          ...redisEnv(),
          TS_NODE_TRANSPILE_ONLY: 'true',
          SHUTDOWN_FIXTURE_QUEUE: queueName,
          SHUTDOWN_FIXTURE_JOB_MS: String(JOB_MS),
          SHUTDOWN_FIXTURE_JOBS: '2'
        }
      }
    );
    const run: Run = { events: [], logs: [], code: null, signal: null, stderr: '' };
    let buffered = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop();
      for (const line of lines.filter(Boolean)) {
        if (!line.startsWith('{')) {
          run.logs.push(line);
          continue;
        }
        const event = JSON.parse(line);
        run.events.push(event);
        if ('job-started' === event.event && 1 === run.events.filter((e) => 'job-started' === e.event).length) {
          setTimeout(() => child.kill('SIGTERM'), 1000);
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (run.stderr += chunk.toString()));
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ ...run, code, signal }));
  });
}

describeWithRedis('bulk-issuance worker on SIGTERM against Redis', () => {
  const settings = readRedisSettings(redisEnv());

  function inspector(queueName: string): Queue.Queue {
    const connections: RedisClient[] = [];
    const queue = new Queue(queueName, {
      prefix: BULK_ISSUANCE_PREFIX,
      createClient: (type: BullClientType): RedisClient => {
        const connection = createRedisClient(
          'client' === type ? {} : { redis: { maxRetriesPerRequest: null, enableReadyCheck: false } },
          settings
        );
        connections.push(connection);
        return connection;
      }
    });
    queue.on('close', () => connections.forEach((connection) => connection.disconnect()));
    return queue;
  }

  it.each(Array.from({ length: RUNS }, (_, i) => i + 1))(
    'lets the running job finish and leaves the next one waiting (run %i)',
    async () => {
      const queueName = `drain-test-${randomUUID()}`;
      const run = await runAndTerminate(queueName);
      const queue = inspector(queueName);
      try {
        // Nest re-raises SIGTERM after closing, so a clean shutdown ends by the signal, not with an exit code.
        expect({ code: run.code, signal: run.signal, stderr: run.stderr }).toEqual({
          code: null,
          signal: 'SIGTERM',
          stderr: ''
        });
        expect(run.events.map((e) => e.event)).toEqual(['ready', 'job-started', 'job-finished']);
        expect(run.logs.filter((line) => line.includes('ERROR'))).toEqual([]);
        const [first, second] = await Promise.all([queue.getJob('1'), queue.getJob('2')]);
        expect(await first.getState()).toBe('completed');
        expect(await second.getState()).toBe('waiting');
      } finally {
        await queue.obliterate({ force: true });
        await queue.close();
      }
    },
    JOB_MS + 30000
  );
});
