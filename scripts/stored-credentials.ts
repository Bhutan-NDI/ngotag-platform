/* eslint-disable camelcase */
/* eslint-disable no-console */
// Maintenance of the values the platform stores encrypted. Both commands only read unless --write is given, can be
// run again at any time, and print counts and row ids, never values.
//
// Usage: DATABASE_URL=... CRYPTO_PRIVATE_KEY=... [CRYPTO_PRIVATE_KEY_SECONDARY=...] npx ts-node scripts/stored-credentials.ts \
//          reencrypt [--presentations] [--write]
//          replace-wallet-tokens --agent-endpoint <url> [--write] < file-with-the-new-base-wallet-token
//
// reencrypt: encrypts every value that only CRYPTO_PRIVATE_KEY_SECONDARY opens again with CRYPTO_PRIVATE_KEY.
// With --presentations it works on that large, busy table only: a dry run checks a sample, --write goes through it in
// small batches with pauses.
// replace-wallet-tokens: checks the new base wallet token against the agent, stores it, and gives each Cloud Wallet on
// that agent whose stored token no longer works a new one.

import * as CryptoJS from 'crypto-js';
import * as jwt from 'jsonwebtoken';
import { AgentRole, CloudWalletType } from '../libs/enum/src/enum';
import { CIPHERTEXT_PREFIX, isCiphertext } from '../libs/common/src/credential-decryption';
import { CommonConstants } from '../libs/common/src/common.constant';
import { PrismaClient } from '@prisma/client';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const log = (msg: string): void => console.log(`[STORED-CREDENTIALS] ${msg}`);

const PAGE_SIZE = 500;
const TABLE_TIMEOUT_MS = 5 * 60 * 1000;
const PRESENTATION_SAMPLE_PAGES = 10;
const PRESENTATION_PAUSE_MS = 200;
const MAX_LISTED_ROWS = 20;
const AES_BLOCK_BYTES = 16;

// Every column that can hold a value encrypted with CRYPTO_PRIVATE_KEY.
export const ENCRYPTED_COLUMNS = {
  org_agents: ['apiKey', 'webhookSecret'],
  cloud_wallet_user_info: ['agentApiKey', 'key'],
  user: ['clientId', 'clientSecret', 'password'],
  organisation: ['clientSecret'],
  org_agent_migrations: ['targetTokenEncrypted'],
  mobile_verifier_webhook_config: ['authData'],
  presentations: ['emailId']
} as const;
const JSON_COLUMNS: readonly string[] = ['authData'];

type Table = keyof typeof ENCRYPTED_COLUMNS;
type Row = { id: string; [column: string]: unknown };
type Tables = Record<
  Table,
  {
    findMany: (args: object) => Promise<Row[]>;
    updateMany: (args: object) => Promise<{ count: number }>;
  }
>;

// An expected stop: its message is safe to print.
export class Refusal extends Error {}

export interface Keys {
  current: string;
  previous?: string;
}

export interface ColumnReport {
  current: number;
  previous: number;
  unreadable: string[];
}

export interface ReencryptReport {
  columns: Record<string, ColumnReport>;
  written: number;
  // Rows another process changed while the command ran; the next run looks at them again.
  changedMeanwhile: string[];
}

// The cipher does not detect a wrong key, so only correct padding around readable text counts as opened. The text is
// returned as it was encrypted, JSON or not, so encrypting it again keeps its format.
export const openText = (ciphertext: string, key: string): string | undefined => {
  try {
    const hex = CryptoJS.AES.decrypt(ciphertext, key, { padding: CryptoJS.pad.NoPadding }).toString(CryptoJS.enc.Hex);
    const bytes = Buffer.from(hex, 'hex');
    const padding = bytes[bytes.length - 1];
    if (!padding || AES_BLOCK_BYTES < padding || !bytes.subarray(-padding).every((byte) => byte === padding)) {
      return undefined;
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, -padding));
    return /[^\P{Cc}\t\n\r]/u.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
};

