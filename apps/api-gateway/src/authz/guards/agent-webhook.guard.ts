import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';

export const AGENT_WEBHOOK_KEY_HEADER = 'x-agent-webhook-key';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
const configuredKey = (): string | undefined => process.env.AGENT_WEBHOOK_KEY?.trim();

/** Checks the key the agents send with their events against AGENT_WEBHOOK_KEY. */
@Injectable()
export class AgentWebhookGuard implements CanActivate {
  private static hasWarned = false;

  constructor() {
    if (!configuredKey() && !AgentWebhookGuard.hasWarned) {
      AgentWebhookGuard.hasWarned = true;
      new Logger('AgentWebhookGuard').warn('AGENT_WEBHOOK_KEY is not set');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    const expected = configuredKey();
    if (!expected) {
      return true;
    }

    const received = context.switchToHttp().getRequest().headers[AGENT_WEBHOOK_KEY_HEADER];
    if ('string' !== typeof received || !timingSafeEqual(digest(received), digest(expected))) {
      throw new UnauthorizedException();
    }
    return true;
  }
}
