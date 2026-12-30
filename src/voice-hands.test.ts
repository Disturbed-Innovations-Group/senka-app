/**
 * The voice's eyes and hands (owner, 2026-10-22: "orkestrator iznad svih
 * sesija -- da vidi sesije, pročita izveštaje i da ima ruke").
 *
 * The voice sees and drives Senka's sessions through Senka's OWN MCP server
 * (src/mcp-server.ts, POST /mcp) -- the same tools any client gets -- so it
 * carries no orchestration of its own. What a test can hold:
 *
 *   - web/voice-flow.js planAction: which call an approved proposal becomes
 *     (the open conversation through the composer, another session through
 *     senka_send, a new one through senka_start, a stop through senka_stop),
 *     and the gate that refuses a stop until the owner says so;
 *   - the words the voice gets back (listText, statusText): titles said, ids
 *     carried, nothing it cannot read aloud;
 *   - the chain list -> read -> act -> verify through the real daemon, as
 *     the panel makes it (/mcp with the panel's own Origin), with the change
 *     read back from the session's own log rather than the tool's answer.
 *
 * What it cannot hold is Gemini choosing the tools: that is proven by talking.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Daemon } from './daemon.ts';
import { TOOLS as MCP_TOOLS } from './mcp-server.ts';
import { LIVE_TOOLS, VOICE_MCP_TOOLS } from './live-voice.ts';
import type { Provider, Turn } from './providers.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
// Dynamic, for the reason vad.test.ts gives: web/*.js is outside tsc's graph.
const flow = await import(pathToFileURL(join(WEB, 'voice-flow.js')).href);
const SERVED = new Set(MCP_TOOLS.map((t) => t.name));

/** mcp-server.test.ts's reason: the turn's prep is real work, slow under load; a passing run returns at once. */
const TURN_WAIT_SEC = 110;

/** Finishes every turn at once with a fixed report. */
function answering(says: string): Provider {
  return {
    id: 'stub',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: says } }], stop: 'tools' };
    },
  };
}

test('an approved proposal is the composer for the open conversation and ONE of Senka\'s own MCP tools for anything else', () => {
  const { planAction } = flow;
  assert.deepEqual(planAction({ kind: 'task', task: 'pomeri sto', session: 'current' }, 'abc'), { via: 'composer', task: 'pomeri sto' });
  assert.deepEqual(planAction({ kind: 'task', task: 'pomeri sto' }, null), { via: 'composer', task: 'pomeri sto' }, 'no target is the open conversation');
  assert.deepEqual(planAction({ kind: 'task', task: 'pomeri sto', session: 'abc' }, 'abc'), { via: 'composer', task: 'pomeri sto' }, 'the open session named by id is still the composer');
  assert.deepEqual(planAction({ kind: 'task', task: 'pomeri sto', session: 'xyz' }, 'abc'), {
    via: 'mcp',
    name: 'senka_send',
    args: { session: 'xyz', text: 'pomeri sto' },
  });
  assert.deepEqual(planAction({ kind: 'task', task: 'nova stvar', session: 'new', repo: 'C:\\r' }, 'abc'), {
    via: 'mcp',
    name: 'senka_start',
    args: { prompt: 'nova stvar', repo: 'C:\\r' },
  });
  assert.deepEqual(planAction({ kind: 'task', task: 'nova stvar', session: 'new' }, 'abc'), { via: 'mcp', name: 'senka_start', args: { prompt: 'nova stvar' } });
  assert.deepEqual(planAction({ kind: 'stop', session: 'xyz' }, 'abc'), { via: 'mcp', name: 'senka_stop', args: { session: 'xyz' } });
  // Every name the voice reaches for is served by Senka's MCP server: the
  // voice cannot drift into a tool of its own.
  for (const p of [{ kind: 'task', task: 't', session: 'xyz' }, { kind: 'task', task: 't', session: 'new' }, { kind: 'stop', session: 'xyz' }]) {
    const a = planAction(p, null);
    assert.ok((VOICE_MCP_TOOLS as readonly string[]).includes(a.name) && SERVED.has(a.name), a.name);
  }
  const eyes = LIVE_TOOLS[0].functionDeclarations.map((d) => d.name).filter((n) => n.startsWith('senka_'));
  assert.deepEqual(eyes, ['senka_list_sessions', 'senka_status']);
  for (const n of eyes) assert.ok(SERVED.has(n), `${n} is not an MCP tool`);
});

