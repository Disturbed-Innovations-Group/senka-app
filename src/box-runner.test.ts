/**
 * The box's pure parts, and how it is offered. The end-to-end run against real
 * Docker is box-e2e (scripts/box-e2e.mjs), because it needs a running engine
 * and a vendor key; here nothing may depend on either.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxBrief, boxChecks, boxCredential, boxCredentialFor, boxCredentials, boxDelegateRun, boxEnabled, boxScript, CODEX_HEAD_FEATURES_OFF, deepseekBoxCredential, kimiBoxCredential, parseStreamBoxResult, codexAppsTraces, codexCredential, codexHeadConfig, codexHeadScript, codexTooShortWhy, readCodexLogin, renewCodexLoginIfDue, imageTag, nodeModulesVolume, parseClaudeResult, parseCodexBoxResult, runBox, type BoxResult } from './box-runner.ts';
import { delegateTool } from './delegate.ts';
import { decide } from './policy.ts';

test('the image tag follows the recipe: a changed Dockerfile is a new image, never a stale one', () => {
  assert.equal(imageTag('FROM a'), imageTag('FROM a'));
  assert.notEqual(imageTag('FROM a'), imageTag('FROM b'));
  assert.match(imageTag('x'), /^senka-box:[0-9a-f]{12}$/);
});

test('the box script runs the CLI with every tool and commits leftovers only inside the clone', () => {
  const s = boxScript('claude', 40);
  assert.match(s, /claude -p --permission-mode bypassPermissions --output-format json --max-turns 40/);
  assert.match(s, /--append-system-prompt "\$\(cat \/box\/system\.md\)" < \/box\/task\.md/);
  assert.match(s, /cd \/work/);
  assert.match(s, /git add -A && git commit/);
  assert.doesNotMatch(s, /git push|git remote add/, 'the box never pushes; Senka pulls');
});

test('the CLI result is read for the answer, usage and cost -- and a broken one is an error, not an empty success', () => {
  const ok = parseClaudeResult(JSON.stringify({ result: 'done', is_error: false, total_cost_usd: 0.0123, usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 50 } }));
  assert.deepEqual(ok, { report: 'done', usage: { inputTokens: 1000, outputTokens: 50, cachedTokens: 900 }, usd: 0.0123, isError: false });
  const noCost = parseClaudeResult(JSON.stringify({ result: 'x' }));
  assert.equal(noCost.usd, null, 'unmeasured, never 0');
  assert.equal(noCost.usage, null);
  assert.equal(parseClaudeResult('not json').isError, true);
  assert.equal(parseClaudeResult(JSON.stringify({ result: 'boom', is_error: true })).isError, true);
});

test('the credential order: subscription, then API key; none means no box', () => {
  assert.equal(boxCredential({})?.label, undefined);
  assert.equal(boxCredential({ ANTHROPIC_API_KEY: 'a' })?.label, 'Claude Code (API key)');
  assert.equal(boxCredential({ ANTHROPIC_API_KEY: 'a', CLAUDE_CODE_OAUTH_TOKEN: 'o' })?.label, 'Claude Code (subscription)');
  const k = boxCredential({ ANTHROPIC_API_KEY: 'secret-value' });
  assert.deepEqual(Object.keys(k?.secrets ?? {}), ['ANTHROPIC_API_KEY'], 'the value travels as a secret, not as a var');
  assert.ok(!Object.values(k?.vars ?? {}).includes('secret-value'));
});

test('no vendor runs under another vendor\'s key: Claude Code in the box only on Anthropic, never Kimi (or any other base URL)', () => {
  // 2026-11-02: a lone Kimi key made every box job Claude Code on Kimi k3 and emptied the weekly Kimi plan.
  assert.equal(boxCredential({ KIMI_CODING_API_KEY: 'k' }), null, 'a Kimi key alone offers no box');
  assert.equal(boxCredential({ KIMI_CODING_API_KEY: 'k', DEEPSEEK_API_KEY: 'm', GEMINI_API_KEY: 'g' }), null, 'nor any other key-funded model');
  for (const env of [{ CLAUDE_CODE_OAUTH_TOKEN: 'o' }, { ANTHROPIC_API_KEY: 'a' }, { ANTHROPIC_API_KEY: 'a', KIMI_CODING_API_KEY: 'k' }]) {
    const c = boxCredential(env)!;
    assert.equal(c.vendor, 'claude');
    assert.deepEqual(c.allow, ['api.anthropic.com'], 'Claude Code reaches Anthropic only');
    assert.equal(c.vars['ANTHROPIC_BASE_URL'], undefined, 'no endpoint swap behind Claude Code');
    assert.equal(c.model, undefined, 'no foreign model forced on Claude Code');
    assert.ok(!Object.keys(c.secrets).includes('ANTHROPIC_AUTH_TOKEN'));
  }
});

test('the box is off unless SENKA_BOX=1 AND a credential exist', () => {
  assert.equal(boxEnabled({ ANTHROPIC_API_KEY: 'a' }), false);
  assert.equal(boxEnabled({ SENKA_BOX: '1' }), false);
  assert.equal(boxEnabled({ SENKA_BOX: '1', KIMI_CODING_API_KEY: 'k' }), false, 'a Kimi key is not a box credential');
  assert.equal(boxEnabled({ SENKA_BOX: '1', ANTHROPIC_API_KEY: 'a' }), true);
});

test('as a delegate executor: a box that could not run is ok:false with its reason; one that ran says what it reached and cost', async () => {
  const cred = boxCredential({ ANTHROPIC_API_KEY: 'a' })!;
  const failing = boxDelegateRun({
    credential: cred,
    stateDir: 'X',
    runner: async (): Promise<BoxResult> => ({ ok: false, why: 'Docker is not answering', proxyLog: [], notes: [] }),
  });
  const f = await failing({ ctx: { workDir: 'W' }, task: 't', system: 's' });
  assert.equal(f.ok, false);
  assert.equal(f.report, 'Docker is not answering');

  let seen: { worktree?: string; system?: string } = {};
  const working = boxDelegateRun({
    credential: cred,
    stateDir: 'X',
    runner: async (o): Promise<BoxResult> => {
      seen = { worktree: o.worktree, system: o.system };
      return { ok: true, report: 'did it', commits: 2, usage: null, usd: null, proxyLog: ['ALLOW api.anthropic.com:443', 'ALLOW api.anthropic.com:443'], notes: [] };
    },
  });
  const w = await working({ ctx: { workDir: 'C:/wt/delegate-1' }, task: 't', system: 'RULES' });
  assert.equal(w.ok, true);
  assert.deepEqual(seen, { worktree: 'C:/wt/delegate-1', system: 'RULES' });
  assert.match(w.report, /did it/);
  assert.match(w.report, /2 commit\(s\) pulled onto the delegate branch/);
  assert.match(w.report, /ALLOW api\.anthropic\.com:443\]?/);
  assert.match(w.report, /cost unmeasured/);
});

test('the box is offered only alongside write: needs appear with it, the mode list never names it', () => {
  const props = (t: ReturnType<typeof delegateTool>) => (t.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.equal(props(delegateTool([])).mode, undefined, 'read-only worker: no mode at all');
  assert.deepEqual(props(delegateTool([], { write: true })).mode?.enum, ['read', 'write'], 'box off: unchanged');
  assert.deepEqual(props(delegateTool([], { write: true, box: 'Claude Code' })).mode?.enum, ['read', 'write'], 'code routes, the model does not pick');
  assert.ok(props(delegateTool([], { write: true, box: 'Claude Code' })).needs !== undefined);
  assert.deepEqual(props(delegateTool([], { box: 'Claude Code' })).needs, undefined, 'no box without write');
});

test('policy: a box delegate is write-class -- refused in plan mode, allowed otherwise', () => {
  const call = { tool: 'delegate', input: { mode: 'box', task: 'x' } };
  assert.equal(decide(call, { workDir: 'C:/w', scope: [], planOnly: true }).kind, 'deny');
  assert.equal(decide(call, { workDir: 'C:/w', scope: [] }).kind, 'allow');
});

test('the owner switch is a file in state: present = on (with a credential), absent = off', async (t) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'senka-box-on-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.equal(boxEnabled({ ANTHROPIC_API_KEY: 'a' }, dir), false);
  await writeFile(join(dir, 'box-on'), '');
  assert.equal(boxEnabled({ ANTHROPIC_API_KEY: 'a' }, dir), true);
  assert.equal(boxEnabled({}, dir), false, 'no credential, no box');
});

test('the work leaves the box only as a bundle file, and a worker that left branch "box" is refused by name', () => {
  const s = boxScript('claude', 10);
  assert.match(s, /git bundle create \/out\/box\.bundle "\$BOX_BASE\.\.box"/);
  assert.match(s, /symbolic-ref --quiet --short HEAD\)" != "box" \]; then .* exit 96/);
  assert.match(s, /git commit -q --no-verify .* \|\| \{ .* exit 97; \}/);
  assert.match(s, /exit 98/);
});

test('checks come from the repo\'s own scripts, run AFTER the bundle; MCP only when the door file exists; node_modules never committed', () => {
  assert.deepEqual(boxChecks(JSON.stringify({ scripts: { typecheck: 'tsc -b', test: 'vitest run', lint: 'eslint .' } })), ['typecheck', 'test']);
  assert.deepEqual(boxChecks(JSON.stringify({ scripts: { test: '' } })), []);
  assert.deepEqual(boxChecks('not json'), []);
  const s = boxScript('claude', 10, ['typecheck', 'test']);
  const bundle = s.indexOf('git bundle create');
  const tc = s.indexOf('npm run -s typecheck > /out/check-typecheck.log');
  assert.ok(bundle > 0 && tc > bundle, 'checks after the bundle: nothing they write rides out');
  assert.match(s, /echo \$\? > \/out\/check-test\.code/);
  assert.match(s, /\[ -f \/box\/mcp\.json \] && echo "--mcp-config \/box\/mcp\.json --strict-mcp-config"/);
  assert.ok(s.indexOf('echo node_modules >> .git/info/exclude') < s.indexOf('git add -A'));
  assert.doesNotMatch(boxScript('claude', 10), /npm run/, 'no node_modules, no checks');
});

test('the worker brief says what the box has: read-only node_modules, its checks, its MCP tools -- or that it has none', () => {
  const full = boxBrief({ nodeModules: 'ready', checks: ['typecheck'], door: { url: 'u', token: 'SECRET-TOKEN', pin: null, tools: ['mcp__x__list_a'] } });
  assert.match(full, /READ-ONLY/);
  // The owner's "new job = new branch" rules ride along in the system prompt;
  // the box overrides them for its own branch, in every brief.
  assert.match(boxBrief({ nodeModules: 'none', checks: [] }), /commit on the branch you are on, `box`.*Do not create, switch or delete branches/);
  assert.match(full, /npm run typecheck/);
  assert.match(full, /not yours to fix/);
  assert.match(full, /mcp__x__list_a/);
  assert.match(full, /needsApproval/);
  assert.ok(!full.includes('SECRET-TOKEN') && !full.includes('host.docker.internal'), 'neither the token nor Senka\'s address reaches the box');
  assert.match(boxBrief({ nodeModules: 'failed', checks: [] }), /could not be installed/);
  assert.match(boxBrief({ nodeModules: 'none', checks: [] }), /no MCP tools/);
});

test('the node_modules volume is named by image + package.json + lockfile: a changed lockfile is a new volume', () => {
  const a = nodeModulesVolume('img:1', '{}', 'lock-a');
  assert.match(a, /^senka-nm-[0-9a-f]{16}$/);
  assert.equal(a, nodeModulesVolume('img:1', '{}', 'lock-a'));
  assert.notEqual(a, nodeModulesVolume('img:1', '{}', 'lock-b'));
  assert.notEqual(a, nodeModulesVolume('img:2', '{}', 'lock-a'), 'a new image (new node) is a new install');
});

// ---- Codex on the ChatGPT subscription: head/hands -------------------------

/** A JWT-shaped token with the given exp (seconds); the signature is irrelevant here. */
function jwt(exp: number): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'none' })}.${b({ exp, sub: 'u' })}.sig-${'x'.repeat(40)}`;
}

async function codexHome(t: { after: (f: () => unknown) => void }, auth: unknown): Promise<string> {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'senka-codex-home-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  if (auth !== undefined) await writeFile(join(dir, 'auth.json'), typeof auth === 'string' ? auth : JSON.stringify(auth));
  return dir;
}

test('the Codex credential is the ChatGPT login with its REFRESH TOKEN REMOVED; an API-key login is never used', async (t) => {
  const exp = Math.floor(Date.now() / 1000) + 50 * 3600;
  const home = await codexHome(t, { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt(exp), access_token: jwt(exp), refresh_token: 'REFRESH-SECRET-1234567890', account_id: 'acc-1' }, last_refresh: '2026-10-01T00:00:00Z' });
  const c = codexCredential({ env: { CODEX_HOME: home } });
  assert.ok(c !== null);
  assert.equal(c.vendor, 'codex');
  assert.deepEqual(c.allow, ['chatgpt.com'], 'the head reaches only the subscription endpoint');
  assert.deepEqual(c.secrets, {}, 'nothing goes through the environment');
  assert.ok(c.login !== undefined && !c.login.includes('REFRESH-SECRET'), 'no refresh token in the copy');
  const l = JSON.parse(c.login) as { auth_mode: string; OPENAI_API_KEY: unknown; tokens: Record<string, unknown> };
  assert.equal(l.auth_mode, 'chatgpt');
  assert.equal(l.OPENAI_API_KEY, null);
  assert.equal(l.tokens['refresh_token'], '');
  assert.equal(l.tokens['account_id'], 'acc-1');
  assert.equal(c.expiresAt, exp * 1000);

  const apiKey = await codexHome(t, { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x', tokens: null });
  assert.equal(codexCredential({ env: { CODEX_HOME: apiKey } }), null, 'per-token billing is never the box');
  assert.equal(codexCredential({ env: { CODEX_HOME: await codexHome(t, undefined) } }), null, 'no login: not offered');
  assert.equal(codexCredential({ env: { CODEX_HOME: await codexHome(t, '{"auth_mode":"chat') } }), null, 'mid-rewrite: not offered, not guessed');
});

test('Codex login renewal: only inside the host Codex own 5-minute window, by the HOST Codex, and said loudly when it did not happen', async () => {
  const now = 1_000_000_000_000;
  const cred = (expiresAt: number) => ({ vendor: 'codex' as const, secrets: {}, vars: {}, allow: ['chatgpt.com'], label: 'Codex', login: '{}', expiresAt });
  let pings = 0;
  const ping = async () => {
    pings++;
    return { code: 0, err: '' };
  };
  const far = await renewCodexLoginIfDue(cred(now + 6 * 60_000), { now: () => now, ping, reread: () => null });
  assert.equal(far.cred?.expiresAt, now + 6 * 60_000, 'outside the window: untouched');
  assert.equal(pings, 0, 'and no request is made');
  // The login file changes only once the host's Codex has made its request.
  let onDisk = cred(now + 4 * 60_000);
  const renewingPing = async () => {
    await ping();
    onDisk = cred(now + 240 * 3600_000);
    return { code: 0, err: '' };
  };
  const renewed = await renewCodexLoginIfDue(cred(now + 4 * 60_000), { now: () => now, ping: renewingPing, reread: () => onDisk });
  assert.equal(pings, 1);
  assert.equal(renewed.cred?.expiresAt, now + 240 * 3600_000, 'the renewed copy is used');
  assert.match(renewed.cred === null ? '' : String(renewed.note), /renewed it/);
  const stuck = await renewCodexLoginIfDue(cred(now - 60_000), { now: () => now, ping: async () => ({ code: 1, err: `401 ${jwt(1)} expired` }), reread: () => cred(now - 60_000) });
  assert.equal(stuck.cred, null);
  assert.match(stuck.cred === null ? stuck.why : '', /has expired and Codex on this machine did not renew it \(request exit 1: 401 \[token removed\] expired\); run "codex login"/);
  const claude = { vendor: 'claude' as const, secrets: {}, vars: {}, allow: [], label: 'C' };
  assert.equal((await renewCodexLoginIfDue(claude, { ping })).cred, claude, 'other CLIs pass through');
  assert.match(codexTooShortWhy(30 * 60_000, now + 30 * 60_000, now), /Senka can renew it from .* UTC on -- try again then/);
  assert.match(codexTooShortWhy(3 * 60_000, now + 3 * 60_000, now), /Senka can renew it now -- try again/, 'never a time already past');
  const missing = await renewCodexLoginIfDue(cred(now + 60_000), { now: () => now, ping: async () => ({ code: -2, err: 'the Codex CLI was not found at X (set SENKA_CODEX_JS to its codex.js)' }), reread: () => cred(now + 60_000) });
  assert.match(missing.cred === null ? missing.why : '', /CLI was not found.*SENKA_CODEX_JS to its codex\.js\)\)$/, 'no "codex login" advice when the CLI is missing');
});

test('two boxes due for renewal at once: ONE refresh, the second reads what the first got', async () => {
  const now = 2_000_000_000_000;
  const mk = (expiresAt: number) => ({ vendor: 'codex' as const, secrets: {}, vars: {}, allow: ['chatgpt.com'], label: 'Codex', login: '{}', expiresAt });
  let current = mk(now + 60_000);
  let pings = 0;
  const ping = async () => {
    pings++;
    await new Promise((r) => setTimeout(r, 50));
    current = mk(now + 240 * 3600_000);
    return { code: 0, err: '' };
  };
  const [a, b] = await Promise.all([
    renewCodexLoginIfDue(mk(now + 60_000), { now: () => now, ping, reread: () => current }),
    renewCodexLoginIfDue(mk(now + 60_000), { now: () => now, ping, reread: () => current }),
  ]);
  assert.equal(pings, 1, 'never two refreshes racing on one refresh token');
  assert.equal(a.cred?.expiresAt, now + 240 * 3600_000);
  assert.equal(b.cred?.expiresAt, now + 240 * 3600_000);
});

test('ChatGPT apps traces: three independent sources, and only an exact "0" cache report is clean', () => {
  const clean = { cacheCount: '0', proxyLog: ['ALLOW chatgpt.com:443', 'DENY ab.chatgpt.com:443'], eventsJsonl: '{"type":"item.completed","item":{"type":"mcp_tool_call","server":"senka"}}' };
  assert.deepEqual(codexAppsTraces(clean), []);
  assert.match(codexAppsTraces({ ...clean, cacheCount: '3' }).join(), /3 apps tool cache file/);
  assert.match(codexAppsTraces({ ...clean, cacheCount: '' }).join(), /did not report/);
  assert.match(codexAppsTraces({ ...clean, cacheCount: 'garbage' }).join(), /unreadable apps cache report/, 'fails closed on odd content');
  assert.match(codexAppsTraces({ ...clean, proxyLog: ['DENY sdmntprwestus.oaiusercontent.com:443'] }).join(), /apps' CDN/);
  assert.match(codexAppsTraces({ ...clean, eventsJsonl: '{"item":{"type":"mcp_tool_call","server":"codex_apps"}}' }).join(), /codex_apps server/);
});

test('the Codex head config: everything that acts outside the box OFF, and the door only as a tokenless url', () => {
  const plain = codexHeadConfig();
  for (const f of ['apps', 'plugins', 'remote_plugin', 'browser_use', 'computer_use', 'image_generation', 'multi_agent', 'tool_suggest']) {
    assert.ok(CODEX_HEAD_FEATURES_OFF.includes(f as (typeof CODEX_HEAD_FEATURES_OFF)[number]), `${f} is in the off list`);
    assert.match(plain, new RegExp(`^${f} = false$`, 'm'), `${f} = false in the config`);
  }
  assert.match(plain, /^web_search = "disabled"$/m);
  assert.doesNotMatch(plain, /mcp_servers/, 'no door offered: no MCP server at all');
  const withDoor = codexHeadConfig({ doorUrl: 'http://senka-boxproxy-abc:3129/mcp' });
  assert.match(withDoor, /\[mcp_servers\.senka\]\nurl = "http:\/\/senka-boxproxy-abc:3129\/mcp"/);
  assert.doesNotMatch(withDoor, /token|bearer|command|args/i, 'the proxy holds the token; a url server starts no process');
  const head = codexHeadScript();
  assert.match(head, /no config\.toml; codex is not started without it.*exit 91/, 'never codex with the defaults');
  assert.match(head, /codex features list > \/hout\/features\.txt/);
  assert.match(head, /for f in apps plugins .*hooks workspace_dependencies; do if ! grep -Eq .*false.*exit 92/, 'a positive check BEFORE codex runs: every off feature must read false');
  assert.match(head, /known=" apply_patch_freeform .* write_stdin_approval "/);
  assert.match(head, /does not know \(\$n\).*exit 92/, 'a feature this Senka does not know stops the run (a new version, a new default-on surface)');
  assert.ok(head.indexOf('does not know') < head.indexOf('codex exec'));
  assert.ok(head.indexOf('features list') < head.indexOf('codex exec'));
  assert.ok(head.indexOf('config.toml') < head.indexOf('codex exec'));
  assert.match(head, /codex_apps_tools.*> \/hout\/apps-cache\.txt/, "Codex's own trace of ChatGPT apps is reported to the host");
  assert.match(head, /exit \$status$/, 'the head still ends with codex\'s own code');
});

test('the Codex HANDS serve commands and wait for the host to say the head is done; the head gets the login only by stdin', () => {
  const hands = boxScript('codex', 10, ['test']);
  assert.match(hands, /codex exec-server --listen ws:\/\/0\.0\.0\.0:7700/);
  assert.match(hands, /echo ready > \/out\/exec-server\.ready/, 'readiness is a file: the host cannot reach this network');
  assert.match(hands, /until \[ -f \/out\/head\.done \]/);
  assert.match(hands, /case "\$status" in ""\|\*\[!0-9\]\*\) status=99;; esac/, 'an unreadable verdict is never success');
  assert.ok(hands.indexOf('head.done') < hands.indexOf('git bundle create'), 'packed only after the head finished');
  assert.match(hands, /exit 95/, 'an exec-server that never came up is its own failure');
  assert.match(hands, /stopped while the head was working.*exit 94/, 'a server that dies mid-run ends the hands at once, nothing packed');
  assert.doesNotMatch(hands, /auth\.json|OPENAI|chatgpt/i, 'nothing of the login in the hands');
  const head = codexHeadScript();
  assert.match(head, /until \[ -f "\$HOME\/\.codex\/auth\.json" \]/);
  assert.match(head, /codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -o \/hout\/last\.txt .* - < \/box\/prompt\.md/);
  assert.doesNotMatch(head, /git /, 'the head never runs git (the worker writes the repo the head reads)');
});

test('the Codex head result: the last message is the report, usage sums every turn, and the EXIT CODE decides failure', () => {
  const ev = [
    JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'first' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, reasoning_output_tokens: 5 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done from events' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 1 } }),
    'not json',
  ].join('\n');
  const ok = parseCodexBoxResult(ev, 'done from -o\n', 0);
  assert.deepEqual(ok, { report: 'done from -o', usage: { inputTokens: 150, outputTokens: 16, cachedTokens: 40 }, usd: null, isError: false }, 'a transient Reconnecting error does not fail a run that finished');
  assert.equal(parseCodexBoxResult(ev, '', 0).report, 'done from events');
  const failed = parseCodexBoxResult(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }), '', 1);
  assert.equal(failed.isError, true);
  assert.match(String(failed.report), /usage limit reached/);
  const failedAfterTalk = parseCodexBoxResult(JSON.stringify({ type: 'turn.failed', error: { message: '401 expired' } }), 'I am almost done', 1);
  assert.match(String(failedAfterTalk.report), /^the Codex worker failed: 401 expired\n\(its last message: I am almost done\)/, 'the error leads; the model\'s words never pass as the reason');
  assert.equal(parseCodexBoxResult('', '', null).isError, true, 'an unread exit code is a failure');
  assert.equal(parseCodexBoxResult('', '', 0).usage, null, 'no turn reported: unmeasured, never 0');
});

test('an unusable Codex login says WHY -- and the reason never quotes the login file', async (t) => {
  const exp = Math.floor(Date.now() / 1000) + 50 * 3600;
  const why = async (auth: unknown) => readCodexLogin({ env: { CODEX_HOME: await codexHome(t, auth) } }).why;
  assert.match(await why(undefined), /not logged in/);
  assert.match(await why({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x' }), /"apikey", not ChatGPT/);
  assert.match(await why({ auth_mode: 'chatgpt', tokens: null }), /no access\/id token/);
  const half = `{"auth_mode":"chatgpt","tokens":{"access_token":"${jwt(exp)}`;
  const parseWhy = await why(half);
  assert.match(parseWhy, /could not be parsed \(SyntaxError\).*mid-rewrite/);
  assert.ok(!parseWhy.includes('eyJ') && !parseWhy.includes('access_token'), 'Node quotes JSON input in parse errors; the reason must not');
  assert.equal(readCodexLogin({ env: { CODEX_HOME: await codexHome(t, { auth_mode: 'chatgpt', tokens: { id_token: jwt(exp), access_token: jwt(exp) } }) } }).why, '');
});

