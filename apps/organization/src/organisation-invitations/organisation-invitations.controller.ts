import { Controller, HttpException, HttpStatus, Inject, Logger } from '@nestjs/common';
import { MessagePattern, Payload, RpcException } from '@nestjs/microservices';
import {
  CreateInvitationInput,
  OrganisationInvitationsService,
  PlatformInvitationQuery
} from './organisation-invitations.service';
import {
  INVITATION_MESSAGES,
  InvitationActor,
  InvitationErrorCode,
  ORGANISATION_INVITATION_STORE
} from './organisation-invitations.types';
import { PrismaOrganisationInvitationStore } from './organisation-invitations.repository';
import { ORGANISATION_INVITATION_COMMANDS } from './organisation-invitations.commands';

interface ActorPayload {
  userId: string;
}

/**
 * The gateway's exception filter takes the HTTP status from `statusCode` and passes `error` through,
 * so `error` carries the FLOW-ONB-02 code (e.g. INVITATION_E15_IDENTITY_NOT_CONFIRMED) for Studio.
 */
export function toRpc(error: unknown): RpcException {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string; message?: string };
    return new RpcException({ statusCode: error.getStatus(), message: body.message, error: body.code });
  }
  return new RpcException({ statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Something went wrong!' });
}

@Controller()
export class OrganisationInvitationsController {
  constructor(
    private readonly invitations: OrganisationInvitationsService,
    @Inject(ORGANISATION_INVITATION_STORE) private readonly store: PrismaOrganisationInvitationStore,
    private readonly logger: Logger
  ) {}

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.create })
  create(@Payload() payload: ActorPayload & { invitation: CreateInvitationInput }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.create(actor, payload.invitation));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.approve })
  approve(@Payload() payload: ActorPayload & { invitationId: string }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.approve(actor, payload.invitationId));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.reject })
  reject(@Payload() payload: ActorPayload & { invitationId: string; reason: string }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.reject(actor, payload.invitationId, payload.reason));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.requestInformation })
  requestInformation(@Payload() payload: ActorPayload & { invitationId: string; question: string }): Promise<unknown> {
    return this.run(payload, (actor) =>
      this.invitations.requestInformation(actor, payload.invitationId, payload.question)
    );
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.respondToInformationRequest })
  respondToInformationRequest(
    @Payload() payload: ActorPayload & { invitationId: string; answer: string }
  ): Promise<unknown> {
    return this.run(payload, (actor) =>
      this.invitations.respondToInformationRequest(actor, payload.invitationId, payload.answer)
    );
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.listForInvitee })
  listForInvitee(@Payload() payload: ActorPayload): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.listForInvitee(actor));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.readForInvitee })
  readForInvitee(@Payload() payload: ActorPayload & { invitationId: string }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.readForInvitee(actor, payload.invitationId));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.respond })
  respond(
    @Payload() payload: ActorPayload & { invitationId: string; decision: 'ACCEPT' | 'DECLINE' }
  ): Promise<unknown> {
    return this.run(payload, (actor) =>
      'ACCEPT' === payload.decision
        ? this.invitations.accept(actor, payload.invitationId)
        : 'DECLINE' === payload.decision
          ? this.invitations.decline(actor, payload.invitationId)
          : Promise.reject(
              new HttpException(
                {
                  code: InvitationErrorCode.INVALID_REQUEST,
                  message: INVITATION_MESSAGES[InvitationErrorCode.INVALID_REQUEST]
                },
                HttpStatus.BAD_REQUEST
              )
            )
    );
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.listForPlatform })
  listForPlatform(@Payload() payload: ActorPayload & { query?: PlatformInvitationQuery }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.listForPlatform(actor, payload.query ?? {}));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.rootStatus })
  rootStatus(@Payload() payload: ActorPayload): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.rootStatus(actor));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.resend })
  resend(@Payload() payload: ActorPayload & { invitationId: string }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.resend(actor, payload.invitationId));
  }

  @MessagePattern({ cmd: ORGANISATION_INVITATION_COMMANDS.revoke })
  revoke(@Payload() payload: ActorPayload & { invitationId: string; reason?: string }): Promise<unknown> {
    return this.run(payload, (actor) => this.invitations.revoke(actor, payload.invitationId, payload.reason));
  }

  /** S3: the actor is read from the platform's own user record, never from the request. */
  private async run<T>(payload: ActorPayload, work: (actor: InvitationActor) => Promise<T>): Promise<T> {
    try {
      const actor = payload?.userId ? await this.store.loadActor(payload.userId) : null;
      if (!actor) {
        throw new HttpException(
          {
            code: InvitationErrorCode.E1_NOT_AUTHORISED,
            message: INVITATION_MESSAGES[InvitationErrorCode.E1_NOT_AUTHORISED]
          },
          HttpStatus.FORBIDDEN
        );
      }
      return await work(actor);
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.error(`Organisation invitation request failed: ${error?.name ?? 'unknown error'}`);
      }
      throw toRpc(error);
    }
  }
}
