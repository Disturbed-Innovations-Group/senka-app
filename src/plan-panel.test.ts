/**
 * The plan panel: where the work has got to, BESIDE the work.
 *
 * Measured on the owner's screen 2026-09-26: the step list was drawn inline in
 * the conversation. It appeared once, the turn went on above it and below it,
 * and the block being filled in was the first thing off the top of the screen
 * -- so the one thing that says how far the work has got was the one thing you
 * had to hunt back up the log for.
 *
 * Source assertions, like client.test.ts and rail-dock.test.ts: this page has
 * no test harness, and what these can prove is that the halves agree. The
 * script must draw EVERY plan into the panel and nowhere else; the panel must
 * arrive with the first plan and leave with the last; and the stylesheet must
 * put it beside the conversation only at a width where it is not paid for out
 * of the conversation.
 *
 * Line endings are normalised on read: this repository checks out with
 * core.autocrlf=true, so a multi-line claim asserted against the raw file
 * passes on one machine and fails on the next.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = dirname(fileURLToPath(import.meta.url));
const readDaemon = () => readFile(join(SRC, 'daemon.ts'), 'utf8');

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = async (f: string): Promise<string> =>
  (await readFile(join(WEB, f), 'utf8')).replace(/\r\n/g, '\n');
const app = () => read('app.js');
const css = () => read('app.css');

/** The wide layout's block, cut at the first brace in column one. */
const WIDE = /@media \(min-width: 1440px\) \{[\s\S]*?\n\}/;

/**
 * One declaration's body, up to the closing brace at mount()'s own indent.
 *
 * A character window would be a proxy for adjacency and would break the moment
 * a line is inserted -- reporting an edit as a broken feature.
 */
function bodyOf(src: string, decl: string): string {
  const start = src.indexOf(decl);
  assert.notEqual(start, -1, `${decl} is still declared`);
  const rest = src.slice(start);
  const end = rest.indexOf('\n  }');
  return end === -1 ? rest : rest.slice(0, end);
}

/** The same text without comment lines, so prose cannot satisfy a claim. */
const codeOnly = (s: string): string =>
  s
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join('\n');

test('the shell carries a panel of its own, on screen from the first second', async () => {
  // Owner, 2026-10-02: a panel that comes and goes is a place nobody learns
  // to look at. It used to ship hidden and arrive with the first plan.
  const src = await app();
  assert.match(src, /<aside class="fo-side" data-side aria-label=/, 'the panel is in the shell');
  assert.ok(!/<aside class="fo-side"[^>]*\bhidden\b/.test(src), 'and it does not ship hidden');
  const start = src.indexOf('<aside class="fo-side"');
  const side = src.slice(start, src.indexOf('</aside>', start));
  assert.match(side, /<div class="fo-side-phase" data-side-phase role="status" aria-live="polite">/, 'its head is the phase, said to a screen reader too');
  assert.ok(side.indexOf('data-side-phase') < side.indexOf('data-side-scroll'), 'above the plan');
  assert.match(side, /data-side-phase-clock aria-hidden="true"/, 'and the ticking clock is not read out every second');
  assert.match(
    src,
    /<div class="fo-side-scroll" data-side-scroll><\/div>/,
    'with an empty surface -- the cards are made as plans arrive',
  );
  assert.match(src, /const side = \$\('\[data-side\]'\);/, 'mount looks the panel up once');
  assert.match(src, /const sideScroll = \$\('\[data-side-scroll\]'\);/, 'and its surface too');
});

