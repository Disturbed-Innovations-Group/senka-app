/**
 * A consensus as it actually reaches the person (owner, 2026-12-19).
 *
 * The unit tests next door prove the judge is asked the right thing. These
 * prove the wiring: that every worker answers alone first, that round two
 * hands each one the OTHER answers without names, that the verdict comes from
 * a model that did not answer -- and that with two models or one the run says
 * nobody judged instead of letting a worker mark its own work. The verdict is
 * stored rather than only broadcast: one that exists only in the live stream
 * disappears with the tab, and "what did those five say" is asked the next day.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

interface SessionJson {
  readonly records: readonly Record<string, unknown>[];
}

const post = async <T>(url: string, body: unknown): Promise<T> => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await r.json()) as T;
};

const get = async <T>(url: string): Promise<T> => (await fetch(url).then((r) => r.json())) as T;

const lastOf = (messages: readonly Message[]): string => {
  const last = messages[messages.length - 1];
  return typeof last?.content === 'string' ? last.content : '';
};

/**
 * Answers with its own words, so each column is distinguishable. `says` may
 * depend on the round it is asked in; `asked` keeps what it was handed.
 */
function speaker(id: string, says: string | ((task: string) => string), asked: string[] = []): Provider {
  return {
    id,
    capabilities: [],
    async send(messages: readonly Message[]): Promise<Turn> {
      const task = lastOf(messages);
      asked.push(task);
      return { text: '', toolCalls: [{ id: `c-${id}-${asked.length}`, name: 'done', input: { report: typeof says === 'string' ? says : says(task) } }], stop: 'tools' };
    },
  };
}

/** A worker whose round-two answer closes with the two lines the run reads. */
const rounds = (first: string, position: 'KEPT' | 'CHANGED', dispute: 'YES' | 'NO') => (task: string): string =>
  /ROUND 3/.test(task)
    ? `I tried to break it and it held: ${first}`
    : /ROUND 2/.test(task)
      ? `WEAKEST POINT\nnot checked\n\nFINAL POSITION\n${first}\nPOSITION: ${position}\nDISPUTE: ${dispute}`
      : first;

/** Records what it was asked, and answers as a judge would. */
function judge(id: string): { provider: Provider; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    provider: {
      id,
      capabilities: [],
      async send(messages: readonly Message[], _t: readonly ToolDefinition[]): Promise<Turn> {
        asked.push(lastOf(messages));
        return {
          text: '',
          toolCalls: [{ id: 'cj', name: 'done', input: { report: 'FINAL ANSWER\nboth looked at the file.' } }],
          stop: 'tools',
        };
      },
    },
  };
}

async function boot(providers: readonly Provider[]): Promise<{
  daemon: Daemon;
  base: string;
  stateRoot: string;
  work: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cmpd-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-cmpw-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, stateRoot, work, close };
}

const recordsOf = async (base: string, id: string): Promise<readonly Record<string, unknown>[]> => (await get<SessionJson>(`${base}/api/session/${id}`)).records;

/** The run's closing record -- a judge's verdict, or the note that nobody judged -- or null after a loud wait. */
async function verdictOf(base: string, id: string): Promise<{ readonly by: string; readonly text: string } | null> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const found = (await recordsOf(base, id)).find(
      (r) => r['t'] === 'assistant' && /\(judge\)$|\(no judge\)$/.test(String(r['provider'] ?? '')),
    );
    if (found !== undefined) return { by: String(found['provider']), text: String(found['text']) };
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 25));
  }
}

const session = async (base: string, work: string, more: Record<string, unknown> = {}): Promise<string> =>
  (await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [], ...more })).id;

