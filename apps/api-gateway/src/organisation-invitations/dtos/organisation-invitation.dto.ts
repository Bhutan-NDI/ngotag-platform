import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength
} from 'class-validator';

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

  @ApiPropertyOptional({ description: 'FOUNDATIONAL_ISSUER: the designation it brings on' })
  @IsOptional()
  @IsUUID()
  designationId?: string;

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
