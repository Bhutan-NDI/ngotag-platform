import { forOrganisationList } from '../organisation-directory';

const createDateTime = new Date('2026-12-01T00:00:00.000Z');
const listed = {
  id: 'org-1',
  name: 'Bank',
  description: 'A bank',
  logoUrl: 'https://example.com/logo.png',
  orgSlug: 'bank',
  createDateTime,
  countryId: 1,
  stateId: 2,
  cityId: 3,
  appLaunchDetails: { url: 'https://bank.example.com' },
  orgAgents: [{ orgDid: 'did:example:bank', tenantId: 'tenant-1' }]
};

describe('organisation list for a platform admin', () => {
  it('keeps an organisation the admin is a member of as listed', () => {
    const member = { ...listed, userOrgRoles: [{ id: 'r1', orgRole: { id: 'o1', name: 'admin', description: '' } }] };

    expect(forOrganisationList(member)).toBe(member);
  });

  it('trims any other organisation to who it is, without its agent, launch details or location', () => {
    expect(forOrganisationList({ ...listed, userOrgRoles: [] })).toEqual({
      id: 'org-1',
      name: 'Bank',
      description: 'A bank',
      logoUrl: 'https://example.com/logo.png',
      orgSlug: 'bank',
      createDateTime,
      userOrgRoles: []
    });
  });
});