test('a consensus run ends in a verdict from a model that did not answer, stored as well as broadcast', async () => {
  // The workers are NAMED, which leaves the third provider to judge.
  const j = judge('judge');
  const { base, work, close } = await boot([
    speaker('alpha', 'The migration is safe.'),
    speaker('beta', 'It drops a column.'),
    j.provider,
  ]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, {
      mode: 'consensus',
      text: 'is this migration safe?',
      providers: ['alpha', 'beta'],
    });

    const v = await verdictOf(base, id);
    assert.notEqual(v, null, 'a verdict was written to the log');
    assert.equal(v!.by, 'judge (judge)', 'it says who judged');
    assert.match(v!.text, /FINAL ANSWER/);
    assert.match(v!.text, /2 of 2 answers, 2 rounds/, 'the counts are on it');
    assert.match(v!.text, /judged by judge, which did not answer/);
    // Every worker's own words under the verdict, both rounds.
    assert.match(v!.text, /### alpha -- done\n\nThe migration is safe\.\n\n#### Round 2 -- challenge/);

    // The judge ran once and read both rounds of both workers, named.
    assert.equal(j.asked.length, 1, 'the judge ran once, and never as a worker');
    assert.match(j.asked[0]!, /--- alpha ---\nROUND 1 -- independent answer:\nThe migration is safe\./);
    assert.match(j.asked[0]!, /--- beta ---\nROUND 1 -- independent answer:\nIt drops a column\./);
    assert.match(j.asked[0]!, /ROUND 2 -- challenge and final position:/);

    // The first record of the run names the judge beside the workers, never among them.
    const run = (await recordsOf(base, id)).find((r) => r['t'] === 'fanout');
    assert.deepEqual(run?.['providers'], ['alpha', 'beta']);
    assert.equal(run?.['judge'], 'judge');
  } finally {
    await close();
  }
});

test('round two hands each worker the OTHER answers, without names, and asks for an attack first', async () => {
  // Read 2026-12-19 in two saved debates: a model shown another's answer
  // before giving its own opened with "the other one is right". So everyone
  // answers alone first, and what comes back in round two carries no author.
  const alpha: string[] = [];
  const beta: string[] = [];
  const j = judge('judge');
  const { base, work, close } = await boot([
    speaker('alpha', 'The migration is safe.', alpha),
    speaker('beta', 'It drops a column.', beta),
    j.provider,
  ]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'is this migration safe?', providers: ['alpha', 'beta'] });
    assert.notEqual(await verdictOf(base, id), null);

    assert.equal(alpha.length, 2, 'alpha answered, then challenged');
    assert.doesNotMatch(alpha[0]!, /It drops a column/, 'round one: nobody sees another answer');
    assert.match(alpha[1]!, /ROUND 2 -- CHALLENGE/);
    assert.match(alpha[1]!, /--- ANSWER A ---\nIt drops a column\./, 'the other answer is there');
    assert.doesNotMatch(alpha[1]!, /beta/, 'and its author is not');
    assert.doesNotMatch(alpha[1]!, /--- ANSWER B ---/, 'its own answer is not handed back as another one');
    assert.match(alpha[1]!, /WEAKEST POINT[\s\S]*No praise/);
    assert.match(beta[1]!, /--- ANSWER A ---\nThe migration is safe\./);

    // Drawn and stored as the same run carried on, so a reopened session shows the round.
    const runs = (await recordsOf(base, id)).filter((r) => r['t'] === 'fanout');
    assert.equal(runs.length, 2);
    assert.equal(runs[1]?.['round'], 'challenge');
    assert.equal(runs[1]?.['continues'], runs[0]?.['at']);
  } finally {
    await close();
  }
});

test('with three models and nobody named, the first is kept back as the judge and never answers', async () => {
  const j = judge('judge');
  const { base, work, close } = await boot([j.provider, speaker('alpha', 'A.'), speaker('beta', 'B.')]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    const v = await verdictOf(base, id);
    assert.equal(v?.by, 'judge (judge)');
    const run = (await recordsOf(base, id)).find((r) => r['t'] === 'fanout');
    assert.deepEqual(run?.['providers'], ['alpha', 'beta'], 'everyone else answers');
    assert.equal(run?.['judge'], 'judge');
    assert.equal(j.asked.length, 1, 'the judge was asked for the verdict only');
    assert.match(j.asked[0]!, /--- alpha ---/);
  } finally {
    await close();
  }
});

