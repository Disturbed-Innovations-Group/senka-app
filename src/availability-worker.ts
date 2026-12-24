/** Persistent owner of executable discovery, subscription checks and the agy gate. */
import { parentPort, workerData } from 'node:worker_threads';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { serveWorker } from './worker-rpc.ts';
import { commandCandidate, cliUnavailableWhy } from './cli-command.ts';
import { runQuiet, codexVerdict, agyVerdict, childEnv, agyEnv, loginChecks } from './cli-provider.ts';
import { prepareAgyHome } from './agy.ts';
import { claudeVerdict } from './local-signin.ts';
import { parseAgyModels } from './models.ts';
import type { AvailabilityInput, CheckResult } from './availability-service.ts';

if (parentPort === null) throw new Error('availability-worker: no parent port');
serveWorker(parentPort, async (raw) => {
  const input = raw as AvailabilityInput;
  // The parent sends its current environment; workers otherwise keep their
  // startup copy, including old test paths and old profile configuration.
  const env = input.env;
  const home = env['SENKA_AGY_HOME'] || join(env['LOCALAPPDATA'] ?? join(env['USERPROFILE'] ?? '.', 'AppData', 'Local'), 'senka', 'agy-home');
  if (input.operation === 'prepare') return prepareAgyHome(home);
  const until = performance.now() + Number(workerData?.testCheckStallMs ?? 0);
  while (performance.now() < until) { /* synchronous stall at the actual check boundary */ }
  const bin = commandCandidate(input.kind, env);
  if (bin === null) return { state: 'unavailable', why: cliUnavailableWhy(input.kind, env) } satisfies CheckResult;
  try { await access(bin.pre[0] ?? bin.cmd); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'unavailable', why: cliUnavailableWhy(input.kind, env) } satisfies CheckResult;
    return { state: 'unknown', why: `executable discovery did not answer: ${String(e)}` } satisfies CheckResult;
  }
  // Kimi's and DeepSeek's keys come from Senka (kimi-live.ts, dsh-live.ts): installed is ready.
  if (input.kind === 'kimi' || input.kind === 'dsh' || (bin.fake && workerData?.testCheckFake !== true)) return { state: 'ready', why: '', command: bin } satisfies CheckResult;
  if (input.kind === 'claude') {
    // Its own sign-in, asked in the step's environment, so a signed-out Claude offers "connect" before a turn fails (local-signin.ts).
    const r = await runQuiet(bin.cmd, [...bin.pre, 'auth', 'status'], childEnv('claude-check', env), Number(workerData?.testCheckTimeoutMs ?? loginChecks.codexTimeoutMs));
    const v = claudeVerdict(r);
    return { state: v.ok ? 'ready' : v.transient ? 'unknown' : 'unavailable', why: v.why, command: bin } satisfies CheckResult;
  }
  let checkEnv = childEnv('gpt-5.6-sol', env);
  if (input.kind === 'agy') {
    try { prepareAgyHome(home); }
    catch (e) { return { state: 'unknown', why: `agy gate preparation failed: ${String(e)}`, command: bin } satisfies CheckResult; }
    // The same builder the step uses, so the check asks about the profile the step will run in.
    checkEnv = agyEnv('gemini-4-hydrogen-low', home, env);
  }
  const codex = input.kind === 'codex';
  const result = await runQuiet(
    bin.cmd,
    [...bin.pre, ...(codex ? loginChecks.codexArgs : loginChecks.agyArgs)],
    checkEnv,
    Number(workerData?.testCheckTimeoutMs ?? (codex ? loginChecks.codexTimeoutMs : loginChecks.agyTimeoutMs)),
  );
  const verdict = input.kind === 'codex' ? codexVerdict(result) : agyVerdict(result);
  const models = !codex && verdict.ok && result.code === 0 && !result.timedOut ? parseAgyModels(result.stdout) : undefined;
  return { state: verdict.ok ? 'ready' : verdict.transient ? 'unknown' : 'unavailable', why: verdict.ok ? '' : verdict.why, command: bin, ...(models ? { models } : {}) } satisfies CheckResult;
});
