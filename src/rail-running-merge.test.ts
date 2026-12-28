// Independent verifier: gpt. A previous landing must not imply a new turn is finished.
// Measured 2026-10-15: "Senka i moodboardovi" read "✓ in prod" on the rail
// while its turn was still running (code landed 11:42, turn ended 11:46).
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
  dataset: Record<string, string> = {}; attrs: Record<string, string> = {};
  classList = { add: () => {}, remove: () => {}, toggle: () => {} };
  append(...xs: El[]) { this.children.push(...xs); }
  replaceChildren(...xs: El[]) { this.children = xs; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
}
const visible = (e: El): El[] => e.hidden ? [] : [e, ...e.children.flatMap(visible)];

test('a newly running turn qualifies or hides its previous production checkmark before the next poll', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const session: any = {
    id: 'moodboards', title: 'Senka i mood bordovi', at: '2026-10-15T09:00:00Z',
    state: 'done', done: false,
    merge: { state: 'merged', target: 'development', production: 'main',
      branch: 'feat/moodboards', words: 'Merged into development', at: '2026-10-14T09:00:00Z' },
  };
  const originalMerge = { ...session.merge };
  const state = { sessions: [session], sessionId: null, status: {},
    running: new Set<string>(), selected: new Set<string>(), parked: new Set<string>(), worker: new Map(),
    selectMode: false, filterWord: '', filterRepo: '', place: '', sortBy: 'newest' };
  const box = new El();
  const env = { state, document: { createElement: () => new El() },
    $: (s: string) => s === '[data-sessions]' ? box : null,
    localStorage: { getItem: () => null, setItem: () => {} }, key: (s: string) => s,
    renderBatch: () => {}, renderRepoFilter: () => {}, openSession: () => {},
    newSession: () => {}, resumeSession: () => {}, turn: () => {}, host: {}, SESSION_ROWS: 40 };
  const names = ['shortCount', 'shortBranch', 'repoKey', 'filterSessions', 'stateIcon',
    'sortSessions', 'sessionPlace', 'renderSessions'];
  const render = new Function(...Object.keys(env),
    names.map(n => lift(src, n)).join('\n') + '\nreturn renderSessions;')(...Object.values(env)) as () => void;
  const row = () => {
    assert.equal(box.children.length, 1, 'session remains visible');
    assert.match(box.children[0]!.className, /\bfo-row\b/);
    assert.doesNotMatch(box.children[0]!.className, /fo-row-broken/, 'renderer must succeed');
    return visible(box.children[0]!);
  };
  render();
  assert.ok(row().some(e => e.textContent === 'in prod' && e.dataset['i'] === 'check'), 'control: shipped idle work has its landing badge');
  // Event-stream update arrives before the next poll: old state and merge remain.
  state.running.add(session.id);
  render();
  const active = row();
  assert.ok(active.some(e => e.className.split(' ').includes('fo-state-running')), 'live running state wins');
  assert.deepEqual(session.merge, originalMerge, 'preserve historical merge facts');
  assert.ok(!active.some(e => e.className.includes('fo-row-merge') && e.dataset['i'] === 'check'),
    'new work is running: hide the old checkmark or visibly qualify it as previous work');
  // The place stays visible, qualified, and not in the "done" colour.
  const mark = active.find(e => e.className.includes('fo-row-merge'));
  assert.ok(mark, 'the landing is still shown while running');
  assert.equal(mark.textContent, 'in main · still running');
  assert.doesNotMatch(mark.className, /fo-job-ok/);
  // The turn ends: the checkmark is back.
  state.running.delete(session.id);
  render();
  assert.ok(row().some(e => e.textContent === 'in prod' && e.dataset['i'] === 'check'), 'finished again: checkmark returns');

  session.delivery = { state: 'live', text: 'Live in production.' };
  render();
  assert.ok(row().some(e => e.textContent === 'in production' && e.dataset['i'] === 'check'), 'measured delivery replaces the older merge badge');
  state.running.add(session.id);
  render();
  const measuredWhileRunning = row().find(e => e.className.includes('fo-row-merge'))!;
  assert.equal(measuredWhileRunning.textContent, 'in production · still running');
  assert.doesNotMatch(measuredWhileRunning.className, /fo-job-ok/, 'a previous live measurement is not green during new work');
  state.running.delete(session.id);

  // 2026-11-11: a done session keeps its last measurement forever; a newer merge must win.
  session.production = undefined;
  session.merge = { ...originalMerge, production: undefined, at: '2026-10-20T09:00:00Z' };
  session.delivery = { at: '2026-10-19T09:00:00Z', state: 'committed', text: 'Committed.' };
  session.contractDefined = false;
  render();
  const texts = row().map(e => e.textContent);
  assert.ok(texts.includes('in dev'), `newer merge beats the older measurement: ${texts.join('|')}`);
  assert.ok(!texts.some(t => /undefined|committed/.test(t)), 'no stale or raw-word pill');
  session.delivery = { at: '2026-10-21T09:00:00Z', state: 'unmeasured', text: 'git did not answer.' };
  render();
  const unmeasured = row().find(e => e.className.includes('fo-row-merge'))!;
  assert.equal(unmeasured.textContent, 'not measured');
  assert.match(unmeasured.className, /fo-job-warn/);
  // When it was last checked is a part of its own, which a narrow rail hides to keep the name.
  assert.equal(unmeasured.children[0]!.className, 'fo-row-checked');
  assert.match(unmeasured.children[0]!.textContent, /^ · \d\d\D\d\d/);
  // Checked too long ago: "stale" first, at every width, and never in the state's own colour.
  session.delivery.stale = true;
  render();
  const stale = row().find(e => e.className.includes('fo-row-merge'))!;
  assert.equal(stale.textContent, 'stale');
  assert.match(stale.className, /fo-job-stale/);
  assert.match(stale.children[0]!.textContent, /^ · not measured · \d\d\D\d\d/);
});
