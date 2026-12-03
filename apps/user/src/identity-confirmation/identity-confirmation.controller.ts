import { Controller, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { MessagePattern, Payload, RpcException } from '@nestjs/microservices';
import { IdentityConfirmationService } from './identity-confirmation.service';
import { ConfirmationStatusView, ConfirmationView, StartedConfirmation } from './identity-confirmation.types';

export const IDENTITY_CONFIRMATION_COMMANDS = {
  start: 'identity-confirmation-start',
  complete: 'identity-confirmation-complete',
  status: 'identity-confirmation-status',
  cancel: 'identity-confirmation-cancel'
} as const;

/**
 * The gateway's exception filter takes the HTTP status from `statusCode` and passes `error` through, so
 * `error` carries a stable code (e.g. IDENTITY_SERVICE_UNAVAILABLE) for the screen to choose its state.
 */
function toRpc(error: unknown): RpcException {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string; message?: string };
    return new RpcException({ statusCode: error.getStatus(), message: body.message, error: body.code });
  }
  return new RpcException({ statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Something went wrong!' });
}

@Controller()
export class IdentityConfirmationController {
  constructor(
    private readonly confirmations: IdentityConfirmationService,
    private readonly logger: Logger
  ) {}

  @MessagePattern({ cmd: IDENTITY_CONFIRMATION_COMMANDS.start })
  start(@Payload() payload: { userId: string; sessionId: string }): Promise<StartedConfirmation> {
    return this.run(() => this.confirmations.start(payload?.userId, payload?.sessionId));
  }

  @MessagePattern({ cmd: IDENTITY_CONFIRMATION_COMMANDS.complete })
  complete(@Payload() payload: { userId: string; sessionId: string; responseCode: string }): Promise<ConfirmationView> {
    return this.run(() => this.confirmations.complete(payload?.userId, payload?.sessionId, payload?.responseCode));
  }

  @MessagePattern({ cmd: IDENTITY_CONFIRMATION_COMMANDS.status })
  status(@Payload() payload: { userId: string; sessionId: string }): Promise<ConfirmationStatusView> {
    return this.run(() => this.confirmations.status(payload?.userId, payload?.sessionId));
  }

  @MessagePattern({ cmd: IDENTITY_CONFIRMATION_COMMANDS.cancel })
  cancel(@Payload() payload: { userId: string; sessionId: string; id: string }): Promise<ConfirmationView> {
    return this.run(() => this.confirmations.cancel(payload?.userId, payload?.sessionId, payload?.id));
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.error(`Confirm your identity request failed: ${error?.code ?? error?.name ?? 'unknown error'}`);
      }
      throw toRpc(error);
    }
  }
}
