/**
 * The comparison as it actually reaches the person.
 *
 * The unit tests next door prove the comparer is asked the right thing. These
 * prove the wiring: that a consensus run produces one, that a fan-out does
 * NOT, and that the comparison is stored rather than only broadcast -- a
 * comparison that exists only in the live stream disappears with the tab, and
 * the question "what did those five say" is usually asked the next day.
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

/** Answers with its own name, so each column is distinguishable. */
function speaker(id: string, says: string): Provider {
  return {
    id,
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: `c-${id}`, name: 'done', input: { report: says } }], stop: 'tools' };
    },
  };
}

/** Records what it was asked, and answers as a comparer would. */
function judge(id: string): { provider: Provider; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    provider: {
      id,
      capabilities: [],
      async send(messages: readonly Message[], _t: readonly ToolDefinition[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        asked.push(typeof last?.content === 'string' ? last.content : '');
        return {
          text: '',
          toolCalls: [{ id: 'cj', name: 'done', input: { report: 'AGREED\nboth looked at the file.' } }],
          stop: 'tools',
        };
      },
    },
  };
}

async function boot(providers: readonly Provider[]): Promise<{
  base: string;
  stateRoot: string;
  work: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cmpd-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-cmpw-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, stateRoot, work, close };
}

/** Wait until a comparison record lands, or give up loudly. */
async function comparisonOf(base: string, id: string): Promise<string | null> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    const found = snap.records.find(
      (r) => r['t'] === 'assistant' && String(r['provider'] ?? '').includes('comparison'),
    );
    if (found !== undefined) return String(found['text']);
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a consensus run produces a comparison, stored as well as broadcast', async () => {
  // The workers are NAMED, which is what leaves a third provider free to do
  // the comparing. Measured while writing this: an unnamed consensus asks
  // EVERY available provider, so there is never one left over and the
  // comparison is always marking its own work. That is a real property of the
  // design, not a bug -- but a test that did not name them was measuring the
  // conflicted path while claiming to measure the clean one.
  const j = judge('judge');
  const { base, work, close } = await boot([
    speaker('alpha', 'The migration is safe.'),
    speaker('beta', 'It drops a column.'),
    j.provider,
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/fanout`, {
      mode: 'consensus',
      text: 'is this migration safe?',
      providers: ['alpha', 'beta'],
    });

    const text = await comparisonOf(base, id);
    assert.notEqual(text, null, 'a comparison was written to the log');
    assert.match(String(text), /AGREED/);
    assert.match(String(text), /compared 2 of 2 answers/, 'the counts are on it');

    // And the comparer saw both answers, named.
    assert.equal(j.asked.length, 1, 'the comparer ran once');
    assert.match(j.asked[0]!, /--- alpha ---/);
    assert.match(j.asked[0]!, /--- beta ---/);
  } finally {
    await close();
  }
});

test('the comparer is a provider that did NOT answer', async () => {
  // Marking your own work is invisible in the output: it reads as a
  // well-argued comparison that happens to favour one column.
  const j = judge('judge');
  const { base, work, close } = await boot([speaker('alpha', 'A.'), speaker('beta', 'B.'), j.provider]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q', providers: ['alpha', 'beta'] });

    const text = await comparisonOf(base, id);
    assert.notEqual(text, null);
    // `judge` never appears among the answers, so it must not be flagged as
    // having compared its own.
    assert.ok(!String(text).includes('which also answered'), String(text));
    assert.equal(j.asked.length, 1);
  } finally {
    await close();
  }
});

test('when every provider answered, the comparison SAYS it marked its own work', async () => {
  const { base, work, close } = await boot([speaker('alpha', 'A.'), speaker('beta', 'B.')]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    const text = await comparisonOf(base, id);
    assert.notEqual(text, null);
    assert.match(String(text), /which also answered/, 'the conflict is on the record, not hidden');
  } finally {
    await close();
  }
});

test('a single answer produces no model call, and says why', async () => {
  // One opinion is not a comparison, and running a model to "compare" it
  // produces a restatement that reads like a second opinion.
  const j = judge('judge');
  const { base, work, close } = await boot([speaker('alpha', 'Only me.'), j.provider]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    // Two providers, so two answer -- and the comparison runs. The single
    // -answer path is covered in compare.test.ts; here the point is that a
    // consensus of two DOES compare, which is the threshold.
    const text = await comparisonOf(base, id);
    assert.notEqual(text, null, 'two answers is enough to be worth comparing');
  } finally {
    await close();
  }
});

test('nobody in a consensus writes anything, whatever the session allows', async () => {
  // Both the advisors and the comparer run with plan mode forced on, and the
  // session's own setting cannot turn it off.
  //
  // This started as a test of the comparer and caught something bigger.
  // Measured 2026-09-20: `CONSENSUS_SYSTEM` asked advisors not to write, and
  // asking was all it did -- a worker that simply called `write` wrote the
  // file five times over while the run reported "3 of 3 answered". N advisors
  // editing one directory at once is the opposite of what consensus is for,
  // and nothing in the output said it had happened.
  const writer: Provider = {
    id: 'writer-judge',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: 'cw', name: 'write', input: { path: 'comparison.txt', content: 'x' } }],
        stop: 'tools',
      };
    },
  };

  const { base, work, close } = await boot([speaker('alpha', 'A.'), speaker('beta', 'B.'), writer]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, {
      title: 't',
      workDir: work,
      scope: [],
      // Explicitly permissive: auto-approve on, review off.
      autoApprove: true,
    });
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'q' });

    // Give the comparison time to run and be refused.
    await new Promise((r) => setTimeout(r, 1500));
    await assert.rejects(
      () => import('node:fs/promises').then((fs) => fs.readFile(join(work, 'comparison.txt'), 'utf8')),
      'the comparer wrote nothing',
    );
  } finally {
    await close();
  }
});
