/**
 * Account deletion and the permanent evidence that names a user (FLOW-ONB-02 Annex C / AC-26, EW-FLOW5-SD
 * Annex A). Invitations and designations keep RESTRICT keys to user, so deleteUserAndRelatedData refuses
 * with a clear 409 instead of deleting them or failing on the foreign key.
 */
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { UserRepository } from '../user.repository';

type Row = Record<string, string | null>;
type Where = { OR: Row[] };

/** count() over the rows, matching Prisma's { OR: [{ column: value }, ...] }. */
const countOf =
  (rows: Row[]) =>
  async ({ where }: { where: Where }): Promise<number> =>
    rows.filter((row) => where.OR.some((clause) => Object.entries(clause).every(([k, v]) => row[k] === v))).length;

const USER = 'user-1';

const ADOPTION_TABLES = [
  'proof_request_drafts',
  'adopted_credential_templates',
  'adopted_proof_requests',
  'adoption_authorisations'
] as const;
type AdoptionTable = (typeof ADOPTION_TABLES)[number];

const repositoryWith = (
  invitations: Row[],
  designations: Row[],
  transaction: jest.Mock = jest.fn().mockResolvedValue([{ id: USER }]),
  adoptions: Partial<Record<AdoptionTable, Row[]>> = {}
): { repository: UserRepository; transaction: jest.Mock; designationCount: jest.Mock } => {
  const designationCount = jest.fn(countOf(designations));
  const prisma = {
    // eslint-disable-next-line camelcase -- the Prisma model names
    organisation_invitations: { count: jest.fn(countOf(invitations)) },
    // eslint-disable-next-line camelcase -- the Prisma model names
    foundational_designations: { count: designationCount },
    ...Object.fromEntries(ADOPTION_TABLES.map((table) => [table, { count: jest.fn(countOf(adoptions[table] ?? [])) }])),
    token: { deleteMany: jest.fn() },
    session: { deleteMany: jest.fn() },
    account: { deleteMany: jest.fn() },
    // eslint-disable-next-line camelcase -- the Prisma model names
    user_devices: { deleteMany: jest.fn() },
    // eslint-disable-next-line camelcase -- the Prisma model names
    org_invitations: { deleteMany: jest.fn() },
    // eslint-disable-next-line camelcase -- the Prisma model names
    user_activity: { deleteMany: jest.fn() },
    // eslint-disable-next-line camelcase -- the Prisma model names
    ecosystem_invitations: { deleteMany: jest.fn() },
    // eslint-disable-next-line camelcase -- the Prisma model names
    cloud_wallet_user_info: { deleteMany: jest.fn() },
    user: { delete: jest.fn() },
    $transaction: transaction
  };
  const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
  return { repository: new UserRepository(prisma as never, logger as never), transaction, designationCount };
};

const designation = (column: string): Row => ({
  createdBy: 'proposer',
  approvedBy: null,
  acceptedBy: null,
  withdrawnBy: null,
  infoRequestedBy: null,
  [column]: USER
});

describe('UserRepository.deleteUserAndRelatedData — permanent evidence', () => {
  it('a user named only as withdrawnBy on a designation (an official who declined) is refused, nothing deleted', async () => {
    const { repository, transaction } = repositoryWith([], [designation('withdrawnBy')]);

    const error = await repository.deleteUserAndRelatedData(USER).catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/named on a foundational-issuer designation/);
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each(['createdBy', 'approvedBy', 'acceptedBy', 'infoRequestedBy'])(
    'a user named as %s on a designation is refused the same way',
    async (column) => {
      const { repository, transaction } = repositoryWith([], [designation(column)]);

      await expect(repository.deleteUserAndRelatedData(USER)).rejects.toThrow(/foundational-issuer designation/);
      expect(transaction).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['proof_request_drafts', 'createdBy'],
    ['adopted_credential_templates', 'adoptedBy'],
    ['adopted_credential_templates', 'withdrawnBy'],
    ['adopted_proof_requests', 'adoptedBy'],
    ['adopted_proof_requests', 'withdrawnBy'],
    ['adoption_authorisations', 'grantedBy'],
    ['adoption_authorisations', 'principalUserId'],
    ['adoption_authorisations', 'withdrawnBy']
  ] as const)('a user named in %s as %s is refused, nothing deleted', async (table, column) => {
    const { repository, transaction } = repositoryWith([], [], undefined, { [table]: [{ [column]: USER }] });

    await expect(repository.deleteUserAndRelatedData(USER)).rejects.toThrow(/foundational-issuer designation/);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('a user named on an invitation is refused for the invitation, before designations are read', async () => {
    const { repository, transaction, designationCount } = repositoryWith(
      [{ createdBy: 'someone', approvedBy: USER }],
      [designation('withdrawnBy')]
    );

    await expect(repository.deleteUserAndRelatedData(USER)).rejects.toThrow(/agency or administrator invitation/);
    expect(designationCount).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('a user named on neither is deleted', async () => {
    const { repository, transaction } = repositoryWith(
      [{ createdBy: 'someone' }],
      [{ createdBy: 'someone', approvedBy: 'another', acceptedBy: null, withdrawnBy: 'another' }]
    );

    await expect(repository.deleteUserAndRelatedData(USER)).resolves.toEqual({ id: USER });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('evidence written between the checks and the delete (a foreign-key failure) is refused with a clear 409', async () => {
    const fkFailure = new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
      code: 'P2003',
      clientVersion: 'test'
    });
    const { repository } = repositoryWith([], [], jest.fn().mockRejectedValue(fkFailure));

    const error = await repository.deleteUserAndRelatedData(USER).catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/named on an invitation or designation/);
  });
});
