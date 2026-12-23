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
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested
} from 'class-validator';
import { DesignationScopeItemDto, strictNumber } from '../../organisation-invitations/dtos/organisation-invitation.dto';

const DESIGNATION_STATUSES = ['PENDING', 'ACTIVE', 'WITHDRAWN'] as const;
const DESIGNATION_KINDS = ['NEW_ORGANISATION', 'EXISTING_ORGANISATION'] as const;

/** FLOW-ORG-02 A1: a Kind E proposal, for an authority whose organisation is already on the platform. */
export class ProposeDesignationDto {
  @ApiProperty({ description: 'The existing organisation to designate' })
  @IsUUID('4')
  orgId: string;

  @ApiProperty({
    example: 'registrar@moice.gov.bt',
    description:
      'The authority official, agreed with the authority by meeting or email, who will be sent an OWNER invitation on approval (D24)'
  })
  @IsEmail({}, { message: 'Please provide a valid email' })
  @MaxLength(500)
  officialEmail: string;

  @ApiProperty({
    example: 'Karma Wangmo',
    description: 'The name of the authority official, agreed with the authority with the email (UX-EW-02 SCR-DSG-01)'
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  officialName: string;

  @ApiProperty({ description: 'The statutory or executive basis relied on, with a reference' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  legalBasis: string;

  @ApiProperty({
    description:
      'The (entity type, credential type) pairs the designation covers; at most 10 distinct credential types',
    type: [DesignationScopeItemDto]
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => DesignationScopeItemDto)
  scope: DesignationScopeItemDto[];
}

/** E12 and A3 both need the person's own words. */
export class DesignationReasonDto {
  @ApiProperty({ description: 'Required' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}

export class ListDesignationsQueryDto {
  @ApiPropertyOptional({ enum: DESIGNATION_STATUSES })
  @IsOptional()
  @IsIn(DESIGNATION_STATUSES)
  status?: (typeof DESIGNATION_STATUSES)[number];

  @ApiPropertyOptional({ enum: DESIGNATION_KINDS })
  @IsOptional()
  @IsIn(DESIGNATION_KINDS)
  kind?: (typeof DESIGNATION_KINDS)[number];

  @ApiPropertyOptional({ description: 'Only designations of this organisation' })
  @IsOptional()
  @IsUUID('4')
  orgId?: string;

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

export class DeclineDesignationDto {
  @ApiProperty({ description: "The officer's reason, recorded on the designation and sent to NDI" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}
