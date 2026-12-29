// A waiting session is answered or approved from its rail row, without leaving the open session (docs/PLAN-odgovor-iz-reda.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function lift(src: string, name: string) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, name);
  let depth = 0, begun = false;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { depth++; begun = true; }
    if (src[i] === '}' && --depth === 0 && begun) return (src.slice(start - 6, start) === 'async ' ? 'async ' : '') + src.slice(start, i + 1);
  }
  throw new Error(`Cannot extract ${name}`);
}
class El {
  children: El[] = [];
  className = ''; textContent = ''; title = ''; hidden = false; value = ''; placeholder = ''; rows = 0; disabled = false; type = '';
  dataset = {}; attrs: Record<string, string> = {};
  onclick: any = null; onkeydown: any = null; oninput: any = null; onpointerdown: any = null;
  classList = { add: () => {}, remove: () => {}, toggle: () => {} };
  append(...xs: El[]) { this.children.push(...xs); }
  replaceChildren(...xs: El[]) { this.children = xs; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
}
const all = (e: El): El[] => [e, ...e.children.flatMap(all)];
const tick = () => new Promise((r) => setTimeout(r, 0));

async function harness(sessions: any[], refreshStatus: () => Promise<void> = async () => {}) {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const state: any = { sessions, sessionId: 's-active', status: {}, running: new Set<string>(), selected: new Set<string>(),
    parked: new Set<string>(), worker: new Map(), selectMode: false, filterWord: '', filterRepo: '', place: '', sortBy: 'newest' };
  const box = new El();
  const opened: string[] = [];
  const calls: { path: string; body: any }[] = [];
  const warnings: unknown[][] = [];
  const host = { api: async (path: string, init: any) => { calls.push({ path, body: JSON.parse(init.body) }); return { ok: true }; } };
  const env = { state, document: { createElement: () => new El() },
    $: (s: string) => s === '[data-sessions]' ? box : null,
    localStorage: { getItem: () => null, setItem: () => {} }, key: (s: string) => s,
    renderBatch: () => {}, renderRepoFilter: () => {}, openSession: (id: string) => { opened.push(id); },
    newSession: () => {}, resumeSession: () => {}, turn: () => {}, host, SESSION_ROWS: 40,
    tr: (en: string) => en, refreshStatus, working: () => {}, console: { warn: (...args: unknown[]) => warnings.push(args) } };
  const names = ['askForm', 'answerText', 'approvedNudge', 'sendInlineAnswer', 'approveInline', 'drawInlineResponder',
    'shortCount', 'shortBranch', 'repoKey', 'filterSessions', 'stateIcon', 'stopPill', 'sortSessions', 'sessionPlace', 'renderSessions'];
  const render = new Function(...Object.keys(env), names.map(n => lift(src, n)).join('\n') + '\nreturn renderSessions;')(...Object.values(env)) as () => void;
  return { state, box, opened, calls, warnings, render };
}

test('one hover line shows the pending question, otherwise the branch or session title', async () => {
  const session = { id: 'row', title: 'Layout', at: '2026-11-28T09:00:00Z', done: false };
  for (const [extra, expected] of [
    [{ branch: 'wip/layout', pendingPrompt: { kind: 'question', summary: 'Which layout?' } }, 'Which layout?'],
    [{ branch: 'wip/layout' }, 'wip/layout'],
    [{}, 'Layout'],
  ] as const) {
    const { box, render } = await harness([{ ...session, ...extra }]);
    render();
    const open = all(box).find(e => e.className === 'fo-row-open')!;
    assert.deepEqual(open.children.map(e => e.className), ['fo-row-line1', 'fo-row-where']);
    assert.equal(open.children[1]!.children[0]!.textContent, expected);
  }
});

test('a question is answered under its row: the right session, once, and the open one is untouched', async () => {
  const waiting: any = { id: 's-waiting', title: 'Layout', at: '2026-11-28T09:00:00Z', state: 'question', stop: 'question', done: false,
    pendingPrompt: { stopId: 't1', kind: 'question', summary: 'Koji layout?',
      report: 'Koji layout?\n\n<!-- senka:form {"questions":[{"text":"Koji layout?","options":["A","B"]}]} -->' } };
  const { state, box, opened, calls, render } = await harness([waiting]);
  render();
  assert.ok(all(box).some(e => e.className === 'fo-row-question-preview' && e.textContent === 'Koji layout?'), 'the row says what it waits on');
  const ask = all(box).find(e => e.className.includes('fo-row-ask'))!;
  ask.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, [], 'the pill does not switch sessions');
  assert.equal(state.expandedAskSessionId, 's-waiting');
  const opt = all(box).find(e => e.className.includes('fo-inline-ask-opt') && e.textContent === '1. A')!;
  assert.ok(opt, 'the option is offered in the row');
  opt.onclick({ stopPropagation() {} });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, '/api/session/s-waiting/send');
  assert.equal(calls[0]!.body.replyToStopId, 't1');
  assert.match(calls[0]!.body.text, /Answer: A/);
  assert.equal(state.sessionId, 's-active', 'the open session stays open');
  assert.ok(state.running.has('s-waiting'));
  // A second press while it is on the way sends nothing more.
  state.inlineSending = new Set(['s-waiting']);
  opt.onclick({ stopPropagation() {} });
  await tick();
  assert.equal(calls.length, 1);
});

