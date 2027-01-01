/**
 * What an authority's members read about its adoptions, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts).
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { randomUUID } from 'crypto';
import { AdoptionConsoleService } from '../adoption-console.service';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { DesignationErrorCode } from '../designations.types';
import { CID_PATH } from '../proof-request-form';

const url = process.env.DESIGNATIONS_TEST_DB_URL;
const PRINCIPAL = 'ndi-service@ndi.bt';
const COMPANY = 'PRIVATE_LIMITED_COMPANY';
const PARTNERSHIP = 'PARTNERSHIP';

const REQUEST = {
  id: 'company-onboarding',
  purpose: 'To confirm who represents the company.',
  // eslint-disable-next-line camelcase
  input_descriptors: [
    {
      id: 'foundational-id',
      schema: [{ uri: 'https://schema.example/1' }],
      constraints: {
        fields: [
          { path: [CID_PATH], id: 'ID number', purpose: 'To find you in the register.' },
          { path: ['$.issuer'], id: 'Issuer', purpose: 'Who issued it.', filter: { type: 'string', const: 'did:x:1' } }
        ]
      }
    },
    {
      id: 'name',
      schema: [{ uri: 'https://schema.example/1' }],
      constraints: {
        fields: [{ path: ['$.credentialSubject.name'], id: 'Full name', purpose: 'To match the register.' }]
      }
    }
  ]
};

(url ? describe : describe.skip)('the adoption console — PostgreSQL', () => {
  let prisma: PrismaClient;
  let adoptions: AdoptionConsoleService;
  const ids = {
    admin: randomUUID(),
    approver: randomUUID(),
    officer: randomUUID(),
    principal: randomUUID(),
    verifierRole: randomUUID(),
    authority: randomUUID(),
    other: randomUUID()
  };

  const designate = async (entityTypes: string[], orgId = ids.authority, activate = true): Promise<string> => {
    const now = new Date();
    const { id } = await prisma.foundational_designations.create({
      data: {
        kind: 'NEW_ORGANISATION',
        createdBy: ids.admin,
        lastChangedBy: ids.admin,
        legalBasis: 'Act 12, section 3',
        scope: {
          create: entityTypes.flatMap((entityType) =>
            ['registration', 'licence'].map((name) => ({
              entityType,
              credentialType: `${entityType}-${name}`,
              createdBy: ids.admin
            }))
          )
        }
      }
    });
    const steps = [
      { approvedBy: ids.approver, approvedAt: now },
      { acceptedBy: ids.officer, acceptedAt: now },
      { orgId },
      ...(activate
        ? [
            {
              status: 'ACTIVE',
              publishingDid: `did:ethr:${orgId}`,
              didMethodAtActivation: 'ethr',
              trustRegistryEntryId: 7,
              activatedAt: now,
              effectiveFrom: now
            }
          ]
        : [])
    ];
    for (const data of steps) {
      await prisma.foundational_designations.update({ where: { id }, data });
    }
    return id;
  };

  const offer = async (designationId: string, entityType = COMPANY): Promise<string> =>
    (
      await prisma.proof_request_drafts.create({
        data: {
          createdBy: ids.admin,
          designationId,
          entityType,
          requestDefinition: REQUEST,
          purpose: REQUEST.purpose,
          agreementReference: 'AGR-1',
          reviewedBy: 'Pema Lhamo',
          reviewedAt: new Date('2026-12-21')
        }
      })
    ).id;

  const supersede = async (draftId: string): Promise<void> => {
    await prisma.proof_request_drafts.update({ where: { id: draftId }, data: { status: 'SUPERSEDED' } });
  };

  const adopt = async (designationId: string, version: number, withdraw = false): Promise<void> => {
    const draftId = await offer(designationId);
    const by = { createdBy: ids.officer, lastChangedBy: ids.officer, designationId, entityType: COMPANY };
    const { id } = await prisma.adopted_proof_requests.create({
      data: {
        ...by,
        version,
        requestDefinition: REQUEST,
        purpose: REQUEST.purpose,
        draftId,
        adoptedBy: ids.officer,
        adoptedAt: new Date()
      }
    });
    await prisma.proof_request_drafts.update({ where: { id: draftId }, data: { status: 'ADOPTED' } });
    if (withdraw) {
      await prisma.adopted_proof_requests.update({
        where: { id },
        data: { status: 'WITHDRAWN', withdrawnBy: ids.officer, withdrawnAt: new Date() }
      });
      return;
    }
    await prisma.adoption_authorisations.create({
      data: {
        ...by,
        principalUserId: ids.principal,
        permittedPurpose: 'Entity onboarding',
        grantedBy: ids.officer,
        grantedAt: new Date()
      }
    });
  };

  const notFound = { code: DesignationErrorCode.NOT_FOUND };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.admin, email: 'dorji@ndi.bt' },
        { id: ids.approver, email: 'pema@ndi.bt' },
        { id: ids.officer, email: 'official@agency.bt', firstName: 'Karma', lastName: 'Wangmo' },
        { id: ids.principal, email: PRINCIPAL }
      ]
    });
    await prisma.org_roles.create({ data: { id: ids.verifierRole, name: 'verifier', description: 'Verifier' } });
    await prisma.organisation.createMany({
      data: [
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer },
        { id: ids.other, name: 'Another Agency', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
    const db = prisma as unknown as PrismaService;
    const register = new DesignationsService(
      new PrismaDesignationStore(db),
      { isConfirmed: async (): Promise<boolean> => true },
      { email: PRINCIPAL }
    );
    adoptions = new AdoptionConsoleService(db, register);
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE "adoption_authorisations", "adopted_proof_requests", "proof_request_drafts", "foundational_designation_scopes", "foundational_designations", "user_org_roles" CASCADE'
    );
    await prisma.user_org_roles.create({
      data: { userId: ids.principal, orgRoleId: ids.verifierRole, orgId: ids.authority }
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('lists each entity type in scope once, with its versions newest first', async () => {
    const id = await designate([PARTNERSHIP, COMPANY]);
    await adopt(id, 1, true);
    await adopt(id, 2);
    await offer(id, PARTNERSHIP);

    const view = await adoptions.console(ids.authority);

    expect(view).toMatchObject({ organisationName: 'Royal Registry', ndiAccess: 'PRESENT' });
    expect(view.entityTypes).toEqual([
      { entityType: PARTNERSHIP, entityTypeLabel: 'partnership', versions: [], draftReady: true, objection: null },
      {
        entityType: COMPANY,
        entityTypeLabel: 'private limited company',
        versions: [
          {
            version: 2,
            status: 'ACTIVE',
            adoptedByName: 'Karma Wangmo',
            adoptedAt: expect.any(Date),
            withdrawnByName: null,
            withdrawnAt: null
          },
          {
            version: 1,
            status: 'WITHDRAWN',
            adoptedByName: 'Karma Wangmo',
            adoptedAt: expect.any(Date),
            withdrawnByName: 'Karma Wangmo',
            withdrawnAt: expect.any(Date)
          }
        ],
        draftReady: false,
        objection: null
      }
    ]);
  });

  it("covers all of the organisation's active designations, and no one else's", async () => {
    await designate([COMPANY]);
    await designate([PARTNERSHIP]);
    await designate(['TRUST'], ids.other);
    await designate(['COOPERATIVE'], ids.authority, false);

    const view = await adoptions.console(ids.authority);

    expect(view.entityTypes.map((item) => item.entityType)).toEqual([PARTNERSHIP, COMPANY]);
  });

  it("says NDI's access is removed once its account has left", async () => {
    await designate([COMPANY]);
    await prisma.user_org_roles.deleteMany({ where: { userId: ids.principal } });

    expect((await adoptions.console(ids.authority)).ndiAccess).toBe('REMOVED');
  });

  it('has no console before a designation is active', async () => {
    await designate([COMPANY], ids.authority, false);

    await expect(adoptions.console(ids.authority)).rejects.toMatchObject(notFound);
  });

  it('shows the offered draft as people will be asked it, without the reviewer', async () => {
    const id = await designate([COMPANY]);
    await supersede(await offer(id));
    const draftId = await offer(id);

    const view = await adoptions.draft(ids.authority, COMPANY);

    expect(view).toEqual({
      draft: {
        id: draftId,
        entityType: COMPANY,
        entityTypeLabel: 'private limited company',
        version: 1,
        items: [
          { label: 'ID number', why: 'To find you in the register.' },
          { label: 'Full name', why: 'To match the register.' }
        ],
        purpose: REQUEST.purpose,
        credentialContains: [],
        agreementReference: 'AGR-1',
        draftedBy: 'NDI',
        schema: null
      },
      objection: null
    });
  });

  it('numbers the draft one above the last version, withdrawn or not', async () => {
    const id = await designate([COMPANY]);
    await adopt(id, 1, true);
    await adopt(id, 2, true);
    await offer(id);

    expect((await adoptions.draft(ids.authority, COMPANY)).draft.version).toBe(3);
  });

  it("has no draft when none is offered, outside the scope, or for another organisation's", async () => {
    const id = await designate([COMPANY]);
    await supersede(await offer(id));
    await offer(await designate([PARTNERSHIP], ids.other), PARTNERSHIP);

    await expect(adoptions.draft(ids.authority, COMPANY)).rejects.toMatchObject(notFound);
    await expect(adoptions.draft(ids.authority, PARTNERSHIP)).rejects.toMatchObject(notFound);
    await expect(adoptions.draft(ids.authority, 'TRUST')).rejects.toMatchObject(notFound);
  });
});
