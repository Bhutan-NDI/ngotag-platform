/**
 * The "Confirm your identity" proof request and the check on the wallet's answer (ADR-001 Decisions 3, 5).
 *
 * Pure functions, so the rules can be tested without an agent. The agent (Credo) verifies the signatures
 * and the challenge, and reports `isVerified`; everything else is checked here, on the presentation and the
 * credential themselves, because the presentation-exchange constraints in the request are only a request to
 * the wallet. That includes who presented it: Credo checks that some valid key signed the presentation,
 * not that the key belongs to the person the credential was issued to.
 */

/** The Foundational ID attributes the proof asks for (RGoB Foundational ID schema). */
export const CID_ATTRIBUTE = 'ID Number';
export const NAME_ATTRIBUTE = 'Full Name';
export const ID_TYPE_ATTRIBUTE = 'ID Type';
/** ADR-001 anchors one account per citizen, so only a citizenship ID is accepted. */
export const CITIZENSHIP_ID_TYPE = 'Citizenship';

/** SCR-ONB-06: "No answer within 5 minutes". */
export const PROOF_REQUEST_LIFETIME_SECONDS = 300;

export interface IdentityProofSettings {
  /** The NDI-operated verification organisation that asks (EW-FLOW3-SD D15). */
  verifierOrgId: string;
  /** The Foundational ID schema URL for this environment. */
  schemaUrl: string;
  /** The DIDs allowed to have issued the Foundational ID in this environment. */
  issuerDids: string[];
  /**
   * Studio's return route: the NDI Hosted Verification page sends the person back here with the
   * single-use response_code (ADR-001 item 10). It must be on Bhutan NDI Studio's redirect allowlist.
   */
  returnUri: string;
}

/** Injection token for the settings reader (`identityProofSettings`, replaced in tests). */
export const IDENTITY_PROOF_SETTINGS = 'IDENTITY_PROOF_SETTINGS';

/**
 * Reads the settings for this environment. Returns null when any is missing, so the feature stays off
 * (503, "We can't check your identity right now") instead of asking for an unrestricted credential.
 */
