import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { isUUID } from 'class-validator';
import {
  InvitationPurpose,
  InvitationStatus
} from 'apps/organization/src/organisation-invitations/organisation-invitations.types';
import { OrganisationInvitationsService } from '../../organisation-invitations/organisation-invitations.service';
import { isPlatformAdmin, MarketplaceRequestUser } from '../utils/platform-admin.util';

/**
 * Blocks standalone organization creation when the Microsoft Marketplace is the only
 * supported source of subscriptions. When enforced, the only supported way to create an
 * organization is through the Marketplace onboarding wizard (which links a resolved
 * subscription and creates the org over NATS, bypassing this gateway endpoint).
 *
 * No-op unless both MARKETPLACE_ENABLED and MARKETPLACE_REQUIRED are 'true', so the
 * default self-service flow is unchanged when marketplace billing is off or optional.
 * Platform admins always bypass so internal/admin org creation keeps working. So does an official naming the
 * foundational-issuer invitation they accepted; the organisation service lets each invitation register one organisation.
 */
@Injectable()
export class MarketplaceSubscriptionRequiredGuard implements CanActivate {
  private readonly logger = new Logger(MarketplaceSubscriptionRequiredGuard.name);

  constructor(private readonly invitations: OrganisationInvitationsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const marketplaceEnabled = 'true' === `${process.env.MARKETPLACE_ENABLED}`.toLowerCase();
    const marketplaceRequired = 'true' === `${process.env.MARKETPLACE_REQUIRED}`.toLowerCase();

    if (!marketplaceEnabled || !marketplaceRequired) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<{ user?: MarketplaceRequestUser; body?: { invitationId?: unknown } }>();
    const { user } = request;

    if (isPlatformAdmin(user) || (await this.holdsInvitation(user?.id, request.body?.invitationId))) {
      return true;
    }

    this.logger.warn(
      `Blocked standalone organization creation for user ${user?.id || user?.email}: Marketplace subscription required`
    );

    throw new ForbiddenException({
      code: 'marketplace_subscription_required',
      message: 'Organizations can only be created through a Microsoft Marketplace subscription.'
    });
  }

  private async holdsInvitation(userId: string | null | undefined, invitationId: unknown): Promise<boolean> {
    if (!userId || !isUUID(invitationId)) {
      return false;
    }
    try {
      const invitation = (await this.invitations.readForInvitee(userId, invitationId as string)) as {
        status?: string;
        purpose?: string | null;
      };
      return (
        InvitationStatus.ACCEPTED === invitation?.status && InvitationPurpose.FOUNDATIONAL_ISSUER === invitation.purpose
      );
    } catch (error) {
      // An invitation that can't be read, or isn't theirs, gives no way past the subscription.
      this.logger.warn(`Invitation ${invitationId} could not be used by user ${userId}: ${error?.message}`);
      return false;
    }
  }
}
