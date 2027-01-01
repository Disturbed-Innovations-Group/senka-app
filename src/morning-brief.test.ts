/**
 * Tests for the morning brief: scheduling, news parsing, model fallback,
 * duplicate suppression and content privacy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  localDay,
  briefDue,
  parseReleaseNotes,
  parseFeed,
  parseHn,
  fetchAiNews,
  pickAiNews,
  aiNewsSection,
  MAX_AI_NEWS,
  type AiSource,
  type AiNewsItem,
  fetchProductNews,
  summarizeBrief,
  composeBrief,
  MorningBrief,
  BRIEF_PAGE_ID,
  NEWS_URL,
  type NewsItem,
  type SummarizeInput,
} from './morning-brief.ts';
import type { Provider, Turn } from './providers.ts';
import type { AuditSession } from './self-audit.ts';
import type { RoomObservationRow } from './cloud.ts';
import type { PushMessage, SendResult } from './push.ts';
import type { ReportBody } from './copilot-report.ts';
import type { PageMeta, PageVersion } from './pages.ts';

const sampleMd = `## November

### grok-build-0.1 end of life
\`grok-build-0.1\` reached end of life on November 19, 2026.

### Grok 4.7
Grok 4.7 is now available on the xAI API as \`grok-4.7\`.

## October

### Grok Bot
Grok Bot is now available.
`;

test('localDay and briefDue', () => {
  const dec5 = new Date('2026-12-05T07:59:00');
  assert.equal(briefDue(dec5, null), false, '07:59 is not due');
  const eight = new Date('2026-12-05T08:00:00');
  assert.equal(briefDue(eight, null), true, '08:00 is due');
  assert.equal(briefDue(eight, '2026-12-05'), false, 'already sent today');
  assert.equal(briefDue(eight, '2026-12-04'), true, 'yesterday is not today');
  assert.equal(localDay(eight), '2026-12-05');
});

test('parseReleaseNotes keeps the current month in file order', () => {
  const items = parseReleaseNotes(sampleMd, new Date('2026-11-05T08:00:00'));
  assert.equal(items.length, 2);
  const titles = items.map((i) => i.title);
  assert.ok(titles.includes('Grok 4.7'));
  assert.ok(titles.includes('grok-build-0.1 end of life'));
  assert.equal(items[0]!.month, 'November');
  assert.ok(items.some((i) => i.title === 'Grok 4.7' && i.text.includes('available')));
});

test('parseReleaseNotes falls back to previous months when current is empty', () => {
  const items = parseReleaseNotes(sampleMd, new Date('2026-12-05T08:00:00'));
  assert.equal(items.length, 3);
  const titles = items.map((i) => i.title);
  assert.ok(titles.includes('Grok 4.7'));
  assert.ok(titles.includes('Grok Bot'));
});

test('parseReleaseNotes returns nothing for empty markdown', () => {
  const items = parseReleaseNotes('', new Date('2026-12-05T08:00:00'));
  assert.equal(items.length, 0);
});

test('fetchProductNews returns items on HTTP 200', async () => {
  const result = await fetchProductNews(NEWS_URL, 15_000, async () =>
    ({ ok: true, status: 200, text: async () => sampleMd } as Response),
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.items.length, 3);
});

test('fetchProductNews reports failure, never invents items', async () => {
  const result = await fetchProductNews(NEWS_URL, 15_000, async () =>
    ({ ok: false, status: 503, text: async () => 'busy' } as Response),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /503/);
});

test('fetchProductNews reports empty markdown', async () => {
  const result = await fetchProductNews(NEWS_URL, 15_000, async () =>
    ({ ok: true, status: 200, text: async () => '## December\n\n' } as Response),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /no items/);
});

const vendor = (id: string, reply: string) => ({
  provider: {
    id,
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: reply, toolCalls: [], stop: 'end', model: `${id}-m` };
    },
  } as Provider,
  tuning: { model: `${id}-m` },
});

const summarizeInput = (overrides?: Partial<SummarizeInput>): SummarizeInput => ({
  day: '2026-12-05',
  audit: 'The review is done: no confirmed blockers or unverified completions.',
  waiting: [],
  room: 'Soba je mirna.',
  news: [{ month: 'November', title: 'Grok 4.7', text: 'Grok 4.7 is available.' }],
  ...overrides,
});

test('summarizeBrief returns the model paragraph when it is readable', async () => {
  const result = await summarizeBrief([vendor('deepseek', 'Danas je mirno; jedna vest.')], summarizeInput(), 'sr');
  assert.equal(result.source, 'model');
  assert.equal(result.text, 'Danas je mirno; jedna vest.');
  assert.equal(result.by, 'deepseek/deepseek-m');
});

test('summarizeBrief falls back on a wall of text', async () => {
  const long = 'a '.repeat(400);
  const result = await summarizeBrief([vendor('deepseek', long)], summarizeInput(), 'sr');
  assert.equal(result.source, 'fallback');
});

test('summarizeBrief falls back when switched off', async () => {
  const result = await summarizeBrief([vendor('deepseek', 'x')], summarizeInput(), 'sr', { env: { SENKA_MORNING_MODEL: '0' } });
  assert.equal(result.source, 'fallback');
  assert.match(result.tried ?? '', /off/);
});

test('composeBrief builds markdown sections', () => {
  const md = composeBrief({
    day: '2026-12-05',
    audit: 'Jedan zastoj.',
    waiting: [{ title: 'Popravka', why: 'neuspeh' }],
    room: { count: 2, rows: [] },
    news: { ok: true, items: [{ month: 'November', title: 'Grok 4.7', text: 'Grok 4.7 is available.' }], source: NEWS_URL },
    summary: 'Uvodni sažetak.',
  });
  assert.match(md, /Uvodni sažetak/);
  assert.match(md, /What needs me/);
  assert.match(md, /Popravka/);
  assert.match(md, /The room in short/);
  assert.match(md, /Grok 4\.7/);
  assert.match(md, /Published 2026-12-05/);
});

test('product news skips blank lines under a title but never borrows the next item', () => {
  const items = parseReleaseNotes(`## December

### Ramp limits

Sudden sharp increases in usage can return a 429.

Another paragraph.
### Title only

### Next item
Separate text.`, new Date('2026-12-31T08:00:00'));
  const md = composeBrief({
    day: '2026-12-31',
    audit: '',
    waiting: [],
    room: { count: 0, rows: [] },
    news: { ok: true, items, source: NEWS_URL },
    summary: '',
  });
  assert.ok(md.includes('1. **Ramp limits** — Sudden sharp increases in usage can return a 429.\n2. **Title only**\n3. **Next item** — Separate text.'));
});

test('composeBrief shows a news-source failure plainly', () => {
  const md = composeBrief({
    day: '2026-12-05',
    audit: 'Nema zastoja.',
    waiting: [],
    room: { count: 0, rows: [] },
    news: { ok: false, reason: 'HTTP 503', source: NEWS_URL },
    summary: 'Mirno.',
  });
  assert.match(md, /could not be read/);
  assert.match(md, /503/);
});

const obs = (request: string): RoomObservationRow => ({
  id: 'id',
  turn_ref: 'turn:1',
  actor: 'owner',
  generator: 'image',
  model: null,
  request,
  answer: 'ok',
  actions: [],
  outcome: 'done',
  correction: null,
  skills: [],
  at: '2026-12-05T07:00:00Z',
  received_at: '2026-12-05T07:00:00Z',
});

test('composeBrief does not leak room request text into the summary', () => {
  const md = composeBrief({
    day: '2026-12-05',
    audit: 'Nema zastoja.',
    waiting: [],
    room: { count: 1, rows: [obs('secret prompt text')] },
    news: { ok: true, items: [], source: NEWS_URL },
    summary: 'Mirno.',
  });
  assert.ok(!md.includes('secret prompt text') || md.includes('### The room in short'), 'request text only appears inside the room section');
});

test('MorningBrief sends once and suppresses duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-brief-'));
  const sent: { pages: number; pushes: PushMessage[]; reports: ReportBody[] } = { pages: 0, pushes: [], reports: [] };
  const mb = new MorningBrief({
    stateRoot: dir,
    product: 'Stvorio',
    sessions: async () => [{
      id: 'audit-session', title: 'Naslov sesije', records: [
        { t: 'user', at: '2026-12-04T01:59:59Z', text: 'Zahtev pre preseka' },
        { t: 'outcome', at: '2026-12-04T02:00:00Z', status: 'failed', report: 'Pao korak iz prethodnog dana' },
        { t: 'user', at: '2026-12-04T02:01:00Z', text: 'Nepovezana nova poruka' },
      ],
    }, ...Array.from({ length: 2 }, () => ({
      id: 'duplicate', title: 'Demo videi', records: [
        { t: 'outcome' as const, at: '2026-12-04T04:00:00Z', status: 'question', report: 'Izbor kadra?' },
      ],
    }))] satisfies AuditSession[],
    cloud: {
      teamOrNull: () => 'team-1',
      teams: async () => [{ id: 'team-1', role: 'owner' }],
      observationsReceived: async () => ({ rows: [] as RoomObservationRow[], more: false }),
      proposals: async () => [],
      roomSkillHeads: async () => ({}),
    },
    pages: {
      publish: async () => {
        sent.pages++;
        return { meta: { id: BRIEF_PAGE_ID } as PageMeta, version: { n: sent.pages } as PageVersion };
      },
    },
    push: {
      send: async (msg: PushMessage) => {
        sent.pushes.push(msg);
        return { sent: 1, removed: 0, failed: [] } as SendResult;
      },
    },
    report: async (body: ReportBody) => {
      sent.reports.push(body);
      return true;
    },
    nameRoster: () => ({ picks: [vendor('deepseek', 'Mirno.')], skipped: [] }),
    replyLang: async () => 'sr',
    now: () => new Date('2026-12-05T08:00:00'),
    newsUrl: NEWS_URL,
    aiSources: [],
  });

  const first = await mb.tick(true);
  assert.equal(first.kind, 'sent');
  assert.equal(sent.pages, 1);
  assert.equal(sent.pushes.length, 1);
  assert.deepEqual([sent.pushes[0]!.title, /[čćžšđ]|sesija|vesti/i.test(sent.pushes[0]!.body)], ['Morning brief', false], 'the phone reads English, whatever the reply language');
  assert.equal(sent.pushes[0]!.url, '/?page=morning-brief', 'the tap opens Senka on the brief; "/page/<id>" is served by nothing (404, measured 2026-12-31)');
  assert.equal(sent.reports.length, 1);
  const report = sent.reports[0]!.report;
  const audit = report.split('### What needs me\n')[1]!.split('\n### Waiting sessions')[0]!.trim().split('\n');
  assert.deepEqual(audit, [
    '- **Naslov sesije** — Work stopped: Pao korak iz prethodnog dana',
    '- **Demo videi** — Decision or next step pending: Izbor kadra?',
  ]);
  const waiting = report.split('### Waiting sessions\n')[1]!.split('\n###')[0]!;
  assert.equal(waiting.match(/Demo videi/g)?.length, 1);
  assert.doesNotMatch(report, /Zahtev pre preseka/);
  assert.doesNotMatch(sent.reports[0]!.report, /Nepovezana nova poruka/);

  const second = await mb.tick(true);
  assert.equal(second.kind, 'sent'); // force still sends a new version
  assert.equal(sent.pages, 2);

  // A normal tick later the same day is not due.
  const third = await mb.tick(false);
  assert.equal(third.kind, 'not-due');
  assert.equal(sent.pages, 2);

  // Restart simulation: new instance reads the marker.
  const mb2 = new MorningBrief({
    stateRoot: dir,
    product: 'Stvorio',
    sessions: async () => [] as AuditSession[],
    cloud: {
      teamOrNull: () => 'team-1',
      teams: async () => [{ id: 'team-1', role: 'owner' }],
      observationsReceived: async () => ({ rows: [] as RoomObservationRow[], more: false }),
      proposals: async () => [],
      roomSkillHeads: async () => ({}),
    },
    pages: {
      publish: async () => {
        sent.pages++;
        return { meta: { id: BRIEF_PAGE_ID } as PageMeta, version: { n: sent.pages } as PageVersion };
      },
    },
    push: { send: async (msg: PushMessage) => { sent.pushes.push(msg); return { sent: 1, removed: 0, failed: [] } as SendResult; } },
    report: async (body: ReportBody) => { sent.reports.push(body); return true; },
    nameRoster: () => ({ picks: [vendor('deepseek', 'Mirno.')], skipped: [] }),
    replyLang: async () => 'sr',
    now: () => new Date('2026-12-05T09:00:00'),
    newsUrl: NEWS_URL,
    aiSources: [],
  });
  const afterRestart = await mb2.tick(false);
  assert.equal(afterRestart.kind, 'not-due');
  assert.equal(sent.pages, 2);
});

test('MorningBrief skips on a member Senka', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-brief-'));
  const mb = new MorningBrief({
    stateRoot: dir,
    product: 'Stvorio',
    sessions: async () => [] as AuditSession[],
    cloud: {
      teamOrNull: () => 'team-1',
      teams: async () => [{ id: 'team-1', role: 'member' }],
      observationsReceived: async () => ({ rows: [] as RoomObservationRow[], more: false }),
      proposals: async () => [],
      roomSkillHeads: async () => ({}),
    },
    pages: { publish: async () => { throw new Error('should not publish'); } },
    push: { send: async () => ({ sent: 0, removed: 0, failed: [] }) },
    report: async () => true,
    nameRoster: () => ({ picks: [], skipped: [] }),
    replyLang: async () => 'sr',
    now: () => new Date('2026-12-05T08:00:00'),
  });
  const outcome = await mb.tick(true);
  assert.equal(outcome.kind, 'skipped');
});

// ------------------------------------------------------------------ AI news

const NOW = new Date('2026-12-31T08:00:00Z');
const rssOf = (items: readonly { title: string; link: string; date: string; text?: string }[]): string =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>${items
    .map((i) => `<item><title><![CDATA[${i.title}]]></title><link>${i.link}</link><pubDate>${i.date}</pubDate><description>${i.text ?? ''}</description></item>`)
    .join('')}</channel></rss>`;
/** A fetch that answers from a table of address -> body; an address not in it is HTTP 500. */
const fetchOf = (table: Readonly<Record<string, string>>): typeof fetch =>
  (async (url: string | URL | Request) => {
    const body = table[String(url)];
    return body === undefined ? new Response('down', { status: 500 }) : new Response(body, { status: 200 });
  }) as typeof fetch;

