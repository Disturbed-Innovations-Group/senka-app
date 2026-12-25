// Search by what was said in a session (owner, 2026-12-04).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fold, parseQuery, searchRecords } from './session-search.ts';
import type { Record_ } from './state.ts';
import { Store } from './state.ts';
import { SearchIndex } from './search-index.ts';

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
  const marked = s.mark.map(([start, end]) => s.snippet.slice(start, end));
  assert.deepEqual(marked, ['stripe']);

  const visible = parseQuery('stripe')!;
  const fixture = (value: string) => recs([
    { t: 'user', at: at(1), text: 'Stripe uputstvo' },
    { t: 'assistant', at: at(2), text: `APP_API_KEY=${value}\nStripe potvrda` },
  ]);
  const first = searchRecords('s', fixture('synthetic-placeholder-one'), visible);
  assert.equal(first?.hits, 2);
  assert.equal(first?.newest, at(2));
  assert.deepEqual(first, searchRecords('s', fixture('synthetic-longer-placeholder-two'), visible));
});

test('the same public phrase and offsets are found for equivalent display text', () => {
  const records = recs([
    { t: 'user', at: at(1), text: 'Javni opis\n   za Stripe' },
    { t: 'user', at: at(2), text: 'Javni opis za Stripe' },
  ]);
  const terms = parseQuery('"opis za stripe"')!;
  const expected = {
    id: 's',
    hits: 2,
    newest: at(2),
    top: [2, 1].map((n) => ({
      at: at(n), kind: 'user', snippet: 'Javni opis za Stripe', mark: [[6, 20]],
    })),
  };
  assert.deepEqual(searchRecords('s', records, terms), expected);
  assert.deepEqual(searchRecords('s', records, terms), expected, 'same result from cache');
  assert.deepEqual(searchRecords('s', records, parseQuery('"opis   za Stripe"')!), expected);
  const extended = [...records, ...recs([{ t: 'user', at: at(3), text: 'opis za Stripe' }])];
  assert.equal(searchRecords('s', extended, terms, 1)?.hits, 3);
  assert.equal(searchRecords('s', extended, terms, 1)?.top[0]?.at, at(3));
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

test('the panel marks a limited message count and shows an exact count for a complete search', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const from = src.indexOf('  function messageCount(');
  const count = new Function('tr', src.slice(from, src.indexOf('\n  }', from) + 4) + '; return messageCount;')(
    (_en: string, sr: string) => sr);
  assert.equal(count({ hits: 2, capped: true }), 'Pronađene poruke: najmanje 2 · ');
  assert.equal(count({ hits: 2, capped: false }), 'Pronađene poruke: 2 · ');
});

test('the rail discards late answers after the conversation scope changes', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const lift = (signature: string) => {
    const from = src.indexOf(`  ${signature}(`);
    assert.notEqual(from, -1, signature);
    return src.slice(from, src.indexOf('\n  }', from) + 4);
  };
  type Search = { hits: Map<string, unknown> };
  const state = { filterWord: 'Flamingu', filterRepo: '', filterExclude: true, selectedFolder: null as string | null, textSearch: null as Search | null };
  type Answer = { sessions: { id: string; hits?: number; top: unknown[] }[] };
  const calls: { url: string; respond: (res: Answer) => void }[] = [];
  const host = { api: (url: string) => new Promise<Answer>((respond) => calls.push({ url, respond })) };
  const make = new Function('state', 'host', `
    const githubRefOf = () => null, setTimeout = () => 1, clearTimeout = () => {}, renderSessions = () => {};
    ${lift('function repoKey')}; ${lift('function scheduleTextSearch')}; ${lift('async function openTextSearch')};
    return { scheduleTextSearch, openTextSearch };
  `) as (s: typeof state, h: typeof host) => {
    scheduleTextSearch(now: boolean): void;
    openTextSearch(request: Search): Promise<void>;
  };
  const { scheduleTextSearch, openTextSearch } = make(state, host);
  scheduleTextSearch(false);
  const old = openTextSearch(state.textSearch!);
  state.filterRepo = '/Repos/Senka/';
  scheduleTextSearch(false);
  const excluded = openTextSearch(state.textSearch!);
  assert.equal(calls[1]?.url, '/api/sessions/search?q=flamingu&repo=%2Frepos%2Fsenka&exclude=1');

  state.selectedFolder = 'personal';
  scheduleTextSearch(false);
  const latest = openTextSearch(state.textSearch!);
  assert.equal(calls[2]?.url, '/api/sessions/search?q=flamingu&repo=%2Frepos%2Fsenka');
  calls[2]!.respond({ sessions: [{ id: 'current', hits: 2, top: [] }] });
  await latest;
  calls[1]!.respond({ sessions: [{ id: 'excluded', top: [] }] });
  calls[0]!.respond({ sessions: [{ id: 'all', top: [] }] });
  await Promise.all([old, excluded]);
  assert.deepEqual([...state.textSearch!.hits], [['current', { id: 'current', hits: 2, top: [] }]]);
});

