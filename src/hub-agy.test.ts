/**
 * Gemini on the hub (hub.ts startRun agy, cli-provider.ts hubAgyStep).
 *
 * A computer with a hub and no Gemini of its own (no agy, or one not signed in)
 * runs its Gemini steps there, as Codex does: the hub runs agy in ITS profile,
 * with Senka's gate, and only the answer, the recorded calls and the gate log
 * come back. The member sends nothing but their own token. A stand-in agy
 * (test-fixtures/fake-cli.mjs) is started BY THE HUB and logs what it got.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashToken } from './auth.ts';
import { addPerson, startHub } from './hub.ts';
import { HUB_MEDIA_MARK, readSpec } from './hub-protocol.ts';
import { decideRun, type HubPolicy } from './hub-access.ts';
import { AvailabilityService } from './availability-service.ts';
import { agyRunsOnHub, cliProvider } from './cli-provider.ts';
import { KNOWN_PROVIDERS, availability } from './providers.ts';
import { liveText } from './cli-live.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-cli.mjs');
const GEMINI = KNOWN_PROVIDERS.find((p) => p.id === 'gemini')!;
const CONV = '7b1c2d3e-aaaa-4bbb-8ccc-123456789abc';

function agyStream(steps: object[], response: string): string {
  const lines: object[] = [{ event: 'init', conversation_id: CONV, init: { model: GEMINI.model, tools: ['call_mcp_tool', 'view_file'], permission_mode: 'request-review' } }];
  for (const [i, s] of steps.entries()) lines.push({ event: 'step_update', step_update: { step_index: i + 2, ...s } });
  lines.push({ event: 'result', result: { status: 'SUCCESS', response, usage: { input_tokens: 10, output_tokens: 3 } } });
  return lines.map((l) => JSON.stringify(l)).join('\n');
}
const senkaStep = { step_type: 'tool', state: 'DONE', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'senka', ToolName: 'read' } } };

interface FakeCall { argv: string[]; stdin: string; keysSeen: string[]; agy: { home: string | null; tools: { name: string }[] | null } }

/** A hub with a stand-in agy and a Gemini key in ITS environment that must never reach agy; the computer has neither. */
async function withHub(replies: object[], fn: (base: string, dir: string) => Promise<void>): Promise<FakeCall[]> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-agy-'));
  const log = join(dir, 'calls.jsonl');
  const rep = join(dir, 'replies.json');
  writeFileSync(log, '');
  writeFileSync(rep, JSON.stringify(replies));
  const config = join(dir, 'hub.json');
  addPerson(config, 'clan', hashToken('tok-member'), false);
  const lines: string[] = [];
  const hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    configFile: config,
    env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_CLI_LOG: log, FAKE_CLI_REPLIES: rep, SENKA_AGY_HOME: join(dir, 'hub-agy-home'), GEMINI_API_KEY: 'hub-only-not-for-agy' },
    log: (l) => lines.push(l),
  });
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN', 'SENKA_FAKE_CLI_JS', 'SENKA_REAL_CLI', 'GEMINI_API_KEY', 'SENKA_AGY_LIVE'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  process.env['SENKA_HUB_URL'] = `http://127.0.0.1:${hub.port}`;
  process.env['SENKA_HUB_TOKEN'] = 'tok-member';
  for (const n of ['SENKA_FAKE_CLI_JS', 'SENKA_REAL_CLI', 'GEMINI_API_KEY', 'SENKA_AGY_LIVE'] as const) delete process.env[n];
  try {
    await fn(`http://127.0.0.1:${hub.port}`, dir);
    assert.ok(lines.some((l) => /run [0-9a-f-]{36} \(agy, (capture|plain), gemini-/.test(l)), `the hub's log shows the Gemini run: ${lines.join(' | ')}`);
    assert.equal(hub.running(), 0);
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
    await hub.close();
  }
  return readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as FakeCall);
}

