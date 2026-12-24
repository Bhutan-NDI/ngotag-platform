/* eslint-disable camelcase -- the presentation definition's own field names */
import { DesignationError, DesignationErrorCode } from '../designations.types';
import { CID_PATH, checkProofRequest } from '../proof-request-form';

const CID = { path: [CID_PATH], name: 'Citizenship ID number', purpose: 'To find you in the register.' };
const ISSUER = { path: ['$.issuer.id', '$.issuer'], filter: { type: 'string', pattern: 'did:ethr:0x1' } };

const request = (fields: unknown[] = [CID, ISSUER], change: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'company-onboarding',
  purpose: 'To confirm who represents the company.',
  input_descriptors: [
    { id: 'foundational-id', schema: [{ uri: 'https://schema.example/1' }], constraints: { fields } }
  ],
  ...change
});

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

  it.each([
    ['there is no citizen ID number', [{ ...CID, path: ["$.credentialSubject['Full Name']"] }]],
    ['the citizen ID number is optional', [{ ...CID, optional: true }]],
    ['another attribute would satisfy its field', [{ ...CID, path: [CID_PATH, "$.credentialSubject['Full Name']"] }]]
  ])('refuses a request when %s (AC-14)', (_case, fields) => {
    expect(refusal(request(fields))).toMatch(/citizen ID number/);
  });

  it.each([
    ['name', { ...CID, name: ' ' }],
    ['purpose', { ...CID, purpose: undefined }]
  ])('refuses an asked item without a %s, naming the item', (_missing, field) => {
    expect(refusal(request([field]))).toContain(CID_PATH);
  });

  it.each([
    ['is not an object', 'request', /id and the purpose/],
    ['has no purpose', request(undefined, { purpose: '' }), /id and the purpose/],
    ['carries what would not be sent', request(undefined, { submission_requirements: [] }), /submission_requirements/],
    ['has no input descriptor', request(undefined, { input_descriptors: [] }), /at least one input descriptor/],
    ['has a descriptor with no schema', request(undefined, { input_descriptors: [{ id: 'a' }] }), /schema uri/],
    ['has a descriptor with no fields', request([]), /fields it asks for/],
    ['has a field with no path', request([CID, { name: 'x' }]), /needs a path/]
  ])('refuses a request that %s', (_case, definition, message) => {
    expect(refusal(definition)).toMatch(message);
  });
});
