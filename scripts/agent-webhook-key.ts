/**
 * Prints the AGENT_WEBHOOK_KEY for one agent. Reads AGENT_WEBHOOK_MASTER_KEY from the environment.
 *
 *   npx ts-node scripts/agent-webhook-key.ts <orgId> <org|tenants> [version]
 *
 * <orgId> is the one in the agent's webhook URL. Use "tenants" only for an agent that hosts tenant wallets.
 */
import { AgentWebhookKeyScope, deriveAgentWebhookKey } from '../apps/api-gateway/src/authz/guards/agent-webhook-key';

const [orgId, scope, version = '1'] = process.argv.slice(2);
const masterKey = process.env.AGENT_WEBHOOK_MASTER_KEY?.trim() ?? '';

if (!/^[0-9a-f-]{36}$/.test(orgId ?? '') || !['org', 'tenants'].includes(scope) || !/^[1-9]\d{0,8}$/.test(version)) {
  throw new Error('Usage: agent-webhook-key.ts <orgId> <org|tenants> [version]');
}
if (32 > masterKey.length) {
  throw new Error('AGENT_WEBHOOK_MASTER_KEY must have at least 32 characters');
}

process.stdout.write(`${deriveAgentWebhookKey(masterKey, orgId, scope as AgentWebhookKeyScope, Number(version))}\n`);
