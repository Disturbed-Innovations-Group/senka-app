/**
 * The hub's Claude sign-in, started from the owner's Senka (hub-signin.ts and
 * scripts/hub-signin.sh): what was done by hand on 2026-11-25 over ssh and tmux.
 *
 * What must hold: only Anthropic's own sign-in link is handed to the panel; the
 * code travels on stdin, never on a command line; the long-lived token goes
 * from the server's terminal into the hub's file and is printed by nothing;
 * and "signed in" is confirmed by asking the model, not by the script's word.
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from './daemon.ts';
import { CLAUDE_TOKEN_ENV, CLAUDE_TOKEN_FILE, claudeToken, longLivedClaude } from './hub-logins.ts';
import { finishHubSignIn, sameHub, startHubSignIn, type Ssh } from './hub-signin.ts';
import { loginWatch } from './login-watch.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import { findBash } from './shell.ts';
import { FAKE_HUB_HOST, FAKE_HUB_INSTANCE, GONE_STDOUT, onFakeHub } from './test-fixtures/login-gone.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';

const LINK = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz';
const TOKEN = 'sk-' + 'ant-oat01-NOT-A-REAL-TOKEN-abcdefghijklmnop';

/** An ssh that answers from a script of replies, and keeps what it was asked. */
function scripted(replies: readonly { code: number; out?: string; err?: string }[]): { ssh: Ssh; asked: { command: string; input: string | undefined }[] } {
  const asked: { command: string; input: string | undefined }[] = [];
  let i = 0;
  return {
    asked,
    ssh: async (command, input) => {
      asked.push({ command, input });
      const r = replies[Math.min(i++, replies.length - 1)]!;
      return { code: r.code, out: r.out ?? '', err: r.err ?? '' };
    },
  };
}

test('starting waits for the link the CLI prints, and hands on only Anthropic\'s own', async () => {
  const s = scripted([{ code: 0, out: 'started' }, { code: 3 }, { code: 3 }, { code: 0, out: `${LINK}\n` }]);
  assert.deepEqual(await startHubSignIn(s.ssh, 'token', 5_000, 1), { ok: true, link: LINK });
  assert.match(s.asked[0]!.command, /hub-signin\.sh start token$/);

  const other = scripted([{ code: 0 }, { code: 0, out: 'https://claude.ai.evil.test/oauth/authorize?x=1' }]);
  const refused = await startHubSignIn(other.ssh, 'login', 5_000, 1);
  assert.equal(refused.ok, false, 'a look-alike host is not a sign-in link');

  const noSsh = scripted([{ code: 255, err: 'ssh: Could not resolve hostname ovh-heavy' }]);
  const cannot = await startHubSignIn(noSsh.ssh, 'token', 5_000, 1);
  assert.ok(!cannot.ok && /could not be started on the team server: ssh: Could not resolve hostname/.test(cannot.error), 'a computer without the server\'s ssh is told why');

  const never = scripted([{ code: 0 }, { code: 3 }]);
  const late = await startHubSignIn(never.ssh, 'token', 5, 1);
  assert.ok(!late.ok && /printed no sign-in link/.test(late.error));
});

test('the code goes down on stdin, never on a command line, and the verdict is the script\'s state', async () => {
  const s = scripted([{ code: 0, out: 'sent' }, { code: 0, out: 'waiting' }, { code: 0, out: 'done' }]);
  assert.deepEqual(await finishHubSignIn(s.ssh, '  AbC123#xyz-9  ', 5_000, 1), { ok: true });
  assert.equal(s.asked[0]!.input, 'AbC123#xyz-9\n');
  assert.ok(s.asked.every((a) => !a.command.includes('AbC123')), 'the code is in no command');

  const junk = scripted([{ code: 0 }]);
  const refused = await finishHubSignIn(junk.ssh, 'rm -rf / ; echo', 5_000, 1);
  assert.equal(refused.ok, false);
  assert.equal(junk.asked.length, 0, 'something that is not a code never crosses the network');

  const failed = scripted([{ code: 0 }, { code: 0, out: 'failed: the sign-in ended without giving a token -- start it again, or use the ordinary sign-in' }]);
  const why = await finishHubSignIn(failed.ssh, 'abcd1234', 5_000, 1);
  assert.ok(!why.ok && /ended without giving a token/.test(why.error));
});

