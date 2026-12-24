import { ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  DesignationReasonDto,
  ListDesignationsQueryDto,
  OfferProofRequestDraftDto,
  ProposeDesignationDto
} from '../dtos/designation.dto';

async function errorsFor<T extends object>(type: new () => T, body: Record<string, unknown>): Promise<string[]> {
  return (await validate(plainToInstance(type, body))).map((error) => error.property);
}

const PROPOSAL = {
  orgId: '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b',
  officialEmail: 'registrar@moice.gov.bt',
  officialName: 'Karma Wangmo',
  legalBasis: 'Companies Act of Bhutan 2016, section 4',
  scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY', credentialType: 'CompanyRegistration' }]
};

describe('ProposeDesignationDto', () => {
  it('accepts a Kind E proposal', async () => {
    expect(await errorsFor(ProposeDesignationDto, PROPOSAL)).toEqual([]);
  });

  it.each([
    [{ orgId: 'not-a-uuid' }, 'orgId'],
    [{ orgId: undefined }, 'orgId'],
    [{ officialEmail: 'registrar' }, 'officialEmail'],
    [{ officialEmail: undefined }, 'officialEmail'],
    [{ officialName: undefined }, 'officialName'],
    [{ officialName: '' }, 'officialName'],
    [{ officialName: 42 }, 'officialName'],
    [{ officialName: 'x'.repeat(501) }, 'officialName'],
    [{ legalBasis: '' }, 'legalBasis'],
    [{ legalBasis: 'x'.repeat(2001) }, 'legalBasis'],
    [{ scope: [] }, 'scope'],
    [{ scope: [{ entityType: 'PRIVATE_LIMITED_COMPANY' }] }, 'scope'],
    [{ scope: Array.from({ length: 21 }, (_, i) => ({ entityType: `E${i}`, credentialType: 'C' })) }, 'scope']
  ])('refuses %p', async (change, property) => {
    expect(await errorsFor(ProposeDesignationDto, { ...PROPOSAL, ...change })).toEqual([property]);
  });
});

describe('DesignationReasonDto', () => {
  it('needs a reason of at most 2000 characters', async () => {
    expect(await errorsFor(DesignationReasonDto, { reason: 'No legal basis' })).toEqual([]);
    expect(await errorsFor(DesignationReasonDto, {})).toEqual(['reason']);
    expect(await errorsFor(DesignationReasonDto, { reason: 'x'.repeat(2001) })).toEqual(['reason']);
  });
});

describe('ListDesignationsQueryDto', () => {
  it('accepts no query, and each filter within range', async () => {
    expect(await errorsFor(ListDesignationsQueryDto, {})).toEqual([]);
    expect(
      await errorsFor(ListDesignationsQueryDto, {
        status: 'PENDING',
        kind: 'EXISTING_ORGANISATION',
        orgId: PROPOSAL.orgId,
        pageNumber: '2',
        pageSize: '100'
      })
    ).toEqual([]);
  });

  it.each([
    [{ status: 'LIVE' }, 'status'],
    [{ kind: 'PERSON' }, 'kind'],
    [{ orgId: 'abc' }, 'orgId'],
    [{ pageNumber: '0' }, 'pageNumber'],
    [{ pageSize: '101' }, 'pageSize'],
    [{ pageSize: 'ten' }, 'pageSize']
  ])('refuses %p', async (query, property) => {
    expect(await errorsFor(ListDesignationsQueryDto, query)).toEqual([property]);
  });
});

describe('OfferProofRequestDraftDto', () => {
  const DRAFT = {
    entityType: 'PRIVATE_LIMITED_COMPANY',
    requestDefinition: {
      id: 'request',
      // eslint-disable-next-line camelcase
      input_descriptors: [{ constraints: { fields: [{ path: ['$.a'], name: 'ID number', purpose: 'Register' }] } }]
    },
    agreementReference: 'AGR-1',
    reviewedBy: 'Pema Lhamo',
    reviewedAt: '2027-01-04'
  };

  it('keeps every part of the request through the whitelisting pipe', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });

    const body = await pipe.transform(structuredClone(DRAFT), { type: 'body', metatype: OfferProofRequestDraftDto });

    expect(body.requestDefinition).toEqual(DRAFT.requestDefinition);
  });

  it.each([
    [{ entityType: '' }, 'entityType'],
    [{ requestDefinition: 'request' }, 'requestDefinition'],
    [{ agreementReference: undefined }, 'agreementReference'],
    [{ reviewedBy: 'x'.repeat(501) }, 'reviewedBy'],
    [{ reviewedAt: undefined }, 'reviewedAt']
  ])('refuses %p', async (change, property) => {
    expect(await errorsFor(OfferProofRequestDraftDto, { ...DRAFT, ...change })).toEqual([property]);
  });
});
