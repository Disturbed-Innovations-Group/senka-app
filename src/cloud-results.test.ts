/**
 * Finished cloud jobs -> sessions on the desktop (cloud-results.ts), without
 * a network: a fake board and a fake session store.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { CloudResults, resultRecords, type ResultSessions } from './cloud-results.ts';
import type { InboxRow } from './job-board.ts';
import type { Record_ } from './state.ts';

const T0 = Date.parse('2026-10-06T08:00:00Z');

function row(over: Partial<InboxRow> & { id: string }): InboxRow {
  return {
    kind: 'ask',
    status: 'done',
    prefers: 'cloud',
    payload: { question: 'Is the migration safe?' },
    result: { comparison: { text: 'AGREED -- it is not.' }, answers: [{ provider: 'kimi', ok: true, text: 'No.' }] },
    created_at: new Date(T0 + 60_000).toISOString(),
    updated_at: new Date(T0 + 120_000).toISOString(),
    finished_at: new Date(T0 + 120_000).toISOString(),
    worker_kind: 'cloud',
    worker_label: 'fly-1',
    ...over,
  } as InboxRow;
}

class FakeBoard {
  rows: InboxRow[] = [];
  async inbox(since?: string, limit = 100, afterId?: string): Promise<InboxRow[]> {
    const s = since ?? '';
    return this.rows
      .filter((r) => r.updated_at > s || (r.updated_at === s && afterId !== undefined && r.id > afterId))
      .sort((a, b) => (a.updated_at === b.updated_at ? a.id.localeCompare(b.id) : a.updated_at.localeCompare(b.updated_at)))
      .slice(0, limit);
  }
}

class FakeSessions implements ResultSessions {
  made = new Map<string, { title: string; recs: Record_[] }>();
  removed: string[] = [];
  failAppendAt = -1;
  appends = 0;
  private n = 0;
  async create(title: string): Promise<string> {
    const id = `s${++this.n}`;
    this.made.set(id, { title, recs: [] });
    return id;
  }
  async append(id: string, rec: Record_): Promise<void> {
    if (this.appends++ === this.failAppendAt) throw new Error('disk full');
    this.made.get(id)!.recs.push(rec);
  }
  async remove(id: string): Promise<boolean> {
    this.removed.push(id);
    return this.made.delete(id);
  }
}

async function setup(now = T0): Promise<{ board: FakeBoard; sessions: FakeSessions; file: string; pushes: string[]; make: () => CloudResults }> {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-results-'));
  const board = new FakeBoard();
  const sessions = new FakeSessions();
  const pushes: string[] = [];
  const file = join(dir, 'cloud-results.json');
  const make = (): CloudResults =>
    new CloudResults({ board, sessions, workDir: dir, stateFile: file, now: () => now, push: async (t, b) => void pushes.push(`${t} | ${b}`) });
  return { board, sessions, file, pushes, make };
}

describe('CloudResults', () => {
  it('the first start takes jobs from NOW on: history is not dumped into the rail', async () => {
    const s = await setup();
    s.board.rows.push(row({ id: 'old', updated_at: new Date(T0 - 3600_000).toISOString() }));
    assert.equal(await s.make().scan(), 0);
    assert.equal(s.sessions.made.size, 0);
  });

  it('a finished cloud job becomes ONE session (asked, answered, outcome) and a push with no content', async () => {
    const s = await setup();
    const r = s.make();
    await r.scan();
    s.board.rows.push(row({ id: 'j1' }));
    assert.equal(await r.scan(), 1);
    const [only] = [...s.sessions.made.values()];
    assert.match(only!.title, /^☁ Is the migration safe\?/);
    assert.deepEqual(only!.recs.map((x) => x.t), ['user', 'assistant', 'outcome']);
    assert.equal((only!.recs[2] as { status: string }).status, 'done');
    assert.equal(s.pushes.length, 1);
    assert.doesNotMatch(s.pushes[0]!, /AGREED|No\./, 'the push carries no work content');
  });

  it('imported once -- also after a restart (a fresh instance reading the saved state)', async () => {
    const s = await setup();
    await s.make().scan();
    s.board.rows.push(row({ id: 'j1' }));
    await s.make().scan();
    assert.equal(await s.make().scan(), 0);
    assert.equal(s.sessions.made.size, 1);
  });

  it('running jobs and other kinds are left alone; a failed job is a failed session with the reason', async () => {
    const s = await setup();
    const r = s.make();
    await r.scan();
    s.board.rows.push(row({ id: 'run', status: 'running' }), row({ id: 'fix', kind: 'fix' }), row({ id: 'bad', status: 'failed', result: { error: 'no model answered' } }));
    assert.equal(await r.scan(), 1);
    const [only] = [...s.sessions.made.values()];
    const out = only!.recs.at(-1) as { status: string; report: string };
    assert.equal(out.status, 'failed');
    assert.match(out.report, /no model answered/);
  });

  it('a session that could not be written completely is removed and the job is tried again', async () => {
    const s = await setup();
    const r = s.make();
    await r.scan();
    s.board.rows.push(row({ id: 'j1' }));
    s.sessions.failAppendAt = 1;
    assert.equal(await r.scan(), 0);
    assert.equal(s.sessions.removed.length, 1);
    assert.match(r.status().lastError ?? '', /session incomplete.*disk full/);
    s.sessions.failAppendAt = -1;
    assert.equal(await r.scan(), 1, 'retried, not remembered as done');
    assert.equal(s.sessions.made.size, 1);
  });

  it('an unreadable state file stops the import and says so -- it is not "first start"', async () => {
    const s = await setup();
    await writeFile(s.file, '{not json');
    s.board.rows.push(row({ id: 'j1' }));
    const r = s.make();
    assert.equal(await r.scan(), 0);
    assert.match(r.status().lastError ?? '', /unreadable/);
    assert.equal(await readFile(s.file, 'utf8'), '{not json', 'not overwritten');
  });

  it('the import position moves forward, so memory stays small and a restart still imports nothing twice', async () => {
    const s = await setup();
    await s.make().scan();
    for (let i = 0; i < 30; i++) {
      const t = new Date(T0 + 3600_000 * (i + 1)).toISOString();
      s.board.rows.push(row({ id: `j${String(i).padStart(2, '0')}`, created_at: t, updated_at: t, finished_at: t }));
    }
    assert.equal(await s.make().scan(), 30);
    const state = JSON.parse(await readFile(s.file, 'utf8')) as { since: string; ids: { id: string }[] };
    assert.ok(Date.parse(state.since) > T0 + 25 * 3600_000, 'the position followed the newest job');
    assert.ok(state.ids.length < 5, `only the ids inside the margin are remembered (${state.ids.length})`);
    assert.equal(await s.make().scan(), 0, 'a restart imports none of them again');
    assert.equal(s.sessions.made.size, 30);
  });

  it('a job that EXPIRED without a worker is reported too, not silence', async () => {
    const s = await setup();
    const r = s.make();
    await r.scan();
    s.board.rows.push(row({ id: 'e', status: 'expired', result: null }));
    assert.equal(await r.scan(), 1);
    const [only] = [...s.sessions.made.values()];
    assert.match((only!.recs.at(-1) as { report: string }).report, /ended as expired/);
  });

  it('a partial session that could not be removed is NOT retried (no new junk session every minute)', async () => {
    const s = await setup();
    const r = s.make();
    await r.scan();
    s.board.rows.push(row({ id: 'j1' }));
    s.sessions.failAppendAt = 1;
    s.sessions.remove = async () => {
      throw new Error('locked');
    };
    await r.scan();
    assert.match(r.status().lastError ?? '', /could not be removed; not retried/);
    s.sessions.failAppendAt = -1;
    await r.scan();
    assert.equal(s.sessions.made.size, 1, 'one partial session, marked failed, and no second one');
    assert.equal((s.sessions.made.get('s1')!.recs.at(-1) as { status: string }).status, 'failed');
  });

  it('a PR review session names the PR and links the posted comment', () => {
    const { title, records } = resultRecords(
      row({ id: 'r', kind: 'pr_review', payload: { repo: 'o/r', pr: 3, requested_by: 'owner' }, result: { comment_url: 'https://github.com/o/r/pull/3#c1', comparison: { text: 'AGREED' } } }),
      new Date(T0).toISOString(),
    );
    assert.equal(title, '☁ Review o/r#3');
    assert.match((records.find((x) => x.t === 'assistant') as { text: string }).text, /Posted on the PR: https:\/\/github\.com\/o\/r\/pull\/3#c1/);
    assert.deepEqual(records.find((x) => x.t === 'github'), { t: 'github', at: new Date(T0).toISOString(), repo: 'o/r', number: 3, kind: 'pr', role: 'reviewed' }, 'the PR is linked as data');
  });

  it('a job the DESKTOP ran is marked as such, not as cloud', () => {
    assert.match(resultRecords(row({ id: 'd', worker_kind: 'desktop', worker_label: 'MainUnit' }), new Date(T0).toISOString()).title, /^⇄ /);
  });
});
