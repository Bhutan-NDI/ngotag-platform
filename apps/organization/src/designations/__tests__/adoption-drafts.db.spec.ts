/**
 * NDI offering a proof request draft, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts).
 */
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { randomBytes, randomUUID } from 'crypto';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { AdoptionDraftsService, ProofRequestDraftInput } from '../adoption-drafts.service';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationError, DesignationErrorCode } from '../designations.types';
import { CID_PATH } from '../proof-request-form';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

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
          { path: ['$.issuer'], filter: { type: 'string', const: 'did:ethr:0x1' } }
        ]
      }
    }
  ]
};

const INPUT: ProofRequestDraftInput = {
  entityType: 'PRIVATE_LIMITED_COMPANY',
  requestDefinition: REQUEST,
  agreementReference: 'AGR-1',
  reviewedBy: 'Pema Lhamo',
  reviewedAt: '2026-12-21'
};

(url ? describe : describe.skip)('adoption drafts — PostgreSQL', () => {
  let prisma: PrismaClient;
  let drafts: AdoptionDraftsService;
  const ids = {
    admin: randomUUID(),
    unconfirmed: randomUUID(),
    officer: randomUUID(),
    adminRole: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    designation: randomUUID()
  };

  const refused = async (work: Promise<unknown>, code: DesignationErrorCode): Promise<void> => {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(DesignationError);
    expect((error as DesignationError).code).toBe(code);
  };

  const offer = (
    change: Partial<ProofRequestDraftInput> = {},
    userId = ids.admin,
    designationId = ids.designation
  ): ReturnType<AdoptionDraftsService['offer']> => drafts.offer(userId, designationId, { ...INPUT, ...change });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.admin, email: 'dorji@ndi.bt', isEmailVerified: true },
        { id: ids.unconfirmed, email: 'bare@ndi.bt', isEmailVerified: true },
        { id: ids.officer, email: 'official@agency.bt', isEmailVerified: true }
      ]
    });
    await prisma.user_identity_anchor.create({
      data: { userId: ids.admin, anchor: randomBytes(32), keyVersion: 'test-key', verifiedName: 'Test Person' }
    });
    await prisma.org_roles.create({
      data: { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' }
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.admin, lastChangedBy: ids.admin },
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [ids.admin, ids.unconfirmed].map((userId) => ({ userId, orgRoleId: ids.adminRole, orgId: ids.adminOrg }))
    });
    const db = prisma as unknown as PrismaService;
    drafts = new AdoptionDraftsService(db, new PrismaDesignationStore(db), new AnchoredIdentityCheck(db));
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE "proof_request_drafts", "foundational_designation_scopes", "foundational_designations" CASCADE'
    );
    await prisma.foundational_designations.create({
      data: {
        id: ids.designation,
        createdBy: ids.admin,
        lastChangedBy: ids.admin,
        kind: 'NEW_ORGANISATION',
        legalBasis: 'Act 12, section 3',
        orgId: ids.authority
      }
    });
    await prisma.foundational_designation_scopes.create({
      data: {
        createdBy: ids.admin,
        designationId: ids.designation,
        entityType: 'PRIVATE_LIMITED_COMPANY',
        credentialType: 'CompanyRegistration'
      }
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('writes the draft OFFERED, holding the request as sent, and audits it without the reviewer', async () => {
    const draft = await offer();

    expect(draft).toMatchObject({
      status: 'OFFERED',
      createdBy: ids.admin,
      entityType: 'PRIVATE_LIMITED_COMPANY',
      purpose: REQUEST.purpose,
      reviewedBy: 'Pema Lhamo',
      reviewedAt: new Date('2026-12-21T00:00:00Z')
    });
    expect(draft.requestDefinition).toEqual(REQUEST);
    const audit = await prisma.$queryRaw<{ action: string; detail: unknown }[]>`
      SELECT "action", "detail" FROM "audit_event" WHERE "subjectId" = ${draft.id}`;
    expect(audit.map((row) => row.action)).toEqual(['PROOF_REQUEST_DRAFT_OFFERED']);
    expect(JSON.stringify(audit[0].detail)).not.toContain('Pema');
  });

  it('supersedes the draft already offered', async () => {
    const first = await offer();
    const second = await offer({ agreementReference: 'AGR-2' });

    const rows = await prisma.proof_request_drafts.findMany({ select: { id: true, status: true } });
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: first.id, status: 'SUPERSEDED' },
        { id: second.id, status: 'OFFERED' }
      ])
    );
  });

  it('leaves one draft OFFERED when two are sent at once', async () => {
    await Promise.all([offer(), offer({ agreementReference: 'AGR-2' })]);

    expect(await prisma.proof_request_drafts.count({ where: { status: 'OFFERED' } })).toBe(1);
  });

  it('refuses anyone but a Platform Admin with a confirmed identity', async () => {
    await refused(offer({}, ids.officer), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
    await refused(offer({}, ids.unconfirmed), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
  });

  it('refuses an entity type outside the scope, a bad review date and a request without the ID number', async () => {
    await refused(offer({ entityType: 'PARTNERSHIP' }), DesignationErrorCode.INVALID_REQUEST);
    await refused(offer({ reviewedAt: '2026-02-30' }), DesignationErrorCode.INVALID_REQUEST);
    await refused(offer({ requestDefinition: { id: 'x', purpose: 'y' } }), DesignationErrorCode.INVALID_REQUEST);
    expect(await prisma.proof_request_drafts.count()).toBe(0);
  });

  it('refuses a review date after today in Bhutan', async () => {
    // 00:30 on 24 December in Bhutan.
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-23T18:30:00Z'));
    try {
      await refused(offer({ reviewedAt: '2026-12-25' }), DesignationErrorCode.INVALID_REQUEST);
      await expect(offer({ reviewedAt: '2026-12-24' })).resolves.toBeDefined();
    } finally {
      now.mockRestore();
    }
  });

  it('refuses an unknown or a withdrawn designation', async () => {
    await refused(offer({}, ids.admin, randomUUID()), DesignationErrorCode.NOT_FOUND);

    await prisma.foundational_designations.update({
      where: { id: ids.designation },
      data: {
        status: 'WITHDRAWN',
        withdrawReason: 'WITHDRAWN_BY_NDI',
        reason: 'Proposed in error',
        withdrawnBy: ids.admin,
        withdrawnAt: new Date()
      }
    });

    await refused(offer(), DesignationErrorCode.WRONG_STATE);
  });
});
