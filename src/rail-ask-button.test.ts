// The rail row of a session waiting on the owner carries an Approve/Answer button (owner, 2026-11-13).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function lift(src: string, name: string) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, name);
  let depth = 0, begun = false;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; begun = true; }
    if (src[i] === '}' && --depth === 0 && begun) return src.slice(start, i + 1);
  }
  throw new Error(`Cannot extract ${name}`);
}
class El {
  children: El[] = [];
  className = ''; textContent = ''; title = ''; hidden = false;
  dataset = {}; attrs: Record<string, string> = {};
  onclick: any = null;
  classList = { add: () => {}, remove: () => {}, toggle: () => {} };
  append(...xs: El[]) { this.children.push(...xs); }
  replaceChildren(...xs: El[]) { this.children = xs; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
}
const all = (e: El): El[] => [e, ...e.children.flatMap(all)];

test('Approve/Answer button opens the session on click and is gone once the session stops waiting', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const session: any = { id: 's1', title: 'Waiting', at: '2026-11-13T09:00:00Z', state: 'attention', why: 'approval', done: false };
  const state = { sessions: [session], sessionId: null, status: {}, running: new Set<string>(), selected: new Set<string>(),
    parked: new Set<string>(), worker: new Map(), selectMode: false, filterWord: '', filterRepo: '', place: '', sortBy: 'newest' };
  const box = new El();
  const opened: string[] = [];
  const env = { state, document: { createElement: () => new El() },
    $: (s: string) => s === '[data-sessions]' ? box : null,
    localStorage: { getItem: () => null, setItem: () => {} }, key: (s: string) => s,
    renderBatch: () => {}, renderRepoFilter: () => {}, openSession: (id: string) => { opened.push(id); },
    newSession: () => {}, resumeSession: () => {}, turn: () => {}, host: {}, SESSION_ROWS: 40 };
  const names = ['shortCount', 'shortBranch', 'repoKey', 'filterSessions', 'stateIcon', 'stopPill', 'sortSessions', 'sessionPlace', 'renderSessions'];
  const render = new Function(...Object.keys(env), names.map(n => lift(src, n)).join('\n') + '\nreturn renderSessions;')(...Object.values(env)) as () => void;
  const asks = () => all(box).filter(e => e.className.includes('fo-row-ask'));

  render();
  assert.deepEqual(asks().map(e => e.textContent), ['Approve']);
  let stopped = 0;
  asks()[0]!.onclick({ preventDefault() {}, stopPropagation() { stopped++; } });
  assert.deepEqual(opened, ['s1'], 'click opens the session');
  assert.equal(stopped, 1, 'click does not reach the row handlers');

  session.state = 'question'; delete session.why;
  render();
  assert.deepEqual(asks().map(e => e.textContent), ['Answer']);

  session.state = 'done';
  render();
  assert.equal(asks().length, 0, 'no button once the session no longer waits');

  // Every way work stops wears the same pill, with what stopped it and what to do (owner, 2026-11-19).
  const stopsBar = () => all(box).filter(e => e.className === 'fo-rail-stops');
  const shown: Record<string, [string, string, string]> = {
    approval: ['attention', 'Approve', ''], review: ['attention', 'Review', ''], question: ['question', 'Answer', ''],
    plan: ['done', 'Plan ready', ''], production: ['attention', 'Not live', ''], exhausted: ['exhausted', 'Out of steps', ''],
    interrupted: ['paused', 'Interrupted', ''], failed: ['attention', 'Failed', ' fo-row-ask-bad'], 'no-worker': ['attention', 'No model', ' fo-row-ask-bad'],
    supervisor: ['attention', 'Rejected', ' fo-row-ask-bad'], 'fix-skipped': ['attention', 'Fix not run', ' fo-row-ask-bad'],
  };
  for (const [stop, [st, label, tone]] of Object.entries(shown)) {
    session.state = st; session.stop = stop;
    render();
    assert.deepEqual(asks().map(e => [e.textContent, e.className]), [[label, 'fo-row-merge fo-row-ask' + tone]], stop);
    assert.match(asks()[0]!.title, /Open it/, `${stop} says what to do`);
    assert.deepEqual(stopsBar().map(e => e.textContent), ['1 stopped — waiting on you'], `${stop} is counted on top of the rail`);
  }

  // His own Stop is shown, calmly, and is not an alarm.
  session.state = 'paused'; session.stop = 'stopped';
  render();
  assert.deepEqual(asks().map(e => e.className), ['fo-row-merge fo-row-ask fo-row-ask-calm']);
  assert.equal(stopsBar().length, 0, 'a stop he pressed himself is not counted');

  // A stopped merge keeps its own mark -- one alert, not two -- and still counts.
  session.state = 'attention'; session.stop = 'merge';
  session.merge = { state: 'needs-owner', target: 'development', words: 'stopped', at: '2026-11-19T10:00:00Z' };
  render();
  assert.equal(asks().length, 0);
  assert.equal(stopsBar().length, 1);
  delete session.merge;

  // The alert goes out the moment work goes on: the live running set wins over the polled state.
  session.state = 'attention'; session.stop = 'approval';
  state.running.add('s1');
  render();
  assert.equal(asks().length + stopsBar().length, 0, 'running again: no alert');

  // Running but silent is said as that -- and only while it is still counted as running.
  session.state = 'running'; session.stop = 'quiet'; session.quietMin = 17;
  render();
  assert.deepEqual(asks().map(e => e.textContent), ['Quiet 17 min']);
  assert.equal(stopsBar().length, 1);
  state.running.delete('s1');
  render();
  assert.equal(asks().length, 0, 'the turn ended since the poll: not quiet any more');

  // The bar opens the LIST on a click (not hover, owner 2026-12-09); a row in it opens the stop; a row marked done is dismissed.
  session.state = 'attention'; session.stop = 'failed';
  render();
  stopsBar()[0]!.onclick();
  assert.equal((state as any).stopsMenuPinned, true, 'a click opens the list');
  assert.deepEqual(opened, ['s1'], 'the bar itself opens no session');
  stopsBar()[0]!.onclick();
  assert.equal((state as any).stopsMenuPinned, false, 'a second click closes it');
  all(box).find(e => e.className === 'fo-rail-stops-open')!.onclick();
  assert.deepEqual(opened, ['s1', 's1']);
  session.done = true;
  render();
  assert.equal(asks().length + stopsBar().length, 0, 'marked done: dismissed');

  // The hover list: one row per stop, x clears one (a different stop on the same session shows again), Clear all clears the rest.
  session.done = false; session.state = 'attention'; session.stop = 'failed';
  render();
  const items = () => all(box).filter(e => e.className === 'fo-rail-stops-item');
  assert.equal(items().length, 1);
  all(items()[0]!).find(e => e.className === 'fo-rail-stops-clear')!.onclick({ stopPropagation() {} });
  assert.equal(stopsBar().length, 0, 'cleared');
  session.stop = 'approval';
  render();
  assert.equal(stopsBar().length, 1, 'a new kind of stop is not hidden by the old clear');
  all(box).find(e => e.className === 'fo-rail-stops-all')!.onclick();
  assert.equal(stopsBar().length, 0, 'clear all');
});

