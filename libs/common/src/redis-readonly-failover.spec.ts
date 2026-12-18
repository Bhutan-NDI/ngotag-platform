import { AddressInfo, Server, Socket, createServer } from 'net';
import { RedisClient, createRedisClient, readRedisSettings } from './redis-connection';

function bulk(value: string): string {
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

/** One RESP array of bulk strings, or undefined until it has fully arrived. */
function parseCommand(buffer: string): { args: string[]; consumed: number } | undefined {
  if (!buffer.startsWith('*')) {
    return undefined;
  }
  let at = buffer.indexOf('\r\n');
  if (0 > at) {
    return undefined;
  }
  const count = Number(buffer.slice(1, at));
  at += 2;
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    const end = buffer.indexOf('\r\n', at);
    if (0 > end) {
      return undefined;
    }
    const length = Number(buffer.slice(at + 1, end));
    const start = end + 2;
    if (buffer.length < start + length + 2) {
      return undefined;
    }
    args.push(buffer.slice(start, start + length));
    at = start + length + 2;
  }
  return { args, consumed: at };
}

/**
 * A one-node stand-in for an ElastiCache endpoint during a failover, speaking just enough RESP for ioredis.
 *
 * While `role` is 'replica', every connection opened is pinned to a read-only node and answers writes with READONLY
 * for as long as it stays open, also after the failover ends; connections opened once `role` is 'primary' accept
 * writes. This is what PROD showed on 2026-12-17: one connection opened at 05:22 UTC got READONLY for 23 hours and
 * a fresh connection (a task restart) wrote at once.
 */
class FailoverNode {
  role: 'replica' | 'primary' = 'replica';
  connections = 0;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly data = new Map<string, string>();

  constructor() {
    this.server = createServer((socket) => this.accept(socket));
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private accept(socket: Socket): void {
    this.connections += 1;
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    const readOnly = 'replica' === this.role;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let parsed = parseCommand(buffer);
      while (parsed) {
        buffer = buffer.slice(parsed.consumed);
        socket.write(this.reply(parsed.args, readOnly, socket));
        parsed = parseCommand(buffer);
      }
    });
  }

  private reply(args: string[], readOnly: boolean, socket: Socket): string {
    const name = args[0].toLowerCase();
    const { port } = socket.address() as AddressInfo;
    switch (name) {
      case 'cluster':
        if ('slots' === args[1].toLowerCase()) {
          return `*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:${port}\r\n$4\r\nnode\r\n`;
        }
        return bulk('cluster_state:ok\r\n');
      case 'info':
        return bulk('# Server\r\nloading:0\r\n');
      case 'ping':
        return '+PONG\r\n';
      case 'get':
        return this.data.has(args[1]) ? bulk(this.data.get(args[1])) : '$-1\r\n';
      case 'set':
      case 'eval':
        if (readOnly) {
          return '-READONLY You cannot write against a read only replica.\r\n';
        }
        if ('set' === name) {
          this.data.set(args[1], args[2]);
        }
        return 'set' === name ? '+OK\r\n' : ':1\r\n';
      default:
        return '+OK\r\n';
    }
  }
}

/** The issuance service's offer-capacity release script, the write that failed on PROD. */
const RELEASE_SCRIPT = 'redis.call("HDEL", KEYS[1], ARGV[1]) return 1';

async function attempt(write: () => Promise<unknown>): Promise<'ok' | string> {
  try {
    await write();
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  }
}

const retryStrategy = (times: number): number => Math.min(times * 200, 2000);

/** The options hosted verification's response_code sessions use (ProofResponseCodeService). */
const hostedVerification = {
  redis: { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy },
  cluster: { enableOfflineQueue: false, clusterRetryStrategy: retryStrategy }
};

describe.each([
  ['issuance and Bull, cluster mode (ElastiCache Serverless)', 'true', {}],
  ['issuance and Bull, plain mode', 'false', {}],
  ['hosted verification, cluster mode (ElastiCache Serverless)', 'true', hostedVerification],
  ['hosted verification, plain mode', 'false', hostedVerification]
])('a connection left on a read-only node by a failover: %s', (_case, cluster, extra) => {
  let node: FailoverNode;
  let client: RedisClient;

  beforeEach(async () => {
    node = new FailoverNode();
    const port = await node.start();
    client = createRedisClient(
      extra,
      readRedisSettings({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(port), REDIS_CLUSTER: cluster })
    );
    // As in a running service: connected at startup, before the first request.
    await new Promise<void>((resolve) => client.once('ready', () => resolve()));
  });

  afterEach(async () => {
    client.disconnect();
    await node.stop();
  });

  /** Writes until one succeeds, or gives up after `withinMs`; returns every outcome in order. */
  async function writeUntilOk(withinMs: number): Promise<string[]> {
    const outcomes: string[] = [];
    const deadline = Date.now() + withinMs;
    const release = (): Promise<unknown> => client.eval(RELEASE_SCRIPT, 1, '{bulk-issuance}:capacity', 'job');
    while (Date.now() < deadline) {
      const outcome = await attempt(release);
      outcomes.push(outcome);
      if ('ok' === outcome) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return outcomes;
  }

  it('writes again by itself once the failover has ended, within 3 seconds and without a restart', async () => {
    // During the failover the client is connected and its writes are refused.
    expect(await attempt(() => client.set('{bulk-issuance}:probe', '1'))).toContain('READONLY');

    // The failover ends: new connections reach the primary.
    node.role = 'primary';
    const outcomes = await writeUntilOk(3000);
    expect(outcomes[outcomes.length - 1]).toBe('ok');
    // Until then, only fast errors: READONLY, or "not ready" while a client without an offline queue reconnects.
    outcomes.slice(0, -1).forEach((outcome) => expect(outcome).toMatch(/READONLY|ready|writeable/));
    expect(await attempt(() => client.set('{bulk-issuance}:probe', '2'))).toBe('ok');
    expect(await client.get('{bulk-issuance}:probe')).toBe('2');
  });

  it('while the failover lasts, fails each write fast and keeps opening new connections', async () => {
    const connectionsBefore = node.connections;
    const started = Date.now();
    const outcomes = await writeUntilOk(1500);
    expect(outcomes).not.toContain('ok');
    outcomes.forEach((outcome) => expect(outcome).toMatch(/READONLY|ready|writeable/));
    // Each write returned at once (no write waited out the failover).
    expect(Date.now() - started).toBeLessThan(2500);
    expect(node.connections).toBeGreaterThan(connectionsBefore + 1);

    node.role = 'primary';
    const after = await writeUntilOk(3000);
    expect(after[after.length - 1]).toBe('ok');
  });
});
