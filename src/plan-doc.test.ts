import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintOf, hasReport, planDocHtml, planDocId, planPageHtml, REPORT_PAGE_MIN_CHARS, sessionDocFingerprint, sessionDocParts } from './plan-doc.ts';
import type { Record_ } from './state.ts';

test('the page id is a valid page id whatever the session id looks like', () => {
  assert.equal(planDocId('1e9f30bb-aaaa'), 'plan-1e9f30bb-aaaa');
  assert.match(planDocId('Weird_ID with spaces!!'), /^[a-z0-9][a-z0-9-]{0,63}$/);
  assert.ok(planDocId('x'.repeat(200)).length <= 64);
  assert.equal(planDocId('---'), 'plan-session');
});

test('the document carries every step, escaped, and a way back into the session', () => {
  const html = planDocHtml({
    sessionId: 'abc-123',
    title: 'Fix <b>it</b>',
    planOnly: true,
    at: '2026-10-10T12:00:00.000Z',
    steps: [
      { id: 's1', text: 'Read <script>alert(1)</script>', state: 'done' },
      { id: 's2', text: 'Write it', state: 'running', note: 'half way' },
      { id: 's3', text: 'Prove it', state: 'pending' },
    ],
  });
  assert.ok(!html.includes('<script>'), 'nothing a step says is markup');
  assert.ok(!html.includes('<b>it</b>'), 'nor the title');
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /half way/);
  assert.match(html, /1\/3 steps/);
  assert.match(html, /href="\/\?session=abc-123"/, 'it links back to the session, where the plan is accepted');
  assert.match(html, /accept the plan/i, 'a proposal says it waits for acceptance');
});

// ---------------------------------------------------------------- the report
//
// 2026-10-12, session 2916f4a2 ("Senka Copilot izveštaj"): the link at the top
// of the side panel opened the page of five plan steps, and the report the
// owner asked for was nowhere. The page now carries the finished turn's
// report above the plan; a plan with no finished turn is drawn as before.

const steps = [
  { id: 'map', text: 'Map it', state: 'done' as const },
  { id: 'report', text: 'Write the report', state: 'done' as const },
];

test('a finished turn puts its whole report on the page, above the plan, as Markdown and escaped', () => {
  const report = '# Coverage\n\n| Module | Senka |\n|---|---|\n| Storyboard | yes |\n\n- gap one <script>x</script>\n- gap two';
  const html = planDocHtml({ sessionId: 's', title: 'Senka Copilot izveštaj', planOnly: false, at: '2026-10-12T14:33:00.000Z', steps, report });
  assert.match(html, /<section class="report">/);
  assert.match(html, /<table dir="auto">/, 'the table the worker wrote is a table, its columns in the order its text reads (TODO -785)');
  assert.match(html, /Storyboard/);
  assert.ok(!html.includes('<script>'), 'a report is words, never markup');
  assert.ok(html.indexOf('class="report"') < html.indexOf('<ol>'), 'the report comes first, the steps follow');
  assert.match(html, /Write the report/, 'the plan is still there');
  assert.match(html, /<title>[^<]*— report<\/title>/);
});

test('a plan with no report is the plan page exactly as before', () => {
  const html = planDocHtml({ sessionId: 's', title: 'T', planOnly: false, at: '2026-10-12T14:33:00.000Z', steps });
  assert.ok(!html.includes('class="report"'));
  assert.match(html, /2\/2 steps/);
  assert.match(html, /<title>T — plan<\/title>/);
  // Blank is not a report.
  assert.equal(hasReport('  \n'), false);
  assert.ok(!planDocHtml({ sessionId: 's', title: 'T', planOnly: false, at: '2026-10-12T14:33:00.000Z', steps, report: ' ' }).includes('class="report"'));
});

test('a report with no plan behind it draws no empty step list', () => {
  const html = planDocHtml({ sessionId: 's', title: 'T', planOnly: false, at: '2026-10-12T14:33:00.000Z', steps: [], report: 'All of it.' });
  assert.match(html, /All of it\./);
  assert.ok(!html.includes('0/0 steps'));
  assert.ok(!html.includes('<ol>'));
});

const at = '2026-10-12T14:00:00.000Z';
const user = (by: string): Record_ => ({ t: 'user', at, text: 'x', by }) as Record_;
const plan = (text: string): Record_ => ({ t: 'plan', at, provider: 'claude', steps: [{ id: 'a', text, state: 'done' }] }) as Record_;
const outcome = (report: string, status = 'done'): Record_ => ({ t: 'outcome', at, provider: 'claude', status, report }) as Record_;

test('the page takes the latest plan and the report of the turn that wrote it', () => {
  const p = sessionDocParts([user('owner'), plan('step one'), outcome('the full report')]);
  assert.equal(p.steps?.[0]?.text, 'step one');
  assert.equal(p.report, 'the full report');
});