test('with only two models both answer and NOBODY judges -- said, never a worker marking its own work', async () => {
  const alpha: string[] = [];
  const beta: string[] = [];
  const { base, work, close } = await boot([
    speaker('alpha', rounds('A.', 'KEPT', 'YES'), alpha),
    speaker('beta', rounds('B.', 'CHANGED', 'YES'), beta),
  ]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    const v = await verdictOf(base, id);
    assert.equal(v?.by, 'consensus (no judge)');
    assert.match(v!.text, /NO JUDGE: only two models were available and both answered/);
    assert.match(v!.text, /nobody judged\]/);
    // What the rounds left, put together by code from each worker's own closing lines.
    assert.match(v!.text, /- alpha: KEPT its position, still DISAGREES/);
    assert.match(v!.text, /- beta: CHANGED its position, still DISAGREES/);
    assert.match(v!.text, /### beta -- done\n\nB\.\n\n#### Round 2 -- challenge/);
    assert.equal(alpha.length, 2, 'alpha answered and challenged, and was never asked to judge');
    assert.equal(beta.length, 2);
  } finally {
    await close();
  }
});

test('one available model is ONE opinion: nothing challenges it and nobody judges it', async () => {
  const alpha: string[] = [];
  const { base, work, close } = await boot([speaker('alpha', 'Only me.', alpha)]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    const v = await verdictOf(base, id);
    assert.equal(v?.by, 'consensus (no judge)');
    assert.match(v!.text, /Only alpha answered\. This is ONE opinion/);
    assert.match(v!.text, /1 of 1 answers, 1 round;/);
    assert.equal(alpha.length, 1, 'no second round with nobody to challenge');
    assert.equal((await recordsOf(base, id)).filter((r) => r['t'] === 'fanout').length, 1);
  } finally {
    await close();
  }
});

test('when nobody disputes anything, one worker must try to break the conclusion before the judge reads it', async () => {
  // Agreement between models is not evidence: they may share one blind spot.
  const alpha: string[] = [];
  const beta: string[] = [];
  const j = judge('judge');
  const { base, work, close } = await boot([
    j.provider,
    speaker('alpha', rounds('Use a queue.', 'KEPT', 'NO'), alpha),
    speaker('beta', rounds('Use a queue.', 'KEPT', 'NO'), beta),
  ]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    const v = await verdictOf(base, id);
    assert.equal(v?.by, 'judge (judge)');
    assert.match(v!.text, /2 of 2 answers, 3 rounds/);
    assert.equal(alpha.length, 3, 'the first worker got round three');
    assert.match(alpha[2]!, /ROUND 3 -- EVERYONE AGREED[\s\S]*BREAK the shared conclusion/);
    assert.equal(beta.length, 2, 'one worker attacks, not all of them');
    assert.match(j.asked[0]!, /ROUND 3 -- asked to break the agreement:\nI tried to break it and it held/);
    assert.match(v!.text, /#### Round 3 -- breaking the agreement\n\nI tried to break it/);

    const runs = (await recordsOf(base, id)).filter((r) => r['t'] === 'fanout');
    assert.deepEqual(runs.map((r) => r['round'] ?? 'answers'), ['answers', 'challenge', 'break']);
    assert.deepEqual(runs[2]?.['providers'], ['alpha']);
  } finally {
    await close();
  }
});

test('a dispute left after round two skips round three: there is nothing agreed to break', async () => {
  const alpha: string[] = [];
  const j = judge('judge');
  const { base, work, close } = await boot([
    j.provider,
    speaker('alpha', rounds('Lock.', 'KEPT', 'YES'), alpha),
    speaker('beta', rounds('Queue.', 'KEPT', 'NO')),
  ]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });
    const v = await verdictOf(base, id);
    assert.match(v!.text, /2 of 2 answers, 2 rounds/);
    assert.equal(alpha.length, 2);
  } finally {
    await close();
  }
});

