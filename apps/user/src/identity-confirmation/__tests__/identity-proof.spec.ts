import {
  IdentityProofSettings,
  identityPresentationDefinition,
  identityProofSettings,
  readIdentityFromProof
} from '../identity-proof';

const SCHEMA = 'https://dev-schema.ngotag.com/schemas/c7952a0a-e9b5-4a4b-a714-1e5d0a1ae076';
const ISSUER = 'did:ethr:sepolia:0x0317fe0788da8ddbd5f167d43d6254c87591002ef16f7e80517178f14e5ae56288';
const settings: IdentityProofSettings = {
  verifierOrgId: 'org-1',
  schemaUrl: SCHEMA,
  issuerDids: [ISSUER],
  returnUri: 'https://studio.example/identity/return'
};

/** The DID Karma's Foundational ID was issued to, and another person's wallet. */
const KARMA = 'did:key:z6MkKarmaHolder';
const OTHER = 'did:key:z6MkSomeoneElse';
const keyOf = (did: string): string => `${did}#${did.slice('did:key:'.length)}`;

const credential = (overrides: Record<string, unknown> = {}, subject: Record<string, unknown> = {}): object => ({
  '@context': ['https://www.w3.org/2018/credentials/v1', SCHEMA],
  issuer: { id: ISSUER },
  credentialSubject: {
    id: KARMA,
    'ID Number': '11512345678',
    'Full Name': 'Karma Wangmo',
    'ID Type': 'Citizenship',
    ...subject
  },
  ...overrides
});
/** A presentation by `holder`, signed with `signer`'s key (as Credo has verified it). */
const presentedBy = (holder: unknown, proof: unknown, ...credentials: object[]): object => ({
  presentation: { presentationExchange: { holder, proof, verifiableCredential: credentials } }
});
const signedBy = (did: string): object => ({ type: 'Ed25519Signature2018', verificationMethod: keyOf(did) });
const proofOf = (...credentials: object[]): object => presentedBy(KARMA, signedBy(KARMA), ...credentials);

describe('Confirm your identity: settings', () => {
  it('is off unless the verifier, the schema, at least one issuer and the return route are set', () => {
    expect(identityProofSettings({})).toBeNull();
    expect(identityProofSettings({ IDENTITY_VERIFIER_ORG_ID: 'o', IDENTITY_PROOF_SCHEMA_URL: SCHEMA })).toBeNull();
    expect(
      identityProofSettings({
        IDENTITY_VERIFIER_ORG_ID: 'o',
        IDENTITY_PROOF_SCHEMA_URL: SCHEMA,
        IDENTITY_PROOF_ISSUER_DIDS: ISSUER
      })
    ).toBeNull();
    expect(
      identityProofSettings({
        IDENTITY_VERIFIER_ORG_ID: ' o ',
        IDENTITY_PROOF_SCHEMA_URL: SCHEMA,
        IDENTITY_PROOF_ISSUER_DIDS: ` ${ISSUER} , did:ethr:other ,`,
        IDENTITY_RETURN_URI: ' https://studio.example/identity/return '
      })
    ).toEqual({
      verifierOrgId: 'o',
      schemaUrl: SCHEMA,
      issuerDids: [ISSUER, 'did:ethr:other'],
      returnUri: 'https://studio.example/identity/return'
    });
  });
});

describe('Confirm your identity: the proof request', () => {
  it('asks for the CID and name as separate fields, from the configured schema and issuers', () => {
    const definition = identityPresentationDefinition(
      { ...settings, issuerDids: [ISSUER, 'did:ethr:a.b'] },
      'request-1'
    ) as { id: string; input_descriptors: { schema: { uri: string }[]; constraints: { fields: object[] } }[] };

    expect(definition.id).toBe('request-1');
    expect(definition.input_descriptors).toHaveLength(1);
    expect(definition.input_descriptors[0].schema).toEqual([{ uri: SCHEMA }]);
    const [cid, name, issuer, ...others] = definition.input_descriptors[0].constraints.fields as {
      path: string[];
      filter?: { pattern: string };
    }[];
    const subject = (attribute: string): string => `$.credentialSubject['${attribute}']`;
    // Separate fields, so the credential must hold both: paths in one field are alternatives.
    expect(cid).toEqual({ path: [subject('ID Number')] });
    expect(name).toEqual({ path: [subject('Full Name')] });
    expect(others).toEqual([]);
    const pattern = new RegExp(issuer.filter.pattern);
    expect(pattern.test(ISSUER)).toBe(true);
    expect(pattern.test('did:ethr:aXb')).toBe(false);
    expect(pattern.test(`${ISSUER}:extra`)).toBe(false);
  });
});

