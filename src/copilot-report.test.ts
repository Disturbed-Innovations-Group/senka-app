/**
 * Reports go to the app (two-way talk, part 4; copilot-report.ts): the body,
 * the one retry, and the daemon sending a session's done report -- and the
 * room's weekly summary -- through the bridge's poster.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { BridgeHttpError, type CopilotTurn } from './copilot-bridge.ts';
import { weeklyReportBody, reportSummary, sendReport, sessionReportBody } from './copilot-report.ts';
import { roomDigestDir } from './copilot-room.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { Store } from './state.ts';
import type { Profiles } from './profiles.ts';

const FIVE = [
  '1. **Šta se desilo:** pitala si za stanje.',
  '',
  '2. **Koji je problem:** izveštaj nije stizao u aplikaciju.',
  '',
  '3. **Zašto se desio:** nije postojala veza.',
  '',
  '4. **Šta sam promenila:** dodala sam slanje.',
  '',
  '5. **Šta sledi:** spajanje u development.',
].join('\n');

test('the report body: title/report/summary capped, summary = points 2 and 5, else the first paragraph; actorUserId/threadId only when given', () => {
  const b = sessionReportBody({ sessionId: 's1', title: 'x'.repeat(300), report: FIVE });
  assert.equal(b.action, 'report');
  assert.equal(b.kind, 'session');
  assert.equal(b.sessionKey, 's1');
  assert.equal(b.title.length, 200);
  assert.match(b.summary, /izveštaj nije stizao u aplikaciju/);
  assert.match(b.summary, /spajanje u development/);
  assert.doesNotMatch(b.summary, /pitala si/);
  assert.ok(!('actorUserId' in b) && !('threadId' in b));
  assert.equal(reportSummary('First paragraph here.\n\nSecond one.'), 'First paragraph here.');
  assert.equal(sessionReportBody({ sessionId: 's', title: 't', report: 'r'.repeat(70_000) }).report.length, 60_000);
  assert.equal(reportSummary('y'.repeat(5000)).length, 1000);
  const m = sessionReportBody({ sessionId: 's2', title: 't', report: 'r', actorUserId: 'u1', threadId: 'th1' });
  assert.equal(m.actorUserId, 'u1');
  assert.equal(m.threadId, 'th1');
  const d = weeklyReportBody('2026-10-12', 'The team did a lot.');
  assert.deepEqual([d.kind, d.sessionKey, d.title], ['daily', 'week:2026-10-12', 'Weekly summary 2026-10-12']);
});

test('sendReport: a 500 is logged with the key and the reason, retried ONCE after 5 s, never thrown', async () => {
  let posts = 0;
  const errors: string[] = [];
  const session: string[] = [];
  const slept: number[] = [];
  const ok = await sendReport(
    sessionReportBody({ sessionId: 's9', title: 't', report: 'r' }),
    {
      post: async () => {
        posts++;
        throw new BridgeHttpError('report: HTTP 500 boom', 500);
      },
      error: (l) => errors.push(l),
      sessionLog: async (_sid, l) => {
        session.push(l);
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
    },
    's9',
  );
  assert.equal(ok, false);
  assert.equal(posts, 2, 'one try and one retry, no loop');
  assert.deepEqual(slept, [5000]);
  assert.equal(errors.length, 2);
  assert.match(errors[0] ?? '', /session s9.*HTTP 500 boom.*retrying once/);
  assert.match(errors[1] ?? '', /not retried again/);
  assert.equal(session.length, 2, 'said in the session\'s own log too');

  // An { ok: true } the first time: one post, nothing logged.
  let n = 0;
  assert.equal(await sendReport(weeklyReportBody('2026-10-12', 's'), { post: async () => (n++, { ok: true, id: 'r1' }), error: (l) => errors.push(l) }), true);
  assert.equal(n, 1);
  assert.equal(errors.length, 2);
});

const WEEKLY = { action: 'digest', day: '2026-10-12', summary: 'Cette semaine, l’équipe a créé des vidéos.' };

/** A provider that ends every turn with `done` and the five-point report. */
function doneWith(report: string): Provider {
  return {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (last?.role === 'user' && last.content === 'save weekly report') {
        return { text: '', toolCalls: [{ id: 'weekly', name: 'room_review', input: WEEKLY }], stop: 'tools' };
      }
      if (last?.role === 'tool' && last.toolCallId !== 'weekly') return { text: '', toolCalls: [], stop: 'end' };
      return { text: '', toolCalls: [{ id: `d${messages.length}`, name: 'done', input: { report } }], stop: 'tools' };
    },
  };
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('the daemon sends the done report of ANY session to the app -- once per turn, with actorUserId and threadId for a member\'s Copilot session; a 500 is logged in the session, not thrown; the weekly report uses the app\'s legacy kind "daily"', async () => {
  const posted: Record<string, unknown>[] = [];
  let failReports = false;
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copilot-report-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [doneWith(FIVE)],
    system: 't',
    judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: { Authorization: 'Bearer x' }, label: 'test', names: { product: 'App', mcpServer: '' } },
    copilotPost: async (body: Record<string, unknown>) => {
      if (body['action'] !== 'report') return {};
      posted.push(body);
      if (failReports) throw new BridgeHttpError('report: HTTP 500 db down', 500);
      return { ok: true, id: `r${posted.length}` };
    },
    copilotReportSleep: async () => undefined,
  } as never);
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: Store }).store;
  const errSpy: string[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => {
    errSpy.push(a.map(String).join(' '));
  };
  try {
    // A development session: kind session, keyed by its id, no member, no thread.
    const sid = await store.create('dev work', stateRoot, [], false, false, false);
    await daemon.send(sid, 'do it', 'claude', 'owner');
    await until(() => posted.length >= 1);
    const dev = posted[0] ?? {};
    assert.equal(dev['kind'], 'session');
    assert.equal(dev['sessionKey'], sid);
    assert.equal(dev['report'], FIVE);
    assert.match(String(dev['summary']), /izveštaj nije stizao.*spajanje u development/s);
    assert.ok(!('actorUserId' in dev) && !('threadId' in dev), JSON.stringify(dev));

    // A Copilot turn run for a team member: their id and the chat thread ride along.
    const turn: CopilotTurn = { id: 't-r', threadId: 'th-r', generator: 'image', request: { userMessage: 'hi' }, history: [], actorUserId: 'member-1' };
    await (daemon as unknown as { copilotTurn: (t: CopilotTurn, m: () => string) => Promise<string> }).copilotTurn(turn, () => 'brief');
    await until(() => posted.length >= 2);
    const cop = posted[1] ?? {};
    assert.equal(cop['kind'], 'session');
    assert.equal(cop['actorUserId'], 'member-1');
    assert.equal(cop['threadId'], 'th-r');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(posted.length, 2, 'exactly one report per finished turn');

    // A 500: retried once, logged with the session id, stored in the session -- never thrown.
    failReports = true;
    await daemon.send(sid, 'again', 'claude', 'owner');
    await until(() => posted.length >= 4);
    await until(() => errSpy.filter((l) => l.includes('copilot report')).length >= 2);
    assert.ok(errSpy.some((l) => l.includes(`session ${sid}`) && l.includes('HTTP 500 db down')), errSpy.join('\n'));
    const notices = ((await store.load(sid))?.records ?? []).filter((r) => r.t === 'notice');
    assert.equal(notices.length, 2, 'both failed attempts are in the session\'s own log');
    failReports = false;

    // The room's weekly summary, once the team cloud accepted it. The wire kind remains daily for app compatibility.
    (daemon as unknown as { cloud: { saveDigest: () => Promise<string> } }).cloud.saveDigest = async () => 'dg-1';
    await (daemon as unknown as { profiles: Profiles }).profiles.setReplyLang('owner', 'fr');
    const review = (daemon as unknown as { roomReviewTool: (i: Record<string, unknown>) => Promise<{ ok: boolean }> }).roomReviewTool.bind(daemon);
    const report = WEEKLY;
    assert.equal((await review({ ...report, proposals: Array.from({ length: 21 }, () => ({ change: 'a' })) })).ok, false);
    assert.equal((await review({ ...report, summary: Array.from({ length: 21 }, (_, i) => `${i + 1}. Proposition`).join('\n') })).ok, false);
    assert.equal((await review({ ...report, summary: 'x'.repeat(8001) })).ok, false);
    assert.equal(posted.some((p) => p['kind'] === 'daily'), false, 'invalid reports are not sent');
    const digestDir = roomDigestDir(stateRoot, report.day);
    await mkdir(digestDir, { recursive: true });
    const digestSession = await store.create('weekly report', digestDir, [], false, false, false);
    await daemon.send(digestSession, 'save weekly report', 'claude', 'owner');
    await until(() => posted.some((p) => p['kind'] === 'daily'));
    const weekly = posted.find((p) => p['kind'] === 'daily') ?? {};
    assert.equal(weekly['sessionKey'], 'week:2026-10-12');
    assert.equal(weekly['title'], 'Weekly summary 2026-10-12', 'a label stays English whatever language she answers in');
    assert.equal(weekly['report'], report.summary);

    assert.equal(posted.filter((p) => p['kind'] === 'daily').length, 1);
    assert.equal(posted.some((p) => p['sessionKey'] === digestSession), false, 'no second app report from the same turn');
    await daemon.send(digestSession, 'reply from this session', 'claude', 'owner');
    await until(() => posted.some((p) => p['sessionKey'] === digestSession));
  } finally {
    console.error = origErr;
    await close();
  }
});
