import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException
} from '@nestjs/common';
import { verifyAgentWebhookKey } from './agent-webhook-key';

export const AGENT_WEBHOOK_KEY_HEADER = 'x-agent-webhook-key';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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
  private readonly logger = new Logger('AgentWebhookGuard');
  private readonly masterKey = process.env.AGENT_WEBHOOK_MASTER_KEY?.trim();
  private readonly isLogOnly = 'true' === process.env.AGENT_WEBHOOK_LOG_ONLY?.trim();
  private readonly minVersions = parseMinVersions(process.env.AGENT_WEBHOOK_MIN_VERSIONS);

  constructor() {
    if ((!this.masterKey || this.isLogOnly) && !AgentWebhookGuard.hasWarned) {
      AgentWebhookGuard.hasWarned = true;
      this.logger.warn(this.masterKey ? 'AGENT_WEBHOOK_LOG_ONLY is on' : 'AGENT_WEBHOOK_MASTER_KEY is not set');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.masterKey) {
      return true;
    }

    const { headers, params, body } = context.switchToHttp().getRequest();
    const orgId = params.orgId ?? params.id;
    const key = headers[AGENT_WEBHOOK_KEY_HEADER];
    const scope = verifyAgentWebhookKey(this.masterKey, orgId, key, this.minVersions.get(orgId));
    if (!scope) {
      return this.refuse(orgId, key ? 'key is not valid' : 'key is missing', new UnauthorizedException());
    }
    if ('org' === scope && 'default' !== body?.contextCorrelationId) {
      return this.refuse(orgId, 'org key does not cover tenant wallets', new ForbiddenException());
    }
    return true;
  }

  private refuse(orgId: string, reason: string, error: HttpException): boolean {
    this.logger.warn(`Agent webhook ${reason}, organization ${UUID.test(orgId) ? orgId : 'unknown'}`);
    if (this.isLogOnly) {
      return true;
    }
    throw error;
  }
}
