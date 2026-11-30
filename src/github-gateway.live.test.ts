/**
 * `@senka` in a PR, end to end against REAL services: the gateway Edge
 * Function served by the Supabase Edge runtime, the real job board, a real
 * worker account -- and a fake GitHub on this machine that checks the App's
 * JWT with the public key, so the App sign-in is real too. Only the models
 * are fakes (no quota spent).
 *
 * Setup (once per run; the function's env must exist before it starts):
 *   cd cloud && supabase start && supabase migration up --local
 *   an owner account, an RSA key pair, and an env file for the function:
 *     SUPABASE env, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET,
 *     GITHUB_OWNER_ID, SENKA_OWNER_ID, GITHUB_API_URL=http://host.docker.internal:<port>
 *   supabase functions serve --env-file <file> --no-verify-jwt
 *
 *   SENKA_CLOUD_TEST_URL, SENKA_CLOUD_TEST_KEY        the local stack
 *   SENKA_GATEWAY_TEST_OWNER_EMAIL, _OWNER_PASSWORD   the owner the function serves
 *   SENKA_GATEWAY_TEST_SECRET                         the webhook secret
 *   SENKA_GATEWAY_TEST_OWNER_GH                       the owner's GitHub id
 *   SENKA_GATEWAY_TEST_PUBKEY                         path to the App public key (PEM)
 *   SENKA_GATEWAY_TEST_GH_PORT                        where the fake GitHub listens
 */

