/* eslint-disable camelcase, @typescript-eslint/explicit-function-return-type */
import { ConflictException } from '@nestjs/common';
import { OrgAgentMigrationStatus, ORG_AGENT_MIGRATION_TERMINAL_STATUSES } from '@credebl/enum/enum';
import { ResponseMessages } from '@credebl/common/response-messages';
import { OrganizationRepository } from './organization.repository';

const ORG_ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';

const build = (activeMigrations = 0, invitationsNamingOrg = 0, designationsNamingOrg = 0) => {
  const tx = {
    org_agent_migrations: { count: jest.fn().mockResolvedValue(activeMigrations) },
    organisation_invitations: { count: jest.fn().mockResolvedValue(invitationsNamingOrg) },
    foundational_designations: { count: jest.fn().mockResolvedValue(designationsNamingOrg) },
    org_agents: { findUnique: jest.fn().mockResolvedValue(null), delete: jest.fn() },
    org_dids: { count: jest.fn().mockResolvedValue(0) },
    agent_invitations: { count: jest.fn().mockResolvedValue(0) },
    connections: { count: jest.fn().mockResolvedValue(0) },
    credentials: { count: jest.fn().mockResolvedValue(0) },
    presentations: { count: jest.fn().mockResolvedValue(0) },
    file_upload: { count: jest.fn().mockResolvedValue(0) },
    notification: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    user_activity: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    user_org_roles: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    org_invitations: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    organisation: { delete: jest.fn().mockResolvedValue({ id: ORG_ID }) }
  };
  const prisma = {
    $transaction: jest.fn(async (work: (client: unknown) => unknown) => work(tx)),
    schema: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    credential_definition: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) }
  };
  const repository = new OrganizationRepository(prisma as never, { error: jest.fn() } as never, {} as never);
  return { repository, tx };
};

describe('OrganizationRepository.deleteOrg and wallet moves', () => {
  it('asks only about moves that are still running', async () => {
    const { repository, tx } = build();

    await repository.deleteOrg(ORG_ID);

    expect(ORG_AGENT_MIGRATION_TERMINAL_STATUSES).toContain(OrgAgentMigrationStatus.CANCELLED);
    expect(tx.org_agent_migrations.count).toHaveBeenCalledWith({
      where: {
        orgId: ORG_ID,
        status: { notIn: [...ORG_AGENT_MIGRATION_TERMINAL_STATUSES] }
      }
    });
  });

  it('refuses to delete an organisation with a move in progress, and changes nothing', async () => {
    const { repository, tx } = build(1);

    await expect(repository.deleteOrg(ORG_ID)).rejects.toBeInstanceOf(ConflictException);

    expect(tx.org_agents.findUnique).not.toHaveBeenCalled();
    expect(tx.org_agents.delete).not.toHaveBeenCalled();
    expect(tx.user_org_roles.deleteMany).not.toHaveBeenCalled();
    expect(tx.organisation.delete).not.toHaveBeenCalled();
  });

  it('still deletes an organisation whose moves are all over, leaving the move history alone', async () => {
    const { repository, tx } = build(0);

    await expect(repository.deleteOrg(ORG_ID)).resolves.toMatchObject({ deleteOrg: { id: ORG_ID } });

    expect(tx.organisation.delete).toHaveBeenCalledWith({ where: { id: ORG_ID } });
    expect(Object.keys(tx.org_agent_migrations)).toEqual(['count']);
  });
});

describe('OrganizationRepository.deleteOrg and the invitations that brought an organisation on', () => {
  it('refuses to delete an organisation an invitation names, and changes nothing', async () => {
    const { repository, tx } = build(0, 1);

    const error = await repository.deleteOrg(ORG_ID).catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toBe(ResponseMessages.organisation.error.orgNamedByInvitation);
    expect(tx.organisation_invitations.count).toHaveBeenCalledWith({ where: { registeredOrgId: ORG_ID } });
    expect(tx.user_org_roles.deleteMany).not.toHaveBeenCalled();
    expect(tx.organisation.delete).not.toHaveBeenCalled();
  });

  it('never deletes or changes invitation rows, even when it deletes the organisation', async () => {
    const { repository, tx } = build(0, 0);

    await expect(repository.deleteOrg(ORG_ID)).resolves.toMatchObject({ deleteOrg: { id: ORG_ID } });

    expect(Object.keys(tx.organisation_invitations)).toEqual(['count']);
  });
});

describe('OrganizationRepository.deleteOrg and the designations that name an organisation', () => {
  it('refuses to delete an organisation a designation names, and changes nothing', async () => {
    const { repository, tx } = build(0, 0, 1);

    const error = await repository.deleteOrg(ORG_ID).catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toBe(ResponseMessages.organisation.error.orgNamedByDesignation);
    expect(tx.foundational_designations.count).toHaveBeenCalledWith({ where: { orgId: ORG_ID } });
    expect(tx.user_org_roles.deleteMany).not.toHaveBeenCalled();
    expect(tx.organisation.delete).not.toHaveBeenCalled();
  });

  it('never deletes or changes designation rows, even when it deletes the organisation', async () => {
    const { repository, tx } = build(0, 0, 0);

    await expect(repository.deleteOrg(ORG_ID)).resolves.toMatchObject({ deleteOrg: { id: ORG_ID } });

    expect(Object.keys(tx.foundational_designations)).toEqual(['count']);
  });
});
