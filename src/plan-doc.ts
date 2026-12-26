/**
 * A session's plan as a document you can open: one static HTML page per
 * session, kept up to date as the plan changes.
 *
 * Why a page and not the side panel: the panel is a column beside the work,
 * and on a phone it is a thin band. A page opens everywhere, reads at its own
 * pace, and has a link that can ride in a push notification. It is published
 * through the ordinary page store, so it is served by the same route
 * (`/p/<id>?t=<token>`) with the same sandbox headers -- no second server and
 * no second kind of link.
 *
 * Accepting a plan is NOT done here: a page runs sandboxed with no access to
 * the owner's token, so it could only ask. The page links back into Senka
 * (`/?session=<id>`), where "Accept plan" is the same two actions the desktop
 * already has: leave plan mode, then send the go-ahead.
 */

import { createHash } from 'node:crypto';
import { GALLERY_SECTION_CSS, gallerySections, saveLink, type Gallery } from './page-gallery.ts';
import { BIDI_STYLE, markdownToHtml } from './pages.ts';
import type { Step } from './plan.ts';
import type { ReplyLang } from './reply-lang.ts';
import type { Record_ } from './state.ts';
import type { ContextCategory, TurnContextSnapshot } from './turn-context.ts';
import type { TurnTiming } from './turn-timing.ts';

/** The page id for a session's plan: lowercase letters, digits, dashes, at most 64. */
export function planDocId(sessionId: string): string {
  const safe = sessionId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `plan-${safe === '' ? 'session' : safe}`.slice(0, 64).replace(/-+$/, '');
}

