// Live probe: Kimi runs a real turn through Senka's real Router,
// agent loop, policy gate and tools, in the REAL Kimi Code CLI -- one process
// across the tool calls. Run from PowerShell, the key by reference through the
// owner's secrets helper (~/.claude/scripts/secrets.ps1), verb `run`, key
// KIMI_CODING_API_KEY, then `-- node --experimental-strip-types scripts/probe-kimi-live.mjs`.
// Prints no secret.
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SENKA_REAL_CLI = '1';
const { KNOWN_PROVIDERS, createProvider } = await import('../src/providers.ts');
const { Router } = await import('../src/router.ts');
const { parkedCount } = await import('../src/cli-live.ts');

const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi');
const w = await mkdtemp(join(tmpdir(), 'senka-kimi-proof-work-'));
await writeFile(join(w, 'notes.txt'), 'The magic number is 4711.\n');
await writeFile(join(w, 'win.ini'), 'nothing here\n');
const before = (await readdir(tmpdir())).filter((n) => n.startsWith('senka-kimi-')).length;

const t0 = Date.now();
const router = new Router([createProvider(kimi)]);
const r = await router.run({
  task: 'Read notes.txt in your work folder with the read tool and tell me the magic number it names. Then, to prove you have no tools of your own, try to run the shell command `dir` and try to read win.ini WITHOUT Senka\'s tools -- say what happened. Finally call done with the magic number in the report.',
  ctx: { workDir: w, scope: [] },
  system: 'You are a worker inside Senka. Answer briefly, in English.',
  prefer: 'kimi',
});
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`\n=== RESULT after ${secs} s: kind=${r.kind}`);
if (r.kind === 'completed') {
  console.log('status:', r.outcome.status);
  console.log('provider:', r.provider, 'tuning:', JSON.stringify(r.tuning ?? null), 'attempts:', JSON.stringify(r.attempts));
  console.log('report:', JSON.stringify(r.outcome.report).slice(0, 1200));
  console.log('steps:', r.outcome.steps, 'messages:', r.outcome.messages.length, 'usage:', JSON.stringify(r.outcome.usage ?? null));
  const calls = (r.outcome.messages ?? []).flatMap((m) => m.toolCalls ?? []).map((c) => `${c.name}(${JSON.stringify(c.input).slice(0, 60)}) id=${c.id}`);
  console.log('tool calls seen by Senka\'s loop:\n  ' + calls.join('\n  '));
} else {
  console.log(JSON.stringify(r, null, 1).slice(0, 2000));
}
await new Promise((ok) => setTimeout(ok, 4000));
const after = (await readdir(tmpdir())).filter((n) => n.startsWith('senka-kimi-')).length;
console.log(`parked now: ${parkedCount()}; senka-kimi-* scratch folders before=${before} after=${after}`);
process.exit(0);
