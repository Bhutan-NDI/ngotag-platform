import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseFilters,
  UseGuards
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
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
import { CustomExceptionFilter } from 'apps/api-gateway/common/exception-handler';
import { User } from '../authz/decorators/user.decorator';
import { ForbiddenErrorDto } from '../dtos/forbidden-error.dto';
import { UnauthorizedErrorDto } from '../dtos/unauthorized-error.dto';
import { OrganisationInvitationsService } from './organisation-invitations.service';
import {
  CreateOrganisationInvitationDto,
  InformationRequestDto,
  InformationResponseDto,
  RejectOrganisationInvitationDto,
  RespondToOrganisationInvitationDto
} from './dtos/organisation-invitation.dto';

const uuid = new ParseUUIDPipe({ version: '4' });

/**
 * Kind O (agency official) and Kind A (platform administrator) invitations — FLOW-ONB-02 §7.2.
 *
 * Only the session is checked here. Every authority rule (Platform Admin, root account, second
 * approver, identity confirmed, invited address) is enforced by the organisation service, against
 * the platform's own records, so there is one place that decides.
 *
 * Errors carry the FLOW-ONB-02 code in `error` (e.g. INVITATION_E15_IDENTITY_NOT_CONFIRMED).
 */
@UseFilters(CustomExceptionFilter)
@UseGuards(AuthGuard('jwt'))
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized', type: UnauthorizedErrorDto })
@ApiForbiddenResponse({ description: 'Forbidden', type: ForbiddenErrorDto })
@ApiTags('organisation-invitations')
@Controller()
export class OrganisationInvitationsController {
  constructor(private readonly invitations: OrganisationInvitationsService) {}

  @Post('/platform/organisation-invitations')
  @ApiOperation({
    summary: 'Invite an agency official or a platform administrator',
    description:
      'Platform Admin (identity confirmed), or the root account for Kind A under S9. Idempotent on (email, purpose).'
  })
  @ApiResponse({ status: HttpStatus.CREATED })
  async create(
    @User() reqUser: user,
    @Body() body: CreateOrganisationInvitationDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.invitations.create(reqUser.id, body);
    return res
      .status(HttpStatus.CREATED)
      .json({ statusCode: HttpStatus.CREATED, message: 'Invitation recorded', data });
  }

  @Post('/platform/organisation-invitations/:id/approve')
  @ApiOperation({ summary: 'Approve an invitation as the second Platform Admin' })
  async approve(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.invitations.approve(reqUser.id, id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Invitation approved', data });
  }

  @Post('/platform/organisation-invitations/:id/reject')
  @ApiOperation({ summary: 'Refuse an invitation as the second Platform Admin, with a reason' })
  async reject(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: RejectOrganisationInvitationDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.invitations.reject(reqUser.id, id, body.reason);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Invitation refused', data });
  }

  @Post('/platform/organisation-invitations/:id/information-request')
  @ApiOperation({ summary: 'Ask the inviter for more information before deciding' })
  async requestInformation(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: InformationRequestDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.invitations.requestInformation(reqUser.id, id, body.question);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Question sent', data });
  }

  @Post('/platform/organisation-invitations/:id/information-response')
  @ApiOperation({ summary: "Reply to the second approver's question (the inviter only)" })
  async respondToInformationRequest(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: InformationResponseDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.invitations.respondToInformationRequest(reqUser.id, id, body.answer);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Reply sent', data });
  }

  @Get('/users/organisation-invitations')
  @ApiOperation({ summary: "List invitations sent to the signed-in user's verified email" })
  async listForInvitee(@User() reqUser: user, @Res() res: Response): Promise<Response> {
    const data = await this.invitations.listForInvitee(reqUser.id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Invitations fetched', data });
  }

  @Get('/users/organisation-invitations/:id')
  @ApiOperation({ summary: 'Read an invitation (only the invited address, verified)' })
  async readForInvitee(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.invitations.readForInvitee(reqUser.id, id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Invitation fetched', data });
  }

  @Post('/users/organisation-invitations/:id')
  @ApiOperation({ summary: 'Accept or decline an invitation (only the invited address, verified)' })
  async respond(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: RespondToOrganisationInvitationDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.invitations.respond(reqUser.id, id, body.decision);
    return res.status(HttpStatus.OK).json({
      statusCode: HttpStatus.OK,
      message: 'ACCEPT' === body.decision ? 'Invitation accepted' : 'Invitation declined',
      data
    });
  }
}