test('a member with no Gemini of their own: Gemini is offered, runs on the hub in the hub\'s profile, and Senka\'s tool call comes back', async () => {
  const calls = await withHub([{ stdout: agyStream([senkaStep], 'Requested.'), calls: [{ name: 'read', arguments: { path: 'a.txt' } }] }], async () => {
    const service = new AvailabilityService();
    assert.equal(agyRunsOnHub(service), true, 'a hub and no local agy: Gemini goes to the hub');
    assert.deepEqual(availability(GEMINI), { ok: true }, 'Gemini is offered although this computer has no agy and no sign-in');
    const turn = await cliProvider(GEMINI, 'agy', GEMINI.model, undefined, 30_000, service).send(
      [{ role: 'user', content: 'read a.txt' }],
      [{ name: 'read', description: 'read a file', inputSchema: { type: 'object' } }] as never,
      'test system',
    );
    assert.equal(turn.text, 'Requested.');
    assert.deepEqual(turn.toolCalls.map((c) => [c.name, c.input]), [['read', { path: 'a.txt' }]]);
  });
  assert.equal(calls.length, 1, 'agy ran once, on the hub');
  const c = calls[0]!;
  assert.match(c.agy.home ?? '', /hub-agy-home$/, 'in the hub\'s own agy profile');
  assert.deepEqual(c.agy.tools?.map((t) => t.name), ['read'], 'with Senka\'s tools for its capture server');
  assert.deepEqual(c.keysSeen, [], 'no Gemini key reached agy, not even the hub\'s');
  assert.ok(c.argv.includes('--disable-slash-commands') && c.argv[c.argv.indexOf('--model') + 1] === GEMINI.model, 'the hub built agy\'s arguments itself');
  assert.match(c.stdin, /SYSTEM INSTRUCTIONS/);
  assert.ok(existsSync(join(c.agy.home!, '.gemini')), 'the hub prepared its profile with Senka\'s gate');
});

test('a picture crosses to the hub: the computer names it by the mark, agy is given the hub\'s real file', async () => {
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(2000, 7)]);
  const calls = await withHub([{ stdout: agyStream([], 'a square'), viewMedia: true }], async () => {
    const turn = await cliProvider(GEMINI, 'agy', GEMINI.model, undefined, 30_000, new AvailabilityService()).send(
      [{ role: 'user', content: 'what is this?', images: [{ mime: 'image/png', base64: bytes.toString('base64') }] }],
      [],
      'test system',
    );
    assert.equal(turn.text, 'a square');
  });
  const stdin = calls[0]!.stdin;
  assert.ok(!stdin.includes(HUB_MEDIA_MARK), 'the hub replaced the mark before agy read the prompt');
  assert.match(stdin, /image 1 at \S*senka-hub-[^\s/\\]+[/\\]media-1\.png/, 'agy is told the hub\'s own file');
});

test('Chat with Gemini on the hub: the answer pieces reach the chat', async () => {
  const say = (text_delta: string) => ({ step_type: 'agent_response', state: 'ACTIVE', text_delta });
  const got: string[] = [];
  await withHub([{ stdout: agyStream([say('Zdra'), say('vo.')], 'Zdravo.') }], async () => {
    const turn = await liveText.run((t) => got.push(t), () =>
      cliProvider(GEMINI, 'agy', GEMINI.model, undefined, 30_000, new AvailabilityService()).send([{ role: 'user', content: 'hi' }], [], 'test system'));
    assert.equal(turn.text, 'Zdravo.');
  });
  assert.deepEqual(got, ['Zdra', 'vo.']);
});

test('after a Gemini run the hub asks agy /usage in its own profile, and a member reads only the percents', async () => {
  const iso = (s: number) => new Date(Date.now() + s * 1000).toISOString();
  const usage = `Gemini Models\t5 Hour Limit Remaining\t90%\t${iso(3_600)}\nGemini Models\tWeekly Limit Remaining\t73%\t${iso(3 * 86_400)}\nClaude and GPT models\tWeekly Limit Remaining\t10%\t${iso(86_400)}`;
  let body = '';
  const calls = await withHub([{ stdout: agyStream([], 'hi') }, { stdout: usage }], async (base) => {
    const turn = await cliProvider(GEMINI, 'agy', GEMINI.model, undefined, 30_000, new AvailabilityService()).send([{ role: 'user', content: 'hi' }], [], 'test system');
    assert.equal(turn.text, 'hi');
    // The /usage read follows the run on its own; wait for its reading.
    for (let i = 0; i < 100 && !body.includes('seven_day'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      body = await (await fetch(`${base}/hub/gemini-limits`, { headers: { authorization: 'Bearer tok-member' } })).text();
    }
  });
  console.log(`/hub/gemini-limits -> ${body}`);
  const w = (JSON.parse(body) as { windows: Record<string, { usedPercent: number }> }).windows;
  assert.deepEqual(Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v.usedPercent])), { five_hour: 10, seven_day: 27 }, 'used = 100 - remaining, Gemini group only');
  assert.doesNotMatch(body, /token|bearer|oauth|refresh|secret|key/i, 'percents only');
  const u = calls[1]!;
  assert.deepEqual(u.argv.slice(-2), ['-p', '/usage']);
  assert.match(u.agy.home ?? '', /hub-agy-home$/, "in the hub's own agy profile, the same sign-in the runs use");
});