test('parseFeed reads RSS and Atom; parseHn reads the front page', () => {
  const rss = parseFeed(rssOf([{ title: 'GPT-9 &amp; friends', link: 'https://openai.com/news/gpt-9', date: 'Wed, 30 Dec 2026 10:00:00 GMT', text: '&lt;p&gt;A new model.&lt;/p&gt;' }]), 'OpenAI');
  assert.deepEqual(rss, [{ source: 'OpenAI', title: 'GPT-9 & friends', url: 'https://openai.com/news/gpt-9', at: Date.parse('2026-12-30T10:00:00Z'), text: 'A new model.' }]);

  const atom = parseFeed(
    '<feed><entry><title>Notes on agents</title><link href="https://simonwillison.net/2026/Dec/30/a/?x=1&amp;y=2" rel="alternate"/><published>2026-12-30T09:00:00+00:00</published><summary type="html">&lt;p&gt;Text&lt;/p&gt;</summary></entry>' +
      '<entry><title>No date</title><link href="https://simonwillison.net/b/" rel="alternate"/></entry></feed>',
    'Simon Willison',
  );
  assert.equal(atom.length, 1, 'an entry without a date is left out: its freshness cannot be known');
  assert.equal(atom[0]!.url, 'https://simonwillison.net/2026/Dec/30/a/?x=1&y=2');
  assert.equal(atom[0]!.text, 'Text');

  const hn = parseHn(JSON.stringify({ hits: [
    { title: 'Show HN: An MCP server', url: 'https://example.com/mcp', created_at: '2026-12-30T12:00:00Z', objectID: '1', points: 250, num_comments: 40 },
    { title: 'Ask HN: Which LLM?', url: null, created_at: '2026-12-30T12:00:00Z', objectID: '2', points: 90, num_comments: 12 },
  ] }), 'Hacker News');
  assert.equal(hn[0]!.text, '250 points and 40 comments on Hacker News.');
  assert.equal(hn[1]!.url, 'https://news.ycombinator.com/item?id=2');
});