test('the route searches the rail\'s rows: a removed session is in neither', async (t) => {
  const { Daemon } = await import('./daemon.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-search-'));
  const daemon = new Daemon({ port: 0, stateRoot: root, providers: [], system: 'test system' });
  const { port, close } = await daemon.start();
  try {
    const store = new Store(root);
    const outside = join(root, 'outside');
    await mkdir(outside);
    const kept = await store.create('Prvi', root, []);
    const gone = await store.create('Uklonjen', root, []);
    await store.append(kept, { t: 'user', at: at(1), text: 'razgovor o flamingu' });
    await store.append(gone, { t: 'user', at: at(2), text: 'i ovde o flamingu' });
    (Reflect.get(daemon, 'removedSessions') as Set<string>).add(gone);
    for (let i = 0; i < 201; i++) {
      const other = await store.create(`Drugi ${i}`, outside, []);
      await store.append(other, { t: 'user', at: new Date(Date.parse(at(3)) + i).toISOString(), text: 'noviji razgovor o flamingu' });
    }
    const search = (q: string, scope: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/sessions/search?${new URLSearchParams({ q, ...scope })}`);
    type Results = { sessions: { id: string; capped?: boolean; top: { snippet: string }[] }[]; scanned: number; truncated: boolean };
    // Hold the real first listing beyond the snapshot's essential wait, then release it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const listing = Reflect.get(daemon, 'statusSessionRows') as (...args: unknown[]) => Promise<unknown>;
    Reflect.set(daemon, 'statusSessionRows', async (...args: unknown[]) => {
      await held;
      return listing.apply(daemon, args);
    });
    try {
      const waiting = await search('flamingu');
      assert.equal(waiting.status, 503);
      assert.deepEqual(await waiting.json(), { error: 'The session list is not ready. Try searching again.' });
    } finally {
      release();
    }
    const r = await search('flamingu');
    assert.equal(r.status, 200);
    const body = await r.json() as Results;
    assert.equal(body.scanned, 202);
    assert.equal(body.sessions.length, 200);
    assert.equal(body.truncated, true);
    // Best fit first, through the index (search-index.ts): the shorter message is all about the word.
    assert.equal(body.sessions[0]?.id, kept);

    const repo = ` ${root.toUpperCase().replaceAll('/', '\\')}\\ `;
    const scoped = await (await search('flamingu', { repo })).json() as Results;
    assert.deepEqual(scoped.sessions.map((s) => s.id), [kept]);
    assert.equal(scoped.scanned, 1);
    assert.equal(scoped.truncated, false);
    const match = SearchIndex.prototype.matchSessions;
    const limited = t.mock.method(SearchIndex.prototype, 'matchSessions', function (this: SearchIndex, ...args: Parameters<typeof match>) {
      const hits = match.call(this, ...args);
      return Array(args[2]).fill(hits[0]);
    });
    const partial = await (await search('flamingu', { repo })).json() as Results;
    limited.mock.restore();
    assert.equal(partial.truncated, true);
    assert.equal(partial.sessions[0]?.capped, true);
    assert.equal(scoped.sessions[0]?.capped, false);
    assert.match(scoped.sessions[0]!.top[0]!.snippet, /flamingu/);
    const excluded = await (await search('flamingu', { repo, exclude: '1' })).json() as Results;
    assert.equal(excluded.scanned, 201);
    assert.equal(excluded.truncated, true);
    assert.equal(excluded.sessions.length, 200);
    const outsideIds = new Set(excluded.sessions.map((s) => s.id));
    assert.ok(!outsideIds.has(kept));
    assert.ok(body.sessions.slice(1).every((s) => outsideIds.has(s.id)), 'the same other sessions, without the one in scope');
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
