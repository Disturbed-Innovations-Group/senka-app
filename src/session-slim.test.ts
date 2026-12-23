import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slimRecords, detailAt, SLIM_DETAIL } from './session-slim.ts';

const long = 'x'.repeat(SLIM_DETAIL + 500);
const log = [
  { t: 'session', id: 's' },
  { t: 'tool', name: 'bash', callId: 'c1', input: { command: 'y'.repeat(9000) } },
  { t: 'result', callId: 'c1', ok: true, detail: long },
  { t: 'tool', name: 'done', callId: 'c2', input: { report: 'all good', extra: 'z'.repeat(5000) } },
  { t: 'result', callId: 'c2', ok: true, detail: 'short' },
  { t: 'tool', name: 'plan', callId: 'c3', input: { steps: [] } },
];

test('a long result is trimmed to what a trace line draws, naming its length and index', () => {
  const s = slimRecords(log);
  assert.equal(s.length, log.length, 'every record keeps its position');
  const r = s[2]!;
  assert.equal((r['detail'] as string).length, SLIM_DETAIL);
  assert.equal(r['detailLength'], long.length);
  assert.equal(r['n'], 2);
  assert.deepEqual(s[4], log[4], 'a short result is untouched');
});

test('step reasoning stays in the local record while the panel receives the numbers', () => {
  const record = { t: 'step', inputTokens: 12, thinking: 'internal reasoning' };
  assert.deepEqual(slimRecords([record]), [{ t: 'step', inputTokens: 12 }]);
  assert.equal(record.thinking, 'internal reasoning');
});

test('tool inputs are dropped, except the report a done call echoes', () => {
  const s = slimRecords(log);
  assert.equal(s[1]!['input'], undefined);
  assert.equal(s[1]!['name'], 'bash');
  assert.equal(s[1]!['callId'], 'c1', 'the call id stays: the replay matches results to calls by it');
  assert.deepEqual(s[3]!['input'], { report: 'all good' });
  assert.equal(s[5]!['name'], 'plan');
});

test('the input is not modified', () => {
  const before = JSON.stringify(log);
  slimRecords(log);
  assert.equal(JSON.stringify(log), before);
});

test('the rest is read back by index, and only from a result', () => {
  const s = slimRecords(log);
  assert.equal(detailAt(log, s[2]!['n'] as number), long);
  assert.equal(detailAt(log, 1), null, 'a tool record is not a result');
  assert.equal(detailAt(log, 99), null);
  assert.equal(detailAt(log, -1), null);
  assert.equal(detailAt(log, Number.NaN), null);
});

test('the replay reads no tool input but a done report, so dropping the rest hides nothing', async () => {
  // The slim transcript drops every tool input except `done.report`, with no
  // way to fetch it back. That is only honest while the replay draws nothing
  // from an input -- pinned here, so a renderer added later that shows a
  // command or a path from `r.input` fails this rather than drawing blanks.
  const app = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js'), 'utf8');
  const start = app.indexOf('async function showSession(');
  const end = app.indexOf('\n  function finishOpen(', start);
  assert.ok(start !== -1 && end > start, 'the replay is where this test reads it');
  const replay = app.slice(start, end);
  const uses = replay.match(/\br\.input\b[?.\w]*/g) ?? [];
  assert.ok(uses.length > 0, 'the done report is still read');
  for (const u of uses) assert.match(u, /^r\.input\??\.report\b/, `the replay reads only the done report from an input, not ${u}`);
});

test('the panel draws the same number the daemon trims to, and asks for slim', async () => {
  const app = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js'), 'utf8');
  assert.match(app, new RegExp(`const TRACE_SHOWN = ${SLIM_DETAIL};`));
  assert.match(app, /host\.api\(`\/api\/session\/\$\{id\}\?slim=1`\)/);
  assert.match(app, /\/api\/session\/\$\{id\}\/detail\?n=\$\{n\}/);
});