test('stops list: x clears one row and the count, Clear all empties the bar, a row opens its own session, clears survive a reload', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const store = new Map<string, string>();
  const mk = () => {
    const sessions: any[] = ['a', 'b', 'c'].map((id, i) => ({ id, title: 'S' + id, at: '2026-11-13T09:0' + i + ':00Z', state: 'attention', why: 'approval', done: false }));
    const state: any = { sessions, sessionId: null, status: {}, running: new Set<string>(), selected: new Set<string>(),
      parked: new Set<string>(), worker: new Map(), selectMode: false, filterWord: '', filterRepo: '', place: '', sortBy: 'newest' };
    const box = new El();
    const opened: string[] = [];
    const env = { state, document: { createElement: () => new El() },
      $: (s: string) => s === '[data-sessions]' ? box : null,
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } }, key: (s: string) => s,
      renderBatch: () => {}, renderRepoFilter: () => {}, openSession: (id: string) => { opened.push(id); },
      newSession: () => {}, resumeSession: () => {}, turn: () => {}, host: {}, SESSION_ROWS: 40 };
    const names = ['shortCount', 'shortBranch', 'repoKey', 'filterSessions', 'stateIcon', 'stopPill', 'sortSessions', 'sessionPlace', 'renderSessions'];
    const render = new Function(...Object.keys(env), names.map(n => lift(src, n)).join('\n') + '\nreturn renderSessions;')(...Object.values(env)) as () => void;
    return { box, opened, render };
  };
  let { box, opened, render } = mk();
  const bar = () => all(box).filter(e => e.className === 'fo-rail-stops').map(e => e.textContent);
  const items = () => all(box).filter(e => e.className === 'fo-rail-stops-item');
  const label = (it: El) => all(it).find(e => e.className === 'fo-rail-stops-open')!.textContent;
  render();
  assert.deepEqual(bar(), ['3 stopped — waiting on you']);
  assert.equal(items().length, 3);
  const second = items()[1]!;
  all(second).find(e => e.className === 'fo-rail-stops-open')!.onclick();
  assert.equal(opened.length, 1);
  assert.match(label(second), /S(a|b|c)$/);
  const gone = label(second);
  all(second).find(e => e.className === 'fo-rail-stops-clear')!.onclick({ stopPropagation() {} });
  assert.deepEqual(bar(), ['2 stopped — waiting on you']);
  assert.equal(items().length, 2);
  assert.ok(!items().map(label).includes(gone), 'only that row is gone');
  ({ box, opened, render } = mk()); // page reload: fresh state, same storage
  render();
  assert.deepEqual(bar(), ['2 stopped — waiting on you'], 'clear survives a reload');
  all(box).find(e => e.className === 'fo-rail-stops-all')!.onclick();
  assert.equal(bar().length + items().length, 0, 'clear all: no bar, no rows');
});
