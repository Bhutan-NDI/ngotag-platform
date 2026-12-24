import { Injectable } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { ClientRegistrationService } from '@credebl/client-registration/client-registration.service';
import { IClientRoles } from '@credebl/client-registration/interfaces/client.interface';
import { OrgRoles } from 'libs/org-roles/enums';
import { RoleHolder, RoleHoldings } from './activation-checks';

/** Each Keycloak call P8 makes, the token request included; a stall counts as unreadable. */
const ROLE_READ_TIMEOUT_MS = 5_000;

/**
 * P8's readings: who holds which of the organisation's roles, in `user_org_roles` and in the organisation's Keycloak
 * client. Read-only.
 */
@Injectable()
export class OrganisationRoleHoldings implements RoleHoldings {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clientRegistration: ClientRegistrationService
  ) {}

  async inDatabase(orgId: string): Promise<RoleHolder[]> {
    const rows = await this.prisma.user_org_roles.findMany({
      where: { orgId },
      select: {
        userId: true,
        orgRole: { select: { name: true } },
        user: { select: { email: true, keycloakUserId: true } }
      }
    });
    const byUser = new Map<string, RoleHolder>();
    for (const row of rows) {
      const holder = byUser.get(row.userId) ?? {
        userId: row.userId,
        keycloakUserId: row.user.keycloakUserId,
        email: row.user.email,
        roles: []
      };
      holder.roles.push(row.orgRole.name);
      byUser.set(row.userId, holder);
    }
    return [...byUser.values()];
  }

  /**
   * Every role of the organisation's client but MEMBER, and who holds it, so an account that holds a role only in
   * Keycloak is found too. Keycloak users are matched to platform accounts by `keycloakUserId`. The token is the one
   * the handover uses, from the official's stored client credentials. An answer that is not a list is thrown, so P8
   * reports Keycloak as unreadable rather than reading it as nobody holding the role.
   */
  async inIdentityProvider(orgId: string, officialId: string): Promise<RoleHolder[] | null> {
    const organisation = await this.prisma.organisation.findUnique({ where: { id: orgId }, select: { idpId: true } });
    if (!organisation?.idpId) {
      return null;
    }
    const { idpId } = organisation;
    const official = await this.prisma.user.findUnique({
      where: { id: officialId },
      select: { clientId: true, clientSecret: true }
    });
    const token = await this.clientRegistration.getManagementToken(
      official?.clientId,
      official?.clientSecret,
      ROLE_READ_TIMEOUT_MS
    );
    const roles: unknown = await this.clientRegistration.getAllClientRoles(idpId, token, ROLE_READ_TIMEOUT_MS);
    if (!Array.isArray(roles)) {
      throw new Error('Keycloak did not answer with a list of the client roles.');
    }
    const held = await Promise.all(
      (roles as IClientRoles[])
        .filter((role) => OrgRoles.MEMBER !== role.name)
        .map(async (role) => ({
          role: role.name,
          users: await this.clientRegistration.getClientRoleUsers(idpId, token, role.name, ROLE_READ_TIMEOUT_MS)
        }))
    );

    const byKeycloakUser = new Map<string, RoleHolder>();
    for (const { role, users } of held) {
      for (const user of users) {
        const holder = byKeycloakUser.get(user.id) ?? {
          userId: null,
          keycloakUserId: user.id,
          email: user.email ?? null,
          roles: []
        };
        holder.roles.push(role);
        byKeycloakUser.set(user.id, holder);
      }
    }
    const accounts = byKeycloakUser.size
      ? await this.prisma.user.findMany({
          where: { keycloakUserId: { in: [...byKeycloakUser.keys()] } },
          select: { id: true, email: true, keycloakUserId: true }
        })
      : [];
    for (const account of accounts) {
      const holder = account.keycloakUserId ? byKeycloakUser.get(account.keycloakUserId) : undefined;
      if (holder) {
        holder.userId = account.id;
        holder.email = account.email ?? holder.email;
      }
    }
    return [...byKeycloakUser.values()];
  }
}
