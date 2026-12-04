import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

import { ApiProperty } from '@nestjs/swagger';
import { ResponseMessages } from '@credebl/common/response-messages';

/** Takes the old token, never an email address, so it can't be aimed at someone else's inbox. */
export class SetPasswordLinkDto {
  @ApiProperty({ description: 'The expired or used set-password token from the earlier link' })
  @IsNotEmpty({ message: ResponseMessages.user.error.setPasswordLinkInvalid })
  @IsString({ message: ResponseMessages.user.error.setPasswordLinkInvalid })
  @MaxLength(100, { message: ResponseMessages.user.error.setPasswordLinkInvalid })
  setPasswordToken: string;
}