test('the hub reads a sign-in the script stored, before keys.env -- and says a broken file instead of using it', () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-hub-token-home-'));
  try {
    assert.equal(claudeToken({}, home), null);
    writeFileSync(join(home, CLAUDE_TOKEN_FILE), JSON.stringify({ token: TOKEN, expiresAt: '2027-11-24', madeAt: '2026-11-25T14:00:00Z' }));
    const t = claudeToken({ [CLAUDE_TOKEN_ENV]: 'sk-' + 'ant-oat01-from-keys-env-000000000000' }, home);
    assert.equal(t?.token, TOKEN, 'the newer one, made from Senka, wins');
    assert.equal(t?.expiresAt, '2027-11-24T00:00:00.000Z');
    assert.match(t?.mark ?? '', /^file:/);
    assert.deepEqual(longLivedClaude({}, home), { expiresAt: '2027-11-24T00:00:00.000Z' }, 'what leaves the hub is the day, not the key');
    writeFileSync(join(home, CLAUDE_TOKEN_FILE), '{ not json');
    assert.equal(claudeToken({ [CLAUDE_TOKEN_ENV]: 'sk-' + 'ant-oat01-from-keys-env-000000000000' }, home)?.mark, 'env');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// --- scripts/hub-signin.sh itself, run by bash against a stand-in tmux and docker ---------------

const bash = findBash();
const skip = bash === null ? 'no bash on this computer' : false;
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'hub-signin.sh');
const fwd = (p: string) => p.replace(/\\/g, '/');

const TMUX = `#!/usr/bin/env bash
F="$FAKE"; echo "$*" >>"$F/tmux.log"
case "$1" in
  has-session) [ -f "$F/session" ];;
  new-session) touch "$F/session"; echo 0 >"$F/dead"; : >"$F/pane"; echo "\${@: -1}" >"$F/command";;
  capture-pane) [ -f "$F/capture-fails" ] && exit 1; cat "$F/pane" 2>/dev/null;;
  display-message) cat "$F/dead" 2>/dev/null || echo 1;;
  load-buffer) cat >"$F/buffer";;
  paste-buffer) cat "$F/buffer" >>"$F/typed"; rm -f "$F/buffer";;
  send-keys) echo "<\${@: -1}>" >>"$F/typed";;
  kill-session) rm -f "$F/session";;
  set-option|clear-history) ;;
  *) exit 2;;
esac
`;
const DOCKER = `#!/usr/bin/env bash
[ ! -f "$FAKE/docker-fails" ] || exit 125
cat "$FAKE/auth-status" 2>/dev/null || echo '{"loggedIn": false}'
`;

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function server(): { root: string; fake: string; run: (args: string[], input?: string) => { code: number; out: string } } {
  const tmp = mkdtempSync(join(tmpdir(), 'senka-hub-signin-'));
  made.push(tmp);
  const bin = join(tmp, 'bin');
  const fake = join(tmp, 'fake');
  const root = join(tmp, 'root');
  mkdirSync(bin);
  mkdirSync(fake);
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(bin, 'tmux'), TMUX, { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), DOCKER, { mode: 0o755 });
  return {
    root,
    fake,
    run: (args, input) => {
      // PATH is set INSIDE bash: Git for Windows' bash puts its own folders before the PATH it was given (hub-update.test.ts).
      const r = spawnSync(bash!, ['-c', 'export PATH="$(cygpath -u "$FAKEBIN" 2>/dev/null || echo "$FAKEBIN"):$PATH"; exec bash "$0" "$@"', fwd(SCRIPT), ...args], {
        encoding: 'utf8',
        timeout: 60_000,
        input: input ?? '',
        env: { ...process.env, FAKEBIN: fwd(bin), FAKE: fwd(fake), HUB_ROOT: fwd(root) },
      });
      return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}`.trim() };
    },
  };
}

test('the script: a year-long sign-in is started, its link read, its code typed, and its token moved into the hub\'s file unseen', { skip }, () => {
  const s = server();
  const pane = (text: string) => writeFileSync(join(s.fake, 'pane'), text);

  assert.equal(s.run(['state']).out, 'failed: no sign-in was started');
  assert.deepEqual(s.run(['start', 'token']), { code: 0, out: 'started' });
  assert.equal(readFileSync(join(s.fake, 'command'), 'utf8').trim(), 'docker exec -it senka-hub claude setup-token', 'the CLI\'s own sign-in, inside the hub');

  assert.equal(s.run(['link']).code, 3, 'not printed yet');
  pane(`Opening browser to sign in…\nBrowser didn't open? Use the url below to sign in\n\n${LINK}\n\nPaste code here if prompted > \n`);
  assert.deepEqual(s.run(['link']), { code: 0, out: LINK });
  assert.equal(s.run(['state']).out, 'waiting');

  assert.equal(s.run(['code'], 'not a code; rm -rf /\n').code, 64, 'only a code is typed into the terminal');
  assert.equal(existsSync(join(s.fake, 'typed')), false);
  assert.deepEqual(s.run(['code'], 'AbC123#xyz-9\n'), { code: 0, out: 'sent' });
  assert.equal(readFileSync(join(s.fake, 'typed'), 'utf8'), 'AbC123#xyz-9<Enter>\n');
  assert.doesNotMatch(readFileSync(join(s.fake, 'tmux.log'), 'utf8'), /AbC123/, 'the code is pasted from stdin: it is in no process\'s arguments on the server');

  // A terminal that cannot be read is said, not taken for "nothing yet" or "no token".
  writeFileSync(join(s.fake, 'capture-fails'), '');
  for (const what of ['link', 'state']) {
    const r = s.run([what]);
    assert.equal(r.code, 1, `${what}: ${r.out}`);
    assert.match(r.out, /terminal on the hub could not be read/);
  }
  rmSync(join(s.fake, 'capture-fails'));

  pane(`Paste code here if prompted > AbC123#xyz-9\n\nYour OAuth token (valid for 1 year):\n\n${TOKEN}\n\nStore this token securely.\n`);
  writeFileSync(join(s.fake, 'dead'), '1');
  const done = s.run(['state']);
  assert.deepEqual(done, { code: 0, out: 'done' }, 'the verdict, and nothing else');

  const stored = JSON.parse(readFileSync(join(s.root, 'home', CLAUDE_TOKEN_FILE), 'utf8')) as { token: string; expiresAt: string; madeAt: string };
  assert.equal(stored.token, TOKEN);
  const days = (Date.parse(stored.expiresAt) - Date.now()) / (24 * 60 * 60_000);
  assert.ok(days > 362 && days <= 364, `its last day is written down, a day early: ${stored.expiresAt}`);
  assert.equal(claudeToken({}, join(s.root, 'home'))?.token, TOKEN, 'the hub reads exactly what the script wrote');
  assert.equal(existsSync(join(s.fake, 'session')), false, 'the terminal that showed the token is closed');
  assert.match(readFileSync(join(s.fake, 'tmux.log'), 'utf8'), /clear-history/);
  assert.doesNotMatch(readFileSync(join(s.fake, 'tmux.log'), 'utf8'), /sk-ant/, 'the token is in no command either');
  assert.equal(s.run(['state']).out, 'done', 'asked again later, the verdict is still there');
});

