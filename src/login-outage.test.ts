/**
 * The outage of 2026-11-24/25 from its first refused call to the sign-in that
 * ends it, against a hub that is deliberately signed out.
 *
 * Nothing is stood in for except the two things a test cannot have: Anthropic
 * (the hub's CLI is a stand-in that answers exactly what the real one printed
 * that day while it holds no sign-in, and answers the question once it is given
 * one) and the server's terminal (tmux and docker are stand-ins under the real
 * scripts/hub-signin.sh). The hub is the real hub.ts on a loopback port, with
 * an empty login home; the computer is the real provider, daemon and routes.
 *
 * What it proves, in the order the owner would see it:
 *   1. a turn on Claude is ANSWERED BY CLAUDE -- from this computer, once --
 *      and the session says so; nothing is handed to another model;
 *   2. the outage is on the phone once and in the status until it ends, while
 *      Claude stays on offer;
 *   3. the sign-in started from Senka gives a link, takes the code, and puts
 *      the year-long token where the hub reads it -- seen by nothing here;
 *   4. only the hub's real answer clears the alert, and work goes back to it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashToken } from './auth.ts';
import { claudeRunsOn, cliProvider } from './cli-provider.ts';
import { Daemon } from './daemon.ts';
import { addPerson, startHub } from './hub.ts';
import { hubLongLived } from './hub-client.ts';
import { CLAUDE_TOKEN_FILE } from './hub-logins.ts';
import type { Ssh } from './hub-signin.ts';
import { LOCAL, loginWatch } from './login-watch.ts';
import { KNOWN_PROVIDERS } from './providers.ts';
import { findBash } from './shell.ts';
import { GONE_STDOUT, LOGIN_GONE_SAID, answeredStdout } from './test-fixtures/login-gone.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';

const here = dirname(fileURLToPath(import.meta.url));
const LOCAL_CLAUDE = join(here, 'test-fixtures', 'fake-claude-live.mjs');
const SCRIPT = join(here, '..', 'scripts', 'hub-signin.sh');
const MODEL = 'claude-opus-5-5';
const LINK = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz';
const TOKEN = 'sk-' + 'ant-oat01-NOT-A-REAL-TOKEN-abcdefghijklmnop';
const fwd = (p: string) => p.replace(/\\/g, '/');
const bash = findBash();

const TMUX = `#!/usr/bin/env bash
F="$FAKE"
case "$1" in
  has-session) [ -f "$F/session" ];;
  new-session) touch "$F/session"; echo 0 >"$F/dead"; : >"$F/pane";;
  capture-pane) cat "$F/pane" 2>/dev/null;;
  display-message) cat "$F/dead" 2>/dev/null || echo 1;;
  load-buffer) cat >"$F/buffer";;
  paste-buffer) cat "$F/buffer" >>"$F/typed"; rm -f "$F/buffer";;
  kill-session) rm -f "$F/session";;
  *) ;;
esac
`;

test('a signed-out hub: Claude goes on from this computer, the owner is told once, and the sign-in from Senka brings the hub back', { skip: bash === null ? 'no bash on this computer' : false, timeout: 120_000 }, async () => {
  loginWatch.reset();
  const tmp = mkdtempSync(join(tmpdir(), 'senka-login-outage-'));
  const root = join(tmp, 'root'); // the server's /srv/senka-hub
  const hubHome = join(root, 'home'); // the hub's login home: EMPTY -- no Claude login, no token
  const fake = join(tmp, 'fake');
  const bin = join(tmp, 'bin');
  for (const d of [hubHome, fake, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, 'tmux'), TMUX, { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), '#!/usr/bin/env bash\necho \'{"loggedIn": false}\'\n', { mode: 0o755 });

  // The hub's Claude: signed in exactly when the hub hands it a sign-in.
  const hubRuns = join(tmp, 'hub-runs.jsonl');
  writeFileSync(hubRuns, '');
  const hubCli = join(tmp, 'hub-claude.mjs');
  writeFileSync(
    hubCli,
    `import { appendFileSync } from 'node:fs';
const signedIn = (process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '') !== '';
const argv = process.argv.slice(2);
const model = argv[argv.indexOf('--model') + 1];
appendFileSync(${JSON.stringify(hubRuns)}, JSON.stringify({ signedIn }) + '\\n');
if (argv.includes('Reply with the single word: ok')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: !signedIn, result: signedIn ? 'ok' : ${JSON.stringify(LOGIN_GONE_SAID)} }));
  process.exit(signedIn ? 0 : 1);
}
let said = false;
const say = () => {
  if (said) return;
  said = true;
  console.log(signedIn ? ${JSON.stringify(answeredStdout('__MODEL__', 'from the hub'))}.replaceAll('__MODEL__', model) : ${JSON.stringify(GONE_STDOUT)});
  process.exit(signedIn ? 0 : 1);
};
process.stdin.on('data', say);
process.stdin.on('end', say);
process.stdin.resume();
`,
  );
  const hubConfig = join(tmp, 'hub.json');
  addPerson(hubConfig, 'korisnik', hashToken('tok-a'), true);
  const hubLog: string[] = [];
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: hubConfig, env: { ...process.env, SENKA_FAKE_CLI_JS: hubCli, HOME: hubHome, USERPROFILE: hubHome }, log: (l) => void hubLog.push(l) });
  const hubHost = `127.0.0.1:${hub.port}`;
  const hubSeen = (): { signedIn: boolean }[] => readFileSync(hubRuns, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { signedIn: boolean });

  // This computer: points at that hub, and has a Claude of its own that works.
  const localLog = join(tmp, 'local.jsonl');
  const localPlans = join(tmp, 'local-plans.json');
  writeFileSync(localLog, '');
  writeFileSync(localPlans, JSON.stringify([{ messages: [[{ name: 'done', input: { report: 'finished on this computer' } }]], text: 'finished' }]));
  const mine = { SENKA_HUB_URL: `http://${hubHost}`, SENKA_HUB_TOKEN: 'tok-a', SENKA_FAKE_CLI_JS: LOCAL_CLAUDE, FAKE_LIVE_LOG: localLog, FAKE_LIVE_PLANS: localPlans } as const;
  const saved = Object.fromEntries(Object.keys(mine).map((n) => [n, process.env[n]]));
  Object.assign(process.env, mine);
  const localFed = (): number => readFileSync(localLog, 'utf8').split('\n').filter((l) => l.includes('"fed"')).length;

  // ssh to the server, stood in for by running the real script here.
  const hubSsh: Ssh = async (command, input) => {
    // "Which hub are you" (sameHub): on the server this is the hub's own loopback.
    if (command.startsWith('curl ')) return { code: 0, out: await (await fetch(`http://${hubHost}/health`)).text(), err: '' };
    const args = command.replace(/^sudo -n \/srv\/senka-hub\/hub-signin\.sh\s*/, '').split(' ').filter((a) => a !== '');
    const r = spawnSync(bash!, ['-c', 'export PATH="$(cygpath -u "$FAKEBIN" 2>/dev/null || echo "$FAKEBIN"):$PATH"; exec bash "$0" "$@"', fwd(SCRIPT), ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      input: input ?? '',
      env: { ...process.env, FAKEBIN: fwd(bin), FAKE: fwd(fake), HUB_ROOT: fwd(root) },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
  const claude = cliProvider(cfg, 'claude', MODEL, undefined, 30_000);
  const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-login-outage-state-')), providers: [claude], system: 't', token: OWNER_TEST_TOKEN, hubSsh });
  const pushed: { title: string; body: string }[] = [];
  (daemon as unknown as { push: { send: (m: { title: string; body: string }) => Promise<{ sent: number; failed: string[]; removed: number }> } }).push = {
    send: async (m) => {
      pushed.push(m);
      return { sent: 1, failed: [], removed: 0 };
    },
  };
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) => {
    const r = await ownerFetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return (await r.json()) as Record<string, unknown>;
  };
  const alerts = () => daemon.providerStatus().loginAlerts.map((a) => [a.id, a.place, a.fallback]);
  const row = () => daemon.providerStatus().all.find((p) => p.id === 'claude')!;

  try {
    // 1. A turn on Claude while the hub is signed out.
    const work = await mkdtemp(join(tmpdir(), 'senka-login-outage-work-'));
    const { id } = (await post('/api/session', { title: 'outage', workDir: work, scope: [], proveBeforeDone: false })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'say hello' });
    let records: { t: string; provider?: string; status?: string; report?: string; event?: string; detail?: string }[] = [];
    for (let i = 0; i < 300; i++) {
      records = ((await (await ownerFetch(`${base}/api/session/${id}`)).json()) as { records: typeof records }).records;
      if (records.some((r) => r.t === 'outcome')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const outcome = records.filter((r) => r.t === 'outcome').pop();
    assert.equal(outcome?.status, 'done', `the turn finished: ${JSON.stringify(records.map((r) => [r.t, r.event ?? r.status ?? '']))}`);
    assert.equal(outcome?.provider, 'claude', 'answered by Claude, not handed to another model');
    assert.match(outcome?.report ?? '', /finished on this computer/);
    assert.equal(records.some((r) => r.t === 'provider' && r.event === 'handoff'), false);
    assert.deepEqual(hubSeen(), [{ signedIn: false }], 'the hub was asked once and refused');
    assert.equal(localFed(), 1, 'the step ran once on this computer -- not twice, not zero');
    assert.equal(records.filter((r) => r.t === 'notice' && /(from this computer|sa ovog računara)/.test(r.detail ?? '')).length, 1, 'the session says where the answer came from');

    // 2. Told once, kept on screen, Claude still on offer.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pushed.length, 1, `one push for the outage: ${JSON.stringify(pushed)}`);
    assert.match(pushed[0]!.body, /(from this computer|sa ovog računara)/);
    assert.deepEqual(alerts(), [['claude', hubHost, true]]);
    assert.equal(row().state, 'ready');
    assert.equal(row().runsOn, LOCAL);

    // A probe meanwhile asks the hub, is refused, and changes nothing -- no second push, no rest for Claude.
    await daemon.probeLogin();
    assert.equal(hubSeen().length, 2);
    assert.equal(pushed.length, 1);
    assert.equal(row().state, 'ready');
    assert.deepEqual(alerts(), [['claude', hubHost, true]]);

    // 3. The sign-in, started from Senka.
    const starting = post('/api/providers/claude/hub-sign-in', { step: 'start', kind: 'token' });
    for (let i = 0; i < 200 && !existsSync(join(fake, 'session')); i++) await new Promise((r) => setTimeout(r, 25));
    writeFileSync(join(fake, 'pane'), `Use the url below to sign in\n\n${LINK}\n\nPaste code here if prompted > \n`);
    assert.deepEqual(await starting, { ok: true, link: LINK });
    // The owner signs in in his browser and pastes the code; only then does the CLI on the server print the token and end.
    const finishing = post('/api/providers/claude/hub-sign-in', { step: 'code', code: 'AbC123#xyz-9' });
    for (let i = 0; i < 400 && !existsSync(join(fake, 'typed')); i++) await new Promise((r) => setTimeout(r, 25));
    writeFileSync(join(fake, 'pane'), `Your OAuth token (valid for 1 year):\n\n${TOKEN}\n\nStore this token securely.\n`);
    writeFileSync(join(fake, 'dead'), '1');
    const finished = await finishing;
    assert.deepEqual(finished, { ok: true });
    assert.equal(readFileSync(join(fake, 'typed'), 'utf8'), 'AbC123#xyz-9', 'the code reached the sign-in on the server');
    assert.equal((JSON.parse(readFileSync(join(hubHome, CLAUDE_TOKEN_FILE), 'utf8')) as { token: string }).token, TOKEN, 'the token is in the hub\'s own file');

    // 4. The hub's real answer, and nothing else, ends the outage.
    assert.equal(hubSeen().at(-1)?.signedIn, true, 'the hub gave its CLI the new sign-in on the very next run');
    assert.deepEqual(alerts(), []);
    assert.equal(row().runsOn, hubHost);
    assert.equal(claudeRunsOn('claude'), hubHost);
    const before = localFed();
    assert.equal((await claude.send([{ role: 'user', content: 'hi' }], [], 'test')).text, 'from the hub');
    assert.equal(localFed(), before, 'work is back on the hub');

    let longLived = await hubLongLived({ url: `http://${hubHost}`, token: 'tok-a' });
    for (let i = 0; i < 200 && longLived?.startProbe == null; i++) {
      await new Promise((r) => setTimeout(r, 25));
      longLived = await hubLongLived({ url: `http://${hubHost}`, token: 'tok-a' });
    }
    assert.equal(longLived?.startProbe?.ok, true, 'the hub proved the stored sign-in itself');
    const days = (Date.parse(longLived?.expiresAt ?? '') - Date.now()) / (24 * 60 * 60_000);
    assert.ok(days > 362 && days <= 364, `its last day is known: ${String(longLived?.expiresAt)}`);

    // The key is nowhere a person, a log or another session could read it.
    const everything = JSON.stringify([records, pushed, daemon.providerStatus(), finished, hubLog, await (await ownerFetch(`${base}/api/session/${id}`)).json()]);
    assert.doesNotMatch(everything, /sk-ant/);
    assert.doesNotMatch(everything, /AbC123/, 'nor the code');
    assert.doesNotMatch(JSON.stringify([records, pushed, hubLog]), /oauth\/authorize/, 'nor the link, outside the answer to the click');
  } finally {
    await close();
    await hub.close();
    for (const [n, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