test('a FAILED box run still tells the owner when cleanup left a container behind', async () => {
  const run = boxDelegateRun({
    credential: { vendor: 'codex', secrets: {}, vars: {}, allow: ['chatgpt.com'], label: 'Codex', login: '{}', expiresAt: 0 },
    stateDir: 'X',
    runner: async (): Promise<BoxResult> => ({ ok: false, why: 'the Codex head did not start: boom', proxyLog: [], notes: ['other note', 'box cleanup incomplete -- remove by hand: container senka-box-head-1 (holds a copy of the ChatGPT login): busy'] }),
  });
  const r = await run({ ctx: { workDir: 'W' }, task: 't', system: 's' });
  assert.equal(r.ok, false);
  assert.match(r.report, /the Codex head did not start: boom/);
  assert.match(r.report, /holds a copy of the ChatGPT login/);
  assert.doesNotMatch(r.report, /other note/);
});

test('Codex joins the box only with its OWN switch (state/box-codex or SENKA_BOX_CODEX=1) and a login; without it nothing changes', async (t) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const state = await mkdtemp(join(tmpdir(), 'senka-box-codex-on-'));
  t.after(() => rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const fake = { vendor: 'codex' as const, secrets: {}, vars: {}, allow: ['chatgpt.com'], label: 'Codex (ChatGPT subscription)', login: '{}', expiresAt: Date.now() + 99 * 3600_000 };
  const login = () => fake;
  const claude = { ANTHROPIC_API_KEY: 'a' };
  assert.deepEqual(boxCredentials(claude, state, login).map((c) => c.vendor), ['claude'], 'switch off: exactly today');
  await writeFile(join(state, 'box-on'), '');
  assert.equal(boxEnabled({}, state, login), false, 'box on, Codex not switched on, no Claude credential: no box');
  await writeFile(join(state, 'box-codex'), '');
  assert.deepEqual(boxCredentials(claude, state, login).map((c) => c.vendor), ['claude', 'codex'], 'Claude stays the default');
  assert.equal(boxEnabled({}, state, login), true, 'Codex alone is enough for the box');
  assert.equal(boxEnabled({}, state, () => null), false, 'switched on but no login: no box');
  assert.equal(boxCredentialFor('codex', claude, state, login)?.vendor, 'codex');
  assert.equal(boxCredentialFor(undefined, claude, state, login)?.vendor, 'claude');
  assert.equal(boxCredentialFor('codex', claude, state, () => null), null, 'asked for Codex, none: null, never Claude instead');
  assert.deepEqual(boxCredentials({ ...claude, SENKA_BOX_CODEX: '1' }, undefined, login).map((c) => c.vendor), ['claude', 'codex']);
});

