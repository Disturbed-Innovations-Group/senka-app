/**
 * The compass's WHERE and OPEN rows describe the BRANCH, not the turn.
 *
 * Measured on the owner's screen 2026-10-02: a turn that only answered showed
 * "GDE: wip/session-d46e24b6 — ništa nije upisano" and "OTVORENO: ništa — ovaj
 * potez nije menjao fajlove". Neither said where the work lives or whether it
 * is committed and merged, and "otvoreno: ništa" read as "everything is
 * closed" on a branch that may well have held unmerged commits. Owner: "Šta to
 * znači ništa nije upisano?"
 *
 * These hold that the branch state comes from branchVerdict -- the same
 * decision the pills read -- and that "ništa" in OPEN is said only when the
 * branch truly has nothing open.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

type State = { where: [string, string | null]; open: { text: string; warn: boolean } } | null;
const { mount } = (await import('../web/app.js' as string)) as {
  mount: {
    branchVerdict: (
      info: unknown,
      ctx: { has: boolean; busy: boolean; lastMerge?: { state: string; target: string } | null },
    ) => { state: State };
  };
};
const { branchVerdict } = mount;

const on = { has: true, busy: false };
const base = {
  ok: true,
  branch: 'wip/session-d46e24b6',
  target: 'main',
  dirty: 0,
  dirtyBefore: 0,
  ahead: 0,
  merged: null,
  canShip: false,
  shipReason: null,
  gitError: null,
  dir: 'C:\\Users\\x\\senka-wt\\session-d46e24b6',
  worktree: true,
};

test('WHERE names the branch AND the worktree, and the state of the work', () => {
  const s = branchVerdict({ ...base, ahead: 3 }, on).state;
  assert.ok(s !== null);
  assert.equal(s.where[0], 'branch wip/session-d46e24b6 · worktree senka-wt/session-d46e24b6');
  assert.equal(s.where[1], 'everything is committed, NOT merged into main (3 commits)');
});

test('OPEN is not "nothing" while commits wait to be merged', () => {
  const s = branchVerdict({ ...base, ahead: 3 }, on).state;
  assert.ok(s !== null);
  assert.equal(s.open.warn, true);
  assert.equal(s.open.text, '3 commits not merged into main');
  assert.doesNotMatch(s.open.text, /^nothing/);
});

test('OPEN names uncommitted files and unmerged commits together', () => {
  const s = branchVerdict({ ...base, dirty: 2, ahead: 1 }, on).state;
  assert.ok(s !== null);
  assert.equal(s.open.text, '2 files not committed · 1 commit not merged into main');
  assert.equal(s.where[1], 'NOT committed: 2 files, NOT merged into main (1 commit)');
});

test('"nothing" only when everything is committed AND in the integration branch', () => {
  const s = branchVerdict(base, on).state;
  assert.ok(s !== null);
  assert.equal(s.open.warn, false);
  assert.equal(s.open.text, 'nothing — everything is committed and merged into main');
  assert.equal(s.where[1], 'everything is committed, everything is already in main');
});

test('uncommitted files on a branch with nothing ahead are NOT "already in" the target', () => {
  // Measured 2026-10-10: "NIJE komitovano: 4 fajla, sve je već u development"
  // for four edits that were nowhere in development.
  const s = branchVerdict({ ...base, dirty: 4, ahead: 0 }, on).state;
  assert.ok(s !== null);
  assert.equal(s.where[1], 'NOT committed: 4 files, uncommitted work is NOT in main');
  assert.doesNotMatch(s.where[1] ?? '', /already in/);
  assert.equal(s.open.warn, true);
});

test('an unmeasured dirty count is not "everything is already in" the target', () => {
  const s = branchVerdict({ ...base, dirty: null, ahead: 0 }, on).state;
  assert.ok(s !== null);
  assert.equal(s.where[1], 'whether it is committed — not measured, commits are in main, uncommitted not measured');
  assert.doesNotMatch(s.open.text, /^nothing/);
});

test('an unmeasured fact is never read as "nothing"', () => {
  const s = branchVerdict({ ...base, ahead: null }, on).state;
  assert.ok(s !== null);
  assert.doesNotMatch(s.open.text, /^nothing/);
  assert.match(s.where[1] ?? '', /not measured/);
});

test('a failed merge is open work', () => {
  const s = branchVerdict({ ...base, ahead: 2 }, { ...on, lastMerge: { state: 'failed', target: 'main' } }).state;
  assert.ok(s !== null);
  assert.match(s.open.text, /merge into main failed/);
});

test('the main checkout is called that, and an older daemon without `dir` names no folder', () => {
  const main = branchVerdict({ ...base, branch: 'main', dir: 'C:\\Users\\x\\senka', worktree: false }, on).state;
  assert.equal(main?.where[0], 'branch main · main folder senka');
  assert.equal(main?.open.text, 'nothing — no uncommitted files on main');
  const { dir: _dir, ...old } = base;
  assert.equal(branchVerdict(old, on).state?.where[0], 'branch wip/session-d46e24b6');
});

test('worktree vs main checkout comes from the measured flag, never from the folder name', () => {
  // An EnterWorktree folder does not end in "-wt"; the flag still says worktree.
  const ew = branchVerdict({ ...base, dir: 'C:\\repo\\.claude\\worktrees\\fix-x', worktree: true }, on).state;
  assert.equal(ew?.where[0], 'branch wip/session-d46e24b6 · worktree worktrees/fix-x');
  // A "-wt" parent with the flag false is NOT called a worktree.
  const lie = branchVerdict({ ...base, worktree: false }, on).state;
  assert.equal(lie?.where[0], 'branch wip/session-d46e24b6 · main folder session-d46e24b6');
  // Unknown: a plain "folder", no claim either way.
  const unk = branchVerdict({ ...base, worktree: null }, on).state;
  assert.equal(unk?.where[0], 'branch wip/session-d46e24b6 · folder session-d46e24b6');
});

test('folder ownership unknown: the count is the folder\'s, said as such', () => {
  const s = branchVerdict({ ...base, dirty: 919, dirtyBefore: null }, on).state;
  assert.match(s?.open.text ?? '', /919 uncommitted files in the folder \(not necessarily this session's\)/);
});

// Owner, 2026-10-12: "OPEN: nothing, everything is committed and merged into
// development" for work already shipped to main -- only development was measured.
const dev = { ...base, target: 'development', production: 'main' };

test('shipped work says it is in production, in WHERE, OPEN and NEXT', () => {
  const v = branchVerdict({ ...dev, inProduction: true }, on) as unknown as { state: State; next: { text: string } | null };
  assert.equal(v.state?.where[1], 'everything is committed, everything is already in main');
  assert.equal(v.state?.open.text, 'nothing to merge — already in main');
  assert.equal(v.state?.open.warn, false);
  assert.equal(v.next?.text, 'nothing — wip/session-d46e24b6 is already in main');
  assert.doesNotMatch(JSON.stringify(v.state), /development/);
});

test('in development but not shipped says so, and is not called "nothing"', () => {
  const s = branchVerdict({ ...dev, inProduction: false }, on).state;
  assert.equal(s?.where[1], 'everything is committed, everything is already in development, not yet in main');
  assert.equal(s?.open.text, 'nothing to merge — in development, not yet in main (waits for ship it)');
});

test('production unmeasured (an older daemon, or git failed): the old words, no claim about main', () => {
  for (const inProduction of [null, undefined]) {
    const s = branchVerdict({ ...dev, inProduction }, on).state;
    assert.equal(s?.open.text, 'nothing — everything is committed and merged into development');
    assert.doesNotMatch(s?.where[1] ?? '', /main/);
  }
  // Commits still ahead of development: production is never the headline.
  const ahead = branchVerdict({ ...dev, ahead: 2, inProduction: true }, on).state;
  assert.equal(ahead?.open.text, '2 commits not merged into development');
});

test('the rail shortens development to dev, and leaves other names alone', () => {
  const { shortBranch } = mount as unknown as { shortBranch: (n: string) => string };
  assert.equal(shortBranch('development'), 'dev');
  assert.equal(shortBranch('main'), 'main');
  assert.equal(shortBranch('develop'), 'develop');
});

test('no session or no facts yet: no state, so the rows wait rather than guess', () => {
  assert.equal(branchVerdict(base, { has: false, busy: false }).state, null);
  assert.equal(branchVerdict(null, on).state, null);
});

test('Where the work is keeps only the latest measurement across turns, replay and live updates', async () => {
  const app = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  const source = app.match(/  function drawBranchState\(r\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(source);
  const rows: { className: string; textContent: string; dataset: Record<string, string> }[] = [];
  const log = {
    querySelector: (selector: string) => rows.find(row => '.' + row.className === selector),
    append: (row: typeof rows[number]) => rows.push(row),
  };
  const document = {
    createElement() {
      const el = { className: '', textContent: '', dataset: {}, remove: () => rows.splice(rows.indexOf(el), 1) };
      return el;
    },
  };
  const state = { chatSession: true };
  const draw = new Function('log', 'document', 'state', source + '\nreturn drawBranchState;')(log, document, state);
  const dev = { state: 'in-development', text: 'In development', partial: true };
  draw(dev);
  assert.equal(rows.length, 0, 'a chat hides even an old measurement');
  state.chatSession = false;
  draw(dev);
  rows.push({ className: 'fo-user', textContent: 'next message', dataset: {} });
  draw(dev);
  draw({ state: 'live', text: 'Live in production' });
  assert.deepEqual(rows.map(row => row.textContent), ['next message', 'Where the work is: Live in production']);
  assert.deepEqual(rows[1]?.dataset, { state: 'live' });
});

test('the daemon sends the folder, and the turn row no longer says "ništa nije upisano"', async () => {
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  assert.match(daemon, /gitError: null,\r?\n\s+dir: where,\r?\n\s+worktree: linked,/);
  assert.match(daemon, /Promise\.all\(\[checkoutTop\(where\), repoRoot\(where\)\]\)/, 'the flag is measured from git');
  // Code only: the comments quote the old words to say why they went.
  const app = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/^\s*(\/\/|\*).*$/gm, '');
  assert.doesNotMatch(app, /ništa nije upisano/);
  assert.doesNotMatch(app, /ovaj potez nije menjao fajlove/);
  assert.match(app, /renderLiveNext\(v\.next, v\.state\)/, 'WHERE/OPEN are filled from the pills\' verdict');
});
