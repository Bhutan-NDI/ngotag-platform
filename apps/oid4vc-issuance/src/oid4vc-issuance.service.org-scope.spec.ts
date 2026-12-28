import { RpcException } from '@nestjs/microservices';
import { Oid4vcIssuanceService } from './oid4vc-issuance.service';

const OWN_ORG = 'org-own';
const OWN_ISSUER = 'issuer-own';
const FOREIGN_ISSUER = 'issuer-foreign';
const OWN_TEMPLATE = { id: 'template-own', issuerId: OWN_ISSUER, name: 'Licence' };
const FOREIGN_TEMPLATE = { id: 'template-foreign', issuerId: FOREIGN_ISSUER, name: 'Licence' };

function build(): { service: Oid4vcIssuanceService; repo: Record<string, jest.Mock> } {
  const repo = {
    getOidcIssuerForOrg: jest.fn(async (issuerId: string, orgId: string) =>
      issuerId === OWN_ISSUER && orgId === OWN_ORG ? { id: OWN_ISSUER, publicIssuerId: 'pub-own' } : null
    ),
    getTemplateForIssuer: jest.fn(async (templateId: string, issuerId: string) =>
      templateId === OWN_TEMPLATE.id && issuerId === OWN_TEMPLATE.issuerId ? OWN_TEMPLATE : null
    ),
    getTemplateById: jest.fn(
      async (templateId: string) => [OWN_TEMPLATE, FOREIGN_TEMPLATE].find((t) => t.id === templateId) ?? null
    ),
    getOidcIssuerDetailsById: jest.fn(async (issuerId: string) => ({
      id: issuerId,
      publicIssuerId: `pub-${issuerId}`
    })),
    getOrgAgentType: jest.fn().mockResolvedValue({ agent: 'dedicated' }),
    getTemplatesByIssuerId: jest.fn().mockResolvedValue([OWN_TEMPLATE]),
    getTemplateByNameForIssuer: jest.fn().mockResolvedValue([]),
    getTemplateByIds: jest.fn(),
    createTemplate: jest.fn(),
    updateTemplate: jest.fn(),
    deleteTemplate: jest.fn(),
    updateOidcIssuerDetails: jest.fn(),
    getAgentEndPoint: jest.fn().mockResolvedValue({ agentEndPoint: 'http://agent', orgAgentTypeId: 'type' })
  };
  const service = Object.assign(Object.create(Oid4vcIssuanceService.prototype), {
    oid4vcIssuanceRepository: repo,
    logger: { error: jest.fn(), log: jest.fn(), debug: jest.fn() },
    _oidcGetIssuerById: jest.fn().mockResolvedValue({ response: {} })
  }) as Oid4vcIssuanceService;
  return { service, repo };
}

describe('Oid4vcIssuanceService organisation scoping', () => {
  it('reads a template only through an issuer of the caller organisation', async () => {
    const { service } = build();
    await expect(service.findByIdTemplate(OWN_TEMPLATE.id, OWN_ORG, OWN_ISSUER)).resolves.toBe(OWN_TEMPLATE);
    await expect(service.findByIdTemplate(OWN_TEMPLATE.id, 'org-other', OWN_ISSUER)).rejects.toBeInstanceOf(
      RpcException
    );
  });

  it('does not find a template of another issuer through the caller issuer', async () => {
    const { service } = build();
    await expect(service.findByIdTemplate(FOREIGN_TEMPLATE.id, OWN_ORG, OWN_ISSUER)).rejects.toBeInstanceOf(
      RpcException
    );
  });

  it('refuses to update or delete a template of another organisation and writes nothing', async () => {
    const { service, repo } = build();
    await expect(
      service.updateTemplate(OWN_TEMPLATE.id, { name: 'x' } as never, 'org-other', OWN_ISSUER)
    ).rejects.toBeInstanceOf(RpcException);
    await expect(service.updateTemplate(FOREIGN_TEMPLATE.id, {} as never, OWN_ORG, OWN_ISSUER)).rejects.toBeInstanceOf(
      RpcException
    );
    await expect(service.deleteTemplate(OWN_TEMPLATE.id, OWN_ORG, {} as never, FOREIGN_ISSUER)).rejects.toBeInstanceOf(
      RpcException
    );
    await expect(service.deleteTemplate(FOREIGN_TEMPLATE.id, OWN_ORG, {} as never, OWN_ISSUER)).rejects.toBeInstanceOf(
      RpcException
    );
    expect(repo.updateTemplate).not.toHaveBeenCalled();
    expect(repo.deleteTemplate).not.toHaveBeenCalled();
    expect(repo.getTemplateById).not.toHaveBeenCalled();
  });

  it('refuses to list, create or offer against an issuer of another organisation', async () => {
    const { service, repo } = build();
    await expect(service.findAllTemplate(OWN_ORG, FOREIGN_ISSUER)).rejects.toBeInstanceOf(RpcException);
    await expect(service.createTemplate({ name: 'x' } as never, OWN_ORG, FOREIGN_ISSUER)).rejects.toBeInstanceOf(
      RpcException
    );
    await expect(
      service.createOidcCredentialOffer({} as never, OWN_ORG, {} as never, FOREIGN_ISSUER)
    ).rejects.toBeInstanceOf(RpcException);
    expect(repo.getTemplatesByIssuerId).not.toHaveBeenCalled();
    expect(repo.createTemplate).not.toHaveBeenCalled();
    expect(repo.getTemplateByIds).not.toHaveBeenCalled();
  });

  it('passes the route organisation to the issuer update', async () => {
    const { service, repo } = build();
    await service
      .oidcIssuerUpdate({ issuerId: OWN_ISSUER, isPrimary: true } as never, OWN_ORG, { id: 'u' } as never)
      .catch(() => undefined);
    expect(repo.updateOidcIssuerDetails).toHaveBeenCalledWith('u', expect.objectContaining({ orgId: OWN_ORG }));
  });

  it('refuses to read or update an issuer of another organisation', async () => {
    const { service, repo } = build();
    await expect(service.oidcIssuerGetById(FOREIGN_ISSUER, OWN_ORG)).rejects.toBeInstanceOf(RpcException);
    await expect(
      service.oidcIssuerUpdate({ issuerId: FOREIGN_ISSUER } as never, OWN_ORG, { id: 'u' } as never)
    ).rejects.toBeInstanceOf(RpcException);
    expect(repo.updateOidcIssuerDetails).not.toHaveBeenCalled();
    expect((service as unknown as { _oidcGetIssuerById: jest.Mock })._oidcGetIssuerById).not.toHaveBeenCalled();
  });
});
