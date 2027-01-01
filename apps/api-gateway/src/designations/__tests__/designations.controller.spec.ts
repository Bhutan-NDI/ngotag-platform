import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { OrgRoles } from 'libs/org-roles/enums';
import { ROLES_KEY } from '../../authz/decorators/roles.decorator';
import { AdoptionsController } from '../adoptions.controller';
import { DesignationsController } from '../designations.controller';
import { DeclineDesignationDto, WithdrawAdoptionDto } from '../dtos/designation.dto';

const guardsOf = (handler: unknown): string[] =>
  ((Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as { name?: string }[]).map((guard) => guard.name ?? '');

describe('DesignationsController', () => {
  const { prototype } = DesignationsController;

  it.each([
    ['accept', prototype.accept],
    ['decline', prototype.decline],
    ['removeNdiAccess', prototype.removeNdiAccess],
    ['restoreNdiAccess', prototype.restoreNdiAccess],
    ['withdraw', AdoptionsController.prototype.withdraw]
  ])(
    "%s is an OWNER's act in their own session: an organisation's client token is refused (A2, S9)",
    (_name, handler) => {
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([OrgRoles.OWNER]);
      expect(guardsOf(handler)).toEqual(expect.arrayContaining(['OrgRolesGuard', 'UserAccessGuard']));
    }
  );

  it.each([
    ['list', prototype.list],
    ['read', prototype.read],
    ['console', AdoptionsController.prototype.console],
    ['draft', AdoptionsController.prototype.draft]
  ])('%s is open to every member, who reads it with the decision disabled', (_name, handler) => {
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(
      expect.arrayContaining([OrgRoles.OWNER, OrgRoles.MEMBER, OrgRoles.VERIFIER])
    );
    expect(guardsOf(handler)).toContain('OrgRolesGuard');
  });
});

describe('DeclineDesignationDto', () => {
  const errorsFor = async (body: Record<string, unknown>): Promise<string[]> =>
    (await validate(plainToInstance(DeclineDesignationDto, body))).map((error) => error.property);

  it('needs a reason of at most 2000 characters', async () => {
    expect(await errorsFor({ reason: 'Not within our mandate' })).toEqual([]);
    expect(await errorsFor({})).toEqual(['reason']);
    expect(await errorsFor({ reason: '' })).toEqual(['reason']);
    expect(await errorsFor({ reason: 'x'.repeat(2001) })).toEqual(['reason']);
  });
});

describe('WithdrawAdoptionDto', () => {
  const errorsFor = async (body: Record<string, unknown>): Promise<string[]> =>
    (await validate(plainToInstance(WithdrawAdoptionDto, body))).map((error) => error.property);

  it('takes prepareNextVersion as true, false or left out', async () => {
    expect(await errorsFor({})).toEqual([]);
    expect(await errorsFor({ prepareNextVersion: false })).toEqual([]);
    expect(await errorsFor({ prepareNextVersion: 'yes' })).toEqual(['prepareNextVersion']);
  });
});
