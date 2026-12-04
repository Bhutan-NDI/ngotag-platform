import { GENESIS_HASH, HASH_VERSION, HashableRow, canonicalJson, computeRowHash } from '../canonical';

const row: HashableRow = {
  hashVersion: HASH_VERSION,
  principalType: 'ORGANISATION',
  principalId: '11111111-1111-4111-8111-111111111111',
  seq: BigInt(1),
  prevHash: GENESIS_HASH,
  actorType: 'USER',
  actorId: '22222222-2222-4222-8222-222222222222',
  action: 'INVITATION_SENT',
  subjectType: 'organisation_invitation',
  subjectId: '33333333-3333-4333-8333-333333333333',
  detail: { purpose: 'ACCREDITATION', kind: 'ORGANISATION' },
  occurredAt: new Date('2026-12-02T05:30:00.000Z')
};

describe('canonical hashing', () => {
  it('matches the hash computed independently for a fixed row, so the format cannot drift', () => {
    expect(computeRowHash(row)).toBe('c280e5f37a10c8dc63e2a9bb77d8798ae9acfdea19207c097be21a85e694f2b1');
  });

  it('does not depend on the order of keys, at any depth', () => {
    const reordered = { ...row, detail: { kind: 'ORGANISATION', purpose: 'ACCREDITATION' } };
    expect(computeRowHash(reordered)).toBe(computeRowHash(row));
    expect(canonicalJson({ b: { d: 1, c: 2 }, a: [3, { z: 1, y: 2 }] })).toBe(
      '{"a":[3,{"y":2,"z":1}],"b":{"c":2,"d":1}}'
    );
  });

  it.each([
    ['principalType', { principalType: 'USER' }],
    ['principalId', { principalId: '11111111-1111-4111-8111-111111111112' }],
    ['seq', { seq: BigInt(2) }],
    ['prevHash', { prevHash: 'a'.repeat(64) }],
    ['actorType', { actorType: 'SYSTEM', actorId: null }],
    ['actorId', { actorId: '22222222-2222-4222-8222-222222222223' }],
    ['action', { action: 'INVITATION_APPROVED' }],
    ['subjectType', { subjectType: 'other' }],
    ['subjectId', { subjectId: '33333333-3333-4333-8333-333333333334' }],
    ['detail', { detail: { purpose: 'ACCREDITATION', kind: 'PLATFORM_ADMIN' } }],
    ['occurredAt', { occurredAt: new Date('2026-12-02T05:30:00.001Z') }],
    ['hashVersion', { hashVersion: 2 }]
  ])('changes when %s changes', (_field, change) => {
    expect(computeRowHash({ ...row, ...change })).not.toBe(computeRowHash(row));
  });

  it('tells an absent value from an empty one', () => {
    expect(computeRowHash({ ...row, detail: null })).not.toBe(computeRowHash({ ...row, detail: {} }));
  });

  it('refuses values it cannot hash the same way twice', () => {
    expect(() => canonicalJson({ a: 1.5 })).toThrow('safe integers');
    expect(() => canonicalJson({ a: undefined })).toThrow('undefined');
    expect(() => canonicalJson({ a: BigInt(1) })).toThrow('bigint');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow('safe integers');
  });
});
