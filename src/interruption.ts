/**
 * Every way work stops short, said in the session from ONE place: a command
 * killed at its time limit, a turn that ends on an error, a restart that cuts
 * a turn, the owner's Stop.
 *
 * Measured 2026-11-21 (session cf5a3257): a `grep -r` over Senka's whole state
 * folder ran 10 minutes, was killed, and only the model was told -- the owner
 * watched a spinner and read nothing. Owner: "ne može da stane, a da ne
 * obavesti". The daemon writes what this returns as a `notice` record
 * (source INTERRUPTION_SOURCE) and broadcasts it, so it is there live and on
 * every reopen; a restart's notice is written at the next start, from the
 * log, because the process that died could not say it.
 */

import type { Record_ } from './state.ts';

export type InterruptionKind = 'timeout' | 'remote-timeout' | 'error' | 'restart' | 'stop' | 'step-limit';

export const INTERRUPTION_SOURCE = 'interruption';

/** The limit a command was killed at, read from proc.ts killedMessage's own words; null when it was not killed for time. */
export function commandTimeoutMs(detail: string): number | null {
  const m = /^(?:ERROR: )?(?:[\w.-]+: )?timed out after (\d+)\s*ms\b/.exec(detail);
  return m === null ? null : Number(m[1]);
}

export function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min`;
}

/** The current turn's start and its newest tool call (open, or when it answered), from the log. */
export function turnState(records: readonly Record_[]): {
  readonly startedAt: number | null;
  readonly command: { readonly name: string; readonly since: number; readonly endedAt: number | null } | null;
} {
  const answered = new Map<string, number>();
  let command: { name: string; since: number; endedAt: number | null } | null = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'result' && r.callId !== undefined) answered.set(r.callId, Date.parse(r.at));
    // Only a model's call has an id; the daemon's own markers (stop-check) are not commands.
    if (r.t === 'tool' && r.callId !== undefined && command === null) {
      command = { name: r.name, since: Date.parse(r.at), endedAt: answered.get(r.callId) ?? null };
    }
    if ((r.t === 'user' && r.midTurn !== true) || r.t === 'flush') return { startedAt: Date.parse(r.at), command };
  }
  return { startedAt: null, command };
}

/** The line the owner reads. `limitMs` for a timeout, `detail` for an error. */
export function interruptionText(
  kind: InterruptionKind,
  records: readonly Record_[],
  now: number,
  extra: { readonly limitMs?: number; readonly detail?: string } = {},
): string {
  const { startedAt, command } = turnState(records);
  const ran = startedAt !== null ? ` after ${span(now - startedAt)} of work` : '';
  const cmd =
    command === null
      ? ''
      : command.endedAt === null
        ? ` The command running then (${command.name}) had been going ${span(now - command.since)}.`
        : ` The last command (${command.name}) ran ${span(command.endedAt - command.since)}.`;
  switch (kind) {
    case 'timeout':
      return (
        `Stopped a command: it ran ${span(extra.limitMs ?? 0)}, hit its time limit and was killed. ` +
        'The work goes on; a job meant to run longer goes in the background (bg_start), which has no such limit.'
      );
    case 'remote-timeout':
      return `Stopped waiting for ${extra.detail ?? 'a remote tool'} after ${span(extra.limitMs ?? 0)}. The remote service may still be working.`;
    case 'error':
      return `This work stopped on an error${ran}${extra.detail !== undefined && extra.detail !== '' ? `: ${extra.detail.slice(0, 300)}` : '.'}${cmd}`;
    case 'step-limit':
      return `This work stopped at its step limit${ran}.${cmd}`;
    case 'restart':
      return `Senka restarted while this work was running and cut it off${ran}.${cmd}`;
    case 'stop':
      return `Stopped by you${ran}.${cmd}`;
  }
}