export function identityProofSettings(env: NodeJS.ProcessEnv = process.env): IdentityProofSettings | null {
  const verifierOrgId = env.IDENTITY_VERIFIER_ORG_ID?.trim();
  const schemaUrl = env.IDENTITY_PROOF_SCHEMA_URL?.trim();
  const issuerDids = (env.IDENTITY_PROOF_ISSUER_DIDS ?? '')
    .split(',')
    .map((did) => did.trim())
    .filter(Boolean);
  const returnUri = env.IDENTITY_RETURN_URI?.trim();
  if (!verifierOrgId || !schemaUrl || !issuerDids.length || !returnUri) {
    return null;
  }
  return { verifierOrgId, schemaUrl, issuerDids, returnUri };
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const subjectPath = (attribute: string): string => `$.credentialSubject['${attribute}']`;

/**
 * The presentation definition: one Foundational ID, from the configured schema and issuers, asking for the
 * CID only. The name is still read from the credential (`readIdentityFromProof`), because the wallet sends
 * the whole credential, as it does for the ID Type. The attribute path follows the platform's convention
 * (in the first field), so the platform's own proof screens can still read it.
 */
export function identityPresentationDefinition(settings: IdentityProofSettings, requestId: string): object {
  return {
    id: requestId,
    name: 'Confirm your identity',
    purpose:
      'We keep your name and a protected reference to your citizenship ID, so this account can only ever be yours.',
    // eslint-disable-next-line camelcase
    input_descriptors: [
      {
        id: 'foundational-id',
        name: 'Foundational ID',
        schema: [{ uri: settings.schemaUrl }],
        constraints: {
          fields: [
            { path: [subjectPath(CID_ATTRIBUTE)] },
            {
              path: ['$.issuer.id', '$.issuer'],
              filter: { type: 'string', pattern: `^(${settings.issuerDids.map(escapeRegExp).join('|')})$` }
            }
          ]
        }
      }
    ]
  };
}

export type IdentityProofOutcome =
  | { cid: unknown; name: unknown }
  | { refused: 'NO_MATCHING_CREDENTIAL' | 'NOT_CITIZENSHIP_ID' | 'NOT_THE_HOLDER' };

type Presentation = { holder?: unknown; proof?: unknown; verifiableCredential?: unknown };

type Credential = {
  issuer?: unknown;
  '@context'?: unknown;
  credentialSchema?: unknown;
  credentialSubject?: Record<string, unknown>;
};

/** A W3C `issuer` or `holder`: a string, or an object with an `id`. */
const idOf = (value: unknown): string | undefined => {
  if ('string' === typeof value) {
    return value;
  }
  const id = (value as { id?: unknown })?.id;
  return 'string' === typeof id ? id : undefined;
};

const issuerOf = (credential: Credential): string | undefined => idOf(credential.issuer);

/** The DID a DID URL belongs to: `did:key:z6Mk…#z6Mk…` is a key of `did:key:z6Mk…`. */
const didOf = (didUrl: unknown): string | undefined =>
  'string' === typeof didUrl && didUrl.startsWith('did:') ? didUrl.split(/[?#]/)[0] : undefined;

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : null == value ? [] : [value]);

/** The platform puts the schema URL in `@context`; W3C also allows `credentialSchema.id`. */
const namesSchema = (credential: Credential, schemaUrl: string): boolean =>
  asList(credential['@context']).includes(schemaUrl) ||
  asList(credential.credentialSchema).some((schema) => (schema as { id?: unknown })?.id === schemaUrl);

/**
 * The person presenting must be the person the Foundational ID was issued to. NDI issues it to the
 * holder's DID (`credentialSubject.id`), and the wallet sends the whole credential to every verifier, so
 * without this anyone who once received a person's Foundational ID could present it from their own wallet
 * and anchor their own account to that person's CID. The `holder` field is only what the presenter wrote,
 * so the key that signed the presentation must belong to that DID too; Credo has checked that signature
 * against the request's challenge.
 */
const presentedByItsHolder = (presentation: Presentation, subject: Record<string, unknown>): boolean => {
  const holderDid = didOf(subject.id);
  if (!holderDid || holderDid !== subject.id || idOf(presentation.holder) !== holderDid) {
    return false;
  }
  const proofs = asList(presentation.proof);
  return (
    0 < proofs.length &&
    proofs.every((proof) => didOf((proof as { verificationMethod?: unknown })?.verificationMethod) === holderDid)
  );
};

/**
 * Finds the Foundational ID in a verified proof and returns the CID and name. Never logs or returns
 * anything else: the wallet sends the whole credential (no selective disclosure), so the rest is dropped.
 */
export function readIdentityFromProof(proofData: unknown, settings: IdentityProofSettings): IdentityProofOutcome {
  const presentation = ((proofData as { presentation?: { presentationExchange?: unknown } })?.presentation
    ?.presentationExchange ?? {}) as Presentation;
  const credentials = asList(presentation.verifiableCredential) as Credential[];

  const foundational = credentials.find(
    (credential) =>
      settings.issuerDids.includes(issuerOf(credential) ?? '') &&
      namesSchema(credential, settings.schemaUrl) &&
      credential.credentialSubject &&
      'object' === typeof credential.credentialSubject
  );
  if (!foundational) {
    return { refused: 'NO_MATCHING_CREDENTIAL' };
  }

  const subject = foundational.credentialSubject;
  if (!presentedByItsHolder(presentation, subject)) {
    return { refused: 'NOT_THE_HOLDER' };
  }
  // Not asked for, but the wallet sends the whole credential (no selective disclosure). If that ever
  // changes, a missing ID Type is refused here rather than accepted, and the request must ask for it.
  if (CITIZENSHIP_ID_TYPE !== subject[ID_TYPE_ATTRIBUTE]) {
    return { refused: 'NOT_CITIZENSHIP_ID' };
  }
  // The anchoring service validates both (an 11-digit CID, a non-empty name) and refuses otherwise.
  return { cid: subject[CID_ATTRIBUTE], name: subject[NAME_ATTRIBUTE] };
}
