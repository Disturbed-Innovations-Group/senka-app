/**
 * The live voice's hands (voice-screen.ts). What it is told after a step is
 * what Windows reads, and "done" is a verdict on that reading against the
 * owner's own words -- never the voice's word (owner, 2026-12-18: it said it
 * searched YouTube and had not found the search box).
 *
 * The screens and the judge here are made up; what cannot be held is Gemini
 * choosing the tools and the judge's own answer, which are proven by talking.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PRICES } from './google-budget.ts';
import { JUDGE_MODEL, PAUSE_TRIES, SCREEN_RULES, SCREEN_TOOLS, STEP_CAP, plain, toPixel, unmet, voiceScreen, type Facts, type ScreenDeps, type Verdict } from './voice-screen.ts';

const HOME = 'https://www.youtube.com/';
const RESULTS = 'https://www.youtube.com/results?search_query=Geberit+ugradni+vodokotli%C4%87+instalacija';
const WATCH = 'https://www.youtube.com/watch?v=abc';
const ASKED = 'Otvori YouTube, nađi i pusti video kako se ugrađuje Geberit vodokotlić';

const page = (address: string | null, over: Partial<Facts> = {}): Facts => ({
  title: 'YouTube - Google Chrome',
  address,
  focus: { type: 'Document', name: 'YouTube', value: address, editable: false },
  text: '',
  ...over,
});
/** A window that shows Windows nothing of its inside (measured: Senka's own). */
const opaque: Facts = { title: 'Senka', address: null, focus: { type: 'Window', name: 'Senka', value: null, editable: null }, text: '' };

/** `screens` are what Windows reads, one per reading; the last one stays. The judge passes only a video page. */
function deps(screens: (Facts | null)[], calls: Record<string, unknown>[] = [], judge: (asked: string, f: Facts) => Verdict | null = (_a, f) => (f.address?.includes('/watch') === true ? { done: true, why: 'Video je pušten.' } : { done: false, why: 'Video nije pušten.' })): ScreenDeps {
  let i = 0;
  return {
    facts: async () => screens[Math.min(i++, screens.length - 1)] ?? null,
    run: async (tool, input) => {
      calls.push({ tool, ...input });
      return { ok: true, content: `${tool} done` };
    },
    helper: async (req) => {
      calls.push(req);
      return req['action'] === 'cursor' ? { ok: true, width: 1568, height: 882 } : { ok: true };
    },
    judge: async (asked, f) => {
      calls.push({ judged: asked });
      return judge(asked, f);
    },
    settleMs: 0,
    checkTries: 2,
    pauseMs: 0,
  };
}

test('a spot is 0-1000 across the picture, and the click goes to its pixel', async () => {
  // Measured: Gemini aimed (479, 98) at a search box that was at pixel (752, 89) of a 1568 x 882 picture.
  assert.equal(toPixel(479, 1568), 751);
  assert.equal(toPixel(1000, 882), 881, 'the last point is still on the picture');
  const calls: Record<string, unknown>[] = [];
  const r = await voiceScreen('screen_click', { x: 479, y: 98 }, 'aim', 0, '', deps([page(HOME)], calls));
  assert.equal(r.ok, true);
  assert.deepEqual(calls.find((c) => c['tool'] === 'click'), { tool: 'click', x: 751, y: 86 });
  assert.equal((await voiceScreen('screen_click', { x: 1200, y: 5 }, 'aim', 0, '', deps([page(HOME)]))).ok, false, 'a pixel is refused, not clicked somewhere');
});

