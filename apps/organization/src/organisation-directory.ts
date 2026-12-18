/**
 * What a platform admin sees of an organisation they hold no role in: who it is, nothing it runs. Its agent, DIDs,
 * launch details and location stay with its members, and every org-scoped route still requires a role in it.
 */
export interface IOrganisationDirectoryEntry {
  id: string;
  name: string;
  description: string;
  logoUrl: string;
  orgSlug: string;
  createDateTime: Date;
  userOrgRoles: [];
}

interface IListedOrganisation {
  id: string;
  name: string;
  description: string;
  logoUrl: string;
  orgSlug: string;
  createDateTime?: Date;
  userOrgRoles?: unknown[];
}

/** Keeps an organisation the caller is a member of as listed, and trims any other to its directory entry. */
export function forOrganisationList<T extends IListedOrganisation>(org: T): T | IOrganisationDirectoryEntry {
  if (org.userOrgRoles?.length) {
    return org;
  }
  const { id, name, description, logoUrl, orgSlug, createDateTime } = org;
  return { id, name, description, logoUrl, orgSlug, createDateTime, userOrgRoles: [] };
}
