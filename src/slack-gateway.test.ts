/**
 * The Slack gateway (cloud/supabase/functions/slack-gateway/core.ts) without
 * a network: a fake Slack API that checks the bot token, and a fake database.
 * The live smoke test against the deployed function is
 * slack-gateway.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  announcement,
  DbError,
  handle,
  readEvent,
  Slack,
  slackSignatureValid,
  type GatewayRequest,
  type SlackDb,
} from '../cloud/supabase/functions/slack-gateway/core.ts';

const OWNER_SLACK = 'U0OWNER';
const OWNER = '11111111-1111-4111-8111-111111111111';
const WORKER_USER = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
const ATTEMPT = '44444444-4444-4444-8444-444444444444';
const SECRET = 'slack-signing-test';
const enc = new TextEncoder();

function mention(over: { user?: string; text?: string; thread?: string; bot?: boolean; eventId?: string; type?: string; eventType?: string } = {}): Record<string, unknown> {
  return {
    type: over.type ?? 'event_callback',
    event_id: over.eventId ?? 'Ev123',
    event: {
      type: over.eventType ?? 'app_mention',
      user: over.user ?? OWNER_SLACK,
      text: over.text ?? `<@${OWNER_SLACK}> pregledaj ovo`,
      channel: 'C123',
      ts: '1700000000.000100',
      ...(over.thread !== undefined ? { thread_ts: over.thread } : {}),
      ...(over.bot === true ? { bot_id: 'B999' } : {}),
    },
  };
}

function signed(body: unknown, opts: { secret?: string; ts?: string; tamper?: boolean } = {}): { raw: Uint8Array; h: Record<string, string> } {
  const ts = opts.ts ?? String(Math.floor(Date.now() / 1000));
  const raw = enc.encode(JSON.stringify(body));
  const sig = `v0=${createHmac('sha256', opts.secret ?? SECRET)
    .update(Buffer.concat([Buffer.from(`v0:${ts}:`), Buffer.from(raw)]))
    .digest('hex')}`;
  const finalRaw = opts.tamper === true ? enc.encode(JSON.stringify(body).replace('pregledaj', 'obrisi')) : raw;
  return { raw: finalRaw, h: { 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } };
}

function hook(body: unknown, opts: Parameters<typeof signed>[1] = {}): GatewayRequest {
  const { raw, h } = signed(body, opts);
  return { method: 'POST', route: 'webhook', header: (n) => h[n] ?? null, raw };
}

function worker(route: 'context' | 'reply', body: Record<string, unknown>, token = 'worker-token'): GatewayRequest {
  const h: Record<string, string> = { authorization: `Bearer ${token}` };
  return { method: 'POST', route, header: (n) => h[n] ?? null, raw: enc.encode(JSON.stringify({ job_id: JOB, attempt_id: ATTEMPT, ...body })) };
}

/** A fake Slack Web API: records posts, answers threads, refuses on demand. */
class FakeSlackApi {
  calls: string[] = [];
  messages: { channel: string; thread_ts: string; text: string; ts: string }[] = [];
  failPost = false;
  fetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const auth = (init?.headers as Record<string, string>)['authorization'] ?? '';
    this.calls.push(u.pathname);
    const json = (b: unknown): Response => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (auth !== 'Bearer xoxb-test') return json({ ok: false, error: 'invalid_auth' });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
    if (u.pathname === '/chat.postMessage') {
      if (this.failPost) return json({ ok: false, error: 'channel_not_found' });
      const ts = `1700000001.000${this.messages.length + 1}00`;
      this.messages.push({ channel: body['channel']!, thread_ts: body['thread_ts']!, text: body['text']!, ts });
      return json({ ok: true, ts });
    }
    if (u.pathname === '/conversations.replies') {
      return json({ ok: true, messages: this.messages.filter((m) => m.thread_ts === body['ts']).map((m) => ({ ts: m.ts, text: m.text })) });
    }
    return json({ ok: false, error: 'unknown_method' });
  };
}

