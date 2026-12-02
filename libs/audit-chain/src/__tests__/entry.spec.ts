import { AuditEntry } from '../audit-chain.types';
import { MAX_DETAIL_BYTES, normaliseEntry } from '../entry';

const valid: AuditEntry = {
  principalType: 'ORGANISATION',
  principalId: '11111111-1111-4111-8111-111111111111',
  actorType: 'USER',
  actorId: '22222222-2222-4222-8222-222222222222',
  action: 'INVITATION_SENT',
  subjectType: 'organisation_invitation',
  subjectId: '33333333-3333-4333-8333-333333333333',
  detail: { kind: 'ORGANISATION', count: 2, flags: ['a', 'b'], nested: { ok: true, none: null } }
};

describe('audit entry validation', () => {
  it('accepts a normal entry and defaults the time and lower-cases ids', () => {
    const entry = normaliseEntry({ ...valid, principalId: valid.principalId.toUpperCase() });
    expect(entry.principalId).toBe(valid.principalId);
    expect(entry.occurredAt).toBeInstanceOf(Date);
  });

  it.each([
    ['an unknown principal type', { principalType: 'ROBOT' }],
    ['a principal id that is not a UUID', { principalId: 'not-a-uuid' }],
    ['an unknown actor type', { actorType: 'ALIEN' }],
    ['a USER actor with no actor id', { actorId: null }],
    ['a SYSTEM actor with an actor id', { actorType: 'SYSTEM' }],
    ['a lower-case action', { action: 'invitation_sent' }],
    ['a too short action', { action: 'AB' }],
    ['an action with spaces', { action: 'INVITATION SENT' }],
    ['an invalid date', { occurredAt: new Date('nope') }],
    ['an empty subject id', { subjectId: '' }],
    ['a NUL in the subject id', { subjectId: 'a\u0000b' }]
  ])('refuses %s', (_name, change) => {
    expect(() => normaliseEntry({ ...valid, ...(change as Partial<AuditEntry>) })).toThrow();
  });

  it.each([
    'token',
    'setPasswordToken',
    'inviteLink',
    'invitation_url',
    'cid',
    'holderCid',
    'identityAnchor',
    'password',
    'clientSecret',
    'tokens'
  ])('never stores a detail key named %s', (key) => {
    expect(() => normaliseEntry({ ...valid, detail: { [key]: 'x' } })).toThrow('never stored');
    expect(() => normaliseEntry({ ...valid, detail: { outer: { [key]: 'x' } } })).toThrow('never stored');
  });

  it('allows keys that only contain those letters inside another word', () => {
    expect(() =>
      normaliseEntry({ ...valid, detail: { incident: 1, decision: 'APPROVED', accident: 2 } })
    ).not.toThrow();
  });

  it('never stores a link, wherever it appears', () => {
    expect(() => normaliseEntry({ ...valid, detail: { note: 'see https://example.test/accept?x=1' } })).toThrow('link');
    expect(() => normaliseEntry({ ...valid, detail: { list: ['ok', 'ftp://host/file'] } })).toThrow('link');
    expect(() => normaliseEntry({ ...valid, subjectId: 'https://example.test' })).toThrow('link');
  });

  it('refuses detail that cannot be hashed the same way twice', () => {
    expect(() => normaliseEntry({ ...valid, detail: { amount: 1.5 } })).toThrow('safe integer');
    expect(() => normaliseEntry({ ...valid, detail: { when: new Date() as never } })).toThrow('JSON value');
    expect(() => normaliseEntry({ ...valid, detail: { fn: (() => 1) as never } })).toThrow('JSON value');
    expect(() => normaliseEntry({ ...valid, detail: { text: 'a\u0000b' } })).toThrow('NUL');
  });

  it('caps the size and the depth of detail', () => {
    expect(() => normaliseEntry({ ...valid, detail: { note: 'x'.repeat(MAX_DETAIL_BYTES) } })).toThrow('larger than');
    const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
    expect(() => normaliseEntry({ ...valid, detail: deep })).toThrow('too deeply');
  });
});