test('a click or typing in Senka\'s own window is refused: a change inside Senka goes to the background', async () => {
  const own = page(null, { title: 'Senka', focus: { type: 'Edit', name: 'Name', value: 'To-do list', editable: true } });
  const calls: Record<string, unknown>[] = [];
  const click = await voiceScreen('screen_click', { name: 'To-do list' }, 'own', 0, '', deps([own], calls));
  assert.equal(click.ok, false);
  assert.match(click.error ?? '', /Senka herself.*propose_task/);
  assert.match((await voiceScreen('screen_type', { text: 'Lista obaveza Senka' }, 'own', 0, '', deps([own], calls))).error ?? '', /nothing was typed/);
  assert.equal(calls.filter((c) => 'tool' in c).length, 0, 'the mouse and the keyboard were never moved');
  assert.ok(SCREEN_RULES.some((r) => /inside Senka herself.*background, never with the mouse/.test(r)));
  // Another window whose title only mentions her is still clicked.
  assert.equal((await voiceScreen('screen_click', { name: 'Search' }, 'other', 0, '', deps([page(HOME, { title: 'Senka repo - GitHub - Google Chrome' })]))).ok, true);
});

test('a click by name carries no spot', async () => {
  const calls: Record<string, unknown>[] = [];
  await voiceScreen('screen_click', { name: 'Search', x: 5, y: 5 }, 'name', 0, '', deps([page(HOME)], calls));
  assert.deepEqual(calls.find((c) => c['tool'] === 'click'), { tool: 'click', name: 'Search' });
});

test('nothing is typed, and Enter is not pressed, where Windows shows no text field', async () => {
  for (const [screen, why] of [[page(HOME), /not in a text field/], [opaque, /cannot tell where the keyboard is/], [null, /cannot tell where the keyboard is/]] as const) {
    const calls: Record<string, unknown>[] = [];
    const r = await voiceScreen('screen_type', { text: 'Geberit' }, 'type', 0, '', deps([screen], calls));
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', why);
    assert.equal(calls.length, 0, 'the keys went out');
  }
  // Measured: the page opened behind Senka's window, and the search words and an Enter went into Senka.
  const calls: Record<string, unknown>[] = [];
  assert.match((await voiceScreen('screen_key', { combo: 'Enter' }, 'enter', 0, '', deps([opaque], calls))).error ?? '', /Enter was not pressed/);
  assert.equal(calls.length, 0);
  assert.equal((await voiceScreen('screen_key', { combo: 'alt+tab' }, 'enter', 0, '', deps([opaque]))).ok, true, 'a key that goes to Windows itself still works');
});

test('a step answers with what Windows reads after it, and says when it changed nothing', async () => {
  const box = (value: string): Facts => page(HOME, { focus: { type: 'ComboBox', name: 'Search', value, editable: true } });
  const held = await voiceScreen('screen_type', { text: 'Geberit vodokotlić' }, 'held', 0, '', deps([box(''), box('Geberit vodokotlić')]));
  assert.match(held.content ?? '', /Now on the screen: window "YouTube - Google Chrome"; address https:\/\/www\.youtube\.com\/; the keyboard is in ComboBox "Search" holding "Geberit vodokotlić"\. The field holds your text\./);
  const lost = await voiceScreen('screen_type', { text: 'Geberit' }, 'lost', 0, '', deps([box(''), box('')]));
  assert.match(lost.content ?? '', /WARNING: the field does NOT hold the text you typed/);
  // Measured: a dialog had opened over the page; the words went into it and an Enter followed.
  const dialog = deps([page(HOME, { focus: { type: 'Group', name: 'Waiting for permission', value: null, editable: null } })]);
  assert.match((await voiceScreen('screen_type', { text: 'Geberit' }, 'unread', 0, '', dialog)).content ?? '', /WARNING: Windows shows no text field holding it, so it is NOT known where the text went/);
  assert.match((await voiceScreen('screen_key', { combo: 'enter' }, 'unread', 0, '', dialog)).error ?? '', /Look at the screen first \(screen_look\)/);

  const d = deps([page(HOME)]);
  assert.doesNotMatch((await voiceScreen('screen_click', { name: 'Search' }, 'still', 0, '', d)).content ?? '', /Nothing that Windows can read changed/, 'the first step has nothing to compare with');
  assert.match((await voiceScreen('screen_click', { name: 'Search' }, 'still', 0, '', d)).content ?? '', /Nothing that Windows can read changed after this step/);
});

