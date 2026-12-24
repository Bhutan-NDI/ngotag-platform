/* eslint-disable camelcase -- input_descriptors, limit_disclosure and proof_type are Presentation Exchange wire names. */
/**
 * FLOW-ORG-03 AC-05 beyond the fake gateway: each definition goes through the gateway's own validation pipe and DTO, as
 * the sender's request reaches it, and then through the verification service's composition. The sender's shape check
 * must refuse every definition that does not come out the other end unchanged.
 */
import { ArgumentMetadata, BadRequestException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UpdatableValidationPipe } from '@credebl/common/custom-overrideable-validation-pipe';
import { SendProofRequestPayload } from 'apps/api-gateway/src/verification/dto/request-proof.dto';
import { partsTheGatewayWouldChange } from '../adopted-definition-shape';
import { composeProofRequest } from '../adopted-proof-request-sender';
import { AdoptedProofRequest } from '../adoption-readings.repository';
import { FoundationalIssuer } from '../foundational-issuer-lookup';

type Json = Record<string, unknown>;

// As the gateway's main.ts sets it up.
const pipe = new UpdatableValidationPipe(new Reflector(), { whitelist: true, transform: true });
const BODY: ArgumentMetadata = { type: 'body', metatype: SendProofRequestPayload, data: '' };

const ISSUER: FoundationalIssuer = {
  designationId: 'designation',
  orgId: 'authority',
  publishingDid: 'did:ethr:sepolia:0x1234567890abcdef1234567890abcdef12345678',
  entityType: 'company',
  credentialTypes: ['company-registration']
};

const adopted = (requestDefinition: unknown): AdoptedProofRequest => ({
  id: 'adopted',
  designationId: ISSUER.designationId,
  entityType: ISSUER.entityType,
  version: 1,
  requestDefinition: requestDefinition as AdoptedProofRequest['requestDefinition'],
  purpose: 'To confirm who represents the company.'
});

/**
 * What the agent is sent: the gateway's validated body, then the definition as `sendOutOfBandPresentationRequest` in
 * apps/verification/src/verification.service.ts composes it for presentation exchange. Null when the gateway refuses.
 */
async function throughTheGateway(definition: unknown): Promise<{ definition: Json; body: Json } | null> {
  const request = composeProofRequest(adopted(definition), ISSUER);
  let body: SendProofRequestPayload;
  try {
    body = await pipe.transform(JSON.parse(JSON.stringify(request)), BODY);
  } catch (error) {
    if (error instanceof BadRequestException) {
      return null;
    }
    throw error;
  }
  const { presentationDefinition } = body;
  const composed = {
    id: presentationDefinition.id,
    name: presentationDefinition.name,
    purpose: presentationDefinition?.purpose,
    input_descriptors: [...presentationDefinition.input_descriptors]
  };
  return { definition: JSON.parse(JSON.stringify(composed)), body: JSON.parse(JSON.stringify(body)) };
}

const descriptor = (constraints?: unknown, extra: Json = {}): Json => ({
  id: 'citizen',
  name: 'Citizen ID',
  purpose: 'To confirm who you are.',
  schema: [{ uri: 'https://schemas.ndi.bt/citizen.json' }],
  ...(undefined === constraints ? {} : { constraints }),
  ...extra
});

const definition = (descriptors: unknown[] = [descriptor()], extra: Json = {}): Json => ({
  id: 'representative-identity',
  name: 'Representative identity',
  purpose: 'To confirm who represents the company.',
  input_descriptors: descriptors,
  ...extra
});

const fields = (...items: Json[]): Json => ({ fields: items });
const ID_NUMBER = { path: ['$.credentialSubject.idNumber'] };

/** Definitions the agent gets exactly as adopted. */
const SENDABLE: [string, Json][] = [
  ['no constraints', definition()],
  ['no name or purpose on the definition', { id: 'request', input_descriptors: [descriptor()] }],
  [
    'a field with its id and purpose',
    definition([descriptor(fields({ id: 'id-number', ...ID_NUMBER, purpose: 'To match the register.' }))])
  ],
  [
    'a filter by pattern',
    definition([descriptor(fields({ path: ['$.issuer'], filter: { type: 'string', pattern: '^did:ethr:' } }))])
  ],
  [
    'a filter by a string or a number const',
    definition([
      descriptor(
        fields(
          { path: ['$.credentialSubject.status'], filter: { type: 'string', const: 'active' } },
          { path: ['$.credentialSubject.level'], filter: { type: 'number', const: 2 } }
        )
      )
    ])
  ],
  [
    'two descriptors, two schemas, several paths',
    definition([
      descriptor(fields({ path: ['$.credentialSubject.idNumber', '$.vc.credentialSubject.idNumber'] })),
      descriptor(undefined, {
        id: 'company',
        schema: [{ uri: 'https://schemas.ndi.bt/a.json' }, { uri: 'https://schemas.ndi.bt/b.json' }]
      })
    ])
  ],
  [
    'every descriptor and field id different',
    definition([
      descriptor(fields({ id: 'number', ...ID_NUMBER }, { id: 'issuer', path: ['$.issuer'] })),
      descriptor(fields({ id: 'registration', path: ['$.credentialSubject.registrationNumber'] }), { id: 'company' })
    ])
  ]
];

