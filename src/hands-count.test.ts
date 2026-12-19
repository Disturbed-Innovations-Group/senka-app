import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countSession, handsBlock, handsSince } from './hands-count.ts';

const SINCE = '2026-11-22T00:00:00.000Z';
const at = '2026-11-22T10:00:00.000Z';
const old = '2026-11-20T10:00:00.000Z';

const worked = [
  { t: 'tool', at, name: 'mcp__stvorio__list_projects' },
  { t: 'result', at, ok: false, detail: 'ERROR: Refused by policy: mcp__stvorio__list_projects searches outside this Copilot session.' },
  { t: 'result', at, ok: false, detail: 'ERROR: unknown tool: mcp__stvorio__create_folder' },
  { t: 'result', at, ok: false, detail: 'ERROR: no such path: x' },
  { t: 'result', at, ok: true, detail: 'Refused by policy appears in a file that was read' },
  { t: 'result', at: old, ok: false, detail: 'ERROR: Refused by policy: before the window' },
  { t: 'outcome', at, report: '1. **Šta se desilo:** Ne mogu da pokrenem to odavde.' },
  { t: 'outcome', at, report: 'Folder je napravljen i tri slike su premeštene.' },
];

test('refusals and "I cannot" answers are counted in a session that called the app, inside the window only', () => {
  const c = countSession(worked, SINCE, 'mcp__stvorio__');
  assert.deepEqual({ refused: c?.refused, cannot: c?.cannot }, { refused: 2, cannot: 1 });
  assert.equal(c?.examples.length, 3);
  // A session that never called the app is not this counter's business, whatever it was refused.
  assert.equal(countSession(worked.filter((r) => r.t !== 'tool'), SINCE, 'mcp__stvorio__'), null);
  assert.equal(countSession([{ t: 'tool', at, name: 'mcp__stvorio__list_canvas' }, { t: 'outcome', at, report: 'I cannot open that folder from here.' }], SINCE, 'mcp__stvorio__')?.cannot, 1);
});

test('the day\'s logs are read from disk: an old log is skipped, a torn last line does not lose the rest, and the block names the numbers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hands-count-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = (rs: readonly object[]): string => rs.map((r) => JSON.stringify(r)).join('\n');
  await writeFile(join(dir, 'a.jsonl'), `${lines(worked)}\n{"t":"result","at":"${at}","ok":fal`);
  await writeFile(join(dir, 'b.jsonl'), lines([{ t: 'tool', at, name: 'bash' }, { t: 'result', at, ok: false, detail: 'ERROR: Refused by policy: x' }]));
  await writeFile(join(dir, 'stale.jsonl'), lines(worked));
  await utimes(join(dir, 'stale.jsonl'), new Date(old), new Date(old));
  const c = await handsSince(dir, SINCE, 'mcp__stvorio__');
  assert.deepEqual({ sessions: c.sessions, refused: c.refused, cannot: c.cannot, unreadable: c.unreadable }, { sessions: 1, refused: 2, cannot: 1, unreadable: 0 });
  const block = handsBlock('Stvorio', c);
  assert.match(block, /Sesija koje su radile sa Stvorio-om: 1\. Poziva koje je sistem odbio: 2\. Odgovora u kojima je Senka rekla da nešto ne može: 1\./);
  assert.match(block, /- odbijeno: ERROR: Refused by policy/);
});
