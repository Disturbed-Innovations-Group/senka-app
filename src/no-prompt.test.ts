/**
 * A worker never waits on input nobody types (no-prompt.ts), and the person's
 * message reaches it at once (agent-loop.ts messageWaiting). Measured case:
 * 2026-10-27, Kimi, seven psql calls x 10 minutes waiting for a password.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TIMEOUT_HINT, promptRefusal } from './no-prompt.ts';
import { StallGuard, commandKind } from './stall-guard.ts';
import { execute } from './tools.ts';
import { findBash } from './shell.ts';
import { runAgentLoop, STOPPED_FOR_MESSAGE, NOT_RUN_FOR_MESSAGE } from './agent-loop.ts';
import type { Message, Provider, Turn } from './providers.ts';

const noBash = findBash() === null;

test('1: the two measured ways to an empty database URL are refused before running', () => {
  // Kimi's (b): bash expands "$env" to nothing inside double quotes.
  assert.match(promptRefusal('powershell -File scripts/secrets.ps1 run -Keys DB -- psql "$env:DATABASE_URL_PROD" -w -c "select 1"') ?? '', /single quotes/);
  // Single quotes reach PowerShell intact -- but psql there must not prompt.
  assert.match(promptRefusal("powershell -File scripts/secrets.ps1 run -Keys DB -- psql '$env:DATABASE_URL_PROD' -c 'select 1'") ?? '', /Add -w/);
  assert.equal(promptRefusal("powershell -File scripts/secrets.ps1 run -Keys DB -- psql '$env:DATABASE_URL_PROD' -w -c 'select 1'"), null);
  // Controls: nothing else is touched.
  assert.equal(promptRefusal('grep -n psql scripts/secrets.ps1'), null);
  assert.equal(promptRefusal("echo '$env:PATH'"), null);
  assert.equal(promptRefusal("cat > a.ps1 <<'EOF'\nWrite-Output \"$env:USERNAME\"\nEOF\npowershell -File a.ps1"), null);
  assert.equal(promptRefusal('npm test'), null);
});

test('2: psql with an empty address fails at once, also from a script the command runs', { skip: noBash }, async () => {
  const ctx = { workDir: process.cwd(), scope: [], autoApprove: true };
  const t0 = Date.now();
  // Kimi's (a): the URL variable unset, psql called from a child bash.
  const r = await execute({ tool: 'bash', input: { command: 'unset NOPE PGHOST PGSERVICE; bash -c \'psql "$NOPE" -c "select 1"\'' } }, ctx);
  const ms = Date.now() - t0;
  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /psql was not run: it got no database address/);
  assert.ok(ms < 10_000, `answered in ${ms} ms, not at the shell's limit`);
});

test('3: the same timeout twice ends the run; a bg_wait timeout does not', () => {
  const hung = 'ERROR: timed out after 60000 ms; process tree killed\n(no output)';
  const g = new StallGuard(0);
  g.onResult(false, hung);
  assert.equal(g.tick(1).fail, undefined, 'once is a timeout, not a stall');
  g.onResult(false, hung.replace('60000', '600000'));
  const fail = g.tick(2).fail ?? '';
  assert.match(fail, /ran into their time limit 2 times/);
  // b73b4511 (Kimi): two DIFFERENT whole-disk grep -r timed out; the ending must not claim one command and a password only.
  assert.doesNotMatch(fail, /the same command/);
  assert.match(fail, /grep -r/);
  assert.match(TIMEOUT_HINT, /grep tool[\s\S]*--exclude-dir=node_modules/);

  const h = new StallGuard(0);
  for (let i = 0; i < 3; i++) h.onResult(false, 'ERROR: x: timed out after 60 s without /ready/; still running');
  assert.equal(h.tick(1).fail, undefined);
});

test('3a: two different commands at their limit, both opening with `date`, are not one stuck command (session ba919010)', () => {
  // Ended 2026-12-14 on a machine at 100% CPU: two healthy look-ups, 76 min and 26 finished
  // commands apart, were one "failure" only because each had printed the date.
  const hung = (at: string): string => `ERROR: timed out after 600000 ms; process tree killed\n14 Dec 2026 ${at}\n\nhint`;
  const find = "date; S=/c/senka/state; for j in $(find $S/merges -maxdepth 1 -name '*.json' -mmin -120); do echo \"$j\"; done";
  const ls = 'date; cd /c/senka/state/bg; for f in $(ls -t bg-*.log | head -10); do timeout 5 head -1 $f; done';
  const g = new StallGuard(0);
  g.onResult(false, hung('16:25:04'), find);
  assert.equal(g.tick(1).fail, undefined);
  g.onResult(false, hung('17:41:11'), ls);
  assert.equal(g.tick(2).fail, undefined, 'a different command is not the same one again');
  // The same kind of command again still ends the run at two ...
  g.onResult(false, hung('17:52:00'), 'date; ls -t /c/senka/state/bg | head -3');
  assert.match(g.tick(3).fail ?? '', /ran into their time limit/);
  // ... and different ones do not go on for ever.
  const h = new StallGuard(0);
  for (const [i, cmd] of [find, ls, 'date; cat x'].entries()) {
    h.onResult(false, hung(`16:0${i}:00`), cmd);
    assert.equal(h.tick(i).fail, undefined);
  }
  h.onResult(false, hung('16:09:00'), 'date; git status');
  assert.match(h.tick(4).fail ?? '', /ran into their time limit 4 times/);
});

test('3a: the measured stuck pairs are still one kind of command', () => {
  // b73b4511: two whole-tree greps; dd26a8f9: one probe, the second time through another redirect.
  assert.equal(commandKind('grep -ri "leja" /c/repos/fable/ 2>/dev/null | head -20; ls /c/repos/fable/'), 'grep');
  assert.equal(commandKind('grep -ri "leja" /c/repos/stvorio-wt/ --include="*.ts" | grep -v node_modules'), 'grep');
  assert.equal(commandKind('cd /c/wt && PROBE_TASK=fix powershell -NoProfile -Command "& x.ps1" > /tmp/a.log 2>&1; grep x /tmp/a.log'), 'powershell');
  assert.equal(commandKind('A="b c"; h=$(git rev-parse HEAD)'), 'git');
  assert.equal(commandKind('timeout -k 5 90 /usr/bin/psql.exe -c x'), 'psql');
  assert.equal(commandKind('for s in a b; do echo "== $s"; ls -la x; done'), 'ls');
});

test('3b: bash refuses run_in_background at once and names bg_start; a timeout names bg_start too', { skip: noBash }, async () => {
  // Measured 2026-10-28 (dd26a8f9, Kimi): the flag was dropped and the probe sat out 10 minutes again.
  const ctx = { workDir: process.cwd(), scope: [], autoApprove: true };
  const t0 = Date.now();
  const r = await execute({ tool: 'bash', input: { command: 'sleep 30', run_in_background: true } }, ctx);
  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /no run_in_background[\s\S]*bg_start/);
  assert.ok(Date.now() - t0 < 5_000, 'refused before running, not after the sleep');
  assert.match(TIMEOUT_HINT, /bg_start/);
});

/** One bash call that would run 30 s, then a second call in the same step. */
function sleeper(id: string): { provider: Provider; seen: Message[][] } {
  const seen: Message[][] = [];
  const provider: Provider = {
    id,
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      if (seen.length === 1) {
        return {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'bash', input: { command: 'sleep 30' } },
            { id: 'c2', name: 'bash', input: { command: 'echo second' } },
          ],
          stop: 'tools',
        };
      }
      return { text: messages.some((m) => m.role === 'user' && m.content === 'STOP, answer me') ? 'answered' : 'missed', toolCalls: [], stop: 'end' };
    },
  };
  return { provider, seen };
}

