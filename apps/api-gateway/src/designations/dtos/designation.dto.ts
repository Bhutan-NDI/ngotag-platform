import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class DeclineDesignationDto {
  @ApiProperty({ description: "The officer's reason, recorded on the designation and sent to NDI" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;
}
