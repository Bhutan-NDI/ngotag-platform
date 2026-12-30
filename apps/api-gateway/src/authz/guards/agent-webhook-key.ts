import { createHash, createHmac, timingSafeEqual } from 'crypto';

/** `org` keys may only send the agent's own events; `tenants` keys may also send events of its tenants. */
export type AgentWebhookKeyScope = 'org' | 'tenants';

const KEY_FORMAT = /^(org|tenants)\.([1-9]\d{0,8})\.[\w-]{43}$/;
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export const deriveAgentWebhookKey = (
  masterKey: string,
  orgId: string,
  scope: AgentWebhookKeyScope,
  version = 1
): string => {
  const mac = createHmac('sha256', masterKey).update(`agent-webhook:${scope}:${version}:${orgId}`).digest('base64url');
  return `${scope}.${version}.${mac}`;
};

/** Returns the scope of a valid key, or null. */
export const verifyAgentWebhookKey = (
  masterKey: string,
  orgId: string,
  received: unknown,
  minVersion = 1
): AgentWebhookKeyScope | null => {
  const parts = 'string' === typeof received ? KEY_FORMAT.exec(received) : null;
  if (!parts || Number(parts[2]) < minVersion) {
    return null;
  }
  const scope = parts[1] as AgentWebhookKeyScope;
  const expected = deriveAgentWebhookKey(masterKey, orgId, scope, Number(parts[2]));
  return timingSafeEqual(digest(parts[0]), digest(expected)) ? scope : null;
};
