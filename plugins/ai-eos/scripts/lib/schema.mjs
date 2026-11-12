// Zero-dependency validator for the JSON Schema subset AI-EOS uses.
// Any keyword outside SUPPORTED throws at validation time, so a schema can never
// silently pass data it was meant to constrain.
import path from 'node:path';
import { readJson } from './io.mjs';
import { pluginRoot } from './paths.mjs';

const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', '$defs']);
const SUPPORTED = new Set([
  'type', 'enum', 'const', 'required', 'properties', 'additionalProperties', 'items',
  'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'format',
  'minimum', 'maximum', '$ref', 'anyOf',
]);
const FORMATS = {
  'date-time': (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)),
};

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref "${ref}" (only local refs)`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part];
    if (node === undefined) throw new Error(`Unresolvable $ref "${ref}"`);
  }
  return node;
}

function walk(schema, data, at, root, errors) {
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${at || '/'}: not allowed`);
    return;
  }
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED.has(key) && !ANNOTATIONS.has(key)) {
      throw new Error(`Unsupported schema keyword "${key}" at ${at || '/'}`);
    }
  }
  if (schema.$ref) {
    walk(resolveRef(root, schema.$ref), data, at, root, errors);
  }
  const where = at || '/';
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(data, t))) {
      errors.push(`${where}: expected ${types.join('|')}, got ${typeOf(data)}`);
      return;
    }
  }
  if (schema.const !== undefined && JSON.stringify(data) !== JSON.stringify(schema.const)) {
    errors.push(`${where}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(data))) {
    errors.push(`${where}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (schema.anyOf) {
    const ok = schema.anyOf.some((sub) => {
      const subErrors = [];
      walk(sub, data, at, root, subErrors);
      return subErrors.length === 0;
    });
    if (!ok) errors.push(`${where}: does not match any allowed shape`);
  }
  if (typeof data === 'string') {
    if (schema.minLength !== undefined && data.length < schema.minLength) {
      errors.push(`${where}: shorter than ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && data.length > schema.maxLength) {
      errors.push(`${where}: longer than ${schema.maxLength} characters`);
    }
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(data)) {
      errors.push(`${where}: does not match pattern ${schema.pattern}`);
    }
    if (schema.format) {
      const check = FORMATS[schema.format];
      if (!check) throw new Error(`Unsupported format "${schema.format}"`);
      if (!check(data)) errors.push(`${where}: not a valid ${schema.format}`);
    }
  }
  if (typeof data === 'number') {
    if (schema.minimum !== undefined && data < schema.minimum) errors.push(`${where}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && data > schema.maximum) errors.push(`${where}: above maximum ${schema.maximum}`);
  }
  if (Array.isArray(data)) {
    if (schema.minItems !== undefined && data.length < schema.minItems) errors.push(`${where}: needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && data.length > schema.maxItems) errors.push(`${where}: allows at most ${schema.maxItems} item(s)`);
    if (schema.uniqueItems) {
      const seen = new Set(data.map((d) => JSON.stringify(d)));
      if (seen.size !== data.length) errors.push(`${where}: items must be unique`);
    }
    if (schema.items) data.forEach((item, i) => walk(schema.items, item, `${at}/${i}`, root, errors));
  }
  if (typeOf(data) === 'object') {
    for (const req of schema.required || []) {
      if (!(req in data)) errors.push(`${where}: missing required property "${req}"`);
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(data)) {
      if (k in props) {
        walk(props[k], v, `${at}/${k}`, root, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${where}: unexpected property "${k}"`);
      } else if (typeof schema.additionalProperties === 'object') {
        walk(schema.additionalProperties, v, `${at}/${k}`, root, errors);
      }
    }
  }
}

/** Validate data against a schema object. Returns a list of error strings (empty = valid). */
export function validate(schema, data) {
  const errors = [];
  walk(schema, data, '', schema, errors);
  return errors;
}

const loaded = new Map();

/** Load a bundled schema by short name, e.g. "agent-report". */
export function loadSchema(name) {
  if (!loaded.has(name)) {
    const file = path.join(pluginRoot(), 'schemas', `${name}.schema.json`);
    const schema = readJson(file);
    if (!schema) throw new Error(`Schema not found: ${file}`);
    loaded.set(name, schema);
  }
  return loaded.get(name);
}

/** Schema versions this plugin reads and writes, by schema name. Bump together with a migration in lib/migrate.mjs. */
export const SCHEMA_VERSIONS = Object.freeze({ 'workflow-state': 1, task: 1, config: 1 });

/**
 * Why a document's schema_version cannot be used, or null when it matches the plugin's version.
 * A missing version counts as 0 (written before versioning existed).
 */
export function versionProblem(name, version, label = name) {
  const current = SCHEMA_VERSIONS[name];
  if (current === undefined) return null;
  const v = version === undefined ? 0 : version;
  if (!Number.isInteger(v) || v < 0) return `${label}: schema_version must be a non-negative integer (got ${JSON.stringify(version)})`;
  if (v === current) return null;
  if (v < current) {
    return `${label} uses schema version ${v}, older than the version ${current} this plugin expects. Run \`aieos migrate\` (add --dry-run to preview) to upgrade the workspace.`;
  }
  return `${label} uses schema version ${v}, newer than the version ${current} this plugin supports: the workspace was written by a newer AI-EOS. Update the ai-eos plugin; do not edit the file by hand.`;
}

export function validateWith(name, data) {
  if (SCHEMA_VERSIONS[name] !== undefined && data && typeof data === 'object' && !Array.isArray(data)) {
    // Same-version documents fall through to the structural check; any other version is reported on its own.
    const problem = versionProblem(name, data.schema_version, 'this file');
    if (problem) return [`/schema_version: ${problem}`];
  }
  return validate(loadSchema(name), data);
}
