/**
 * A credential template an authority adopted (FLOW-ORG-03, ADR-003 rule 8), against a real, migrated PostgreSQL
 * database, with the agent replaced.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient, Prisma, credential_templates as CredentialTemplate } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { ResponseMessages } from '@credebl/common/response-messages';
import { randomUUID } from 'crypto';
import { Oid4vcIssuanceRepository } from './oid4vc-issuance.repository';
import { Oid4vcIssuanceService } from './oid4vc-issuance.service';

const url = process.env.DESIGNATIONS_TEST_DB_URL;
const { adoptedNotEditable, adoptedNotDeletable } = ResponseMessages.oidcTemplate.error;

(url ? describe : describe.skip)('adopted credential templates — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: Oid4vcIssuanceService;
  const agent = {
    _createOIDCTemplate: jest.fn(),
    _deleteOidcIssuer: jest.fn(),
    _oidcGetIssuerById: jest.fn()
  };
  const ids = {
    officer: randomUUID(),
    authority: randomUUID(),
    orgAgent: randomUUID(),
    designation: randomUUID(),
    issuer: randomUUID(),
    template: randomUUID(),
    unadopted: randomUUID()
  };
  const by = { createdBy: ids.officer, lastChangedBy: ids.officer };

  const adopt = (db: Prisma.TransactionClient = prisma): Promise<{ id: string }> =>
    db.adopted_credential_templates.create({
      data: {
        ...by,
        designationId: ids.designation,
        entityType: 'PRIVATE_LIMITED_COMPANY',
        credentialTemplateId: ids.template,
        vct: 'urn:bt:company-registration',
        templateDefinition: {},
        adoptedBy: ids.officer,
        adoptedAt: new Date()
      }
    });

  const withdraw = (id: string): Promise<unknown> =>
    prisma.adopted_credential_templates.update({
      where: { id },
      data: { status: 'WITHDRAWN', withdrawnBy: ids.officer, withdrawnAt: new Date() }
    });

  const rename = (templateId = ids.template): Promise<CredentialTemplate> =>
    service.updateTemplate(templateId, { name: 'Renamed' } as never, ids.authority, ids.issuer);
  const remove = (templateId = ids.template): Promise<unknown> =>
    service.deleteTemplate(templateId, ids.authority, {} as never, ids.issuer);
  const removeIssuer = (): Promise<unknown> => service.deleteOidcIssuer(ids.authority, {} as never, ids.issuer);

  const refused = async (work: Promise<unknown>, message: string): Promise<void> => {
    await expect(work).rejects.toMatchObject({ error: { statusCode: 409, message } });
    expect(agent._createOIDCTemplate).not.toHaveBeenCalled();
    expect(agent._deleteOidcIssuer).not.toHaveBeenCalled();
    expect(await prisma.credential_templates.count({ where: { issuerId: ids.issuer } })).toBe(2);
    expect(await prisma.credential_templates.count({ where: { name: 'Renamed' } })).toBe(0);
  };

  beforeAll(() => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const logger = { error: jest.fn(), log: jest.fn(), debug: jest.fn() } as unknown as Logger;
    service = Object.assign(Object.create(Oid4vcIssuanceService.prototype), {
      oid4vcIssuanceRepository: new Oid4vcIssuanceRepository(prisma as unknown as PrismaService, logger),
      logger,
      ...agent
    }) as Oid4vcIssuanceService;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    agent._createOIDCTemplate.mockResolvedValue({ response: {} });
    agent._deleteOidcIssuer.mockResolvedValue({ response: {} });
    agent._oidcGetIssuerById.mockResolvedValue({ response: { id: 'agent-issuer' } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "adopted_credential_templates", "foundational_designation_scopes", "foundational_designations", "credential_templates", "oidc_issuer", "org_agents", "organisation", "user" CASCADE'
    );
    await prisma.user.create({ data: { id: ids.officer, email: 'officer@agency.bt' } });
    await prisma.organisation.create({ data: { id: ids.authority, name: 'Royal Registry', ...by } });
    await prisma.org_agents.create({
      data: { id: ids.orgAgent, orgId: ids.authority, agentEndPoint: 'http://agent', ...by }
    });
    await prisma.oidc_issuer.create({
      data: {
        id: ids.issuer,
        createdBy: ids.officer,
        publicIssuerId: 'authority',
        metadata: [],
        authorizationServerUrl: 'https://issuer.example',
        orgAgentId: ids.orgAgent
      }
    });
    await prisma.credential_templates.createMany({
      data: [
        { id: ids.template, name: 'Company' },
        { id: ids.unadopted, name: 'Other' }
      ].map((template) => ({
        ...template,
        format: 'dc+sd-jwt',
        attributes: { vct: 'urn:bt:company-registration', attributes: [] },
        appearance: {},
        signerOption: 'DID' as const,
        issuerId: ids.issuer
      }))
    });
    await prisma.foundational_designations.create({
      data: { id: ids.designation, kind: 'NEW_ORGANISATION', legalBasis: 'Act 12, section 3', ...by }
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('cannot be changed or deleted, nor its issuer deleted, while adopted', async () => {
    await adopt();

    await refused(rename(), adoptedNotEditable);
    await refused(remove(), adoptedNotDeletable);
    await refused(removeIssuer(), adoptedNotDeletable);
    expect(await prisma.oidc_issuer.count()).toBe(1);
  });

  it('can be changed again once the adoption is withdrawn, but is kept on record', async () => {
    await withdraw((await adopt()).id);

    await refused(remove(), adoptedNotDeletable);
    await refused(removeIssuer(), adoptedNotDeletable);
    await expect(rename()).resolves.toMatchObject({ name: 'Renamed' });
  });

  it('refuses a change that was waiting for the adoption to be written', async () => {
    let change: Promise<void>;
    await prisma.$transaction(async (tx) => {
      await adopt(tx);
      change = refused(rename(), adoptedNotEditable);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    await change;
  });

  it('leaves a template that was never adopted, and an issuer with none adopted, as they were', async () => {
    await expect(rename(ids.unadopted)).resolves.toMatchObject({ name: 'Renamed' });
    await remove(ids.unadopted);
    expect(await prisma.credential_templates.count()).toBe(1);

    await removeIssuer();

    expect(await prisma.oidc_issuer.count()).toBe(0);
    expect(await prisma.credential_templates.count()).toBe(0);
  });
});
