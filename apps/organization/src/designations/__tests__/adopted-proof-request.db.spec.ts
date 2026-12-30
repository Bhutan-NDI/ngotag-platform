/* eslint-disable camelcase -- input_descriptors is the presentation definition's wire name. */
/**
 * FLOW-ORG-01 P3 and step 4 against a migrated PostgreSQL database: the five conditions of EW-FLOW5-SD §2.1, read
 * from the designation and adoption tables, and the proof request composed from the ACTIVE adopted row only. The
 * gateway and the marketplace are fakes.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the designation and adoption tables, so point it only at
 * a throwaway database (see designations.db.spec.ts).
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@credebl/prisma-service';
import { randomUUID } from 'crypto';
import {
  ADOPTED_PROOF_REQUEST_EXPIRES_IN_SECONDS,
  AdoptedProofRequestNotSendableError,
  AdoptedProofRequestSender,
  EntityTypeNotSupportedError,
  PrincipalNotConfiguredError
} from '../adopted-proof-request-sender';
import { PrismaAdoptionReadings } from '../adoption-readings.repository';
import { FoundationalIssuerLookup, IssuerLookupUnavailableError } from '../foundational-issuer-lookup';
import { OutOfBandProofRequest, PrincipalGateway } from '../principal-gateway';
import { IssuerStanding, IssuingIdentityChangedError } from '../issuer-standing';
import { PrismaDesignationStore } from '../designations.repository';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const DID = 'did:ethr:sepolia:0x1234567890abcdef1234567890abcdef12345678';
const PRINCIPAL_EMAIL = 'service@ndi.bt';
const ENTITY_TYPE = 'company';
const DEFINITION = {
  id: 'representative-identity',
  name: 'Representative identity',
  purpose: 'To confirm who represents the company.',
  input_descriptors: [
    {
      id: 'citizen',
      name: 'Citizen ID',
      schema: [{ uri: 'https://schemas.ndi.bt/citizen.json' }],
      constraints: {
        fields: [
          { id: 'id-number', path: ['$.credentialSubject.idNumber'], purpose: 'To match the company register.' },
          { path: ['$.credentialSubject.status'], filter: { type: 'string', const: 'active' } }
        ]
      }
    }
  ]
};

(url ? describe : describe.skip)('adopted proof request — FLOW-ORG-01 P3 and step 4, PostgreSQL', () => {
  let prisma: PrismaClient;
  const ids = {
    proposer: randomUUID(),
    approver: randomUUID(),
    officer: randomUUID(),
    principal: randomUUID(),
    other: randomUUID(),
    authority: randomUUID()
  };
  let verifierRoleId: string;
  let features: Record<string, boolean> | Error;
  /**
   * The SD-JWT credential template adopted for C2. Its issuer belongs to another organisation: C2 reads only the
   * adoption row, and the E9 test must find the authority held by its designation alone.
   */
  const templateHost = randomUUID();
  let credentialTemplateId: string;
  let principalEmail: string | null;
  let sent: { orgId: string; request: OutOfBandProofRequest }[];
  let logs: jest.SpyInstance;
  let warnings: jest.SpyInstance;

  const lookupWith = (): FoundationalIssuerLookup =>
    new FoundationalIssuerLookup(
      new PrismaAdoptionReadings(prisma as unknown as PrismaService),
      {
        features: async (): Promise<Record<string, boolean>> => {
          if (features instanceof Error) {
            throw features;
          }
          return features;
        }
      },
      {
        get email(): string | null {
          return principalEmail;
        }
      }
    );
  const gateway: PrincipalGateway = {
    acceptInvitation: async () => undefined,
    sendProofRequest: async (orgId, request) => {
      sent.push({ orgId, request });
      return { invitationUrl: 'https://agent.example/oob?x=1', deepLinkUrl: 'bhutanndi://oob', threadId: 'thread-1' };
    }
  };

  const alerts = { issuingIdentityChanged: jest.fn() };
  const standing = (): IssuerStanding => {
    const db = prisma as unknown as PrismaService;
    return new IssuerStanding(db, new PrismaDesignationStore(db), alerts);
  };
  const usePrimaryDid = (orgDid: string | null): Promise<unknown> =>
    prisma.org_agents.update({ where: { orgId: ids.authority }, data: { orgDid } });
  const refusalsAndResumptions = async (designationId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ action: string }[]>`
        SELECT "action" FROM "audit_event"
        WHERE "subjectId" = ${designationId} AND "action" LIKE 'DESIGNATION_REQUESTS_%' ORDER BY "seq"`
    ).map((row) => row.action);

  const audit = (by = ids.officer): { createdBy: string; lastChangedBy: string } => ({
    createdBy: by,
    lastChangedBy: by
  });

  /** An ACTIVE designation of the authority covering the entity types. */
  async function activeDesignation(entityTypes = [ENTITY_TYPE]): Promise<string> {
    const id = randomUUID();
    await prisma.foundational_designations.create({
      data: {
        id,
        ...audit(ids.proposer),
        kind: 'NEW_ORGANISATION',
        legalBasis: 'Act 12, section 3',
        orgId: ids.authority
      }
    });
    for (const entityType of entityTypes) {
      await prisma.foundational_designation_scopes.create({
        data: { designationId: id, createdBy: ids.proposer, entityType, credentialType: 'FOUNDATIONAL' }
      });
    }
    await prisma.foundational_designations.update({
      where: { id },
      data: { approvedBy: ids.approver, approvedAt: new Date(), acceptedBy: ids.officer, acceptedAt: new Date() }
    });
    await prisma.foundational_designations.update({
      where: { id },
      data: {
        status: 'ACTIVE',
        publishingDid: DID,
        didMethodAtActivation: 'ethr',
        trustRegistryEntryId: 7,
        activatedAt: new Date(),
        effectiveFrom: new Date()
      }
    });
    return id;
  }

  /** The officer adopts a request, through a draft, as FLOW-ORG-03 does. */
  async function adoptRequest(
    designationId: string,
    version = 1,
    requestDefinition: object = DEFINITION,
    entityType = ENTITY_TYPE
  ): Promise<string> {
    const draft = await prisma.proof_request_drafts.create({
      data: {
        createdBy: ids.proposer,
        designationId,
        entityType,
        requestDefinition,
        purpose: 'To confirm who represents the company.',
        agreementReference: 'AGR-1',
        reviewedBy: 'Tech Lead',
        reviewedAt: new Date('2027-01-04')
      }
    });
    await prisma.proof_request_drafts.update({ where: { id: draft.id }, data: { status: 'ADOPTED' } });
    const adopted = await prisma.adopted_proof_requests.create({
      data: {
        ...audit(),
        designationId,
        entityType,
        version,
        requestDefinition,
        purpose: 'To confirm who represents the company.',
        draftId: draft.id,
        adoptedBy: ids.officer,
        adoptedAt: new Date()
      }
    });
    return adopted.id;
  }

  /** The officer adopts an SD-JWT credential template for the entity type (C2, ADR-003). */
  const adoptTemplate = (designationId: string, entityType = ENTITY_TYPE): Promise<{ id: string }> =>
    prisma.adopted_credential_templates.create({
      data: {
        ...audit(),
        designationId,
        entityType,
        credentialTemplateId,
        vct: 'https://credentials.ndi.bt/company-registration',
        templateDefinition: { vct: 'https://credentials.ndi.bt/company-registration', claims: ['registrationNumber'] },
        adoptedBy: ids.officer,
        adoptedAt: new Date()
      },
      select: { id: true }
    });

  const authorise = (designationId: string, principalUserId = ids.principal): Promise<{ id: string }> =>
    prisma.adoption_authorisations.create({
      data: {
        ...audit(),
        designationId,
        entityType: ENTITY_TYPE,
        principalUserId,
        permittedPurpose: 'Entity onboarding',
        grantedBy: ids.officer,
        grantedAt: new Date()
      }
    });

  const withdrawn = (): Record<string, unknown> => ({
    status: 'WITHDRAWN',
    withdrawnBy: ids.officer,
    withdrawnAt: new Date()
  });

  /** Every condition holds for the entity type. */
  async function ready(): Promise<{ designationId: string; adoptedId: string; authorisationId: string }> {
    const designationId = await activeDesignation();
    await adoptTemplate(designationId);
    const adoptedId = await adoptRequest(designationId);
    const { id: authorisationId } = await authorise(designationId);
    return { designationId, adoptedId, authorisationId };
  }

  const conditionsOf = async (lookup = lookupWith()): Promise<string[]> => {
    const found = await lookup.find(ENTITY_TYPE);
    return 'unmet' in found ? found.unmet.map((item) => item.condition) : [];
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.user.createMany({
      data: [
        { id: ids.proposer, email: `proposer-${ids.proposer}@ndi.bt`, isEmailVerified: true },
        { id: ids.approver, email: `approver-${ids.approver}@ndi.bt`, isEmailVerified: true },
        { id: ids.officer, email: `officer-${ids.officer}@agency.bt`, isEmailVerified: true },
        { id: ids.principal, email: PRINCIPAL_EMAIL, isEmailVerified: true },
        { id: ids.other, email: `other-${ids.other}@agency.bt`, isEmailVerified: true }
      ]
    });
    await prisma.organisation.create({ data: { id: ids.authority, name: 'Royal Registry', ...audit() } });
    await prisma.org_agents.create({ data: { orgId: ids.authority, orgDid: DID, ...audit() } });
    await prisma.organisation.create({ data: { id: templateHost, name: 'Template host', ...audit() } });
    const hostAgent = await prisma.org_agents.create({ data: { orgId: templateHost, ...audit() } });
    const issuer = await prisma.oidc_issuer.create({
      data: {
        createdBy: ids.officer,
        publicIssuerId: `issuer-${templateHost}`,
        metadata: {},
        authorizationServerUrl: 'https://auth.example',
        orgAgentId: hostAgent.id,
        orgId: templateHost
      }
    });
    ({ id: credentialTemplateId } = await prisma.credential_templates.create({
      data: {
        name: 'Company registration',
        format: 'sd_jwt',
        attributes: {},
        appearance: {},
        issuerId: issuer.id,
        signerOption: 'DID'
      }
    }));
    // The platform's audit chain, which refusals are written to.
    if (!(await prisma.organisation.findFirst({ where: { name: 'Platform-admin' } }))) {
      await prisma.organisation.create({ data: { name: 'Platform-admin', ...audit() } });
    }
    ({ id: verifierRoleId } = await prisma.org_roles.upsert({
      where: { name: 'verifier' },
      update: {},
      create: { name: 'verifier', description: 'Verifier' }
    }));
  });

  beforeEach(async () => {
    process.env.MARKETPLACE_ENABLED = 'true';
    await prisma.$executeRawUnsafe(
      'TRUNCATE "adoption_authorisations", "adopted_proof_requests", "proof_request_drafts", ' +
        '"foundational_designation_scopes", "foundational_designations" CASCADE'
    );
    await prisma.user_org_roles.deleteMany({ where: { orgId: ids.authority } });
    await prisma.user_org_roles.createMany({
      data: [ids.principal, ids.other].map((userId) => ({ userId, orgId: ids.authority, orgRoleId: verifierRoleId }))
    });
    await usePrimaryDid(DID);
    alerts.issuingIdentityChanged.mockReset();
    features = { verification: true, issuance: true, schemaCreate: true };
    principalEmail = PRINCIPAL_EMAIL;
    sent = [];
    logs = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logs.mockRestore();
    warnings.mockRestore();
  });

  afterAll(async () => {
    delete process.env.MARKETPLACE_ENABLED;
    await prisma?.$executeRawUnsafe(
      'TRUNCATE "adoption_authorisations", "adopted_proof_requests", "proof_request_drafts", ' +
        '"foundational_designation_scopes", "foundational_designations" CASCADE'
    );
    await prisma?.user_org_roles.deleteMany({ where: { orgId: ids.authority } });
    await prisma?.credential_templates.deleteMany({ where: { issuer: { orgId: templateHost } } });
    await prisma?.oidc_issuer.deleteMany({ where: { orgId: templateHost } });
    await prisma?.org_agents.deleteMany({ where: { orgId: { in: [ids.authority, templateHost] } } });
    await prisma?.organisation.deleteMany({ where: { id: { in: [ids.authority, templateHost] } } });
    await prisma?.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await prisma?.$disconnect();
  });

  describe('the lookup (P3)', () => {
    it('finds the authority and its adopted proof request when all five conditions hold', async () => {
      const { designationId, adoptedId, authorisationId } = await ready();

      expect(await lookupWith().find(ENTITY_TYPE)).toEqual({
        supported: true,
        issuer: {
          designationId,
          orgId: ids.authority,
          publishingDid: DID,
          entityType: ENTITY_TYPE,
          credentialTypes: ['FOUNDATIONAL']
        },
        proofRequest: {
          id: adoptedId,
          designationId,
          entityType: ENTITY_TYPE,
          version: 1,
          requestDefinition: DEFINITION,
          purpose: 'To confirm who represents the company.'
        },
        authorisationId
      });
    });

    it('C2: no credential template adopted, one adopted for another entity type, or the adopted one withdrawn', async () => {
      const designationId = await activeDesignation([ENTITY_TYPE, 'partnership']);
      await adoptRequest(designationId);
      await authorise(designationId);
      expect(await lookupWith().find(ENTITY_TYPE)).toEqual({
        supported: false,
        entityType: ENTITY_TYPE,
        unmet: [{ condition: 'C2', reason: expect.stringContaining('credential template') }]
      });

      await adoptTemplate(designationId, 'partnership');
      expect(await conditionsOf()).toEqual(['C2']);

      const { id } = await adoptTemplate(designationId);
      expect(await conditionsOf()).toEqual([]);
      await prisma.adopted_credential_templates.update({ where: { id }, data: withdrawn() });
      expect(await conditionsOf()).toEqual(['C2']);
    });

    it('C2: a template adopted under a designation since withdrawn does not count for the new one', async () => {
      const { designationId: old } = await ready();
      await prisma.foundational_designations.update({
        where: { id: old },
        data: {
          status: 'WITHDRAWN',
          withdrawnAt: new Date(),
          withdrawnBy: ids.approver,
          withdrawReason: 'WITHDRAWN_BY_NDI',
          reason: 'Superseded'
        }
      });
      const designationId = await activeDesignation();
      await adoptRequest(designationId);
      await authorise(designationId);

      expect(await conditionsOf()).toEqual(['C2']);
    });

    it('C1: no designation, one covering only another entity type, or the one covering it withdrawn', async () => {
      expect(await conditionsOf()).toEqual(['C1']);

      await activeDesignation(['partnership']);
      expect(await conditionsOf()).toEqual(['C1']);

      const { designationId } = await ready();
      expect(await conditionsOf()).toEqual([]);
      await prisma.foundational_designations.update({
        where: { id: designationId },
        data: {
          status: 'WITHDRAWN',
          withdrawnAt: new Date(),
          withdrawnBy: ids.approver,
          withdrawReason: 'WITHDRAWN_BY_NDI',
          reason: 'Superseded'
        }
      });
      expect(await conditionsOf()).toEqual(['C1']);
    });

    it('C3: no proof request adopted, or the adopted one withdrawn', async () => {
      const designationId = await activeDesignation();
      await adoptTemplate(designationId);
      await authorise(designationId);
      expect(await conditionsOf()).toEqual(['C3']);

      const adoptedId = await adoptRequest(designationId);
      expect(await conditionsOf()).toEqual([]);
      await prisma.adopted_proof_requests.update({ where: { id: adoptedId }, data: withdrawn() });
      expect(await conditionsOf()).toEqual(['C3']);
    });

    it('C4: no authorisation, or one withdrawn', async () => {
      const designationId = await activeDesignation();
      await adoptTemplate(designationId);
      await adoptRequest(designationId);
      expect(await conditionsOf()).toEqual(['C4']);

      const { id } = await authorise(designationId);
      await prisma.adoption_authorisations.update({ where: { id }, data: withdrawn() });
      expect(await conditionsOf()).toEqual(['C4']);
    });

    it('C4: the principal removed from the authority, another account authorised, or no principal configured', async () => {
      const designationId = await activeDesignation();
      await adoptTemplate(designationId);
      await adoptRequest(designationId);
      const { id } = await authorise(designationId);

      await prisma.user_org_roles.deleteMany({ where: { orgId: ids.authority, userId: ids.principal } });
      expect(await conditionsOf()).toEqual(['C4']);

      await prisma.adoption_authorisations.update({ where: { id }, data: withdrawn() });
      await authorise(designationId, ids.other);
      expect(await conditionsOf()).toEqual(['C4']);

      principalEmail = null;
      const found = await lookupWith().find(ENTITY_TYPE);
      expect(found).toMatchObject({
        supported: false,
        unmet: [{ condition: 'C4', reason: expect.stringContaining('not configured') }]
      });
    });

    it('C5: the authority without the verification entitlement; an unreadable marketplace is unavailable, not unsupported', async () => {
      await ready();
      features = { verification: false };
      expect(await conditionsOf()).toEqual(['C5']);

      features = new Error('The marketplace did not answer in time');
      await expect(lookupWith().find(ENTITY_TYPE)).rejects.toBeInstanceOf(IssuerLookupUnavailableError);
    });

    it('C5: does not apply where no marketplace is run', async () => {
      await ready();
      delete process.env.MARKETPLACE_ENABLED;
      features = new Error('no marketplace');

      expect(await lookupWith().find(ENTITY_TYPE)).toMatchObject({ supported: true });
    });

    it('reports every condition that fails, not only the first', async () => {
      await activeDesignation();
      features = {};

      expect(await conditionsOf()).toEqual(['C2', 'C3', 'C4', 'C5']);
    });
  });

  describe('sending (step 4)', () => {
    const sender = (
      lookup = lookupWith(),
      principalGateway: PrincipalGateway | null = gateway
    ): AdoptedProofRequestSender => new AdoptedProofRequestSender(lookup, standing(), principalGateway);

    it('AC-05: sends the ACTIVE row as it was adopted, in the authority name, and nothing else', async () => {
      const { designationId, adoptedId } = await ready();
      const row = await prisma.adopted_proof_requests.findUniqueOrThrow({ where: { id: adoptedId } });

      const result = await sender().send(ENTITY_TYPE);

      expect(sent).toHaveLength(1);
      const [{ orgId, request }] = sent;
      expect(orgId).toBe(ids.authority);
      expect(Object.keys(request).sort()).toEqual([
        'comment',
        'expiresInSeconds',
        'goalCode',
        'presentationDefinition'
      ]);
      expect(JSON.stringify(request.presentationDefinition)).toBe(JSON.stringify(row.requestDefinition));
      expect(request.comment).toBe(row.purpose);
      expect(request.goalCode).toBe(DID);
      // E4, AC-04: five minutes, whatever the agent's deployment default is.
      expect(request.expiresInSeconds).toBe(300);
      expect(ADOPTED_PROOF_REQUEST_EXPIRES_IN_SECONDS).toBe(300);
      expect(result).toEqual({
        designationId,
        orgId: ids.authority,
        adoptedProofRequestId: adoptedId,
        version: 1,
        invitationUrl: 'https://agent.example/oob?x=1',
        deepLinkUrl: 'bhutanndi://oob',
        threadId: 'thread-1'
      });
    });

    it('logs which adoption record and version was used, and nothing of the request', async () => {
      const { adoptedId } = await ready();

      await sender().send(ENTITY_TYPE);

      const logged = logs.mock.calls.map(([message]) => String(message)).join('\n');
      expect(logged).toContain(`adopted proof request ${adoptedId} version 1`);
      expect(logged).not.toContain('idNumber');
      expect(logged).not.toContain(DID);
    });

    it('sends the new version once the old one is withdrawn and another adopted', async () => {
      const { designationId, adoptedId } = await ready();
      await prisma.adopted_proof_requests.update({ where: { id: adoptedId }, data: withdrawn() });
      const changed = { ...DEFINITION, id: 'representative-identity-2' };
      const second = await adoptRequest(designationId, 2, changed);

      expect(await sender().send(ENTITY_TYPE)).toMatchObject({ adoptedProofRequestId: second, version: 2 });
      expect(sent[0].request.presentationDefinition).toEqual(changed);
    });

    it('a withdrawn proof request or authorisation stops the send (E1)', async () => {
      const { adoptedId, authorisationId } = await ready();
      await prisma.adoption_authorisations.update({ where: { id: authorisationId }, data: withdrawn() });

      await expect(sender().send(ENTITY_TYPE)).rejects.toMatchObject({
        name: 'EntityTypeNotSupportedError',
        unmet: [expect.objectContaining({ condition: 'C4' })]
      });

      await prisma.adopted_proof_requests.update({ where: { id: adoptedId }, data: withdrawn() });
      await expect(sender().send(ENTITY_TYPE)).rejects.toBeInstanceOf(EntityTypeNotSupportedError);
      expect(sent).toEqual([]);
    });

    it('AC-05: refuses, before sending, a definition the gateway would change, naming the parts and not their values', async () => {
      const { designationId, adoptedId } = await ready();
      await prisma.adopted_proof_requests.update({ where: { id: adoptedId }, data: withdrawn() });
      const [descriptor] = DEFINITION.input_descriptors;
      const unsendable = {
        ...DEFINITION,
        format: { ldp_vp: { proof_type: ['Ed25519Signature2018'] } },
        input_descriptors: [
          {
            ...descriptor,
            constraints: { fields: [{ path: ['$.credentialSubject.idNumber'], optional: true, name: 'ID number' }] }
          }
        ]
      };
      const second = await adoptRequest(designationId, 2, unsendable);

      const refused = sender().send(ENTITY_TYPE);

      await expect(refused).rejects.toBeInstanceOf(AdoptedProofRequestNotSendableError);
      await expect(refused).rejects.toMatchObject({
        adoptedProofRequestId: second,
        version: 2,
        // jsonb keeps its own key order, so only the set of parts is fixed.
        parts: expect.arrayContaining([
          'format',
          'input_descriptors[0].constraints.fields[0].optional',
          'input_descriptors[0].constraints.fields[0].name'
        ])
      });
      await expect(refused).rejects.toMatchObject({ parts: { length: 3 } });
      expect(sent).toEqual([]);
      const warned = warnings.mock.calls.map(([message]) => String(message)).join('\n');
      expect(warned).toContain(`adopted proof request ${second} version 2`);
      expect(warned).toContain('input_descriptors[0].constraints.fields[0].optional');
      expect(warned).not.toContain('Ed25519Signature2018');
      expect(warned).not.toContain('ID number');
    });

    it('sends nothing once the adopted credential template is withdrawn', async () => {
      const { designationId } = await ready();
      await prisma.adopted_credential_templates.updateMany({ where: { designationId }, data: withdrawn() });

      await expect(sender().send(ENTITY_TYPE)).rejects.toBeInstanceOf(EntityTypeNotSupportedError);
      expect(sent).toEqual([]);
    });

    it('sends nothing when the service principal is not configured', async () => {
      await ready();

      await expect(sender(lookupWith(), null).send(ENTITY_TYPE)).rejects.toBeInstanceOf(PrincipalNotConfiguredError);
    });
  });

  describe('a changed issuing identity (E10)', () => {
    const send = (): Promise<unknown> =>
      new AdoptedProofRequestSender(lookupWith(), standing(), gateway).send(ENTITY_TYPE);

    it.each([
      ['another did:ethr', 'did:ethr:0x2222222222222222222222222222222222222222'],
      ['a DID of another method', 'did:indy:bcovrin:abc'],
      ['no primary DID', null]
    ])('AC-08a: refuses before sending when the authority now has %s', async (_name, orgDid) => {
      const { designationId } = await ready();
      await usePrimaryDid(orgDid);

      await expect(send()).rejects.toBeInstanceOf(IssuingIdentityChangedError);

      expect(sent).toHaveLength(0);
      expect(await refusalsAndResumptions(designationId)).toEqual(['DESIGNATION_REQUESTS_REFUSED']);
      expect(alerts.issuingIdentityChanged).toHaveBeenCalledTimes(1);
      const row = await prisma.foundational_designations.findUniqueOrThrow({ where: { id: designationId } });
      expect(row).toMatchObject({ status: 'ACTIVE', publishingDid: DID });
    });

    it('records and alerts once however many requests are refused, and again after a restore', async () => {
      const { designationId } = await ready();
      await usePrimaryDid('did:ethr:0x2222222222222222222222222222222222222222');
      await expect(send()).rejects.toBeInstanceOf(IssuingIdentityChangedError);
      await expect(send()).rejects.toBeInstanceOf(IssuingIdentityChangedError);
      expect(alerts.issuingIdentityChanged).toHaveBeenCalledTimes(1);

      await usePrimaryDid(DID);
      await send();
      await send();
      expect(sent).toHaveLength(2);
      expect(await refusalsAndResumptions(designationId)).toEqual([
        'DESIGNATION_REQUESTS_REFUSED',
        'DESIGNATION_REQUESTS_RESUMED'
      ]);

      await usePrimaryDid(null);
      await expect(send()).rejects.toBeInstanceOf(IssuingIdentityChangedError);
      expect(alerts.issuingIdentityChanged).toHaveBeenCalledTimes(2);
      expect(await refusalsAndResumptions(designationId)).toHaveLength(3);
    });

    it('records and alerts once when requests are refused at the same moment', async () => {
      const { designationId } = await ready();
      await usePrimaryDid(null);

      const results = await Promise.allSettled([send(), send(), send(), send()]);

      expect(results.every((result) => 'rejected' === result.status)).toBe(true);
      expect(await refusalsAndResumptions(designationId)).toEqual(['DESIGNATION_REQUESTS_REFUSED']);
      expect(alerts.issuingIdentityChanged).toHaveBeenCalledTimes(1);
    });

    it('still refuses when the alert cannot be sent', async () => {
      await ready();
      await usePrimaryDid(null);
      alerts.issuingIdentityChanged.mockRejectedValue(new Error('mail is down'));
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(send()).rejects.toBeInstanceOf(IssuingIdentityChangedError);

      expect(sent).toHaveLength(0);
      errors.mockRestore();
    });

    it('E9: the database refuses to delete a designated organisation', async () => {
      await ready();
      await prisma.org_agents.delete({ where: { orgId: ids.authority } });
      await prisma.user_org_roles.deleteMany({ where: { orgId: ids.authority } });

      await expect(prisma.organisation.delete({ where: { id: ids.authority } })).rejects.toMatchObject({
        code: 'P2003'
      });
      await prisma.org_agents.create({ data: { orgId: ids.authority, orgDid: DID, ...audit() } });
    });
  });
});
