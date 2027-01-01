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
import { Roles } from '../authz/decorators/roles.decorator';
import { User } from '../authz/decorators/user.decorator';
import { DesignationsEnabledGuard } from '../authz/guards/designations-enabled.guard';
import { OrgRolesGuard } from '../authz/guards/org-roles.guard';
import { UserAccessGuard } from '../authz/guards/user-access-guard';
import { ForbiddenErrorDto } from '../dtos/forbidden-error.dto';
import { UnauthorizedErrorDto } from '../dtos/unauthorized-error.dto';
import { DesignationsService } from './designations.service';
import { WithdrawAdoptionDto } from './dtos/designation.dto';

const uuid = new ParseUUIDPipe({ version: '4' });

/** What a designated authority adopts for each entity type (FLOW-ORG-03). */
@UseFilters(CustomExceptionFilter)
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Unauthorized', type: UnauthorizedErrorDto })
@ApiForbiddenResponse({ description: 'Forbidden', type: ForbiddenErrorDto })
@ApiTags('designations')
@UseGuards(DesignationsEnabledGuard)
@Controller('orgs/:orgId/foundational')
export class AdoptionsController {
  constructor(private readonly designations: DesignationsService) {}

  @Get('console')
  @ApiOperation({
    summary: 'Every entity type the organisation is designated for, and what is adopted for it (SCR-ADO-03)',
    description: 'Readable by any member. 404 while the organisation has no active designation.'
  })
  @Roles(OrgRoles.OWNER, OrgRoles.ADMIN, OrgRoles.ISSUER, OrgRoles.VERIFIER, OrgRoles.MEMBER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard)
  async console(@Param('orgId', uuid) orgId: string, @Res() res: Response): Promise<Response> {
    const data = await this.designations.adoptionConsole(orgId);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Adoptions fetched', data });
  }

  @Get('drafts/:entityType')
  @ApiOperation({
    summary: 'The proof request NDI offers for one entity type, as people will be asked it (SCR-ADO-01)',
    description: 'Readable by any member. 404 while NDI has offered none.'
  })
  @Roles(OrgRoles.OWNER, OrgRoles.ADMIN, OrgRoles.ISSUER, OrgRoles.VERIFIER, OrgRoles.MEMBER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard)
  async draft(
    @Param('orgId', uuid) orgId: string,
    @Param('entityType') entityType: string,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.adoptionDraft(orgId, entityType);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Proof request draft fetched', data });
  }

  @Post('adoptions/:entityType/withdraw')
  @ApiOperation({
    summary: 'Stop new verifications for one entity type (A2), or before changing what is asked (A1)',
    description:
      'OWNER, in their own session. Organisations already verified, and other entity types, are unaffected. prepareNextVersion asks NDI for the next draft.'
  })
  @Roles(OrgRoles.OWNER)
  @UseGuards(AuthGuard('jwt'), OrgRolesGuard, UserAccessGuard)
  async withdraw(
    @User() reqUser: user,
    @Param('orgId', uuid) orgId: string,
    @Param('entityType') entityType: string,
    @Body() body: WithdrawAdoptionDto,
    @Res() res: Response
  ): Promise<Response> {
    const data = await this.designations.withdrawAdoption(reqUser.id, orgId, entityType, body);
    return res.status(HttpStatus.OK).json({ statusCode: HttpStatus.OK, message: 'Adoption withdrawn', data });
  }
}
