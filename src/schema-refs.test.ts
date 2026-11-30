/**
 * Tool schemas sent over the openai-compat wire carry no `$ref`.
 *
 * Measured 2026-10-16..25: Kimi answered 400 "detected infinite recursion
 * without termination condition" at `properties.breakpoints` for 41 turns,
 * because the `rea` MCP server builds every schema from `$defs` references.
 * One such tool in the list sank the whole request.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineSchemaRefs } from './providers.ts';

const hasRef = (v: unknown): boolean => JSON.stringify(v).includes('"$ref"') || JSON.stringify(v).includes('"$defs"');

// Trimmed copy of rea's observe_native_calls schema: a chain, not a cycle.
const REA_LIKE = {
  $defs: {
    __schema0: { items: { $ref: '#/$defs/__schema1' }, minItems: 1, type: 'array' },
    __schema1: {
      oneOf: [
        {
          properties: { kind: { const: 'function', type: 'string' }, name: { $ref: '#/$defs/__schema2', description: 'Exact symbol name.' } },
          required: ['kind', 'name'],
          type: 'object',
        },
      ],
    },
    __schema2: { pattern: '^[^\\x00]*$', type: 'string' },
  },
  properties: { breakpoints: { $ref: '#/$defs/__schema0' } },
  required: ['breakpoints'],
  type: 'object',
};

test('a $defs chain is inlined into plain schemas', () => {
  const out = inlineSchemaRefs(REA_LIKE) as any;
  assert.equal(hasRef(out), false);
  assert.equal(out.properties.breakpoints.type, 'array');
  assert.equal(out.properties.breakpoints.minItems, 1);
  const name = out.properties.breakpoints.items.oneOf[0].properties.name;
  assert.equal(name.type, 'string');
  // A sibling beside $ref survives the merge.
  assert.equal(name.description, 'Exact symbol name.');
  assert.deepEqual(out.required, ['breakpoints']);
});

test('a truly recursive schema stops at the cycle instead of looping', () => {
  const tree = {
    $defs: { node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/$defs/node' } } } } },
    properties: { root: { $ref: '#/$defs/node' } },
    type: 'object',
  };
  const out = inlineSchemaRefs(tree) as any;
  assert.equal(hasRef(out), false);
  assert.equal(out.properties.root.type, 'object');
  assert.deepEqual(out.properties.root.properties.children.items, {});
});

test('a schema without refs, and a remote ref, pass through safely', () => {
  const plain = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  assert.deepEqual(inlineSchemaRefs(plain), plain);
  const remote = { type: 'object', properties: { x: { $ref: 'https://example.com/s.json', description: 'kept' } } };
  assert.deepEqual(inlineSchemaRefs(remote), { type: 'object', properties: { x: { description: 'kept' } } });
});

test('a malformed %-escape, a false target and a doubling DAG never break the request', () => {
  const bad = { type: 'object', properties: { a: { $ref: '#/$defs/a%ZZ' } }, $defs: {} };
  assert.deepEqual(inlineSchemaRefs(bad), { type: 'object', properties: { a: {} } });

  const never = { type: 'object', properties: { a: { $ref: '#/$defs/no' } }, $defs: { no: false } };
  assert.deepEqual(inlineSchemaRefs(never), { type: 'object', properties: { a: false } });

  // Each level references the next twice: 2^20 leaves without a cap.
  const defs: Record<string, unknown> = { l20: { type: 'string' } };
  for (let i = 19; i >= 0; i--) defs[`l${i}`] = { type: 'object', properties: { x: { $ref: `#/$defs/l${i + 1}` }, y: { $ref: `#/$defs/l${i + 1}` } } };
  const dag = { $defs: defs, type: 'object', properties: { root: { $ref: '#/$defs/l0' } } };
  const size = JSON.stringify(inlineSchemaRefs(dag)).length;
  assert.ok(size < 2_000_000, `inlined to ${size} bytes`);
});

test('a property literally named like a keyword is kept as a name', () => {
  const s = { type: 'object', properties: { definitions: { type: 'string' } } };
  assert.deepEqual(inlineSchemaRefs(s), s);
});
