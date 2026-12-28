/**
 * The designation register service, against a real, migrated PostgreSQL database.
 *
 * Skipped unless DESIGNATIONS_TEST_DB_URL is set. It TRUNCATES the tables it uses, so point it only at a
 * throwaway database (see designations.db.spec.ts for one way to make it).
 */
import { ConflictException, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { ResponseMessages } from '@credebl/common/response-messages';
import { PrismaService } from '@credebl/prisma-service';
import { randomBytes, randomUUID } from 'crypto';
import { OrganizationRepository } from '../../../repositories/organization.repository';
import { UserRepository } from '../../../../user/repositories/user.repository';
import { AgentServiceRepository } from '../../../../agent-service/src/repositories/agent-service.repository';
import { AnchoredIdentityCheck } from '../../organisation-invitations/organisation-invitations.adapters';
import { PrismaDesignationStore } from '../designations.repository';
import { DesignationsService } from '../designations.service';
import { RegisterInvitationDesignations } from '../invitation-designations.adapter';
import { ActivationOrchestrator } from '../activation-orchestrator';
import { PlatformDesignations } from '../platform-designations';
import { DesignationWithdrawalReason } from '../../organisation-invitations/organisation-invitations.types';
import {
  Designation,
  DesignationError,
  DesignationErrorCode,
  DesignationKind,
  DesignationStatus,
  DesignationWithdrawReason,
  HandoverNotifier
} from '../designations.types';

const url = process.env.DESIGNATIONS_TEST_DB_URL;

const SCOPE = [
  { entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' },
  { entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }
];
const PRINCIPAL = 'ndi-service@ndi.bt';
const ACTIVATION = { publishingDid: 'did:ethr:0x1234', didMethodAtActivation: 'ethr', trustRegistryEntryId: 7 };

(url ? describe : describe.skip)('designation register service — PostgreSQL', () => {
  let prisma: PrismaClient;
  let service: DesignationsService;
  let platform: PlatformDesignations;
  const activation = { submit: jest.fn() };
  // A1a: the handover email, recorded instead of sent; emailWorks decides what it answers.
  let emailWorks = true;
  const handoverEmails: string[] = [];
  // E12: the refusal emails, recorded the same way; refusalHangs stands for a mail server that never answers.
  const refusalEmails: Designation[] = [];
  let refusalHangs = false;
  const notifier: HandoverNotifier = {
    handoverSent: async (designation) => {
      handoverEmails.push(designation.id);
      return emailWorks;
    },
    refused: (designation) => {
      refusalEmails.push(designation);
      return refusalHangs ? new Promise<boolean>(() => undefined) : Promise.resolve(emailWorks);
    },
    handoverDeclined: async () => emailWorks
  };
  const ids = {
    root: randomUUID(),
    dorji: randomUUID(),
    pema: randomUUID(),
    outsider: randomUUID(),
    bare: randomUUID(),
    newOwner: randomUUID(),
    officer: randomUUID(),
    member: randomUUID(),
    adminRole: randomUUID(),
    ownerRole: randomUUID(),
    memberRole: randomUUID(),
    verifierRole: randomUUID(),
    principal: randomUUID(),
    adminOrg: randomUUID(),
    authority: randomUUID(),
    other: randomUUID()
  };

  const refused = async (work: Promise<unknown>, code: DesignationErrorCode): Promise<DesignationError> => {
    const error = await work.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(DesignationError);
    expect((error as DesignationError).code).toBe(code);
    return error as DesignationError;
  };

  const auditOf = async (subjectId: string): Promise<string[]> =>
    (
      await prisma.$queryRaw<{ action: string }[]>`
        SELECT "action" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`
    ).map((row) => row.action);

  const propose = (
    extra?: Record<string, unknown>,
    join?: Parameters<DesignationsService['propose']>[1]
  ): ReturnType<DesignationsService['propose']> =>
    service.propose(
      {
        kind: DesignationKind.EXISTING_ORGANISATION,
        proposedBy: ids.dorji,
        legalBasis: 'Companies Act of Bhutan 2016, section 4',
        scope: SCOPE,
        orgId: ids.authority,
        ...(DesignationKind.NEW_ORGANISATION === extra?.kind
          ? {}
          : { officialEmail: 'Official@Agency.bt ', officialName: ' Karma Wangmo ' }),
        ...(extra ?? {})
      },
      join
    );

  const kindEProposal = (): Parameters<PlatformDesignations['propose']>[1] => ({
    orgId: ids.authority,
    officialEmail: 'official@agency.bt',
    officialName: 'Karma Wangmo',
    legalBasis: 'Companies Act of Bhutan 2016, section 4',
    scope: SCOPE
  });

  /** A1a done: the official accepted the handover invitation, so they decide the designation (A2). */
  const handedOver = async (id: string): Promise<void> => {
    await prisma.org_invitations.updateMany({ where: { handoverOf: { some: { id } } }, data: { status: 'accepted' } });
  };
  const acceptAsOfficial: DesignationsService['accept'] = async (id, by, join) => {
    await handedOver(id);
    return service.accept(id, by, join);
  };
  const declineAsOfficial: DesignationsService['decline'] = async (id, by, reason, join) => {
    await handedOver(id);
    return service.decline(id, by, reason, join);
  };

  const accepted = async (extra: Record<string, unknown> = {}): Promise<string> => {
    const { id } = await propose(extra);
    await service.approve(id, ids.pema);
    await acceptAsOfficial(id, ids.officer);
    return id;
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "org_invitations", "user_identity_anchor", "user_org_roles", "org_roles", "organisation", "user" CASCADE'
    );
    await prisma.user.createMany({
      data: [
        { id: ids.root, email: 'root@ndi.bt', isEmailVerified: true, isRootAccount: true },
        { id: ids.dorji, email: 'dorji@ndi.bt', isEmailVerified: true },
        { id: ids.pema, email: 'pema@ndi.bt', isEmailVerified: true },
        { id: ids.outsider, email: 'outsider@ndi.bt', isEmailVerified: true },
        // The authority's officer is the official the Kind E proposals here name (D24).
        { id: ids.officer, email: 'official@agency.bt', isEmailVerified: true },
        { id: ids.member, email: 'member@agency.bt', isEmailVerified: true },
        { id: ids.bare, email: 'bare@ndi.bt', isEmailVerified: true },
        { id: ids.newOwner, email: 'new-owner@agency.bt', isEmailVerified: true },
        { id: ids.principal, email: PRINCIPAL, isEmailVerified: true }
      ]
    });
    await prisma.user_identity_anchor.createMany({
      data: [ids.dorji, ids.pema, ids.officer].map((userId) => ({
        userId,
        anchor: randomBytes(32),
        keyVersion: 'test-key',
        verifiedName: 'Test Person'
      }))
    });
    await prisma.org_roles.createMany({
      data: [
        { id: ids.adminRole, name: 'platform_admin', description: 'Platform Admin' },
        { id: ids.ownerRole, name: 'owner', description: 'Owner' },
        { id: ids.memberRole, name: 'member', description: 'Member' },
        { id: ids.verifierRole, name: 'verifier', description: 'Verifier' }
      ]
    });
    await prisma.organisation.createMany({
      data: [
        { id: ids.adminOrg, name: 'Platform-admin', createdBy: ids.root, lastChangedBy: ids.root },
        { id: ids.authority, name: 'Royal Registry', createdBy: ids.officer, lastChangedBy: ids.officer },
        { id: ids.other, name: 'Other Registry', createdBy: ids.officer, lastChangedBy: ids.officer }
      ]
    });
    await prisma.user_org_roles.createMany({
      data: [
        ...[ids.root, ids.dorji, ids.pema, ids.bare].map((userId) => ({
          userId,
          orgRoleId: ids.adminRole,
          orgId: ids.adminOrg
        })),
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.officer, orgRoleId: ids.ownerRole, orgId: ids.other },
        { userId: ids.newOwner, orgRoleId: ids.ownerRole, orgId: ids.authority },
        { userId: ids.member, orgRoleId: ids.memberRole, orgId: ids.authority }
      ]
    });
    const db = prisma as unknown as PrismaService;
    service = new DesignationsService(new PrismaDesignationStore(db), new AnchoredIdentityCheck(db), {
      email: PRINCIPAL
    });
    platform = new PlatformDesignations(
      service,
      new PrismaDesignationStore(db),
      notifier,
      activation as unknown as ActivationOrchestrator
    );
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE "foundational_designation_scopes", "foundational_designations", "org_invitations" CASCADE'
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe('activate', () => {
    it('submits for a Platform Admin with a confirmed identity, and for no one else', async () => {
      const { id } = await propose();
      activation.submit.mockReset().mockResolvedValue({ outcome: 'RETRY' });

      await refused(platform.activate(ids.outsider, id), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await refused(platform.activate(ids.bare, id), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect(activation.submit).not.toHaveBeenCalled();

      await platform.activate(ids.dorji, id);
      expect(activation.submit).toHaveBeenCalledWith(id, ids.dorji);
    });
  });

  describe('propose', () => {
    it('records a PENDING designation with its scope and an audit entry', async () => {
      const created = await propose();
      expect(created).toMatchObject({
        kind: 'EXISTING_ORGANISATION',
        status: 'PENDING',
        holderType: 'ORGANISATION',
        orgId: ids.authority,
        createdBy: ids.dorji,
        approvedBy: null
      });
      expect(created.scope).toEqual([...SCOPE].sort((a, b) => a.entityType.localeCompare(b.entityType)));
      expect(await auditOf(created.id)).toEqual(['DESIGNATION_PROPOSED']);
    });

    it('refuses anyone who is not a Platform Admin', async () => {
      await refused(propose({ proposedBy: ids.outsider }), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await refused(propose({ proposedBy: randomUUID() }), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it.each([
      ['Kind E without its organisation', { orgId: null }, DesignationErrorCode.ORGANISATION_REQUIRED],
      ['Kind N with an organisation', { kind: DesignationKind.NEW_ORGANISATION }, DesignationErrorCode.INVALID_REQUEST],
      ['an empty legal basis', { legalBasis: '   ' }, DesignationErrorCode.INVALID_REQUEST],
      ['an empty scope', { scope: [] }, DesignationErrorCode.INVALID_REQUEST],
      [
        'a scope pair twice',
        { scope: [SCOPE[0], { ...SCOPE[0], entityType: ` ${SCOPE[0].entityType} ` }] },
        DesignationErrorCode.INVALID_REQUEST
      ],
      [
        'a blank credential type',
        { scope: [{ entityType: 'X', credentialType: ' ' }] },
        DesignationErrorCode.INVALID_REQUEST
      ],
      ['an unknown kind', { kind: 'OTHER' }, DesignationErrorCode.INVALID_REQUEST]
    ])('refuses %s', async (_name, extra, code) => {
      await refused(propose(extra), code);
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it('refuses a scope of 11 distinct credential types, and counts a repeated one once (AC-24)', async () => {
      const pair = (n: number, entityType = `ENTITY_${n}`): { entityType: string; credentialType: string } => ({
        entityType,
        credentialType: `Credential${n}`
      });
      await refused(
        propose({ scope: Array.from({ length: 11 }, (_, n) => pair(n)) }),
        DesignationErrorCode.SCOPE_TOO_MANY_CREDENTIAL_TYPES
      );
      const ten = Array.from({ length: 10 }, (_, n) => pair(n));
      const created = await propose({ scope: [...ten, { entityType: 'ANOTHER', credentialType: 'Credential0' }] });
      expect(created.scope).toHaveLength(11);
    });
  });

  describe('Kind E: the official (D24)', () => {
    it('stores the official, the email lower-cased and both trimmed, and keeps them off the audit chain', async () => {
      const created = await propose();
      expect(created).toMatchObject({ officialEmail: 'official@agency.bt', officialName: 'Karma Wangmo' });
      expect(await service.get(created.id)).toMatchObject({ officialName: 'Karma Wangmo' });
      const [entry] = await prisma.$queryRaw<{ detail: Record<string, unknown> }[]>`
        SELECT "detail" FROM "audit_event" WHERE "subjectId" = ${created.id} AND "action" = 'DESIGNATION_PROPOSED'`;
      expect(entry.detail).toMatchObject({ kind: 'EXISTING_ORGANISATION', officialNamed: true });
      expect(JSON.stringify(entry.detail)).not.toMatch(/official@agency\.bt|karma|wangmo/i);
    });

    it('refuses a Kind E proposal with no official, or with an email that is not one', async () => {
      for (const officialEmail of [undefined, null, '']) {
        await refused(propose({ officialEmail }), DesignationErrorCode.OFFICIAL_REQUIRED);
      }
      for (const officialEmail of ['official', 'official@agency', 'a b@agency.bt', `${'x'.repeat(496)}@a.bt`, 42]) {
        await refused(propose({ officialEmail }), DesignationErrorCode.INVALID_REQUEST);
      }
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it('refuses a Kind E proposal without the name of the official, or with one blank or too long', async () => {
      for (const officialName of [undefined, null, '']) {
        await refused(propose({ officialName }), DesignationErrorCode.OFFICIAL_REQUIRED);
      }
      for (const officialName of ['   ', 'x'.repeat(501), 42]) {
        await refused(propose({ officialName }), DesignationErrorCode.INVALID_REQUEST);
      }
      expect(await prisma.foundational_designations.count()).toBe(0);
      expect((await propose({ officialName: 'ཀརྨ་དབང་མོ' })).officialName).toBe('ཀརྨ་དབང་མོ');
      expect((await propose({ officialName: 'x'.repeat(500) })).officialName).toHaveLength(500);
    });

    it('refuses the Platform Admin organisation, whose handover would leave no Platform Admin', async () => {
      const orgId = randomUUID();
      await prisma.organisation.create({
        data: {
          id: orgId,
          name: `Protected ${orgId.slice(0, 8)}`,
          isProtected: true,
          createdBy: ids.officer,
          lastChangedBy: ids.officer
        }
      });

      const error = await refused(propose({ orgId }), DesignationErrorCode.PROTECTED_ORGANISATION);

      expect(error.getStatus()).toBe(403);
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it('answers not found, not a database error, for an organisation that does not exist', async () => {
      const error = await refused(propose({ orgId: randomUUID() }), DesignationErrorCode.NOT_FOUND);

      expect(error.getStatus()).toBe(404);
      expect(await prisma.foundational_designations.count()).toBe(0);
    });

    it('refuses an official on a Kind N proposal, whose official is named on its invitation', async () => {
      await refused(
        propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null, officialEmail: 'official@agency.bt' }),
        DesignationErrorCode.INVALID_REQUEST
      );
      await refused(
        propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null, officialName: 'Karma Wangmo' }),
        DesignationErrorCode.INVALID_REQUEST
      );
    });
  });

  describe('Kind E: the question from the approver and the reply from the proposer (A1)', () => {
    it('records a question from a second Platform Admin and the reply from the proposer, changing nothing else', async () => {
      const { id } = await propose();

      const asked = await service.requestInformation(id, ids.pema, '  Which act gives them this mandate?  ');
      expect(asked).toMatchObject({
        status: 'PENDING',
        approvedBy: null,
        infoRequestedBy: ids.pema,
        infoRequest: 'Which act gives them this mandate?',
        infoResponse: null
      });

      const replied = await service.respondToInformationRequest(id, ids.dorji, 'Section 4 of the Companies Act.');
      expect(replied).toMatchObject({ infoResponse: 'Section 4 of the Companies Act.', approvedBy: null });
      expect(replied.infoRespondedAt).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_INFO_REQUESTED',
        'DESIGNATION_INFO_RESPONDED'
      ]);
    });

    it('lets a new question replace the last one and its reply', async () => {
      const { id } = await propose();
      await service.requestInformation(id, ids.pema, 'First question');
      await service.respondToInformationRequest(id, ids.dorji, 'First reply');

      expect(await service.requestInformation(id, ids.pema, 'Second question')).toMatchObject({
        infoRequest: 'Second question',
        infoRespondedAt: null,
        infoResponse: null
      });
    });

    it('AC-06: refuses the proposer asking about their own proposal, and logs it as a control failure', async () => {
      const { id } = await propose();
      await refused(service.requestInformation(id, ids.dorji, 'Why?'), DesignationErrorCode.SELF_APPROVAL);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_SELF_APPROVAL_REFUSED']);
      expect((await service.get(id)).infoRequest).toBeNull();
    });

    it('refuses the root account, anyone who is not a Platform Admin, and an unanchored admin', async () => {
      const { id } = await propose();
      await refused(service.requestInformation(id, ids.root, 'Why?'), DesignationErrorCode.ROOT_CANNOT_APPROVE);
      await refused(service.requestInformation(id, ids.outsider, 'Why?'), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await refused(service.requestInformation(id, ids.bare, 'Why?'), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect((await service.get(id)).infoRequest).toBeNull();
    });

    it('refuses a blank or overlong question or reply', async () => {
      const { id } = await propose();
      for (const question of ['   ', 'x'.repeat(2001), null]) {
        await refused(service.requestInformation(id, ids.pema, question), DesignationErrorCode.INVALID_REQUEST);
      }
      await service.requestInformation(id, ids.pema, 'Why?');
      await refused(service.respondToInformationRequest(id, ids.dorji, ' '), DesignationErrorCode.INVALID_REQUEST);
    });

    it('lets only the proposer reply, once, and only to an open question', async () => {
      const { id } = await propose();
      await refused(service.respondToInformationRequest(id, ids.dorji, 'Unasked'), DesignationErrorCode.WRONG_STATE);
      await service.requestInformation(id, ids.pema, 'Why?');
      await refused(
        service.respondToInformationRequest(id, ids.pema, 'Answering myself'),
        DesignationErrorCode.NOT_THE_PROPOSER
      );
      await service.respondToInformationRequest(id, ids.dorji, 'Because.');
      await refused(service.respondToInformationRequest(id, ids.dorji, 'Again'), DesignationErrorCode.WRONG_STATE);
    });

    it('ends questions at approval, leaving the last question and reply on the record', async () => {
      const { id } = await propose();
      await service.requestInformation(id, ids.pema, 'Why?');
      await service.approve(id, ids.pema);

      await refused(service.requestInformation(id, ids.pema, 'One more?'), DesignationErrorCode.WRONG_STATE);
      await refused(service.respondToInformationRequest(id, ids.dorji, 'Late'), DesignationErrorCode.WRONG_STATE);
      expect(await service.get(id)).toMatchObject({ infoRequest: 'Why?', infoResponse: null, approvedBy: ids.pema });
    });

    it('is not asked on a Kind N designation, or one that is withdrawn', async () => {
      const kindN = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await refused(service.requestInformation(kindN.id, ids.pema, 'Why?'), DesignationErrorCode.WRONG_STATE);

      const { id } = await propose();
      await service.withdraw(id, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.dorji,
        reason: 'Stale'
      });
      await refused(service.requestInformation(id, ids.pema, 'Why?'), DesignationErrorCode.WRONG_STATE);
    });

    it('refuses to delete a Platform Admin named on a designation only for asking the question', async () => {
      const { id } = await propose();
      await service.requestInformation(id, ids.pema, 'Why?');
      const users = new UserRepository(prisma as unknown as PrismaService, { error: jest.fn() } as unknown as Logger);

      const refusal = await users.deleteUserAndRelatedData(ids.pema).catch((error) => error);

      expect(refusal).toBeInstanceOf(ConflictException);
      expect(refusal.message).toMatch(/named on a foundational-issuer designation/);
      expect(await prisma.user.count({ where: { id: ids.pema } })).toBe(1);
    });
  });

  describe('the Platform Admin endpoints (PlatformDesignations)', () => {
    const proposal = {
      orgId: '',
      officialEmail: ' Official@Agency.bt',
      officialName: 'Karma Wangmo',
      legalBasis: 'Companies Act of Bhutan 2016, section 4',
      scope: SCOPE
    };
    const kindN = async (): Promise<string> =>
      (await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null })).id;

    it('proposes Kind E only, naming the official', async () => {
      const created = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
      expect(created).toMatchObject({
        kind: 'EXISTING_ORGANISATION',
        orgId: ids.authority,
        officialEmail: 'official@agency.bt',
        officialName: 'Karma Wangmo',
        createdBy: ids.dorji
      });
      await refused(
        platform.propose(ids.dorji, { ...proposal, orgId: ids.authority, officialEmail: '' }),
        DesignationErrorCode.OFFICIAL_REQUIRED
      );
      await refused(
        platform.propose(ids.dorji, { ...proposal, orgId: ids.authority, officialName: '' }),
        DesignationErrorCode.OFFICIAL_REQUIRED
      );
      await refused(
        platform.propose(ids.dorji, { ...proposal, orgId: '' }),
        DesignationErrorCode.ORGANISATION_REQUIRED
      );
    });

    it('E12: the second Platform Admin refuses with a reason; the proposer cannot, nor anyone once approved', async () => {
      refusalEmails.length = 0;
      const { id } = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
      await refused(platform.refuse(ids.dorji, id, 'Mine'), DesignationErrorCode.SELF_APPROVAL);
      await refused(platform.refuse(ids.pema, id, ' '), DesignationErrorCode.REASON_REQUIRED);
      expect(refusalEmails).toEqual([]);

      const refusal = await platform.refuse(ids.pema, id, 'No legal basis for marriages');
      expect(refusal).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'REFUSED',
        withdrawnBy: ids.pema,
        reason: 'No legal basis for marriages'
      });
      expect(refusalEmails).toEqual([refusal]);

      const approved = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
      await platform.approve(ids.pema, approved.id);
      await refused(platform.refuse(ids.root, approved.id, 'Late'), DesignationErrorCode.ROOT_CANNOT_APPROVE);
      await refused(platform.refuse(ids.pema, approved.id, 'Late'), DesignationErrorCode.WRONG_STATE);
      expect(refusalEmails).toHaveLength(1);
    });

    it('E12: a refusal stands when the email to the proposer does not go', async () => {
      emailWorks = false;
      try {
        const { id } = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
        expect((await platform.refuse(ids.pema, id, 'No')).status).toBe('WITHDRAWN');
        expect((await service.get(id)).withdrawReason).toBe('REFUSED');
      } finally {
        emailWorks = true;
      }
    });

    it('E12: the refusal is answered without waiting for a mail server that does not answer', async () => {
      refusalHangs = true;
      try {
        const { id } = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
        expect((await platform.refuse(ids.pema, id, 'No')).status).toBe('WITHDRAWN');
        expect(refusalEmails[refusalEmails.length - 1]?.id).toBe(id);
      } finally {
        refusalHangs = false;
      }
    });

    it('A3: a Platform Admin withdraws with a reason, before or after approval', async () => {
      const { id } = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
      await platform.approve(ids.pema, id);
      await refused(platform.withdraw(ids.outsider, id, 'Stale'), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      expect(await platform.withdraw(ids.dorji, id, 'Stale')).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'WITHDRAWN_BY_NDI',
        withdrawnBy: ids.dorji
      });
    });

    it('asks, replies and approves through the register, with its checks (AC-06)', async () => {
      const { id } = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
      await refused(platform.approve(ids.dorji, id), DesignationErrorCode.SELF_APPROVAL);
      await platform.requestInformation(ids.pema, id, 'Which section?');
      await platform.respondToInformationRequest(ids.dorji, id, 'Section 4.');
      expect(await platform.approve(ids.pema, id)).toMatchObject({ approvedBy: ids.pema, infoResponse: 'Section 4.' });
    });

    it('decides nothing about a Kind N designation, which is decided on its invitation', async () => {
      const id = await kindN();
      for (const call of [
        (): Promise<unknown> => platform.approve(ids.pema, id),
        (): Promise<unknown> => platform.refuse(ids.pema, id, 'No'),
        (): Promise<unknown> => platform.withdraw(ids.pema, id, 'No'),
        (): Promise<unknown> => platform.requestInformation(ids.pema, id, 'Why?'),
        (): Promise<unknown> => platform.respondToInformationRequest(ids.dorji, id, 'Because')
      ]) {
        await refused(call(), DesignationErrorCode.WRONG_STATE);
      }
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it('lets Platform Admins read and list both kinds, and nobody else', async () => {
      const kindE = await platform.propose(ids.dorji, { ...proposal, orgId: ids.authority });
      await kindN();

      expect(await platform.read(ids.pema, kindE.id)).toMatchObject({
        officialEmail: 'official@agency.bt',
        officialName: 'Karma Wangmo'
      });
      expect((await platform.list(ids.pema, {})).total).toBe(2);
      expect(await platform.list(ids.pema, { kind: DesignationKind.EXISTING_ORGANISATION })).toMatchObject({
        total: 1,
        items: [{ id: kindE.id }]
      });
      await refused(platform.read(ids.outsider, kindE.id), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await refused(platform.list(ids.officer, {}), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await refused(platform.read(ids.pema, randomUUID()), DesignationErrorCode.NOT_FOUND);
    });
  });

  describe('Kind E: the handover invitation (A1a, S8)', () => {
    const OFFICIAL = 'official@agency.bt';

    const invitationsOf = (orgId: string = ids.authority): ReturnType<PrismaClient['org_invitations']['findMany']> =>
      prisma.org_invitations.findMany({ where: { orgId }, orderBy: { createDateTime: 'asc' } });

    const memberInvitation = async (
      email: string,
      orgId: string = ids.authority,
      status: 'pending' | 'accepted' | 'rejected' = 'pending'
    ): Promise<string> =>
      (
        await prisma.org_invitations.create({
          data: {
            createdBy: ids.officer,
            lastChangedBy: ids.officer,
            userId: ids.officer,
            orgId,
            status,
            orgRoles: [ids.memberRole],
            email
          }
        })
      ).id;

    const auditDetailsOf = async (subjectId: string): Promise<{ action: string; detail: unknown }[]> =>
      prisma.$queryRaw<{ action: string; detail: unknown }[]>`
        SELECT "action", "detail" FROM "audit_event" WHERE "subjectId" = ${subjectId} ORDER BY "seq"`;

    beforeEach(async () => {
      await prisma.$executeRawUnsafe('TRUNCATE "org_invitations" CASCADE');
      emailWorks = true;
      handoverEmails.length = 0;
    });

    it('sends the official an OWNER invitation on approval, from the approver, recorded on the designation', async () => {
      const { id } = await propose();
      const approved = await service.approve(id, ids.pema);

      const [invitation, ...others] = await invitationsOf();
      expect(others).toEqual([]);
      expect(invitation).toMatchObject({
        email: OFFICIAL,
        status: 'pending',
        orgRoles: [ids.ownerRole],
        userId: ids.pema,
        createdBy: ids.pema
      });
      expect(approved.handoverInvitationId).toBe(invitation.id);
      expect(await auditDetailsOf(invitation.id)).toEqual([
        { action: 'ORG_MEMBER_INVITATION_SENT', detail: { orgRoleIds: [ids.ownerRole], designationId: id } }
      ]);
      expect((await auditDetailsOf(id)).find((entry) => 'DESIGNATION_APPROVED' === entry.action)?.detail).toEqual({
        proposedBy: ids.dorji,
        handoverInvitationId: invitation.id
      });
    });

    it('revokes an earlier pending invitation to the official first, and invites a member too', async () => {
      const earlier = await memberInvitation('Member@Agency.bt');
      const someoneElse = await memberInvitation('someone@agency.bt');
      const elsewhere = await memberInvitation('member@agency.bt', ids.other);
      const { id } = await propose({ officialEmail: 'member@agency.bt' });

      const approved = await service.approve(id, ids.pema);

      const left = await prisma.org_invitations.findMany({ select: { id: true } });
      expect(left.map((row) => row.id).sort()).toEqual([someoneElse, elsewhere, approved.handoverInvitationId].sort());
      expect(await auditDetailsOf(earlier)).toEqual([
        { action: 'ORG_MEMBER_INVITATION_REVOKED', detail: { designationId: id } }
      ]);
    });

    it('leaves an invitation the official already accepted or declined, and sends the handover', async () => {
      const accepted = await memberInvitation(OFFICIAL, ids.authority, 'accepted');
      const declined = await memberInvitation('Official@Agency.bt', ids.authority, 'rejected');
      const { id } = await propose();

      const approved = await service.approve(id, ids.pema);

      const statuses = new Map((await invitationsOf()).map((row) => [row.id, row.status]));
      expect(statuses).toEqual(
        new Map([
          [accepted, 'accepted'],
          [declined, 'rejected'],
          [approved.handoverInvitationId, 'pending']
        ])
      );
      expect(await auditDetailsOf(accepted)).toEqual([]);
      expect(await auditDetailsOf(declined)).toEqual([]);
    });

    it('leaves another designation’s handover alone, and sends its own', async () => {
      const first = await service.approve((await propose()).id, ids.pema);
      const second = await service.approve((await propose()).id, ids.pema);

      expect(second.handoverInvitationId).not.toBe(first.handoverInvitationId);
      expect((await invitationsOf()).map((row) => [row.id, row.status])).toEqual([
        [first.handoverInvitationId, 'pending'],
        [second.handoverInvitationId, 'pending']
      ]);
    });

    it('sends nothing for Kind N, or when the approval is refused', async () => {
      const kindN = await service.approve(
        (await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null })).id,
        ids.pema
      );
      expect(kindN.handoverInvitationId).toBeNull();

      const { id } = await propose();
      await refused(service.approve(id, ids.dorji), DesignationErrorCode.SELF_APPROVAL);
      await refused(service.approve(id, ids.root), DesignationErrorCode.ROOT_CANNOT_APPROVE);
      expect(await prisma.org_invitations.count()).toBe(0);
      expect((await service.get(id)).handoverInvitationId).toBeNull();
    });

    it('is known to the member invitation routes as a handover, which they cannot revoke', async () => {
      const organisations = new OrganizationRepository(
        prisma as unknown as PrismaService,
        { error: jest.fn() } as never,
        {} as never
      );
      const member = await memberInvitation('someone@agency.bt');
      const { handoverInvitationId } = await service.approve((await propose()).id, ids.pema);

      await expect(organisations.isHandoverInvitation(handoverInvitationId)).resolves.toBe(true);
      await expect(organisations.isHandoverInvitation(member)).resolves.toBe(false);
    });

    it('A3 revokes a handover invitation still pending, so it can no longer be accepted', async () => {
      const { id } = await propose();
      const { handoverInvitationId } = await service.approve(id, ids.pema);

      const withdrawn = await platform.withdraw(ids.dorji, id, 'The official has changed');

      expect(withdrawn.status).toBe(DesignationStatus.WITHDRAWN);
      expect(await prisma.org_invitations.count()).toBe(0);
      expect((await service.get(id)).handoverInvitationId).toBeNull();
      expect((await auditDetailsOf(handoverInvitationId)).map((entry) => entry.action)).toEqual([
        'ORG_MEMBER_INVITATION_SENT',
        'ORG_MEMBER_INVITATION_REVOKED'
      ]);
      expect((await auditDetailsOf(id)).find((entry) => 'DESIGNATION_WITHDRAWN' === entry.action)?.detail).toEqual({
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        reason: 'The official has changed',
        orgId: ids.authority,
        handoverInvitationRevoked: true
      });
    });

    it('A3 leaves an answered handover invitation as it is', async () => {
      const { id } = await propose();
      const { handoverInvitationId } = await service.approve(id, ids.pema);
      await prisma.org_invitations.update({ where: { id: handoverInvitationId }, data: { status: 'accepted' } });

      await platform.withdraw(ids.pema, id, 'No longer needed');

      expect((await invitationsOf()).map((row) => [row.id, row.status])).toEqual([[handoverInvitationId, 'accepted']]);
      expect((await service.get(id)).handoverInvitationId).toBe(handoverInvitationId);
    });

    it('emails the official once approved, and reports an email that did not go', async () => {
      const sent = await platform.approve(ids.pema, (await platform.propose(ids.dorji, kindEProposal())).id);
      expect(sent.handoverEmailSent).toBe(true);
      emailWorks = false;
      const notSent = await platform.approve(ids.pema, (await platform.propose(ids.dorji, kindEProposal())).id);

      expect(notSent.handoverEmailSent).toBe(false);
      expect(handoverEmails).toEqual([sent.id, notSent.id]);
      expect(await prisma.org_invitations.count({ where: { status: 'pending' } })).toBe(2);
    });

    it('sends the email again only while the designation and its invitation are pending', async () => {
      const { id } = await platform.propose(ids.dorji, kindEProposal());
      await refused(platform.resendHandover(ids.pema, id), DesignationErrorCode.WRONG_STATE);
      const { handoverInvitationId } = await platform.approve(ids.pema, id);
      handoverEmails.length = 0;

      await refused(platform.resendHandover(ids.outsider, id), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      emailWorks = false;
      await expect(platform.resendHandover(ids.dorji, id)).resolves.toEqual({ emailSent: false });
      emailWorks = true;
      await expect(platform.resendHandover(ids.bare, id)).resolves.toEqual({ emailSent: true });
      expect(handoverEmails).toEqual([id, id]);

      await prisma.org_invitations.update({ where: { id: handoverInvitationId }, data: { status: 'rejected' } });
      await refused(platform.resendHandover(ids.pema, id), DesignationErrorCode.WRONG_STATE);
      await prisma.org_invitations.update({ where: { id: handoverInvitationId }, data: { status: 'pending' } });
      await platform.withdraw(ids.pema, id, 'Stale');
      await refused(platform.resendHandover(ids.pema, id), DesignationErrorCode.WRONG_STATE);
      expect(handoverEmails).toEqual([id, id]);
    });
  });

  describe('identity anchor (ADR-001)', () => {
    it('refuses an unanchored account to propose, approve or accept', async () => {
      await refused(propose({ proposedBy: ids.bare }), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      const { id } = await propose();
      await refused(service.approve(id, ids.bare), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      // The unanchored owner is the official here, so the identity check is what refuses them.
      const named = await propose({ officialEmail: 'new-owner@agency.bt' });
      await service.approve(named.id, ids.pema);
      await refused(acceptAsOfficial(named.id, ids.newOwner), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect((await service.get(named.id)).acceptedBy).toBeNull();
    });
  });

  describe('approve', () => {
    it('lets a second Platform Admin approve, and records who and when', async () => {
      const { id } = await propose();
      const approved = await service.approve(id, ids.pema);
      expect(approved).toMatchObject({ status: 'PENDING', approvedBy: ids.pema });
      expect(approved.approvedAt).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED']);
    });

    it('refuses the proposer, and keeps the refusal in the audit log (AC-06)', async () => {
      const { id } = await propose();
      await refused(service.approve(id, ids.dorji), DesignationErrorCode.SELF_APPROVAL);
      expect((await service.get(id)).approvedBy).toBeNull();
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_SELF_APPROVAL_REFUSED']);
    });

    it('refuses the NDI root account, a non-admin, and a second approval', async () => {
      const { id } = await propose();
      await refused(service.approve(id, ids.root), DesignationErrorCode.ROOT_CANNOT_APPROVE);
      await refused(service.approve(id, ids.outsider), DesignationErrorCode.NOT_A_PLATFORM_ADMIN);
      await service.approve(id, ids.pema);
      await refused(service.approve(id, ids.pema), DesignationErrorCode.WRONG_STATE);
    });

    it('does not wait on the caller’s audit lock when a joined self-approval is refused', async () => {
      let elapsed = Infinity;
      await prisma
        .$transaction(async (tx) => {
          const { id } = await propose({}, { tx: tx as never });
          const started = Date.now();
          await refused(service.approve(id, ids.dorji, { tx: tx as never }), DesignationErrorCode.SELF_APPROVAL);
          elapsed = Date.now() - started;
          throw new Error('caller rolls back');
        })
        .catch(() => undefined);
      expect(elapsed).toBeLessThan(2000);
    }, 15000);

    it('refuses an unknown designation', async () => {
      await refused(service.approve(randomUUID(), ids.pema), DesignationErrorCode.NOT_FOUND);
    });
  });

  describe('accept', () => {
    it('needs approval first', async () => {
      const { id } = await propose();
      await refused(acceptAsOfficial(id, ids.officer), DesignationErrorCode.NOT_APPROVED);
    });

    it('needs an owner of the organisation', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      await refused(acceptAsOfficial(id, ids.member), DesignationErrorCode.NOT_AN_OWNER);
      await refused(acceptAsOfficial(id, ids.outsider), DesignationErrorCode.NOT_AN_OWNER);
      const { designation: accepted } = await acceptAsOfficial(id, ids.officer);
      expect(accepted).toMatchObject({ acceptedBy: ids.officer });
      await refused(acceptAsOfficial(id, ids.officer), DesignationErrorCode.WRONG_STATE);
      expect(await auditOf(id)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_APPROVED',
        'DESIGNATION_ACCEPTED',
        'DESIGNATION_NDI_ACCESS_GRANTED'
      ]);
    });

    it.each([
      [
        'for VERIFIER and another role',
        (): Record<string, unknown> => ({ orgRoles: [ids.verifierRole, ids.memberRole] })
      ],
      ['to the address in another case', (): Record<string, unknown> => ({ email: PRINCIPAL.toUpperCase() })]
    ])('still issues it when a pending invitation is %s, which step 4 cannot accept', async (_what, extra) => {
      await prisma.org_invitations.create({
        data: {
          email: PRINCIPAL,
          userId: ids.officer,
          orgId: ids.authority,
          orgRoles: [ids.verifierRole],
          status: 'pending',
          createdBy: ids.officer,
          lastChangedBy: ids.officer,
          ...extra()
        }
      });
      const { id } = await propose();
      await service.approve(id, ids.pema);

      const { invitationId } = await acceptAsOfficial(id, ids.officer);

      expect(invitationId).not.toBeNull();
      expect(await prisma.org_invitations.findUniqueOrThrow({ where: { id: invitationId } })).toMatchObject({
        email: PRINCIPAL,
        orgRoles: [ids.verifierRole],
        status: 'pending'
      });
    });

    it("issues NDI's principal a VERIFIER invitation from the owner, in the same change (A2, S5)", async () => {
      const id = await accepted();
      const grants = await prisma.org_invitations.findMany({ where: { orgId: ids.authority, email: PRINCIPAL } });
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        email: PRINCIPAL,
        userId: ids.officer,
        createdBy: ids.officer,
        status: 'pending',
        orgRoles: [ids.verifierRole]
      });
      const [entry] = await prisma.$queryRaw<{ principalId: string; action: string }[]>`
        SELECT "principalId", "action" FROM "audit_event" WHERE "subjectId" = ${grants[0].id}`;
      expect(entry).toEqual({ principalId: ids.authority, action: 'ORG_MEMBER_INVITATION_SENT' });
      // A second designation for the same organisation reuses the grant rather than inviting twice.
      const again = await accepted();
      expect(again).not.toBe(id);
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL, orgId: ids.authority } })).toBe(1);
    });

    it('records nothing, not even the acceptance, for an unanchored owner (AC-14a)', async () => {
      const { id } = await propose({ officialEmail: 'new-owner@agency.bt' });
      await service.approve(id, ids.pema);
      await refused(acceptAsOfficial(id, ids.newOwner), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      expect((await service.get(id)).acceptedBy).toBeNull();
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL } })).toBe(0);
    });

    it('waits for a Kind N organisation to be linked, then links it once', async () => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await service.approve(id, ids.pema);
      await refused(acceptAsOfficial(id, ids.officer), DesignationErrorCode.ORGANISATION_REQUIRED);
      const linked = await service.linkOrganisation(id, ids.authority, ids.officer);
      expect(linked.orgId).toBe(ids.authority);
      await refused(service.linkOrganisation(id, ids.other, ids.officer), DesignationErrorCode.WRONG_STATE);
      await acceptAsOfficial(id, ids.officer);
    });

    it('does not link a Kind E designation', async () => {
      const { id } = await propose();
      await refused(service.linkOrganisation(id, ids.other, ids.officer), DesignationErrorCode.WRONG_STATE);
    });
  });

  describe('activate', () => {
    it('refuses until approved and accepted (E1)', async () => {
      const { id } = await propose();
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.NOT_APPROVED);
      await service.approve(id, ids.pema);
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it("refuses an accepted designation whose owner's grant is gone, and adds no member itself (E1, AC-11)", async () => {
      const id = await accepted();
      await prisma.org_invitations.updateMany({ where: { email: PRINCIPAL }, data: { status: 'rejected' } });
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.NOT_ACCEPTED);
      expect((await service.get(id)).status).toBe('PENDING');
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL, status: 'pending' } })).toBe(0);
      expect(await prisma.user_org_roles.count({ where: { orgId: ids.authority, orgRoleId: ids.verifierRole } })).toBe(
        0
      );
    });

    it('activates, recording what was observed and who proposed, approved and accepted it', async () => {
      const id = await accepted();
      const active = await service.activate(id, { ...ACTIVATION, checksPassed: ['P2', 'P6'] }, ids.dorji);
      expect(active).toMatchObject({
        status: 'ACTIVE',
        publishingDid: ACTIVATION.publishingDid,
        didMethodAtActivation: 'ethr',
        trustRegistryEntryId: 7
      });
      expect(active.activatedAt).toBeInstanceOf(Date);
      expect(active.effectiveFrom).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual([
        'DESIGNATION_PROPOSED',
        'DESIGNATION_APPROVED',
        'DESIGNATION_ACCEPTED',
        'DESIGNATION_NDI_ACCESS_GRANTED',
        'DESIGNATION_ACTIVATED'
      ]);
      const [row] = await prisma.$queryRaw<{ detail: Record<string, unknown> }[]>`
        SELECT "detail" FROM "audit_event" WHERE "subjectId" = ${id} AND "action" = 'DESIGNATION_ACTIVATED'`;
      expect(row.detail).toMatchObject({
        proposedBy: ids.dorji,
        approvedBy: ids.pema,
        acceptedBy: ids.officer,
        checksPassed: ['P2', 'P6']
      });
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.WRONG_STATE);
    });

    it('refuses a second authority for an entity type already held, naming the incumbent (E5, AC-08)', async () => {
      const first = await accepted();
      await service.activate(first, ACTIVATION, ids.dorji);
      const { id: second } = await propose({
        orgId: ids.other,
        scope: [{ entityType: 'PUBLIC_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }]
      });
      await service.approve(second, ids.pema);
      await acceptAsOfficial(second, ids.officer);
      const error = await refused(service.activate(second, ACTIVATION, ids.dorji), DesignationErrorCode.ALREADY_ACTIVE);
      expect(error.incumbent).toMatchObject({
        designationId: first,
        orgId: ids.authority,
        organisationName: 'Royal Registry',
        entityType: 'PUBLIC_LIMITED_COMPANY'
      });
      expect(error.message).toContain('Royal Registry');
      expect((await service.get(second)).status).toBe('PENDING');
    });

    it('lets a second authority activate for a different entity type', async () => {
      await service.activate(await accepted(), ACTIVATION, ids.dorji);
      const other = await accepted({
        orgId: ids.other,
        scope: [{ entityType: 'SOCIETY', credentialType: 'SocietyRegistration' }]
      });
      expect((await service.activate(other, ACTIVATION, ids.dorji)).status).toBe('ACTIVE');
    });

    it('lets only one of two concurrent activations for the same entity type succeed', async () => {
      const scope = [{ entityType: 'COOPERATIVE', credentialType: 'CooperativeRegistration' }];
      const a = await accepted({ scope });
      const b = await accepted({ orgId: ids.other, scope });
      const results = await Promise.allSettled([
        service.activate(a, ACTIVATION, ids.dorji),
        service.activate(b, ACTIVATION, ids.dorji)
      ]);
      expect(results.filter((r) => 'fulfilled' === r.status)).toHaveLength(1);
      const lost = results.find((r) => 'rejected' === r.status) as PromiseRejectedResult;
      expect((lost.reason as DesignationError).code).toBe(DesignationErrorCode.ALREADY_ACTIVE);
      expect(await prisma.foundational_designations.count({ where: { status: 'ACTIVE' } })).toBe(1);
    });
  });

  describe('withdraw', () => {
    const byAdmin = { withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI, withdrawnBy: ids.pema };

    it('lets a Platform Admin withdraw a pending designation with a reason, and records both (AC-12)', async () => {
      const { id } = await propose();
      const withdrawn = await service.withdraw(id, { ...byAdmin, reason: 'The organisation never registered' });
      expect(withdrawn).toMatchObject({
        status: 'WITHDRAWN',
        withdrawnBy: ids.pema,
        withdrawReason: 'WITHDRAWN_BY_NDI',
        reason: 'The organisation never registered'
      });
      expect(withdrawn.withdrawnAt).toBeInstanceOf(Date);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_WITHDRAWN']);
    });

    it('refuses a withdrawal without a reason, and leaves the designation as it was', async () => {
      const { id } = await propose();
      await refused(service.withdraw(id, byAdmin), DesignationErrorCode.REASON_REQUIRED);
      await refused(service.withdraw(id, { ...byAdmin, reason: '  ' }), DesignationErrorCode.REASON_REQUIRED);
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it('refuses a non-admin, a missing actor, and an unrecognised reason', async () => {
      const { id } = await propose();
      await refused(
        service.withdraw(id, { ...byAdmin, withdrawnBy: ids.outsider, reason: 'No' }),
        DesignationErrorCode.NOT_A_PLATFORM_ADMIN
      );
      await refused(
        service.withdraw(id, { ...byAdmin, withdrawnBy: null, reason: 'No' }),
        DesignationErrorCode.INVALID_REQUEST
      );
      await refused(
        service.withdraw(id, { ...byAdmin, withdrawReason: 'OTHER' as DesignationWithdrawReason, reason: 'No' }),
        DesignationErrorCode.INVALID_REQUEST
      );
    });

    it('lets only an owner of the organisation decline (A2)', async () => {
      const { id } = await propose();
      const declined = { withdrawReason: DesignationWithdrawReason.DECLINED, reason: 'Not our remit' };
      await refused(service.withdraw(id, { ...declined, withdrawnBy: ids.member }), DesignationErrorCode.NOT_AN_OWNER);
      await refused(
        service.withdraw(id, { ...declined, withdrawnBy: ids.outsider }),
        DesignationErrorCode.NOT_AN_OWNER
      );
      await refused(service.withdraw(id, { ...declined, withdrawnBy: ids.pema }), DesignationErrorCode.NOT_AN_OWNER);
      expect((await service.get(id)).status).toBe('PENDING');
      expect(await service.withdraw(id, { ...declined, withdrawnBy: ids.officer })).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'DECLINED',
        withdrawnBy: ids.officer
      });
    });

    it('refuses a decline before the organisation is known', async () => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await refused(
        service.withdraw(id, {
          withdrawReason: DesignationWithdrawReason.DECLINED,
          reason: 'No',
          withdrawnBy: ids.officer
        }),
        DesignationErrorCode.NOT_AN_OWNER
      );
    });

    it('lets only a second Platform Admin refuse (E12)', async () => {
      const { id } = await propose();
      const refusal = { withdrawReason: DesignationWithdrawReason.REFUSED, reason: 'Basis not shown' };
      await refused(
        service.withdraw(id, { ...refusal, withdrawnBy: ids.outsider }),
        DesignationErrorCode.NOT_A_PLATFORM_ADMIN
      );
      await refused(
        service.withdraw(id, { ...refusal, withdrawnBy: ids.officer }),
        DesignationErrorCode.NOT_A_PLATFORM_ADMIN
      );
      await refused(service.withdraw(id, { ...refusal, withdrawnBy: ids.dorji }), DesignationErrorCode.SELF_APPROVAL);
      await refused(
        service.withdraw(id, { ...refusal, withdrawnBy: ids.root }),
        DesignationErrorCode.ROOT_CANNOT_APPROVE
      );
      expect((await service.get(id)).status).toBe('PENDING');
      expect(await service.withdraw(id, { ...refusal, withdrawnBy: ids.pema })).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'REFUSED',
        withdrawnBy: ids.pema
      });
    });

    it('lets an expired invitation end its designation with no actor (E6)', async () => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      const withdrawn = await service.withdraw(id, { withdrawReason: DesignationWithdrawReason.INVITATION_EXPIRED });
      expect(withdrawn).toMatchObject({ status: 'WITHDRAWN', withdrawnBy: null, withdrawReason: 'INVITATION_EXPIRED' });
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_WITHDRAWN']);
    });

    it('is terminal: nothing more happens to a withdrawn designation, and an ACTIVE one is not withdrawn here', async () => {
      const id = await accepted();
      await service.withdraw(id, { ...byAdmin, reason: 'Stale' });
      await refused(service.withdraw(id, { ...byAdmin, reason: 'Again' }), DesignationErrorCode.WRONG_STATE);
      await refused(service.activate(id, ACTIVATION, ids.dorji), DesignationErrorCode.WRONG_STATE);
      await refused(service.approve(id, ids.pema), DesignationErrorCode.WRONG_STATE);

      const live = await accepted();
      await service.activate(live, ACTIVATION, ids.dorji);
      await refused(service.withdraw(live, { ...byAdmin, reason: 'Stale' }), DesignationErrorCode.WRONG_STATE);
      expect((await service.get(live)).status).toBe('ACTIVE');
    });

    it('ends an overlapping designation while the incumbent stays ACTIVE (E5, A3)', async () => {
      const first = await accepted();
      const second = await accepted({ orgId: ids.other });
      await service.activate(first, ACTIVATION, ids.dorji);
      await refused(service.activate(second, ACTIVATION, ids.dorji), DesignationErrorCode.ALREADY_ACTIVE);
      await service.withdraw(second, { ...byAdmin, reason: 'Overlaps an incumbent' });
      expect((await service.get(first)).status).toBe('ACTIVE');
    });
  });

  describe('decline (A2, SCR-DSG-03)', () => {
    it("ends it WITHDRAWN with the officer's reason, and grants nothing (AC-13)", async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      const declined = await declineAsOfficial(id, ids.officer, '  Not within our mandate  ');
      expect(declined).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'DECLINED',
        reason: 'Not within our mandate',
        withdrawnBy: ids.officer,
        acceptedBy: null
      });
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL } })).toBe(0);
      expect(await auditOf(id)).toEqual(['DESIGNATION_PROPOSED', 'DESIGNATION_APPROVED', 'DESIGNATION_WITHDRAWN']);
    });

    it("declines a second Kind E designation for an organisation that already granted NDI's access", async () => {
      await accepted();
      const { id } = await propose();
      await service.approve(id, ids.pema);
      expect(await declineAsOfficial(id, ids.officer, 'One is enough')).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'DECLINED',
        acceptedBy: null
      });
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL, orgId: ids.authority } })).toBe(1);
    });

    it('refuses before approval, without a reason, from a non-owner, unanchored, or once accepted', async () => {
      const { id } = await propose();
      await refused(declineAsOfficial(id, ids.officer, 'No'), DesignationErrorCode.NOT_APPROVED);
      await service.approve(id, ids.pema);
      await refused(declineAsOfficial(id, ids.officer, '  '), DesignationErrorCode.INVALID_REQUEST);
      await refused(declineAsOfficial(id, ids.member, 'No'), DesignationErrorCode.NOT_AN_OWNER);
      await refused(declineAsOfficial(id, ids.newOwner, 'No'), DesignationErrorCode.NOT_THE_OFFICIAL);
      const named = await propose({ officialEmail: 'new-owner@agency.bt' });
      await service.approve(named.id, ids.pema);
      await refused(declineAsOfficial(named.id, ids.newOwner, 'No'), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      await acceptAsOfficial(id, ids.officer);
      await refused(declineAsOfficial(id, ids.officer, 'No'), DesignationErrorCode.WRONG_STATE);
      expect((await service.get(id)).status).toBe('PENDING');
    });

    it('lets only one of a concurrent accept and decline go through', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      const results = await Promise.allSettled([
        acceptAsOfficial(id, ids.officer),
        declineAsOfficial(id, ids.officer, 'No')
      ]);
      expect(results.filter((r) => 'fulfilled' === r.status)).toHaveLength(1);
      const after = await service.get(id);
      const invitations = await prisma.org_invitations.count({ where: { email: PRINCIPAL } });
      expect('WITHDRAWN' === after.status ? 0 : 1).toBe(invitations);
    });
  });

  describe('Kind E: only the named official decides, once they own the organisation (A2)', () => {
    it('refuses the official until they have accepted the handover invitation', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);

      const early = await refused(service.accept(id, ids.officer), DesignationErrorCode.WRONG_STATE);
      expect(early.message).toBe('The official has not taken ownership of the organisation yet.');
      await refused(service.decline(id, ids.officer, 'No'), DesignationErrorCode.WRONG_STATE);
      expect((await service.get(id)).acceptedBy).toBeNull();

      await handedOver(id);
      expect((await service.accept(id, ids.officer)).designation.acceptedBy).toBe(ids.officer);
    });

    it('refuses any other owner, NDI staff included, to accept or decline, even after the handover', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      await handedOver(id);

      // newOwner is an OWNER of the organisation, but not the official the proposal names.
      await refused(service.accept(id, ids.newOwner), DesignationErrorCode.NOT_THE_OFFICIAL);
      await refused(service.decline(id, ids.newOwner, 'No'), DesignationErrorCode.NOT_THE_OFFICIAL);
      const after = await service.get(id);
      expect(after).toMatchObject({ status: 'PENDING', acceptedBy: null });
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL } })).toBe(0);
    });

    it('matches the official by email whatever its case, and leaves a Kind N designation to any owner', async () => {
      await prisma.user.update({ where: { id: ids.officer }, data: { email: 'Official@Agency.BT' } });
      try {
        const { id } = await propose();
        await service.approve(id, ids.pema);
        await handedOver(id);
        await expect(service.accept(id, ids.officer)).resolves.toBeDefined();
      } finally {
        await prisma.user.update({ where: { id: ids.officer }, data: { email: 'official@agency.bt' } });
      }

      const kindN = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await service.approve(kindN.id, ids.pema);
      await service.linkOrganisation(kindN.id, ids.authority, ids.officer);
      expect(await service.canDecide(ids.officer, await service.get(kindN.id))).toBe(true);
    });

    it('says who can decide, for the screen: the official after the handover, and nobody before', async () => {
      const { id } = await propose();
      await service.approve(id, ids.pema);
      expect(await service.canDecide(ids.officer, await service.get(id))).toBe(false);

      await handedOver(id);
      expect(await service.canDecide(ids.officer, await service.get(id))).toBe(true);
      expect(await service.canDecide(ids.newOwner, await service.get(id))).toBe(false);
      expect(await service.canDecide(ids.member, await service.get(id))).toBe(false);
    });
  });

  describe("NDI's access, as activation reads it", () => {
    const store = (): PrismaDesignationStore => new PrismaDesignationStore(prisma as unknown as PrismaService);
    const granted = (): Promise<boolean> => store().ndiAccessGranted(ids.authority, PRINCIPAL);
    const invite = (extra: Record<string, unknown> = {}): Promise<unknown> =>
      prisma.org_invitations.create({
        data: {
          email: PRINCIPAL,
          userId: ids.officer,
          orgId: ids.authority,
          orgRoles: [ids.verifierRole],
          status: 'pending',
          createdBy: ids.officer,
          lastChangedBy: ids.officer,
          ...extra
        }
      });
    const join = (orgId: string, orgRoleId: string): Promise<unknown> =>
      prisma.user_org_roles.create({ data: { userId: ids.principal, orgId, orgRoleId } });

    const lookalike = randomUUID();

    afterEach(async () => {
      await prisma.user_org_roles.deleteMany({ where: { userId: { in: [ids.principal, lookalike] } } });
      await prisma.user.deleteMany({ where: { id: lookalike } });
    });

    it('counts a pending invitation for VERIFIER alone, or a VERIFIER membership, at the configured address', async () => {
      expect(await granted()).toBe(false);
      await invite();
      expect(await granted()).toBe(true);
      await prisma.org_invitations.deleteMany();
      await join(ids.authority, ids.verifierRole);
      expect(await granted()).toBe(true);
    });

    it('does not count a membership held by the same address in another case', async () => {
      await prisma.user.create({ data: { id: lookalike, email: PRINCIPAL.toUpperCase(), isEmailVerified: true } });
      await prisma.user_org_roles.create({
        data: { userId: lookalike, orgId: ids.authority, orgRoleId: ids.verifierRole }
      });

      expect(await granted()).toBe(false);
    });

    it.each([
      ['to another organisation', (): Record<string, unknown> => ({ orgId: ids.other })],
      ['that was deleted', (): Record<string, unknown> => ({ deletedAt: new Date() })],
      ['for another role', (): Record<string, unknown> => ({ orgRoles: [ids.memberRole] })],
      ['already answered', (): Record<string, unknown> => ({ status: 'accepted' })],
      ['to another address', (): Record<string, unknown> => ({ email: 'someone@ndi.bt' })],
      ['to the address in another case', (): Record<string, unknown> => ({ email: PRINCIPAL.toUpperCase() })],
      [
        'for VERIFIER and another role',
        (): Record<string, unknown> => ({ orgRoles: [ids.verifierRole, ids.memberRole] })
      ]
    ])('does not count an invitation %s', async (_what, extra) => {
      await invite(extra());
      expect(await granted()).toBe(false);
    });

    it('does not count a membership in another organisation, or with another role', async () => {
      await join(ids.other, ids.verifierRole);
      await join(ids.authority, ids.memberRole);
      expect(await granted()).toBe(false);
    });
  });

  describe('decisions made at the same moment', () => {
    const acceptedByInvitation = async (): Promise<string> => {
      const { id } = await propose({ kind: DesignationKind.NEW_ORGANISATION, orgId: null });
      await service.approve(id, ids.pema);
      await service.acceptByInvitation(id, ids.officer);
      await service.linkOrganisation(id, ids.authority, ids.officer);
      return id;
    };
    const succeeded = (results: PromiseSettledResult<unknown>[]): number =>
      results.filter((r) => 'fulfilled' === r.status).length;

    it('invites the principal once when a Kind N designation is accepted twice', async () => {
      const id = await acceptedByInvitation();
      const results = await Promise.allSettled([acceptAsOfficial(id, ids.officer), acceptAsOfficial(id, ids.officer)]);
      expect(succeeded(results)).toBe(1);
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL } })).toBe(1);
    });

    it('invites the principal once when two designations of one organisation are accepted', async () => {
      const both = [(await propose()).id, (await propose()).id];
      await service.approve(both[0], ids.pema);
      await service.approve(both[1], ids.pema);
      const results = await Promise.allSettled(both.map((id) => acceptAsOfficial(id, ids.officer)));
      expect(succeeded(results)).toBe(2);
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL } })).toBe(1);
    });

    it('waits for a decline in progress, and then grants nothing on the declined Kind N designation', async () => {
      const id = await acceptedByInvitation();
      let accepting: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await declineAsOfficial(id, ids.officer, 'No', { tx: tx as never });
        accepting = acceptAsOfficial(id, ids.officer).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      expect(await accepting).toMatchObject({ code: DesignationErrorCode.WRONG_STATE });
      expect((await service.get(id)).status).toBe('WITHDRAWN');
      expect(await prisma.org_invitations.count({ where: { email: PRINCIPAL } })).toBe(0);
    });
  });

  describe('in the caller’s transaction', () => {
    it('rolls the designation and its audit entry back with the caller', async () => {
      let id = '';
      await prisma
        .$transaction(async (tx) => {
          ({ id } = await service.propose(
            {
              kind: DesignationKind.EXISTING_ORGANISATION,
              proposedBy: ids.dorji,
              legalBasis: 'Act',
              scope: SCOPE,
              orgId: ids.authority,
              officialEmail: 'official@agency.bt',
              officialName: 'Karma Wangmo'
            },
            { tx: tx as never }
          ));
          throw new Error('caller rolls back');
        })
        .catch(() => undefined);
      expect(id).not.toBe('');
      expect(await prisma.foundational_designations.count()).toBe(0);
      expect(await auditOf(id)).toEqual([]);
    });
  });

  describe('as the invitation flow calls it', () => {
    let adapter: RegisterInvitationDesignations;
    beforeAll(() => {
      adapter = new RegisterInvitationDesignations(service);
    });

    /** What an invitation change hands the adapter: a store that exposes its transaction. */
    const inInvitation = async <T>(work: (store: never) => Promise<T>): Promise<T> =>
      prisma.$transaction(async (tx) => work({ transactionClient: () => tx } as never));

    const kindN = (): Promise<string> =>
      inInvitation((store) => adapter.propose(store, { proposedBy: ids.dorji, legalBasis: 'Act', scope: SCOPE }));

    it('proposes a Kind N designation with no organisation, and describes it', async () => {
      const id = await kindN();
      expect(await service.get(id)).toMatchObject({
        kind: 'NEW_ORGANISATION',
        orgId: null,
        holderType: 'ORGANISATION'
      });
      const [inTx, outside] = await Promise.all([
        inInvitation((store) => adapter.describe(store, [id, randomUUID()])),
        adapter.describe(null, [id])
      ]);
      expect(inTx.size).toBe(1);
      expect(outside.get(id)).toMatchObject({ id, status: 'PENDING', legalBasis: 'Act' });
      expect(outside.get(id)?.scope).toHaveLength(2);
    });

    it('records approval then acceptance, and reports false once the designation has moved on', async () => {
      const id = await kindN();
      expect(await inInvitation((store) => adapter.recordApproval(store, id, ids.pema))).toBe(true);
      expect(await inInvitation((store) => adapter.recordApproval(store, id, ids.pema))).toBe(false);
      expect(await inInvitation((store) => adapter.recordAcceptance(store, id, ids.officer))).toBe(true);
      expect(await inInvitation((store) => adapter.recordAcceptance(store, id, ids.officer))).toBe(false);
      expect(await service.get(id)).toMatchObject({ approvedBy: ids.pema, acceptedBy: ids.officer, orgId: null });

      const gone = await kindN();
      await service.withdraw(gone, {
        withdrawReason: DesignationWithdrawReason.INVITATION_REVOKED,
        withdrawnBy: ids.dorji
      });
      expect(await inInvitation((store) => adapter.recordApproval(store, gone, ids.pema))).toBe(false);
    });

    it('refuses an acceptance before approval or by an unanchored account', async () => {
      const id = await kindN();
      await refused(service.acceptByInvitation(id, ids.officer), DesignationErrorCode.NOT_APPROVED);
      await service.approve(id, ids.pema);
      await refused(service.acceptByInvitation(id, ids.newOwner), DesignationErrorCode.IDENTITY_NOT_CONFIRMED);
      const { id: kindE } = await propose();
      await service.approve(kindE, ids.pema);
      await refused(service.acceptByInvitation(kindE, ids.officer), DesignationErrorCode.WRONG_STATE);
    });

    it('withdraws with the invitation’s own reason and actor, and leaves a withdrawn one alone', async () => {
      const id = await kindN();
      const withdrawal = {
        withdrawReason: DesignationWithdrawalReason.INVITATION_EXPIRED,
        reason: null,
        withdrawnBy: null,
        changedBy: ids.pema,
        at: new Date()
      };
      await inInvitation((store) => adapter.withdraw(store, id, withdrawal));
      await inInvitation((store) => adapter.withdraw(store, id, withdrawal));
      expect(await service.get(id)).toMatchObject({
        status: 'WITHDRAWN',
        withdrawReason: 'INVITATION_EXPIRED',
        withdrawnBy: null
      });
      const [row] = await prisma.$queryRaw<{ lastChangedBy: string }[]>`
        SELECT "lastChangedBy"::text AS "lastChangedBy" FROM "foundational_designations" WHERE "id" = ${id}::uuid`;
      expect(row.lastChangedBy).toBe(ids.pema);
    });
  });

  describe('read', () => {
    it('lists newest first with a filter and a page', async () => {
      const first = (await propose()).id;
      const second = (await propose({ orgId: ids.other })).id;
      await service.withdraw(first, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'x'
      });

      const all = await service.list();
      expect(all).toMatchObject({ total: 2, page: 1, pageSize: 20 });
      expect(all.items.map((d) => d.id)).toEqual([second, first]);

      expect((await service.list({ status: DesignationStatus.PENDING })).items.map((d) => d.id)).toEqual([second]);
      expect((await service.list({ orgId: ids.authority })).items.map((d) => d.id)).toEqual([first]);
      await service.approve(second, ids.pema);
      expect((await service.list({ approvedOnly: true })).items.map((d) => d.id)).toEqual([second]);
      expect((await service.list({ orgId: ids.authority, approvedOnly: true })).total).toBe(0);
      expect((await service.list({ page: 2, pageSize: 1 })).items.map((d) => d.id)).toEqual([first]);
      expect((await service.list({ page: -3, pageSize: 100000 })).pageSize).toBe(100);
    });

    it('refuses an unknown designation', async () => {
      await refused(service.get(randomUUID()), DesignationErrorCode.NOT_FOUND);
    });
  });

  describe('deleting an organisation a designation names', () => {
    const newOrg = async (): Promise<string> => {
      const id = randomUUID();
      await prisma.organisation.create({
        data: { id, name: `Agency ${id.slice(0, 8)}`, createdBy: ids.officer, lastChangedBy: ids.officer }
      });
      return id;
    };
    const organisations = (): OrganizationRepository =>
      new OrganizationRepository(prisma as unknown as PrismaService, { error: jest.fn() } as never, {} as never);

    it.each([['PENDING'], ['WITHDRAWN']])('is refused while the designation is %s, rows unchanged', async (state) => {
      const orgId = await newOrg();
      const { id } = await propose({ orgId });
      if ('WITHDRAWN' === state) {
        await service.withdraw(id, {
          withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
          withdrawnBy: ids.pema,
          reason: 'Not needed'
        });
      }

      expect(await organisations().countDesignationsNamingOrg(orgId)).toBe(1);
      const refusal = await organisations()
        .deleteOrg(orgId)
        .catch((error) => error);

      expect(refusal).toBeInstanceOf(ConflictException);
      expect(refusal.message).toBe(ResponseMessages.organisation.error.orgNamedByDesignation);
      expect(await prisma.organisation.count({ where: { id: orgId } })).toBe(1);
      expect(await prisma.foundational_designations.count({ where: { id } })).toBe(1);
    });

    it('does not count a designation that names another organisation, and the organisation is deleted', async () => {
      const orgId = await newOrg();
      await propose();

      expect(await organisations().countDesignationsNamingOrg(orgId)).toBe(0);
      await expect(organisations().deleteOrg(orgId)).resolves.toMatchObject({ deleteOrg: { id: orgId } });
      expect(await prisma.organisation.count({ where: { id: orgId } })).toBe(0);
    });
  });

  describe('whether an organisation has an active designation', () => {
    const organisations = (): OrganizationRepository =>
      new OrganizationRepository(prisma as unknown as PrismaService, { error: jest.fn() } as never, {} as never);
    const agents = (): AgentServiceRepository =>
      new AgentServiceRepository(prisma as unknown as PrismaService, { error: jest.fn() } as never);

    it('is false while the designation is pending or withdrawn, and true once it is active', async () => {
      const { id } = await propose();
      expect(await organisations().hasActiveDesignation(ids.authority)).toBe(false);
      expect(await agents().hasActiveDesignation(ids.authority)).toBe(false);

      await service.withdraw(id, {
        withdrawReason: DesignationWithdrawReason.WITHDRAWN_BY_NDI,
        withdrawnBy: ids.pema,
        reason: 'Superseded'
      });
      expect(await organisations().hasActiveDesignation(ids.authority)).toBe(false);

      await service.activate(await accepted(), ACTIVATION, ids.dorji);
      expect(await organisations().hasActiveDesignation(ids.authority)).toBe(true);
      expect(await agents().hasActiveDesignation(ids.authority)).toBe(true);
      expect(await agents().hasActiveDesignation(randomUUID())).toBe(false);
    });

    it('is false for an organisation another authority’s active designation does not name', async () => {
      await service.activate(await accepted(), ACTIVATION, ids.dorji);
      const other = randomUUID();
      await prisma.organisation.create({
        data: { id: other, name: `Agency ${other.slice(0, 8)}`, createdBy: ids.officer, lastChangedBy: ids.officer }
      });

      expect(await organisations().hasActiveDesignation(other)).toBe(false);
    });
  });
});
