/**
 * The `chat_reply` job without a network: a fake gateway and fake models.
 * The gateway itself is slack-gateway.test.ts.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { chatQuestion, runChatReply, type ChatTurn } from './chat-reply.ts';
import type { Gateway } from './cloud-review.ts';
import type { Provider, Turn } from './providers.ts';

const ids = { jobId: 'job-1', attemptId: 'att-1' };
const payload = { channel: 'C123', thread_ts: '1700000000.000100', text: 'koliko je sati u Tokiju?', user: 'U0OWNER', event_id: 'Ev1' };

interface Seen {
  readonly messages: unknown;
  readonly tools: unknown;
  readonly system: unknown;
}

function model(id: string, answer: (s: Seen) => string | Error): Provider & { seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    id,
    capabilities: [],
    seen,
    async send(messages, tools, system): Promise<Turn> {
      const s = { messages, tools, system };
      seen.push(s);
      const a = answer(s);
      if (a instanceof Error) throw a;
      return { text: a, toolCalls: [], stop: 'end', model: `${id}-m`, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
}

function gateway(history: ChatTurn[] | Error, replyAnswer: Record<string, unknown> | Error = { ts: '1700000001.000100', posted: true }) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const g: Gateway = async (path, body) => {
    calls.push({ path, body });
    if (path === 'slack-gateway/context') {
      if (history instanceof Error) throw history;
      return { history };
    }
    if (replyAnswer instanceof Error) throw replyAnswer;
    return replyAnswer;
  };
  return { g, calls };
}

const userText = (s: Seen): string => String((s.messages as { content: string }[])[0]!.content);

describe('runChatReply', () => {
  it('answers with ONE model, no tools, and the thread hears only the announcement', async () => {
    const m = model('kimi', () => 'U Tokiju je trenutno 14:00.');
    const { g, calls } = gateway([]);
    const r = await runChatReply(payload, ids, [m], g);
    assert.equal(r.ok, true);
    assert.equal(m.seen.length, 1);
    assert.deepEqual(m.seen[0]!.tools, [], 'no tool was offered');
    assert.equal(userText(m.seen[0]!), 'Owner: koliko je sati u Tokiju?');
    assert.deepEqual(calls.map((c) => c.path), ['slack-gateway/context', 'slack-gateway/reply']);
    const replyBody = calls[1]!.body;
    assert.equal(replyBody['answer'], 'U Tokiju je trenutno 14:00.');
    assert.equal(replyBody['job_id'], 'job-1');
    assert.equal(r.result['answer_text'], 'U Tokiju je trenutno 14:00.');
    assert.equal(r.result['announced'], true);
  });

  it('a later message in the same thread is answered WITH the earlier turns', async () => {
    const m = model('kimi', (s) => (userText(s).includes('Owner: Senka:') || userText(s).includes('Senka:') ? 'naravno, nastavljamo' : '?'));
    const { g } = gateway([{ q: 'prvo pitanje', a: 'prvi odgovor', at: 'x' }]);
    const r = await runChatReply({ ...payload, text: 'a sada drugo' }, ids, [m], g);
    assert.equal(r.ok, true);
    const q = userText(m.seen[0]!);
    assert.ok(q.includes('Owner: prvo pitanje') && q.includes('Senka: prvi odgovor') && q.endsWith('Owner: a sada drugo'), q);
  });

  it('a model failure is announced as a failure, and the reason is the result', async () => {
    const m = model('kimi', () => new Error('HTTP 503'));
    const { g, calls } = gateway([]);
    const r = await runChatReply(payload, ids, [m], g);
    assert.equal(r.ok, false);
    assert.equal(calls[1]!.body['answer'], null);
    assert.match(String(calls[1]!.body['error']), /HTTP 503/);
    assert.match(String(r.result['error']), /HTTP 503/);
  });

  it('no model at all still closes the job in the thread', async () => {
    const { g, calls } = gateway([]);
    const r = await runChatReply(payload, ids, [], g);
    assert.equal(r.ok, false);
    assert.match(String(calls[1]!.body['error']), /no model/);
  });

  it('an unreadable thread ends the job without calling any model', async () => {
    const m = model('kimi', () => 'x');
    const { g, calls } = gateway(new Error('gateway down'));
    const r = await runChatReply(payload, ids, [m], g);
    assert.equal(r.ok, false);
    assert.match(String(r.result['error']), /could not read the thread/);
    assert.equal(m.seen.length, 0);
    assert.equal(calls.length, 1, 'no reply call without an answer');
  });

  it('a payload without text is a refusal, not a model call', async () => {
    const m = model('kimi', () => 'x');
    const { g, calls } = gateway([]);
    const r = await runChatReply({ channel: 'C123' }, ids, [m], g);
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0);
    assert.equal(m.seen.length, 0);
  });

  it('an answer whose announcement fails keeps the answer in the result and says so', async () => {
    const m = model('kimi', () => 'odgovor');
    const { g } = gateway([], new Error('slack down'));
    const r = await runChatReply(payload, ids, [m], g);
    assert.equal(r.ok, false);
    assert.equal(r.result['answer_text'], 'odgovor');
    assert.match(String(r.result['error']), /the thread was not told/);
  });
});

describe('chatQuestion', () => {
  it('skips malformed turns instead of failing on them', () => {
    const q = chatQuestion([{ q: 1, a: 'x' }, { q: 'dobro', a: 'i ovo' }, null as unknown as ChatTurn], 'novo');
    assert.ok(q.includes('Owner: dobro') && q.includes('Senka: i ovo'));
    assert.ok(!q.includes('Owner: 1'), 'the malformed turn is left out');
    assert.ok(q.endsWith('Owner: novo'));
  });
});
