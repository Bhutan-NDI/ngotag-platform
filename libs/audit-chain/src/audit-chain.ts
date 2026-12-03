import {
  AuditChainError,
  AuditEntry,
  AuditPrincipalType,
  AuditReader,
  AuditRow,
  AuditTransaction,
  ChainVerification
} from './audit-chain.types';
import { GENESIS_HASH, HASH_VERSION, computeRowHash } from './canonical';
import { normaliseEntry } from './entry';
import { randomUUID } from 'crypto';

const VERIFY_PAGE_SIZE = 1000;

export async function append(tx: AuditTransaction, input: AuditEntry): Promise<AuditRow> {
  if ('function' === typeof (tx as { $transaction?: unknown }).$transaction) {
    throw new AuditChainError('append() needs the transaction client, not the root client');
  }
  const entry = normaliseEntry(input);

  const lockKey = `audit:${entry.principalType}:${entry.principalId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

  const [last] = await tx.$queryRaw<{ seq: bigint; rowHash: string }[]>`
    SELECT "seq", "rowHash" FROM "audit_event"
    WHERE "principalType" = ${entry.principalType} AND "principalId" = ${entry.principalId}::uuid
    ORDER BY "seq" DESC LIMIT 1`;

  const seq = last ? last.seq + BigInt(1) : BigInt(1);
  const prevHash = last ? last.rowHash : GENESIS_HASH;
  const rowHash = computeRowHash({ ...entry, hashVersion: HASH_VERSION, seq, prevHash });
  const detail = null === entry.detail ? null : JSON.stringify(entry.detail);

  const [row] = await tx.$queryRaw<AuditRow[]>`
    INSERT INTO "audit_event" (
      "id", "principalType", "principalId", "seq", "prevHash", "rowHash", "hashVersion", "actorType", "actorId",
      "action", "subjectType", "subjectId", "detail", "occurredAt"
    ) VALUES (
      ${randomUUID()}::uuid, ${entry.principalType}, ${entry.principalId}::uuid, ${seq}, ${prevHash}, ${rowHash},
      ${HASH_VERSION}, ${entry.actorType}, ${entry.actorId}::uuid, ${entry.action}, ${entry.subjectType},
      ${entry.subjectId}, ${detail}::jsonb, ${entry.occurredAt}::timestamptz
    )
    RETURNING "id", "principalType", "principalId", "seq", "prevHash", "rowHash", "hashVersion", "actorType",
      "actorId", "action", "subjectType", "subjectId", "detail", "occurredAt"`;
  return row;
}

export async function verifyChain(
  db: AuditReader,
  principalType: AuditPrincipalType,
  principalId: string
): Promise<ChainVerification> {
  let expectedSeq = BigInt(1);
  let expectedPrev = GENESIS_HASH;
  let after = BigInt(0);
  let rows = 0;

  for (;;) {
    const page = await db.$queryRaw<AuditRow[]>`
      SELECT "id", "principalType", "principalId", "seq", "prevHash", "rowHash", "hashVersion", "actorType",
        "actorId", "action", "subjectType", "subjectId", "detail", "occurredAt"
      FROM "audit_event"
      WHERE "principalType" = ${principalType} AND "principalId" = ${principalId}::uuid AND "seq" > ${after}
      ORDER BY "seq" ASC LIMIT ${VERIFY_PAGE_SIZE}`;
    if (0 === page.length) {
      return { ok: true, rows, headHash: 0 === rows ? null : expectedPrev };
    }
    for (const row of page) {
      if (row.seq !== expectedSeq) {
        return { ok: false, seq: expectedSeq, reason: 'GAP' };
      }
      if (row.prevHash !== expectedPrev) {
        return { ok: false, seq: row.seq, reason: 'PREV_HASH_MISMATCH' };
      }
      if (HASH_VERSION !== row.hashVersion) {
        return { ok: false, seq: row.seq, reason: 'UNSUPPORTED_HASH_VERSION' };
      }
      if (row.rowHash !== computeRowHash(row)) {
        return { ok: false, seq: row.seq, reason: 'ROW_HASH_MISMATCH' };
      }
      expectedPrev = row.rowHash;
      expectedSeq = row.seq + BigInt(1);
      after = row.seq;
      rows += 1;
    }
  }
}
