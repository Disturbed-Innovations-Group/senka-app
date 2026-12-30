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

test('a session opened by voice carries a small Voice mark beside its name, and no other row does (owner, 2026-12-30)', async () => {
  const at = '2026-12-30T09:00:00Z';
  const { box, render } = await harness([
    { id: 's-voice', title: 'Osvežavanje pregleda', at, done: false, voice: true },
    { id: 's-typed', title: 'Otkucana sesija', at, done: false },
  ]);
  render();
  const lines = all(box).filter(e => e.className === 'fo-row-line1');
  const marks = lines.map(l => l.children.filter(e => e.className === 'fo-row-voice').map(e => e.textContent));
  const names = lines.map(l => l.children.find(e => e.className.includes('fo-row-label') || e.textContent === 'Osvežavanje pregleda' || e.textContent === 'Otkucana sesija')?.textContent);
  assert.deepEqual(names.slice().sort(), ['Osvežavanje pregleda', 'Otkucana sesija'], 'each keeps its own name');
  assert.deepEqual(marks[names.indexOf('Osvežavanje pregleda')], ['Voice']);
  assert.deepEqual(marks[names.indexOf('Otkucana sesija')], []);
});

/** The two doors app.js gives the voice (senkaShowInRail, senkaApproveShown), with the panel's own approveInline. */
async function voiceDoors(sessions: any[], next: () => any[], approveFails = false) {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const from = src.indexOf('  root.senkaShowInRail =');
  const to = src.indexOf('  root.senkaVoiceSession =');
  assert.ok(from >= 0 && to > from);
  const state: any = { sessions, sessionId: 's-active', running: new Set<string>() };
  const calls: { path: string; body: any }[] = [];
  const seen = { confirms: 0, refreshes: 0 };
  const host = {
    api: async (path: string, init: any) => {
      calls.push({ path, body: JSON.parse(init.body) });
      if (approveFails && path.endsWith('/approve')) throw new Error('that request no longer waits for approval');
      return { ok: true };
    },
    // The click path asks; a "no" here must not stand in the way of the spoken word.
    confirm: async () => { seen.confirms++; return false; },
  };
  const root: any = {};
  const env = { root, state, host, tr: (en: string) => en, working: () => {}, console: { warn: () => {} },
    refreshStatus: async () => { seen.refreshes++; state.sessions = next(); },
    setTimeout: (f: () => void) => setTimeout(f, 0) };
  const approveInline = new Function(...Object.keys(env),
    ['approvedNudge', 'sendInlineAnswer', 'approveInline'].map(n => lift(src, n)).join('\n') + '\n' + src.slice(from, to) + '\nreturn approveInline;')(...Object.values(env));
  return { root, state, calls, seen, approveInline };
}
const asks = (id: string, fingerprint: string, reason = 'git push') =>
  ({ id, title: 'Deploy ' + id, done: false, pendingPrompt: { stopId: fingerprint, kind: 'approval', summary: reason, approval: { fingerprint, reason } } });

test('the spoken "odobri" approves the one request shown waiting -- once, in its own session -- and nothing when that is not exactly so (owner, 2026-12-30)', async () => {
  const idle = { id: 's-idle', title: 'Mirna', done: false };
  const question = { id: 's-q', title: 'Pitanje', done: false, pendingPrompt: { stopId: 't1', kind: 'question', summary: 'Koji?' } };

  // Exactly one, still the same on a fresh reading: approved with the daemon's own check asked for, then that session is told.
  const one = [idle, question, asks('s-1', 'fp1')];
  let d = await voiceDoors(one, () => one);
  assert.deepEqual(await d.root.senkaApproveShown(), { ok: true, title: 'Deploy s-1', reason: 'git push' });
  assert.deepEqual(d.calls.map(c => c.path), ['/api/session/s-1/approve', '/api/session/s-1/send'], 'only that session is touched');
  assert.deepEqual(d.calls[0]!.body, { fingerprint: 'fp1', reason: 'git push', voice: true });
  assert.equal(d.calls[1]!.body.replyToStopId, 'fp1');
  assert.equal(d.seen.confirms, 0, 'the word itself is the deliberate act');
  assert.equal(d.state.sessionId, 's-active', 'the open session stays open');

  const refusals: [string, any[], any[], RegExp][] = [
    ['nothing waits', [idle, question], [idle, question], /no request is waiting/],
    ['two wait', [asks('s-1', 'fp1'), asks('s-2', 'fp2')], [asks('s-1', 'fp1'), asks('s-2', 'fp2')], /more than one/],
    ['a second one appeared while he spoke', [asks('s-1', 'fp1')], [asks('s-1', 'fp1'), asks('s-2', 'fp2')], /more than one/],
    ['it is gone', [asks('s-1', 'fp1')], [idle], /changed while the owner spoke/],
    ['it was replaced in the same session', [asks('s-1', 'fp1')], [asks('s-1', 'fp9', 'rm -r state')], /changed while the owner spoke/],
    ['another session waits instead', [asks('s-1', 'fp1')], [asks('s-2', 'fp1')], /changed while the owner spoke/],
    ['it appeared only after he spoke', [idle], [asks('s-1', 'fp1')], /changed while the owner spoke/],
  ];
  for (const [name, shown, fresh, why] of refusals) {
    d = await voiceDoors(shown, () => fresh);
    const r = await d.root.senkaApproveShown();
    assert.equal(r.ok, false, name);
    assert.match(r.en, why, name);
    assert.deepEqual(d.calls, [], name + ': nothing is approved and nothing is sent');
  }

  // The daemon's own last check refuses: nothing is sent to the session.
  d = await voiceDoors(one, () => one, true);
  await assert.rejects(d.root.senkaApproveShown(), /no longer waits/);
  assert.deepEqual(d.calls.map(c => c.path), ['/api/session/s-1/approve']);

  // The button in the row still asks first, and carries no voice flag.
  d = await voiceDoors(one, () => one);
  assert.equal(await d.approveInline('s-1', asks('s-1', 'fp1').pendingPrompt.approval, true), false);
  assert.equal(d.seen.confirms, 1);
  assert.deepEqual(d.calls, []);
});

test('a session the voice opened is drawn in the list in the background: the open session and the typing place are not touched', async () => {
  const before = [{ id: 's-active', title: 'Otvorena', done: false }];
  const after = [...before, { id: 's-new', title: 'Nova', done: false, voice: true }];
  let reads = 0;
  let d = await voiceDoors(before, () => (++reads >= 2 ? after : before));
  await d.root.senkaShowInRail('s-new');
  assert.equal(d.seen.refreshes, 2, 'read again until the daemon lists it');
  assert.ok(d.state.sessions.some((s: any) => s.id === 's-new'));
  assert.equal(d.state.sessionId, 's-active');
  assert.deepEqual(d.calls, [], 'nothing is sent or opened');
  // Already listed: nothing to do. Never listed: it gives up.
  d = await voiceDoors(after, () => after);
  await d.root.senkaShowInRail('s-new');
  assert.equal(d.seen.refreshes, 0);
  d = await voiceDoors(before, () => before);
  await d.root.senkaShowInRail('s-gone');
  assert.equal(d.seen.refreshes, 6);
});
