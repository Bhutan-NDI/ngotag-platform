import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** The single-use response_code the NDI Hosted Verification page returned to Studio. */
export class CompleteIdentityConfirmationDto {
  @ApiProperty({ description: 'The response_code from the return URL' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  responseCode: string;
}
