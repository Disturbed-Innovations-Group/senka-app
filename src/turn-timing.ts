/**
 * Where one turn's wall time went: the model, the proof gate, tests, waiting, other tools.
 *
 * Measured 2026-10-23 over 836 turns: 33 % of the time was the proof behind
 * `done`, 21 % bash (most of it test runs), 16 % bg_wait, and the model itself
 * only ~26 %. That was a one-off script over the session logs; this records
 * the same split on every outcome, so each speed-up is measured, not promised.
 *
 * Read from the turn's own records -- a tool record and the result with the
 * same callId give that call's duration. Calls without a callId (records
 * before 2026-09-19) cannot be paired and count as model time.
 */

import type { Record_ } from './state.ts';

export interface TurnTiming {
  readonly wallMs: number;
  /** What is left once every tool call is taken out: the model thinking and writing. */
  readonly modelMs: number;
  /** The proof behind `done` (the gate runs inside that call). */
  readonly proofMs: number;
  /** Test suites and typechecks the worker ran itself through bash. */
  readonly testsMs: number;
  /** bg_wait, sleep and waiting on another session. */
  readonly waitMs: number;
  /** Every other tool call. */
  readonly toolsMs: number;
}

const TESTS = /proof\.ps1|npm (run )?test|node --test|\btsc\b|npm run typecheck|vitest|playwright/;
const WAIT_TOOLS = new Set(['bg_wait', 'senka_wait', 'mcp__senka__senka_wait']);

function bucket(name: string, input: unknown): 'proof' | 'tests' | 'wait' | 'tools' {
  if (name === 'done') return 'proof';
  if (WAIT_TOOLS.has(name)) return 'wait';
  if (name === 'bash') {
    const cmd = String((input as { command?: unknown } | null)?.command ?? '');
    if (TESTS.test(cmd)) return 'tests';
    if (/^\s*(sleep|timeout)\b/.test(cmd)) return 'wait';
  }
  return 'tools';
}

/**
 * The split for the records from `start` (the turn's first record) to `endMs`.
 * Parallel calls overlap; their sum is capped at the wall time so the model's
 * share never goes negative.
 */
export function turnTiming(records: readonly Record_[], startMs: number, endMs: number): TurnTiming {
  const wallMs = Math.max(0, endMs - startMs);
  const open = new Map<string, { at: number; b: ReturnType<typeof bucket> }>();
  const sum = { proof: 0, tests: 0, wait: 0, tools: 0 };
  for (const r of records) {
    const at = Date.parse(r.at);
    if (!Number.isFinite(at) || at < startMs || at > endMs) continue;
    if (r.t === 'tool' && r.callId !== undefined) open.set(r.callId, { at, b: bucket(r.name, r.input) });
    else if (r.t === 'result' && r.callId !== undefined) {
      const o = open.get(r.callId);
      if (o === undefined) continue;
      open.delete(r.callId);
      sum[o.b] += Math.max(0, at - o.at);
    }
  }
  const used = sum.proof + sum.tests + sum.wait + sum.tools;
  const scale = used > wallMs && used > 0 ? wallMs / used : 1;
  const proofMs = Math.round(sum.proof * scale);
  const testsMs = Math.round(sum.tests * scale);
  const waitMs = Math.round(sum.wait * scale);
  const toolsMs = Math.round(sum.tools * scale);
  return { wallMs, modelMs: Math.max(0, wallMs - proofMs - testsMs - waitMs - toolsMs), proofMs, testsMs, waitMs, toolsMs };
}
