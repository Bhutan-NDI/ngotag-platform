/* eslint-disable camelcase -- the presentation definition's own field names */
import { DesignationError, DesignationErrorCode } from '../designations.types';
import { CID_PATH, checkProofRequest } from '../proof-request-form';

const CID = { path: [CID_PATH], id: 'Citizenship ID number', purpose: 'To find you in the register.' };
const ISSUER = { path: ['$.issuer.id', '$.issuer'], filter: { type: 'string', pattern: '^did:ethr:0x1$' } };

const descriptor = (change: Record<string, unknown> = {}, fields: unknown[] = [CID, ISSUER]): object => ({
  id: 'foundational-id',
  schema: [{ uri: 'https://schema.example/1' }],
  constraints: { fields },
  ...change
});

const request = (fields: unknown[] = [CID, ISSUER], change: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'company-onboarding',
  purpose: 'To confirm who represents the company.',
  input_descriptors: [descriptor({}, fields)],
  ...change
});

const withDescriptor = (change: Record<string, unknown>): Record<string, unknown> =>
  request(undefined, { input_descriptors: [descriptor(change)] });

const refusal = (definition: unknown): string => {
  try {
    checkProofRequest(definition);
  } catch (error) {
    expect((error as DesignationError).code).toBe(DesignationErrorCode.INVALID_REQUEST);
    return (error as DesignationError).message;
  }
  throw new Error('The request was accepted');
};

describe('checkProofRequest', () => {
  it('returns the definition unchanged, with its purpose', () => {
    const definition = request();

    const checked = checkProofRequest(definition);

    expect(checked.definition).toBe(definition);
    expect(checked.purpose).toBe('To confirm who represents the company.');
  });

  it('accepts everything the gateway passes on', () => {
    const other = {
      path: ['$.credentialSubject["Full Name"]', '$.type[0]'],
      id: 'Full name',
      purpose: 'To greet you.'
    };
    const exact = { ...ISSUER, filter: { type: 'string', const: 'did:ethr:0x1' } };
    const definition = request(undefined, {
      name: 'Company onboarding',
      input_descriptors: [
        descriptor({
          name: 'Foundational ID',
          purpose: 'Your identity.',
          constraints: { fields: [CID, other, exact] }
        })
      ]
    });

    expect(() => checkProofRequest(definition)).not.toThrow();
  });

  it.each([
    ['there is no citizen ID number', [{ ...CID, path: ["$.credentialSubject['Full Name']"] }]],
    ['another attribute would satisfy its field', [{ ...CID, path: [CID_PATH, "$.credentialSubject['Full Name']"] }]]
  ])('refuses a request when %s (AC-14)', (_case, fields) => {
    expect(refusal(request(fields))).toMatch(/must ask for the citizen ID number/);
  });

  it.each([
    ['no issuer field', [CID]],
    ['an issuer field with no filter', [CID, { path: ISSUER.path }]],
    ['a filter that allows any issuer of a type', [CID, { ...ISSUER, filter: { type: 'string' } }]],
    ['another attribute in the issuer field', [CID, { ...ISSUER, path: ['$.issuer', '$.id'] }]]
  ])('refuses the citizen ID number with %s', (_case, fields) => {
    expect(refusal(request(fields))).toMatch(/issuer|needs an id and a purpose/);
  });

  it.each(['id', 'purpose'])('refuses an asked item without its %s, naming the item', (key) => {
    expect(refusal(request([{ ...CID, [key]: undefined }, ISSUER]))).toContain(CID_PATH);
  });

  it.each([
    ['is not an object', 'request', /must be an object/],
    ['has no purpose', request(undefined, { purpose: '' }), /id and the purpose/],
    ['carries what would not be sent', request(undefined, { submission_requirements: [] }), /submission_requirements/],
    ['has no input descriptor', request(undefined, { input_descriptors: [] }), /at least one input descriptor/],
    ['has a descriptor with no schema', withDescriptor({ schema: undefined }), /schema uri/],
    ['has a descriptor with an unknown key', withDescriptor({ group: ['A'] }), /cannot carry group/],
    ['has a schema with an unknown key', withDescriptor({ schema: [{ uri: 'u', required: true }] }), /cannot carry/],
    [
      'asks for limit_disclosure',
      withDescriptor({ constraints: { fields: [CID, ISSUER], limit_disclosure: 'required' } }),
      /cannot carry limit_disclosure/
    ],
    ['has a descriptor with no fields', request([]), /fields it asks for/],
    ['has a field with no path', request([CID, { id: 'x' }]), /needs a path/],
    ['has a path that is not JSONPath', request([CID, ISSUER, { ...CID, id: 'x', path: ['Full Name'] }]), /JSONPath/],
    ['has a field with a name', request([{ ...CID, name: 'ID' }, ISSUER]), /cannot carry name/],
    ['has an optional field', request([{ ...CID, optional: true }, ISSUER]), /cannot carry optional/],
    ['repeats a field id', request([CID, ISSUER, { ...CID, path: ['$.id'] }]), /repeats the id/],
    ['has a filter that is not an object', request([{ ...CID, filter: 'x' }, ISSUER]), /must be an object/],
    ['has a filter with no type', request([{ ...CID, filter: { pattern: 'a' } }, ISSUER]), /string or number/],
    ['has a filter type other than string or number', request([{ ...CID, filter: { type: 'text' } }, ISSUER]), /type/],
    ['has a true or false const', request([{ ...CID, filter: { type: 'string', const: true } }, ISSUER]), /const/],
    ['has a text const on a number', request([CID, { ...ISSUER, filter: { type: 'number', const: 'x' } }]), /const/],
    ['has a number const on a string', request([{ ...CID, filter: { type: 'string', const: 5 } }, ISSUER]), /const/],
    ['has a pattern on a number', request([{ ...CID, filter: { type: 'number', pattern: 'a' } }, ISSUER]), /pattern/],
    ['has a broken pattern', request([{ ...CID, filter: { type: 'string', pattern: '(' } }, ISSUER]), /pattern/]
  ])('refuses a request that %s', (_case, definition, message) => {
    expect(refusal(definition)).toMatch(message);
  });
});
