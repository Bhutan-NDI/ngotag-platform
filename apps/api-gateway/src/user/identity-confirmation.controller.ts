import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseFilters,
  UseGuards
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse
} from '@nestjs/swagger';
import { Response } from 'express';
import { user } from '@prisma/client';
import { NATSClient } from '@credebl/common/NATSClient';
import { CustomExceptionFilter } from 'apps/api-gateway/common/exception-handler';
import { User } from '../authz/decorators/user.decorator';
import { UserAccessGuard } from '../authz/guards/user-access-guard';
import { ForbiddenErrorDto } from '../dtos/forbidden-error.dto';
import { UnauthorizedErrorDto } from '../dtos/unauthorized-error.dto';
import { CompleteIdentityConfirmationDto } from './dto/complete-identity-confirmation.dto';
import { DesignationsEnabledGuard } from '../authz/guards/designations-enabled.guard';

const uuid = new ParseUUIDPipe({ version: '4' });

/** The sign-in session from the access token (`sid`); a request is tied to the session that started it. */
const sessionOf = (reqUser: user): string | undefined => {
  const sid = (reqUser as unknown as { sid?: unknown })?.sid;
  return 'string' === typeof sid ? sid : undefined;
};

/**
 * "Confirm your identity" through the NDI Hosted Verification page (ADR-001 items 10-11; FLOW-ONB-02 0.9 §7.2;
 * UX-EW-01 SCR-ONB-06): start, then open hostedPageUrl; when the page returns to Studio with a
 * response_code, complete it. Status and cancel as below. The user service checks everything; the gateway
 * only passes the signed-in account and session.
 *
 * Errors carry a stable code in `error`: IDENTITY_SERVICE_UNAVAILABLE (503), IDENTITY_ALREADY_CONFIRMED (409),
 * IDENTITY_NOT_FOR_ROLE_ACCOUNT (403), IDENTITY_TOO_MANY_REQUESTS (429), IDENTITY_SESSION_REQUIRED (401),
 * IDENTITY_CONFIRMATION_NOT_FOUND (404).
 */
@UseFilters(CustomExceptionFilter)
@UseGuards(DesignationsEnabledGuard, AuthGuard('jwt'), UserAccessGuard)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized', type: UnauthorizedErrorDto })
@ApiForbiddenResponse({ description: 'Forbidden', type: ForbiddenErrorDto })
@ApiTags('users')
@Controller('users/identity-confirmation')
export class IdentityConfirmationController {
  constructor(
    @Inject('NATS_CLIENT') private readonly serviceProxy: ClientProxy,
    private readonly natsClient: NATSClient
  ) {}

  @Post()
  @ApiOperation({
    summary: 'Confirm your identity: start',
    description:
      'Creates the proof request as Bhutan NDI Studio and returns `hostedPageUrl`, the NDI Hosted Verification ' +
      'page. It returns to Studio with a `response_code`. Lasts 5 minutes (`expiresAt`); starting again cancels ' +
      'the previous request. Not for an account that is already confirmed, or for the NDI root account.'
  })
  @ApiResponse({ status: HttpStatus.CREATED })
  async start(@User() reqUser: user, @Res() res: Response): Promise<Response> {
    const data = await this.natsClient.sendNatsMessage(this.serviceProxy, 'identity-confirmation-start', {
      userId: reqUser.id,
      sessionId: sessionOf(reqUser)
    });
    return res.status(HttpStatus.CREATED).json({ statusCode: HttpStatus.CREATED, message: 'Request started', data });
  }

  @Post('/complete')
  @ApiOperation({
    summary: 'Confirm your identity: complete',
    description:
      'Send the `response_code` from the return URL, in the session that started the request. `status`: ' +
      'CONFIRMED (with `verifiedName`), FAILED ("Not accepted"), NOT_CITIZENSHIP_ID, ALREADY_USED, DECLINED, ' +
      'TIMED_OUT or CANCELLED; WAITING if the person came back before answering; CHECKING if the answer is ' +
      'still being checked (call again). Idempotent. Never says which check failed.'
  })
  async complete(
    @User() reqUser: user,
    @Body() body: CompleteIdentityConfirmationDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.natsClient.sendNatsMessage(this.serviceProxy, 'identity-confirmation-complete', {
      userId: reqUser.id,
      sessionId: sessionOf(reqUser),
      responseCode: body.responseCode
    });
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Request completed', data });
  }

  @Get('/status')
  @ApiOperation({
    summary: 'Confirm your identity: status',
    description:
      '`identityConfirmed` (with `verifiedName`), and `latest`: the latest request started in this session. ' +
      'Use it when the return URL carries an `error`, which is only a hint (HVP-DL DL-019).'
  })
  async status(@User() reqUser: user, @Res() res: Response): Promise<Response> {
    const data = await this.natsClient.sendNatsMessage(this.serviceProxy, 'identity-confirmation-status', {
      userId: reqUser.id,
      sessionId: sessionOf(reqUser)
    });
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Status fetched', data });
  }

  @Post('/:id/cancel')
  @ApiOperation({
    summary: 'Confirm your identity: cancel',
    description: 'Ends a request started in this session, so it can no longer confirm the account. Idempotent.'
  })
  async cancel(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.natsClient.sendNatsMessage(this.serviceProxy, 'identity-confirmation-cancel', {
      userId: reqUser.id,
      sessionId: sessionOf(reqUser),
      id
    });
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Request cancelled', data });
  }
}
