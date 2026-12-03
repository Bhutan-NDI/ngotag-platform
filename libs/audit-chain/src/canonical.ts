import { AuditChainError, AuditDetail } from './audit-chain.types';
import { createHash } from 'crypto';

export const HASH_VERSION = 1;
export const GENESIS_HASH = '0'.repeat(64);

export function canonicalJson(value: unknown): string {
  if (null === value) {
    return 'null';
  }
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new AuditChainError('Only safe integers can be hashed');
      }
      return String(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
      }
      const record = value as Record<string, unknown>;
      const members = Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new AuditChainError(`Cannot hash a value of type ${typeof value}`);
  }
}

export interface HashableRow {
  hashVersion: number;
  principalType: string;
  principalId: string;
  seq: bigint;
  prevHash: string;
  actorType: string;
  actorId: string | null;
  action: string;
  subjectType: string | null;
  subjectId: string | null;
  detail: AuditDetail | null;
  occurredAt: Date;
}

export function computeRowHash(row: HashableRow): string {
  const payload = canonicalJson({
    v: row.hashVersion,
    principalType: row.principalType,
    principalId: row.principalId,
    seq: row.seq.toString(),
    prevHash: row.prevHash,
    actorType: row.actorType,
    actorId: row.actorId,
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    detail: row.detail,
    occurredAt: row.occurredAt.toISOString()
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}
