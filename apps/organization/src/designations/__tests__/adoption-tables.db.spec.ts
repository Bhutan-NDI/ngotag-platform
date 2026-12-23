/**
 * The adoption tables' database rules, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts).
 */
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

(url ? describe : describe.skip)('adoption tables — PostgreSQL', () => {
  let prisma: PrismaClient;
  const ids = {
    drafter: randomUUID(),
    officer: randomUUID(),
    principal: randomUUID(),
    authority: randomUUID(),
    schema: randomUUID(),
    designation: randomUUID()
  };

  const audit = (): { createdBy: string; lastChangedBy: string } => ({
    createdBy: ids.officer,
    lastChangedBy: ids.officer
  });
  const set = (entityType: string): { designationId: string; entityType: string } => ({
    designationId: ids.designation,
    entityType
  });

  const addDraft = (entityType = 'company', extra: Record<string, unknown> = {}): Promise<{ id: string }> =>
    prisma.proof_request_drafts.create({
      data: {
        ...set(entityType),
        createdBy: ids.drafter,
        requestDefinition: { id: 'request' },
        purpose: 'To confirm who represents the company.',
        agreementReference: 'AGR-1',
        reviewedBy: 'Tech Lead',
        reviewedAt: new Date('2027-01-04'),
        ...extra
      }
    });

  const addSchema = (entityType = 'company', extra: Record<string, unknown> = {}): Promise<{ id: string }> =>
    prisma.adopted_schemas.create({
      data: {
        ...audit(),
        ...set(entityType),
        schemaUrl: 'https://schema.example/schemas/1',
        platformSchemaId: ids.schema,
        adoptedBy: ids.officer,
        adoptedAt: new Date(),
        ...extra
      }
    });

  const addRequest = async (entityType = 'company', extra: Record<string, unknown> = {}): Promise<{ id: string }> => {
    const draft = await prisma.proof_request_drafts.findFirst({ where: set(entityType) });
    return prisma.adopted_proof_requests.create({
      data: {
        ...audit(),
        ...set(entityType),
        version: 1,
        requestDefinition: { id: 'request' },
        purpose: 'To confirm who represents the company.',
        draftId: draft?.id ?? (await addDraft(entityType)).id,
        adoptedBy: ids.officer,
        adoptedAt: new Date(),
        ...extra
      }
    });
  };

  const addAuthorisation = (entityType = 'company', extra: Record<string, unknown> = {}): Promise<{ id: string }> =>
    prisma.adoption_authorisations.create({
      data: {
        ...audit(),
        ...set(entityType),
        principalUserId: ids.principal,
        permittedPurpose: 'Entity onboarding',
        grantedBy: ids.officer,
        grantedAt: new Date(),
        ...extra
      }
    });

  const withdrawal = (): Record<string, unknown> => ({
    status: 'WITHDRAWN',
    withdrawnBy: ids.officer,
    withdrawnAt: new Date()
  });

  const update = (table: string, id: string, data: Record<string, unknown>): Promise<unknown> =>
    prisma[table].update({ where: { id }, data });

  const TRUNCATE_ADOPTIONS =
    'TRUNCATE "adoption_authorisations", "adopted_proof_requests", "adopted_schemas", "proof_request_drafts"';

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "schema", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.drafter, email: 'drafter@ndi.bt', isEmailVerified: true },
        { id: ids.officer, email: 'officer@agency.bt', isEmailVerified: true },
        { id: ids.principal, email: 'service@ndi.bt', isEmailVerified: true }
      ]
    });
    await prisma.organisation.create({ data: { id: ids.authority, name: 'Authority', ...audit() } });
    await prisma.schema.create({
      data: {
        id: ids.schema,
        ...audit(),
        name: 'Company',
        version: '1.0',
        attributes: '[]',
        schemaLedgerId: 'https://schema.example/schemas/1',
        publisherDid: 'did:ethr:0x1',
        issuerId: 'did:ethr:0x1',
        orgId: ids.authority
      }
    });
    await prisma.foundational_designations.create({
      data: {
        id: ids.designation,
        ...audit(),
        kind: 'NEW_ORGANISATION',
        legalBasis: 'Act 12, section 3',
        orgId: ids.authority
      }
    });
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(TRUNCATE_ADOPTIONS);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const SETS = [
    ['adopted_schemas', addSchema, { schemaUrl: 'https://schema.example/schemas/2' }],
    ['adopted_proof_requests', addRequest, { requestDefinition: { id: 'other' } }],
    ['adoption_authorisations', addAuthorisation, { permittedPurpose: 'Anything' }]
  ] as const;

  describe.each(SETS)('%s', (table, add, rewrite) => {
    it('is written ACTIVE and can be withdrawn once, naming who and when', async () => {
      const { id } = await add();
      await update(table, id, withdrawal());

      await expect(update(table, id, { status: 'ACTIVE', withdrawnBy: null, withdrawnAt: null })).rejects.toThrow(
        /cannot change/
      );
    });

    it('refuses any change to what was adopted (AC-03)', async () => {
      const { id } = await add();

      await expect(update(table, id, rewrite)).rejects.toThrow(/Only .* may change/);
      await expect(update(table, id, { entityType: 'partnership' })).rejects.toThrow(/Only .* may change/);
    });

    it('is never deleted', async () => {
      const { id } = await add();

      await expect(prisma[table as string].delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
    });

    it('cannot start WITHDRAWN', async () => {
      await expect(add('company', withdrawal())).rejects.toThrow(/cannot start as WITHDRAWN/);
    });

    it('records a withdrawal in full or not at all', async () => {
      const { id } = await add();

      await expect(update(table, id, { status: 'WITHDRAWN' })).rejects.toThrow(/status_check/);
      await expect(update(table, id, { withdrawnBy: ids.officer })).rejects.toThrow(/status_check/);
    });

    it('allows one ACTIVE row per entity type, and another after withdrawal', async () => {
      const { id } = await add();
      const next = 'adopted_proof_requests' === table ? { version: 2 } : {};

      await expect(add('company', next)).rejects.toThrow(/Unique constraint/);
      await expect(add('partnership')).resolves.toBeDefined();
      await update(table, id, withdrawal());
      await expect(add('company', next)).resolves.toBeDefined();
    });
  });

  describe('adopted_proof_requests versions', () => {
    it('never reuses a version, even after withdrawal, and starts at 1', async () => {
      const { id } = await addRequest();
      await update('adopted_proof_requests', id, withdrawal());

      await expect(addRequest('company', { version: 1 })).rejects.toThrow(/Unique constraint/);
      await expect(addRequest('company', { version: 0 })).rejects.toThrow(/version_check/);
    });
  });

  describe('proof_request_drafts', () => {
    it('offers one draft per entity type; a revision supersedes the last', async () => {
      const { id } = await addDraft();

      await expect(addDraft()).rejects.toThrow(/Unique constraint/);
      await update('proof_request_drafts', id, { status: 'SUPERSEDED' });
      await expect(addDraft()).resolves.toBeDefined();
    });

    it('never changes but for its status, and not at all once finished', async () => {
      const { id } = await addDraft();

      await expect(update('proof_request_drafts', id, { purpose: 'Something else' })).rejects.toThrow(
        /Only .* may change/
      );
      await update('proof_request_drafts', id, { status: 'ADOPTED' });
      await expect(update('proof_request_drafts', id, { status: 'OFFERED' })).rejects.toThrow(/cannot change/);
      await expect(prisma.proof_request_drafts.delete({ where: { id } })).rejects.toThrow(/cannot be deleted/);
    });

    it('refuses a finished status on insert, an unknown one, and blank review details', async () => {
      await expect(addDraft('company', { status: 'ADOPTED' })).rejects.toThrow(/cannot start as ADOPTED/);
      await expect(addDraft('company', { status: 'DRAFT' })).rejects.toThrow(/status_check/);
      await expect(addDraft('company', { reviewedBy: ' ' })).rejects.toThrow(/required_text_check/);
    });
  });

  it('keeps the schema, user and designation an adoption names', async () => {
    await addSchema();
    await addAuthorisation();

    await expect(prisma.schema.delete({ where: { id: ids.schema } })).rejects.toThrow(/Foreign key/);
    await expect(prisma.user.delete({ where: { id: ids.principal } })).rejects.toThrow(/Foreign key/);
  });
});
