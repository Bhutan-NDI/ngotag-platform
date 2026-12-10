import {
  AUDIT_ACTOR_TYPES,
  AUDIT_PRINCIPAL_TYPES,
  AuditActorType,
  AuditChainError,
  AuditDetail,
  AuditEntry,
  AuditPrincipalType
} from './audit-chain.types';

export const MAX_DETAIL_BYTES = 8192;
const MAX_DETAIL_DEPTH = 6;
const MAX_ACTION = 100;
const MAX_SUBJECT_TYPE = 64;
const MAX_SUBJECT_ID = 64;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION = /^[A-Z][A-Z0-9_]*$/;
const SCHEME_LINK = '(?<![a-z])[a-z][a-z0-9+.-]*:\\/\\/';
const HOST_LINK =
  '(?<![a-z0-9.-])(?:(?:[a-z0-9-]+\\.)+[a-z][a-z0-9-]+|(?:\\d{1,3}\\.){3}\\d{1,3}|localhost)(?::\\d+)?(?=[/#]|\\?\\S)';
const WWW_LINK = '(?<![a-z0-9.@-])www\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)*';
const MAILTO_LINK = 'mailto:';
const LINK_SOURCE = [SCHEME_LINK, HOST_LINK, WWW_LINK, MAILTO_LINK].map((part) => `(?:${part})`).join('|');
const URL_SCHEME = new RegExp(LINK_SOURCE, 'i');
const LINK = new RegExp(`(?:${LINK_SOURCE})\\S*`, 'gi');
const LINK_REMOVED = '[link removed]';
const FORBIDDEN_WORDS = new Set(['token', 'password', 'secret', 'link', 'url', 'cid', 'anchor']);

export interface NormalisedEntry {
  principalType: AuditPrincipalType;
  principalId: string;
  actorType: AuditActorType;
  actorId: string | null;
  action: string;
  subjectType: string | null;
  subjectId: string | null;
  detail: AuditDetail | null;
  occurredAt: Date;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function split(key: string): string[] {
  return key
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function words(key: string): string[] {
  const plain = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const acronyms = plain.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return [...split(plain), ...split(acronyms)];
}

function checkString(value: string, where: string): void {
  if (value.includes('\u0000')) {
    throw new AuditChainError(`${where} contains a NUL character`);
  }
  if (LONE_SURROGATE.test(value)) {
    throw new AuditChainError(`${where} contains a lone surrogate`);
  }
  if (URL_SCHEME.test(value)) {
    throw new AuditChainError(`${where} looks like a link; links are never stored`);
  }
}

function checkDetail(value: unknown, path: string, depth: number): void {
  if (depth > MAX_DETAIL_DEPTH) {
    throw new AuditChainError('detail is nested too deeply');
  }
  if (null === value || 'boolean' === typeof value) {
    return;
  }
  if ('string' === typeof value) {
    checkString(value, `detail${path}`);
    return;
  }
  if ('number' === typeof value) {
    if (!Number.isSafeInteger(value)) {
      throw new AuditChainError(`detail${path} must be a safe integer`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkDetail(item, `${path}[${index}]`, depth + 1));
    return;
  }
  if ('object' === typeof value && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
      const forbidden = words(key).find(
        (word) => FORBIDDEN_WORDS.has(word) || FORBIDDEN_WORDS.has(word.replace(/s$/, ''))
      );
      if (forbidden) {
        throw new AuditChainError(`detail${path}.${key} is not allowed: "${forbidden}" is never stored`);
      }
      checkString(key, `detail key ${key}`);
      checkDetail(member, `${path}.${key}`, depth + 1);
    }
    return;
  }
  throw new AuditChainError(`detail${path} is not a JSON value`);
}

function optionalText(value: string | null | undefined, max: number, name: string): string | null {
  if (null === value || undefined === value) {
    return null;
  }
  if ('string' !== typeof value || !value || value.length > max) {
    throw new AuditChainError(`${name} must be 1 to ${max} characters`);
  }
  checkString(value, name);
  return value;
}

export function redactLinks<T>(value: T): T {
  if ('string' === typeof value) {
    return value.replace(LINK, LINK_REMOVED) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactLinks(item)) as T;
  }
  if (null !== value && 'object' === typeof value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, redactLinks(member)])) as T;
  }
  return value;
}

export function normaliseEntry(entry: AuditEntry): NormalisedEntry {
  if (!AUDIT_PRINCIPAL_TYPES.includes(entry?.principalType)) {
    throw new AuditChainError('principalType is not allowed');
  }
  if ('string' !== typeof entry.principalId || !UUID.test(entry.principalId)) {
    throw new AuditChainError('principalId must be a UUID');
  }
  if (!AUDIT_ACTOR_TYPES.includes(entry.actorType)) {
    throw new AuditChainError('actorType is not allowed');
  }
  const actorId = entry.actorId ?? null;
  if ('USER' === entry.actorType && (null === actorId || !UUID.test(actorId))) {
    throw new AuditChainError('a USER actor needs an actorId that is a UUID');
  }
  if ('SYSTEM' === entry.actorType && null !== actorId) {
    throw new AuditChainError('a SYSTEM actor has no actorId');
  }
  if (
    'string' !== typeof entry.action ||
    3 > entry.action.length ||
    entry.action.length > MAX_ACTION ||
    !ACTION.test(entry.action)
  ) {
    throw new AuditChainError('action must be UPPER_SNAKE_CASE, 3 to 100 characters');
  }
  const occurredAt = entry.occurredAt ?? new Date();
  if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) {
    throw new AuditChainError('occurredAt must be a valid date');
  }

  const detail = entry.detail ?? null;
  if (null !== detail) {
    checkDetail(detail, '', 0);
    if (Buffer.byteLength(JSON.stringify(detail), 'utf8') > MAX_DETAIL_BYTES) {
      throw new AuditChainError(`detail is larger than ${MAX_DETAIL_BYTES} bytes`);
    }
  }

  return {
    principalType: entry.principalType,
    principalId: entry.principalId.toLowerCase(),
    actorType: entry.actorType,
    actorId: null === actorId ? null : actorId.toLowerCase(),
    action: entry.action,
    subjectType: optionalText(entry.subjectType, MAX_SUBJECT_TYPE, 'subjectType'),
    subjectId: optionalText(entry.subjectId, MAX_SUBJECT_ID, 'subjectId'),
    detail,
    occurredAt
  };
}