test('a new plan in a new turn shows alone until that turn reports, never under the old report', () => {
  const p = sessionDocParts([user('owner'), plan('old'), outcome('old report'), user('owner'), plan('new')]);
  assert.equal(p.steps?.[0]?.text, 'new');
  assert.equal(p.report, null);
});

test('a later turn without a plan brings its report onto the page of the earlier plan', () => {
  const p = sessionDocParts([user('owner'), plan('p'), outcome('first'), user('owner'), outcome('second, longer')]);
  assert.equal(p.report, 'second, longer');
});

test('turns Senka starts itself, and turns that did not finish, do not replace the report', () => {
  const p = sessionDocParts([
    user('owner'),
    plan('p'),
    outcome('the report'),
    user('auto-commit'),
    outcome('committed abc123'),
    user('supervisor'),
    outcome('fixed the nit'),
    user('owner'),
    outcome('half', 'failed'),
  ]);
  assert.equal(p.report, 'the report');
});

test('a session with no plan still yields its report; the daemon decides by length whether that earns a page', () => {
  const p = sessionDocParts([user('owner'), outcome('x'.repeat(REPORT_PAGE_MIN_CHARS))]);
  assert.equal(p.steps, null);
  assert.equal(p.report?.length, REPORT_PAGE_MIN_CHARS);
});

// ------------------------------------------------------------ the fingerprint
//
// Fix round 2, 2026-10-12: a page titled "Report — " carried the previous
// turn's report, because the daemon stopped between recording the revised
// report and rewriting the page -- and the title agreed with the records. The
// page now carries a fingerprint of what it was written from, and opening a
// session compares that with the records (daemon.ts refreshSessionDoc).

const docInput = { sessionId: 's', title: 'T', planOnly: false, steps, report: 'the report' };

test('the page carries the fingerprint of what it was written from, and the moment of writing is not part of it', () => {
  const a = planDocHtml({ ...docInput, at: '2026-10-12T14:33:00.000Z' });
  const b = planDocHtml({ ...docInput, at: '2026-10-13T09:00:00.000Z' });
  assert.equal(fingerprintOf(a), sessionDocFingerprint(docInput), 'the page says what it was made of');
  assert.equal(fingerprintOf(a), fingerprintOf(b), 'written later from the same records, it is the same page');
  assert.match(fingerprintOf(a) ?? '', /^[a-f0-9]{64}$/);
});

test('a different report, a different plan, a different title or mode is a different page', () => {
  const base = sessionDocFingerprint(docInput);
  assert.notEqual(sessionDocFingerprint({ ...docInput, report: 'the revised report' }), base, 'a revised report');
  assert.notEqual(sessionDocFingerprint({ ...docInput, steps: [steps[0]!] }), base, 'fewer steps');
  assert.notEqual(sessionDocFingerprint({ ...docInput, steps: [{ ...steps[0]!, state: 'running' }, steps[1]!] }), base, 'a step in another state');
  assert.notEqual(sessionDocFingerprint({ ...docInput, steps: [{ ...steps[0]!, note: 'found it' }, steps[1]!] }), base, 'a note on a step');
  assert.notEqual(sessionDocFingerprint({ ...docInput, title: 'Renamed' }), base, 'the title');
  assert.notEqual(sessionDocFingerprint({ ...docInput, planOnly: true }), base, 'plan mode');
  // Not drawn, so not part of it: step ids, the session id, a blank report.
  assert.equal(sessionDocFingerprint({ ...docInput, steps: steps.map((s) => ({ ...s, id: `x-${s.id}` })) }), base);
  assert.equal(sessionDocFingerprint({ ...docInput, sessionId: 'other' }), base);
  const { report: _blank, ...noReport } = docInput;
  assert.equal(sessionDocFingerprint({ ...docInput, report: '  ' }), sessionDocFingerprint(noReport));
});

test('a page from before pages carried a fingerprint has none, and is never mistaken for one that matches', () => {
  assert.equal(fingerprintOf('<html><head><title>Plan</title></head><body><ol><li>x</li></ol></body></html>'), null);
  assert.equal(fingerprintOf('<meta name="senka-doc" content="not-a-hash">'), null);
});

