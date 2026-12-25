import { AddressInfo, Server, Socket, createServer } from 'net';

const WRITES = new Set(['set', 'del', 'eval', 'hset', 'hdel', 'expire', 'pexpire']);
const READONLY_REPLY = '-READONLY You cannot write against a read only replica.\r\n';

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
 * Test helper: a one-node stand-in for an ElastiCache (Serverless) endpoint during a failover, speaking just enough
 * RESP for ioredis in plain and cluster mode (CLUSTER SLOTS/INFO, INFO, PING, GET, SET with EX/PX/NX/XX/KEEPTTL,
 * PTTL, DEL, EVAL as a no-op write, MULTI/EXEC/DISCARD).
 *
 * While `role` is 'replica', every connection opened is pinned to a read-only node and answers writes with READONLY
 * for as long as it stays open, also after the failover ends; connections opened once `role` is 'primary' accept
 * writes. As on Redis, a write queued in MULTI on a read-only connection is refused with READONLY and EXEC then
 * aborts. This is what PROD showed on 2026-12-17: one connection opened at 05:22 UTC got READONLY for 23 hours and
 * a fresh connection (a task restart) wrote at once.
 */
export class FailoverRedisNode {
  role: 'replica' | 'primary' = 'replica';
  connections = 0;
  writesRefused = 0;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly data = new Map<string, { value: string; expiresAt?: number }>();

  constructor() {
    this.server = createServer((socket) => this.accept(socket));
  }

  /** Listens on `port`, or on any free port by default, and returns the port. */
  async start(port = 0): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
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
    const connection = {
      readOnly: 'replica' === this.role,
      queued: undefined as string[][] | undefined,
      aborted: false
    };
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let parsed = parseCommand(buffer);
      while (parsed) {
        buffer = buffer.slice(parsed.consumed);
        socket.write(this.handle(parsed.args, connection, socket));
        parsed = parseCommand(buffer);
      }
    });
  }

  private handle(
    args: string[],
    connection: { readOnly: boolean; queued?: string[][]; aborted: boolean },
    socket: Socket
  ): string {
    const name = args[0].toLowerCase();
    if ('multi' === name) {
      connection.queued = [];
      connection.aborted = false;
      return '+OK\r\n';
    }
    if ('discard' === name) {
      connection.queued = undefined;
      return '+OK\r\n';
    }
    if ('exec' === name) {
      const queued = connection.queued ?? [];
      const { aborted } = connection;
      connection.queued = undefined;
      connection.aborted = false;
      if (aborted) {
        return '-EXECABORT Transaction discarded because of previous errors.\r\n';
      }
      return `*${queued.length}\r\n${queued.map((command) => this.run(command, false, socket)).join('')}`;
    }
    if (connection.queued) {
      if (connection.readOnly && WRITES.has(name)) {
        connection.aborted = true;
        this.writesRefused += 1;
        return READONLY_REPLY;
      }
      connection.queued.push(args);
      return '+QUEUED\r\n';
    }
    return this.run(args, connection.readOnly, socket);
  }

  private run(args: string[], readOnly: boolean, socket: Socket): string {
    const name = args[0].toLowerCase();
    if (readOnly && WRITES.has(name)) {
      this.writesRefused += 1;
      return READONLY_REPLY;
    }
    switch (name) {
      case 'cluster': {
        if ('slots' === args[1].toLowerCase()) {
          const { port } = socket.address() as AddressInfo;
          return `*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:${port}\r\n$4\r\nnode\r\n`;
        }
        return bulk('cluster_state:ok\r\n');
      }
      case 'info':
        return bulk('# Server\r\nloading:0\r\n');
      case 'ping':
        return '+PONG\r\n';
      case 'get': {
        const entry = this.live(args[1]);
        return entry ? bulk(entry.value) : '$-1\r\n';
      }
      case 'pttl': {
        const entry = this.live(args[1]);
        if (!entry) {
          return ':-2\r\n';
        }
        return undefined === entry.expiresAt ? ':-1\r\n' : `:${Math.max(0, entry.expiresAt - Date.now())}\r\n`;
      }
      case 'del':
        return `:${args.slice(1).filter((key) => this.data.delete(key)).length}\r\n`;
      case 'set':
        return this.set(args);
      case 'eval':
        return ':1\r\n';
      default:
        return '+OK\r\n';
    }
  }

  private set(args: string[]): string {
    const [, key, value, ...options] = args;
    const flags = options.map((option) => option.toUpperCase());
    const existing = this.live(key);
    if ((flags.includes('NX') && existing) || (flags.includes('XX') && !existing)) {
      return '$-1\r\n';
    }
    let expiresAt: number | undefined;
    const ex = flags.indexOf('EX');
    const px = flags.indexOf('PX');
    if (0 <= ex) {
      const exMs = Number(options[ex + 1]) * 1000;
      expiresAt = Date.now() + exMs;
    } else if (0 <= px) {
      expiresAt = Date.now() + Number(options[px + 1]);
    } else if (flags.includes('KEEPTTL')) {
      expiresAt = existing?.expiresAt;
    }
    this.data.set(key, { value, expiresAt });
    return '+OK\r\n';
  }

  private live(key: string): { value: string; expiresAt?: number } | undefined {
    const entry = this.data.get(key);
    if (entry && undefined !== entry.expiresAt && entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }
}