test('a judge that fails is said, and no worker judges in its place', async () => {
  const alpha: string[] = [];
  const down: Provider = {
    id: 'judge',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new Error('judge down');
    },
  };
  const { base, work, close } = await boot([down, speaker('alpha', 'A.', alpha), speaker('beta', 'B.')]);

  try {
    const id = await session(base, work);
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    const v = await verdictOf(base, id);
    assert.notEqual(v, null, 'the run still ends with a word, not with silence');
    assert.equal(v!.by, 'consensus (no judge)', 'what it left is not passed off as a verdict');
    assert.match(v!.text, /THE JUDGE DID NOT DECIDE: judge did not finish/);
    assert.match(v!.text, /judge down/, 'the reason is on it');
    assert.match(v!.text, /nobody judged\]/);
    assert.match(v!.text, /### alpha -- done\n\nA\./, 'and every position is still there to read');
    assert.equal(alpha.length, 2, 'alpha answered and challenged; it was not made the judge');
  } finally {
    await close();
  }
});

test('a stopped consensus gets no challenge round and no verdict', async () => {
  let working: () => void = () => undefined;
  const started = new Promise<void>((res) => (working = res));
  const slow: Provider = {
    id: 'slow',
    capabilities: [],
    async send(): Promise<Turn> {
      working();
      await new Promise((r) => setTimeout(r, 40));
      // Never finishes on its own: only a stop ends this.
      return { text: '', toolCalls: [{ id: `x${Math.random()}`, name: 'list', input: { path: '.' } }], stop: 'tools' };
    },
  };
  const beta: string[] = [];
  const { daemon, base, work, close } = await boot([slow, speaker('beta', 'B.', beta)]);

  try {
    const id = await session(base, work);
    const running = daemon.fanout(id, 'q', 'consensus');
    await started;
    daemon.stop(id);
    await running;
    await new Promise((r) => setTimeout(r, 300));

    const records = await recordsOf(base, id);
    assert.equal(records.filter((r) => r['t'] === 'fanout').length, 1, 'no later round was opened');
    assert.equal(records.some((r) => r['t'] === 'assistant' && r['round'] !== undefined), false, 'and nothing was judged');
    assert.equal(beta.length, 1);
  } finally {
    await close();
  }
});

test('nobody in a consensus writes anything, whatever the session allows', async () => {
  // Both the workers and the judge run with plan mode forced on, and the
  // session's own setting cannot turn it off.
  //
  // This started as a test of the comparer and caught something bigger.
  // Measured 2026-09-20: `CONSENSUS_SYSTEM` asked advisors not to write, and
  // asking was all it did -- a worker that simply called `write` wrote the
  // file five times over while the run reported "3 of 3 answered". N advisors
  // editing one directory at once is the opposite of what consensus is for,
  // and nothing in the output said it had happened.
  const writer: Provider = {
    id: 'writer',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: 'cw', name: 'write', input: { path: 'comparison.txt', content: 'x' } }],
        stop: 'tools',
      };
    },
  };

  // First in the list it is the judge; second it is a worker.
  for (const providers of [[writer, speaker('alpha', 'A.'), speaker('beta', 'B.')], [speaker('alpha', 'A.'), writer, speaker('beta', 'B.')]]) {
    const { base, work, close } = await boot(providers);
    try {
      // Explicitly permissive: auto-approve on, review off.
      const id = await session(base, work, { autoApprove: true });
      await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

      // Give the rounds and the judge time to run and be refused.
      await new Promise((r) => setTimeout(r, 1500));
      await assert.rejects(
        () => import('node:fs/promises').then((fs) => fs.readFile(join(work, 'comparison.txt'), 'utf8')),
        `${providers[0]!.id === 'writer' ? 'the judge' : 'a worker'} wrote nothing`,
      );
    } finally {
      await close();
    }
  }
});