test('a supervisor turn that writes its own plan keeps the report the person asked for on the page', () => {
  // 2026-10-12, session 0476516b: fix round 2 (a supervisor turn) wrote its
  // own plan; the report was looked for only inside that turn, and the
  // owner's "Open plan" opened three bare steps with no report at all.
  const owner = '# Coverage report\n\nThe whole answer the owner asked for.';
  const p = sessionDocParts([
    user('owner'),
    plan('owner plan'),
    outcome(owner),
    user('supervisor'),
    plan('fix round plan'),
    outcome('fixed what the reviewer asked'),
  ]);
  assert.equal(p.report, owner, 'the person\'s report survives the supervisor\'s plan');
  assert.equal(p.steps?.[0]?.text, 'fix round plan', 'the plan drawn is the one the work follows now');
  // And a later person's plan still starts clean.
  const q = sessionDocParts([user('owner'), plan('a'), outcome(owner), user('supervisor'), plan('b'), outcome('x'), user('owner'), plan('c')]);
  assert.equal(q.report, null);
});

// ----------------------------------------------------- a proposal waiting
//
// Supervisor fix round, 2026-10-12: the page must carry the PROPOSAL while the
// session waits for the person, not only a finished turn's report. In plan
// mode the worker hands its proposal in as the turn's report (daemon.ts: "call
// done with what you propose to do") and the session then waits on "Accept
// plan" -- so that report is drawn, marked as a proposal, above its steps.

const mode = (planOnly: boolean): Record_ => ({ t: 'mode', at, planOnly }) as Record_;
const pending = (text: string): Record_ => ({ t: 'plan', at, provider: 'claude', steps: [{ id: 'a', text, state: 'pending' }] }) as Record_;

test('while a plan-mode session waits for the accept, the page carries the proposal text above its steps', () => {
  const proposalText = '## Predlog\n\nIzmeniti `plan-doc.ts` tako da stranica nosi predlog.\n\n- Rizik: stari linkovi';
  const records = [mode(true), user('owner'), pending('Change plan-doc.ts'), outcome(proposalText)];
  const p = sessionDocParts(records);
  assert.equal(p.report, proposalText, 'the proposal the worker handed in is on the page');
  assert.equal(p.proposal, true, 'and marked as a proposal: plan mode is still on');
  assert.equal(p.steps?.[0]?.state, 'pending');
  const html = planDocHtml({ sessionId: 's', title: 'T', planOnly: true, at, steps: p.steps ?? [], report: p.report ?? '', proposal: p.proposal });
  assert.match(html, /Proposal — waiting for you to accept it in Senka<\/div>\n<section class="report">/, 'it says it waits on the person, right above the text');
  assert.match(html, /stranica nosi predlog/);
  assert.ok(html.indexOf('class="report"') < html.indexOf('<ol>'), 'the proposal first, its steps under it');
  assert.match(html, /<title>T — proposal<\/title>/);
  assert.notEqual(sessionDocFingerprint({ sessionId: 's', title: 'T', planOnly: true, steps: [], report: 'x', proposal: true }), sessionDocFingerprint({ sessionId: 's', title: 'T', planOnly: true, steps: [], report: 'x' }));
});

test('before the plan-mode turn hands its proposal in, the page is its steps -- never the previous turn\'s report', () => {
  const p = sessionDocParts([user('owner'), plan('old'), outcome('old report'), mode(true), user('owner'), pending('proposed step')]);
  assert.equal(p.steps?.[0]?.text, 'proposed step', 'the proposed steps are there while the turn runs');
  assert.equal(p.report, null);
  assert.equal(p.proposal, false);
});

test('once the plan is accepted the same text is a report again, and a report from before plan mode is never called a proposal', () => {
  const accepted = sessionDocParts([mode(true), user('owner'), pending('s'), outcome('the proposal'), mode(false)]);
  assert.equal(accepted.report, 'the proposal');
  assert.equal(accepted.proposal, false, 'plan mode is off: nothing waits for the accept');
  const before = sessionDocParts([user('owner'), plan('p'), outcome('finished work'), mode(true)]);
  assert.equal(before.report, 'finished work');
  assert.equal(before.proposal, false, 'that turn ran before plan mode went on');
  const html = planDocHtml({ sessionId: 's', title: 'T', planOnly: true, at, steps, report: 'finished work' });
  assert.ok(!html.includes('class="sub proposal"'));
});

test('the report page carries the pictures, and the latest fix round under the person\'s own report', () => {
  const img = (n: string) => ({ url: `https://h:1/dl/${n}.png?s=1`, kind: 'image', title: n });
  const shown = (text: string, ...media: object[]): Record_ => ({ ...outcome(text), media }) as Record_;
  const p = sessionDocParts([user('owner'), shown('the report', img('a')), user('supervisor'), shown('fixed once', img('b')), user('supervisor'), shown('fixed twice', img('a')), user('auto-commit'), outcome('committed')]);
  assert.equal(p.report, 'the report');
  assert.equal(p.after, 'fixed twice');
  assert.deepEqual(p.media.map((m) => m.title), ['a', 'b']);
  const base = { sessionId: 's', title: 'T', planOnly: false, steps: [], report: 'the report' };
  const html = planDocHtml({ ...base, at, after: p.after ?? '', media: p.media, lang: 'sr' });
  assert.ok(html.includes('src="/dl/a.png?s=1"') && html.includes('After fixes') && html.includes('fixed twice'));
  assert.notEqual(sessionDocFingerprint({ ...base, media: p.media }), sessionDocFingerprint(base));
  assert.equal(sessionDocFingerprint({ ...base, media: [] }), sessionDocFingerprint(base), 'a page without pictures keeps its fingerprint');
  assert.deepEqual(sessionDocParts([user('owner'), shown('one', img('a')), user('owner'), outcome('two')]).media, [], 'a new report starts clean');
});