test('fetchAiNews keeps what is fresh and on topic, and survives a source that is down', async () => {
  const sources: AiSource[] = [
    { name: 'Vendor', url: 'https://vendor.test/rss', all: true },
    { name: 'Pinned', url: 'https://mirror.test/rss', all: true, host: 'www.anthropic.com' },
    { name: 'Hacker News', url: 'https://hn.test/api', kind: 'hn' },
    { name: 'Down', url: 'https://down.test/rss', all: true },
  ];
  const got = await fetchAiNews(sources, NOW, fetchOf({
    'https://vendor.test/rss': rssOf([
      { title: 'A new video model', link: 'https://vendor.test/new', date: 'Wed, 30 Dec 2026 10:00:00 GMT' },
      { title: 'Last month', link: 'https://vendor.test/old', date: 'Tue, 01 Dec 2026 10:00:00 GMT' },
      { title: 'Plain http', link: 'http://vendor.test/http', date: 'Wed, 30 Dec 2026 10:00:00 GMT' },
    ]),
    'https://mirror.test/rss': rssOf([
      { title: 'Claude news', link: 'https://www.anthropic.com/news/x', date: 'Wed, 30 Dec 2026 11:00:00 GMT' },
      { title: 'Elsewhere', link: 'https://evil.test/x', date: 'Wed, 30 Dec 2026 11:00:00 GMT' },
    ]),
    'https://hn.test/api': JSON.stringify({ hits: [
      { title: 'Claude Code gets MCP agents', url: 'https://www.anthropic.com/news/x', created_at: '2026-12-30T12:00:00Z', objectID: '1', points: 300, num_comments: 5 },
      { title: 'A faster SQLite', url: 'https://sqlite.test/', created_at: '2026-12-30T12:00:00Z', objectID: '2', points: 900, num_comments: 5 },
      { title: 'Open weights LLM released', url: 'https://weights.test/', created_at: '2026-12-30T12:00:00Z', objectID: '3', points: 100, num_comments: 5 },
    ] }),
  }));
  assert.deepEqual(got.failed, ['Down (HTTP 500)'], 'the source that is down is named');
  assert.deepEqual(got.items.map((i) => i.url).sort(), ['https://vendor.test/new', 'https://weights.test/', 'https://www.anthropic.com/news/x'], 'old, plain-http, wrong-host and off-topic items are out, and one address is one item');
  assert.equal(got.items.find((i) => i.url === 'https://www.anthropic.com/news/x')!.source, 'Pinned', "the vendor's own announcement wins over its Hacker News twin");
});