test('an address is open once the window in front shows that site, not once it was asked for', async () => {
  const calls: Record<string, unknown>[] = [];
  const there = await voiceScreen('screen_open', { address: RESULTS }, 'open-yes', 0, '', deps([opaque, page(RESULTS)], calls));
  assert.match(there.content ?? '', /^the browser is in front and shows that site\. Now on the screen: .*results\?search_query/);
  assert.deepEqual(calls[0], { action: 'open', address: RESULTS });
  const behind = await voiceScreen('screen_open', { address: RESULTS }, 'open-no', 0, '', deps([opaque]));
  assert.match(behind.content ?? '', /^WARNING: the browser was asked, but the window in front does not show that site\. Now on the screen: window "Senka"/);
  for (const address of ['calc.exe', 'file:///C:/Windows/notepad.exe', 'https://x.y/a b', 'https://x.y/"&calc']) {
    const none: Record<string, unknown>[] = [];
    assert.equal((await voiceScreen('screen_open', { address }, 'open-bad', 0, '', deps([page(HOME)], none))).ok, false, address);
    assert.equal(none.length, 0, `${address} reached the helper`);
  }
});

test('opening the same Gmail draft twice reuses the rewritten default-account address', async () => {
  const address = 'https://mail.google.com/mail/?view=cm&to=test%40example.com&su=Draft&body=Two%20words';
  const visible = 'https://mail.google.com/mail/u/0/?tf=cm&body=Two+words&su=Draft&to=test%40example.com&view=cm';
  const calls: Record<string, unknown>[] = [];
  const d = deps([opaque, page(visible)], calls);
  assert.equal((await voiceScreen('screen_open', { address }, 'gmail-repeat', 0, '', d)).ok, true);
  assert.match((await voiceScreen('screen_open', { address }, 'gmail-repeat', 0, '', d)).content ?? '', /already open/);
  assert.deepEqual(calls, [{ action: 'open', address }]);

  for (const different of [address.replace('Draft', 'draft'), address.replace('/mail/', '/mail/u/1/'), address + '&cc=other%40example.com']) {
    const opened: Record<string, unknown>[] = [];
    const result = await voiceScreen('screen_open', { address: different }, 'gmail-different', 0, '', deps([page(visible)], opened));
    assert.deepEqual(opened, [{ action: 'open', address: different }]);
    assert.match(result.content ?? '', /WARNING: .*does not show the requested Gmail draft/);
  }
});

test('what must be true is compared with the reading, word by word and without accents', () => {
  assert.equal(plain('Vodokotli%C4%87+u+ZID'), 'vodokotlic u zid');
  assert.deepEqual(unmet({ address: 'youtube.com/results geberit vodokotlić' }, page(RESULTS)), []);
  assert.deepEqual(unmet({ address: 'youtube.com/watch' }, page(RESULTS)), ['The address does not contain: youtube.com/watch.']);
  assert.match(unmet({ address: 'youtube.com' }, opaque)[0] ?? '', /no page address/);
  assert.deepEqual(unmet({ text: 'Geberit Duofix' }, page(RESULTS, { text: 'GEBERIT montaža\nKako ugraditi' })), ['Not visible on the page: duofix.']);
  assert.deepEqual(unmet({ title: 'YouTube' }, null), ['The screen could not be read.']);
});

