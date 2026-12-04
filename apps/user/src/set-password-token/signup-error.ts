import { HttpException, HttpStatus } from '@nestjs/common';
import { ResponseMessages } from '@credebl/common/response-messages';

export enum SignupErrorCode {
  ACCOUNT_EXISTS = 'ACCOUNT_EXISTS',
  EMAIL_ALREADY_VERIFIED = 'EMAIL_ALREADY_VERIFIED',
  VERIFICATION_LINK_INVALID = 'VERIFICATION_LINK_INVALID',
  SET_PASSWORD_LINK_INVALID = 'SET_PASSWORD_LINK_INVALID',
  SET_PASSWORD_LINK_EXPIRED = 'SET_PASSWORD_LINK_EXPIRED',
  RESEND_TOO_SOON = 'RESEND_TOO_SOON'
}

const REASON_PHRASES: Partial<Record<HttpStatus, string>> = {
  [HttpStatus.BAD_REQUEST]: 'Bad Request',
  [HttpStatus.UNAUTHORIZED]: 'Unauthorized',
  [HttpStatus.CONFLICT]: 'Conflict',
  [HttpStatus.GONE]: 'Gone',
  [HttpStatus.TOO_MANY_REQUESTS]: 'Too Many Requests'
};

// Same body as Nest's built-in exceptions plus `code`, which the gateway passes through so clients needn't match on wording.
export function signupError(status: HttpStatus, message: string, code: SignupErrorCode): HttpException {
  return new HttpException({ statusCode: status, message, error: REASON_PHRASES[status], code }, status);
}

export function setPasswordLinkInvalid(): HttpException {
  return signupError(
    HttpStatus.BAD_REQUEST,
    ResponseMessages.user.error.setPasswordLinkInvalid,
    SignupErrorCode.SET_PASSWORD_LINK_INVALID
  );
}
