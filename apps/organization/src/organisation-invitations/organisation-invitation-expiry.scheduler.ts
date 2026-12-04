import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { OrganisationInvitationsService } from './organisation-invitations.service';

export const EXPIRY_INTERVAL_NAME = 'organisation-invitation-expiry';
const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000;

export function expiryIntervalMs(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.ORGANISATION_INVITATION_EXPIRY_INTERVAL_MS);
  if (!Number.isFinite(configured) || 0 >= configured) {
    return DEFAULT_INTERVAL_MS;
  }
  return Math.max(MIN_INTERVAL_MS, Math.floor(configured));
}

/**
 * Runs the invitation expiry job (FLOW-ONB-02 E4, E10, AC-04) on a timer: overdue invitations are marked
 * EXPIRED and their inviters told, without waiting for someone to open the link. An expired invitation
 * also frees its address for a new one (Annex C.3's one-live-invitation index).
 *
 * Every replica of the organisation service runs it; that is safe because each invitation is expired by
 * a conditional update only one replica can win (see expireOverdue).
 *
 * ORGANISATION_INVITATION_EXPIRY_ENABLED=false turns it off. ORGANISATION_INVITATION_EXPIRY_INTERVAL_MS
 * sets how often it runs (default 15 minutes, at least 1 minute). The query is small and uses the
 * (status, expiresAt) and (status, approvalDeadline) indexes.
 */
@Injectable()
export class OrganisationInvitationExpiryScheduler implements OnModuleInit, OnModuleDestroy {
  private running = false;

  constructor(
    private readonly registry: SchedulerRegistry,
    private readonly invitations: OrganisationInvitationsService,
    private readonly logger: Logger
  ) {}

  onModuleInit(): void {
    if ('false' === process.env.ORGANISATION_INVITATION_EXPIRY_ENABLED?.trim().toLowerCase()) {
      this.logger.log('[invitation-expiry] disabled by ORGANISATION_INVITATION_EXPIRY_ENABLED');
      return;
    }
    const handle = setInterval(() => void this.tick(), expiryIntervalMs(process.env));
    handle.unref();
    this.registry.addInterval(EXPIRY_INTERVAL_NAME, handle);
  }

  onModuleDestroy(): void {
    try {
      this.registry.deleteInterval(EXPIRY_INTERVAL_NAME);
    } catch {
      // Never registered (the job was disabled).
    }
  }

  /** One run. Never throws, and a run still in progress makes the next one skip. */
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const expired = await this.invitations.expireOverdue(new Date());
      if (expired) {
        this.logger.log(`[invitation-expiry] ${expired} invitation(s) expired`);
      }
    } catch (error) {
      const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
      this.logger.error(`[invitation-expiry] run failed: ${String(code ?? name ?? 'unknown error')}`);
    } finally {
      this.running = false;
    }
  }
}
