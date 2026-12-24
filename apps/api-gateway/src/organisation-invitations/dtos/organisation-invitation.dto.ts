import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested
} from 'class-validator';

/** A query number: absent stays absent; anything else must be a whole number, or the request is refused. */
export const strictNumber = ({ value }: { value: unknown }): number | undefined =>
  undefined === value || null === value || '' === value ? undefined : Number(value);

const INVITATION_STATUSES = [
  'PENDING_APPROVAL',
  'PENDING',
  'ACCEPTED',
  'DECLINED',
  'REJECTED',
  'EXPIRED',
  'REVOKED',
  'VOID'
] as const;

/** One (entity type, credential type) pair of a designation's scope (EW-FLOW5-SD D6). */
export class DesignationScopeItemDto {
  @ApiProperty({ example: 'PRIVATE_LIMITED_COMPANY' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  entityType: string;

  @ApiProperty({ example: 'CompanyRegistration' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  credentialType: string;
}

/** Kind O (agency official) or Kind A (platform administrator) — FLOW-ONB-02 §1.1, step 1. */
export class CreateOrganisationInvitationDto {
  @ApiProperty({ enum: ['ORGANISATION', 'PLATFORM_ADMIN'] })
  @IsIn(['ORGANISATION', 'PLATFORM_ADMIN'])
  kind: 'ORGANISATION' | 'PLATFORM_ADMIN';

  @ApiProperty({ example: 'registrar@moice.gov.bt' })
  @IsEmail({}, { message: 'Please provide a valid email' })
  @MaxLength(500)
  email: string;

  @ApiPropertyOptional({ description: 'Kind O: the organisation legal name' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  orgName?: string;

  @ApiPropertyOptional({ description: 'Kind O: the organisation registration number' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  registrationNumber?: string;

  @ApiPropertyOptional({ enum: ['FOUNDATIONAL_ISSUER', 'BUSINESS_REGISTRATION'] })
  @IsOptional()
  @IsIn(['FOUNDATIONAL_ISSUER', 'ACCREDITATION', 'BUSINESS_REGISTRATION'])
  purpose?: 'FOUNDATIONAL_ISSUER' | 'ACCREDITATION' | 'BUSINESS_REGISTRATION';

  @ApiPropertyOptional({ description: 'Kind O: why the organisation is being brought on' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  purposeNote?: string;

  @ApiPropertyOptional({
    description:
      'FOUNDATIONAL_ISSUER, and required there: the (entity type, credential type) pairs the designation covers. ' +
      'The invitation creates the designation, so its scope is approved with it (EW-FLOW5-SD §3.1).',
    type: [DesignationScopeItemDto]
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => DesignationScopeItemDto)
  scope?: DesignationScopeItemDto[];

  @ApiPropertyOptional({
    description: 'FOUNDATIONAL_ISSUER, and required there: the statutory or executive basis relied on, with a reference'
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  legalBasis?: string;

  @ApiPropertyOptional({ description: 'Root-issued Kind A only: the custodians present (S9, S10)', type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  rootCustodians?: string[];

  @ApiPropertyOptional({ description: 'Root-issued Kind A only: the reason, if given' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  rootReason?: string;
}

export class RejectOrganisationInvitationDto {
  @ApiProperty({ description: 'Required (E16)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}

export class InformationRequestDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  question: string;
}

export class InformationResponseDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  answer: string;
}

/** Accept or decline. Carries no email: only the signed-in user's own record is compared (S3, AC-23). */
export class RespondToOrganisationInvitationDto {
  @ApiProperty({ enum: ['ACCEPT', 'DECLINE'] })
  @IsIn(['ACCEPT', 'DECLINE'])
  decision: 'ACCEPT' | 'DECLINE';
}

/** The Platform Admins' list: the approvals queue (PENDING_APPROVAL) and the pending list (PENDING). */
export class ListPlatformOrganisationInvitationsQueryDto {
  @ApiPropertyOptional({ enum: INVITATION_STATUSES })
  @IsOptional()
  @IsIn(INVITATION_STATUSES)
  status?: (typeof INVITATION_STATUSES)[number];

  @ApiPropertyOptional({ enum: ['ORGANISATION', 'PLATFORM_ADMIN'] })
  @IsOptional()
  @IsIn(['ORGANISATION', 'PLATFORM_ADMIN'])
  kind?: 'ORGANISATION' | 'PLATFORM_ADMIN';

  @ApiPropertyOptional({ default: 1, maximum: 10000 })
  @IsOptional()
  @Transform(strictNumber)
  @IsInt()
  @Min(1)
  @Max(10000)
  pageNumber?: number;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Transform(strictNumber)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class RevokeOrganisationInvitationDto {
  @ApiPropertyOptional({ description: 'Optional; shown to the inviter when someone else revokes it' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;
}