const encryptText = (text: string, key: string): string => {
  const ciphertext = CryptoJS.AES.encrypt(text, key).toString();
  if (openText(ciphertext, key) !== text) {
    throw new Refusal('An encrypted value did not open again; nothing was written for this table');
  }
  return ciphertext;
};

// Applies `change` to an encrypted column value, or to each encrypted field of a JSON column.
const mapCiphertexts = (value: unknown, change: (ciphertext: string) => string): unknown => {
  if ('string' === typeof value) {
    return isCiphertext(value) ? change(value) : value;
  }
  if (value && 'object' === typeof value && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, mapCiphertexts(item, change)]));
  }
  return value;
};

interface PageOptions {
  // Reads by id alone, so each page costs the same on a large table.
  everyRow?: boolean;
  maxPages?: number;
  pauseMs?: number;
}

const forEachPage = async (
  tables: Tables,
  table: Table,
  visit: (rows: Row[]) => void | Promise<void>,
  { everyRow = false, maxPages = Infinity, pauseMs = 0 }: PageOptions = {}
): Promise<void> => {
  const columns = ENCRYPTED_COLUMNS[table];
  const filter =
    everyRow || columns.some((column) => JSON_COLUMNS.includes(column))
      ? {}
      : { OR: columns.map((column) => ({ [column]: { startsWith: CIPHERTEXT_PREFIX } })) };
  const select = Object.fromEntries(['id', ...columns].map((column) => [column, true]));

  let after: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const where = after ? { ...filter, id: { gt: after } } : filter;
    const rows = await tables[table].findMany({ where, select, orderBy: { id: 'asc' }, take: PAGE_SIZE });
    if (0 === rows.length) {
      return;
    }
    await visit(rows);
    after = rows[rows.length - 1].id;
    if (0 < pauseMs) {
      await setTimeout(pauseMs);
    }
  }
};

const planRow = (
  table: Table,
  row: Row,
  keys: Keys,
  columns: Record<string, ColumnReport>
): Record<string, unknown> => {
  const data: Record<string, unknown> = {};
  for (const column of ENCRYPTED_COLUMNS[table]) {
    const report = (columns[`${table}.${column}`] ??= { current: 0, previous: 0, unreadable: [] });
    const value = mapCiphertexts(row[column], (ciphertext) => {
      if (openText(ciphertext, keys.current) !== undefined) {
        report.current += 1;
        return ciphertext;
      }
      const text = keys.previous ? openText(ciphertext, keys.previous) : undefined;
      if (text === undefined) {
        report.unreadable.push(row.id);
        return ciphertext;
      }
      report.previous += 1;
      return encryptText(text, keys.current);
    });
    if (!isDeepStrictEqual(value, row[column])) {
      data[column] = value;
    }
  }
  return data;
};

type Plan = [Row, Record<string, unknown>];

const writePage = async (tables: Tables, table: Table, plans: Plan[], report: ReencryptReport): Promise<void> => {
  const equals = (column: string, value: unknown): unknown =>
    JSON_COLUMNS.includes(column) ? { equals: value } : value;
  const written = new Map<string, Record<string, unknown>>();
  for (const [row, data] of plans) {
    const changed = Object.keys(data);
    if (0 === changed.length) {
      continue;
    }
    // Only if the row still holds what was read: a service may have stored a new value since.
    const where = { id: row.id, ...Object.fromEntries(changed.map((column) => [column, equals(column, row[column])])) };
    const { count } = await tables[table].updateMany({ where, data });
    if (0 === count) {
      report.changedMeanwhile.push(`${table} ${row.id}`);
    } else {
      written.set(row.id, data);
    }
  }

  const stored = await tables[table].findMany({ where: { id: { in: [...written.keys()] } } });
  for (const [id, data] of written) {
    const row = stored.find((item) => item.id === id);
    if (!row || !Object.entries(data).every(([column, value]) => isDeepStrictEqual(row[column], value))) {
      throw new Refusal(`${table} ${id} was not stored as written; this step was undone`);
    }
  }
  report.written += written.size;
};