class FakeDb implements SlackDb {
  enqueued: { owner: string; kind: string; payload: unknown; key: string }[] = [];
  events: { kind: string; detail: Record<string, unknown> }[] = [];
  job: { ownerId: string; kind: string; payload: unknown } = {
    ownerId: OWNER,
    kind: 'chat_reply',
    payload: { channel: 'C123', thread_ts: '1700000000.000100', text: 'pregledaj ovo', user: OWNER_SLACK, event_id: 'Ev123' },
  };
  history: unknown[] = [];
  appended: Record<string, unknown>[] = [];
  refuse: Error | null = null;
  enqueueFails: Error | null = null;
  claim: { state: 'claimed' | 'posted'; ts: string | null } | Error = { state: 'claimed', ts: null };
  postedTs: string | null = null;
  async userOf(bearer: string): Promise<string | null> {
    return bearer === 'worker-token' ? WORKER_USER : null;
  }
  async enqueue(owner: string, kind: string, payload: unknown, key: string): Promise<string> {
    if (this.enqueueFails !== null) throw this.enqueueFails;
    this.enqueued.push({ owner, kind, payload, key });
    return JOB;
  }
  async attempt(user: string, jobId: string, attemptId: string): Promise<{ ownerId: string; kind: string; payload: unknown }> {
    if (this.refuse !== null) throw this.refuse;
    assert.equal(user, WORKER_USER);
    assert.equal(jobId, JOB);
    assert.equal(attemptId, ATTEMPT);
    return this.job;
  }
  async threadGet(): Promise<unknown[]> {
    return this.history;
  }
  async threadAppend(_channel: string, _threadTs: string, _owner: string, turn: Record<string, unknown>): Promise<void> {
    this.appended.push(turn);
  }
  async claimReply(): Promise<{ state: 'claimed' | 'posted'; ts: string | null }> {
    if (this.claim instanceof Error) throw this.claim;
    return this.claim;
  }
  async replyPosted(_job: string, _attempt: string, ts: string): Promise<void> {
    this.postedTs = ts;
  }
  async log(_job: string, _attempt: string | null, kind: string, detail: Record<string, unknown>): Promise<void> {
    this.events.push({ kind, detail });
  }
}

function setup(): { api: FakeSlackApi; db: FakeDb; deps: Parameters<typeof handle>[1] } {
  const api = new FakeSlackApi();
  const db = new FakeDb();
  return {
    api,
    db,
    deps: {
      config: { signingSecret: SECRET, ownerSlackId: OWNER_SLACK, ownerId: OWNER },
      db,
      slack: new Slack({ token: 'xoxb-test', api: 'https://slack.test', fetch: api.fetch }),
    },
  };
}

describe('webhook signature', () => {
  const nowS = Math.floor(Date.now() / 1000);
  it('accepts Slack\'s signature over the raw bytes', async () => {
    const { raw, h } = signed(mention());
    assert.equal(await slackSignatureValid(SECRET, h['x-slack-request-timestamp']!, raw, h['x-slack-signature']!, nowS), true);
  });
  it('refuses a body changed after signing', async () => {
    const { raw, h } = signed(mention(), { tamper: true });
    assert.equal(await slackSignatureValid(SECRET, h['x-slack-request-timestamp']!, raw, h['x-slack-signature']!, nowS), false);
  });
  it('refuses the wrong secret, a missing or malformed header, and an empty configured secret', async () => {
    const { raw, h } = signed(mention());
    const ts = h['x-slack-request-timestamp']!;
    assert.equal(await slackSignatureValid('other', ts, raw, h['x-slack-signature']!, nowS), false);
    assert.equal(await slackSignatureValid(SECRET, ts, raw, null, nowS), false);
    assert.equal(await slackSignatureValid(SECRET, ts, raw, 'v0=zzz', nowS), false);
    assert.equal(await slackSignatureValid('', ts, raw, h['x-slack-signature']!, nowS), false);
  });
  it('refuses a signature older than 5 minutes, even a correctly signed one (replay)', async () => {
    const old = String(nowS - 301);
    const { raw, h } = signed(mention(), { ts: old });
    assert.equal(await slackSignatureValid(SECRET, old, raw, h['x-slack-signature']!, nowS), false);
    const fresh = String(nowS - 299);
    const ok = signed(mention(), { ts: fresh });
    assert.equal(await slackSignatureValid(SECRET, fresh, ok.raw, ok.h['x-slack-signature']!, nowS), true);
  });
});

