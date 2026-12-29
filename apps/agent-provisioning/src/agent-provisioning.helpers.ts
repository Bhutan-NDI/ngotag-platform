import { IWalletProvision } from './interface/agent-provisioning.interfaces';

const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

/**
 * The name is used in file paths, ECS service names, JSON and YAML, so only the characters ECS accepts are kept.
 * Names that are already valid stay as they are. A changed name gets part of the orgId so that two different
 * organisation names cannot end up with the same one.
 */
export const toSafeContainerName = (containerName: string, orgId: string): string => {
  const name = String(containerName);
  if (SAFE_NAME.test(name)) {
    return name;
  }
  return `${name.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^-/, '_')}_${orgId.slice(0, 8)}`;
};

// The scripts place the value between double quotes in a JSON file
const escapeForJsonString = (value: string): string => JSON.stringify(value).slice(1, -1);

// agent-service sends the ledger JSON with every double quote escaped for a shell
const unescapeLedgerJson = (indyLedger: string): string => indyLedger.replace(/\\"/g, '"');

/**
 * Arguments in the order the scripts in AFJ/scripts read them.
 */
export const buildSpinUpArguments = (payload: IWalletProvision, containerName: string): string[] =>
  [
    payload.orgId,
    payload.externalIp,
    payload.walletName,
    escapeForJsonString(String(payload.walletPassword)),
    payload.seed,
    payload.webhookEndpoint,
    payload.walletStorageHost,
    payload.walletStoragePort,
    payload.walletStorageUser,
    payload.walletStoragePassword,
    containerName,
    payload.protocol,
    payload.tenant,
    payload.credoImage,
    unescapeLedgerJson(String(payload.indyLedger)),
    payload.inboundEndpoint,
    process.env.SCHEMA_FILE_SERVER_URL,
    process.env.AGENT_API_KEY,
    process.env.AWS_ACCOUNT_ID,
    process.env.S3_BUCKET_ARN,
    process.env.CLUSTER_NAME,
    process.env.TASKDEFINITION_FAMILY,
    process.env.ADMIN_TG_ARN,
    process.env.INBOUND_TG_ARN,
    process.env.FILESYSTEMID,
    process.env.ECS_SUBNET_ID,
    process.env.ECS_SECURITY_GROUP_ID
  ].map(String);
