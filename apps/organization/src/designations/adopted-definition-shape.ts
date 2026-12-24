/**
 * FLOW-ORG-03 AC-05, S3: the citizen is asked exactly what the officer adopted. The request goes through the gateway
 * (D13), whose validation keeps only the presentation-definition properties its DTO declares and refuses some values,
 * and the verification service then passes on only the definition's id, name, purpose and input descriptors. A
 * definition that uses anything else would be changed or refused on the way, so it is refused here, before it is sent.
 * So are the few things the gateway passes on but the agent refuses, such as an empty top-level name or purpose, or
 * an id used twice.
 *
 * This mirrors `ProofRequestPresentationDefinition` in the gateway's `request-proof.dto.ts`; a test runs the gateway's
 * own validation pipe over both kinds of definition, so the two cannot drift apart unnoticed.
 */

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  Boolean(value) && 'object' === typeof value && !Array.isArray(value);
const isText = (value: unknown): boolean => 'string' === typeof value && '' !== value;
// A key of the JSON itself, never one inherited from Object, such as `constructor`.
const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

/** The paths this level's own keys may take, and a check for each. */
type Shape = Record<string, (value: unknown, at: string, found: string[]) => void>;

function checkObject(value: unknown, at: string, shape: Shape, found: string[]): void {
  if (!isRecord(value)) {
    found.push(at);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const where = at ? `${at}.${key}` : key;
    if (has(shape, key)) {
      shape[key](item, where, found);
    } else {
      found.push(where);
    }
  }
}

function checkList(
  value: unknown,
  at: string,
  found: string[],
  each: (item: unknown, at: string, found: string[]) => void
): void {
  if (!Array.isArray(value) || 0 === value.length) {
    found.push(at);
    return;
  }
  value.forEach((item, index) => each(item, `${at}[${index}]`, found));
}

/** An object of this shape that also has each of the required keys. */
function checkRequired(value: unknown, at: string, shape: Shape, required: string[], found: string[]): void {
  checkObject(value, at, shape, found);
  if (isRecord(value)) {
    required.filter((key) => !has(value, key)).forEach((key) => found.push(`${at}.${key}`));
  }
}

const text = (value: unknown, at: string, found: string[]): void => {
  if (!isText(value)) {
    found.push(at);
  }
};

// Presentation Exchange v1 allows a string or a number only, and the agent refuses anything else.
const filterConst = (value: unknown, at: string, found: string[]): void => {
  const sendable = 'string' === typeof value || ('number' === typeof value && Number.isFinite(value));
  if (!sendable) {
    found.push(at);
  }
};

const FILTER: Shape = { type: text, pattern: text, const: filterConst };

const FIELD: Shape = {
  id: text,
  path: (value, at, found) => checkList(value, at, found, text),
  purpose: text,
  filter: (value, at, found) => checkRequired(value, at, FILTER, ['type'], found)
};

const CONSTRAINTS: Shape = {
  fields: (value, at, found) =>
    checkList(value, at, found, (item, where, into) => checkRequired(item, where, FIELD, ['path'], into))
  // No `limit_disclosure`: the gateway drops it, and with `required` the NDI app would find no credential to share.
};

const SCHEMA: Shape = { uri: text };

const DESCRIPTOR: Shape = {
  id: text,
  name: text,
  purpose: text,
  schema: (value, at, found) =>
    checkList(value, at, found, (item, where, into) => checkRequired(item, where, SCHEMA, ['uri'], into)),
  constraints: (value, at, found) => checkObject(value, at, CONSTRAINTS, found)
};

// An empty top-level `name` or `purpose` passes the gateway's `@IsString()`, but the agent refuses it.
const DEFINITION: Shape = {
  id: text,
  name: text,
  purpose: text,
  // eslint-disable-next-line camelcase
  input_descriptors: (value, at, found) =>
    checkList(value, at, found, (item, where, into) => checkRequired(item, where, DESCRIPTOR, ['id', 'schema'], into))
};

/**
 * The agent refuses an input descriptor id, or a field id, used twice anywhere in the definition, as #218's draft check
 * does. The repeat is named, not the first use.
 */
function checkRepeatedIds(definition: unknown, found: string[]): void {
  const descriptors =
    isRecord(definition) && Array.isArray(definition.input_descriptors) ? definition.input_descriptors : [];
  const descriptorIds = new Set<string>();
  const fieldIds = new Set<string>();
  const once = (seen: Set<string>, id: unknown, at: string): void => {
    if (!isText(id)) {
      return;
    }
    if (seen.has(id as string)) {
      found.push(at);
    }
    seen.add(id as string);
  };
  descriptors.forEach((descriptor, index) => {
    if (!isRecord(descriptor)) {
      return;
    }
    once(descriptorIds, descriptor.id, `input_descriptors[${index}].id`);
    const fields = isRecord(descriptor.constraints) ? descriptor.constraints.fields : undefined;
    (Array.isArray(fields) ? fields : []).forEach((field, position) => {
      if (isRecord(field)) {
        once(fieldIds, field.id, `input_descriptors[${index}].constraints.fields[${position}].id`);
      }
    });
  });
}

/**
 * The parts of a presentation definition that the gateway would drop, or refuse, on the way to the agent: their paths
 * only (such as `input_descriptors[0].constraints.fields[1].optional`), never their values. Empty means the definition
 * reaches the agent as it is.
 */
export function partsTheGatewayWouldChange(definition: unknown): string[] {
  const found: string[] = [];
  checkRequired(definition, '', DEFINITION, ['id', 'input_descriptors'], found);
  checkRepeatedIds(definition, found);
  return found.map((path) => path.replace(/^\./, '') || '(the definition)');
}