/** Definitions the gateway would change or refuse, and the parts the check names. */
const UNSENDABLE: [string, unknown, string[]][] = [
  ['not an object', 'request', ['(the definition)']],
  ['no id', { input_descriptors: [descriptor()] }, ['id']],
  ['no descriptors', definition([]), ['input_descriptors']],
  ['a format', definition(undefined, { format: { ldp_vp: { proof_type: ['x'] } } }), ['format']],
  [
    'submission requirements',
    definition(undefined, { submission_requirements: [{ rule: 'all', from: 'A' }] }),
    ['submission_requirements']
  ],
  ['a descriptor group', definition([descriptor(undefined, { group: ['A'] })]), ['input_descriptors[0].group']],
  ['a descriptor without a schema', definition([{ id: 'citizen' }]), ['input_descriptors[0].schema']],
  ['an empty descriptor name', definition([descriptor(undefined, { name: '' })]), ['input_descriptors[0].name']],
  [
    'a field name (refused by the agent under Presentation Exchange v1)',
    definition([descriptor(fields({ ...ID_NUMBER, name: 'ID number' }))]),
    ['input_descriptors[0].constraints.fields[0].name']
  ],
  [
    'an optional field (refused by the agent under Presentation Exchange v1)',
    definition([descriptor(fields({ ...ID_NUMBER, optional: true }))]),
    ['input_descriptors[0].constraints.fields[0].optional']
  ],
  [
    'a field without a path',
    definition([descriptor(fields({ id: 'id-number' }))]),
    ['input_descriptors[0].constraints.fields[0].path']
  ],
  [
    'a filter keyword the gateway does not keep',
    definition([descriptor(fields({ path: ['$.x'], filter: { type: 'string', enum: ['a', 'b'] } }))]),
    ['input_descriptors[0].constraints.fields[0].filter.enum']
  ],
  [
    'a filter without a type',
    definition([descriptor(fields({ path: ['$.x'], filter: { const: 'a' } }))]),
    ['input_descriptors[0].constraints.fields[0].filter.type']
  ],
  [
    'a boolean const (refused by the agent under Presentation Exchange v1)',
    definition([descriptor(fields({ path: ['$.x'], filter: { type: 'boolean', const: true } }))]),
    ['input_descriptors[0].constraints.fields[0].filter.const']
  ],
  [
    'a const that is an object',
    definition([descriptor(fields({ path: ['$.x'], filter: { type: 'object', const: { a: 1 } } }))]),
    ['input_descriptors[0].constraints.fields[0].filter.const']
  ],
  [
    'limit_disclosure required (the NDI app would find no credential to share)',
    definition([descriptor({ limit_disclosure: 'required', ...fields(ID_NUMBER) })]),
    ['input_descriptors[0].constraints.limit_disclosure']
  ],
  [
    'limit_disclosure preferred',
    definition([descriptor({ limit_disclosure: 'preferred', ...fields(ID_NUMBER) })]),
    ['input_descriptors[0].constraints.limit_disclosure']
  ],
  [
    'a key named like one Object inherits',
    JSON.parse(
      '{"id":"request","constructor":"x","input_descriptors":[{"id":"citizen","schema":[{"uri":"https://schemas.ndi.bt/citizen.json"}],"toString":"y"}]}'
    ),
    ['constructor', 'input_descriptors[0].toString']
  ],
  [
    'a constraint the gateway does not keep',
    definition([descriptor({ statuses: { active: { directive: 'required' } }, ...fields(ID_NUMBER) })]),
    ['input_descriptors[0].constraints.statuses']
  ]
];

/** Definitions the gateway passes on unchanged but the agent refuses (checked with Credo 0.6.2's createRequest). */
const AGENT_REFUSES: [string, unknown, string[]][] = [
  ['an empty top-level name and purpose', definition(undefined, { name: '', purpose: '' }), ['name', 'purpose']],
  [
    'a field id used twice in one descriptor',
    definition([descriptor(fields({ id: 'number', ...ID_NUMBER }, { id: 'number', path: ['$.issuer'] }))]),
    ['input_descriptors[0].constraints.fields[1].id']
  ],
  [
    'a field id used again in another descriptor',
    definition([
      descriptor(fields({ id: 'number', ...ID_NUMBER })),
      descriptor(fields({ id: 'number', path: ['$.issuer'] }), { id: 'company' })
    ]),
    ['input_descriptors[1].constraints.fields[0].id']
  ],
  ['an input descriptor id used twice', definition([descriptor(), descriptor()]), ['input_descriptors[1].id']]
];

describe('adopted definitions through the gateway — FLOW-ORG-03 AC-05', () => {
  it.each(SENDABLE)('sends %s unchanged, and the check lets it through', async (_case, sendable) => {
    expect(partsTheGatewayWouldChange(sendable)).toEqual([]);

    const result = await throughTheGateway(sendable);

    expect(result).not.toBeNull();
    expect(result.definition).toEqual(sendable);
  });

  it.each(UNSENDABLE)('refuses %s', async (_case, unsendable, parts) => {
    expect(partsTheGatewayWouldChange(unsendable)).toEqual(parts);

    // Only meaningful where the gateway would accept the body at all: then it must have changed the definition.
    const result = await throughTheGateway(unsendable);
    if (result) {
      expect(result.definition).not.toEqual(unsendable);
    }
  });

  it.each(AGENT_REFUSES)('refuses %s, which the agent would refuse', async (_case, unsendable, parts) => {
    expect(partsTheGatewayWouldChange(unsendable)).toEqual(parts);
  });

  it('keeps the comment, the goal code and the five-minute lifetime on the way through (E4)', async () => {
    const result = await throughTheGateway(definition());

    expect(result.body).toMatchObject({
      comment: 'To confirm who represents the company.',
      goalCode: ISSUER.publishingDid,
      expiresInSeconds: 300
    });
  });
});
