import { CID_ATTRIBUTE } from '../../../user/src/identity-confirmation/identity-proof';
import { DesignationError, DesignationErrorCode } from './designations.types';

/** What the verification service passes on to the wallet; it would drop anything else. */
const DEFINITION_KEYS = new Set(['id', 'name', 'purpose', 'input_descriptors']);
const ISSUER_PATHS = new Set(['$.issuer', '$.issuer.id', '$.vc.issuer', '$.vc.issuer.id']);
export const CID_PATH = `$.credentialSubject['${CID_ATTRIBUTE}']`;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  Boolean(value) && 'object' === typeof value && !Array.isArray(value);
const isText = (value: unknown): value is string => 'string' === typeof value && Boolean(value.trim());
const isList = (value: unknown): value is unknown[] => Array.isArray(value) && 0 < value.length;

function refuse(message: string): never {
  throw new DesignationError(DesignationErrorCode.INVALID_REQUEST, message);
}

/** True when the field is the citizen ID number. Paths in one field are alternatives, so every one must be it. */
function checkField(field: unknown, where: string): boolean {
  if (!isObject(field) || !isList(field.path) || !field.path.every(isText)) {
    refuse(`${where} needs a path.`);
  }
  const paths = field.path as string[];
  if (paths.every((path) => ISSUER_PATHS.has(path))) {
    return false;
  }
  if (!isText(field.name) || !isText(field.purpose)) {
    refuse(`${where} (${paths.join(', ')}) needs a name and a purpose: what is asked, and why.`);
  }
  return !field.optional && paths.every((path) => CID_PATH === path);
}

/**
 * FLOW-ORG-03 P5 and E4, as far as the service checks them at first release: the form of the presentation definition,
 * and that it asks for the citizen ID number (ADR-001). NDI reviews the items against the artefact agreement.
 */
export function checkProofRequest(definition: unknown): { definition: Json; purpose: string } {
  if (!isObject(definition) || !isText(definition.id) || !isText(definition.purpose)) {
    refuse('The proof request needs an id and the purpose shown in the wallet.');
  }
  const unknown = Object.keys(definition).filter((key) => !DEFINITION_KEYS.has(key));
  if (unknown.length) {
    refuse(`The proof request cannot carry ${unknown.join(', ')}.`);
  }
  if (!isList(definition.input_descriptors)) {
    refuse('The proof request needs at least one input descriptor.');
  }
  const seen = new Set<string>();
  let asksForCid = false;
  definition.input_descriptors.forEach((descriptor, index) => {
    const where = `Input descriptor ${index + 1}`;
    if (!isObject(descriptor) || !isText(descriptor.id) || seen.has(descriptor.id)) {
      refuse(`${where} needs an id of its own.`);
    }
    seen.add(descriptor.id);
    if (!isList(descriptor.schema) || !descriptor.schema.every((schema) => isObject(schema) && isText(schema.uri))) {
      refuse(`${where} needs a schema uri.`);
    }
    const fields = isObject(descriptor.constraints) ? descriptor.constraints.fields : null;
    if (!isList(fields)) {
      refuse(`${where} needs the fields it asks for.`);
    }
    fields.forEach((field, position) => {
      asksForCid = checkField(field, `${where}, field ${position + 1}`) || asksForCid;
    });
  });
  if (!asksForCid) {
    refuse(`The proof request must ask for the citizen ID number: a required field with the path ${CID_PATH}.`);
  }
  return { definition, purpose: definition.purpose };
}
