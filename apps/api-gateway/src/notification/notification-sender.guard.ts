import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';

export const NOTIFICATION_KEY_HEADER = 'x-notification-key';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * The mediator calls this route without a user. When NOTIFICATION_SENDER_KEY is set, the caller must send the same
 * value. Without it every caller is accepted, so that a mediator that cannot send the header yet keeps working.
 */
@Injectable()
export class NotificationSenderGuard implements CanActivate {
  private readonly logger = new Logger('NotificationSenderGuard');

  constructor() {
    if (!process.env.NOTIFICATION_SENDER_KEY) {
      this.logger.warn('NOTIFICATION_SENDER_KEY is not set: POST /notification accepts any caller');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.NOTIFICATION_SENDER_KEY;
    if (!expected) {
      return true;
    }

    const received = context.switchToHttp().getRequest().headers[NOTIFICATION_KEY_HEADER];
    if ('string' !== typeof received || !timingSafeEqual(digest(received), digest(expected))) {
      throw new UnauthorizedException();
    }
    return true;
  }
}