test('a Codex run is refused BEFORE Docker when the login would expire during it, or cannot be read', async () => {
  const base = { worktree: 'W', stateDir: 'S', task: 't', system: 's', docker: 'docker-that-must-not-be-called' };
  const cred = (expiresAt: number | null, login = '{}') => ({ vendor: 'codex' as const, secrets: {}, vars: {}, allow: ['chatgpt.com'], label: 'Codex', login, expiresAt });
  const soon = await runBox({ ...base, credential: cred(Date.now() + 20 * 60_000) });
  assert.equal(soon.ok, false);
  assert.match(soon.ok ? '' : soon.why, /expires in \d+ min/);
  const unknown = await runBox({ ...base, credential: cred(null) });
  assert.match(unknown.ok ? '' : unknown.why, /expiry could not be read/);
  const none = await runBox({ ...base, credential: cred(Date.now() + 99 * 3600_000, '') });
  assert.match(none.ok ? '' : none.why, /no ChatGPT login/);
});

test('a run that ended on max turns is an error with its reason, even without is_error', () => {
  const r = parseClaudeResult(JSON.stringify({ subtype: 'error_max_turns', usage: { input_tokens: 1, output_tokens: 1 } }));
  assert.equal(r.isError, true);
  assert.equal(r.report, 'the worker stopped: error_max_turns');
  assert.equal(parseClaudeResult(JSON.stringify({ subtype: 'success', result: 'ok' })).isError, false);
});

