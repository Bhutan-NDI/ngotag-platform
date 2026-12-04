import { Inject, Injectable } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { NATSClient } from '@credebl/common/NATSClient';
import { ORGANISATION_INVITATION_COMMANDS as CMD } from 'apps/organization/src/organisation-invitations/organisation-invitations.commands';
import {
  CreateOrganisationInvitationDto,
  ListPlatformOrganisationInvitationsQueryDto
} from './dtos/organisation-invitation.dto';

/** Forwards to the organisation service. Only the user's id is sent; it reads the rest itself (S3). */
@Injectable()
export class OrganisationInvitationsService {
  constructor(
    @Inject('NATS_CLIENT') private readonly proxy: ClientProxy,
    private readonly nats: NATSClient
  ) {}

  create(userId: string, invitation: CreateOrganisationInvitationDto): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.create, { userId, invitation });
  }

  approve(userId: string, invitationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.approve, { userId, invitationId });
  }

  reject(userId: string, invitationId: string, reason: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.reject, { userId, invitationId, reason });
  }

  requestInformation(userId: string, invitationId: string, question: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.requestInformation, { userId, invitationId, question });
  }

  respondToInformationRequest(userId: string, invitationId: string, answer: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.respondToInformationRequest, { userId, invitationId, answer });
  }

  listForInvitee(userId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.listForInvitee, { userId });
  }

  readForInvitee(userId: string, invitationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.readForInvitee, { userId, invitationId });
  }

  respond(userId: string, invitationId: string, decision: 'ACCEPT' | 'DECLINE'): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.respond, { userId, invitationId, decision });
  }

  listForPlatform(userId: string, query: ListPlatformOrganisationInvitationsQueryDto): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.listForPlatform, { userId, query });
  }

  rootStatus(userId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.rootStatus, { userId });
  }

  resend(userId: string, invitationId: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.resend, { userId, invitationId });
  }

  revoke(userId: string, invitationId: string, reason?: string): Promise<unknown> {
    return this.nats.sendNatsMessage(this.proxy, CMD.revoke, { userId, invitationId, reason });
  }
}
