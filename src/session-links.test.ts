/**
 * Linked sessions and the main session's state card (session-links.ts): the
 * pure rules, the store, the tool a turn gets, then the routes through a real
 * daemon -- link, the rail's marks, the card by hand, and a deleted main.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CARD_MAX_CHARS, CardStore, EMPTY_CARD, HISTORY_KEEP, OWNER, cardChangeOf, cardSince, changeCard, linkHostTools, linkRefusal, markSeen, resolvePending, restoreCard, type Card } from './session-links.ts';
import { Daemon } from './daemon.ts';
import { Store, type Record_ } from './state.ts';
import type { Provider, Turn } from './providers.ts';

const AT = '2026-12-22T10:00:00.000Z';
const ok = (r: ReturnType<typeof changeCard>): Card => {
  if ('error' in r) throw new Error(r.error);
  return r.card;
};

test('link: one level only, never a sub-session, never itself', () => {
  const rows = [{ id: 'main' }, { id: 'a', linkedTo: 'main' }, { id: 'b' }, { id: 'sub', parent: 'b' }, { id: 'c' }];
  assert.equal(linkRefusal(rows, 'b', 'main'), null);
  assert.equal(linkRefusal(rows, 'a', 'main'), null, 'linking again is not an error');
  assert.match(linkRefusal(rows, 'b', 'b') ?? '', /itself/);
  assert.match(linkRefusal(rows, 'b', 'a') ?? '', /itself linked/);
  assert.match(linkRefusal(rows, 'main', 'c') ?? '', /main session with linked/);
  assert.match(linkRefusal(rows, 'sub', 'main') ?? '', /sub-session/);
  assert.match(linkRefusal(rows, 'c', 'sub') ?? '', /sub-session/);
  assert.match(linkRefusal(rows, 'gone', 'main') ?? '', /no such/);
});

test('card: own and new lines enter at once, another session\'s line waits for the owner', () => {
  let card = ok(changeCard(EMPTY_CARD, 'blender', { set: [{ section: 'Mere', text: 'Zid ka garderoberu je 12 cm' }] }, false, AT));
  assert.equal(card.version, 1);
  const line = card.lines[0]!;
  assert.deepEqual([line.id, line.from, line.section], ['1', 'blender', 'Mere']);

  // Its own line: replaced in place, no question.
  card = ok(changeCard(card, 'blender', { set: [{ id: '1', text: 'Zid ka garderoberu je 20 cm' }] }, false, AT));
  assert.equal(card.version, 2);
  assert.equal(card.lines[0]!.text, 'Zid ka garderoberu je 20 cm');
  assert.equal(card.lines.length, 1, 'the old value is not kept beside the new one');

  // Another session: its new line enters, its change to line 1 waits.
  const r = changeCard(card, 'unreal', { set: [{ id: '1', text: 'Zid je 25 cm' }, { section: 'Unreal', text: 'Mapa je na verziji 5.4' }] }, false, AT);
  assert.ok(!('error' in r));
  assert.equal(r.entered, 1);
  assert.equal(r.waiting.length, 1);
  card = r.card;
  assert.equal(card.lines.find((l) => l.id === '1')!.text, 'Zid ka garderoberu je 20 cm', 'nothing is overwritten silently');
  assert.equal(card.pending[0]!.line, '1');

  // Rejected: gone, the line untouched. Accepted: the line is the proposer's.
  assert.equal((resolvePending(card, card.pending[0]!.id, false, AT) as Card).pending.length, 0);
  const accepted = resolvePending(card, card.pending[0]!.id, true, AT) as Card;
  assert.deepEqual([accepted.lines.find((l) => l.id === '1')!.text, accepted.lines.find((l) => l.id === '1')!.from], ['Zid je 25 cm', 'unreal']);
  assert.equal(accepted.pending.length, 0);
  assert.ok('error' in (resolvePending(accepted, '999', true, AT) as { error: string }));
});

test('card: the owner and the main session change any line; errors change nothing; the size is capped', () => {
  const card = ok(changeCard(EMPTY_CARD, 'blender', { set: [{ section: 'Mere', text: 'Krevet 247 x 196 cm' }] }, false, AT));
  assert.equal(ok(changeCard(card, OWNER, { remove: ['1'] }, true, AT)).lines.length, 0);
  assert.ok('error' in changeCard(card, 'x', { set: [{ id: '7', text: 'nema' }] }, false, AT));
  assert.ok('error' in changeCard(card, 'x', { set: [{ text: 'bez odeljka' }] }, false, AT));
  assert.ok('error' in changeCard(card, 'x', {}, false, AT));
  const long = 'a'.repeat(390);
  const many = { set: Array.from({ length: Math.ceil(CARD_MAX_CHARS / 390) + 1 }, () => ({ section: 'S', text: long })) };
  const over = changeCard(card, 'x', many, false, AT);
  assert.ok('error' in over && /limit/.test(over.error));
  // A request's body: wrong shapes are dropped, never thrown on.
  assert.deepEqual(cardChangeOf({ set: [null, 5, { text: 't', id: 3, section: 'S' }], remove: ['1', 2] }), { set: [{ text: 't', section: 'S' }], remove: ['1'] });
  assert.deepEqual(cardChangeOf({ set: 'x', remove: 7 }), { set: [], remove: [] });
});

test('card: what changed since a session last read, a restore, and a history that stays bounded', () => {
  let card = ok(changeCard(EMPTY_CARD, 'a', { set: [{ section: 'S', text: 'jedan' }, { section: 'S', text: 'dva' }] }, false, AT));
  card = markSeen(card, 'b');
  assert.equal(card.seen['b'], 1);
  card = ok(changeCard(card, 'a', { set: [{ id: '1', text: 'jedan, ispravljeno' }, { section: 'T', text: 'tri' }], remove: ['2'] }, false, AT));
  const d = cardSince(card, 1)!;
  assert.deepEqual([d.added.map((l) => l.text), d.changed.map((l) => l.text), d.removed.map((l) => l.text)], [['tri'], ['jedan, ispravljeno'], ['dva']]);
  assert.equal(card.seen['a'], undefined, 'a writer that never read is not marked as having read');

  const back = restoreCard(card, 1, OWNER, AT) as Card;
  assert.equal(back.version, 3, 'a restore is a new version');
  assert.deepEqual(back.lines.map((l) => l.text), ['jedan', 'dva']);
  assert.ok('error' in (restoreCard(card, 99, OWNER, AT) as { error: string }));

  for (let i = 0; i < HISTORY_KEEP + 5; i++) card = ok(changeCard(card, 'a', { set: [{ id: '1', text: `v${i}` }] }, false, AT));
  assert.equal(card.history.length, HISTORY_KEEP);
  assert.equal(cardSince(card, 1), null, 'a version no longer kept gives the whole card instead');
  // Ids are never reused, also after a removal.
  const next = ok(changeCard(card, 'a', { set: [{ section: 'S', text: 'novi' }] }, false, AT));
  assert.equal(new Set(next.lines.map((l) => l.id)).size, next.lines.length);
});

test('store and tool: a linked session reads the whole card, then only what changed; its change to another line waits', async (t) => {
  // Card updates use the clock, independently of the conversation's date (AT).
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T10:00:00Z') });
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-card-'));
  const cards = new CardStore(stateRoot);
  const records: Record_[] = [{ t: 'user', at: AT, text: 'Visina plafona u kupatilu je 2,45 m' }];
  const tools = (self: string) => linkHostTools({ self, main: 'main', mainTitle: 'Kuća', cards, titleOf: async (id) => `S-${id}`, mainRecords: async () => records });
  const call = (self: string, input: Record<string, unknown>) => tools(self).call('main_card', input, {} as never);

  assert.match((await call('main', { op: 'read' })).text, /empty/);
  // The main session writes its own card.
  const wrote = await call('main', { op: 'update', set: [{ section: 'Blender', text: 'Krevet 247 x 196 cm' }, { section: 'Unreal', text: 'Mapa nije ažurirana' }] });
  assert.ok(wrote.ok && /2 line change/.test(wrote.text), wrote.text);

  const first = await call('unreal', { op: 'read' });
  assert.match(first.text, /whole card/);
  // The line carries the date of the clock set above, so the real year does not matter.
  assert.match(first.text, /\[1\] Krevet 247 x 196 cm \(2027-01-01, "S-main"\)/);
  assert.match((await call('unreal', { op: 'read' })).text, /nothing changed/);

  await call('main', { op: 'update', set: [{ id: '1', text: 'Krevet 200 x 180 cm' }] });
  const second = await call('unreal', { op: 'read' });
  assert.match(second.text, /changes since version 1/);
  assert.match(second.text, /Krevet 200 x 180 cm/);
  assert.doesNotMatch(second.text, /Mapa nije/, 'an unchanged line is not sent again');

  // The linked session: its new line enters, its change to the main's line waits.
  const mixed = await call('unreal', { op: 'update', set: [{ id: '2', text: 'Mapa ažurirana' }, { section: 'Unreal', text: 'Osvetljenje je Lumen' }] });
  assert.ok(mixed.ok && /1 line change\(s\) entered/.test(mixed.text) && /NOT applied/.test(mixed.text), mixed.text);
  const bad = await call('unreal', { op: 'update', set: [{ id: '77', text: 'x' }] });
  assert.equal(bad.ok, false);

  // On disk, and read back by a fresh store.
  const again = await new CardStore(stateRoot).read('main');
  assert.equal(again.version, 3);
  assert.equal(again.pending.length, 1);
  assert.equal(again.lines.find((l) => l.id === '2')!.text, 'Mapa nije ažurirana');
  assert.ok(JSON.parse(await readFile(join(stateRoot, 'cards', 'main.json'), 'utf8')).seen.unreal >= 2);

  // One detail from the main's conversation, when the card does not say it.
  assert.match((await call('unreal', { op: 'find', query: 'plafona kupatilu' })).text, /2,45 m/);
  assert.match((await call('unreal', { op: 'find', query: 'bazen' })).text, /Nothing/);

  const stale = await call('other', { op: 'update', set: [{ section: 'Unreal', text: 'Zastarelo' }] });
  assert.equal(stale.ok, false);
  assert.match(stale.text, /Read it again/);

  const writing = cards.change('main', (card) => ({ card: { ...card, version: card.version + 1 }, out: null }));
  const removing = cards.remove('main');
  await assert.rejects(cards.change('main', () => { throw new Error('must not run'); }), /session was deleted/);
  await writing;
  await removing;
  assert.deepEqual(await new CardStore(stateRoot).read('main'), EMPTY_CARD);
});

test('rail: linked sessions nest under their main one and follow its folder, sub-sessions of a linked one too', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const nestAt = src.indexOf('  function nestSessions(');
  const nest = new Function(`${src.slice(nestAt, src.indexOf('  function renderSessions('))}; return nestSessions;`)() as
    (shown: unknown[], all?: unknown[]) => { row: { id: string }; depth: number }[];
  const rows = [
    { id: 'main', at: '1' },
    { id: 'kitchen', linkedTo: 'main', at: '3' },
    { id: 'unreal', linkedTo: 'main', at: '2' },
    { id: 'part', parent: 'unreal', at: '4' },
    { id: 'other', at: '0' },
  ];
  assert.deepEqual(nest(rows).map((n) => `${n.row.id}:${n.depth}`), ['main:0', 'unreal:1', 'part:2', 'kitchen:1', 'other:0']);
  // The main one filtered out (done, hidden): its linked sessions stay together, still indented.
  assert.deepEqual(nest(rows.slice(1), rows).map((n) => `${n.row.id}:${n.depth}`), ['unreal:1', 'part:2', 'kitchen:1', 'other:0']);

  const folderAt = src.indexOf('  function sessionFolder(');
  const folder = new Function(src.slice(folderAt, src.indexOf('  function folderFor(', folderAt)) + '; return sessionFolder')() as
    (row: unknown, byId: Map<string, unknown>, membership: Record<string, string>) => string;
  const all = new Map(rows.map((r) => [r.id, r]));
  assert.deepEqual(rows.map((r) => folder(r, all, { main: 'house' })), ['house', 'house', 'house', 'house', '']);
});

test('rail: a drop on the middle of a session links, a linked row can be dragged out, and both have a way without a drag', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const row = src.slice(src.indexOf('    function drawRow('));
  assert.match(row, /return \{ task, onto: true \}/);
  assert.match(row, /return task\._s\.id === s\.linkedTo \? null : \{ task, unlink: true \}/);
  assert.match(row, /void linkSession\(s, target\.onto \? target\.task\._s\.id : ''\)/);
  // The same choice for the keyboard and a phone, and the windows live inside the shell like the folder one.
  assert.match(row, /chain\.onclick = \(ev\) => \{ ev\.stopPropagation\(\); linkDialog\(s\); \}/);
  const ui = src.slice(src.indexOf('  async function linkSession('), src.indexOf('  function selectFolder('));
  assert.equal(ui.split("$('.fo-shell').append(dialog)").length - 1, 2);
  assert.match(ui, /\/api\/session\/\$\{s\.id\}\/link/);
  assert.match(ui, /\/api\/session\/\$\{id\}\/card/);
});

// --- through a real daemon ---------------------------------------------------

/** Answers every turn by adding one line to the card, then finishing. */
const writer: Provider = {
  id: 'stub',
  capabilities: [],
  async send(messages): Promise<Turn> {
    const answered = messages.filter((m) => m.role === 'tool').length;
    const next = [
      { id: 'c1', name: 'main_card', input: { op: 'read' } },
      { id: 'c2', name: 'main_card', input: { op: 'update', set: [{ section: 'Unreal', text: 'Mapa je ažurirana' }] } },
    ][answered] ?? { id: 'c3', name: 'done', input: { report: 'written' } };
    return { text: '', toolCalls: [next], stop: 'tools' };
  },
};

