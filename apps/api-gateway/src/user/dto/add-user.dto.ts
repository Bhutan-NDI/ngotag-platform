import { trim } from '@credebl/common/cast.helper';
import { ResponseMessages } from '@credebl/common/response-messages';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class AddUserDetailsDto {
  @ApiPropertyOptional({
    example: 'awqx@yopmail.com',
    description: 'Optional: the address comes from setPasswordToken. If sent, it must match.'
  })
  @IsOptional()
  @IsEmail({}, { message: 'Please provide a valid email' })
  @IsString({ message: 'Email should be a string' })
  @Transform(({ value }) => trim(value))
  email?: string;

  @ApiProperty({ example: 'Alen' })
  @IsNotEmpty({ message: 'First name is required' })
  @MinLength(2, { message: 'First name must be at least 2 characters' })
  @MaxLength(50, { message: 'First name must be at most 50 characters' })
  @IsString({ message: 'First name should be a string' })
  firstName: string;

  @ApiProperty({ example: 'Harvey' })
  @IsNotEmpty({ message: 'Last name is required' })
  @MinLength(2, { message: 'Last name must be at least 2 characters' })
  @MaxLength(50, { message: 'Last name must be at most 50 characters' })
  @IsString({ message: 'Last name should be a string' })
  lastName: string;

  @ApiProperty()
  @Transform(({ value }) => trim(value))
  @IsNotEmpty({ message: 'Password is required' })
  password: string;

  @ApiProperty({ example: false })
  @IsOptional()
  @IsBoolean({ message: 'isPasskey should be boolean' })
  isPasskey?: boolean;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean({ message: 'isHolder should be boolean' })
  isHolder?: boolean;

  @ApiPropertyOptional({ example: true, default: true, description: 'Indicates if the password is encrypted' })
  @IsOptional()
  @IsBoolean({ message: 'isPasswordEncrypted should be boolean. Default is true' })
  isPasswordEncrypted?: boolean = true;

  @ApiProperty({
    description:
      'Set-password token: returned by GET /auth/verify, or carried by the set-password link emailed to invited users. Single-use, valid for 30 minutes.'
  })
  @IsNotEmpty({ message: ResponseMessages.user.error.setPasswordLinkInvalid })
  @IsString({ message: ResponseMessages.user.error.setPasswordLinkInvalid })
  @MaxLength(100, { message: ResponseMessages.user.error.setPasswordLinkInvalid })
  setPasswordToken: string;
}

export class AddPasskeyDetailsDto {
  @ApiProperty()
  @Transform(({ value }) => trim(value))
  @IsNotEmpty({ message: 'Password is required' })
  password: string;
}
export class AddUserDetailsUsernameBasedDto {
  @ApiProperty({ example: '098f6bcd4621d373cade4e832627b4f6' })
  @IsNotEmpty({ message: 'Username is required' })
  @IsString({ message: 'Username should be a string' })
  @Transform(({ value }) => trim(value))
  username: string;

  @ApiProperty({ example: 'Alen' })
  @IsNotEmpty({ message: 'First name is required' })
  @MinLength(2, { message: 'First name must be at least 2 characters' })
  @MaxLength(50, { message: 'First name must be at most 50 characters' })
  @IsString({ message: 'First name should be a string' })
  firstName: string;

  @ApiProperty({ example: 'Harvey' })
  @IsNotEmpty({ message: 'Last name is required' })
  @MinLength(2, { message: 'Last name must be at least 2 characters' })
  @MaxLength(50, { message: 'Last name must be at most 50 characters' })
  @IsString({ message: 'Last name should be a string' })
  lastName: string;

  @ApiProperty()
  @Transform(({ value }) => trim(value))
  @IsNotEmpty({ message: 'Password is required' })
  password: string;

  @ApiProperty({ example: 'false' })
  @IsOptional()
  @IsBoolean({ message: 'isPasskey should be boolean' })
  isPasskey?: boolean;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean({ message: 'isHolder should be boolean' })
  isHolder?: boolean;

  @ApiProperty({ example: 'xxxx-xxxx-xxxx' })
  @IsString({ message: 'clientId should be string' })
  clientId: string;

  @ApiProperty({ example: 'xxxx-xxxxx-xxxxx' })
  @IsString({ message: 'clientSecret should be string' })
  clientSecret: string;
}
