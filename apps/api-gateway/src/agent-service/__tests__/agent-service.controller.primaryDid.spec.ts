import { ForbiddenException } from '@nestjs/common';
import { OrgRoles } from 'libs/org-roles/enums';
import { AgentController } from '../agent-service.controller';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';

const didDto = (isPrimaryDid: boolean): never =>
  ({ method: 'ethr', network: 'sepolia', keyType: 'secp256k1', isPrimaryDid }) as never;

const res = (): never => {
  const response = { status: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  return response as never;
};

describe('POST /orgs/:orgId/agents/did sets the primary DID for the organisation owner and admins only', () => {
  const agentService = { createDid: jest.fn().mockResolvedValue({ did: 'did:ethr:sepolia:0x1' }) };
  const controller = new AgentController(agentService as never);
  const asRole = (role: string, orgId = ORG_ID): never =>
    ({ userOrgRoles: [{ orgId, orgRole: { name: role } }] }) as never;

  beforeEach(() => agentService.createDid.mockClear());

  it.each([OrgRoles.OWNER, OrgRoles.ADMIN])('lets a %s make the new DID primary', async (role) => {
    await controller.createDid(ORG_ID, didDto(true), asRole(role), res());
    expect(agentService.createDid).toHaveBeenCalledTimes(1);
  });

  it.each([OrgRoles.ISSUER, OrgRoles.VERIFIER, OrgRoles.MEMBER])(
    'refuses a %s who asks for a primary DID',
    async (role) => {
      await expect(controller.createDid(ORG_ID, didDto(true), asRole(role), res())).rejects.toThrow(ForbiddenException);
      expect(agentService.createDid).not.toHaveBeenCalled();
    }
  );

  it('refuses an owner of another organisation', async () => {
    await expect(
      controller.createDid(ORG_ID, didDto(true), asRole(OrgRoles.OWNER, OTHER_ORG_ID), res())
    ).rejects.toThrow(ForbiddenException);
  });

  it('reads the roles from Keycloak access when that is where they are', async () => {
    // eslint-disable-next-line camelcase
    const keycloakIssuer = { resource_access: { [ORG_ID]: { roles: [OrgRoles.ISSUER] } } } as never;
    // eslint-disable-next-line camelcase
    const keycloakAdmin = { resource_access: { [ORG_ID]: { roles: [OrgRoles.ADMIN] } } } as never;
    await expect(controller.createDid(ORG_ID, didDto(true), keycloakIssuer, res())).rejects.toThrow(ForbiddenException);
    expect(agentService.createDid).not.toHaveBeenCalled();
    await controller.createDid(ORG_ID, didDto(true), keycloakAdmin, res());
    expect(agentService.createDid).toHaveBeenCalledTimes(1);
  });

  it.each([OrgRoles.ISSUER, OrgRoles.OWNER])('still lets a %s create a DID that is not primary', async (role) => {
    await controller.createDid(ORG_ID, didDto(false), asRole(role), res());
    expect(agentService.createDid).toHaveBeenCalledTimes(1);
  });
});