const writeTable = (tables: Tables, table: Table, keys: Keys, report: ReencryptReport): Promise<void> =>
  forEachPage(tables, table, async (rows) => {
    const plans = rows.map((row): Plan => {
      const columns: Record<string, ColumnReport> = {};
      const data = planRow(table, row, keys, columns);
      if (Object.values(columns).some(({ unreadable }) => 0 < unreadable.length)) {
        throw new Refusal(
          `${table} ${row.id} holds a value that neither key opens; nothing was written for this table`
        );
      }
      return [row, data];
    });
    await writePage(tables, table, plans, report);
  });

const newReport = (): ReencryptReport => ({ columns: {}, written: 0, changedMeanwhile: [] });

// Every table except presentations, one transaction per table.
export const reencrypt = async (prisma: PrismaClient, keys: Keys, write: boolean): Promise<ReencryptReport> => {
  const report = newReport();
  const names = (Object.keys(ENCRYPTED_COLUMNS) as Table[]).filter((table) => 'presentations' !== table);

  // Everything is read first, so a value that no key opens stops the command before anything is written.
  for (const table of names) {
    await forEachPage(prisma as unknown as Tables, table, (rows) => {
      rows.forEach((row) => planRow(table, row, keys, report.columns));
    });
  }
  if (!write || Object.values(report.columns).some(({ unreadable }) => 0 < unreadable.length)) {
    return report;
  }

  for (const table of names) {
    await prisma.$transaction((tx) => writeTable(tx as unknown as Tables, table, keys, report), {
      timeout: TABLE_TIMEOUT_MS
    });
  }
  return report;
};

// One short transaction per page. A value that neither key opens is left as it is and reported; the rest goes on.
export const reencryptPresentations = async (
  prisma: PrismaClient,
  keys: Keys,
  write: boolean,
  pauseMs = PRESENTATION_PAUSE_MS
): Promise<ReencryptReport> => {
  const report = newReport();
  await forEachPage(
    prisma as unknown as Tables,
    'presentations',
    async (rows) => {
      const plans = rows.map((row): Plan => [row, planRow('presentations', row, keys, report.columns)]);
      if (write) {
        await prisma.$transaction((tx) => writePage(tx as unknown as Tables, 'presentations', plans, report));
      }
    },
    { everyRow: true, maxPages: write ? Infinity : PRESENTATION_SAMPLE_PAGES, pauseMs }
  );
  return report;
};

export type Probe = 'accepted' | 'refused' | 'unavailable';

export interface WalletAgent {
  probe: (endpoint: string, token: string) => Promise<Probe>;
  tenantToken: (endpoint: string, baseToken: string, tenantId: string) => Promise<string | undefined>;
}

// Errors are never logged: they can carry the request headers.
export const createWalletAgent = (fetchFn: typeof fetch = fetch): WalletAgent => {
  const request = (url: string, token: string, method = 'GET'): Promise<Response> =>
    fetchFn(url, {
      method,
      headers: { authorization: token },
      redirect: 'error',
      signal: AbortSignal.timeout(Number(CommonConstants.AGENT_TOKEN_PROBE_TIMEOUT_MS))
    });
  return {
    probe: async (endpoint, token): Promise<Probe> => {
      try {
        const response = await request(`${endpoint}${CommonConstants.URL_AGENT_STATUS}`, token);
        if ([401, 403].includes(response.status)) {
          return 'refused';
        }
        const body = response.ok ? ((await response.json()) as { isInitialized?: boolean }) : undefined;
        return true === body?.isInitialized ? 'accepted' : 'unavailable';
      } catch {
        return 'unavailable';
      }
    },
    tenantToken: async (endpoint, baseToken, tenantId): Promise<string | undefined> => {
      try {
        const url = `${endpoint}${CommonConstants.URL_SHARED_WALLET_TOKEN}${encodeURIComponent(tenantId)}`;
        const response = await request(url, baseToken, 'POST');
        return response.ok ? ((await response.json()) as { token?: string }).token : undefined;
      } catch {
        return undefined;
      }
    }
  };
};

