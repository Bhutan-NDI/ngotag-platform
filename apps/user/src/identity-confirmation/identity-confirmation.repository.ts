import { Injectable } from '@nestjs/common';
import { PrismaService } from '@credebl/prisma-service';
import { getNdiRootAccountId, NdiRootAccountNotSetError } from '@credebl/common/root-account';
import {
  ConfirmationAccount,
  ConfirmationRequest,
  ConfirmationStatus,
  IdentityConfirmationStore
} from './identity-confirmation.types';

const REQUEST_FIELDS = {
  id: true,
  userId: true,
  sessionId: true,
  createDateTime: true,
  threadId: true,
  status: true,
  expiresAt: true,
  proofRecordId: true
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

  async verifierPublicDid(verifierOrgId: string): Promise<string | null> {
    const agent = await this.prisma.org_agents.findFirst({ where: { orgId: verifierOrgId }, select: { orgDid: true } });
    return agent?.orgDid?.trim() || null;
  }

  async rootAccountId(): Promise<string | null> {
    try {
      return await getNdiRootAccountId(this.prisma);
    } catch (error) {
      if (error instanceof NdiRootAccountNotSetError) {
        return null;
      }
      throw error;
    }
  }

  async countStartedSince(userId: string, since: Date): Promise<number> {
    return this.prisma.identity_confirmation_requests.count({ where: { userId, createDateTime: { gte: since } } });
  }

  async create(request: {
    userId: string;
    sessionId: string;
    threadId: string;
    responseCodeHash: string;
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

  async findByResponseCode(responseCodeHash: string, userId: string): Promise<ConfirmationRequest | null> {
    return this.prisma.identity_confirmation_requests.findFirst({
      where: { responseCodeHash, userId },
      select: REQUEST_FIELDS
    }) as Promise<ConfirmationRequest | null>;
  }

  async findLatest(userId: string, sessionId: string): Promise<ConfirmationRequest | null> {
    return this.prisma.identity_confirmation_requests.findFirst({
      where: { userId, sessionId },
      orderBy: [{ createDateTime: 'desc' }, { id: 'desc' }],
      select: REQUEST_FIELDS
    }) as Promise<ConfirmationRequest | null>;
  }

  async markChecking(id: string, proofRecordId: string): Promise<void> {
    await this.prisma.identity_confirmation_requests.updateMany({
      where: { id, status: { in: [ConfirmationStatus.WAITING, ConfirmationStatus.CHECKING] } },
      data: { status: ConfirmationStatus.CHECKING, proofRecordId }
    });
  }
}
