/**
 * The merge queue in the ORDER WORK IS DONE, with each job's place and a step
 * track that is also its progress bar (owner's ask 2026-10-07). Newest-first
 * with "6 min" on every row read as the work order and as a countdown.
 *
 * Like rail-row-crash.test.ts, the real functions are lifted out of web/app.js
 * by name and RUN against a minimal fake DOM -- a copy would stay green through
 * the next edit of app.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  let depth = 0;
  let started = false;
  for (let i = head; i < src.length; i++) {
    const c = src[i];
    if (c === '{') {
      depth++;
      started = true;
    } else if (c === '}') {
      depth--;
      if (started && depth === 0) return src.slice(head, i + 1);
    }
  }
  throw new Error(`unbalanced ${name}`);
}

function liftLine(src: string, decl: string): string {
  const at = src.indexOf(decl);
  assert.notEqual(at, -1, `${decl} is no longer in web/app.js`);
  // CRLF checkouts too: the statement ends at the first `;` that ends a line.
  const end = /;\r?\n/.exec(src.slice(at));
  assert.ok(end, `${decl} has no end`);
  return src.slice(at, at + end.index + 1);
}

interface El {
  tag: string;
  className: string;
  textContent: string;
  title: string;
  style: Record<string, string>;
  children: El[];
  attrs: Record<string, string>;
  append: (...c: El[]) => void;
  setAttribute: (k: string, v: string) => void;
}
const el = (tag: string): El => {
  const e: El = {
    tag, className: '', textContent: '', title: '', style: {}, children: [], attrs: {},
    append: (...c) => void e.children.push(...c),
    setAttribute: (k, v) => void (e.attrs[k] = v),
  };
  return e;
};

async function load() {
  const src = await readFile(APP, 'utf8');
  const code = [
    liftLine(src, 'const STEP_ORDER ='),
    liftLine(src, 'const STEP_LABEL ='),
    liftLine(src, 'const minutesSince ='),
    lift(src, 'orderMergeJobs'),
    lift(src, 'stepTrack'),
    'return { orderMergeJobs, stepTrack };',
  ].join('\n');
  const document = { createElement: el };
  return new Function('document', code)(document) as {
    orderMergeJobs: (j: Record<string, unknown>[]) => Record<string, unknown>[];
    stepTrack: (j: Record<string, unknown>) => El | null;
  };
}

test('the list is the work order: running #1s first, then by place, then stopped, landed, then folded history', async () => {
  const { orderMergeJobs } = await load();
  const rows = [
    { id: 'landed', daemon: true, state: 'merged', updatedAt: '2026-10-07T12:00:00Z' },
    { id: 's3', daemon: true, state: 'queued', position: 3, repoName: 'senka' },
    { id: 'old', daemon: true, state: 'failed', superseded: true, updatedAt: '2026-10-06T12:00:00Z' },
    { id: 's1', daemon: true, state: 'merging', position: 1, repoName: 'senka' },
    { id: 'stopped', daemon: true, state: 'needs-owner', updatedAt: '2026-10-07T11:00:00Z' },
    { id: 't1', daemon: true, state: 'checking', position: 1, repoName: 'stvorio-development' },
    { id: 's2', daemon: true, state: 'queued', position: 2, repoName: 'senka' },
  ];
  assert.deepEqual(orderMergeJobs(rows).map((r) => r['id']), ['s1', 't1', 's2', 's3', 'stopped', 'landed', 'old']);
});

test('the step track fills the steps behind, marks the current one, and says the time against the usual', async () => {
  const { stepTrack } = await load();
  const started = new Date(Date.now() - 6 * 60_000).toISOString();
  const wrap = stepTrack({ step: 'proof', startedAt: started, usualMin: 10, position: 1 })!;
  const track = wrap.children[0]!;
  assert.deepEqual(
    track.children.map((s) => s.className),
    ['fo-step fo-step-done', 'fo-step fo-step-done', 'fo-step fo-step-done', 'fo-step fo-step-done', 'fo-step fo-step-now', 'fo-step'],
  );
  assert.equal(track.attrs['aria-label'], 'Step 5 of 6: Proof');
  const bar = wrap.children.find((c) => c.className.startsWith('fo-job-time'))!;
  assert.equal(bar.children[0]!.style['width'], '60%');
  assert.match(wrap.children.at(-1)!.textContent, /Proof · 6 of usually ~10 min/);
});

test('past the usual time the bar turns amber and says so; a waiting job says its place and start; done is all filled', async () => {
  const { stepTrack } = await load();
  const over = stepTrack({ step: 'lock', startedAt: new Date(Date.now() - 15 * 60_000).toISOString(), usualMin: 10, position: 1 })!;
  assert.ok(over.children.some((c) => c.className === 'fo-job-time fo-job-time-over'));
  assert.match(over.children.at(-1)!.textContent, /slower than usual/);

  const waiting = stepTrack({ step: 'wait', position: 3, etaMin: 30, usualMin: 10 })!;
  assert.match(waiting.children.at(-1)!.textContent, /Waiting · #3 · starts in ~20 min/);

  const done = stepTrack({ step: 'done' })!;
  assert.ok(done.children[0]!.children.every((s) => s.className === 'fo-step fo-step-done'));
  assert.equal(stepTrack({ step: null }), null, 'a stopped job shows its reason, not a track');
});
