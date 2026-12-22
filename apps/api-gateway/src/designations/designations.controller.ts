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
import { ApiBearerAuth, ApiForbiddenResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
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
import { DesignationsService } from './designations.service';
import { DeclineDesignationDto } from './dtos/designation.dto';

const uuid = new ParseUUIDPipe({ version: '4' });

/** The authority's side of a designation; errors carry the register's code in `error`, e.g. IDENTITY_NOT_CONFIRMED. */
@UseFilters(CustomExceptionFilter)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized', type: UnauthorizedErrorDto })
@ApiForbiddenResponse({ description: 'Forbidden', type: ForbiddenErrorDto })
@ApiTags('designations')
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
}
