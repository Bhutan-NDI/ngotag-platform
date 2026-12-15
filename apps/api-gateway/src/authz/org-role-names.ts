export function orgRoleNames(user: unknown, orgId: string): string[] {
  const { resource_access: access, userOrgRoles } = (user ?? {}) as {
    resource_access?: Record<string, { roles?: string[] }>;
    userOrgRoles?: { orgId?: string | null; orgRole?: { name?: string } }[];
  };
  if (access?.[orgId]) {
    return access[orgId].roles ?? [];
  }
  return (userOrgRoles ?? [])
    .filter((entry) => entry.orgId && entry.orgId.toString().trim() === orgId.trim())
    .map((entry) => entry.orgRole?.name)
    .filter((name): name is string => Boolean(name));
}