test('a stop is confirmed by stopping verbs -- and only a stop; the gate refuses it until then', () => {
  const { isGoWord, isStopWord, gateSend } = flow;
  for (const t of ['zaustavi', 'da, zaustavi je', 'Ugasi.', 'prekini to', 'uradi', 'ok, kreni']) assert.equal(isGoWord(t, 'stop'), true, t);
  // "zaustavi" over a pending TASK is not the order to send it.
  for (const t of ['zaustavi', 'ugasi je', 'da, prekini']) assert.equal(isGoWord(t, 'task'), false, t);
  // A request, or a stop word, is never the order -- stop words are checked first in voice.js.
  for (const t of ['zaustavi sesiju Topaz', 'ne zaustavljaj', 'čekaj, zaustavi']) assert.equal(isGoWord(t, 'stop'), false, t);
  assert.equal(isStopWord('čekaj, zaustavi'), true);
  // English says "stop" to confirm a stop (TODO -941); alone, or refused, it still takes the order back.
  for (const t of ['stop it', 'Yes, stop it.', 'end it', 'ok, stop it now']) {
    assert.equal(isGoWord(t, 'stop'), true, t);
    assert.equal(isStopWord(t, 'stop'), false, t);
    assert.equal(isGoWord(t, 'task'), false, t);
  }
  for (const t of ['stop it', 'Yes, stop it.']) assert.equal(isStopWord(t), true, `${t}: over a task it still cancels`);
  for (const t of ['stop', "don't stop it", 'wait, stop it']) {
    assert.equal(isGoWord(t, 'stop'), false, t);
    assert.equal(isStopWord(t, 'stop'), true, t);
  }
  const early = gateSend({ pending: { kind: 'stop', session: 'xyz' }, approved: false });
  assert.equal(early.ok, false);
  assert.match(early.why, /has not said to stop it/);
  assert.deepEqual(gateSend({ pending: { kind: 'stop', session: 'xyz' }, approved: true }), { ok: true, why: '' });
});