test('a refresh failure does not report an accepted answer as unsent', async () => {
  const waiting = { id: 's-waiting', title: 'Layout', at: '2026-11-28T09:00:00Z', state: 'question', stop: 'question', done: false,
    pendingPrompt: { stopId: 't1', kind: 'question', summary: 'Koji layout?',
      report: 'Koji layout?\n\n<!-- senka:form {"questions":[{"text":"Koji layout?","options":["A","B"]}]} -->' } };
  const { state, box, calls, warnings, render } = await harness([waiting], async () => { throw new Error('refresh failed'); });
  state.expandedAskSessionId = waiting.id;
  render();
  all(box).find(e => e.className.includes('fo-inline-ask-opt') && e.textContent === '1. A')!.onclick({ stopPropagation() {} });
  await tick();
  assert.equal(calls.length, 1);
  assert.ok(state.running.has(waiting.id));
  const errors = all(box).filter(e => e.className === 'fo-inline-ask-err');
  assert.ok(errors.length > 0);
  assert.ok(errors.every(e => e.textContent === ''));
  assert.match(String(warnings[0]?.[1]), /refresh failed/);
});

test('an approval from the session row approves then nudges THAT session; other stops still open the session', async () => {
  const blocked: any = { id: 's-blocked', title: 'Git', at: '2026-11-28T09:00:00Z', state: 'attention', why: 'approval', stop: 'approval', done: false,
    pendingPrompt: { stopId: 'fp1', kind: 'approval', summary: 'git worktree prune', approval: { fingerprint: 'fp1', reason: 'git worktree prune' } } };
  const failed: any = { id: 's-failed', title: 'Broke', at: '2026-11-28T08:00:00Z', state: 'attention', why: 'failed', stop: 'failed', done: false };
  const { state, box, opened, calls, render } = await harness([blocked, failed]);
  render();
  const ask = all(box).find(e => e.className.includes('fo-row-ask') && e.textContent === 'Approve')!;
  ask.onclick({ preventDefault() {}, stopPropagation() {} });
  const approve = all(box).find(e => e.className.includes('fo-btn') && e.textContent === 'Approve')!;
  assert.ok(approve, 'Approve is under the waiting session');
  approve.onclick({ stopPropagation() {} });
  await tick(); await tick();
  assert.deepEqual(calls.map(c => c.path), ['/api/session/s-blocked/approve', '/api/session/s-blocked/send']);
  assert.equal(calls[0]!.body.fingerprint, 'fp1');
  assert.equal(calls[1]!.body.replyToStopId, 'fp1');
  assert.match(calls[1]!.body.text, /^Approved: git worktree prune/);
  assert.equal(state.sessionId, 's-active');
  const failedPill = all(box).filter(e => e.className.includes('fo-row-ask')).find(e => e.textContent === 'Failed')!;
  failedPill.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, ['s-failed'], 'a stop with no prompt opens its session as before');
});

test('a draft typed in the row survives the re-render', async () => {
  const waiting: any = { id: 's-c', title: 'Cache', at: '2026-11-28T09:00:00Z', state: 'question', stop: 'question', done: false,
    pendingPrompt: { stopId: 't9', kind: 'question', summary: 'Koji TTL?', report: 'Koji TTL?' } };
  const { state, box, render } = await harness([waiting]);
  state.expandedAskSessionId = 's-c';
  render();
  const input = () => all(box).filter(e => e.className === 'fo-inline-ask-input');
  input()[0]!.value = '300';
  input()[0]!.oninput();
  render();
  assert.ok(input().every(e => e.value === '300'), 'the draft is back after a redraw');
});