test('daemon: link by route, the rail marks main and linked, the card by hand, and deleting the main keeps the linked', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-link-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-linkw-'));
  const store = new Store(stateRoot);
  const open = (title: string, parent?: string) => store.create(title, work, [], false, true, false, undefined, undefined, undefined, parent);
  const main = await open('Kuća Dizajn');
  const kitchen = await open('Kuhinja');
  const unreal = await open('Unreal');
  const sub = await open('pod-sesija', kitchen);
  const daemon = new Daemon({ port: 0, stateRoot, providers: [writer], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}/api`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  type Row = { id: string; linkedTo?: string; linked?: number; cardStale?: boolean; cardVersion?: number; cardPending?: number; state?: string };
  const rows = async () => ((await (await fetch(`${base}/status`)).json()) as { sessions: Row[] }).sessions;
  const row = async (id: string) => (await rows()).find((s) => s.id === id)!;
  try {
    const first = await open('Prva');
    const second = await open('Druga');
    const opposed = await Promise.all([
      post(`/session/${first}/link`, { main: second }),
      post(`/session/${second}/link`, { main: first }),
    ]);
    assert.deepEqual(opposed.map((r) => r.status).sort(), [200, 400]);

    assert.equal((await post(`/session/${kitchen}/link`, { main })).status, 200);
    assert.equal((await post(`/session/${unreal}/link`, { main })).status, 200);
    // One level, and never a sub-session.
    assert.equal((await post(`/session/${main}/link`, { main: kitchen })).status, 400);
    assert.equal((await post(`/session/${sub}/link`, { main })).status, 400);
    assert.equal((await post(`/session/${kitchen}/link`, { main: 'nope' })).status, 400);
    assert.equal((await store.load(kitchen))?.linkedTo, main);

    assert.equal((await row(kitchen)).linkedTo, main);
    assert.equal((await row(main)).linked, 2);
    assert.equal((await row(kitchen)).cardStale, undefined, 'an empty card is not news');

    // The card by hand, on the main session's page.
    const edit = { op: 'change', expectedMain: main, expectedVersion: 0, set: [{ section: 'Mere', text: 'Zid 20 cm' }] };
    assert.equal((await post(`/session/${first}/card`, edit)).status, 400, 'a card from a different group cannot overwrite an equal version');
    const made = await post(`/session/${main}/card`, edit);
    assert.equal((await post(`/session/${main}/card`, edit)).status, 400, 'a stale editor cannot write');
    assert.equal(made.status, 200);
    assert.equal((made.body['card'] as { version: number }).version, 1);
    assert.equal((await row(main)).cardVersion, 1);
    assert.equal((await row(kitchen)).cardStale, true, 'the card moved on since this session read it');
    // The same card from a linked session's side.
    const seenFrom = (await (await fetch(`${base}/session/${kitchen}/card`)).json()) as { main: string; isMain: boolean; linked: string[]; names: Record<string, string> };
    assert.deepEqual([seenFrom.main, seenFrom.isMain, seenFrom.linked.sort()], [main, false, [kitchen, unreal].sort()]);
    assert.equal(seenFrom.names[main], 'Kuća Dizajn');

    // A turn in a linked session is offered `main_card`, and its new line lands in the main's card.
    assert.equal((await post(`/session/${unreal}/send`, { text: 'ažuriraj glavnu iz ove' })).status, 200);
    const end = Date.now() + 60_000;
    while ((await new CardStore(stateRoot).read(main)).version < 2) {
      if (Date.now() > end) throw new Error('the turn never wrote the card');
      await new Promise((r) => setTimeout(r, 100));
    }
    const card = await new CardStore(stateRoot).read(main);
    assert.deepEqual(card.lines.map((l) => [l.text, l.from]), [['Zid 20 cm', OWNER], ['Mapa je ažurirana', unreal]]);

    // A bad op is refused; a restore puts version 1 back as version 3.
    assert.equal((await post(`/session/${main}/card`, { op: 'nothing', expectedMain: main, expectedVersion: 2 })).status, 400);
    const restored = await post(`/session/${main}/card`, { op: 'restore', expectedMain: main, version: 1, expectedVersion: 2 });
    assert.equal((restored.body['card'] as { version: number; lines: unknown[] }).lines.length, 1);

    // A spoken correction to a linked session follows the same route, once. It does not relink the group.
    const order = { op: 'submit', key: crypto.randomUUID(), source: main, target: kitchen, task: 'Proveri mere kuhinje' };
    for (let i = 0; i < 2; i++) assert.equal((await post('/voice/jobs', order)).body['session'], kitchen);
    while ((daemon as unknown as { busy: Set<string> }).busy.has(kitchen)) {
      if (Date.now() > end) throw new Error('the linked voice order never finished');
      await new Promise(r => setTimeout(r, 50));
    }
    const target = await store.load(kitchen);
    assert.equal(target?.linkedTo, main);
    assert.equal(target?.records.filter(r => r.t === 'user' && r.voiceOrder === order.key).length, 1);
    assert.equal((await store.load(main))?.records.some(r => r.t === 'user' && r.voiceOrder === order.key), false);

    // Unlink one; then delete the main: the other linked session stays, as an ordinary one.
    assert.equal((await post(`/session/${kitchen}/link`, { main: '' })).status, 200);
    assert.equal((await row(kitchen)).linkedTo, undefined);
    assert.equal((await row(main)).linked, 1);
    const inner = daemon as unknown as { busy: Set<string> };
    while (inner.busy.has(unreal)) await new Promise((r) => setTimeout(r, 50));
    const del = await fetch(`${base}/session/${main}`, { method: 'DELETE' });
    assert.equal(del.status, 200, 'no count of sub-sessions is asked: linked sessions are not deleted');
    const after = await rows();
    assert.equal(after.some((s) => s.id === main), false);
    assert.equal(after.find((s) => s.id === unreal)?.linkedTo, undefined);
    assert.notEqual(await store.load(unreal), null);
    assert.deepEqual(await new CardStore(stateRoot).read(main), EMPTY_CARD, 'the card went with its main session');
  } finally {
    await close();
  }
});
