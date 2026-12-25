import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';

export const isDesignationsEnabled = (): boolean =>
  'true' === `${process.env.DESIGNATIONS_ENABLED}`.trim().toLowerCase();

/** Answers 404 unless DESIGNATIONS_ENABLED is 'true'. List it before the authentication guard. */
@Injectable()
export class DesignationsEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!isDesignationsEnabled()) {
      throw new NotFoundException();
    }
    return true;
  }
}
