// A Playbook's result format (docs/PLAN-playbook-obrazac-i-format.md, part B).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkResult, describeSchema, validateResultSchema, type ResultSchema } from './playbook-result.ts';

const weekly: ResultSchema = {
  type: 'object',
  required: ['nalazi'],
  properties: {
    nalazi: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['nalaz', 'dokaz', 'sledeciKorak'],
        properties: {
          nalaz: { type: 'string' },
          dokaz: { type: 'string' },
          sledeciKorak: { type: 'string' },
          sledeciKoraci: { type: 'array', items: { type: 'object', required: ['korak', 'ko'], properties: { korak: { type: 'string' }, ko: { type: 'string', enum: ['vlasnik', 'Senka'] } } } },
        },
      },
    },
  },
};
const item = { nalaz: 'a', dokaz: 'b', sledeciKorak: 'c' };

test('the schema is checked at save time, with the field named', () => {
  assert.deepEqual(validateResultSchema(weekly), { ok: true });
  assert.equal((validateResultSchema({ type: 'object', properties: { x: { type: 'string', pattern: 'a' } } }) as { why: string }).why, '"pattern" is not supported in a result format');
  assert.equal(validateResultSchema({ type: 'string' }).ok, false, 'the root is a group');
  const deep = { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'object', properties: { d: { type: 'string' } } } } } } } } };
  assert.equal(validateResultSchema(deep).ok, false, 'five levels are refused');
  assert.equal(validateResultSchema({ type: 'object', required: ['x'], properties: {} }).ok, false);
  assert.equal(validateResultSchema({ type: 'object', properties: { l: { type: 'array' } } }).ok, false, 'a list needs items');
  const withField = (f: object) => validateResultSchema({ type: 'object', properties: { f } });
  assert.deepEqual(withField({ type: 'array', items: { type: 'number' }, enum: [1] }), { ok: false, field: 'f', why: 'enum works only on text or number fields, with values of that type (on a list, put it on its items)' });
  assert.equal(withField({ type: 'boolean', enum: ['true'] }).ok, false, 'never checked on a yes/no');
  assert.equal(withField({ type: 'number', enum: ['1'] }).ok, false, 'a value of another type can never match');
  assert.deepEqual(withField({ type: 'array', items: { type: 'number', enum: [1] } }), { ok: true });
});

test('a result is checked field by field and the first misfit is named by its path', () => {
  assert.deepEqual(checkResult(weekly, { nalazi: [item] }), { ok: true });
  assert.equal((checkResult(weekly, undefined) as { path: string }).path, 'result');
  assert.equal((checkResult(weekly, {}) as { path: string }).path, 'nalazi');
  assert.equal((checkResult(weekly, { nalazi: [] }) as { path: string }).path, 'nalazi');
  const r = checkResult(weekly, { nalazi: [item, { nalaz: 'x', sledeciKorak: 'y' }] });
  assert.equal((r as { path: string }).path, 'nalazi[1].dokaz');
  assert.match((r as { why: string }).why, /missing field "nalazi\[1\]\.dokaz" \(each "nalazi" item needs: nalaz, dokaz, sledeciKorak\)/);
  assert.equal((checkResult(weekly, { nalazi: [{ ...item, dokaz: '  ' }] }) as { path: string }).path, 'nalazi[0].dokaz', 'an empty proof is no proof');
  assert.match((checkResult(weekly, { nalazi: 'x' }) as { why: string }).why, /must be a list, got string/);
  const nested = checkResult(weekly, { nalazi: [{ ...item, sledeciKoraci: [{ korak: 'a', ko: 'Senka' }, { korak: 'b', ko: 'neko' }] }] });
  assert.equal((nested as { path: string }).path, 'nalazi[0].sledeciKoraci[1].ko');
});

test('the worker is told the shape in one line', () => {
  assert.equal(describeSchema({ type: 'object', required: ['n'], properties: { n: { type: 'array', minItems: 1, items: { type: 'string' } }, m: { type: 'number' } } }), '{ n: list (at least 1) of string, m?: number }');
});
