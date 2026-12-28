import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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
import { OrgRoles } from 'libs/org-roles/enums';
import { CustomExceptionFilter } from 'apps/api-gateway/common/exception-handler';
import { User } from '../authz/decorators/user.decorator';
import { Roles } from '../authz/decorators/roles.decorator';
import { OrgRolesGuard } from '../authz/guards/org-roles.guard';
import { UserAccessGuard } from '../authz/guards/user-access-guard';
import { ForbiddenErrorDto } from '../dtos/forbidden-error.dto';
import { UnauthorizedErrorDto } from '../dtos/unauthorized-error.dto';
import {
  InformationRequestDto,
  InformationResponseDto
} from '../organisation-invitations/dtos/organisation-invitation.dto';
import { DesignationsService } from './designations.service';
import {
  DeclineDesignationDto,
  DesignationReasonDto,
  ListDesignationsQueryDto,
  OfferProofRequestDraftDto,
  ProposeDesignationDto
} from './dtos/designation.dto';
import { DesignationsEnabledGuard } from '../authz/guards/designations-enabled.guard';

const uuid = new ParseUUIDPipe({ version: '4' });

/**
 * Foundational-issuer designations, as Platform Admins propose and decide them — FLOW-ORG-02 A1, A3 and E12, for an
 * authority whose organisation is already on the platform (Kind E). A Kind N designation is proposed and decided on
 * its Kind O invitation (`/platform/organisation-invitations`), and these endpoints refuse to decide one.
 *
 * Only the session is checked here. Every authority rule (Platform Admin, root account, second approver, identity
 * confirmed, proposer) is enforced by the organisation service, against the platform's own records, so there is one
 * place that decides. Errors carry the register's code in `error` (e.g. SELF_APPROVAL).
 */
@UseFilters(CustomExceptionFilter)
@UseGuards(DesignationsEnabledGuard, AuthGuard('jwt'))
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized', type: UnauthorizedErrorDto })
@ApiForbiddenResponse({ description: 'Forbidden', type: ForbiddenErrorDto })
@ApiTags('designations')
@Controller()
export class PlatformDesignationsController {
  constructor(private readonly designations: DesignationsService) {}

  @Post('/platform/designations')
  @ApiOperation({
    summary: 'Propose a foundational-issuer designation for an existing organisation (Kind E)',
    description: 'Platform Admin, identity confirmed. Names the authority official, who becomes its owner on approval.'
  })
  @ApiResponse({ status: HttpStatus.CREATED })
  async propose(@User() reqUser: user, @Body() body: ProposeDesignationDto, @Res() res: Response): Promise<Response> {
    const data = await this.designations.propose(reqUser.id, body);
    return res
      .status(HttpStatus.CREATED)
      .json({ statusCode: HttpStatus.CREATED, message: 'Designation proposed', data });
  }

  @Get('/platform/designations')
  @ApiOperation({ summary: 'List designations, newest first (Platform Admins)' })
  async list(@User() reqUser: user, @Query() query: ListDesignationsQueryDto, @Res() res: Response): Promise<Response> {
    const data = await this.designations.listForPlatform(reqUser.id, query);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designations fetched', data });
  }

