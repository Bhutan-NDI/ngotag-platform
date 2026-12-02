import { AuditEntry } from '../audit-chain.types';
import { MAX_DETAIL_BYTES, normaliseEntry, redactLinks } from '../entry';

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
    'tokens',
    'URLToken',
    'APIToken',
    'JWTSecret',
    'CIDNumber',
    'resetPWToken',
    'URLs'
  ])('never stores a detail key named %s', (key) => {
    expect(() => normaliseEntry({ ...valid, detail: { [key]: 'x' } })).toThrow('never stored');
    expect(() => normaliseEntry({ ...valid, detail: { outer: { [key]: 'x' } } })).toThrow('never stored');
  });

  it('allows keys that only contain those letters inside another word', () => {
    expect(() =>
      normaliseEntry({ ...valid, detail: { incident: 1, decision: 'APPROVED', accident: 2 } })
    ).not.toThrow();
  });

  it('refuses a lone surrogate in text, keys and ids, and accepts a whole emoji', () => {
    const lone = 'ab\u{1F600}'.slice(0, 3);
    expect(() => normaliseEntry({ ...valid, subjectId: lone })).toThrow('lone surrogate');
    expect(() => normaliseEntry({ ...valid, detail: { note: lone } })).toThrow('lone surrogate');
    expect(() => normaliseEntry({ ...valid, detail: { [lone]: 1 } })).toThrow('lone surrogate');
    expect(() => normaliseEntry({ ...valid, detail: { note: 'ab\u{1F600}' } })).not.toThrow();
  });

  it('never stores a link, wherever it appears', () => {
    expect(() => normaliseEntry({ ...valid, detail: { note: '1https://x.test/accept?t=1' } })).toThrow('link');
    expect(() => normaliseEntry({ ...valid, detail: { note: 'ref_https://x.test' } })).toThrow('link');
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

describe('redactLinks', () => {
  it('replaces each link in a text and keeps the rest', () => {
    expect(redactLinks('Not listed, see https://registry.example.bt/agency/12 and ftp://host/file.')).toBe(
      'Not listed, see [link removed] and [link removed]'
    );
  });

  it('leaves a text without a link as it is', () => {
    const text = 'Sent to the wrong person: ID 12/34, mail a@b.bt';
    expect(redactLinks(text)).toBe(text);
  });

  it('removes a link that follows a digit or an underscore', () => {
    expect(redactLinks('1https://x.test/a?t=1 and ref_https://y.test')).toBe('1[link removed] and ref_[link removed]');
  });

  it('removes a link that holds another link, and one that follows letters', () => {
    expect(redactLinks('go to https://a.test/?u=http://b.test now')).toBe('go to [link removed] now');
    expect(redactLinks('xhttps://a.test')).toBe('[link removed]');
  });

  it('reaches strings inside arrays and nested objects, and leaves keys and other values alone', () => {
    const detail = {
      reason: 'see http://a.test',
      list: ['ok', 'ftp://b.test/x'],
      nested: { n: 2, yes: true, none: null }
    };
    expect(redactLinks(detail)).toEqual({
      reason: 'see [link removed]',
      list: ['ok', '[link removed]'],
      nested: { n: 2, yes: true, none: null }
    });
    expect(detail.reason).toBe('see http://a.test');
  });

  it('gives the same result when applied twice', () => {
    const once = redactLinks({ q: 'is it https://moe.example.bt?' });
    expect(redactLinks(once)).toEqual(once);
  });

  it('always produces detail that append() accepts', () => {
    const texts = [
      'see https://registry.example.bt/agency/12',
      'http://a.test https://b.test ftp://c.test',
      'mailto://x@y.bt, custom+scheme.v2://host/path?x=1',
      'no link at all'
    ];
    for (const text of texts) {
      if (text.includes('://')) {
        expect(() => normaliseEntry({ ...valid, detail: { reason: text } })).toThrow('link');
      }
      expect(() => normaliseEntry({ ...valid, detail: redactLinks({ reason: text }) })).not.toThrow();
    }
  });
});
