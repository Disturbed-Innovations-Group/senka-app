/**
 * Cloud spend into the team report, without a network: what is counted, how
 * it is priced, what is SAID when it cannot be counted, and that nothing is
 * counted twice. The real board + usage_events path is in
 * cloud-usage-import.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { Priced } from './cost.ts';
import { CloudUsageImport } from './cloud-usage-import.ts';
import type { InboxRow } from './job-board.ts';

function row(over: Partial<InboxRow> & { id: string }): InboxRow {
  return {
    kind: 'ask',
    status: 'done',
    prefers: 'cloud',
    payload: {},
    result: null,
    created_at: '2026-10-05T10:00:00Z',
    updated_at: '2026-10-05T10:01:00Z',
    finished_at: '2026-10-05T10:01:00Z',
    worker_kind: 'cloud',
    worker_label: 'fly-1',
    ...over,
  } as InboxRow;
}

const usage = [
  { provider: 'kimi', model: 'k3', inputTokens: 1000, outputTokens: 200, call: 'answer:kimi' },
  { provider: 'deepseek', model: 'deepseek-v4-pro', inputTokens: 1000, outputTokens: 200, call: 'answer:deepseek' },
];

type Outcome = 'queued' | 'already-queued' | 'not-on-a-team' | 'no-tokens' | 'bad-event-id' | 'bad-time';

class FakeCloud {
  signedIn = true;
  teamId: string | null = 'team-1';
  answer: Outcome = 'queued';
  late: unknown[] | null = [];
  recorded: { p: Priced; at: Date; id: string | undefined }[] = [];
  status(): Record<string, unknown> {
    return { signedIn: this.signedIn, teamId: this.teamId };
  }
  record(p: Priced, at?: Date, id?: string): Outcome {
    if (this.answer === 'queued') this.recorded.push({ p, at: at ?? new Date(0), id });
    return this.answer;
  }
  /** Pages like PostgREST: rows after `id=gt.<n>`, an empty page at the end. */
  async select<T>(_table: string, query: string): Promise<T> {
    if (this.late === null) return null as T;
    const after = Number(/id=gt\.(\d+)/.exec(query)?.[1] ?? '0');
    return (this.late as { id?: number }[]).filter((r, i) => (r.id ?? i + 1) > after) as T;
  }
}

const board = (rows: InboxRow[] | Error) => ({
  inbox: async (): Promise<InboxRow[]> => {
    if (rows instanceof Error) throw rows;
    return rows;
  },
});

const mk = (c: FakeCloud, rows: InboxRow[] | Error, log: (l: string) => void = () => {}) => new CloudUsageImport({ cloud: c as never, board: board(rows), log });