test('done is the judge\'s verdict on the owner\'s own words, however weak a condition the voice names', async () => {
  // Measured: the voice checked only that "Geberit" was visible, on a list of results, and then said the video was playing.
  const calls: Record<string, unknown>[] = [];
  const weak = await voiceScreen('screen_check', { text: 'Geberit' }, 'judge-no', 0, ASKED, deps([page(RESULTS, { text: 'Geberit Duofix montaža' })], calls));
  assert.match(weak.content ?? '', /^NOT CONFIRMED\. Video nije pušten\. Measured: window "YouTube - Google Chrome", address https:\/\/www\.youtube\.com\/results/);
  assert.equal(weak.job?.confirmed, false);
  assert.equal(weak.seen, 'Video nije pušten.', 'the line beside the icon is the judge\'s');
  assert.deepEqual(calls.at(-1), { judged: ASKED }, 'the judge reads what the owner said');

  const yes = await voiceScreen('screen_check', {}, 'judge-yes', 0, ASKED, deps([page(WATCH)]));
  assert.match(yes.content ?? '', /^CONFIRMED by an independent reading of the screen against the owner's words: Video je pušten\./);
  assert.equal(yes.job?.confirmed, true);

  // What the voice named is not there. The line beside the icon is still the judge's (measured: it showed
  // the owner a bare address); with no owner's words there is only what is missing. A page still loading is read again.
  const no = await voiceScreen('screen_check', { address: 'youtube.com/watch' }, 'named-no', 0, ASKED, deps([page(HOME)], calls));
  assert.match(no.content ?? '', /^NOT CONFIRMED\. Video nije pušten\. The address does not contain: youtube\.com\/watch\./);
  assert.equal(no.seen, 'Video nije pušten.');
  assert.match((await voiceScreen('screen_check', { address: 'youtube.com/watch' }, 'named-no2', 0, '', deps([page(HOME)]))).content ?? '', /^NOT CONFIRMED\. The address does not contain: youtube\.com\/watch\./);
  assert.equal((await voiceScreen('screen_check', { address: 'youtube.com/watch' }, 'named-late', 0, ASKED, deps([page(HOME), page(WATCH)]))).job?.confirmed, true);
});

test('a private screen check measures the stated fact locally and never sends a transcript to the judge', async () => {
  const d = deps([page(WATCH)], [], () => assert.fail('private request was forwarded'));
  const r = await voiceScreen('screen_check', { address: 'youtube.com/watch' }, 'local', 1, '', d);
  assert.match(r.content ?? '', /^OBSERVED.+named conditions are visible.+Do not repeat the action/);
  assert.equal(r.job?.confirmed, false);
  assert.match(r.seen ?? '', /youtube\.com/);
});

test('a judge that cannot be asked is said, never passed off as a full check', async () => {
  const silent = (): null => null;
  const named = await voiceScreen('screen_check', { address: 'results' }, 'nojudge', 0, ASKED, deps([page(RESULTS)], [], silent));
  // What the voice named is its own idea of done: met or not, it confirms nothing against the owner's words.
  assert.match(named.content ?? '', /^NOT CONFIRMED\. What you named is there, but the independent check against the owner's words could not be asked now/);
  assert.equal(named.job?.confirmed, false);
  assert.equal(named.seen, 'youtube.com/results?search_query=Geberit ugradni vodokotlić instalacija');
  const nothing = await voiceScreen('screen_check', {}, 'nojudge2', 0, ASKED, deps([page(RESULTS)], [], silent));
  assert.match(nothing.content ?? '', /^NOT CONFIRMED\. The independent check against the owner's words could not be asked now/);
  assert.equal(nothing.job?.confirmed, false);
});

test('steps that no check followed get the verdict when the voice stops: a [CHECK] when it is not done, silence when it is', async () => {
  const d = deps([page(HOME)]);
  await voiceScreen('screen_open', { address: RESULTS }, 'owed', 0, ASKED, d);
  await voiceScreen('screen_scroll', { dy: 3 }, 'owed', 0, ASKED, d);
  const owed = await voiceScreen('screen_receipt', {}, 'owed', 0, ASKED, d);
  assert.match(owed.content ?? '', /^\[CHECK\] You stopped after 2 step\(s\) on the screen without a check, and it is NOT done\. Video nije pušten\. Now on the screen: window "YouTube - Google Chrome"; address https:\/\/www\.youtube\.com\//);
  assert.deepEqual(owed.job, { acted: 2, confirmed: false });
  assert.deepEqual((await voiceScreen('screen_receipt', {}, 'owed', 0, ASKED, d)).job, { acted: 0, confirmed: null }, 'told once');

  const ok = deps([page(WATCH)]);
  await voiceScreen('screen_click', { name: 'Geberit' }, 'done', 0, ASKED, ok);
  const done = await voiceScreen('screen_receipt', {}, 'done', 0, ASKED, ok);
  assert.equal(done.content, '', 'nothing to correct');
  assert.deepEqual(done.job, { acted: 1, confirmed: true });
  assert.equal(done.seen, 'Video je pušten.');

  // A job the voice checked itself, and looking without acting, owe nothing.
  await voiceScreen('screen_click', { name: 'Geberit' }, 'paid', 0, ASKED, ok);
  await voiceScreen('screen_check', {}, 'paid', 0, ASKED, ok);
  assert.equal((await voiceScreen('screen_receipt', {}, 'paid', 0, ASKED, ok)).job?.acted, 1);
  await voiceScreen('screen_windows', {}, 'looked', 0, ASKED, d);
  assert.deepEqual((await voiceScreen('screen_receipt', {}, 'looked', 0, ASKED, d)).job, { acted: 0, confirmed: null });
});

test('steps that change nothing stop until it looks, and a job this long goes back to the owner', async () => {
  // Measured: a dialog opened over the page and the voice clicked behind it 27 times in 40 s.
  const calls: Record<string, unknown>[] = [];
  const d = deps([page(HOME)], calls);
  for (let i = 0; i < 3; i++) assert.equal((await voiceScreen('screen_click', { name: 'Search' }, 'stuck', 0, '', d)).ok, true);
  const no = await voiceScreen('screen_click', { name: 'Search' }, 'stuck', 0, '', d);
  assert.match(no.error ?? '', /the last steps changed nothing that Windows can read.*Look at the screen first \(screen_look\)/);
  assert.equal((await voiceScreen('screen_key', { combo: 'tab' }, 'stuck', 0, '', d)).ok, false, 'a key is a step too');
  assert.equal(calls.filter((c) => c['tool'] === 'click' || c['tool'] === 'key').length, 3, 'a refused step went out');
  await voiceScreen('screen_look', {}, 'stuck', 0, '', d);
  assert.equal((await voiceScreen('screen_click', { name: 'Search' }, 'stuck', 0, '', d)).ok, true, 'a look lets the next step out');

  const long = deps([page(HOME)]);
  for (let i = 0; i < STEP_CAP; i++) assert.equal((await voiceScreen('screen_scroll', { dy: 3 }, 'long', 1, '', long)).ok, true);
  assert.match((await voiceScreen('screen_scroll', { dy: 3 }, 'long', 1, '', long)).error ?? '', /that is 30 steps on the screen since the owner last spoke.*tell the owner plainly/);
  assert.equal((await voiceScreen('screen_look', {}, 'long', 1, '', long)).ok, true, 'looking is never held');
  assert.equal((await voiceScreen('screen_scroll', { dy: 3 }, 'long', 2, '', long)).ok, true, 'the owner spoke again');
});

test('the voice is given the check and told that only it means done; the judge has a price', () => {
  const names = SCREEN_TOOLS.functionDeclarations.map((t) => t.name);
  assert.ok(names.includes('screen_check') && names.includes('screen_open'));
  assert.ok(!names.includes('screen_receipt'), 'the receipt is the panel\'s question, never a tool of the voice');
  const rules = SCREEN_RULES.join('\n');
  assert.match(rules, /Say it is done ONLY after it answers CONFIRMED/);
  assert.match(rules, /Never say a thing was done because you sent a click or a key/);
  assert.match(rules, /0 to 1000/);
  // No known price means Google is not called (google-budget.ts): the judge would silently never answer.
  assert.ok(PRICES[JUDGE_MODEL], `${JUDGE_MODEL} has no price`);
});

test(`the owner's hand on the mouse is a wait, never "I cannot": the step goes again, a stop does not (owner, 2026-12-19)`, async () => {
  const PAUSED = 'PAUSED: the person took the mouse. Ask them, and continue only after they say so.';
  /** `answers` are what the hands answer to each try of the step, in order; the last one stays. */
  const hands = (answers: string[], calls: Record<string, unknown>[]): ScreenDeps => {
    let i = 0;
    return {
      ...deps([page(WATCH)], calls),
      run: async (tool, input) => {
        calls.push({ tool, ...input });
        const a = answers[Math.min(i++, answers.length - 1)] ?? '';
        return a === '' ? { ok: true, content: `${tool} done` } : { ok: false, error: a };
      },
    };
  };
  const tries = (calls: Record<string, unknown>[]): number => calls.filter((c) => c['tool'] === 'key').length;
  const lifted = (calls: Record<string, unknown>[]): number => calls.filter((c) => c['action'] === 'unpause').length;

  // Told to close the tab while the owner's hand was on the mouse: she said she could not, and did it when asked why.
  const once: Record<string, unknown>[] = [];
  const r = await voiceScreen('screen_key', { combo: 'ctrl+w' }, 'pause-once', 1, 'Ugasi YouTube', hands([PAUSED, ''], once));
  assert.equal(r.ok, true, 'the same step went out on the second try, with no word from the owner');
  assert.equal(tries(once), 2);
  assert.equal(lifted(once), 1, 'only the pause is lifted, by its own action');
  assert.equal(once.some((c) => c['action'] === 'resume'), false, 'never the action that also lifts a stop');

  // A hand that stays on the mouse: the truth, and what to say -- not a refusal.
  const held: Record<string, unknown>[] = [];
  const h = await voiceScreen('screen_key', { combo: 'ctrl+w' }, 'pause-held', 1, 'Ugasi YouTube', hands([PAUSED], held));
  assert.equal(h.ok, false);
  assert.equal(tries(held), 1 + PAUSE_TRIES);
  assert.match(h.error ?? '', /^PAUSED: the owner's hand stayed on the mouse.{0,80}It is not that you cannot do it: say that you are waiting for the mouse to be still, and take the same step again\./);

  // Esc twice is the owner's stop, and a send nobody confirmed stays unsent: neither is tried again.
  for (const no of ['STOPPED: the owner pressed Esc twice. Do nothing more on the screen until they ask again.', 'not done: the person did not confirm (slanje). Do not try another way; ask them.']) {
    const calls: Record<string, unknown>[] = [];
    const s = await voiceScreen('screen_key', { combo: 'ctrl+w' }, `no-${no.slice(0, 7)}`, 1, 'Ugasi YouTube', hands([no, ''], calls));
    assert.equal(s.ok, false);
    assert.equal(s.error, no);
    assert.equal(tries(calls), 1);
    assert.equal(lifted(calls), 0);
  }

  const rules = SCREEN_RULES.join(' ');
  assert.match(rules, /Never tell the owner that you cannot do a thing on the screen before you have tried it with a tool/);
  assert.match(rules, /A tool that answers PAUSED only waited because the owner's hand was on the mouse/);
  assert.match(rules, /If a tool says it was not confirmed or STOPPED, say exactly that and do not try another way/);
  // The helper's own action, so the voice's second try can never lift an Esc-Esc stop.
  const helper = await readFile(new URL('../scripts/desktop.ps1', import.meta.url), 'utf8');
  assert.match(helper, /'unpause' \{ \$script:paused = \$false; \[SenkaGuard\]::ResetTravel\(\); Out-Json @\{ ok = \$true \} \}/);
});
