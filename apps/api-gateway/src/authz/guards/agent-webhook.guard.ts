import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException
} from '@nestjs/common';
import { verifyAgentWebhookKey } from './agent-webhook-key';

export const AGENT_WEBHOOK_KEY_HEADER = 'x-agent-webhook-key';

const parseMinVersions = (value = ''): Map<string, number> =>
  new Map(
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const match = /^([\w-]+)=([1-9]\d{0,8})$/.exec(entry);
        if (!match) {
          throw new Error('AGENT_WEBHOOK_MIN_VERSIONS must look like <orgId>=<version>,<orgId>=<version>');
        }
        return [match[1], Number(match[2])];
      })
  );

/** Checks that an agent's key belongs to the organization in the path and covers the wallet the event is for. */
@Injectable()
export class AgentWebhookGuard implements CanActivate {
  private static hasWarned = false;
  private readonly masterKey = process.env.AGENT_WEBHOOK_MASTER_KEY?.trim();
  private readonly minVersions = parseMinVersions(process.env.AGENT_WEBHOOK_MIN_VERSIONS);

  constructor() {
    if (!this.masterKey && !AgentWebhookGuard.hasWarned) {
      AgentWebhookGuard.hasWarned = true;
      new Logger('AgentWebhookGuard').warn('AGENT_WEBHOOK_MASTER_KEY is not set');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.masterKey) {
      return true;
    }

    const { headers, params, body } = context.switchToHttp().getRequest();
    const orgId = params.orgId ?? params.id;
    const scope = verifyAgentWebhookKey(
      this.masterKey,
      orgId,
      headers[AGENT_WEBHOOK_KEY_HEADER],
      this.minVersions.get(orgId)
    );
    if (!scope) {
      throw new UnauthorizedException();
    }
    if ('org' === scope && 'default' !== body?.contextCorrelationId) {
      throw new ForbiddenException();
    }
    return true;
  }
}
