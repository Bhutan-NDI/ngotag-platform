import { Controller, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { MessagePattern, Payload, RpcException } from '@nestjs/microservices';
import { DesignationDecisionsService } from './designation-decisions.service';
import { DESIGNATION_COMMANDS } from './designations.commands';

interface OrganisationPayload {
  userId: string;
  orgId: string;
}

/** `error` carries the register's code (e.g. IDENTITY_NOT_CONFIRMED) for Studio, as the invitation routes do. */
function toRpc(error: unknown): RpcException {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string; message?: string };
    return new RpcException({ statusCode: error.getStatus(), message: body.message, error: body.code });
  }
  return new RpcException({ statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Something went wrong!' });
}

@Controller()
export class DesignationsController {
  constructor(
    private readonly decisions: DesignationDecisionsService,
    private readonly logger: Logger
  ) {}

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.listForOrganisation })
  list(@Payload() payload: OrganisationPayload): Promise<unknown> {
    return this.run(() => this.decisions.list(payload.userId, payload.orgId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.readForOrganisation })
  read(@Payload() payload: OrganisationPayload & { designationId: string }): Promise<unknown> {
    return this.run(() => this.decisions.read(payload.userId, payload.orgId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.accept })
  accept(@Payload() payload: OrganisationPayload & { designationId: string }): Promise<unknown> {
    return this.run(() => this.decisions.accept(payload.userId, payload.orgId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.decline })
  decline(@Payload() payload: OrganisationPayload & { designationId: string; reason: string }): Promise<unknown> {
    return this.run(() => this.decisions.decline(payload.userId, payload.orgId, payload.designationId, payload.reason));
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.error(`Designation request failed: ${(error as Error)?.name ?? 'unknown error'}`);
      }
      throw toRpc(error);
    }
  }
}
