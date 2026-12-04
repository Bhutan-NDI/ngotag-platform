import { HttpException, HttpStatus } from '@nestjs/common';
import { ResponseMessages } from '@credebl/common/response-messages';

export enum SignupErrorCode {
  ACCOUNT_EXISTS = 'ACCOUNT_EXISTS',
  VERIFICATION_LINK_INVALID = 'VERIFICATION_LINK_INVALID',
  VERIFICATION_LINK_USED = 'VERIFICATION_LINK_USED',
  SET_PASSWORD_LINK_INVALID = 'SET_PASSWORD_LINK_INVALID',
  SET_PASSWORD_LINK_EXPIRED = 'SET_PASSWORD_LINK_EXPIRED',
  SIGN_UP_DISABLED = 'SIGN_UP_DISABLED'
}

const REASON_PHRASES: Partial<Record<HttpStatus, string>> = {
  [HttpStatus.BAD_REQUEST]: 'Bad Request',
  [HttpStatus.UNAUTHORIZED]: 'Unauthorized',
  [HttpStatus.FORBIDDEN]: 'Forbidden',
  [HttpStatus.CONFLICT]: 'Conflict',
  [HttpStatus.GONE]: 'Gone'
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
