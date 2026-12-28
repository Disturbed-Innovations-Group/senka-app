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
    assert.equal(stopsBar().length, 0, 'only the individual row shows the stop');
  }

  // His own Stop is shown, calmly, and is not an alarm.
  session.state = 'paused'; session.stop = 'stopped';
  render();
  assert.deepEqual(asks().map(e => e.className), ['fo-row-merge fo-row-ask fo-row-ask-calm']);
  assert.equal(stopsBar().length, 0, 'a stop he pressed himself is not counted');

  // A stopped merge keeps its own mark.
  session.state = 'attention'; session.stop = 'merge';
  session.merge = { state: 'needs-owner', target: 'development', words: 'stopped', at: '2026-11-19T10:00:00Z' };
  render();
  assert.equal(asks().length, 0);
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
  state.running.delete('s1');
  render();
  assert.equal(asks().length, 0, 'the turn ended since the poll: not quiet any more');

  session.state = 'attention'; session.stop = 'failed';
  render();
  assert.equal(asks()[0]!.textContent, 'Failed');
  session.done = true;
  render();
  assert.equal(asks().length, 0, 'marked done: dismissed');
});
