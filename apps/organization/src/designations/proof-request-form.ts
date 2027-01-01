import { CID_ATTRIBUTE } from '../../../user/src/identity-confirmation/identity-proof';
import { DesignationError, DesignationErrorCode } from './designations.types';

const ISSUER_PATHS = new Set(['$.issuer', '$.issuer.id', '$.vc.issuer', '$.vc.issuer.id']);
const JSON_PATH = /^\$(?:\.[A-Za-z_]\w*|\['[^'\\]+'\]|\["[^"\\]+"\]|\[(?:\d+|\*)\])+$/;
export const CID_PATH = `$.credentialSubject['${CID_ATTRIBUTE}']`;

type Json = Record<string, unknown>;

const isText = (value: unknown): value is string => 'string' === typeof value && Boolean(value.trim());
const isList = (value: unknown): value is unknown[] => Array.isArray(value) && 0 < value.length;

function refuse(message: string): never {
  throw new DesignationError(DesignationErrorCode.INVALID_REQUEST, message);
}

/** Only what the gateway passes on and the agent accepts (Presentation Exchange v1): anything else is refused. */
function only(value: unknown, keys: string[], where: string): Json {
  if (!value || 'object' !== typeof value || Array.isArray(value)) {
    refuse(`${where} must be an object.`);
  }
  const extra = Object.keys(value as Json).filter((key) => !keys.includes(key));
  if (extra.length) {
    refuse(`${where} cannot carry ${extra.join(', ')}.`);
  }
  return value as Json;
}

function optionalText(value: unknown, where: string): void {
  if (undefined !== value && !isText(value)) {
    refuse(`${where} must be text.`);
  }
}

function isPattern(value: unknown): boolean {
  if (!isText(value)) {
    return false;
  }
  try {
    return Boolean(new RegExp(value));
  } catch {
    return false;
  }
}

/** True when the filter narrows the value to a pattern or to one value. */
function checkFilter(value: unknown, where: string): boolean {
  if (undefined === value) {
    return false;
  }
  const filter = only(value, ['type', 'pattern', 'const'], `${where} filter`);
  if ('string' !== filter.type && 'number' !== filter.type) {
    refuse(`${where} filter type must be string or number.`);
  }
  if (undefined !== filter.pattern && ('string' !== filter.type || !isPattern(filter.pattern))) {
    refuse(`${where} filter pattern must be a regular expression, on a string.`);
  }
  if (
    undefined !== filter.const &&
    ('string' === filter.type ? !isText(filter.const) : !Number.isFinite(filter.const))
  ) {
    refuse(`${where} filter const must be of the filter's type.`);
  }
  return undefined !== filter.pattern || undefined !== filter.const;
}

/**
 * A field's id is the name of the item in plain words, and its purpose says why it is asked. Paths in one field are
 * alternatives, so a field is the citizen ID number, or the issuer, only if every one of its paths is.
 */
function checkField(value: unknown, where: string, ids: Set<string>): { cid: boolean; issuer: boolean } {
  const field = only(value, ['id', 'path', 'purpose', 'filter'], where);
  const paths = field.path as string[];
  if (!isList(paths) || !paths.every((path) => isText(path) && JSON_PATH.test(path))) {
    refuse(`${where} needs a path, written as JSONPath.`);
  }
  optionalText(field.id, `${where} id`);
  optionalText(field.purpose, `${where} purpose`);
  if (undefined !== field.id) {
    if (ids.has(field.id as string)) {
      refuse(`${where} repeats the id ${field.id}.`);
    }
    ids.add(field.id as string);
  }
  const filtered = checkFilter(field.filter, where);
  if (paths.every((path) => ISSUER_PATHS.has(path))) {
    return { cid: false, issuer: filtered };
  }
  if (!field.id || !field.purpose) {
    refuse(`${where} (${paths.join(', ')}) needs an id and a purpose: what is asked, and why.`);
  }
  return { cid: paths.every((path) => CID_PATH === path), issuer: false };
}

export interface RequestedItem {
  label: string;
  why: string;
}

/** What a checked proof request asks of the citizen, and why: every field but the filters on the issuer. */
export function requestedItems(definition: unknown): RequestedItem[] {
  const { input_descriptors: descriptors } = definition as {
    // eslint-disable-next-line camelcase
    input_descriptors: { constraints: { fields: { id: string; purpose: string; path: string[] }[] } }[];
  };
  return descriptors
    .flatMap((descriptor) => descriptor.constraints.fields)
    .filter((field) => !field.path.every((path) => ISSUER_PATHS.has(path)))
    .map((field) => ({ label: field.id, why: field.purpose }));
}

/** Returns true when the descriptor asks for the citizen ID number. */
function checkDescriptor(value: unknown, where: string, seen: Set<string>, fieldIds: Set<string>): boolean {
  const descriptor = only(value, ['id', 'name', 'purpose', 'schema', 'constraints'], where);
  if (!isText(descriptor.id) || seen.has(descriptor.id)) {
    refuse(`${where} needs an id of its own.`);
  }
  seen.add(descriptor.id);
  optionalText(descriptor.name, `${where} name`);
  optionalText(descriptor.purpose, `${where} purpose`);
  if (!isList(descriptor.schema)) {
    refuse(`${where} needs a schema uri.`);
  }
  descriptor.schema.forEach((schema) => {
    if (!isText(only(schema, ['uri'], `${where} schema`).uri)) {
      refuse(`${where} needs a schema uri.`);
    }
  });
  // No limit_disclosure: with `required`, the wallet matches no credential that cannot be disclosed selectively.
  const constraints = only(descriptor.constraints ?? {}, ['fields'], `${where} constraints`);
  if (!isList(constraints.fields)) {
    refuse(`${where} needs the fields it asks for.`);
  }
  const fields = constraints.fields.map((field, position) =>
    checkField(field, `${where}, field ${position + 1}`, fieldIds)
  );
  const asksForCid = fields.some((field) => field.cid);
  if (asksForCid && !fields.some((field) => field.issuer)) {
    refuse(`${where} asks for the citizen ID number, so it must also filter $.issuer to who may have issued it.`);
  }
  return asksForCid;
}

/**
 * FLOW-ORG-03 P5 and E4, as far as the service checks them at first release: the form of the presentation definition,
 * and that it asks for the citizen ID number (ADR-001). NDI reviews the items against the artefact agreement.
 */
export function checkProofRequest(value: unknown): { definition: Json; purpose: string } {
  const definition = only(value, ['id', 'name', 'purpose', 'input_descriptors'], 'The proof request');
  if (!isText(definition.id) || !isText(definition.purpose)) {
    refuse('The proof request needs an id and the purpose shown in the wallet.');
  }
  optionalText(definition.name, 'The proof request name');
  if (!isList(definition.input_descriptors)) {
    refuse('The proof request needs at least one input descriptor.');
  }
  const seen = new Set<string>();
  const fieldIds = new Set<string>();
  const asksForCid = definition.input_descriptors.map((descriptor, index) =>
    checkDescriptor(descriptor, `Input descriptor ${index + 1}`, seen, fieldIds)
  );
  if (!asksForCid.includes(true)) {
    refuse(`The proof request must ask for the citizen ID number: a field with the path ${CID_PATH}.`);
  }
  return { definition, purpose: definition.purpose };
}