test('the words the voice gets: titles said, ids carried, markdown gone', () => {
  const { listText, statusText } = flow;
  const rows = [
    { id: 'a1', title: 'Topaz\n  refund', state: 'running', workDir: 'C:\\Users\\x\\senka-wt\\live' },
    { id: 'b2', title: 'Druga', state: 'done', workDir: '/home/u/stvorio' },
  ];
  const list = listText(rows, 'b2');
  assert.match(list, /^2 sessions, newest first:\n/);
  assert.match(list, /- "Topaz refund": running, folder live, id a1/);
  assert.match(list, /- "Druga" \(open on screen\): done, folder stvorio, id b2/);
  assert.equal(listText([]), 'There are no sessions.');

  const done = statusText({ session: 'a1', title: 'Topaz refund', state: 'done', log: ['x'], finalAnswer: '# Naslov\n\n**Gotovo**: `kod` popravljen.' });
  assert.match(done, /^The session "Topaz refund" is done\. Its last report: Naslov\s+Gotovo: kod popravljen\.$/);
  assert.doesNotMatch(done, /[#*`]/, 'nothing the voice would stumble on');
  assert.doesNotMatch(done, /last steps/, 'steps are for a running session');
  const running = statusText({ session: 'a1', title: 'T', state: 'running', log: ['1', '2', '3', '4'] }, true);
  assert.equal(running, 'The session "T" (open on screen) is running. Its last steps: 2 | 3 | 4');
  assert.match(statusText({ title: 'T', state: 'needs-input', question: 'Da nastavim?' }), /is needs-input\. It asks the owner: Da nastavim\?/);
  assert.match(
    statusText({ title: 'T', state: 'needs-approval', pendingApproval: { summary: 'delete rows', where: 'panel' } }),
    /It waits for the owner's approval in the panel: delete rows/,
  );
  assert.match(statusText({ title: 'T', state: 'failed', failure: 'boom' }), /It failed: boom/);
  assert.match(statusText({ session: 'zz', state: 'idle' }), /^The session "zz" is idle\.$/, 'no title falls back to the id');
});

test('the panel wires the hands as described: /mcp tools/call, the gate before the act, and the report of another session told to the voice', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const live = await readFile(join(WEB, 'voice-live.js'), 'utf8');
  // One door for everything but the open conversation: Senka's own MCP server.
  assert.match(voice, /fetch\('\/mcp', \{[\s\S]{0,400}?method: 'tools\/call', params: \{ name, arguments: args \}/);
  // The approval gate must precede both the durable task and the stop.
  assert.match(voice, /if \(!gate\.ok\) return gate\.why;\s*clearPending\(\);\s*if \(proposal\.kind === 'task'\) \{\s*if \(proposal\.choices\) proposal\.task = proposal\.selected;\s*return sendFromVoice\(proposal\);\s*\}\s*const action = planAction\(proposal, sourceSession\);/);
  // A session the voice names must have been listed; a stop needs one seen running.
  assert.match(voice, /session !== 'current' && session !== 'new' && !sessionsSeen\.has\(session\)/);
  assert.match(voice, /if \(seen\.state !== 'running'\) return `failed:/);
  // A turn the voice sent elsewhere is reported when it ends, even one that ends between two polls.
  assert.match(voice, /jobRequest\(\{ op: 'submit', key, source: sourceSession/);
  assert.match(voice, /awaiting\.has\(r\.id\) \|\| sessionsSeen\.get\(r\.id\)\?\.state === 'running'/);
  assert.match(voice, /\[SENKA\] Another session's turn ended\./);
  // voice-live.js only forwards: every tool but the two gated ones reaches voice.js through one hook.
  assert.match(live, /result = await hooks\.tool\(fc\.name, fc\.args \?\? \{\}, grant\.hands\);/);
});

test('list -> read -> act -> verify: the voice drives a real session through /mcp as the panel does, and the change is in the session\'s own log', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-vh-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-vhw-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [answering('Gotovo: popravljeno.')], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  type Result = { isError: boolean; structuredContent?: Record<string, any>; content: { text: string }[] };
  // As voice.js's mcpCall: tools/call over /mcp, with the panel's own Origin.
  let seq = 0;
  const call = async (name: string, args: Record<string, unknown>, origin = base) => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = (await r.json()) as Record<string, any>;
    return { status: r.status, result: body['result'] as Result | undefined };
  };
  const ok = (r: { result: Result | undefined }): Record<string, any> => {
    assert.ok(r.result, 'a tool result');
    assert.equal(r.result.isError, false, r.result.content[0]?.text);
    return r.result.structuredContent ?? {};
  };
  try {
    // A sandboxed page (Origin: null) cannot borrow the voice's hands.
    assert.equal((await call('senka_list_sessions', {}, 'null')).status, 403);

    // act (new session): exactly the call planAction answers for a "new" proposal.
    const start = flow.planAction({ kind: 'task', task: 'prvi zadatak', session: 'new', repo: work }, null);
    assert.equal(start.name, 'senka_start');
    const id = ok(await call(start.name, start.args))['session'] as string;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(ok(await call('senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC }))['state'], 'done');

    // list
    const rows = ok(await call('senka_list_sessions', { limit: 12 }))['sessions'] as { id: string; title: string; state: string }[];
    const mine = rows.find((r) => r.id === id);
    assert.ok(mine, 'the new session is listed');
    assert.equal(mine.state, 'done');
    const list = flow.listText(rows, null);
    assert.ok(list.includes(`"${mine.title}"`) && list.includes(`id ${id}`), list);

    // read
    const status = ok(await call('senka_status', { session: id, lines: 5 }));
    assert.equal(status['finalAnswer'], 'Gotovo: popravljeno.');
    assert.match(flow.statusText(status), /is done\. Its last report: Gotovo: popravljeno\./);

    // act (another session than the one open on screen): senka_send
    const act = flow.planAction({ kind: 'task', task: 'drugi zadatak', session: id }, 'some-other-open-session');
    assert.equal(act.name, 'senka_send');
    ok(await call(act.name, act.args));
    assert.equal(ok(await call('senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC }))['state'], 'done');

    // verify: in the session's own log, not in the tool's answer
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: { t: string; text?: string }[] };
    assert.deepEqual(snap.records.filter((r) => r.t === 'user').map((r) => r.text), ['prvi zadatak', 'drugi zadatak']);
    const lastUser = snap.records.map((r) => r.t).lastIndexOf('user');
    assert.ok(snap.records.slice(lastUser).some((r) => r.t === 'outcome'), 'the sent task got its own outcome');

    // stop: refused by the gate until the owner says so; carried out, it is one call to senka_stop
    assert.equal(flow.gateSend({ pending: { kind: 'stop', session: id }, approved: false }).ok, false);
    const stop = flow.planAction({ kind: 'stop', session: id }, null);
    assert.equal(stop.name, 'senka_stop');
    assert.equal(ok(await call(stop.name, stop.args))['wasRunning'], false, 'nothing was running by then');
  } finally {
    await close();
  }
});
