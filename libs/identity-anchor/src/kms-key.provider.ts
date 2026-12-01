import { GenerateMacCommand, KMSClient } from '@aws-sdk/client-kms';
import { IdentityAnchorKeyProvider } from './identity-anchor-key.provider';

/**
 * Production key provider: the key K is an AWS KMS HMAC_256 key that never leaves KMS.
 * Each anchor is computed by KMS GenerateMac; KMS (CloudTrail) logs every use, which is the
 * "every use logged" requirement of the DevSecOps key task.
 *
 * Configuration (agreed with DevSecOps on the key task, 1 Dec 2026):
 * - ANCHOR_KMS_KEY_ID            the current key's ARN (or key ID). Not an alias: the value is stored
 *                                with every anchor as its key version, and an alias can be re-pointed.
 * - ANCHOR_KMS_PREVIOUS_KEY_IDS  optional, comma-separated. Keys from before a rotation, kept so that
 *                                uniqueness is still checked against anchors made under them.
 * - ANCHOR_KMS_REGION            optional; defaults to the AWS SDK's region resolution (AWS_REGION).
 *
 * Credentials come from the default AWS provider chain (the service's task role in ECS). Only the
 * user service is granted kms:GenerateMac on this key.
 */

/** Matches the identityAnchorKeyVersion column (VARCHAR(100)). */
const MAX_KEY_VERSION_LENGTH = 100;
const KMS_REQUEST_TIMEOUT_MS = 3000;
const KMS_CONNECTION_TIMEOUT_MS = 1000;

export interface KmsIdentityAnchorKeyConfig {
  currentKeyId: string;
  previousKeyIds: string[];
  region?: string;
}

type KmsSender = Pick<KMSClient, 'send'>;

export class IdentityAnchorKeyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityAnchorKeyConfigError';
  }
}

function assertUsableKeyId(keyId: string, variable: string): void {
  if (keyId.startsWith('alias/') || /^arn:aws[a-z-]*:kms:[^:]*:\d*:alias\//.test(keyId)) {
    throw new IdentityAnchorKeyConfigError(`${variable} must be a key ARN or key ID, not an alias`);
  }
  if (keyId.length > MAX_KEY_VERSION_LENGTH) {
    throw new IdentityAnchorKeyConfigError(`${variable} is longer than ${MAX_KEY_VERSION_LENGTH} characters`);
  }
}

/** Reads the KMS configuration from the environment; null when ANCHOR_KMS_KEY_ID is not set. */
export function readKmsIdentityAnchorKeyConfig(
  env: NodeJS.ProcessEnv = process.env
): KmsIdentityAnchorKeyConfig | null {
  const currentKeyId = env.ANCHOR_KMS_KEY_ID?.trim();
  if (!currentKeyId) {
    return null;
  }
  assertUsableKeyId(currentKeyId, 'ANCHOR_KMS_KEY_ID');

  const previousKeyIds = (env.ANCHOR_KMS_PREVIOUS_KEY_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id && id !== currentKeyId);
  previousKeyIds.forEach((id) => assertUsableKeyId(id, 'ANCHOR_KMS_PREVIOUS_KEY_IDS'));

  const region = env.ANCHOR_KMS_REGION?.trim() || undefined;
  return { currentKeyId, previousKeyIds: [...new Set(previousKeyIds)], region };
}

export class KmsIdentityAnchorKeyProvider implements IdentityAnchorKeyProvider {
  private readonly client: KmsSender;

  constructor(
    private readonly config: KmsIdentityAnchorKeyConfig,
    client?: KmsSender
  ) {
    this.client =
      client ??
      new KMSClient({
        region: config.region,
        maxAttempts: 2,
        requestHandler: { requestTimeout: KMS_REQUEST_TIMEOUT_MS, connectionTimeout: KMS_CONNECTION_TIMEOUT_MS }
      });
  }

  currentKeyVersion(): string {
    return this.config.currentKeyId;
  }

  activeKeyVersions(): string[] {
    return [this.config.currentKeyId, ...this.config.previousKeyIds];
  }

  async mac(keyVersion: string, message: Buffer): Promise<Buffer> {
    if (!this.activeKeyVersions().includes(keyVersion)) {
      throw new Error('Unknown identity anchor key version');
    }
    const response = await this.client.send(
      new GenerateMacCommand({ KeyId: keyVersion, MacAlgorithm: 'HMAC_SHA_256', Message: message })
    );
    if (!response.Mac || 32 !== response.Mac.length) {
      throw new Error('KMS returned no HMAC-SHA256 value');
    }
    return Buffer.from(response.Mac);
  }
}

/**
 * Stands in when no key is configured, so the service still starts (everything except identity
 * confirmation keeps working) and confirmation fails closed as "temporarily unavailable".
 */
export class UnconfiguredIdentityAnchorKeyProvider implements IdentityAnchorKeyProvider {
  currentKeyVersion(): string {
    throw new Error('Identity anchor key is not configured');
  }

  activeKeyVersions(): string[] {
    throw new Error('Identity anchor key is not configured');
  }

  async mac(): Promise<Buffer> {
    throw new Error('Identity anchor key is not configured');
  }
}

interface WarnLogger {
  warn(message: string): void;
}

/** The key provider for the running service: KMS when configured, otherwise fail-closed. */
export function createIdentityAnchorKeyProvider(
  env: NodeJS.ProcessEnv,
  logger?: WarnLogger
): IdentityAnchorKeyProvider {
  const config = readKmsIdentityAnchorKeyConfig(env);
  if (!config) {
    logger?.warn('ANCHOR_KMS_KEY_ID is not set: "Confirm your identity" will be unavailable until it is');
    return new UnconfiguredIdentityAnchorKeyProvider();
  }
  return new KmsIdentityAnchorKeyProvider(config);
}