test('Kimi and DeepSeek run in the box as themselves: own CLI, own key, own endpoint only, and only behind their own switch', async (t) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const kimi = kimiBoxCredential({ KIMI_CODING_API_KEY: 'k-secret' })!;
  assert.equal(kimi.vendor, 'kimi');
  assert.deepEqual(kimi.allow, ['api.kimi.com']);
  assert.deepEqual(Object.keys(kimi.secrets), ['KIMI_MODEL_API_KEY'], 'the key travels as a secret');
  assert.ok(!Object.values(kimi.vars).includes('k-secret'));
  assert.equal(kimi.vars['KIMI_MODEL_BASE_URL'], 'https://api.kimi.com/coding/v1');
  assert.equal(kimi.model, 'kimi-for-coding-highspeed', 'the 256k rung, never the 1M k3 by default');
  const ds = deepseekBoxCredential({ DEEPSEEK_API_KEY: 'm-secret' })!;
  assert.equal(ds.vendor, 'deepseek');
  assert.deepEqual(ds.allow, ['api.deepseek.com']);
  assert.deepEqual(Object.keys(ds.secrets), ['SENKA_DSH_API_KEY']);
  for (const c of [kimi, ds]) {
    assert.ok(!Object.keys({ ...c.vars, ...c.secrets }).some((k) => k.startsWith('ANTHROPIC') || k.startsWith('CLAUDE')), 'nothing of Claude Code behind them');
  }
  assert.equal(kimiBoxCredential({}), null);
  assert.equal(deepseekBoxCredential({ KIMI_CODING_API_KEY: 'k' }), null);

  const state = await mkdtemp(join(tmpdir(), 'senka-box-own-'));
  t.after(() => rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const keys = { KIMI_CODING_API_KEY: 'k', DEEPSEEK_API_KEY: 'm' };
  assert.deepEqual(boxCredentials(keys, state, () => null), [], 'keys alone put no plan in the box');
  await writeFile(join(state, 'box-on'), '');
  assert.equal(boxEnabled(keys, state, () => null), false);
  await writeFile(join(state, 'box-kimi'), '');
  assert.deepEqual(boxCredentials(keys, state, () => null).map((c) => c.vendor), ['kimi']);
  await writeFile(join(state, 'box-deepseek'), '');
  assert.deepEqual(boxCredentials({ ...keys, ANTHROPIC_API_KEY: 'a' }, state, () => null).map((c) => c.vendor), ['claude', 'kimi', 'deepseek'], 'Claude stays the default');
  assert.equal(boxCredentialFor('deepseek', keys, state, () => null)?.vendor, 'deepseek');
  assert.equal(boxCredentialFor('kimi', { DEEPSEEK_API_KEY: 'm' }, state, () => null), null, 'asked for Kimi without its key: null, never another vendor');
  assert.deepEqual(boxCredentials({ ...keys, SENKA_BOX_KIMI: '1' }, undefined, () => null).map((c) => c.vendor), ['kimi']);
});

