/**
 * A Playbook's result format (docs/PLAN-playbook-obrazac-i-format.md, part B):
 * a small JSON Schema subset, checked by hand like ANSWER_SCHEMA's toCalls --
 * no dependency. Saving a Playbook checks the schema; the worker's `done`
 * checks its `result` against it, and every error names its field path.
 */

export type ResultSchema = {
  readonly type: 'object' | 'array' | 'string' | 'number' | 'boolean';
  readonly description?: string;
  readonly properties?: Readonly<Record<string, ResultSchema>>;
  readonly required?: readonly string[];
  readonly items?: ResultSchema;
  readonly minItems?: number;
  readonly enum?: readonly (string | number)[];
};

const TYPES = new Set(['object', 'array', 'string', 'number', 'boolean']);
const KEYS = new Set(['type', 'description', 'properties', 'required', 'items', 'minItems', 'enum']);
export const RESULT_MAX_DEPTH = 4;
export const RESULT_MAX_PROPERTIES = 20;

type Bad = { readonly ok: false; readonly field: string; readonly why: string };

/** The schema itself, at save time: only the subset, at most 4 deep and 20 properties. */
export function validateResultSchema(schema: unknown): { readonly ok: true } | Bad {
  let props = 0;
  const walk = (s: unknown, path: string, depth: number): Bad | null => {
    const at = path === '' ? 'result' : path;
    if (typeof s !== 'object' || s === null || Array.isArray(s)) return { ok: false, field: at, why: `"${at}" must be an object` };
    const r = s as Record<string, unknown>;
    for (const k of Object.keys(r)) if (!KEYS.has(k)) return { ok: false, field: at, why: `"${k}" is not supported in a result format` };
    if (typeof r['type'] !== 'string' || !TYPES.has(r['type'])) return { ok: false, field: at, why: `"${at}" needs a type: object, array, string, number or boolean` };
    if (depth > RESULT_MAX_DEPTH) return { ok: false, field: at, why: `a result format may be at most ${RESULT_MAX_DEPTH} levels deep` };
    if (r['description'] !== undefined && typeof r['description'] !== 'string') return { ok: false, field: at, why: 'description must be text' };
    if (r['enum'] !== undefined && (!Array.isArray(r['enum']) || r['enum'].length === 0 || !r['enum'].every((v) => typeof v === 'string' || typeof v === 'number'))) {
      return { ok: false, field: at, why: 'enum must be a non-empty list of values' };
    }
    // checkResult applies enum to text and numbers only: one it would skip, or could never match, is refused here.
    if (r['enum'] !== undefined && (r['enum'] as unknown[]).some((v) => typeof v !== r['type'])) {
      return { ok: false, field: at, why: `enum works only on text or number fields, with values of that type (on a list, put it on its items)` };
    }
    if (r['type'] === 'object') {
      const p = r['properties'];
      if (typeof p !== 'object' || p === null || Array.isArray(p)) return { ok: false, field: at, why: `"${at}" is a group and needs its fields` };
      const req = r['required'] ?? [];
      if (!Array.isArray(req) || !req.every((k) => typeof k === 'string' && k in (p as object))) return { ok: false, field: at, why: 'required may name only fields of this group' };
      for (const [k, v] of Object.entries(p)) {
        if (++props > RESULT_MAX_PROPERTIES) return { ok: false, field: at, why: `a result format may have at most ${RESULT_MAX_PROPERTIES} fields` };
        const bad = walk(v, path === '' ? k : `${path}.${k}`, depth + 1);
        if (bad) return bad;
      }
    } else if (r['properties'] !== undefined || r['required'] !== undefined) return { ok: false, field: at, why: 'only a group has fields' };
    if (r['type'] === 'array') {
      if (r['minItems'] !== undefined && (!Number.isInteger(r['minItems']) || (r['minItems'] as number) < 0)) return { ok: false, field: at, why: 'minItems must be a whole number' };
      if (r['items'] === undefined) return { ok: false, field: at, why: `"${at}" is a list and needs the shape of its items` };
      // A list's items sit at the list's own level: nalazi[].dokaz is two deep, like nalazi.dokaz.
      const bad = walk(r['items'], `${path}.items`, depth);
      if (bad) return bad;
    } else if (r['items'] !== undefined || r['minItems'] !== undefined) return { ok: false, field: at, why: 'only a list has items' };
    return null;
  };
  const root = walk(schema, '', 1);
  if (root) return root;
  if ((schema as ResultSchema).type !== 'object') return { ok: false, field: 'result', why: 'the result must be a group (object)' };
  return { ok: true };
}

/** The worker's result against the schema: the FIRST field that does not fit, with its path. */
export function checkResult(schema: ResultSchema, value: unknown): { readonly ok: true } | { readonly ok: false; readonly path: string; readonly why: string } {
  const walk = (s: ResultSchema, v: unknown, path: string): { ok: false; path: string; why: string } | null => {
    const at = path === '' ? 'result' : path;
    const got = Array.isArray(v) ? 'a list' : v === null ? 'null' : typeof v;
    if (s.type === 'object') {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, path: at, why: `field "${at}" must be an object, got ${got}` };
      const o = v as Record<string, unknown>;
      const missing = (s.required ?? []).find((k) => o[k] === undefined || o[k] === null || (typeof o[k] === 'string' && (o[k] as string).trim() === ''));
      if (missing !== undefined) {
        const p = path === '' ? missing : `${path}.${missing}`;
        return { ok: false, path: p, why: `missing field "${p}" (${path === '' ? 'the result' : `each "${path.replace(/\[\d+\]$/, '')}" item`} needs: ${(s.required ?? []).join(', ')})` };
      }
      for (const [k, sub] of Object.entries(s.properties ?? {})) {
        if (o[k] === undefined) continue;
        const bad = walk(sub, o[k], path === '' ? k : `${path}.${k}`);
        if (bad) return bad;
      }
      return null;
    }
    if (s.type === 'array') {
      if (!Array.isArray(v)) return { ok: false, path: at, why: `field "${at}" must be a list, got ${got}` };
      if (s.minItems !== undefined && v.length < s.minItems) return { ok: false, path: at, why: `field "${at}" needs at least ${s.minItems} item(s), got ${v.length}` };
      for (const [i, item] of v.entries()) {
        const bad = walk(s.items as ResultSchema, item, `${at}[${i}]`);
        if (bad) return bad;
      }
      return null;
    }
    if (typeof v !== s.type) return { ok: false, path: at, why: `field "${at}" must be ${s.type}, got ${got}` };
    if (s.enum !== undefined && !s.enum.includes(v as string | number)) return { ok: false, path: at, why: `field "${at}" must be one of: ${s.enum.join(', ')}` };
    return null;
  };
  return walk(schema, value, '') ?? { ok: true };
}

/** One line telling the worker the shape, for its system prompt. */
export function describeSchema(s: ResultSchema): string {
  if (s.type === 'object') {
    const req = new Set(s.required ?? []);
    return `{ ${Object.entries(s.properties ?? {}).map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${describeSchema(v)}`).join(', ')} }`;
  }
  if (s.type === 'array') return `list${s.minItems ? ` (at least ${s.minItems})` : ''} of ${describeSchema(s.items as ResultSchema)}`;
  return s.enum ? `${s.type} (one of ${s.enum.join(' | ')})` : s.type;
}
