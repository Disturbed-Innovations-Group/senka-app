/**
 * A plan asked for is answered WITH the plan (owner, 2026-10-16): "daj mi
 * plan... na kraju kažeš evo ti, ovo je plan, možeš ga pogledati i desno pored
 * reporta". Before, the answer was the five points about what went wrong, and
 * the plan sat on the session page under the report, where nobody found it.
 *
 * The plan is now its own thing, end to end:
 *   - the worker hands it to `done` as `plan`, apart from the report;
 *   - the outcome record keeps it apart (state.ts `plan`);
 *   - the chat draws it under the report, read from that one field;
 *   - the session gets a Plan page with the plan ALONE, beside the Report page;
 *   - a session with no plan gets no Plan page, and its Report page is as before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';
import { answerShapeInstruction, donePlan } from './agent-loop.ts';
import { planDocHtml, planPageFingerprint, planPageHtml, planPageId, sessionDocParts, withPlan } from './plan-doc.ts';
import { toMessages, type Record_, type SessionSnapshot } from './state.ts';
import { TOOLS } from './tools.ts';

const at = '2026-10-16T08:00:00.000Z';
const PLAN = [
  'Cilj: notifikacija na telefonu vodi pravo u sesiju.',
  '',
  '1. **Link u sesiju** -- svaka notifikacija nosi adresu sesije.',
  '2. **Vest kad je posao gotov** -- jedna notifikacija po završenom poslu.',
  '',
  'Pitanja za tebe:',
  '1. Srpski ili engleski naslovi?',
].join('\n');
const LEAD = 'Napravila sam plan za notifikacije na telefonu; evo ga, stoji i desno na stranici Plan.';

test('the instruction: a plan request is answered with the plan, in done\'s plan argument, not the five points', () => {
  const sr = answerShapeInstruction('sr');
  const part = sr.slice(sr.indexOf('When the person asked for a PLAN'));
  assert.ok(part.length > 0 && sr.includes('When the person asked for a PLAN'), 'a branch of its own for a plan');
  assert.match(part, /the answer IS the plan, not the five points/);
  assert.match(part, /`done`'s `plan` argument/);
  assert.match(part, /Plan page/);
  assert.match(part, /no "Šta se desilo:" \/ "Koji je problem:" points, no diagnosis/);
  assert.match(sr, /the one exception is a plan, below/, 'the five-point rule names its one exception');
});

test('the worker is told to update a proposal with form answers and wait for a request to implement it', () => {
  const instruction = answerShapeInstruction('sr');
  assert.match(instruction, /answers questions from a proposed plan.*update the proposal.*through `done`/);
  assert.match(instruction, /Start implementation only when the person asks you to carry out the plan/);
});

test('done takes an optional plan, and only a non-blank string becomes the outcome field', () => {
  const done = TOOLS.find((t) => t.name === 'done')!;
  const params = done.parameters as { properties: Record<string, unknown>; required: string[] };
  assert.ok('plan' in params.properties, 'done takes a plan');
  assert.deepEqual(params.required, ['report'], 'still only the report is required');
  assert.match(done.description, /`plan` is for when the person asked for a plan/);
  assert.deepEqual(donePlan({ report: 'x', plan: PLAN }), { plan: PLAN });
  assert.deepEqual(donePlan({ report: 'x', plan: '  ' }), {});
  assert.deepEqual(donePlan({ report: 'x' }), {});
  assert.deepEqual(donePlan({ report: 'x', plan: 7 }), {});
});

test('withPlan: the report, then the plan; a blank plan changes nothing', () => {
  assert.equal(withPlan(LEAD, PLAN), `${LEAD}\n\n${PLAN}`);
  assert.equal(withPlan(LEAD, undefined), LEAD);
  assert.equal(withPlan(LEAD, ' '), LEAD);
  assert.equal(withPlan('', PLAN), PLAN);
  // The chat's own copy of the rule says the same.
  return readFile(new URL('../web/app.js', import.meta.url), 'utf8').then((src) => {
    assert.match(src, /function withPlan\(report, plan\)/);
    assert.match(src, /failureView\(`\$\{e\.provider\}[^\n]*withPlan\(e\.report, e\.plan\)/, 'the live answer draws the plan under the report');
    assert.match(src, /failureView\(`\$\{r\.provider\}[^\n]*withPlan\(r\.report, r\.plan\)/, 'and so does a reopened session');
  });
});

test('the records keep the plan apart; the latest one wins, a later plain report does not erase it', () => {
  const parts = sessionDocParts([
    { t: 'user', at, text: 'plan', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: LEAD, plan: PLAN },
    { t: 'user', at, text: 'hvala', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: 'Nema na čemu.' },
  ] as Record_[]);
  assert.equal(parts.plan, PLAN, 'the plan stays the session\'s plan');
  assert.equal(parts.report, 'Nema na čemu.', 'and the report is the latest');
  assert.ok(!String(parts.report).includes('Link u sesiju'), 'the report holds no plan');

  const none = sessionDocParts([
    { t: 'user', at, text: 'x', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: 'samo odgovor' },
  ] as Record_[]);
  assert.equal(none.plan, null, 'a session that never handed in a plan has none');

  const commit = sessionDocParts([
    { t: 'user', at, text: 'x', by: 'auto-commit' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: 'c', plan: 'not a plan' },
  ] as Record_[]);
  assert.equal(commit.plan, null, 'an auto-commit never writes the plan');
});

test('the model\'s own history carries the plan with its answer', () => {
  const records = [
    { t: 'user', at, text: 'daj plan', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: LEAD, plan: PLAN },
  ] as Record_[];
  const msgs = toMessages({ id: 's', title: 'T', workDir: '.', scope: [], records } as unknown as SessionSnapshot);
  const last = msgs.at(-1)!;
  assert.equal(last.role, 'assistant');
  assert.ok(String(last.content).includes(LEAD) && String(last.content).includes('Link u sesiju'));
});

test('the Plan page is the plan alone: no report, no evidence, no steps', () => {
  const html = planPageHtml({ sessionId: 's1', title: 'Notifikacije', plan: PLAN, planOnly: false, lang: 'sr', at });
  assert.match(html, /Link u sesiju/);
  assert.match(html, /<section class="plan">/);
  assert.ok(!html.includes('class="report"') && !html.includes('class="evidence"') && !html.includes('<h2 class="steps">'));
  assert.ok(!html.includes(LEAD), 'the lead-in is the report\'s, not the plan\'s');
  assert.match(html, /<meta name="senka-doc" content="[a-f0-9]{64}">/);
  assert.ok(html.includes(planPageFingerprint({ sessionId: 's1', title: 'Notifikacije', plan: PLAN, planOnly: false, lang: 'sr' })));
  assert.match(planPageId('1aae8109-x'), /^planpage-1aae8109-x$/);
  assert.ok(!planPageId('1aae8109').startsWith('plan-'), 'never mistaken for the report page');
  // The report page's step list is called what it is.
  const report = planDocHtml({ sessionId: 's', title: 'T', planOnly: false, at, lang: 'sr', report: 'r', steps: [{ id: 'a', text: 'x', state: 'done' }] });
  assert.match(report, /<h2 class="steps">Koraci rada<\/h2>/);
});

// ------------------------------------------------- end to end, through the daemon

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

function scripted(id: string, turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) return { text: 'nothing further', toolCalls: [], stop: 'end' };
      return t;
    },
  };
}

interface PageRow {
  readonly id: string;
  readonly title: string;
  readonly share: string;
  readonly session?: string;
}

async function boot(providers: readonly Provider[]) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-planans-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close };
}

const post = async <T>(url: string, body: unknown): Promise<T> =>
  (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as T;
const get = async <T>(url: string): Promise<T> => (await fetch(url).then((r) => r.json())) as T;

async function outcomeOf(base: string, id: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const snap = await get<{ records: Record<string, unknown>[] }>(`${base}/api/session/${id}`);
    const out = snap.records.find((r) => r['t'] === 'outcome');
    if (out !== undefined) return out;
    assert.ok(Date.now() < deadline, 'the turn finished within the timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function pagesFor(base: string, want: (pages: PageRow[]) => boolean): Promise<PageRow[]> {
  const deadline = Date.now() + 5000;
  let pages: PageRow[] = [];
  while (Date.now() < deadline) {
    pages = (await get<{ pages: PageRow[] }>(`${base}/api/pages`)).pages;
    if (want(pages)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pages;
}

test('a plan asked for: the answer carries the plan, and the session has a Plan page beside the Report page', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-planans-work-'));
  const evidence = '- pročitano: src/push.ts, src/daemon.ts';
  const { base, close } = await boot([scripted('alpha', [call('done', { report: LEAD, plan: PLAN, evidence })])]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Notifikacije', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'napravi plan za notifikacije na telefonu' });
    const out = await outcomeOf(base, id);
    assert.equal(out['report'], LEAD, 'the report is the lead-in, as the worker wrote it');
    assert.equal(out['plan'], PLAN, 'the plan is recorded apart from it');

    const pages = await pagesFor(base, (ps) => ps.some((p) => p.id === planPageId(id)) && ps.some((p) => p.id.startsWith('plan-')));
    const planPage = pages.find((p) => p.id === planPageId(id));
    const reportPage = pages.find((p) => p.id.startsWith('plan-') && p.title.startsWith('Report — '));
    assert.ok(planPage !== undefined, 'the session has a Plan page');
    assert.ok(reportPage !== undefined, 'and a Report page, apart from it');
    assert.match(planPage.title, /^Plan — /);
    const planHtml = await (await fetch(`${base}${planPage.share}`)).text();
    assert.match(planHtml, /Link u sesiju/, 'the plan is on the Plan page');
    assert.ok(!planHtml.includes('stranici Plan') && !planHtml.includes('src/push.ts'), 'and nothing else: no report, no evidence');
    const reportHtml = await (await fetch(`${base}${reportPage.share}`)).text();
    assert.match(reportHtml, /stranici Plan/, 'the report is on the Report page');
    assert.match(reportHtml, /src\/push\.ts/, 'with its evidence');
    assert.ok(!reportHtml.includes('Link u sesiju'), 'and the plan is NOT hidden under it');
  } finally {
    await close();
  }
});

test('a session with no plan: no Plan page, and it opens as before', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-planans-work-'));
  const report = 'x'.repeat(900);
  const { base, close } = await boot([scripted('alpha', [call('done', { report })])]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Bez plana', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'objasni' });
    const out = await outcomeOf(base, id);
    assert.equal(out['plan'], undefined, 'no plan field on an answer without one');
    const pages = await pagesFor(base, (ps) => ps.some((p) => p.id.startsWith('plan-')));
    assert.ok(pages.some((p) => p.id.startsWith('plan-') && p.title.startsWith('Report — ')), 'the Report page is written as before');
    // Opening it again (the refresh on open) still writes no Plan page.
    const snap = await fetch(`${base}/api/session/${id}`);
    assert.equal(snap.status, 200, 'the session opens');
    await new Promise((r) => setTimeout(r, 300));
    const again = (await get<{ pages: PageRow[] }>(`${base}/api/pages`)).pages;
    assert.equal(again.find((p) => p.id === planPageId(id)), undefined, 'no Plan page for a session with no plan');
  } finally {
    await close();
  }
});
