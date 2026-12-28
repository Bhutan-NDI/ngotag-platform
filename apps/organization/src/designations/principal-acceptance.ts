import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { Invitation } from '@credebl/enum/enum';
import { OrgRoles } from 'libs/org-roles/enums';
import {
  PRINCIPAL_GATEWAY,
  PRINCIPAL_SETTINGS,
  PrincipalGateway,
  PrincipalGatewayRefusedError,
  PrincipalGatewayUnavailableError,
  PrincipalSettings,
  PrincipalSignInError
} from './principal-gateway';

export const PRINCIPAL_GRANTS = 'PRINCIPAL_GRANTS';

/** What the authority's OWNER has given the principal in an organisation. */
export type PrincipalGrant = { state: 'MEMBER' } | { state: 'PENDING'; invitationId: string } | { state: 'NONE' };

export interface PrincipalGrants {
  grantOf(orgId: string, principalEmail: string): Promise<PrincipalGrant>;
}

export class PrismaPrincipalGrants implements PrincipalGrants {
  constructor(private readonly prisma: PrismaService) {}

  async grantOf(orgId: string, principalEmail: string): Promise<PrincipalGrant> {
    const role = await this.prisma.org_roles.findFirst({ where: { name: OrgRoles.VERIFIER }, select: { id: true } });
    if (!role) {
      throw new Error('The verifier role is missing');
    }
    // The gateway compares the invitation's email exactly, and grants every role the invitation carries.
    const member = await this.prisma.user_org_roles.count({
      where: { orgId, orgRoleId: role.id, user: { email: principalEmail } }
    });
    if (0 < member) {
      return { state: 'MEMBER' };
    }
    const invitation = await this.prisma.org_invitations.findFirst({
      where: {
        orgId,
        email: principalEmail,
        deletedAt: null,
        status: Invitation.PENDING,
        orgRoles: { equals: [role.id] }
      },
      orderBy: [{ createDateTime: 'asc' }, { id: 'asc' }],
      select: { id: true }
    });
    return invitation ? { state: 'PENDING', invitationId: invitation.id } : { state: 'NONE' };
  }
}

export enum PrincipalAcceptanceCode {
  /** The principal's account is not configured. */
  NOT_CONFIGURED = 'NOT_CONFIGURED',
  /** E1: the OWNER has issued no VERIFIER invitation to the principal. */
  NO_GRANT = 'NO_GRANT',
  SIGN_IN_FAILED = 'SIGN_IN_FAILED',
  /** The gateway refused the acceptance and the principal is still not a member. Not retried. */
  REFUSED = 'REFUSED',
  /** The gateway could not be reached on every attempt. */
  UNAVAILABLE = 'UNAVAILABLE'
}

export class PrincipalAcceptanceError extends Error {
  constructor(
    readonly code: PrincipalAcceptanceCode,
    message: string
  ) {
    super(message);
    this.name = 'PrincipalAcceptanceError';
  }
}

export type PrincipalAcceptanceOutcome = 'ACCEPTED' | 'ALREADY_ACCEPTED';

export const ACCEPT_ATTEMPTS = 3;
const BACKOFF_MS = 500;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * FLOW-ORG-02 step 4: the platform's named service principal accepts the VERIFIER invitation the authority's OWNER
 * issued it. It holds no role of its own and cannot invite itself: with no invitation there is nothing to accept (E1).
 *
 * Safe to repeat: a principal that is already a member is not asked again, and before every retry, and after a
 * refusal, the membership is read again, so an acceptance that landed but was not answered counts as made.
 */
@Injectable()
export class PrincipalAcceptance {
  constructor(
    @Inject(PRINCIPAL_SETTINGS) private readonly settings: PrincipalSettings | null,
    @Inject(PRINCIPAL_GRANTS) private readonly grants: PrincipalGrants,
    @Inject(PRINCIPAL_GATEWAY) private readonly gateway: PrincipalGateway | null
  ) {}

  /** Tests replace it. */
  wait: (ms: number) => Promise<void> = pause;

  isConfigured(): boolean {
    return null !== this.settings && null !== this.gateway;
  }

  async accept(orgId: string): Promise<PrincipalAcceptanceOutcome> {
    if (!this.settings || !this.gateway) {
      throw new PrincipalAcceptanceError(
        PrincipalAcceptanceCode.NOT_CONFIGURED,
        'The NDI service principal is not configured.'
      );
    }
    const { email } = this.settings;
    let unavailable = '';
    for (let attempt = 1; attempt <= ACCEPT_ATTEMPTS; attempt++) {
      const grant = await this.grants.grantOf(orgId, email);
      if ('MEMBER' === grant.state) {
        return 1 === attempt ? 'ALREADY_ACCEPTED' : 'ACCEPTED';
      }
      if ('NONE' === grant.state) {
        throw new PrincipalAcceptanceError(
          PrincipalAcceptanceCode.NO_GRANT,
          'The authority has not invited the NDI service principal.'
        );
      }
      try {
        await this.gateway.acceptInvitation(orgId, grant.invitationId);
        return 'ACCEPTED';
      } catch (error) {
        if (error instanceof PrincipalSignInError) {
          throw new PrincipalAcceptanceError(PrincipalAcceptanceCode.SIGN_IN_FAILED, error.message);
        }
        if (error instanceof PrincipalGatewayRefusedError) {
          return this.refused(orgId, email, error);
        }
        if (!(error instanceof PrincipalGatewayUnavailableError)) {
          throw error;
        }
        unavailable = error.message;
      }
      if (attempt < ACCEPT_ATTEMPTS) {
        await this.wait(BACKOFF_MS * attempt);
      }
    }
    if ('MEMBER' === (await this.grants.grantOf(orgId, email)).state) {
      return 'ACCEPTED';
    }
    throw new PrincipalAcceptanceError(PrincipalAcceptanceCode.UNAVAILABLE, unavailable);
  }

  /** A second acceptance is refused as well, so a refusal after a member exists is the first one having landed. */
  private async refused(
    orgId: string,
    email: string,
    error: PrincipalGatewayRefusedError
  ): Promise<PrincipalAcceptanceOutcome> {
    if ('MEMBER' === (await this.grants.grantOf(orgId, email)).state) {
      return 'ACCEPTED';
    }
    throw new PrincipalAcceptanceError(PrincipalAcceptanceCode.REFUSED, error.message);
  }
}