describe('CloudUsageImport', () => {
  it('records every call of a finished cloud job, labelled ·cloud, priced by the REAL provider, id by call name', async () => {
    const c = new FakeCloud();
    assert.equal(await mk(c, [row({ id: 'j1', result: { usage } })]).scan(), 2);
    const [k, d] = c.recorded;
    assert.equal(k?.p.provider, 'kimi·cloud');
    // Kimi's coding key is the subscription: $0, NOT the k3 per-token rate.
    assert.equal(k?.p.usd, 0);
    assert.equal(d?.p.provider, 'deepseek·cloud');
    assert.ok(typeof d?.p.usd === 'number' && d.p.usd > 0, 'DeepSeek is per token');
    assert.equal(k?.id, 'cloudjob:j1:answer:kimi');
    assert.equal(d?.id, 'cloudjob:j1:answer:deepseek');
    assert.equal(k?.at.toISOString(), '2026-10-05T10:01:00.000Z', 'counted when the job finished');
  });

  it('a second scan records nothing new', async () => {
    const c = new FakeCloud();
    const imp = mk(c, [row({ id: 'j1', result: { usage } })]);
    await imp.scan();
    assert.equal(await imp.scan(), 0);
    assert.equal(c.recorded.length, 2);
  });

  it('only finished CLOUD jobs count -- not desktop jobs, not running ones; a failed job DID spend', async () => {
    const c = new FakeCloud();
    const n = await mk(c, [
      row({ id: 'pc', worker_kind: 'desktop', result: { usage } }),
      row({ id: 'run', status: 'running', result: { usage } }),
      row({ id: 'failed', status: 'failed', result: { usage: [usage[0]] } }),
    ]).scan();
    assert.equal(n, 1);
    assert.equal(c.recorded[0]?.id, 'cloudjob:failed:answer:kimi');
  });

  it('an attempt that LOST its job but reported late is counted from the event log', async () => {
    const c = new FakeCloud();
    c.late = [{ id: 1, job_id: 'j9', attempt_id: 'a1', at: '2026-10-05T11:00:00Z', detail: { late_ok: false, late_result: { usage: [usage[1]] } } }];
    assert.equal(await mk(c, []).scan(), 1);
    assert.equal(c.recorded[0]?.id, 'cloudjob:j9:late:a1:answer:deepseek');
  });

  it('what cannot be counted is said: jobs that called models without usage, calls that reported none', async () => {
    const c = new FakeCloud();
    c.late = [{ id: 1, job_id: 'j9', attempt_id: 'a1', at: '2026-10-05T11:00:00Z', detail: { late_result: { usage: [], unreportedCalls: 1 } } }];
    const imp = mk(c, [
      row({ id: 'old', result: { answers: [{ provider: 'kimi' }], answered: 1 } }),
      row({ id: 'nomodel', status: 'failed', result: { error: 'an ask job needs payload.question' } }),
      row({ id: 'new', result: { usage: [usage[0]], unreportedCalls: 2 } }),
    ]);
    await imp.scan();
    assert.equal(imp.status().jobsWithoutUsage, 1, 'the job that never reached a model cost nothing and is not a gap');
    assert.equal(imp.status().unreportedCalls, 3, 'late reports count too');
  });

  it('late reports are read page after page until an EMPTY page, whatever the server cap', async () => {
    const c = new FakeCloud();
    c.late = Array.from({ length: 1200 }, (_, i) => ({
      id: i + 1,
      job_id: `j${i}`,
      attempt_id: 'a',
      at: '2026-10-05T11:00:00Z',
      detail: { late_result: { usage: [usage[0]] } },
    }));
    const imp = mk(c, []);
    assert.equal(await imp.scan(), 1200, 'all three pages read');
    assert.equal(imp.status().lastError, null);
  });

  it('a late-report answer that is not a list is an error in status, not "nothing late"', async () => {
    const c = new FakeCloud();
    c.late = null;
    const imp = mk(c, []);
    await imp.scan();
    assert.match(imp.status().lastError ?? '', /not a list/);
  });

  it('ids longer than the server allows are hashed whole, never cut into a collision', async () => {
    const c = new FakeCloud();
    const long = (s: string) => ({ ...usage[0], call: `answer:${'x'.repeat(80)}${s}` });
    await mk(c, [row({ id: 'j1', result: { usage: [long('a'), long('b')] } })]).scan();
    assert.equal(c.recorded.length, 2);
    assert.notEqual(c.recorded[0]?.id, c.recorded[1]?.id);
    assert.ok(c.recorded.every((r) => (r.id ?? '').length <= 100));
  });

  it('nothing is counted when this Senka is not on a team', async () => {
    const c = new FakeCloud();
    c.teamId = null;
    assert.equal(await mk(c, [row({ id: 'j1', result: { usage } })]).scan(), 0);
    assert.deepEqual(c.recorded, []);
  });

  it('a call the report did not take (sign-out mid-scan) is tried again next scan', async () => {
    const c = new FakeCloud();
    const imp = mk(c, [row({ id: 'j1', result: { usage: [usage[0]] } })]);
    c.answer = 'not-on-a-team';
    assert.equal(await imp.scan(), 0);
    c.answer = 'queued';
    assert.equal(await imp.scan(), 1, 'not remembered as sent the first time');
  });

  it('a board that cannot be read is said in status, logged once, never thrown', async () => {
    const lines: string[] = [];
    const imp = mk(new FakeCloud(), new Error('could not reach the cloud'), (l) => lines.push(l));
    assert.equal(await imp.scan(), 0);
    await imp.scan();
    assert.match(imp.status().lastError ?? '', /cloud spend not counted yet: could not reach the cloud/);
    assert.equal(lines.length, 1);
  });

  it('the board not installed yet (PGRST202 job_inbox) is quiet in the log but still in status', async () => {
    const lines: string[] = [];
    const imp = mk(new FakeCloud(), new Error('Could not find the function public.job_inbox(p_limit, p_since) in the schema cache'), (l) => lines.push(l));
    await imp.scan();
    assert.equal(lines.length, 0);
    assert.notEqual(imp.status().lastError, null);
  });

  it('a malformed token count is UNPRICED, never a quiet $0; a malformed entry does not shift the others\' ids', async () => {
    const c = new FakeCloud();
    await mk(c, [
      row({ id: 'j1', result: { usage: [null, { provider: 'deepseek', model: 'deepseek-v4-pro', inputTokens: 'x', outputTokens: 5 }] } }),
    ]).scan();
    assert.equal(c.recorded.length, 1);
    assert.equal(c.recorded[0]?.p.usd, null);
    assert.equal(c.recorded[0]?.id, 'cloudjob:j1:#1', 'raw position, not position after skipping');
  });
});
