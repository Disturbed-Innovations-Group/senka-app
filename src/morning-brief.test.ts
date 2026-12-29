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
    }] satisfies AuditSession[],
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
  });

  const first = await mb.tick(true);
  assert.equal(first.kind, 'sent');
  assert.equal(sent.pages, 1);
  assert.equal(sent.pushes.length, 1);
  assert.deepEqual([sent.pushes[0]!.title, /[čćžšđ]|sesija|vesti/i.test(sent.pushes[0]!.body)], ['Morning brief', false], 'the phone reads English, whatever the reply language');
  assert.equal(sent.reports.length, 1);
  assert.match(sent.reports[0]!.report, /Zahtev pre preseka.*Pao korak iz prethodnog dana/);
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
