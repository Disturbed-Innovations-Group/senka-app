/**
 * Stop ends a turn NOW, including a model that is still thinking.
 *
 * Until 2026-09-25 Stop was checked only before the model was asked and
 * between tool calls. The model's own answer -- a CLI step that thinks for
 * minutes -- was waited out in full while the panel said "stopping after this
 * step". The owner: "I want it to stop now."
 *
 * These pin both halves: the loop stops WAITING at once (even for a provider
 * that ignores the signal), and a CLI step is actually KILLED rather than
 * left spending the subscription in the background.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runAgentLoop, untilStopped } from './agent-loop.ts';
import { cliProvider } from './cli-provider.ts';
import type { Provider, ProviderConfig, Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';

async function workspace(): Promise<PolicyContext> {
  return { workDir: await mkdtemp(join(tmpdir(), 'senka-stopnow-')), scope: [] };
}

const base = { system: 's', task: 'think for a long time' };

test('Stop during the model call ends the turn at once and aborts the call', async () => {
  let seen: AbortSignal | undefined;
  const provider: Provider = {
    id: 'slow',
    capabilities: ['write'],
    // Answers only when aborted -- i.e. a model that would think forever.
    send(_m, _t, _s, signal): Promise<Turn> {
      seen = signal;
      // Stop is pressed while the model is thinking -- from inside the call,
      // not by a 100 ms timer that under load fired before send() was reached
      // and left `seen` empty (TODO -155).
      stop = true;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };

  let stop = false;
  const started = Date.now();
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider, shouldStop: () => stop });
  const took = Date.now() - started;

  assert.equal(out.status, 'stopped');
  assert.ok(took < 2000, `stopped within a poll, not after the model: ${took} ms`);
  assert.equal(seen?.aborted, true, 'the provider was told to cancel');
  // Nothing half-finished was kept: no assistant turn with unanswered calls.
  assert.equal(out.messages.some((m) => m.role === 'assistant'), false);
});

test('a provider that IGNORES the signal still cannot hold the turn', async () => {
  const provider: Provider = {
    id: 'deaf',
    capabilities: ['write'],
    send(): Promise<Turn> {
      stop = true; // pressed mid-call, as above
      return new Promise(() => {}); // never settles, never listens
    },
  };
  let stop = false;
  const started = Date.now();
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider, shouldStop: () => stop });
  assert.equal(out.status, 'stopped');
  assert.ok(Date.now() - started < 2000, 'the wait is raced, not trusted to the provider');
});

test('untilStopped: a value or a failure that arrives BEFORE Stop is passed on unchanged', async () => {
  const ok = await untilStopped(async () => 42, () => false);
  assert.deepEqual(ok, { stopped: false, value: 42 });

  await assert.rejects(
    untilStopped(async () => {
      throw new Error('vendor said no');
    }, () => false),
    /vendor said no/,
    'a real failure is not swallowed as a stop',
  );

  // No stop question at all: plain await, as for a caller with no Stop button.
  assert.deepEqual(await untilStopped(async () => 'x', undefined), { stopped: false, value: 'x' });
});

test('untilStopped: already stopped means the work is never started', async () => {
  let ran = false;
  const r = await untilStopped(async () => {
    ran = true;
  }, () => true);
  assert.equal(r.stopped, true);
  assert.equal(ran, false);
});

test('an aborted CLI step is KILLED, not left thinking in the background', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-stopnow-cli-'));
  const pidFile = join(dir, 'pid');
  const fake = join(dir, 'fake-cli.mjs');
  // Writes its pid, then thinks forever.
  await writeFile(
    fake,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
  );

  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = fake;
  try {
    const cfg = { id: 'claude', label: 'Claude', capabilities: ['write'] } as unknown as ProviderConfig;
    const p = cliProvider(cfg, 'claude', 'claude-opus-5-5', undefined, 60_000);
    const abort = new AbortController();
    const call = p.send([{ role: 'user', content: 'hi' }], [], 's', abort.signal);

    // Wait until the child is really running.
    let pid = 0;
    for (let i = 0; i < 100 && pid === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
    }
    assert.ok(pid > 0, 'the stand-in CLI started');

    const started = Date.now();
    abort.abort();
    await assert.rejects(call, /stopped by you/);
    assert.ok(Date.now() - started < 5000, 'the step ended promptly');

    // And the process is gone -- signal 0 only asks whether it exists.
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `pid ${pid} is still running after Stop`);
  } finally {
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
    else process.env['SENKA_FAKE_CLI_JS'] = saved;
  }
});