describe('which events become a job', () => {
  it('the owner\'s plain mention; a mention outside a thread starts one (thread_ts = its ts)', () => {
    const m = readEvent(mention(), OWNER_SLACK);
    assert.deepEqual(m, {
      take: true,
      request: { channel: 'C123', threadTs: '1700000000.000100', text: 'pregledaj ovo', user: OWNER_SLACK, eventId: 'Ev123' },
    });
  });
  it('a mention inside a thread keeps the thread', () => {
    const m = readEvent(mention({ thread: '1699999999.000001' }), OWNER_SLACK);
    assert.ok(m.take && m.request.threadTs === '1699999999.000001');
  });
  for (const [name, body] of [
    ['a message, not a mention', mention({ eventType: 'message' })],
    ['someone else', mention({ user: 'U0OTHER' })],
    ['a bot, even with the owner\'s id', mention({ bot: true })],
    ['an empty mention', mention({ text: `<@${OWNER_SLACK}>` })],
    ['not an event at all', { type: 'app_rate_limited' }],
  ] as const) {
    it(`not: ${name}`, () => assert.equal(readEvent(body, OWNER_SLACK).take, false));
  }
});

describe('POST /webhook', () => {
  it('a bad signature is 401 and queues nothing', async () => {
    const { db, deps } = setup();
    const r = await handle(hook(mention(), { secret: 'forged' }), deps);
    assert.equal(r.status, 401);
    assert.equal(db.enqueued.length, 0);
  });
  it('url_verification echoes the challenge (signed, or 401)', async () => {
    const { deps } = setup();
    const ok = await handle(hook({ type: 'url_verification', challenge: 'ch-1' }), deps);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { challenge: 'ch-1' });
    assert.equal((await handle(hook({ type: 'url_verification', challenge: 'ch-1' }, { secret: 'forged' }), deps)).status, 401);
  });
  it('an ignored event is 200 with the reason, and queues nothing', async () => {
    const { db, deps } = setup();
    const r = await handle(hook(mention({ user: 'U0OTHER' })), deps);
    assert.equal(r.status, 200);
    assert.match(String(r.body['ignored']), /owner/);
    assert.equal(db.enqueued.length, 0);
  });
  it('the owner\'s mention queues ONE chat_reply for the owner, keyed by the event id', async () => {
    const { db, deps } = setup();
    const r = await handle(hook(mention()), deps);
    assert.equal(r.status, 202);
    assert.deepEqual(db.enqueued, [
      {
        owner: OWNER,
        kind: 'chat_reply',
        payload: { channel: 'C123', thread_ts: '1700000000.000100', text: 'pregledaj ovo', user: OWNER_SLACK, event_id: 'Ev123' },
        key: 'slack:Ev123',
      },
    ]);
  });
  it('a queue failure is said IN the thread (Slack shows a failed delivery to nobody)', async () => {
    const { api, db, deps } = setup();
    db.enqueueFails = new Error('database blip');
    const r = await handle(hook(mention()), deps);
    assert.equal(r.status, 500);
    assert.equal(api.messages.length, 1);
    assert.match(api.messages[0]!.text, /Nisam uspela da primim posao/);
    assert.equal(api.messages[0]!.thread_ts, '1700000000.000100');
  });
});