test('the merge queue sits in the rail under the sessions, and the panel holds the plan alone', async () => {
  // It moved to the plan panel on the right 2026-09-27; the owner asked for
  // it back on the left 2026-09-28, under the open sessions, leaving the
  // right side to the plan and nothing else.
  const src = await app();
  // Not bodyOf: that helper cuts at a two-space-indented closing brace,
  // which is the indent of a FUNCTION in this codebase -- the template
  // literal's markup is deeper, so the cut would land mid-markup.
  const start = src.indexOf('<aside class="fo-side"');
  assert.notEqual(start, -1, 'the panel is in the shell');
  const side = src.slice(start, src.indexOf('</aside>', start));
  assert.ok(side.includes('data-side-scroll'), 'the plan is in the panel');
  assert.ok(!side.includes('data-jobs'), 'and the queue is not');
  assert.ok(!/Merge queue/.test(side), 'not even its heading');

  const sessions = src.indexOf('<div data-sessions></div>');
  const queue = src.indexOf('<div class="fo-rail-queue" data-queue-segment>');
  const playbooks = src.indexOf('<div class="fo-rail-playbooks fo-rail-copilot" data-playbooks-segment>');
  assert.notEqual(sessions, -1, 'the session list is in the rail');
  assert.notEqual(queue, -1, 'the queue has a rail segment of its own');
  assert.ok(sessions < playbooks && playbooks < queue, 'under the sessions and the playbooks, last in the rail');
  const seg = src.slice(queue, src.indexOf('<div class="fo-rail-foot">', queue));
  assert.match(seg, /fo-rail-section fo-rail-section-row">\s*<span class="fo-queue-head">[\s\S]*?<span>Merge queue<\/span>/, 'under the heading it always had');
  assert.match(seg, /<div class="fo-rail-queue-list" id="merge-queue-list" data-jobs><\/div>/, 'and the surface refreshJobs fills');
  assert.match(seg, /data-act="queue-toggle" aria-expanded="true"/, 'the queue has an accessible collapse control');
  assert.equal([...src.matchAll(/data-jobs/g)].length, 2, 'one surface in markup, one lookup -- never a second copy');
});

test('the merge queue can collapse without losing its jobs', async () => {
  const src = await app();
  const sheet = await css();

  assert.match(src, /const KEY = 'senka\.queueCollapsed';/, 'the choice is remembered per browser');
  assert.match(src, /queue\.classList\.toggle\('fo-rail-queue-collapsed', collapsed\);/, 'the segment changes shape without clearing its list');
  assert.match(src, /split\.hidden = collapsed;/, 'the inactive splitter leaves with the closed list');
  assert.match(sheet, /\.fo-rail-queue-collapsed \.fo-rail-queue-list \{ display: none; \}/, 'only the list is hidden');
});

test('session tags stay in Find sessions, not beside each session name', async () => {
  const src = await app();

  assert.match(src, /function allTags\(\)/, 'the search tags remain available');
  assert.match(src, /const tags = state\.personal\?\.tags\?\.\[s\.id\] \?\? \[\];/, 'a session still has tags to edit');
  assert.doesNotMatch(src, /line1\.insertBefore\(pill, meta\)/, 'tags no longer crowd the session row');
});

test('the queue height reserve follows Playbooks whether it is closed or open', async () => {
  const src = await app();
  const start = src.indexOf("    const split = $('[data-queue-split]');");
  const splitter = src.slice(start, src.indexOf("  $('[data-act=\"pill-commit-mode\"]')", start));
  assert.ok(splitter.includes("const playbooks = $('[data-playbooks-segment]');"), 'the queue measures the Playbooks segment above it');
  assert.ok(splitter.includes('playbooks?.getBoundingClientRect().height'), 'the currently rendered Playbooks height is reserved when its body is open');
  assert.ok(splitter.includes('foot?.getBoundingClientRect().height'), 'the footer below the queue remains reserved');
  assert.ok(splitter.includes('(rail ? rail.clientHeight : 600) - reserve'), 'the queue is limited to the space left after the current reserves');
});

test('the rail queue is its own scroller, one line per merge unless it needs a look', async () => {
  const sheet = await css();
  assert.match(sheet, /\.fo-rail-queue \{[^}]*flex: none;[^}]*max-height: 25%;/, 'sized to its content, up to a quarter of the rail');
  assert.match(sheet, /\.fo-rail-queue-list \{ overflow-y: auto;/, 'and a longer queue scrolls inside itself');
  assert.match(
    sheet,
    /\.fo-rail-queue \.fo-job:not\(\.fo-job-bad\):not\(\.fo-job-warn\) > :not\(\.fo-job-head\):not\(\.fo-job-x\):not\(\.fo-job-progress\):not\(\.fo-job-session\) \{ display: none; \}/,
    'a merge is its head line, its step track and its session name (2026-12-24) -- a failed or warned one keeps its reason and retry',
  );
  assert.ok(!/fo-side-queue/.test(sheet), 'nothing is left of the panel queue');
});

test('every plan is drawn into the panel, never into the log or a lane', async () => {
  // This is the whole change. A single call site left pointing at `into` puts
  // one plan back in the scrolling conversation, which is the bug.
  const src = await app();
  // `?? ''` because a capture group is typed as possibly absent. An empty
  // string fails both claims below loudly, which is the right answer if the
  // pattern ever stops capturing.
  const calls = [...src.matchAll(/(?<!function )renderPlan\(([\s\S]*?)\);/g)].map((m) => m[1] ?? '');

  assert.ok(calls.length >= 2, `the live event and the replay both draw plans, found ${calls.length}`);
  for (const args of calls) {
    assert.match(args, /planHost\(/, `hosted by the panel: renderPlan(${args})`);
    assert.ok(!/laneFor\(/.test(args), `and not into a lane: renderPlan(${args})`);
  }
});

test('the panel never comes and goes: a plan adds a card, a clear empties it', async () => {
  // Before 2026-10-02 a plan showed the panel and a clear hid it, so it was
  // there for some tasks and not others. Now it is always there and says the
  // phase; only what is IN it changes.
  const src = await app();
  assert.ok(!/side\.hidden/.test(codeOnly(src)), 'nothing shows or hides the panel any more');

  const host = codeOnly(bodyOf(src, '  function planHost(worker) {'));
  const clear = codeOnly(bodyOf(src, '  function clearPlans() {'));
  assert.ok(!/sideScroll\.hidden/.test(host + clear), 'not a segment of it either');
  assert.match(clear, /sideScroll\.replaceChildren\(\);/, 'the cards go');
  assert.match(clear, /sideSlots\.clear\(\);/, 'and so do the slots, which would otherwise be updated detached');
  assert.match(clear, /setPhase\(\{ kind: 'idle' \}\);/, 'and the head goes back to idle, never left on the last task');
});

test('a finished report moves into the matching plan header', async () => {
  const src = await app();
  const paint = bodyOf(src, '  function paintPlanActions() {');
  const render = bodyOf(src, '  function renderPlan(steps, into) {');
  const close = bodyOf(src, '  function closePlans(status, label) {');

  assert.match(paint, /sideDoc\.hidden = !has && !prompt;\s*sideDoc\.dataset\['report'\] = planDocIsReport && !prompt \? 'yes' : 'no';/, 'the upper action row knows a report');
  assert.match(await css(), /\.fo-side-sec-plan:has\(\[data-plan-report\]\) \[data-side-doc\]\[data-report="yes"\] \{ display: none; \}/, 'and leaves it to the plan header when there is one');
  assert.match(paint, /sideScroll\.querySelectorAll\('\[data-plan-report\]'\)/, 'existing plan cards follow the page lookup');
  assert.match(render, /report\.dataset\['planReport'\] = '';/, 'each plan header owns its report action');
  assert.match(render, /report\.onclick = \(\) => void openPlanDoc\(false\);/, 'the header opens the same in-app report');
  assert.match(close, /data-plan-progress/, 'closing a plan keeps its report action intact');

  const sheet = await css();
  assert.match(sheet, /\.fo-plan-report \{[\s\S]*border-radius: 999px;/, 'the report is a compact pill in the header');
});

test('nothing forgets the plans without also forgetting the panel', async () => {
  // planEls.clear() on its own leaves the cards on screen: the boxes inside
  // them are forgotten, so the next plan builds new ones underneath and the
  // panel becomes a history of every plan this session ever had.
  const src = await app();

  const bare = [...src.matchAll(/planEls\.clear\(\)/g)];
  assert.equal(bare.length, 1, `planEls is cleared in exactly one place, found ${bare.length}`);
  assert.match(
    codeOnly(bodyOf(src, '  function clearPlans() {')),
    /planEls\.clear\(\)/,
    'and that one place is clearPlans',
  );

  const calls = [...src.matchAll(/clearPlans\(\);/g)];
  assert.ok(calls.length >= 3, `opening a session, a new question and a new session all clear, found ${calls.length}`);
});

test('the panel is not a second source of truth for the steps', async () => {
  // The daemon owns the list (src/plan.ts). The panel picks an ELEMENT and
  // nothing else -- if it ever held state, the live view and the reopened one
  // would drift and only one of them would be right.
  const src = await app();
  const host = codeOnly(bodyOf(src, '  function planHost(worker) {'));

  assert.ok(!/steps/.test(host), 'planHost never sees a step list');
  assert.ok(!/\.state/.test(host), 'and never reads a step state');
  assert.match(
    bodyOf(src, '  function renderPlan(steps, into) {'),
    /s\.state/,
    'renderPlan stayed the only reader of what the daemon sent',
  );
});

test('a fan-out gets one card per worker, named', async () => {
  // Five workers planning at once produce five step lists that look alike.
  // Without the name they are unreadable; with one card per worker, reused,
  // the panel shows where each of them stands rather than a stack of updates.
  const src = await app();
  const host = codeOnly(bodyOf(src, '  function planHost(worker) {'));

  assert.match(host, /sideSlots\.get\(key\)/, 'the card is found by worker');
  assert.match(host, /sideSlots\.set\(key, slot\)/, 'and kept under that key, so the next update redraws it');
  assert.match(host, /if \(key !== ''\)/, 'the name is written only when there is one');
  assert.match(host, /!slot\.isConnected/, 'a card detached by a clear is rebuilt, not updated off-screen');
});

test('the panel is a band above the conversation where there is no room beside it', async () => {
  // The owner named this as the acceptable second best: "keep them at the top
  // while everything else fills in". It is a grid row, not a sticky block --
  // it is outside the scroller entirely, so there is no sticky rule to fail.
  const src = await css();
  const narrow = src.slice(0, src.indexOf('@media (min-width: 1440px)'));

  assert.match(narrow, /\.fo-body \{[\s\S]*?grid-template-rows: auto minmax\(0, 1fr\)/, 'two rows');
  assert.match(narrow, /\.fo-side \{[\s\S]*?grid-row: 1;/, 'the panel takes the first');
  assert.match(narrow, /\.fo-main \{ grid-row: 2; \}/, 'the conversation takes the second');
  // Asserted against the whole sheet, not the narrow slice: the rule lives
  // past the wide block (with the other band caps), and still governs the
  // band -- a media query narrows nothing that matches outside it.
  assert.ok(!/\.fo-side\[hidden\]/.test(src), 'and nothing collapses it: with no plan the band is the phase line');
  assert.match(src, /\.fo-side-scroll:empty \{ display: none; \}/, 'with no empty plan surface under it');
});

test('given room, the band becomes the column it was asked to be', async () => {
  /**
   * 1440, not 1280, and the arithmetic is the reason:
   *   1280 - 312 rail - 280 panel = 688px of conversation, about a quarter gone
   *   1440 - 312 rail - 280 panel = 848px, which --fo-measure (880) barely notices
   */
  const src = await css();
  const wide = WIDE.exec(src)?.[0] ?? '';

  assert.notEqual(wide, '', 'the wide block exists');
  assert.match(wide, /\.fo-body \{ grid-template-columns: auto 1fr auto; \}/, 'rail, conversation, panel');
  assert.match(wide, /\.fo-side \{[\s\S]*?grid-column: 3; grid-row: 1 \/ -1;/, 'the panel is placed by name');
  assert.match(wide, /\.fo-main \{ grid-row: 1 \/ -1; \}/, 'and the conversation takes both rows back');
  assert.match(wide, /width: var\(--fo-side\)/, 'at the width the variable names');
});

test('the panel stays inside the grid', async () => {
  // fixed leaves the layout: the column would then be drawn over the composer
  // the moment the window narrows or the rail undocks -- and it looks right
  // at exactly the width it was built at.
  const src = await css();
  const wide = WIDE.exec(src)?.[0] ?? '';

  assert.ok(!/position: fixed/.test(wide), 'nothing here is taken out of the flow');
  // The column itself is the scroller, so nothing inside it needs to stick.
  assert.ok(!/position: sticky/.test(wide), 'and nothing is sticky either');
  assert.match(wide, /\.fo-side \{[\s\S]*?overflow-y: auto;/, 'the column itself scrolls instead');
});

test('the WIDENED column is not capped like the band', async () => {
  /**
   * The trap this guards, measured while writing it: a media query adds NO
   * specificity. `.fo-side-scroll { max-height: 30vh }` is declared after the
   * wide block, so the same single class written inside that block loses at
   * every width -- a rule that reads as correct and changes nothing on screen.
   */
  const src = await css();
  const wide = WIDE.exec(src)?.[0] ?? '';

  // The cap is rows, not a share of the screen: the owner asked for the plan
  // compressed to about five entries, with the rest scrolling inside.
  // The cap is a one-line rule of its own, AFTER the wide block.
  assert.match(src, /\.fo-side-scroll \{ max-height: 9em; \}/, 'the band is capped at about five rows');
  assert.ok(
    src.indexOf('max-height: 9em') > src.indexOf('@media (min-width: 1440px)'),
    'and that cap really is declared later in the file, which is what makes this necessary',
  );
  assert.match(wide, /\.fo-side \.fo-side-scroll \{/, 'so the column outranks them by specificity');
  assert.match(wide, /max-height: none/, 'and reaches the whole viewport');
});

test('the panel is exactly as wide as the rail, and minimizes to a strip', async () => {
  // Owner, 2026-10-10: one width on both sides. 2026-10-11: closed is a
  // minimized strip that keeps its restore button, not gone behind an X.
  const src = await css();
  assert.match(src, /--fo-side: var\(--fo-rail\);/, 'the column is the rail\'s width, by reference');
  assert.ok(!/data-expanded|--fo-side-wide/.test(src), 'there is no second, wider size any more');
  assert.match(src, /\.fo-shell\[data-side-state="closed"\] \.fo-side > :not\(\.fo-side-expand\) \{ display: none; \}/, 'closed is gone, like the rail');
  assert.match(src, /\.fo-shell\[data-side-state="closed"\] \.fo-side-expand \{ opacity: 1; \}/, 'all but its restore button, the only way back on a phone');
});

test('rows are one line each, and the panel is folded by an attribute on the shell', async () => {
  const sheet = await css();
  assert.match(sheet, /\.fo-side \.fo-plan-text \{ white-space: nowrap;/, 'a step is one line');

  const src = await app();
  const start = src.indexOf('<aside class="fo-side"');
  const side = src.slice(start, src.indexOf('</aside>', start));
  assert.doesNotMatch(side, /data-act="side-min"/, 'no arrow inside the panel (owner, 2026-11-22): the header button minimizes and restores');
  assert.match(src, /data-act="side-sheet" data-i="[a-z0-9-]+"\s+title="Minimize panel"/, 'the header button says what it does');
  assert.doesNotMatch(side, /&#10005;/, 'and it is not an X');
  assert.doesNotMatch(src, /data-act="side"[ >]/, 'no second header button for the same thing (owner, 2026-10-26)');
  assert.match(src, /shell\.dataset\['sideState'\] = open \? 'open' : 'closed'/, 'one attribute on the shell, like the rail');
  assert.doesNotMatch(src, /shell\.dataset\['side'\]/, 'never data-side on the shell: [data-side] finds the panel');
  assert.match(src, /key\('side-open'\)/, 'and it is remembered');
  assert.match(bodyOf(src, '  function mergeJobRow(j) {'), /jobPopShow\(row, j\)/, 'a merge row names its status and reason on hover');
  assert.match(bodyOf(src, '  function renderPlan(steps, into) {'), /row\.title = /, 'and a step its whole text');
});

test('Tab folds the rail and Q the panel, through ONE handler that spares dialogs', async () => {
  const src = codeOnly(await app());
  assert.equal(src.indexOf("ev.key !== 'Tab' && ev.key !== 'q'"), -1, 'the second, older handler is gone');
  const reg = src.slice(src.indexOf('const SHORTCUTS = ['), src.indexOf('];', src.indexOf('const SHORTCUTS = [')));
  assert.match(reg, /setRail\(shell\.dataset\['rail'\] !== 'open'\)/, 'Tab is the rail');
  assert.match(reg, /setSide\(shell\.dataset\['sideState'\] !== 'open'\)/, 'Q is the panel');
  assert.match(src, /ev\.target\.closest\('\[role="dialog"\]'\) !== null\) return;/, 'a dialog keeps Tab to move focus');
  assert.match(src, /if \(state\.settingsOpen \|\| keysOwnedElsewhere\(\)\) return;/, 'settings own the keys while open');
  assert.equal((src.match(/const setSide = /g) ?? []).length, 1, 'one setSide -- two would be a SyntaxError that blanks the page');
});

test('the plan is a page you can open, and accepting it is one button', async () => {
  const src = await app();
  assert.match(src, /data-side-doc target="_blank"/, 'a link that opens the plan page');
  assert.match(src, /data-act="plan-accept"/, 'and an accept button');
  const accept = codeOnly(bodyOf(src, '  planAcceptBtn.onclick = async () => {').replace(/^/, ''));
  assert.match(accept, /planOnly: false/, 'accepting leaves plan mode');
  assert.match(accept, /await send\(\)/, 'and then tells the worker to go ahead');
  assert.match(src, /new URL\(location\.href\)[\s\S]*searchParams\.get\('session'\)/, 'a tapped notification opens its session');
});

test('accepting a plan starts the approved session even if a sub-session opens during the request', async () => {
  const src = await app();
  const handler = bodyOf(src, '  planAcceptBtn.onclick = async () => {') + '\n  };';
  const state = { sessionId: 'main', busy: false, planOnly: true };
  const planAcceptBtn = { disabled: false };
  const input = { value: 'draft in child' };
  const requests: { path: string; body: unknown }[] = [];
  const host = {
    async api(path: string, opts: { body: string }) {
      requests.push({ path, body: JSON.parse(opts.body) });
      if (path.endsWith('/mode')) {
        state.sessionId = 'child';
        return { planOnly: false };
      }
      return {};
    },
  };
  const send = async () => { requests.push({ path: `/api/session/${state.sessionId}/send`, body: { text: input.value, detach: true } }); };
  const noop = () => {};
  await new Function('state', 'planAcceptBtn', 'host', 'input', 'send', 'grow', 'renderPlanMode', 'paintPlanActions', 'turn',
    `${handler}\nreturn planAcceptBtn.onclick();`)(state, planAcceptBtn, host, input, send, noop, noop, noop, assert.fail);
  assert.deepEqual(requests, [
    { path: '/api/session/main/mode', body: { planOnly: false } },
    { path: '/api/session/main/send', body: { text: 'Plan approved. Carry it out to the end.', detach: true } },
  ]);
  assert.equal(input.value, 'draft in child');
  assert.equal(state.planOnly, true, 'the active sub-session keeps its own mode');
});

test('the link at the top of the panel opens the report once a turn has handed one in', async () => {
  // 2026-10-12: it opened only the plan's five steps, and the report was
  // nowhere. The daemon now writes the report onto the same page and titles
  // it "Report — ..." (plan-doc.ts REPORT_TITLE_PREFIX); the link says so,
  // and is looked up again when a turn ends and when a session is reopened.
  const src = codeOnly(await app());
  const { REPORT_TITLE_PREFIX } = await import('./plan-doc.ts');
  assert.ok(src.includes(`const REPORT_TITLE_PREFIX = '${REPORT_TITLE_PREFIX}';`), 'the panel reads the same title prefix the daemon writes');
  assert.match(src, /sideDoc\.textContent = 'Open ' \+ planDocWord\(\)\.toLowerCase\(\);/);
  // A plan-mode proposal waiting for the accept says so too ("Proposal — ...").
  const { PROPOSAL_TITLE_PREFIX } = await import('./plan-doc.ts');
  assert.ok(src.includes(`const PROPOSAL_TITLE_PREFIX = '${PROPOSAL_TITLE_PREFIX}';`), 'the panel reads the proposal prefix the daemon writes');
  assert.match(src, /planDocIsProposal = page !== undefined && String\(page\.title \?\? ''\)\.startsWith\(PROPOSAL_TITLE_PREFIX\);/);
  assert.match(src, /renderOutcome\(e\);\s*if \(e\.status === 'done'\) schedulePlanDoc\(\);/, 'a finished turn looks the page up again');
  // And so does a reopened session -- in finishOpen, AFTER the replay: a
  // lookup scheduled before it was cancelled by the replay's clearPlans() at
  // every user record, so "Senka Copilot izveštaj" (report, no plan after the
  // last message) never showed its link (measured in a browser, 2026-10-12).
  assert.match(src, /function finishOpen\(id\) \{\s*state\.stream = host\.listen\(id, onEvent\);\s*schedulePlanDoc\(\);/, 'and so does every reopened session, after the replay');
  assert.doesNotMatch(src, /if \(lastOutcome !== null\) schedulePlanDoc\(\);/, 'never before the replay, where clearPlans cancels it');
});

test('opening a session never waits for the published-page listing', async () => {
  // 2026-10-25: putting PageStore.list() into GET /api/session made a slow
  // page directory consume the whole 20-second open bound. Page links still
  // start loading as soon as the snapshot arrives, but on their own request.
  const src = codeOnly(await app());
  assert.match(src, /void loadPlanDoc\(\);/, 'page links start loading immediately after the snapshot');
  assert.doesNotMatch(src, /paintSessionPages\(snap\.pages\);/, 'the client does not require pages in the snapshot');
  assert.match(src, /planDocSession = id;/, 'every asynchronously loaded page link is tied to its session');
  assert.match(src, /planDocShare !== null && state\.sessionId !== null && planDocSession === state\.sessionId/, 'so another session never shows it');
  const daemon = (await readDaemon()).replace(/\r\n/g, '\n');
  assert.doesNotMatch(daemon, /sessionPages\(sessionId: string\)/, 'the session handler has no page-listing helper');
  assert.doesNotMatch(daemon, /await this\.sessionPages\(id\)/, 'the snapshot cannot wait for page disk I/O');
});

test('where the rail docks, the panel is placed by name too', async () => {
  const src = await css();
  const dock = /@media \(min-width: 720px\) \{[\s\S]*?\n\}/.exec(src)?.[0] ?? '';

  assert.notEqual(dock, '', 'the dock block exists');
  assert.match(dock, /\.fo-side \{ grid-column: 2; \}/, 'beside the rail, never auto-placed into its track');
  assert.match(dock, /\.fo-rail \{[\s\S]*?grid-row: 1 \/ -1;/, 'and the rail spans both rows, or the session list floats above the fold');
});

test('inside the panel, the plan is the panel', async () => {
  const src = await css();
  assert.match(
    src,
    /\.fo-side \.fo-plan \{ margin: 0; max-width: none; border: 0; border-radius: 0; background: none; padding: 0; \}/,
    'the panel owns the surface of the plan, while the plan itself has no extra frame or spacing',
  );
  assert.match(src, /\.fo-side-card \{ display: grid; gap: 4px; \}/, 'one card per plan');
});

test('a live head always has a way out, and an end the tab only inferred is taken back by the daemon', async () => {
  // A wrong phase is worse than none (owner, 2026-10-02): "analysing" over a
  // turn whose end never reached this tab, or "stopped" over a turn the
  // daemon is running after all.
  const src = await app();
  const check = codeOnly(bodyOf(src, '  function phaseCheck(sendingHere, askedAt) {'));
  assert.match(
    check,
    /phase\.kind === 'ended' && phase\.soft === true && runs && askedAt > phaseTouched/,
    'a soft end that a LATER poll contradicts goes back to working',
  );
  assert.match(check, /setPhase\(\{ kind: 'work'/, 'as work, not as the analysis it began with');
  assert.match(check, /askedAt - phaseTouched >= 3000/, 'a live head ends only after a quiet spell older than the poll');
  assert.match(check, /phaseFinish\('unknown'/, 'and ends as unknown, never as done');
  assert.match(
    codeOnly(bodyOf(src, '  async function refreshStatus() {')),
    /phaseCheck\(sendingHere, askedAt\)/,
    'every status poll weighs in',
  );
});

test('a plan-mode turn ends with the plan as its own card in the log', async () => {
  const src = await app();
  assert.match(src, /function drawPlanCard\(steps\)/, 'the card exists');
  assert.match(src, /if \(planned && lastPlanSteps !== null\) drawPlanCard\(lastPlanSteps\)/, 'drawn when a plan-mode turn ends');
  // The single worker's plan (the side panel's '' card), not a fan-out lane.
  // It was `into === null`, which never held: every plan goes through planHost.
  assert.ok(src.includes("into === sideSlots.get('')) lastPlanSteps = list;"), 'from the single worker plan, not a lane');
  const clear = bodyOf(src, '  function clearPlans() {');
  assert.match(clear, /fo-plan-card/, 'a new task clears it');
  assert.equal((src.match(/function drawPlanCard/g) ?? []).length, 1, 'one card builder');
});

test('the report and plan buttons come from a two-read session lookup, not the full page list', async () => {
  // 2026-10-26: GET /api/pages answered after 30-60 s under load; the buttons waited for it.
  const src = codeOnly(await app());
  assert.match(src, /host\.api\('\/api\/session\/' \+ encodeURIComponent\(id\) \+ '\/pages'\)/, 'the client asks the light route first');
  const daemon = (await readDaemon()).replace(/\r\n/g, '\n');
  assert.match(daemon, /endsWith\('\/pages'\)[\s\S]{0,400}planDocId\(id\), planPageId\(id\)/, 'which reads only the session\'s own two pages');
});
