import { Injectable } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import {
  ConfirmationAccount,
  ConfirmationRequest,
  ConfirmationStatus,
  IdentityConfirmationStore,
  WalletAnswer
} from './identity-confirmation.types';

const REQUEST_FIELDS = {
  id: true,
  userId: true,
  sessionId: true,
  createDateTime: true,
  threadId: true,
  status: true,
  expiresAt: true
} as const;

@Injectable()
export class PrismaIdentityConfirmationStore implements IdentityConfirmationStore {
  constructor(private readonly prisma: PrismaService) {}

  /** The account and, if confirmed, when and under which verified name (never the anchor). */
  async loadAccount(userId: string): Promise<ConfirmationAccount | null> {
    const account = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, identityAnchor: { select: { anchoredAt: true, verifiedName: true } } }
    });
    if (!account) {
      return null;
    }
    return {
      id: account.id,
      email: account.email,
      identityAnchoredAt: account.identityAnchor?.anchoredAt ?? null,
      verifiedName: account.identityAnchor?.verifiedName ?? null
    };
  }

  async countStartedSince(userId: string, since: Date): Promise<number> {
    return this.prisma.identity_confirmation_requests.count({ where: { userId, createDateTime: { gte: since } } });
  }

  async create(request: {
    userId: string;
    sessionId: string;
    threadId: string;
    expiresAt: Date;
  }): Promise<ConfirmationRequest> {
    return this.prisma.identity_confirmation_requests.create({
      data: request,
      select: REQUEST_FIELDS
    }) as Promise<ConfirmationRequest>;
  }

  async cancelEarlierLive(scan: ConfirmationRequest, live: ConfirmationStatus[], now: Date): Promise<void> {
    await this.prisma.identity_confirmation_requests.updateMany({
      where: {
        userId: scan.userId,
        status: { in: live },
        OR: [
          { createDateTime: { lt: scan.createDateTime } },
          { createDateTime: scan.createDateTime, id: { lt: scan.id } }
        ]
      },
      data: { status: ConfirmationStatus.CANCELLED, completedAt: now }
    });
  }

  async find(id: string, userId: string): Promise<ConfirmationRequest | null> {
    return this.prisma.identity_confirmation_requests.findFirst({
      where: { id, userId },
      select: REQUEST_FIELDS
    }) as Promise<ConfirmationRequest | null>;
  }

  async finish(id: string, from: ConfirmationStatus[], to: ConfirmationStatus, now: Date): Promise<boolean> {
    const { count } = await this.prisma.identity_confirmation_requests.updateMany({
      where: { id, status: { in: from } },
      data: { status: to, completedAt: now }
    });
    return 1 === count;
  }

  /**
   * The verification service's record of the answer, written by the agent's webhook. That webhook is not
   * authenticated, so this is only a hint: the service confirms it with the agent before acting on it.
   */
  async findWalletAnswer(threadId: string, verifierOrgId: string): Promise<WalletAnswer | null> {
    return this.prisma.presentations.findFirst({
      where: { threadId, orgId: verifierOrgId },
      select: { state: true, presentationId: true }
    });
  }
}