test('the Kimi and DeepSeek box scripts run their own CLI with every tool, never Claude Code', () => {
  const k = boxScript('kimi', 60);
  assert.match(k, /node \/box\/kimi-prompt\.mjs "\$\(command -v kimi\)" \/box\/prompt\.md > \/out\/result\.json/);
  const d = boxScript('deepseek', 60);
  assert.match(d, /dsh --profile headless --patch \/box\/dsh-patch\.json < \/box\/prompt\.md > \/out\/result\.json/);
  for (const s of [k, d]) {
    assert.doesNotMatch(s, /claude -p/);
    assert.match(s, /git bundle create/, 'the same tail brings the work out');
  }
});

test('the Kimi box launcher hands off a 160 KiB brief intact and preserves the CLI exit', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'senka-kimi-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const brief = join(dir, 'large prompt.md');
  const entry = join(dir, 'fake Kimi.mjs');
  const input = 'čćž\n${cwd} and $(literal)\r\n'.repeat(7_000) + '\n\n';
  assert.ok(Buffer.byteLength(input) >= 160 * 1024);
  await writeFile(brief, input, 'utf8');
  await writeFile(entry, [
    "import assert from 'node:assert/strict';",
    "assert.equal(process.argv[2], '-p');",
    "assert.deepEqual(process.argv.slice(4), ['--output-format', 'stream-json']);",
    'process.stdout.write(process.argv[3]);',
    'process.exitCode = 7;',
  ].join('\n'), 'utf8');
  const launcher = fileURLToPath(new URL('../runners/box/kimi-prompt.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [launcher, entry, brief], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(run.status, 7, run.stderr);
  assert.equal(run.stdout, input);
});

test('the Kimi and DeepSeek streams are read for the answer and usage; a failed run is an error', () => {
  const kimiOut = [
    '{"role":"assistant","content":"working","usage":{"prompt_tokens":100,"completion_tokens":5}}',
    '{"role":"tool","tool_call_id":"1","content":"ok"}',
    '{"role":"assistant","content":"Done: fixed it.","usage":{"prompt_tokens":120,"completion_tokens":7,"cached_tokens":90}}',
  ].join('\n');
  assert.deepEqual(parseStreamBoxResult('kimi', kimiOut, 0), { report: 'Done: fixed it.', usage: { inputTokens: 220, outputTokens: 12, cachedTokens: 90 }, usd: null, isError: false });
  assert.equal(parseStreamBoxResult('kimi', kimiOut, 1).isError, true, 'a non-zero exit is an error');
  assert.equal(parseStreamBoxResult('kimi', 'provider.auth_error: 401', 1).report, null);
  const dsOut = [
    '{"type":"session","id":"s"}',
    '{"type":"status","phase":"step_end","usage":{"inputTokens":50,"outputTokens":4}}',
    '{"type":"status","phase":"turn_end","reason":{"kind":"completed"}}',
    '{"type":"final","text":"All done."}',
  ].join('\n');
  assert.deepEqual(parseStreamBoxResult('deepseek', dsOut, 0), { report: 'All done.', usage: { inputTokens: 50, outputTokens: 4, cachedTokens: 0 }, usd: null, isError: false });
  const failed = dsOut.replace('"completed"', '"error"').replace('All done.', '');
  const f = parseStreamBoxResult('deepseek', failed, 0);
  assert.equal(f.isError, true);
  assert.equal(f.report, 'the worker stopped: error');
});
