import { Prisma } from '@prisma/client';

export const AUDIT_PRINCIPAL_TYPES = ['ORGANISATION', 'USER'] as const;
export type AuditPrincipalType = (typeof AUDIT_PRINCIPAL_TYPES)[number];

export const AUDIT_ACTOR_TYPES = ['USER', 'SYSTEM'] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

export type AuditDetailValue =
  | string
  | number
  | boolean
  | null
  | AuditDetailValue[]
  | { [key: string]: AuditDetailValue };
export type AuditDetail = { [key: string]: AuditDetailValue };

export interface AuditEntry {
  principalType: AuditPrincipalType;
  principalId: string;
  actorType: AuditActorType;
  actorId?: string | null;
  action: string;
  subjectType?: string | null;
  subjectId?: string | null;
  detail?: AuditDetail | null;
  occurredAt?: Date;
}

export interface AuditRow {
  id: string;
  principalType: AuditPrincipalType;
  principalId: string;
  seq: bigint;
  prevHash: string;
  rowHash: string;
  hashVersion: number;
  actorType: AuditActorType;
  actorId: string | null;
  action: string;
  subjectType: string | null;
  subjectId: string | null;
  detail: AuditDetail | null;
  occurredAt: Date;
}

export type AuditTransaction = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
export type AuditReader = Pick<Prisma.TransactionClient, '$queryRaw'>;

export type ChainFailure = 'GAP' | 'PREV_HASH_MISMATCH' | 'ROW_HASH_MISMATCH' | 'UNSUPPORTED_HASH_VERSION';

export type ChainVerification =
  | { ok: true; rows: number; headHash: string | null }
  | { ok: false; seq: bigint; reason: ChainFailure };

export class AuditChainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditChainError';
  }
}