/** Whether a page id is a plan document (the panel looks its link up by this). */
export function isPlanDocId(id: string): boolean {
  return id.startsWith('plan-');
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const MARK: Readonly<Record<Step['state'], string>> = { done: '✓', running: '▸', pending: '○', blocked: '○' };
const WORD: Readonly<Record<Step['state'], string>> = { done: 'done', running: 'in progress', pending: 'waiting', blocked: 'blocked' };

export interface DocMedia {
  readonly url: string;
  readonly kind: 'image' | 'video' | 'audio';
  readonly title?: string;
}

export interface PlanDocInput {
  readonly sessionId: string;
  readonly title: string;
  readonly steps: readonly Step[];
  /** Plan mode is on: the plan is a proposal nobody has accepted yet. */
  readonly planOnly: boolean;
  /** ISO time of this version. */
  readonly at: string;
  /**
   * The language the steps are written in -- the reply language of the
   * person the plan was written for (reply-lang.ts). The page's own words are
   * English for everyone; this only marks the document for the browser.
   */
  readonly lang?: ReplyLang;
  /**
   * The report the worker handed in when its turn ended (`done`), as Markdown.
   * This page is the one link at the top of the side panel, and the owner
   * reads it as THE document of the session (2026-10-12: "that place is for
   * pages with detailed reports, not only for the steps") -- so a finished
   * turn's report is drawn first, in full, and the steps follow it. Absent
   * while a turn runs and for a plan not finished yet: the page is then the
   * plan alone, exactly as before.
   */
  readonly report?: string;
  /**
   * The proof behind that report (`done`'s `evidence`): ids, files, commands.
   * The chat answer is the five points and says "the evidence is on the
   * session page" -- this is where it is, drawn under the report.
   */
  readonly evidence?: string;
  /** The report of the latest supervisor fix round after it: the person's report stays whole, this follows it. */
  readonly after?: string;
  /** The pictures and videos the reported work showed, fix rounds included. */
  readonly media?: readonly DocMedia[];
  /** The before/after galleries that work published (page-gallery.ts): drawn here too, so this is the ONE page of the work (owner, 2026-12-26). */
  readonly galleries?: readonly Gallery[];
  /**
   * The report is a plan-mode PROPOSAL the session waits on (sessionDocParts):
   * drawn under its own line, so the page says it waits for the person's
   * accept rather than reporting finished work.
   */
  readonly proposal?: boolean;
  /** The reported turn's context and applied rules (turn-context.ts), with every stored rule text by hash. */
  readonly turnContext?: TurnContextSnapshot;
  readonly ruleTexts?: ReadonlyMap<string, string>;
  /** Where the same turn's wall time went (turn-timing.ts), drawn as one line under the context. */
  readonly turnTiming?: TurnTiming;
}

const CATEGORY: Record<ContextCategory['id'], [string, string]> = {
  system: ['System instructions', 'Sistemska uputstva'],
  tools: ['Tools', 'Alati'],
  rules: ['Project and global rules', 'Projektna i globalna pravila'],
  history: ['Conversation history', 'Istorija razgovora'],
  files: ['Files and tool results', 'Učitani fajlovi i rezultati alata'],
};
const kb = (b: number): string => `${(b / 1024).toFixed(1)} KB`;

/** Sections (5) and (6) of docs/PLAN-kontekst-i-primenjena-pravila.md: measured bytes, estimated tokens said as such. */
const secs = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

/** The turn's wall time on one line. The model's share is what the tool calls left over, and is named so. */
function timingHtml(t: TurnTiming | undefined, sr: boolean): string {
  if (t === undefined) return `<div class="sub">${sr ? 'Vreme poteza: nije izmereno' : 'Turn time: not measured'}</div>`;
  const parts = [
    `${sr ? 'model (ostatak)' : 'model (remainder)'} ${secs(t.modelMs)}`,
    `${sr ? 'testovi' : 'tests'} ${secs(t.testsMs)}`,
    `proof ${secs(t.proofMs)}`,
    `${sr ? 'čekanje' : 'waiting'} ${secs(t.waitMs)}`,
    `${sr ? 'ostali alati' : 'other tools'} ${secs(t.toolsMs)}`,
  ];
  return `<div class="sub">${sr ? 'Vreme poteza' : 'Turn time'}: ${secs(t.wallMs)} (${parts.join(' · ')})</div>`;
}

function turnContextHtml(tc: TurnContextSnapshot, texts: ReadonlyMap<string, string>, sr: boolean, timing?: TurnTiming): string {
  const w = (en: string, s: string): string => (sr ? s : en);
  const rows = tc.categories
    .map((c) => `<tr><td>${esc(w(...CATEGORY[c.id]))}</td><td>${kb(c.bytes)} · ${c.chars.toLocaleString('en')} ${w('chars', 'znakova')}</td><td>${tc.totalBytes === 0 ? 0 : Math.round((c.bytes / tc.totalBytes) * 100)}%</td><td>~${c.estimatedTokens.toLocaleString('en')} (${w('estimate', 'procena')})</td><td>${esc(c.detail)}</td></tr>`)
    .join('\n');
  const usage = tc.measuredUsage
    ? `${w('Measured by the provider', 'Izmereno kod provajdera')}: ${tc.measuredUsage.inputTokens.toLocaleString('en')} ${w('input', 'ulaznih')}${tc.measuredUsage.cachedTokens ? ` (${tc.measuredUsage.cachedTokens.toLocaleString('en')} ${w('from cache', 'iz keša')})` : ''} / ${tc.measuredUsage.outputTokens.toLocaleString('en')} ${w('output tokens', 'izlaznih tokena')}`
    : w('Provider tokens: not measured', 'Tokeni provajdera: nije izmereno');
  const warn = tc.warnings.length > 0 ? `<div class="ctx-warn">${tc.warnings.map(esc).join('<br>')}</div>\n` : '';
  const rules = tc.rules
    .map((r) => {
      const text = r.text ?? texts.get(r.hash) ?? '';
      const status = r.kind === 'skipped' ? w('skipped', 'preskočeno') : w('loaded', 'učitano');
      const cache = r.cachedPrefix ? w('cache prefix', 'keš prefiks') : w('per turn', 'po potezu');
      return `<details class="rule"><summary><b>${esc(r.title)}</b> · ${esc(r.source)} · ${status} · ${cache} · ${kb(r.bytes)}${r.redactedCount > 0 ? ` · ${r.redactedCount} ${w('secret(s) hidden', 'tajni skriveno')}` : ''}${r.note ? ` · ${esc(r.note)}` : ''}</summary><pre><code>${esc(text)}</code></pre></details>`;
    })
    .join('\n');
  return `<h2 id="context">${w('Context window', 'Prostor u razgovoru')}</h2>
<div class="sub">${kb(tc.totalBytes)} · ~${tc.totalEstimatedTokens.toLocaleString('en')} ${w('tokens (estimate)', 'tokena (procena)')} · ${esc(usage)}</div>
${timingHtml(timing, sr)}
<table class="ctx"><tr><th>${w('Category', 'Kategorija')}</th><th>${w('Measured', 'Izmereno')}</th><th>%</th><th>${w('Tokens', 'Tokeni')}</th><th></th></tr>
${rows}
</table>
<h2>${w('Applied rules and instructions', 'Primenjena pravila i uputstva')}</h2>
${warn}${rules}
`;
}

/**
 * The page id for a session's PLAN page: the plan the person asked for, alone
 * (owner, 2026-10-16: "treba da ti stoji report i treba da stoji page sa
 * planom, i plan da bude samo plan u page-u"). A page of its own beside the
 * report page (planDocId), so the plan is never hidden under a report again.
 * Not "plan-": that prefix is the report page's (isPlanDocId).
 */
export function planPageId(sessionId: string): string {
  const safe = sessionId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `planpage-${safe === '' ? 'session' : safe}`.slice(0, 64).replace(/-+$/, '');
}

/** The page title of a session's plan page. */
export const PLAN_PAGE_TITLE_PREFIX = 'Plan — ';

/**
 * The plan as a separate thing the worker hands in (`done`'s `plan`), and the
 * one place it is joined to the answer for reading: the chat, the model's own
 * history and the reviewer all read report + plan from here, while the
 * records keep the two apart so the plan page can show the plan alone.
 */
export function withPlan(report: string, plan: string | undefined | null): string {
  if (!hasReport(plan ?? undefined)) return report;
  return report.trim() === '' ? plan! : `${report}\n\n${plan}`;
}

export interface PlanPageInput {
  readonly sessionId: string;
  readonly title: string;
  /** The plan, as Markdown. */
  readonly plan: string;
  /** Plan mode is on: the plan waits for the person's accept. */
  readonly planOnly: boolean;
  readonly lang?: ReplyLang;
  readonly at: string;
}

/** What the plan page is made of, apart from the moment it was written (see sessionDocFingerprint). */
export function planPageFingerprint(p: Omit<PlanPageInput, 'at'>): string {
  const body = JSON.stringify({ kind: 'plan-page', title: p.title, plan: p.plan, planOnly: p.planOnly, lang: p.lang ?? null });
  return createHash('sha256').update(body).digest('hex');
}

/** In dark the accent is near-white, so the action's label goes dark on it; !important because the base rule comes later in the sheet. */
const DARK_ACTION = 'a.open{color:#0d0d0d!important}';

/** The plan page: the plan and nothing else -- no report above it, no steps under it. */
export function planPageHtml(p: PlanPageInput): string {
  const stamp = esc(p.at.replace('T', ' ').slice(0, 16));
  const status = p.planOnly ? 'Proposal — waiting for you to accept it in Senka · ' : '';
  return `<!doctype html>
<html lang="${p.lang ?? 'en'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="senka-doc" content="${planPageFingerprint(p)}">
<title>${esc(p.title)} — plan</title>
<style>
:root{color-scheme:light dark;--bg:#fbfaf8;--ink:#1f1c17;--dim:#6e675c;--line:#dad5cc;--run:#2e2a23;--card:#f4f2ee}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--ink:#e3e3e3;--dim:#ababab;--line:rgb(255 255 255 / .14);--run:#d6d6d6;--card:#212121}${DARK_ACTION}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:720px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:1.35rem;margin:0 0 4px}
.sub{color:var(--dim);font-size:.9rem;margin-bottom:16px}
.plan{margin:8px 0 28px;overflow-wrap:anywhere}
.plan h1,.plan h2,.plan h3{line-height:1.25}.plan h1{font-size:1.25rem}.plan h2{font-size:1.12rem;margin-top:24px}.plan h3{font-size:1rem}
.plan code{background:var(--card);padding:1px 5px;border-radius:4px;font:14px ui-monospace,Consolas,monospace}
.plan pre{background:var(--card);padding:12px;border-radius:8px;overflow-x:auto}.plan pre code{padding:0}
.plan table{border-collapse:collapse;width:100%;display:block;overflow-x:auto}.plan th,.plan td{border:1px solid var(--line);padding:6px 10px;text-align:start}
.plan ol,.plan ul{padding-inline-start:1.6em}.plan li{margin:6px 0}
${BIDI_STYLE}
.plan blockquote{margin:0;padding:0 14px;border-left:3px solid var(--line);color:var(--dim)}
a.open{display:inline-block;margin-top:22px;padding:12px 18px;border-radius:10px;background:var(--run);color:#fff;text-decoration:none;font-weight:600}
</style></head><body><main>
<h1>${esc(p.title)}</h1>
<div class="sub">${esc(status)}${stamp} UTC</div>
<section class="plan">
${markdownToHtml(p.plan)}
</section>
<a class="open" href="/?session=${encodeURIComponent(p.sessionId)}" target="_blank" rel="noopener">${p.planOnly ? 'Open in Senka and accept the plan' : 'Open the session in Senka'}</a>
</main></body></html>`;
}

/** The page title of a session page that carries a report; the side panel labels its link by this prefix. */
export const REPORT_TITLE_PREFIX = 'Report — ';
/** The page title of a session page that holds only the plan. */
export const PLAN_TITLE_PREFIX = 'Plan — ';
/** The page title of a session page whose report is a proposal waiting for the person's accept. */
export const PROPOSAL_TITLE_PREFIX = 'Proposal — ';

/** Action-button markers (see actionButtons in web/app.js) are for the chat; the pages show only the words. */
export function noActionMarks(text: string): string {
  return text.replace(/[ \t]*<!-- senka:(?:action|form|table) \{[\s\S]*?\} -->/g, '');
}

/** Whether a report is worth a section of its own: anything but blank. */
export function hasReport(report: string | undefined): report is string {
  return report !== undefined && report.trim() !== '';
}

/**
 * A session with no plan gets a page only for a report this long: a short
 * chat answer is read in the conversation, and a page per "yes, done" would
 * bury the pages that are documents.
 */
export const REPORT_PAGE_MIN_CHARS = 800;

/** Turns Senka starts on its own: their `done` is a commit note or a fix, never the session's report. */
const SYSTEM_TURN_BY = new Set(['auto-commit', 'supervisor']);

/** The Senka pages among an answer's media, by id. */
const pageIds = (media: readonly { readonly url: string; readonly kind: string }[] | undefined): string[] =>
  (media ?? []).flatMap((m) => (m.kind === 'page' ? [/\/p\/([\w-]+)\/?(?:[?#]|$)/.exec(m.url)?.[1] ?? ''] : [])).filter((id) => id !== '');

const pictures = (media: readonly { readonly url: string; readonly kind: string; readonly title?: string }[] | undefined): DocMedia[] =>
  (media ?? []).flatMap((m) => (m.kind === 'image' || m.kind === 'video' || m.kind === 'audio' ? [{ url: m.url, kind: m.kind, ...(m.title !== undefined ? { title: m.title } : {}) }] : []));

/**
 * What the session page shows, read from the session's records: the latest
 * plan, and the report of the latest finished turn the person asked for.
 *
 * The report must come from the turn that wrote that plan or a later one: a
 * new plan in a new turn shows alone until that turn hands its own report in,
 * never under the previous turn's report. A turn Senka started itself
 * (auto-commit, a supervisor fix round) does not replace the report.
 */
export function sessionDocParts(records: readonly Record_[]): {
  steps: readonly Step[] | null;
  report: string | null;
  /** The evidence handed in with that report, or null. */
  evidence: string | null;
  /** The latest fix round's report after that one, or null. */
  after: string | null;
  /** What the reported work showed, fix rounds included. */
  media: readonly DocMedia[];
  /** The ids of the pages that work offered. */
  pages: readonly string[];
  /** The report is a plan-mode proposal still waiting for the person's accept. */
  proposal: boolean;
  /**
   * The latest plan the worker handed in (`done`'s `plan`), or null --
   * including a fix round's revised plan. Not tied to the report's turn: the plan stays
   * the session's plan until a new one is handed in, whatever reports follow.
   */
  plan: string | null;
  /** The reported turn's context and applied rules, or null for a turn recorded before they were. */
  turnContext: TurnContextSnapshot | null;
  /** The same turn's time split, or null when that outcome carries none. */
  turnTiming: TurnTiming | null;
} {
  const isPerson = (by: string | undefined): boolean => !SYSTEM_TURN_BY.has(by ?? '');
  // The plan drawn is the latest of ANY turn -- the plan the work follows now,
  // the same one the side panel shows. The report is anchored on the latest
  // plan written in a PERSON's turn: a plan a system turn writes (a supervisor
  // fix round) must not cut the person's report off the page. 2026-10-12,
  // session 0476516b: fix round 2 wrote its own three steps, the report was
  // then looked for only inside that supervisor turn, and the owner's
  // "Open plan" opened three bare steps.
  let steps: readonly Step[] | null = null;
  let anchor = 0;
  let turnStart = 0;
  let by: string | undefined;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.t === 'user') {
      turnStart = i;
      by = r.by;
    } else if (r.t === 'plan') {
      steps = r.steps;
      if (isPerson(by)) anchor = turnStart;
    }
  }
  // From the turn of that plan on: a new plan in a person's turn shows alone
  // until that turn reports, never under the previous turn's report; a turn
  // Senka started itself never replaces the report.
  //
  // A turn run in plan mode ends by handing in its PROPOSAL as the report
  // (daemon.ts: "call done with what you propose to do"), and the session
  // then waits for the person's "Accept plan". While plan mode is still on,
  // that report is marked a proposal, so the page says it waits on them.
  let report: string | null = null;
  let evidence: string | null = null;
  let turnContext: TurnContextSnapshot | null = null;
  let turnTiming: TurnTiming | null = null;
  let reportInPlanMode = false;
  let after: string | null = null;
  let media: readonly DocMedia[] = [];
  let pages: readonly string[] = [];
  let planOnly = false;
  let turnPlanOnly = false;
  let plan: string | null = null;
  by = undefined;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.t === 'mode' && typeof r.planOnly === 'boolean') planOnly = r.planOnly;
    else if (r.t === 'user') {
      by = r.by;
      turnPlanOnly = planOnly;
    } else if (r.t === 'outcome' && r.status === 'done' && by !== 'auto-commit' && hasReport(r.plan)) {
      // A supervisor fix round may hand in the revised plan: that is the
      // same task's plan, made better, so it does replace the page's.
      // An auto-commit never writes one.
      plan = noActionMarks(r.plan);
    }
    if (i >= anchor && r.t === 'outcome' && r.status === 'done' && isPerson(by) && hasReport(r.report)) {
      report = noActionMarks(r.report);
      // Always taken from the same record: a later report without evidence
      // must not stand over an earlier report's proof.
      evidence = hasReport(r.evidence) ? r.evidence : null;
      turnContext = r.turnContext ?? null;
      turnTiming = r.timing ?? null;
      reportInPlanMode = turnPlanOnly;
      after = null;
      media = pictures(r.media);
      pages = pageIds(r.media);
    } else if (report !== null && by === 'supervisor' && r.t === 'outcome' && r.status === 'done' && r.provider !== 'supervisor' && hasReport(r.report)) {
      after = noActionMarks(r.report);
      media = [...media, ...pictures(r.media).filter((m) => !media.some((x) => x.url === m.url))];
      pages = [...new Set([...pages, ...pageIds(r.media)])];
    }
  }
  return { steps, report, evidence, after, media, pages, proposal: report !== null && reportInPlanMode && planOnly, plan, turnContext, turnTiming };
}

/**
 * What the page is made of, apart from the moment it was written: the same
 * title, steps, mode, language and report give the same fingerprint. The page
 * carries it (`<meta name="senka-doc">`, see `fingerprintOf`), so whoever
 * opens the session later can tell whether the page still says what the
 * records say -- without a model turn and without rewriting it on every open.
 *
 * The title prefix is NOT that proof. Fix round 2, 2026-10-12: a turn's
 * revised report was recorded and the daemon stopped before the page was
 * rewritten; the page was titled "Report — " like the records asked, and
 * kept the old report under it. Step ids and the session id are left out:
 * neither is drawn.
 */
export function sessionDocFingerprint(p: Omit<PlanDocInput, 'at'>): string {
  const body = JSON.stringify({
    title: p.title,
    planOnly: p.planOnly,
    lang: p.lang ?? null,
    report: hasReport(p.report) ? p.report : null,
    // Only when present: a page written before evidence existed keeps its
    // fingerprint, so opening an old session does not rewrite its page.
    ...(hasReport(p.evidence) ? { evidence: p.evidence } : {}),
    // Same rule: a page written before turnContext existed keeps its fingerprint.
    ...(p.turnContext !== undefined ? { turnContext: p.turnContext } : {}),
    ...(p.turnTiming !== undefined ? { turnTiming: p.turnTiming } : {}),
    // Same rule for the fix round's report and the pictures.
    ...(hasReport(p.after) ? { after: p.after } : {}),
    ...(p.media !== undefined && p.media.length > 0 ? { media: p.media.map((m) => m.url) } : {}),
    ...(p.galleries !== undefined && p.galleries.length > 0 ? { galleries: p.galleries } : {}),
    proposal: hasReport(p.report) && p.proposal === true,
    steps: p.steps.map((s) => [s.text, s.state, s.note ?? null]),
  });
  return createHash('sha256').update(body).digest('hex');
}

/** The fingerprint a page carries, or null for a page written before pages carried one. */
export function fingerprintOf(html: string): string | null {
  const m = /<meta name="senka-doc" content="([a-f0-9]{64})">/.exec(html);
  return m === null ? null : m[1]!;
}

/** The whole document, self-contained (inline style, no script), light and dark. */
export function planDocHtml(p: PlanDocInput): string {
  const done = p.steps.filter((s) => s.state === 'done').length;
  const rows = p.steps
    .map(
      (s) =>
        `<li class="s ${s.state}"><span class="m" aria-hidden="true">${MARK[s.state]}</span><div><div class="t">${esc(s.text)}</div>` +
        `<div class="n">${WORD[s.state]}${s.note !== undefined && s.note !== '' ? ` — ${esc(s.note)}` : ''}</div></div></li>`,
    )
    .join('\n');
  const status = p.planOnly
    ? 'Proposal — waiting for you to accept it in Senka'
    : done === p.steps.length
      ? 'All done'
      : 'Work is following this plan';
  // Markdown is rendered by the page store's own renderer, which escapes
  // every character of the text: a report is words, never markup.
  // The chat's pointer to this very page is left out of it.
  const report = hasReport(p.report) ? markdownToHtml(p.report.replace(/^(?:Dokazi su na stranici sesije|The evidence is on the session page)\.[ \t]*$/gim, '')) : null;
  // The proof the chat answer points at ("Dokazi su na stranici sesije"),
  // named in the words that line uses, so the reader finds it at a glance.
  const evidence =
    report !== null && hasReport(p.evidence)
      ? `<h2 class="evidence">${p.lang === 'sr' ? 'Dokazi' : 'Evidence'}</h2>\n<section class="report evidence">\n${markdownToHtml(p.evidence)}\n</section>\n`
      : '';
  const after = report !== null && hasReport(p.after) ? `<h2 class="evidence">${p.lang === 'sr' ? 'Posle ispravki' : 'After fixes'}</h2>\n<section class="report">\n${markdownToHtml(p.after)}\n</section>\n` : '';
  // Senka's own saved files by path alone: the page then works on whatever address it is opened at.
  const path = (u: string): string => /^https?:\/\/[^/]+(\/dl\/.*)$/.exec(u)?.[1] ?? u;
  const src = (u: string): string => esc(path(u));
  const galleries = report === null ? [] : (p.galleries ?? []);
  // A picture the galleries already draw is not drawn twice.
  const inGallery = new Set(galleries.flatMap((g) => g.items.flatMap((it) => [...it.now, ...(it.before ?? [])].map(path))));
  const loose = report === null ? [] : (p.media ?? []).filter((m) => !inGallery.has(path(m.url)));
  const drawn = (m: DocMedia): string =>
    m.kind === 'video' ? `<video src="${src(m.url)}" controls preload="metadata"></video>`
      : m.kind === 'audio' ? `<audio src="${src(m.url)}" controls preload="metadata"></audio>`
        : `<img src="${src(m.url)}" alt="${esc(m.title ?? '')}" loading="lazy">`;
  const shots =
    loose.length > 0
      ? `<section class="shots">\n${loose.map((m) => `<figure>${drawn(m)}<figcaption>${esc(m.title ?? '')}${saveLink(path(m.url), p.lang === 'sr')}</figcaption></figure>`).join('\n')}\n</section>\n`
      : '';
  // What was made comes first, then the words about it, each part under its own named line (owner, 2026-12-26).
  const shown =
    galleries.length + loose.length === 0
      ? ''
      : `<h2 class="div">${p.lang === 'sr' ? 'Slike i mediji' : 'Pictures and media'}</h2>\n<div class="shown">${galleries.map((g) => gallerySections(g, path, p.lang === 'sr')).join('')}</div>\n${shots}<h2 class="div">${p.lang === 'sr' ? 'Izveštaj' : 'Report'}</h2>\n`;
  const context = report !== null && p.turnContext !== undefined ? turnContextHtml(p.turnContext, p.ruleTexts ?? new Map(), p.lang === 'sr', p.turnTiming) : '';
  const stamp = esc(p.at.replace('T', ' ').slice(0, 16));
  // A report with no plan behind it is the page alone: no "0/0 steps".
  const plan =
    report !== null && p.steps.length === 0
      ? `<div class="sub">${stamp} UTC</div>\n`
      : `<div class="sub">${esc(status)} · ${done}/${p.steps.length} steps · ${stamp} UTC</div>
<div class="bar"><i style="width:${p.steps.length === 0 ? 0 : Math.round((done / p.steps.length) * 100)}%"></i></div>
<ol>
${rows}
</ol>
`;
  const proposal = report !== null && p.proposal === true;
  const head =
    report === null
      ? ''
      : `${shown}${proposal ? '<div class="sub proposal">Proposal — waiting for you to accept it in Senka</div>\n' : ''}<section class="report">\n${report}\n</section>\n${after}${evidence}${context}${p.steps.length > 0 ? `<h2 class="steps">${p.lang === 'sr' ? 'Koraci rada' : 'Steps'}</h2>\n` : ''}`;
  // "Steps", not "Plan" (2026-10-16): the plan the person asked for has its
  // own page (planPageHtml); these are the worker's progress checklist.
  return `<!doctype html>
<html lang="${p.lang ?? 'en'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="senka-doc" content="${sessionDocFingerprint(p)}">
<title>${esc(p.title)} — ${report === null ? 'plan' : proposal ? 'proposal' : 'report'}</title>
<style>
:root{color-scheme:light dark;--bg:#fbfaf8;--ink:#1f1c17;--dim:#6e675c;--line:#dad5cc;--ok:#1a7f4b;--run:#2e2a23;--card:#f4f2ee}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--ink:#e3e3e3;--dim:#ababab;--line:rgb(255 255 255 / .14);--ok:#5fd08a;--run:#d6d6d6;--card:#212121}${DARK_ACTION}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:720px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:1.35rem;margin:0 0 4px}
.sub{color:var(--dim);font-size:.9rem;margin-bottom:16px}
.bar{height:6px;border-radius:3px;background:var(--line);overflow:hidden;margin:12px 0 18px}
.bar i{display:block;height:100%;background:var(--ok)}
ol{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.s{display:flex;gap:12px;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--card)}
.m{flex:none;width:1.4em;text-align:center;font-weight:700;color:var(--dim)}
.s.done .m{color:var(--ok)}.s.running .m{color:var(--run)}.s.running{border-color:var(--run)}
.t{font-weight:600}.n{color:var(--dim);font-size:.88rem;margin-top:2px;overflow-wrap:anywhere}
.report{margin:8px 0 28px;overflow-wrap:anywhere}
.report h1,.report h2,.report h3{line-height:1.25}.report h1{font-size:1.25rem}.report h2{font-size:1.12rem;margin-top:24px}.report h3{font-size:1rem}
.report code{background:var(--card);padding:1px 5px;border-radius:4px;font:14px ui-monospace,Consolas,monospace}
.report pre{background:var(--card);padding:12px;border-radius:8px;overflow-x:auto}.report pre code{padding:0}
.report table{border-collapse:collapse;width:100%;display:block;overflow-x:auto}.report th,.report td{border:1px solid var(--line);padding:6px 10px;text-align:start}
.report ol{list-style:decimal;display:block;padding-inline-start:1.6em}.report ol li{margin:6px 0}
${BIDI_STYLE},.t,.n{unicode-bidi:plaintext}
.report blockquote{margin:0;padding:0 14px;border-left:3px solid var(--line);color:var(--dim)}
h2.steps{font-size:1.05rem;margin:0 0 4px}
h2.div,h2.evidence{display:flex;align-items:center;gap:14px;margin:36px 0 16px;font-size:.95rem;font-weight:600;color:var(--dim)}h2.div::after,h2.evidence::after{content:"";flex:1;height:1px;background:var(--line)}
${GALLERY_SECTION_CSS}
main.wide{max-width:1040px}main.wide .report{max-width:720px}.shown section{margin:0 0 32px}.shown h2{font-size:1.12rem;margin:0 0 12px}figcaption,.notes h3{color:var(--dim)}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;margin:0 0 28px}.shots figure{margin:0;min-width:0}.shots :is(img,video,audio){display:block;width:100%;border-radius:8px}.shots figcaption{font-size:.85rem;color:var(--dim);overflow-wrap:anywhere}
table.ctx{border-collapse:collapse;width:100%;display:block;overflow-x:auto;margin-bottom:20px;font-size:.9rem}table.ctx th,table.ctx td{border:1px solid var(--line);padding:5px 8px;text-align:left}
details.rule{border:1px solid var(--line);border-radius:8px;margin:6px 0;padding:6px 10px;background:var(--card)}details.rule summary{cursor:pointer;overflow-wrap:anywhere;font-size:.9rem}
details.rule pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px ui-monospace,Consolas,monospace;max-height:480px;overflow:auto}
.ctx-warn{border:1px solid #c8932f;border-radius:8px;padding:8px 10px;margin:6px 0;font-size:.9rem}
a.open{display:inline-block;margin-top:22px;padding:12px 18px;border-radius:10px;background:var(--run);color:#fff;text-decoration:none;font-weight:600}
</style></head><body><main${galleries.length > 0 ? ' class="wide"' : ''}>
<h1>${esc(p.title)}</h1>
${head}${plan}<a class="open" href="/?session=${encodeURIComponent(p.sessionId)}" target="_blank" rel="noopener">${p.planOnly ? 'Open in Senka and accept the plan' : 'Open the session in Senka'}</a>
</main></body></html>`;
}