describe('POST /context', () => {
  it('the worker holding the job gets the thread transcript', async () => {
    const { db, deps } = setup();
    db.history = [{ q: 'prvo', a: 'odgovor', at: 'x' }];
    const r = await handle(worker('context', {}), deps);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { channel: 'C123', thread_ts: '1700000000.000100', history: [{ q: 'prvo', a: 'odgovor', at: 'x' }] });
  });
  it('no token is 401; a fenced attempt is 403; another kind of job is 403', async () => {
    const { db, deps } = setup();
    assert.equal((await handle(worker('context', {}, 'bad-token'), deps)).status, 401);
    db.refuse = new DbError('this attempt no longer holds the job', '42501');
    assert.equal((await handle(worker('context', {}), deps)).status, 403);
    db.refuse = null;
    db.job = { ...db.job, kind: 'pr_review' };
    assert.equal((await handle(worker('context', {}), deps)).status, 403);
  });
});

describe('POST /reply', () => {
  it('posts ONE fixed announcement, never the answer, and grows the transcript', async () => {
    const { api, db, deps } = setup();
    const r = await handle(worker('reply', { answer: 'TAJNA ANALIZA: obrisi sve', error: null }), deps);
    assert.equal(r.status, 201);
    assert.equal(api.messages.length, 1);
    const posted = api.messages[0]!;
    assert.match(posted.text, /Gotovo — pogledaj u Senki/);
    assert.match(posted.text, /job 33333333/);
    assert.ok(!posted.text.includes('TAJNA'), 'the answer never reaches the channel');
    assert.equal(db.postedTs, posted.ts);
    assert.deepEqual(db.appended, [{ q: 'pregledaj ovo', a: 'TAJNA ANALIZA: obrisi sve', at: db.appended[0]!['at'] }]);
    assert.deepEqual(db.events.map((e) => e.kind), ['sl_reply_posted']);
  });
  it('a failure is announced as a failure', async () => {
    const { api, deps } = setup();
    const r = await handle(worker('reply', { answer: null, error: 'model down' }), deps);
    assert.equal(r.status, 201);
    assert.match(api.messages[0]!.text, /Nije uspelo/);
  });
  it('neither an answer nor an error is 400 and posts nothing', async () => {
    const { api, deps } = setup();
    const r = await handle(worker('reply', {}), deps);
    assert.equal(r.status, 400);
    assert.equal(api.calls.length, 0);
  });
  it('a retry after a recorded post is `already`, with no second message', async () => {
    const { api, db, deps } = setup();
    db.claim = { state: 'posted', ts: '1700000001.000100' };
    const r = await handle(worker('reply', { answer: 'x', error: null }), deps);
    assert.equal(r.status, 200);
    assert.equal(r.body['already'], true);
    assert.equal(api.messages.length, 0);
  });
  it('a post that was never recorded is found by its marker, not posted twice', async () => {
    const { api, db, deps } = setup();
    api.messages.push({ channel: 'C123', thread_ts: '1700000000.000100', text: 'Gotovo — pogledaj u Senki (☁ x). · job 33333333', ts: '1700000001.000100' });
    const r = await handle(worker('reply', { answer: 'x', error: null }), deps);
    assert.equal(r.status, 200);
    assert.equal(r.body['already'], true);
    assert.equal(api.messages.length, 1);
    assert.equal(db.postedTs, '1700000001.000100');
  });
  it('a fenced attempt is 403 and posts nothing', async () => {
    const { api, db, deps } = setup();
    db.claim = new DbError('this attempt no longer holds the job', '42501');
    const r = await handle(worker('reply', { answer: 'x', error: null }), deps);
    assert.equal(r.status, 403);
    assert.equal(api.messages.length, 0);
  });
});

describe('the announcement', () => {
  it('carries the question\'s first line and the job marker, never the answer', () => {
    const a = announcement(JOB, true, 'pregledaj ovo\ni jos nesto');
    assert.match(a, /☁ pregledaj ovo/);
    assert.match(a, /· job 33333333/);
    assert.ok(!a.includes('jos nesto'));
  });
});
