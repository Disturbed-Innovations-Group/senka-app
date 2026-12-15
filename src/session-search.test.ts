// Search by what was said in a session (owner, 2026-12-04).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fold, parseQuery, searchRecords } from './session-search.ts';
import type { Record_ } from './state.ts';
import { Store } from './state.ts';

const at = (n: number) => `2026-12-05T10:00:0${n}.000Z`;
const recs = (list: unknown[]) => list as Record_[];

test('the four sources are searched, and only them', () => {
  const records = recs([
    { t: 'session', at: at(0), id: 's', title: 'x', workDir: '', scope: [] },
    { t: 'user', at: at(1), text: 'pitanje o kapibari' },
    { t: 'assistant', at: at(2), provider: 'p', text: 'odgovor o zebri' },
    { t: 'outcome', at: at(3), provider: 'p', status: 'done', report: 'izvestaj o lami', plan: 'plan o tapiru' },
    { t: 'plan', at: at(4), provider: 'p', steps: [{ id: '1', text: 'korak o foki', state: 'done' }] },
    { t: 'tool', at: at(5), call: 'c', tool: 'bash', input: { command: 'echo nosorog' } },
    { t: 'result', at: at(6), call: 'c', ok: true, output: 'nosorog' },
  ]);
  const kind = (q: string) => searchRecords('s', records, parseQuery(q)!)?.top.map((h) => h.kind);
  assert.deepEqual(kind('kapibari'), ['user']);
  assert.deepEqual(kind('zebri'), ['assistant']);
  assert.deepEqual(kind('lami'), ['report']);
  assert.deepEqual(kind('tapiru'), ['plan']);
  assert.deepEqual(kind('foki'), ['plan']);
  assert.equal(searchRecords('s', records, parseQuery('nosorog')!), null, 'a tool output is never searched');
});

test('a Copilot brief is not searched -- what the person typed is', () => {
  const records = recs([{ t: 'user', at: at(1), text: 'RULES secretbrief do this', shown: 'napravi sliku' }]);
  assert.equal(searchRecords('s', records, parseQuery('secretbrief')!), null);
  assert.equal(searchRecords('s', records, parseQuery('sliku')!)?.hits, 1);
});

test('every word in one record, phrases, no case and no marks', () => {
  const records = recs([
    { t: 'user', at: at(1), text: 'Topaz je na listi' },
    { t: 'user', at: at(2), text: 'refund ide sutra' },
    { t: 'assistant', at: at(3), provider: 'p', text: 'Volim ĆEVAPE i Đuveč' },
  ]);
  assert.equal(searchRecords('s', records, parseQuery('topaz refund')!), null, 'the words are in two different records');
  assert.equal(searchRecords('s', records, parseQuery('cevape djuvec')!)?.hits, 1);
  assert.equal(searchRecords('s', records, parseQuery('"ide sutra"')!)?.hits, 1);
  assert.equal(searchRecords('s', records, parseQuery('"sutra ide"')!), null);
  assert.equal(parseQuery('a'), null);
  assert.equal(parseQuery('x'.repeat(201)), null);
  assert.equal(fold('ŠĐčžÉ'), 'sdcze', 'one character for one');
  assert.equal(searchRecords('s', recs([{ t: 'user', at: at(1), text: 'djuvec' }]), parseQuery('đuveč')!)?.hits, 1, 'and back: a typed đ finds a written dj');
});

test('the snippet marks the word in the ORIGINAL text and never shows a secret', () => {
  const records = recs([
    { t: 'user', at: at(1), text: 'Kucam ćevapi ovde' },
    { t: 'user', at: at(2), text: 'kljuc je sk-' + 'abcdefghijklmnopqrstuvwxyz123456 za stripe' },
    { t: 'user', at: at(3), text: 'Authorization: Bearer abcdefghijklmnop1234 tu' },
  ]);
  const h = searchRecords('s', records, parseQuery('cevapi')!)!.top[0]!;
  assert.equal(h.snippet.slice(h.mark[0]![0], h.mark[0]![1]), 'ćevapi');
  const s = searchRecords('s', records, parseQuery('stripe')!)!.top[0]!;
  assert.doesNotMatch(s.snippet, /sk-abcdef/);
  assert.equal(searchRecords('s', records, parseQuery('abcdefghijklmnop1234')!)?.top.length ?? 0, 0, 'a word inside a secret gives no snippet');
});