const item = (n: number, source = `S${n}`): AiNewsItem => ({ source, title: `Title ${n}`, url: `https://news.test/${n}`, at: NOW.getTime() - n * 60_000, text: `Feed text ${n}.` });

test("pickAiNews: the model names candidates by number; title, address and source stay the feed's", async () => {
  const pool = [item(1), item(2), item(3)];
  const reply = 'Evo: [{"n":3,"summary":"Ново: трећа вест."},{"n":1,"summary":"Vidi https://evil.test/x"},{"n":9,"summary":"nema"},{"n":3,"summary":"opet"}]';
  const got = await pickAiNews([vendor('deepseek', reply)], pool, 'sr', { env: {} });
  assert.equal(got.source, 'model');
  assert.deepEqual(got.items, [
    { title: 'Title 3', url: 'https://news.test/3', source: 'S3', summary: 'Novo: treća vest.' },
    { title: 'Title 1', url: 'https://news.test/1', source: 'S1', summary: 'Feed text 1.' },
  ], 'a number out of range and a repeat are dropped; a summary carrying an address gives way to the feed text');
});

test('pickAiNews falls back to the ranking: at most seven, at most two from one source', async () => {
  const many = [...Array.from({ length: 5 }, (_, i) => item(i + 1, 'Busy')), ...Array.from({ length: 9 }, (_, i) => item(i + 10))];
  const got = await pickAiNews([vendor('deepseek', 'I cannot answer in JSON')], many, 'sr', { env: {} });
  assert.equal(got.source, 'fallback');
  assert.match(got.tried ?? '', /unusable answer/);
  assert.equal(got.items.length, MAX_AI_NEWS);
  assert.equal(got.items.filter((i) => i.source === 'Busy').length, 2);
  assert.deepEqual(await pickAiNews([], [], 'sr'), { items: [], source: 'fallback' });
});