  @Get('/platform/designations/:id')
  @ApiOperation({ summary: 'Read one designation (Platform Admins)' })
  async read(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.designations.readForPlatform(reqUser.id, id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation fetched', data });
  }

  @Post('/platform/designations/:id/proof-request-drafts')
  @ApiOperation({
    summary: 'Offer the authority a proof request to adopt for one entity type (FLOW-ORG-03 step 3)',
    description: 'Platform Admin, identity confirmed. Supersedes the draft already offered for that entity type.'
  })
  @ApiResponse({ status: HttpStatus.CREATED })
  async offerDraft(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: OfferProofRequestDraftDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.offerDraft(reqUser.id, id, body);
    return res
      .status(HttpStatus.CREATED)
      .json({ statusCode: HttpStatus.CREATED, message: 'Proof request draft offered', data });
  }

  @Post('/platform/designations/:id/approve')
  @ApiOperation({
    summary:
      'Approve a Kind E proposal as the second Platform Admin (S2), sending the official the OWNER invitation (A1a)'
  })
  async approve(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.designations.approve(reqUser.id, id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation approved', data });
  }

  @Post('/platform/designations/:id/handover-invitation/resend')
  @ApiOperation({ summary: 'Send the handover email to the official again, while its invitation is pending (A1a)' })
  async resendHandover(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.designations.resendHandover(reqUser.id, id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Handover email sent again', data });
  }

  @Post('/platform/designations/:id/refuse')
  @ApiOperation({ summary: 'Refuse a Kind E proposal as the second Platform Admin, with a reason (E12)' })
  async refuse(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: DesignationReasonDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.refuse(reqUser.id, id, body.reason);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation refused', data });
  }

  @Post('/platform/designations/:id/information-request')
  @ApiOperation({ summary: 'Ask the proposer for more information before deciding (A1)' })
  async requestInformation(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: InformationRequestDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.requestInformation(reqUser.id, id, body.question);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Question sent', data });
  }

  @Post('/platform/designations/:id/information-response')
  @ApiOperation({ summary: 'Reply to the question about a proposal (the proposer only)' })
  async respondToInformationRequest(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: InformationResponseDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.respondToInformationRequest(reqUser.id, id, body.answer);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Reply sent', data });
  }

  @Post('/platform/designations/:id/activate')
  @ApiOperation({
    summary: 'Submit a designation for activation, or submit it again (FLOW-ORG-02 steps 3 to 5)',
    description:
      'Platform Admin, identity confirmed. data.outcome is ACTIVATED, ALREADY_ACTIVE, REFUSED, RETRY or UNDO_PENDING; a refusal by the checks carries the report of each one.'
  })
  async activate(@User() reqUser: user, @Param('id', uuid) id: string, @Res() res: Response): Promise<Response> {
    const data = await this.designations.activate(reqUser.id, id);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Activation submitted', data });
  }

  @Post('/platform/designations/:id/withdraw')
  @ApiOperation({ summary: 'Withdraw a designation that has not activated, with a reason (A3)' })
  async withdraw(
    @User() reqUser: user,
    @Param('id', uuid) id: string,
    @Body() body: DesignationReasonDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.withdraw(reqUser.id, id, body.reason);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation withdrawn', data });
  }
}

/** The authority's side of a designation; errors carry the register's code in `error`, e.g. IDENTITY_NOT_CONFIRMED. */
@UseFilters(CustomExceptionFilter)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized', type: UnauthorizedErrorDto })
@ApiForbiddenResponse({ description: 'Forbidden', type: ForbiddenErrorDto })
@ApiTags('designations')
@UseGuards(DesignationsEnabledGuard)
@Controller('orgs/:orgId/designations')
export class DesignationsController {
  constructor(private readonly designations: DesignationsService) {}

  @Get()
  @ApiOperation({ summary: "The organisation's foundational-issuer designations, newest first" })
  @Roles(OrgRoles.OWNER, OrgRoles.ADMIN, OrgRoles.ISSUER, OrgRoles.VERIFIER, OrgRoles.MEMBER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard)
  async list(@User() reqUser: user, @Param('orgId', uuid) orgId: string, @Res() res: Response): Promise<Response> {
    const data = await this.designations.list(reqUser.id, orgId);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designations fetched', data });
  }

  @Get(':designationId')
  @ApiOperation({
    summary: 'What is being proposed (SCR-DSG-03)',
    description:
      'Readable by any member. viewerIsOwner and viewerIdentityConfirmed say whether the viewer can decide, or must first confirm their identity.'
  })
  @Roles(OrgRoles.OWNER, OrgRoles.ADMIN, OrgRoles.ISSUER, OrgRoles.VERIFIER, OrgRoles.MEMBER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard)
  async read(
    @User() reqUser: user,
    @Param('orgId', uuid) orgId: string,
    @Param('designationId', uuid) designationId: string,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.read(reqUser.id, orgId, designationId);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation fetched', data });
  }

  @Post(':designationId/accept')
  @ApiOperation({
    summary: "Accept the designation and grant NDI's service account VERIFIER",
    description:
      "OWNER, identity confirmed, in their own session: an organisation's client token is refused. Kind N, already accepted by its invitation, only grants NDI's access."
  })
  @Roles(OrgRoles.OWNER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard, UserAccessGuard)
  async accept(
    @User() reqUser: user,
    @Param('orgId', uuid) orgId: string,
    @Param('designationId', uuid) designationId: string,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.accept(reqUser.id, orgId, designationId);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation accepted', data });
  }

  @Post(':designationId/decline')
  @ApiOperation({
    summary: 'Decline the designation, with a reason',
    description: 'OWNER, identity confirmed, in their own session. It ends WITHDRAWN and NDI is told.'
  })
  @Roles(OrgRoles.OWNER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard, UserAccessGuard)
  async decline(
    @User() reqUser: user,
    @Param('orgId', uuid) orgId: string,
    @Param('designationId', uuid) designationId: string,
    @Body() body: DeclineDesignationDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.decline(reqUser.id, orgId, designationId, body.reason);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Designation declined', data });
  }

  @Post(':designationId/remove-ndi-access')
  @ApiOperation({
    summary: "Take NDI's service account out of the organisation",
    description:
      "OWNER, in their own session, while the designation is ACTIVE. NDI can no longer send proof requests in the organisation's name; the designation and what was adopted are unchanged. It covers every designation of the organisation."
  })
  @Roles(OrgRoles.OWNER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard, UserAccessGuard)
  async removeNdiAccess(
    @User() reqUser: user,
    @Param('orgId', uuid) orgId: string,
    @Param('designationId', uuid) designationId: string,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.removeNdiAccess(reqUser.id, orgId, designationId);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: "NDI's access removed", data });
  }

  @Post(':designationId/restore-ndi-access')
  @ApiOperation({
    summary: "Let NDI's service account back into the organisation",
    description:
      'OWNER, in their own session and with a confirmed identity, while the designation is ACTIVE. NDI can send the adopted proof requests again; nothing is adopted again. It covers every designation of the organisation. After NDI_ACCESS_NOT_ACCEPTED, call it again to finish.'
  })
  @Roles(OrgRoles.OWNER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard, UserAccessGuard)
  async restoreNdiAccess(
    @User() reqUser: user,
    @Param('orgId', uuid) orgId: string,
    @Param('designationId', uuid) designationId: string,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.restoreNdiAccess(reqUser.id, orgId, designationId);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: "NDI's access restored", data });
  }
}