test('newest first, at most three snippets, every hit counted', () => {
  const records = recs([1, 2, 3, 4, 5].map((n) => ({ t: 'user', at: at(n), text: `kiwi ${n}` })));
  const r = searchRecords('s', records, parseQuery('kiwi')!)!;
  assert.equal(r.hits, 5);
  assert.equal(r.newest, at(5));
  assert.deepEqual(r.top.map((x) => x.at), [at(5), at(4), at(3)]);
});

test('the rail shows a conversation hit only under its own rules, and draws the snippet as text', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const lift = (name: string) => {
    const start = src.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, name);
    return src.slice(start, src.indexOf('\n  }', start) + 4);
  };
  const make = (textSearch: unknown) => new Function(
    `const state = { personal: { tags: {} }, textSearch: ${JSON.stringify(textSearch)} };
     if (state.textSearch) state.textSearch.hits = new Map(state.textSearch.hits);
     ${lift('repoKey')}; ${lift('filterSessions')}; return filterSessions;`,
  )() as (s: unknown[], w: string, r: string) => { id: string }[];
  const rows = [
    { id: 'a', title: 'Topaz', workDir: 'C:\\repo\\stvorio' },
    { id: 'b', title: 'Other', workDir: 'C:\\repo\\senka' },
    { id: 'c', title: 'Gone', workDir: 'C:\\repo\\stvorio', done: true },
  ];
  const hits = [['b', []], ['c', []]];
  const ids = (f: ReturnType<typeof make>, w: string, r = '') => f(rows, w, r).map((x) => x.id);
  assert.deepEqual(ids(make({ word: 'flamingo', hits }), 'Flamingo'), ['b'], 'a hit passes; a done session stays hidden');
  assert.deepEqual(ids(make({ word: 'flamingo', hits }), 'flamingo', 'C:\\repo\\stvorio'), [], 'the repo filter holds for hits');
  assert.deepEqual(ids(make({ word: 'other word', hits }), 'flamingo'), [], 'an answer for another word is ignored');
  assert.deepEqual(ids(make(null), 'topaz'), ['a'], 'the name search is unchanged');
  // The snippet line is built from text nodes and <mark> elements, never parsed as HTML.
  const from = src.indexOf("line.className = 'fo-row-said'");
  const draw = src.slice(from, src.indexOf('open.append(line);', from));
  assert.match(draw, /createElement\('mark'\)/);
  assert.doesNotMatch(draw, /innerHTML/);
});

test('the route searches the rail\'s rows: a removed session is in neither', async () => {
  const { Daemon } = await import('./daemon.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-search-'));
  const daemon = new Daemon({ port: 0, stateRoot: root, providers: [], system: 'test system' });
  const { port, close } = await daemon.start();
  try {
    const store = new Store(root);
    const kept = await store.create('Prvi', root, []);
    const gone = await store.create('Drugi', root, []);
    await store.append(kept, { t: 'user', at: new Date().toISOString(), text: 'razgovor o flamingu' });
    await store.append(gone, { t: 'user', at: new Date().toISOString(), text: 'i ovde o flamingu' });
    (Reflect.get(daemon, 'removedSessions') as Set<string>).add(gone);
    const search = (q: string) => fetch(`http://127.0.0.1:${port}/api/sessions/search?q=${encodeURIComponent(q)}`);
    const r = await search('flamingu');
    assert.equal(r.status, 200);
    const body = await r.json() as { sessions: { id: string; top: { snippet: string }[] }[] };
    assert.deepEqual(body.sessions.map((s) => s.id), [kept]);
    assert.match(body.sessions[0]!.top[0]!.snippet, /flamingu/);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json() as { sessions: { id: string }[] };
    const listed = new Set(status.sessions.map((s) => s.id));
    assert.ok(body.sessions.every((s) => listed.has(s.id)), 'search returns a subset of the rail');
    assert.equal(listed.has(gone), false);
    assert.equal((await search('')).status, 400);
    assert.equal((await search('a')).status, 400);
  } finally {
    await close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