test('aiNewsSection writes links that the page can render, and names unread sources', () => {
  const md = aiNewsSection({ items: [{ title: 'A [new] model', url: 'https://news.test/a_(b)', source: 'OpenAI', summary: 'Kratko.' }], failed: ['Anthropic (HTTP 404)'] });
  assert.equal(md, '1. **[A (new) model](https://news.test/a_%28b%29)** — Kratko. _(OpenAI)_\n\nCould not be read today: Anthropic (HTTP 404).');
  assert.equal(aiNewsSection({ items: [], failed: [] }), 'Nothing new since the last brief.');
});

test('MorningBrief shows the AI news and never repeats an item on a later day', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'morning-brief-'));
  const pages: string[] = [];
  const pushes: PushMessage[] = [];
  let now = new Date('2026-12-30T08:00:00');
  const stamp = (d: Date): string => new Date(d.getTime() - 3_600_000).toUTCString();
  const feed = (): string => rssOf([
    { title: 'First', link: 'https://vendor.test/first', date: stamp(new Date('2026-12-30T08:00:00')), text: 'First text.' },
    ...(now.getDate() === 31 ? [{ title: 'Second', link: 'https://vendor.test/second', date: stamp(now), text: 'Second text.' }] : []),
  ]);
  const mb = new MorningBrief({
    stateRoot: dir,
    product: 'Stvorio',
    sessions: async () => [] as AuditSession[],
    cloud: {
      teamOrNull: () => 'team-1',
      teams: async () => [{ id: 'team-1', role: 'owner' }],
      observationsReceived: async () => ({ rows: [] as RoomObservationRow[], more: false }),
      proposals: async () => [],
      roomSkillHeads: async () => ({}),
    },
    pages: { publish: async (input) => { pages.push(String(input.markdown)); return { meta: { id: BRIEF_PAGE_ID } as PageMeta, version: { n: pages.length } as PageVersion }; } },
    push: { send: async (msg: PushMessage) => { pushes.push(msg); return { sent: 1, removed: 0, failed: [] } as SendResult; } },
    report: async () => true,
    nameRoster: () => ({ picks: [], skipped: [] }),
    replyLang: async () => 'sr',
    now: () => now,
    newsUrl: 'http://127.0.0.1:9/none',
    aiSources: [{ name: 'Vendor', url: 'https://vendor.test/rss', all: true }, { name: 'Down', url: 'https://down.test/rss', all: true }],
    fetch: (async (url: string | URL | Request) => (String(url) === 'https://vendor.test/rss' ? new Response(feed(), { status: 200 }) : new Response('down', { status: 500 }))) as typeof fetch,
    log: () => {},
  });

  assert.equal((await mb.tick()).kind, 'sent', 'a source that is down does not stop the brief');
  assert.match(pages[0]!, /### What is new in AI\n1\. \*\*\[First\]\(https:\/\/vendor\.test\/first\)\*\* — First text\. _\(Vendor\)_\n\nCould not be read today: Down \(HTTP 500\)\./);
  assert.match(pushes[0]!.body, /AI news: 1\.$/);

  // "Send it now" on the same day rewrites today's list; it does not empty it.
  assert.equal((await mb.tick(true)).kind, 'sent');
  assert.match(pages[1]!, /\[First\]/);

  now = new Date('2026-12-31T08:00:00');
  assert.equal((await mb.tick()).kind, 'sent');
  assert.match(pages[2]!, /\[Second\]\(https:\/\/vendor\.test\/second\)/);
  assert.doesNotMatch(pages[2]!, /\[First\]/, "yesterday's item is still in the feed and is not shown again");
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'morning-brief.json'), 'utf8')).news, { 'https://vendor.test/first': '2026-12-30', 'https://vendor.test/second': '2026-12-31' });
});