test('the script: a sign-in that ends without a token says so and stores nothing; the ordinary one is judged by the CLI itself', { skip }, () => {
  const s = server();
  s.run(['start', 'token']);
  writeFileSync(join(s.fake, 'pane'), 'Sign-in was cancelled.\n');
  writeFileSync(join(s.fake, 'dead'), '1');
  assert.match(s.run(['state']).out, /^failed: the sign-in ended without giving a token/);
  assert.equal(existsSync(join(s.root, 'home', CLAUDE_TOKEN_FILE)), false);

  assert.equal(s.run(['start', 'login']).out, 'started');
  assert.equal(readFileSync(join(s.fake, 'command'), 'utf8').trim(), 'docker exec -it senka-hub claude auth login --claudeai');
  assert.equal(s.run(['state']).out, 'waiting');
  writeFileSync(join(s.fake, 'pane'), 'Login successful.\n');
  writeFileSync(join(s.fake, 'dead'), '1');
  assert.match(s.run(['state']).out, /^failed: .*still signed out/, 'words on a screen are not a sign-in');

  s.run(['start', 'login']);
  writeFileSync(join(s.fake, 'dead'), '1');
  writeFileSync(join(s.fake, 'auth-status'), '{"loggedIn": true, "authMethod": "claude.ai"}');
  assert.equal(s.run(['state']).out, 'done');
  // The hub now runs on that login: an old long-lived token -- even one in keys.env -- no longer stands in its way.
  assert.equal(claudeToken({ [CLAUDE_TOKEN_ENV]: 'sk-' + 'ant-oat01-an-old-one-from-keys-env-0000' }, join(s.root, 'home')), null);

  s.run(['start', 'login']);
  writeFileSync(join(s.fake, 'dead'), '1');
  writeFileSync(join(s.fake, 'docker-fails'), '');
  assert.match(s.run(['state']).out, /^failed: .*could not check Claude's login/);

  assert.equal(s.run(['code'], 'abcd1234\n').code, 1, 'no sign-in waits for a code now');
  assert.equal(s.run(['start', 'elsewhere']).code, 64);
});

test('"done" from the server is not success: only the hub\'s own answer is', async (t) => {
  loginWatch.reset();
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = join(tmpdir(), 'never-run.mjs');
  const refuses: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    at: () => ({
      ...refuses,
      send: async (): Promise<Turn> => {
        loginWatch.refused('claude', FAKE_HUB_HOST, "the hub's Claude login expired; sign in to claude on the hub again");
        throw new ProviderFailure({ kind: 'auth', reason: "the hub's Claude login expired; sign in to claude on the hub again" }, 'claude CLI: refused');
      },
    }),
    send: async (): Promise<Turn> => ({ text: 'OK', toolCalls: [], stop: 'end' }),
  };
  const s = scripted([{ code: 0, out: JSON.stringify({ instance: FAKE_HUB_INSTANCE }) }, { code: 0, out: 'sent' }, { code: 0, out: 'done' }]);
  try {
    await onFakeHub(t, () => GONE_STDOUT, async () => {
      const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-hub-signin-refused-')), providers: [refuses], system: 't', hubSsh: s.ssh, token: OWNER_TEST_TOKEN });
      const { port, close } = await daemon.start();
      try {
        const r = await ownerFetch(`http://127.0.0.1:${port}/api/providers/claude/hub-sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ step: 'code', code: 'AbC123#xyz-9' }) });
        const json = (await r.json()) as { ok: boolean; error?: string };
        assert.equal(json.ok, false);
        assert.match(json.error ?? '', /has not answered yet \(the hub's Claude login expired/);
      } finally {
        await close();
      }
    });
  } finally {
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
    else process.env['SENKA_FAKE_CLI_JS'] = saved;
  }
});

test('the server ssh reaches must be the hub the computer uses', async () => {
  const hubAnswers = (instance: string | null) => (async () => new Response(JSON.stringify(instance === null ? { ok: true } : { ok: true, instance }))) as unknown as typeof fetch;
  const viaSsh = (instance: string) => scripted([{ code: 0, out: JSON.stringify({ ok: true, instance }) }]).ssh;
  assert.equal(await sameHub(viaSsh('a'), 'http://hub.test/', hubAnswers('a')), null);
  assert.match((await sameHub(viaSsh('a'), 'http://hub.test', hubAnswers('b'))) ?? '', /not the team server this computer uses/);
  assert.match((await sameHub(viaSsh('a'), 'http://hub.test', hubAnswers(null))) ?? '', /not the team server this computer uses/, 'a hub that names no process cannot be matched');
  assert.match((await sameHub(scripted([{ code: 255, err: 'ssh: connect to host ovh-heavy port 22: Connection timed out' }]).ssh, 'http://hub.test', hubAnswers('a'))) ?? '', /was not reached over ssh.*Connection timed out/);
});

// --- the daemon's route ---------------------------------------------------------------------------

test('from the panel: start answers the link, and a finished sign-in is confirmed by asking the model', async (t) => {
  loginWatch.reset();
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = join(tmpdir(), 'never-run.mjs');
  let probes = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    at: (tuning) => ({
      ...provider,
      send: async (): Promise<Turn> => {
        if (tuning.probe === true) {
          probes++;
          // What the real provider records when the hub answers (cli-provider.ts) -- or does not.
          if (answers) loginWatch.answered('claude', FAKE_HUB_HOST);
          else loginWatch.refused('claude', FAKE_HUB_HOST, "the hub's Claude login expired; sign in to claude on the hub again");
        }
        return { text: 'OK', toolCalls: [], stop: 'end' };
      },
    }),
    send: async (): Promise<Turn> => ({ text: 'OK', toolCalls: [], stop: 'end' }),
  };
  // Each step first asks the server which hub it is (sameHub), then does its work.
  const health = { code: 0, out: JSON.stringify({ ok: true, instance: FAKE_HUB_INSTANCE }) };
  const s = scripted([health, { code: 0, out: 'started' }, { code: 0, out: LINK }, health, { code: 0, out: 'sent' }, { code: 0, out: 'done' }, { code: 0, out: JSON.stringify({ ok: true, instance: 'another-hub' }) }]);
  let answers = true;
  try {
    await onFakeHub(t, () => GONE_STDOUT, async () => {
      const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-hub-signin-daemon-')), providers: [provider], system: 't', hubSsh: s.ssh, token: OWNER_TEST_TOKEN });
      const { port, close } = await daemon.start();
      const post = async (id: string, b: unknown) => {
        const r = await ownerFetch(`http://127.0.0.1:${port}/api/providers/${id}/hub-sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
        return { status: r.status, json: (await r.json()) as { ok: boolean; link?: string; error?: string } };
      };
      try {
        assert.deepEqual((await post('claude', { step: 'start', kind: 'token' })).json, { ok: true, link: LINK });
        const before = probes;
        const done = await post('claude', { step: 'code', code: 'AbC123#xyz-9' });
        assert.deepEqual(done.json, { ok: true });
        assert.equal(probes, before + 1, 'the hub is asked for real the moment the script says done');
        assert.equal((await post('gpt', { step: 'start' })).status, 409, 'only a model that runs on the team server');
        assert.equal((await post('claude', { step: 'elsewhere' })).json.ok, false);
        // ssh configured for another server: nothing is started there, and it is said.
        const wrong = await post('claude', { step: 'start', kind: 'token' });
        assert.ok(!wrong.json.ok && /not the team server this computer uses/.test(wrong.json.error ?? ''), JSON.stringify(wrong.json));
        assert.equal(s.asked.filter((a) => /hub-signin\.sh start/.test(a.command)).length, 1, 'no second sign-in was started on the wrong server');
        // The link and the code are an owner's business: without the owner's authority the route answers nothing.
        const anon = await fetch(`http://127.0.0.1:${port}/api/providers/claude/hub-sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ step: 'start' }) });
        assert.ok(anon.status === 401 || anon.status === 403, `refused without the owner's token, got ${anon.status}`);
      } finally {
        await close();
      }
    });
  } finally {
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
    else process.env['SENKA_FAKE_CLI_JS'] = saved;
  }
});

test('the panel starts it on a click, keeps the code field across redraws, and never keeps the link', async () => {
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js'), 'utf8');
  assert.match(src, /action\.account === 'hub' && pr\.id === 'claude'\) \{\s*await hubSignIn\(flow, pr, 'token'\);/, 'the team server\'s Claude sign-in starts from the recovery button');
  assert.match(src, /if \(!flow\.codeInput\) \{/, 'one field per flow, not one per redraw');
  assert.match(src, /document\.activeElement\?\.className === 'fo-sys-code'\) return;/, 'a redraw waits while the code is being typed');
  assert.doesNotMatch(src, /flow\.link\s*=/, 'the link is opened, not stored on the page');
  assert.match(src, /await verifyRecovery\(flow\)/, 'confirmed by the model\'s answer');
});