test('the action on the plan and the report page is readable on its accent, in light and in dark', () => {
  // WCAG contrast; 4.5:1 is the least for normal text. In dark the accent is near-white and the label stood white on it.
  const lum = (hex: string): number => {
    const h = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1);
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const at = '2026-12-25T12:00:00.000Z';
  const pages = {
    plan: planPageHtml({ sessionId: 's', title: 'T', plan: 'Do the work.', planOnly: false, at }),
    report: planDocHtml({ sessionId: 's', title: 'T', planOnly: false, at, steps: [], report: 'The work is done.' }),
  };
  for (const [kind, html] of Object.entries(pages)) {
    // Light is the base rule on the base accent; dark overrides both in its own block.
    const light = html.match(/^:root\{[^}]*--run:(#[0-9a-f]{6})[^}]*\}[\s\S]*^a\.open\{[^}]*background:var\(--run\);color:(#[0-9a-f]{3,6});/m);
    const dark = html.match(/^@media \(prefers-color-scheme:dark\)\{:root\{[^}]*--run:(#[0-9a-f]{6})[^}]*\}a\.open\{color:(#[0-9a-f]{3,6})!important\}\}/m);
    assert.ok(light && dark, `${kind} page: the action's colours are where this test reads them`);
    assert.ok(contrast(light[2]!, light[1]!) >= 4.5, `${kind} page, light: ${light[2]} on ${light[1]}`);
    assert.ok(contrast(dark[2]!, dark[1]!) >= 4.5, `${kind} page, dark: ${dark[2]} on ${dark[1]}`);
  }
});

test('the session page is the one page of visual work: its pictures on top, each once, then the report and the evidence under their own lines', () => {
  const at = '2026-12-26T12:00:00.000Z';
  const now = '/dl/2026-12-26/x/posle.png?s=1&v=2';
  const old = '/dl/2026-12-26/x/pre.png?s=1&v=1';
  const base = { sessionId: 's', title: 'T', planOnly: false, at, steps: [], lang: 'sr' as const, report: 'Gotovo je.', evidence: 'exit 0' };
  const html = planDocHtml({
    ...base,
    media: [{ url: `https://h:7777${now}`, kind: 'image' }, { url: 'https://h:7777/dl/2026-12-26/x/snimak.mp4?s=3', kind: 'video' }, { url: 'https://h:7777/dl/2026-12-26/x/glas.mp3?s=4', kind: 'audio' }],
    galleries: [{ items: [{ title: 'Meni', now: [now], before: [old], changed: ['Zaobljen'], open: [] }] }],
  });
  const at_ = (s: string): number => html.indexOf(s);
  assert.ok(at_('Pictures and media</h2>') < at_('posle.png') && at_('posle.png') < at_('pre.png') && at_('pre.png') < at_('snimak.mp4'));
  assert.ok(at_('snimak.mp4') < at_('Report</h2>') && at_('Report</h2>') < at_('Gotovo je.') && at_('Gotovo je.') < at_('Evidence</h2>') && at_('Evidence</h2>') < at_('exit 0'));
  assert.equal(html.match(/<img src="[^"]*posle\.png/g)?.length, 1, 'a gallery picture is not repeated among the loose ones');
  assert.match(html, /<audio src="\/dl\/[^"]*glas\.mp3/);
  assert.equal(html.match(/<a class="save" href="\/dl\/[^"]*download=1">Download<\/a>/g)?.length, 4, 'every file can be downloaded');
  assert.doesNotMatch(planDocHtml(base), /Pictures and media|Report<\/h2>/, 'no pictures, no empty section');
  assert.doesNotMatch(planDocHtml({ ...base, report: 'Gotovo je.\n\nDokazi su na stranici sesije.' }), /na stranici sesije/, 'the page does not point at itself');
  assert.notEqual(sessionDocFingerprint({ ...base, galleries: [] }), sessionDocFingerprint({ ...base, galleries: [{ items: [{ title: 'Meni', now: [now] }] }] }), 'a page written before its gallery is behind');
});
