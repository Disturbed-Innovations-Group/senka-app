/**
 * The app's Copilot session LIST, as the rail shows it (docs/PLAN-copilot-sessions-rail.md).
 *
 * The app's database is the only source of the list and of the names (owner, 2026-11-08):
 * this keeps the last answer of the bridge's `sessions` action and nothing of its own, and
 * links each row to the Senka session that holds the transcript (copilot-bridge-sessions.json,
 * thread id -> session id). A failed read keeps the last good list and SAYS it failed.
 */

export interface AppCopilotSession {
  readonly threadId: string;
  readonly title: string | null;
  readonly generator: string;
  /** active = the folder+generator's open one; history = an earlier one, kept. */
  readonly status: 'active' | 'history';
  /** mine; shared = shared with me (I may write); team = a member's, read as the team's admin. */
  readonly access: 'mine' | 'shared' | 'team';
  readonly owner: string | null;
  readonly sharedBy: string | null;
  readonly folder: { readonly id: string; readonly title: string } | null;
  readonly event: { readonly id: string; readonly title: string } | null;
  readonly updatedAt: string;
  /** The Senka session holding this conversation here, when there is one. */
  readonly sessionId: string | null;
  /** Open in the person's browser right now (the app's copilot_session_views). */
  readonly live: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const ref = (v: unknown): { id: string; title: string } | null => {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  const id = str(r['id']);
  return id === null ? null : { id, title: str(r['title']) ?? '' };
};

/**
 * The bridge's rows, checked (the answer is cast, not validated), each linked to its Senka
 * session: the local map first, else the row's own senka_session_id when that session exists.
 */
export function appCopilotSessions(
  raw: unknown,
  map: Readonly<Record<string, string>>,
  exists: (sessionId: string) => boolean,
): AppCopilotSession[] {
  if (!Array.isArray(raw)) return [];
  const out: AppCopilotSession[] = [];
  for (const v of raw) {
    if (typeof v !== 'object' || v === null) continue;
    const r = v as Record<string, unknown>;
    const threadId = str(r['session_id']);
    const generator = str(r['generator']);
    if (threadId === null || generator === null) continue;
    const access = r['access'] === 'shared' || r['access'] === 'team' ? r['access'] : 'mine';
    const local = map[threadId] ?? map[`thread:${threadId}`];
    const linked = str(r['senka_session_id']);
    const owner = typeof r['owner'] === 'object' && r['owner'] !== null ? str((r['owner'] as Record<string, unknown>)['name']) : null;
    const sharer = typeof r['shared_by'] === 'object' && r['shared_by'] !== null ? str((r['shared_by'] as Record<string, unknown>)['name']) : null;
    out.push({
      threadId,
      title: str(r['title']),
      generator,
      status: r['archived'] === true ? 'history' : 'active',
      access,
      owner,
      sharedBy: sharer,
      folder: ref(r['folder']),
      event: ref(r['event']),
      updatedAt: str(r['updated_at']) ?? '',
      sessionId: local !== undefined && exists(local) ? local : linked !== null && exists(linked) ? linked : null,
      live: r['live'] === true,
    });
  }
  return out;
}

export interface CopilotListView {
  readonly sessions: readonly AppCopilotSession[];
  /** When the list was last read; null = never yet. */
  readonly at: string | null;
  /** Why the last read failed; the list shown is then the one from `at`. */
  readonly error: string | null;
}

/** The last list read from the app, refreshed in the background at most every `maxAgeMs`. */
export class CopilotSessionList {
  private view: CopilotListView = { sessions: [], at: null, error: null };
  private inFlight: Promise<void> | null = null;
  private readAt = 0;

  private readonly read: () => Promise<readonly AppCopilotSession[]>;
  private readonly now: () => number;

  constructor(read: () => Promise<readonly AppCopilotSession[]>, now: () => number = Date.now) {
    this.read = read;
    this.now = now;
  }

  current(): CopilotListView {
    return this.view;
  }

  /** Read again now (after an open, a restore or a rename); one read at a time. */
  refresh(): Promise<void> {
    this.inFlight ??= this.read()
      .then((sessions) => {
        this.view = { sessions, at: new Date(this.now()).toISOString(), error: null };
      })
      .catch((e: unknown) => {
        this.view = { ...this.view, error: e instanceof Error ? e.message : String(e) };
      })
      .finally(() => {
        this.readAt = this.now();
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** Start a read when the list is older than `maxAgeMs`; never waits for it. */
  poke(maxAgeMs: number): void {
    if (this.inFlight === null && this.now() - this.readAt >= maxAgeMs) void this.refresh();
  }
}
