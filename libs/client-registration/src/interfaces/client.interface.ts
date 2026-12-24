export interface IClientRoles {
  id: string;
  name: string;
  description?: string;
  composite?: boolean;
  clientRole?: boolean;
  containerId?: string;
}

/** A Keycloak user holding a client role, as the role's users endpoint returns it. */
export interface IClientRoleUser {
  id: string;
  username?: string;
  email?: string;
}
