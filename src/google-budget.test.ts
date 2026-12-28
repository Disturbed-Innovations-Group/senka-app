import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetError, GoogleBudget, costFromUsage } from './google-budget.ts';
import { frame, frameReader, issueTicket, meter, type Upstream } from './live-relay.ts';

test('the limit holds: across calls, a restart, a new day and a broken ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-budget-'));
  try {
    const file = join(dir, 'b.json');
    let day = new Date(2026, 11, 17, 10);
    const b = new GoogleBudget(file, () => day);
    b.setLimit(0.01);
    b.reserve('gemini-3.8-live', 0.008);
    assert.throws(() => b.reserve('gemini-3.8-live', 0.008), BudgetError, 'two cannot both pass');
    assert.throws(() => b.reserve('gemini-9-unknown', 0), BudgetError);
    assert.ok(Math.abs(new GoogleBudget(file, () => day).state().spentUsd - 0.008) < 1e-9, 'a restart keeps it');
    day = new Date(2026, 11, 18, 0, 1);
    assert.equal(b.state().spentUsd, 0);
    assert.equal(b.state().limitUsd, 0.01);
    await writeFile(file, '{broken');
    assert.throws(() => new GoogleBudget(file).reserve('gemini-3.8-live', 0), BudgetError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('usage is priced by modality', () => {
  const usd = costFromUsage('models/gemini-3.8-live', {
    promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 1_000_000 }],
    responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 1_000_000 }],
  });
  assert.equal(usd, 15);
});

test('the relay sends its own setup and cuts the talk when the money is gone', () => {
  const sent: string[] = [];
  const toClient: string[] = [];
  let ended = '';
  let closed = false;
  const up: Upstream = { onopen: null, onmessage: null, onclose: null, onerror: null, send: (d) => void sent.push(d), close: () => void (closed = true) };
  const budget = new GoogleBudget(null);
  budget.setLimit(0.001);
  const s = meter({ upstreamUrl: 'x', setup: { model: 'mine' }, model: 'gemini-3.8-live' }, up, { send: (t) => void toClient.push(t), end: (_c, r) => void (ended = r) }, budget);
  s.fromClient(JSON.stringify({ setup: { model: 'theirs' } }));
  up.onopen!();
  assert.deepEqual(sent, [JSON.stringify({ setup: { model: 'mine' } })]);
  // 4 s of the voice speaking at 0.018 USD a minute is over a tenth of a cent.
  const speech = { serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'A'.repeat(256_000) } }] } } };
  up.onmessage!({ data: JSON.stringify(speech) });
  assert.match(ended, /is used up/);
  assert.ok(closed);
  assert.equal(toClient.filter((t) => t.includes('serverContent')).length, 0);
});

test('frames: a masked client message in two pieces is read whole', () => {
  const got: string[] = [];
  const read = frameReader((_o, d) => void got.push(d.toString()));
  const body = Buffer.from('zdravo');
  const mask = Buffer.from([1, 2, 3, 4]);
  const full = Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, Buffer.from(body.map((v, i) => v ^ mask[i % 4]!))]);
  read(full.subarray(0, 3));
  read(full.subarray(3));
  assert.deepEqual(got, ['zdravo']);
  assert.equal(frame(1, body).length, body.length + 2);
  assert.match(issueTicket({ upstreamUrl: 'x', setup: {}, model: 'gemini-3.8-live' }), /^[0-9a-f]{48}$/);
});
