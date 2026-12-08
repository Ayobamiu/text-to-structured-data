/**
 * OpenAI structured-outputs strict-mode checker.
 *
 * `response_format: { type: 'json_schema', strict: true }` rejects a schema
 * with HTTP 400 unless, at every object level, `additionalProperties` is
 * `false` and `required` lists every key in `properties`. The root must be an
 * object, and a few composition keywords are not supported at all.
 *
 * A bad schema is a deterministic failure: retrying the same call can never
 * succeed. Check before calling (and at schema registration) so the error is
 * caught once, with a path, instead of burning the retry budget.
 *
 * https://platform.openai.com/docs/guides/structured-outputs#supported-schemas
 */

type Node = Record<string, unknown>;

export interface StrictViolation {
  path: string;
  problem: string;
}

const UNSUPPORTED_KEYWORDS = [
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
  'patternProperties',
] as const;

function isNode(v: unknown): v is Node {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function typesOf(node: Node): string[] {
  const t = node.type;
  if (typeof t === 'string') return [t];
  if (Array.isArray(t)) return t.filter((x): x is string => typeof x === 'string');
  return [];
}

export function findStrictSchemaViolations(schema: unknown): StrictViolation[] {
  const out: StrictViolation[] = [];

  if (!isNode(schema)) {
    return [{ path: '$', problem: 'schema is not an object' }];
  }
  if (!typesOf(schema).includes('object')) {
    out.push({ path: '$', problem: 'root must be { "type": "object" }' });
  }

  const defs: Node = {
    ...(isNode(schema.$defs) ? schema.$defs : {}),
    ...(isNode(schema.definitions) ? schema.definitions : {}),
  };

  const visit = (node: unknown, path: string): void => {
    if (!isNode(node)) return;

    for (const kw of UNSUPPORTED_KEYWORDS) {
      if (kw in node) out.push({ path, problem: `"${kw}" is not supported in strict mode` });
    }

    if (typeof node.$ref === 'string') {
      const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(node.$ref);
      if (node.$ref !== '#' && (!m || !(m[2] in defs))) {
        out.push({ path, problem: `unresolvable $ref ${node.$ref}` });
      }
    }

    const isObject = typesOf(node).includes('object') || isNode(node.properties);
    if (isObject) {
      const props = isNode(node.properties) ? node.properties : {};
      if (node.additionalProperties !== false) {
        out.push({ path, problem: '"additionalProperties" must be false' });
      }
      const required = new Set(Array.isArray(node.required) ? node.required : []);
      const missing = Object.keys(props).filter((k) => !required.has(k));
      if (missing.length) {
        out.push({ path, problem: `"required" is missing: ${missing.join(', ')}` });
      }
      const extra = [...required].filter((k) => !(String(k) in props));
      if (extra.length) {
        out.push({ path, problem: `"required" names unknown properties: ${extra.join(', ')}` });
      }
      for (const [k, v] of Object.entries(props)) visit(v, `${path}.${k}`);
    }

    if (Array.isArray(node.items)) node.items.forEach((v, i) => visit(v, `${path}[${i}]`));
    else visit(node.items, `${path}[]`);
    if (Array.isArray(node.prefixItems)) node.prefixItems.forEach((v, i) => visit(v, `${path}[${i}]`));
    if (Array.isArray(node.anyOf)) node.anyOf.forEach((v, i) => visit(v, `${path}<anyOf ${i}>`));
  };

  visit(schema, '$');
  for (const [name, def] of Object.entries(defs)) visit(def, `$defs.${name}`);
  return out;
}

export class InvalidStrictSchemaError extends Error {
  readonly violations: StrictViolation[];
  /** Same input, same rejection: the worker must not retry this. */
  readonly retryable = false;

  constructor(schemaName: string, violations: StrictViolation[]) {
    const shown = violations.slice(0, 5).map((v) => `${v.path}: ${v.problem}`).join('; ');
    const more = violations.length > 5 ? ` (+${violations.length - 5} more)` : '';
    super(`Schema "${schemaName}" is not valid for OpenAI strict mode: ${shown}${more}`);
    this.name = 'InvalidStrictSchemaError';
    this.violations = violations;
  }
}

export function assertStrictSchema(schemaName: string, schema: unknown): void {
  const violations = findStrictSchemaViolations(schema);
  if (violations.length) throw new InvalidStrictSchemaError(schemaName, violations);
}