export interface WalletTokenReport {
  baseWallets: number;
  stillValid: number;
  replaced: number;
  failed: string[];
}

export interface WalletTokenRequest {
  agentEndpoint: string;
  baseToken: string;
  keys: Keys;
  write: boolean;
}

const claims = (token: string): jwt.JwtPayload => {
  const decoded = jwt.decode(token);
  return decoded && 'object' === typeof decoded ? decoded : {};
};

const openStoredToken = (ciphertext: string | null, keys: Keys): string | undefined => {
  for (const key of [keys.current, keys.previous].filter(Boolean)) {
    try {
      const token = JSON.parse(openText(ciphertext ?? '', key));
      if ('string' === typeof token) {
        return token;
      }
    } catch {
      // Not this key
    }
  }
  return undefined;
};

export const replaceWalletTokens = async (
  prisma: PrismaClient,
  agent: WalletAgent,
  { agentEndpoint, baseToken, keys, write }: WalletTokenRequest
): Promise<WalletTokenReport> => {
  const wallets = await prisma.cloud_wallet_user_info.findMany({
    where: { agentEndpoint },
    select: { id: true, type: true, tenantId: true, agentApiKey: true, key: true },
    orderBy: { id: 'asc' }
  });
  const baseWallets = wallets.filter(({ type }) => CloudWalletType.BASE_WALLET === type);
  if (0 === baseWallets.length) {
    throw new Refusal('No base wallet is stored for this agent endpoint');
  }
  if (AgentRole.RestRootAgentWithTenants !== claims(baseToken).role) {
    throw new Refusal('The token given is not a base wallet token');
  }
  const base = await agent.probe(agentEndpoint, baseToken);
  if ('accepted' !== base) {
    throw new Refusal(`The agent did not accept the base wallet token (${base}); nothing was changed`);
  }

  const report: WalletTokenReport = { baseWallets: baseWallets.length, stillValid: 0, replaced: 0, failed: [] };
  // Only if the row still holds the token that was read. A sub wallet keeps its token in `key` too, as when created.
  const store = async (wallet: (typeof wallets)[number], token: string): Promise<boolean> => {
    if (!write) {
      return true;
    }
    const encrypted = (): string => encryptText(JSON.stringify(token), keys.current);
    const isSubWallet = CloudWalletType.SUB_WALLET === wallet.type;
    const { count } = await prisma.cloud_wallet_user_info.updateMany({
      where: { id: wallet.id, agentEndpoint, agentApiKey: wallet.agentApiKey },
      data: {
        agentApiKey: encrypted(),
        lastChangedDateTime: new Date(),
        ...(isSubWallet && wallet.key ? { key: encrypted() } : {})
      }
    });
    return 0 < count;
  };

  for (const wallet of baseWallets) {
    if (openStoredToken(wallet.agentApiKey, keys) !== baseToken && !(await store(wallet, baseToken))) {
      report.failed.push(wallet.id);
    }
  }

  // One at a time: each check opens a wallet session on the agent.
  for (const wallet of wallets.filter(({ type }) => CloudWalletType.SUB_WALLET === type)) {
    const storedToken = openStoredToken(wallet.agentApiKey, keys);
    const stored = storedToken ? await agent.probe(agentEndpoint, storedToken) : 'refused';
    if ('accepted' === stored) {
      report.stillValid += 1;
      continue;
    }
    const token =
      'refused' === stored && wallet.tenantId
        ? await agent.tenantToken(agentEndpoint, baseToken, wallet.tenantId)
        : undefined;
    const { role, tenantId } = token ? claims(token) : ({} as jwt.JwtPayload);
    const usable =
      AgentRole.RestTenantAgent === role &&
      tenantId === wallet.tenantId &&
      'accepted' === (await agent.probe(agentEndpoint, token));
    if (usable && (await store(wallet, token))) {
      report.replaced += 1;
    } else {
      report.failed.push(wallet.id);
    }
  }
  return report;
};

