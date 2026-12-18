import { Controller, HttpException, Logger } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { toRpc } from '../organisation-invitations/organisation-invitations.controller';
import { DESIGNATION_COMMANDS } from './designations.commands';
import { DesignationError, DesignationErrorCode, DesignationFilter } from './designations.types';
import { KindEProposal, PlatformDesignations } from './platform-designations';

interface ActorPayload {
  userId: string;
}

interface DesignationPayload extends ActorPayload {
  designationId: string;
}

/**
 * The Platform Admins' designation endpoints (FLOW-ORG-02 A1, A3, E12), over NATS from the API gateway. Only the
 * user's id arrives; the register reads their roles, root flag and identity anchor from the platform's own records
 * (S2, S3). Errors carry the register's code in `error`, as the invitation endpoints carry theirs.
 */
@Controller()
export class DesignationsController {
  constructor(
    private readonly designations: PlatformDesignations,
    private readonly logger: Logger
  ) {}

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.propose })
  propose(@Payload() payload: ActorPayload & { proposal: KindEProposal }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.propose(userId, payload.proposal));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.approve })
  approve(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.approve(userId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.refuse })
  refuse(@Payload() payload: DesignationPayload & { reason: string }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.refuse(userId, payload.designationId, payload.reason));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.requestInformation })
  requestInformation(@Payload() payload: DesignationPayload & { question: string }): Promise<unknown> {
    return this.run(payload, (userId) =>
      this.designations.requestInformation(userId, payload.designationId, payload.question)
    );
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.respondToInformationRequest })
  respondToInformationRequest(@Payload() payload: DesignationPayload & { answer: string }): Promise<unknown> {
    return this.run(payload, (userId) =>
      this.designations.respondToInformationRequest(userId, payload.designationId, payload.answer)
    );
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.withdraw })
  withdraw(@Payload() payload: DesignationPayload & { reason: string }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.withdraw(userId, payload.designationId, payload.reason));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.resendHandover })
  resendHandover(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.resendHandover(userId, payload.designationId));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.list })
  list(@Payload() payload: ActorPayload & { query?: DesignationFilter }): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.list(userId, payload.query ?? {}));
  }

  @MessagePattern({ cmd: DESIGNATION_COMMANDS.read })
  read(@Payload() payload: DesignationPayload): Promise<unknown> {
    return this.run(payload, (userId) => this.designations.read(userId, payload.designationId));
  }

  private async run<T>(payload: ActorPayload, work: (userId: string) => Promise<T>): Promise<T> {
    try {
      const userId = 'string' === typeof payload?.userId ? payload.userId : '';
      if (!userId) {
        throw new DesignationError(DesignationErrorCode.NOT_A_PLATFORM_ADMIN, 'Only a Platform Admin can do this.');
      }
      return await work(userId);
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.error(`Designation request failed: ${(error as Error)?.name ?? 'unknown error'}`);
      }
      throw toRpc(error);
    }
  }
}