import { strict as assert } from 'node:assert';
import { createHmac, createVerify, randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { runReview } from './cloud-review.ts';
import { COMPARE_SYSTEM } from './compare.ts';
import { JobBoard } from './job-board.ts';
import type { Provider, Turn } from './providers.ts';

const env = (n: string): string => process.env[n] ?? '';
const URL_ = env('SENKA_CLOUD_TEST_URL');
const KEY = env('SENKA_CLOUD_TEST_KEY');
const GATEWAY = `${URL_}/functions/v1/github-gateway`;
const need = ['SENKA_CLOUD_TEST_URL', 'SENKA_CLOUD_TEST_KEY', 'SENKA_GATEWAY_TEST_OWNER_EMAIL', 'SENKA_GATEWAY_TEST_OWNER_PASSWORD', 'SENKA_GATEWAY_TEST_SECRET', 'SENKA_GATEWAY_TEST_OWNER_GH', 'SENKA_GATEWAY_TEST_PUBKEY', 'SENKA_GATEWAY_TEST_GH_PORT'];
const missing = need.filter((n) => env(n) === '');
const skipLive = missing.length === 0 ? false : `set ${missing.join(', ')} (see the header of this file)`;

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
const clouds: Cloud[] = [];
let server: Server | null = null;
after(async () => {
  for (const c of clouds) c.stop();
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function cloudFor(email: string, password: string, create: boolean): Promise<Cloud> {
  const root = await mkdtemp(join(tmpdir(), 'senka-gateway-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  if (create) await c.signUp(email, password);
  else await c.signIn(email, password);
  return c;
}

/** The fake GitHub: one repo, one PR; every App JWT verified with the public key. */
const gh = {
  repo: `owner/repo-${randomUUID().slice(0, 6)}`,
  headSha: 'c0ffee'.padEnd(40, '0'),
  comments: [] as { id: number; body: string; html_url: string }[],
  reactions: 0,
  jwtChecks: 0,
  badJwt: 0,
};

function verifyJwt(jwt: string, pem: string): boolean {
  const [h, c, s] = jwt.split('.');
  if (!h || !c || !s) return false;
  const v = createVerify('RSA-SHA256');
  v.update(`${h}.${c}`);
  return v.verify(pem, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

async function startFakeGitHub(pem: string, port: number): Promise<void> {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      const auth = String(req.headers['authorization'] ?? '');
      const json = (code: number, body: unknown): void => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (path === `/repos/${gh.repo}/installation` || path === '/app/installations/77/access_tokens') {
        gh.jwtChecks++;
        if (!verifyJwt(auth.replace(/^Bearer /, ''), pem)) {
          gh.badJwt++;
          return json(401, { message: 'A JSON web token could not be decoded' });
        }
        return path.endsWith('installation') ? json(200, { id: 77 }) : json(201, { token: 'ghs_live', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (auth !== 'token ghs_live') return json(401, { message: 'Bad credentials' });
      if (path === `/repos/${gh.repo}/pulls/3`) {
        return json(200, { title: 'Tidy assets', state: 'open', head: { sha: gh.headSha, ref: 'feat/tidy' }, base: { sha: 'b'.repeat(40), ref: 'main' }, changed_files: 1 });
      }
      if (path === `/repos/${gh.repo}/compare/${'b'.repeat(40)}...${gh.headSha}` && req.headers['accept'] === 'application/vnd.github.v3.diff') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('diff --git a/m.sql b/m.sql\n+delete from assets;\n');
      }
      if (path === `/repos/${gh.repo}/issues/3/comments` && req.method === 'GET') return json(200, gh.comments);
      if (path === `/repos/${gh.repo}/issues/3/comments` && req.method === 'POST') {
        const row = { id: 5000 + gh.comments.length, body: (JSON.parse(raw) as { body: string }).body, html_url: `https://github.test/c/${5000 + gh.comments.length}` };
        gh.comments.push(row);
        return json(201, row);
      }
      if (path === `/repos/${gh.repo}/issues/comments/901/reactions`) {
        gh.reactions++;
        return json(201, {});
      }
      json(404, { message: `fake GitHub has no ${path}` });
    });
  });
  await new Promise<void>((r) => server!.listen(port, '0.0.0.0', () => r()));
}

async function deliver(body: unknown, opts: { delivery: string; secret?: string }): Promise<{ status: number; body: Record<string, unknown> }> {
  const raw = JSON.stringify(body);
  const sig = `sha256=${createHmac('sha256', opts.secret ?? env('SENKA_GATEWAY_TEST_SECRET')).update(raw).digest('hex')}`;
  const res = await fetch(`${GATEWAY}/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'issue_comment', 'x-github-delivery': opts.delivery, 'x-hub-signature-256': sig },
    body: raw,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const mention = (userId: number) => ({
  action: 'created',
  repository: { full_name: gh.repo },
  issue: { number: 3, pull_request: { url: 'x' } },
  comment: { id: 901, body: '@senka is this safe?', user: { id: userId, login: 'owner', type: 'User' } },
});

function fakeModel(id: string): Provider {
  return {
    id,
    capabilities: [],
    async send(_m, tools, system): Promise<Turn> {
      assert.deepEqual(tools, []);
      const text = system === COMPARE_SYSTEM ? 'AGREED -- unguarded delete' : 'm.sql:1 -- high -- `delete from assets;` deletes every row -- add a WHERE';
      return { text, toolCalls: [], stop: 'end', model: `${id}-live`, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
}

it('live gateway reachable', { skip: skipLive }, () => {});

describe('@senka on a PR, through the served gateway and the real board', { skip: skipLive }, () => {
  let owner: Cloud;
  let worker: Cloud;
  let workerId: string;
  const ownerGh = Number(env('SENKA_GATEWAY_TEST_OWNER_GH'));

  before(async () => {
    await startFakeGitHub(await readFile(env('SENKA_GATEWAY_TEST_PUBKEY'), 'utf8'), Number(env('SENKA_GATEWAY_TEST_GH_PORT')));
    owner = await cloudFor(env('SENKA_GATEWAY_TEST_OWNER_EMAIL'), env('SENKA_GATEWAY_TEST_OWNER_PASSWORD'), false);
    const code = await new JobBoard(owner).createEnrolment(`gw-${randomUUID().slice(0, 6)}`);
    worker = await cloudFor(`gw-worker-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9', true);
    workerId = await new JobBoard(worker).enrol(code);
  });

  it('a forged signature is refused and queues nothing', async () => {
    const r = await deliver(mention(ownerGh), { delivery: randomUUID(), secret: 'forged' });
    assert.equal(r.status, 401);
  });

  it('someone else\'s @senka is acknowledged and ignored', async () => {
    const r = await deliver(mention(ownerGh + 1), { delivery: randomUUID() });
    assert.equal(r.status, 200);
    assert.match(String(r.body['ignored']), /owner/);
  });

  it('the owner\'s @senka -> one job (also on redelivery) -> review read and posted ONCE -> fenced afterwards', async () => {
    const delivery = randomUUID();
    const first = await deliver(mention(ownerGh), { delivery });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const again = await deliver(mention(ownerGh), { delivery });
    assert.equal(again.status, 202);
    assert.equal(again.body['job'], first.body['job'], 'GitHub redelivering the same delivery finds the same job');
    assert.ok(gh.reactions >= 1, 'the comment got its 👀');
    assert.ok(gh.jwtChecks > 0 && gh.badJwt === 0, 'the App JWT was verified with the public key');

    const board = new JobBoard(worker);
    const job = await board.claim(workerId, ['pr_review'], 120);
    assert.ok(job !== null, 'the worker claims the pr_review job');
    assert.equal(job.jobId, first.body['job']);

    const gateway = (route: 'source' | 'comment', body: Record<string, unknown>) => worker.invoke<Record<string, unknown>>(`github-gateway/${route}`, body);
    const r = await runReview(job.payload, { jobId: job.jobId, attemptId: job.attemptId }, [fakeModel('kimi'), fakeModel('deepseek')], gateway);
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(gh.comments.length, 1);
    assert.match(gh.comments[0]!.body, /delete from assets/);
    assert.ok(gh.comments[0]!.body.includes(`<!-- senka-job:${job.jobId} -->`));

    // The same attempt asking to post again finds its comment: no twin.
    const twice = await gateway('comment', { job_id: job.jobId, attempt_id: job.attemptId, review: 'again', reviewed_sha: gh.headSha });
    assert.equal(twice['already'], true);
    assert.equal(gh.comments.length, 1);

    // Even when GitHub's list does not show it yet (lag), the board's claim
    // remembers it was posted: the comment list is emptied, still no twin.
    const shown = gh.comments.splice(0);
    const lagged = await gateway('comment', { job_id: job.jobId, attempt_id: job.attemptId, review: 'again', reviewed_sha: gh.headSha });
    assert.equal(lagged['already'], true, 'the board recorded the post');
    assert.equal(gh.comments.length, 0);
    gh.comments.push(...shown);

    assert.equal(await board.finish(job.attemptId, r.ok, r.result), true);

    // Finished: the attempt no longer holds the job. A real HTTP call to the
    // served function is refused with the board's own reason.
    const res = await fetch(`${GATEWAY}/source`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: KEY, authorization: `Bearer ${await workerToken(worker)}` },
      body: JSON.stringify({ job_id: job.jobId, attempt_id: job.attemptId }),
    });
    assert.equal(res.status, 403);
    assert.match(String(((await res.json()) as { error?: unknown }).error), /no longer holds/);
  });

  it('the owner\'s own token is not a worker: refused', async () => {
    const res = await fetch(`${GATEWAY}/source`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: KEY, authorization: `Bearer ${await workerToken(owner)}` },
      body: JSON.stringify({ job_id: randomUUID(), attempt_id: randomUUID() }),
    });
    assert.equal(res.status, 403);
  });

  it('no token at all: 401', async () => {
    const res = await fetch(`${GATEWAY}/source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
  });
});

/** The access token a Cloud holds, read the way the app does -- through a call that needs it. */
async function workerToken(c: Cloud): Promise<string> {
  return (c as unknown as { accessToken(): Promise<string> }).accessToken();
}
