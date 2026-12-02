import {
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

const uuid = new ParseUUIDPipe({ version: '4' });

/** The sign-in session from the access token (`sid`); a scan is tied to the session that started it. */
const sessionOf = (reqUser: user): string | undefined => {
  const sid = (reqUser as unknown as { sid?: unknown })?.sid;
  return 'string' === typeof sid ? sid : undefined;
};

/**
 * "Confirm your identity" (ADR-001 Decision 5; UX-EW-01 SCR-ONB-06). Start a scan, show the QR code or deep
 * link, then poll the status every few seconds until it is final. The user service checks everything; the
 * gateway only passes the signed-in account.
 *
 * Errors carry a stable code in `error`: IDENTITY_SERVICE_UNAVAILABLE (503, "Error — service unavailable"),
 * IDENTITY_ALREADY_CONFIRMED (409), IDENTITY_NOT_FOR_ROLE_ACCOUNT (403), IDENTITY_TOO_MANY_REQUESTS (429).
 */
@UseFilters(CustomExceptionFilter)
@UseGuards(AuthGuard('jwt'), UserAccessGuard)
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
    summary: 'Confirm your identity: start an NDI-wallet scan',
    description:
      'Returns `invitationUrl` for the QR code and `deepLinkUrl` for the same phone. The request lasts 5 minutes ' +
      '(`expiresAt`). Starting again cancels the previous scan. Only the sign-in session that started a scan can read ' +
      'it. Not for an account that is already confirmed, or for the NDI root account.'
  })
  @ApiResponse({ status: HttpStatus.CREATED })
  async start(@User() reqUser: user, @Res() res: Response): Promise<Response> {
    const data = await this.natsClient.sendNatsMessage(this.serviceProxy, 'identity-confirmation-start', {
      userId: reqUser.id,
      sessionId: sessionOf(reqUser)
    });
    return res.status(HttpStatus.CREATED).json({ statusCode: HttpStatus.CREATED, message: 'Scan started', data });
  }

  @Get('/:id')
  @ApiOperation({
    summary: 'Confirm your identity: read how a scan stands',
    description:
      '`status`: WAITING, CHECKING, CONFIRMED (with `verifiedName`), DECLINED, TIMED_OUT, ALREADY_USED, ' +
      'NOT_CITIZENSHIP_ID, FAILED or CANCELLED. Poll until it is no longer WAITING or CHECKING. ' +
      'Only the account that started the scan can read it.'
  })
  async status(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.natsClient.sendNatsMessage(this.serviceProxy, 'identity-confirmation-status', {
      userId: reqUser.id,
      sessionId: sessionOf(reqUser),
      id
    });
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Scan status fetched', data });
  }
}
