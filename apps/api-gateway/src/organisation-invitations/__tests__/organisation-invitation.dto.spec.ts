import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListPlatformOrganisationInvitationsQueryDto } from '../dtos/organisation-invitation.dto';

async function errorsFor(query: Record<string, unknown>): Promise<string[]> {
  const dto = plainToInstance(ListPlatformOrganisationInvitationsQueryDto, query);
  return (await validate(dto)).map((error) => error.property);
}

describe('ListPlatformOrganisationInvitationsQueryDto', () => {
  it('accepts no query at all, and whole numbers within range', async () => {
    expect(await errorsFor({})).toEqual([]);
    expect(await errorsFor({ status: 'PENDING', kind: 'PLATFORM_ADMIN', pageNumber: '2', pageSize: '50' })).toEqual([]);
    expect(await errorsFor({ pageNumber: '10000', pageSize: '100' })).toEqual([]);
  });

  it.each([
    [{ pageNumber: 'abc' }, 'pageNumber'],
    [{ pageNumber: '1.5' }, 'pageNumber'],
    [{ pageNumber: '0' }, 'pageNumber'],
    [{ pageNumber: '10001' }, 'pageNumber'],
    [{ pageSize: 'ten' }, 'pageSize'],
    [{ pageSize: '101' }, 'pageSize'],
    [{ status: 'LIVE' }, 'status'],
    [{ kind: 'MEMBER' }, 'kind']
  ])('refuses %p rather than falling back to a default', async (query, property) => {
    expect(await errorsFor(query)).toEqual([property]);
  });
});
