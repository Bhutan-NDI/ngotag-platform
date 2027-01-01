/**
 * An authority stopping one entity type, against a real, migrated PostgreSQL database, with email replaced.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts).
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { EmailService } from '@credebl/common/email.service';
import { PrismaService } from '@credebl/prisma-service';
import { randomUUID } from 'crypto';
import { AdoptionWithdrawalInput, AdoptionWithdrawalService } from '../adoption-withdrawal.service';
import { EmailDesignationNotifier } from '../designation-notifier';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationErrorCode } from '../designations.types';

const url = process.env.DESIGNATIONS_TEST_DB_URL;
const COMPANY = 'PRIVATE_LIMITED_COMPANY';
const PARTNERSHIP = 'PARTNERSHIP';

(url ? describe : describe.skip)('withdrawing an adoption — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: AdoptionWithdrawalService;
  const sendEmail = jest.fn();
  const warn = jest.fn();
  const ids = {
    admin: randomUUID(),
    approver: randomUUID(),
    officer: randomUUID(),
    secondOwner: randomUUID(),
    principal: randomUUID(),
    ownerRole: randomUUID(),
    adminRole: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID(),
    orgAgent: randomUUID(),
    issuer: randomUUID(),
    template: randomUUID()
  };
  let designationId: string;

  const officer = { createdBy: ids.officer, lastChangedBy: ids.officer };

  const adopt = async (entityType: string, version = 1, authorised = true): Promise<void> => {
    const now = new Date();
    const by = { ...officer, designationId, entityType };
    const request = { requestDefinition: { id: 'request' }, purpose: 'To confirm who represents the company.' };
    const draft = await prisma.proof_request_drafts.create({
      data: {
        createdBy: ids.admin,
        designationId,
        entityType,
        ...request,
        agreementReference: 'AGR-1',
        reviewedBy: 'Tech Lead',
        reviewedAt: new Date('2026-12-21')
      }
    });
    await prisma.proof_request_drafts.update({ where: { id: draft.id }, data: { status: 'ADOPTED' } });
    await prisma.adopted_proof_requests.create({
      data: { ...by, ...request, version, draftId: draft.id, adoptedBy: ids.officer, adoptedAt: now }
    });
    await prisma.adopted_credential_templates.create({
      data: {
        ...by,
        credentialTemplateId: ids.template,
        vct: 'urn:bt:registration',
        templateDefinition: { attributes: [] },
        adoptedBy: ids.officer,
        adoptedAt: now
      }
    });
    if (authorised) {
      await prisma.adoption_authorisations.create({
        data: {
          ...by,
          principalUserId: ids.principal,
          permittedPurpose: 'Entity onboarding',
          grantedBy: ids.officer,
          grantedAt: now
        }
      });
    }
  };

  const statuses = async (entityType: string): Promise<string[]> => {
    const where = { where: { designationId, entityType }, select: { status: true } };
    const rows = await Promise.all([
      prisma.adopted_proof_requests.findMany(where),
      prisma.adopted_credential_templates.findMany(where),
      prisma.adoption_authorisations.findMany(where)
    ]);
    return rows.flat().map((row) => row.status);
  };

  const withdraw = (
    change: Partial<AdoptionWithdrawalInput> = {},
    userId = ids.officer,
    orgId = ids.authority
  ): ReturnType<AdoptionWithdrawalService['withdraw']> =>
    service.withdraw(userId, orgId, { entityType: COMPANY, ...change });

  const audits = (): Promise<{ actorId: string; detail: Record<string, unknown> }[]> =>
    prisma.$queryRaw`
      SELECT "actorId", "detail" FROM "audit_event"
      WHERE "subjectId" = ${designationId} AND "action" = 'ADOPTION_WITHDRAWN'`;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "credential_templates", "oidc_issuer", "org_agents", "user_org_roles", "org_roles", "organisation", "user", "platform_config" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.admin, email: 'dorji@ndi.bt' },
        { id: ids.approver, email: 'pema@ndi.bt' },
        { id: ids.officer, email: 'official@agency.bt', firstName: 'Karma', lastName: 'Wangmo' },
        { id: ids.secondOwner, email: 'second@agency.bt', firstName: 'Sonam', lastName: 'Dema' },
        { id: ids.principal, email: 'ndi-service@ndi.bt' }
      ]
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.ownerRole, name: 'owner', description: 'Owner' },
        { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' }
      ]
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.admin, lastChangedBy: ids.admin },
        { id: ids.authority, name: 'Royal Registry', ...officer },
        { id: ids.other, name: 'Another Agency', ...officer }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.secondOwner, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.other },
        { userId: ids.admin, orgRoleId: ids.adminRole, orgId: ids.adminOrg }
      ]
    });
    await prisma.org_agents.create({ data: { id: ids.orgAgent, orgId: ids.authority, ...officer } });
    await prisma.oidc_issuer.create({
      data: {
        id: ids.issuer,
        createdBy: ids.officer,
        publicIssuerId: 'authority',
        metadata: {},
        authorizationServerUrl: 'https://issuer.example',
        orgAgentId: ids.orgAgent
      }
    });
    await prisma.credential_templates.create({
      data: {
        id: ids.template,
        name: 'Company',
        format: 'dc+sd-jwt',
        attributes: {},
        appearance: {},
        signerOption: 'DID',
        issuerId: ids.issuer
      }
    });
    await prisma.platform_config.create({
      data: {
        externalIp: 'localhost',
        username: 'test',
        sgApiKey: 'test',
        emailFrom: 'platform@ndi.bt',
        apiEndpoint: 'http://localhost',
        tailsFileServer: 'http://localhost',
        createdBy: ids.admin,
        lastChangedBy: ids.admin
      }
    });
    const db = prisma as unknown as PrismaService;
    const logger = { warn, error: jest.fn() } as unknown as Logger;
    service = new AdoptionWithdrawalService(
      db,
      new PrismaDesignationStore(db),
      new EmailDesignationNotifier(db, { sendEmail } as unknown as EmailService, logger),
      logger
    );
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await prisma.$executeRawUnsafe(
      'TRUNCATE "adoption_authorisations", "adopted_credential_templates", "adopted_proof_requests", "proof_request_drafts", "foundational_designation_scopes", "foundational_designations" CASCADE'
    );
    const now = new Date();
    designationId = (
      await prisma.foundational_designations.create({
        data: {
          kind: 'NEW_ORGANISATION',
          createdBy: ids.admin,
          lastChangedBy: ids.admin,
          legalBasis: 'Act 12, section 3',
          scope: {
            create: [COMPANY, PARTNERSHIP].map((entityType) => ({
              entityType,
              credentialType: `${entityType}-registration`,
              createdBy: ids.admin
            }))
          }
        }
      })
    ).id;
    for (const data of [
      { approvedBy: ids.approver, approvedAt: now },
      { acceptedBy: ids.officer, acceptedAt: now },
      { orgId: ids.authority },
      {
        status: 'ACTIVE',
        publishingDid: 'did:ethr:0x1234',
        didMethodAtActivation: 'ethr',
        trustRegistryEntryId: 7,
        activatedAt: now,
        effectiveFrom: now
      }
    ]) {
      await prisma.foundational_designations.update({ where: { id: designationId }, data });
    }
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('withdraws the whole set of that entity type only, and audits who did it (AC-07)', async () => {
    await adopt(COMPANY);
    await adopt(PARTNERSHIP);

    expect(await withdraw({}, ids.secondOwner)).toEqual({
      version: 1,
      status: 'WITHDRAWN',
      adoptedByName: 'Karma Wangmo',
      adoptedAt: expect.any(Date),
      withdrawnByName: 'Sonam Dema',
      withdrawnAt: expect.any(Date)
    });

    expect(await statuses(COMPANY)).toEqual(['WITHDRAWN', 'WITHDRAWN', 'WITHDRAWN']);
    expect(await statuses(PARTNERSHIP)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);
    expect(await audits()).toEqual([
      {
        actorId: ids.secondOwner,
        detail: expect.objectContaining({
          orgId: ids.authority,
          entityType: COMPANY,
          version: 1,
          templates: 1,
          authorisations: 1,
          prepareNextVersion: false
        })
      }
    ]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('leaves the withdrawn version on record when the next one is adopted and withdrawn (AC-08)', async () => {
    await adopt(COMPANY);
    await withdraw();
    await adopt(COMPANY, 2);

    expect((await withdraw()).version).toBe(2);
    expect(await prisma.adopted_proof_requests.count({ where: { designationId, entityType: COMPANY } })).toBe(2);
  });

  it("withdraws while NDI's access is paused", async () => {
    await adopt(COMPANY, 1, false);

    await withdraw();

    expect(await statuses(COMPANY)).toEqual(['WITHDRAWN', 'WITHDRAWN']);
  });

  it('asks the administrators for the next draft when the authority wants to change what is asked (A1)', async () => {
    await adopt(COMPANY);

    await withdraw({ prepareNextVersion: true });

    expect(sendEmail.mock.calls.map(([email]) => email.emailTo).sort()).toEqual(['dorji@ndi.bt', 'pema@ndi.bt']);
    expect(sendEmail.mock.calls[0][0].emailText).toBe(
      'Royal Registry has stopped new verifications for private limited company and is waiting for a new version of the proof request.'
    );
  });

  it('stays withdrawn when NDI cannot be emailed', async () => {
    await adopt(COMPANY);
    sendEmail.mockRejectedValueOnce(new Error('mail down'));

    await expect(withdraw({ prepareNextVersion: true })).resolves.toMatchObject({ status: 'WITHDRAWN' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('refuses a Platform Admin, who does not own the organisation', async () => {
    await adopt(COMPANY);

    await expect(withdraw({}, ids.admin)).rejects.toMatchObject({ code: DesignationErrorCode.NOT_AN_OWNER });
    expect(await statuses(COMPANY)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);
  });

  it("refuses an entity type outside the scope, or under another organisation's designation", async () => {
    await adopt(COMPANY);
    const notFound = { code: DesignationErrorCode.NOT_FOUND };

    await expect(withdraw({ entityType: 'TRUST' })).rejects.toMatchObject(notFound);
    await expect(withdraw({}, ids.officer, ids.other)).rejects.toMatchObject(notFound);
    expect(await statuses(COMPANY)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);
  });

  it('withdraws once when two owners do it together, and refuses when nothing is adopted', async () => {
    await adopt(COMPANY);
    const wrongState = { code: DesignationErrorCode.WRONG_STATE };

    const results = await Promise.allSettled([withdraw(), withdraw({}, ids.secondOwner)]);

    expect(results.filter((result) => 'fulfilled' === result.status)).toHaveLength(1);
    expect(results.find((result) => 'rejected' === result.status)).toMatchObject({ reason: wrongState });
    expect(await audits()).toHaveLength(1);
    await expect(withdraw()).rejects.toMatchObject(wrongState);
  });
});