describe('Confirm your identity: reading the answer', () => {
  it('returns the CID and name of a citizenship Foundational ID from the configured issuer', () => {
    expect(readIdentityFromProof(proofOf(credential()), settings)).toEqual({
      cid: '11512345678',
      name: 'Karma Wangmo'
    });
    expect(readIdentityFromProof(proofOf(credential({ issuer: ISSUER })), settings)).toMatchObject({
      cid: '11512345678'
    });
    expect(
      readIdentityFromProof(
        proofOf(
          credential({ '@context': ['https://www.w3.org/2018/credentials/v1'], credentialSchema: { id: SCHEMA } })
        ),
        settings
      )
    ).toMatchObject({ cid: '11512345678' });
  });

  it('refuses a credential from another issuer, even with the same schema and attributes', () => {
    expect(readIdentityFromProof(proofOf(credential({ issuer: { id: 'did:ethr:self-issued' } })), settings)).toEqual({
      refused: 'NO_MATCHING_CREDENTIAL'
    });
  });

  it('refuses a credential from the right issuer under another schema', () => {
    expect(
      readIdentityFromProof(proofOf(credential({ '@context': ['https://www.w3.org/2018/credentials/v1'] })), settings)
    ).toEqual({ refused: 'NO_MATCHING_CREDENTIAL' });
  });

  it('refuses a passport or work permit: ADR-001 anchors citizens only', () => {
    for (const idType of ['Passport', 'WorkPermit', undefined]) {
      expect(readIdentityFromProof(proofOf(credential({}, { 'ID Type': idType })), settings)).toEqual({
        refused: 'NOT_CITIZENSHIP_ID'
      });
    }
  });

  it('finds the Foundational ID among other credentials, and refuses an empty or malformed answer', () => {
    const other = credential({ issuer: 'did:ethr:someone-else' });
    expect(readIdentityFromProof(proofOf(other, credential()), settings)).toMatchObject({ cid: '11512345678' });
    for (const proof of [
      undefined,
      null,
      {},
      { presentation: {} },
      proofOf(),
      proofOf(credential({ credentialSubject: null }))
    ]) {
      expect(readIdentityFromProof(proof, settings)).toEqual({ refused: 'NO_MATCHING_CREDENTIAL' });
    }
  });
});

describe('Confirm your identity: the presenter must be the person the ID was issued to', () => {
  it('accepts the holder presenting their own Foundational ID, also with holder as an object', () => {
    expect(readIdentityFromProof(proofOf(credential()), settings)).toMatchObject({ cid: '11512345678' });
    expect(readIdentityFromProof(presentedBy({ id: KARMA }, [signedBy(KARMA)], credential()), settings)).toMatchObject({
      cid: '11512345678'
    });
  });

  it('refuses a Foundational ID replayed from another wallet', () => {
    expect(readIdentityFromProof(presentedBy(OTHER, signedBy(OTHER), credential()), settings)).toEqual({
      refused: 'NOT_THE_HOLDER'
    });
  });

  it('refuses a presentation that names the holder but is signed with another key', () => {
    expect(readIdentityFromProof(presentedBy(KARMA, signedBy(OTHER), credential()), settings)).toEqual({
      refused: 'NOT_THE_HOLDER'
    });
    expect(
      readIdentityFromProof(presentedBy(KARMA, [signedBy(KARMA), signedBy(OTHER)], credential()), settings)
    ).toEqual({ refused: 'NOT_THE_HOLDER' });
  });

  it('refuses when the holder cannot be established: no subject DID, no signature, or a malformed one', () => {
    for (const proof of [
      proofOf(credential({}, { id: undefined })),
      proofOf(credential({}, { id: keyOf(KARMA) })),
      proofOf(credential({}, { id: 'not-a-did' })),
      presentedBy(KARMA, undefined, credential()),
      presentedBy(KARMA, [], credential()),
      presentedBy(KARMA, { verificationMethod: '#key-1' }, credential()),
      presentedBy(undefined, signedBy(KARMA), credential())
    ]) {
      expect(readIdentityFromProof(proof, settings)).toEqual({ refused: 'NOT_THE_HOLDER' });
    }
  });

  it('checks the holder before the ID type, so a replayed passport is also refused as not the holder', () => {
    expect(
      readIdentityFromProof(presentedBy(OTHER, signedBy(OTHER), credential({}, { 'ID Type': 'Passport' })), settings)
    ).toEqual({ refused: 'NOT_THE_HOLDER' });
  });
});