const listRows = (reason: string, rows: string[]): void => {
  rows.slice(0, MAX_LISTED_ROWS).forEach((row) => log(`  ${reason} ${row}`));
  if (MAX_LISTED_ROWS < rows.length) {
    log(`  and ${rows.length - MAX_LISTED_ROWS} more`);
  }
};

const printReencryptReport = (report: ReencryptReport, write: boolean, presentations: boolean): void => {
  for (const [column, { current, previous, unreadable }] of Object.entries(report.columns)) {
    log(
      `${column}: ${current} under the current key, ${previous} under the previous key, ${unreadable.length} unreadable`
    );
    listRows(`neither key opens a value in ${column} of row`, unreadable);
  }
  listRows('changed by another process, not written:', report.changedMeanwhile);
  const unreadable = Object.values(report.columns).some((column) => 0 < column.unreadable.length);
  if (presentations) {
    const sample = `only the first ${PRESENTATION_SAMPLE_PAGES * PAGE_SIZE} rows by id`;
    log(`presentations: ${write ? 'every row' : sample} checked`);
  } else {
    log('presentations.emailId: not checked, use --presentations');
    log('Not in the database, change by hand: <ALIAS>_KEYCLOAK_MANAGEMENT_CLIENT_ID and _CLIENT_SECRET settings');
  }
  if (unreadable && !presentations) {
    log('Nothing was written: every value must open first.');
  } else {
    log(write ? `Rows written: ${report.written}` : 'Dry run: nothing was written. Use --write to apply.');
  }
  if (unreadable || 0 < report.changedMeanwhile.length) {
    process.exitCode = 1;
  }
};

const printWalletReport = (report: WalletTokenReport, write: boolean): void => {
  log(`The agent accepts the base wallet token (${report.baseWallets} base wallet row(s))`);
  log(`Cloud Wallets: ${report.stillValid} already valid, ${report.replaced} ${write ? 'replaced' : 'to replace'}`);
  listRows('no working token stored, run the command again: row', report.failed);
  if (!write) {
    log('Dry run: nothing was written. Use --write to apply.');
  }
  if (0 < report.failed.length) {
    process.exitCode = 1;
  }
};

const readToken = (): string => {
  const token = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim();
  if (!token) {
    throw new Refusal('Give the new base wallet token on standard input, from a file or a pipe');
  }
  return token;
};

const main = async (): Promise<void> => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      write: { type: 'boolean', default: false },
      presentations: { type: 'boolean', default: false },
      'agent-endpoint': { type: 'string' }
    }
  });
  const [command] = positionals;
  const { write, presentations, 'agent-endpoint': agentEndpoint } = values;
  const {
    DATABASE_URL: databaseUrl,
    CRYPTO_PRIVATE_KEY: current,
    CRYPTO_PRIVATE_KEY_SECONDARY: previous
  } = process.env;
  if (1 !== positionals.length || !['reencrypt', 'replace-wallet-tokens'].includes(command)) {
    throw new Refusal('Use one command: reencrypt or replace-wallet-tokens');
  }
  if (!databaseUrl || !current) {
    throw new Refusal('DATABASE_URL and CRYPTO_PRIVATE_KEY are required');
  }
  if ('replace-wallet-tokens' === command && !agentEndpoint) {
    throw new Refusal('--agent-endpoint is required');
  }

  const keys = { current, previous };
  // Direct connection, not the schema's POOL_DATABASE_URL: one transaction covers a whole table.
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    if ('reencrypt' === command) {
      const run = presentations ? reencryptPresentations : reencrypt;
      printReencryptReport(await run(prisma, keys, write), write, presentations);
    } else {
      const request = { agentEndpoint, baseToken: readToken(), keys, write };
      printWalletReport(await replaceWalletTokens(prisma, createWalletAgent(), request), write);
    }
  } finally {
    await prisma.$disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    // A database error can quote the values of a query, so only its kind is printed.
    console.error(
      `[STORED-CREDENTIALS] FAILED: ${error instanceof Refusal ? error.message : (error?.code ?? error?.name)}`
    );
    process.exit(1);
  });
}
