/**
 * The Slack gateway, live: the signature check and url_verification against
 * the DEPLOYED function. No job is queued and nothing is posted to Slack --
 * those paths need a real app mention and are exercised by hand after the
 * app's test install (docs/SLACK-GATEWAY.md).
 *
 * Set to run:
 *   SENKA_SLACK_LIVE=1
 *   SLACK_GATEWAY_URL      https://<project>.supabase.co/functions/v1/slack-gateway
 *   SLACK_SIGNING_SECRET   the app's signing secret (the test signs with it)
 */

import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';

const URL_ = (process.env['SLACK_GATEWAY_URL'] ?? '').replace(/\/+$/, '');
const SECRET = process.env['SLACK_SIGNING_SECRET'] ?? '';
const missing = [
  ...(process.env['SENKA_SLACK_LIVE'] === '1' ? [] : ['SENKA_SLACK_LIVE=1']),
  ...(URL_ !== '' ? [] : ['SLACK_GATEWAY_URL']),
  ...(SECRET !== '' ? [] : ['SLACK_SIGNING_SECRET']),
];
const skipLive = missing.length === 0 ? false : `set ${missing.join(', ')} (see the header of this file)`;

function post(route: string, body: unknown, secret = SECRET): Promise<Response> {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
  return fetch(`${URL_}/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slack-signature': sig, 'x-slack-request-timestamp': ts },
    body: raw,
  });
}

it('live gateway reachable', { skip: skipLive }, () => {});

describe('the deployed slack-gateway', { skip: skipLive }, () => {
  it('answers url_verification with the challenge', async () => {
    const res = await post('webhook', { type: 'url_verification', challenge: 'live-check-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { challenge: 'live-check-1' });
  });
  it('refuses a wrongly signed delivery with 401', async () => {
    const res = await post('webhook', { type: 'url_verification', challenge: 'x' }, 'forged-secret');
    assert.equal(res.status, 401);
  });
  it('refuses an unsigned worker call with 401', async () => {
    const res = await fetch(`${URL_}/context`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: '33333333-3333-4333-8333-333333333333', attempt_id: '44444444-4444-4444-8444-444444444444' }),
    });
    assert.equal(res.status, 401);
  });
});