for (const id of ['kimi', 'deepseek']) {
  // todo: fails on development too, without the step-budget fix (measured 2026-11-20); owner deferred it -- TODO -458.
  test(`4: a message from the person kills the running command at once (${id})`, { skip: noBash, todo: 'fails on development too; deferred to TODO -458' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-noprompt-'));
    const { provider } = sleeper(id);
    let pending: Message[] = [];
    let sentAt = 0;
    setTimeout(() => {
      sentAt = Date.now();
      pending = [{ role: 'user', content: 'STOP, answer me' }];
    }, 1_500).unref();
    let resultAt = 0;
    const out = await runAgentLoop({
      provider,
      ctx: { workDir: dir, scope: [], autoApprove: true },
      system: 'test',
      task: 'run it',
      messageWaiting: () => pending.length > 0,
      takeInbox: async () => {
        const got = pending;
        pending = [];
        return got;
      },
      onEvent: (e) => {
        if (e.type === 'result' && e.callId === 'c1') resultAt = Date.now();
      },
    });
    const ms = resultAt - sentAt;
    assert.equal(out.report, 'answered', 'the worker got the message on its next step');
    const results = out.messages.filter((m) => m.role === 'tool');
    assert.equal(results.find((m) => m.toolCallId === 'c1')?.content, `ERROR: ${STOPPED_FOR_MESSAGE}`);
    assert.equal(results.find((m) => m.toolCallId === 'c2')?.content, `ERROR: ${NOT_RUN_FOR_MESSAGE}`);
    console.log(`${id}: message -> command killed and answered in ${ms} ms`);
    // ~250 ms poll + Windows tree-kill confirmation (~1.2 s, proc.ts killTree); slack for a loaded machine.
    assert.ok(ms < 5_000, `killed ${ms} ms after the message, not after the 30 s sleep`);
  });
}