test('the gate takes the Linux hub\'s absolute paths, and still no network or relative path', async () => {
  const { normalise, isListedMedia } = await import('./agy-gate-lib.mjs');
  assert.equal(normalise('/tmp/senka-hub-x/media-1.png'), '\\tmp\\senka-hub-x\\media-1.png');
  assert.equal(normalise('C:\\Temp\\a.png'), 'c:\\temp\\a.png', 'Windows paths as before');
  for (const bad of ['//host/share/x.png', '/\\host\\share\\x.png', '\\\\host\\share\\x.png', '/tmp/../etc/passwd', 'media-1.png', '\\\\?\\C:\\x.png']) assert.equal(normalise(bad), null, bad);
  assert.equal(isListedMedia('/etc/passwd', JSON.stringify(['/tmp/senka-hub-x/media-1.png'])), false, 'an unlisted file is never opened');
});

test('the hub refuses a run without a token or with a wrong one', async () => {
  await withHub([{ stdout: agyStream([], 'x') }], async (base) => {
    const spec = { cli: 'agy', mode: 'plain', model: GEMINI.model, system: '' };
    const none = await fetch(`${base}/hub/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
    const wrong = await fetch(`${base}/hub/run`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer not-a-member' }, body: JSON.stringify(spec) });
    assert.ok([401, 403].includes(none.status), `no token: ${none.status}`);
    assert.ok([401, 403].includes(wrong.status), `wrong token: ${wrong.status}`);
    // And the one real member run, so the hub's log check above has its line.
    const turn = await cliProvider(GEMINI, 'agy', GEMINI.model, undefined, 30_000, new AvailabilityService()).send([{ role: 'user', content: 'hi' }], [], 's');
    assert.equal(turn.text, 'x');
  });
});

test('the spec and the team owner\'s policy for Gemini on the hub', () => {
  assert.equal(typeof readSpec({ cli: 'agy', mode: 'plain', model: GEMINI.model, system: '' }), 'object');
  assert.equal(typeof readSpec({ cli: 'agy', mode: 'capture', model: GEMINI.model, system: '', tools: [{ name: 'read', description: 'r' }] }), 'object');
  assert.equal(typeof readSpec({ cli: 'agy', mode: 'live', model: GEMINI.model, system: '', tools: [{ name: 'read', description: 'r' }] }), 'string', 'agy runs capture or plain on the hub');
  assert.equal(typeof readSpec({ cli: 'gemini', mode: 'plain', model: 'm', system: '' }), 'string', 'an unknown CLI is refused');
  const member: HubPolicy = { teamId: 't', userId: 'u', role: 'member', serverAccess: 'seats', seats: [], models: null, version: 1, budgetWeekPct: null, budget5hPct: null, reservePct: null };
  assert.deepEqual(decideRun(member, 'agy', 'gemini-4-neon-low'), { ok: true }, 'every depth of a listed Gemini model');
  assert.deepEqual(decideRun(member, 'agy', 'gemini-4-carbon-medium'), { ok: true });
  // Seats are Claude/Codex sign-ins: a member with only a Claude seat still gets Gemini.
  assert.deepEqual(decideRun({ ...member, seats: [{ id: 's', provider: 'claude', label: 'c', status: 'active' }] }, 'agy', GEMINI.model), { ok: true });
  assert.equal(decideRun({ ...member, models: ['claude-opus-5-6'] }, 'agy', GEMINI.model).ok, false, 'Gemini not ticked: refused');
  assert.equal(decideRun({ ...member, models: ['gemini-4-neon-medium'] }, 'agy', 'gemini-4-carbon-high').ok, true, 'a ticked company allows its every model');
  assert.equal(decideRun({ ...member, serverAccess: 'none' }, 'agy', GEMINI.model).ok, false);
  assert.equal(decideRun(member, 'agy', 'claude-opus-5-6').ok, false, 'a Claude model does not run on agy');
  assert.equal(decideRun(member, 'agy', 'gemini-9-unknown-low').ok, false, 'an unlisted Gemini model is not run');
});
