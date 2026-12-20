// Fly heavy fallback idle check (2026-10-23): the owner turns the Fly
// senka-heavy fallback off only after 7 full days in a row with 0 Fly starts
// while OVH runs two verify slots. ~/.claude/bin/remote-run.ps1 appends a line
// to ~/.claude/state/heavy-usage.jsonl ONLY for a Fly run (LAN/OVH runs are
// free and unrecorded), so "0 starts on a day" = no record with that `day`.
// A run is counted by its id: a 'provisional' line without a 'final' one is a
// run killed from outside -- still a Fly start.

export interface IdleVerdict {
  ready: boolean;
  /** The days judged, oldest first, with their Fly starts. */
  days: { day: string; starts: number }[];
  /** Why not ready, in one line; empty when ready. */
  reason: string;
  unreadable: number;
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * `today` is excluded (not over yet): the window is the `window` days before it.
 * `since` is the first day OVH had two slots; a window day before it does not count.
 */
export function flyIdleVerdict(lines: string[], opts: { today: string; since: string; window?: number }): IdleVerdict {
  const window = opts.window ?? 7;
  const ids = new Map<string, Set<string>>();
  let unreadable = 0;
  for (const l of lines) {
    if (!l.trim()) continue;
    let u: { day?: unknown; id?: unknown } | null;
    try { u = JSON.parse(l); } catch { unreadable++; continue; }
    if (typeof u?.day !== 'string') { unreadable++; continue; }
    const set = ids.get(u.day) ?? new Set<string>();
    set.add(typeof u.id === 'string' && u.id ? u.id : `no-id-${unreadable}-${set.size}`); // a line without id is its own run
    ids.set(u.day, set);
  }
  const days = Array.from({ length: window }, (_, i) => addDays(opts.today, i - window))
    .map((day) => ({ day, starts: ids.get(day)?.size ?? 0 }));
  const first = days[0]?.day ?? opts.today;
  let reason = '';
  if (first < opts.since) reason = `two OVH slots only since ${opts.since}; the first full ${window}-day window ends ${addDays(opts.since, window - 1)}`;
  else if (unreadable > 0) reason = `${unreadable} unreadable line(s) -- a start may be hidden`;
  else {
    const busy = days.filter((d) => d.starts > 0);
    if (busy.length) reason = `Fly started on ${busy.map((d) => `${d.day} (${d.starts})`).join(', ')}`;
  }
  return { ready: reason === '', days, reason, unreadable };
}
