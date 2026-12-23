/**
 * The fake Kimi CLI's harness, shared by kimi-live.test.ts and the
 * Windows-only kimi-media.test.ts: runs `fn` with fake-kimi-live.mjs standing
 * in for the CLI and returns what each started process logged.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-kimi-live.mjs');

export interface Plan {
  readonly messages: readonly (readonly { name: string; input: unknown }[])[];
  readonly text: string;
  readonly own?: string;
  readonly usage?: { inputOther?: number; output?: number; inputCacheRead?: number; inputCacheCreation?: number };
}

export async function withLive(plans: readonly Plan[], fn: () => Promise<void>): Promise<{ starts: { argv: string[]; agent: string; env: Record<string, string>; config?: string }[]; results: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-kimi-live-'));
  const log = join(dir, 'log.jsonl');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'plans.json'), JSON.stringify(plans));
  const saved = { js: process.env['SENKA_FAKE_KIMI_JS'], log: process.env['FAKE_KIMI_LOG'], plans: process.env['FAKE_KIMI_PLANS'], key: process.env['KIMI_CODING_API_KEY'] };
  process.env['SENKA_FAKE_KIMI_JS'] = FAKE;
  process.env['FAKE_KIMI_LOG'] = log;
  process.env['FAKE_KIMI_PLANS'] = join(dir, 'plans.json');
  process.env['KIMI_CODING_API_KEY'] = 'test-key';
  try {
    await fn();
  } finally {
    for (const [k, v] of [['SENKA_FAKE_KIMI_JS', saved.js], ['FAKE_KIMI_LOG', saved.log], ['FAKE_KIMI_PLANS', saved.plans], ['KIMI_CODING_API_KEY', saved.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const lines = readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as { start?: number; argv?: string[]; agent?: string; env?: Record<string, string>; config?: string; result?: string });
  return {
    starts: lines.filter((l) => l.start !== undefined).map((l) => ({ argv: l.argv!, agent: l.agent!, env: l.env!, ...(l.config !== undefined ? { config: l.config } : {}) })),
    results: lines.filter((l) => l.result !== undefined).map((l) => l.result!),
  };
}

