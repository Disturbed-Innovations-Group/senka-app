/**
 * The GitHub gateway (cloud/supabase/functions/github-gateway/core.ts) without
 * a network: a real RSA key, a fake GitHub that VERIFIES the App's JWT with
 * the public key, and a fake database. The end-to-end run through the real
 * Edge runtime and board is github-gateway.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { createHmac, createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  appJwt,
  commentBody,
  DbError,
  GitHub,
  handle,
  marker,
  MAX_COMMENT_CHARS,
  MAX_DIFF_CHARS,
  readMention,
  signatureValid,
  type GatewayDb,
  type GatewayRequest,
} from '../cloud/supabase/functions/github-gateway/core.ts';

const OWNER_GH = 4242;
const OWNER = '11111111-1111-4111-8111-111111111111';
const WORKER_USER = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';
const ATTEMPT = '44444444-4444-4444-8444-444444444444';
const SECRET = 'whsec-test';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PKCS1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const PKCS8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function jwtValid(jwt: string, key: KeyObject): { ok: boolean; claims: Record<string, unknown> } {
  const [h, c, s] = jwt.split('.');
  const v = createVerify('RSA-SHA256');
  v.update(`${h}.${c}`);
  const ok = v.verify(key, Buffer.from(s!.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  return { ok, claims: JSON.parse(Buffer.from(c!, 'base64url').toString()) as Record<string, unknown> };
}

const enc = new TextEncoder();

function prComment(over: { userId?: number; type?: string; body?: string; action?: string; onIssue?: boolean } = {}): Record<string, unknown> {
  return {
    action: over.action ?? 'created',
    repository: { full_name: 'owner/repo' },
    issue: { number: 7, ...(over.onIssue ? {} : { pull_request: { url: 'x' } }) },
    comment: { id: 99, body: over.body ?? '@senka please look', user: { id: over.userId ?? OWNER_GH, login: 'owner', type: over.type ?? 'User' } },
  };
}

/** A fake GitHub: records calls, checks every App JWT against the public key. */
class FakeGitHub {
  calls: string[] = [];
  comments: { id: number; body: string; html_url: string }[] = [];
  headSha = 'a'.repeat(40);
  baseSha = 'e'.repeat(40);
  diffText = 'diff --git a/x b/x\n+delete from assets;\n';
  /** GitHub refuses to render the whole diff (a large PR): 406. */
  diffTooBig = false;
  files: { filename: string; patch?: string }[] = [{ filename: 'm.sql', patch: '+delete from assets;' }];
  /** Moves the head after each N-th PR read, to model a push mid-read. */
  moveEvery = 0;
  pullReads = 0;
  commentAnswer: Record<string, unknown> | null = null;
  installations = 0;
  reactFails = false;
  reactions: string[] = [];
  fetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const auth = (init?.headers as Record<string, string>)['authorization'] ?? '';
    this.calls.push(`${method} ${u.pathname}`);
    const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/repos/owner/repo/installation') {
      const jwt = auth.replace(/^Bearer /, '');
      if (!jwtValid(jwt, publicKey).ok) return json(401, { message: 'bad JWT' });
      return json(200, { id: 555 });
    }
    if (u.pathname === '/app/installations/555/access_tokens') {
      if (!jwtValid(auth.replace(/^Bearer /, ''), publicKey).ok) return json(401, { message: 'bad JWT' });
      this.installations++;
      return json(201, { token: 'ghs_install', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (auth !== 'token ghs_install') return json(401, { message: 'no installation token' });
    if (u.pathname === '/repos/owner/repo/pulls/7') {
      this.pullReads++;
      const sha = this.headSha;
      if (this.moveEvery > 0 && this.pullReads % this.moveEvery === 0) this.headSha = this.headSha.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'));
      return json(200, { title: 'Clean assets', state: 'open', head: { sha, ref: 'feat/x', repo: { full_name: 'fork/repo' } }, base: { sha: this.baseSha, ref: 'main' }, changed_files: this.files.length });
    }
    if (u.pathname.startsWith('/repos/owner/repo/compare/')) {
      if (this.diffTooBig) return json(406, { message: 'Sorry, the diff exceeded the maximum number of files' });
      assert.equal(u.pathname, `/repos/owner/repo/compare/${this.baseSha}...${u.pathname.split('...')[1]}`);
      return new Response(this.diffText, { status: 200 });
    }
    if (u.pathname === '/repos/owner/repo/pulls/7/files') return json(200, this.files);
    if (u.pathname === '/repos/owner/repo/issues/7/comments' && method === 'GET') return json(200, this.comments);
    if (u.pathname === '/repos/owner/repo/issues/7/comments' && method === 'POST') {
      if (this.commentAnswer !== null) return json(201, this.commentAnswer);
      const body = (JSON.parse(String(init?.body)) as { body: string }).body;
      const row = { id: 1000 + this.comments.length, body, html_url: `https://github.com/owner/repo/pull/7#issuecomment-${1000 + this.comments.length}` };
      this.comments.push(row);
      return json(201, row);
    }
    if (u.pathname === '/repos/owner/repo/issues/comments/99/reactions') {
      this.reactions.push((JSON.parse(String(init?.body)) as { content: string }).content);
      return this.reactFails ? json(500, { message: 'down' }) : json(201, {});
    }
    return json(404, { message: `fake has no ${u.pathname}` });
  };
}

class FakeDb implements GatewayDb {
  enqueued: { owner: string; kind: string; payload: unknown; key: string }[] = [];
  events: { kind: string; detail: Record<string, unknown> }[] = [];
  job: { ownerId: string; kind: string; payload: unknown } = { ownerId: OWNER, kind: 'pr_review', payload: { repo: 'owner/repo', pr: 7, comment_id: 99 } };
  refuse: Error | null = null;
  authDown = false;
  claim: { state: 'claimed' | 'posted'; url: string | null } | Error = { state: 'claimed', url: null };
  postedUrl: string | null = null;
  logFails = false;
  async userOf(bearer: string): Promise<string | null> {
    if (this.authDown) throw new Error('auth answered 503');
    return bearer === 'owner-token' ? OWNER : bearer === 'worker-token' ? WORKER_USER : null;
  }
  async enqueue(owner: string, kind: string, payload: unknown, key: string): Promise<string> {
    this.enqueued.push({ owner, kind, payload, key });
    return JOB;
  }
  async claimComment(): Promise<{ state: 'claimed' | 'posted'; url: string | null }> {
    if (this.claim instanceof Error) throw this.claim;
    return this.claim;
  }
  async commentPosted(_job: string, _attempt: string, url: string): Promise<void> {
    if (this.logFails) throw new Error('database blip');
    this.postedUrl = url;
  }
  async attempt(user: string, jobId: string, attemptId: string): Promise<{ ownerId: string; kind: string; payload: unknown }> {
    if (this.refuse !== null) throw this.refuse;
    assert.equal(user, WORKER_USER);
    assert.equal(jobId, JOB);
    assert.equal(attemptId, ATTEMPT);
    return this.job;
  }
  async log(_job: string, _attempt: string | null, kind: string, detail: Record<string, unknown>): Promise<void> {
    if (this.logFails) throw new Error('database blip');
    this.events.push({ kind, detail });
  }
}

function setup(): { gh: FakeGitHub; db: FakeDb; deps: Parameters<typeof handle>[1] } {
  const gh = new FakeGitHub();
  const db = new FakeDb();
  return { gh, db, deps: { config: { webhookSecret: SECRET, ownerGithubId: OWNER_GH, ownerId: OWNER }, db, github: new GitHub({ appId: '123', privateKey: PKCS1, api: 'https://gh.test', fetch: gh.fetch }) } };
}

function hook(body: unknown, opts: { event?: string; secret?: string; delivery?: string } = {}): GatewayRequest {
  const raw = enc.encode(JSON.stringify(body));
  const sig = `sha256=${createHmac('sha256', opts.secret ?? SECRET).update(raw).digest('hex')}`;
  const h: Record<string, string> = { 'x-hub-signature-256': sig, 'x-github-event': opts.event ?? 'issue_comment', 'x-github-delivery': opts.delivery ?? 'd-1' };
  return { method: 'POST', route: 'webhook', header: (n) => h[n] ?? null, raw };
}

function worker(route: 'source' | 'comment', body: Record<string, unknown>, token = 'worker-token'): GatewayRequest {
  const h: Record<string, string> = { authorization: `Bearer ${token}` };
  return { method: 'POST', route, header: (n) => h[n] ?? null, raw: enc.encode(JSON.stringify({ job_id: JOB, attempt_id: ATTEMPT, ...body })) };
}

describe('webhook signature', () => {
  const raw = enc.encode('{"a":1}');
  const sig = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`;
  it('accepts GitHub\'s signature over the raw bytes', async () => assert.equal(await signatureValid(SECRET, raw, sig), true));
  it('refuses a body changed by one byte', async () => assert.equal(await signatureValid(SECRET, enc.encode('{"a":2}'), sig), false));
  it('refuses the wrong secret, a missing header, and an empty configured secret', async () => {
    assert.equal(await signatureValid('other', raw, sig), false);
    assert.equal(await signatureValid(SECRET, raw, null), false);
    assert.equal(await signatureValid('', raw, sig), false);
  });
});

describe('which comments become a review', () => {
  it('the owner\'s @senka on a PR', () => {
    const m = readMention('issue_comment', prComment(), OWNER_GH);
    assert.deepEqual(m, { take: true, request: { repo: 'owner/repo', pr: 7, commentId: 99, requestedBy: 'owner' } });
  });
  for (const [name, body, event] of [
    ['someone else', prComment({ userId: 1 }), 'issue_comment'],
    ['a bot, even with the owner\'s id', prComment({ type: 'Bot' }), 'issue_comment'],
    ['an issue, not a PR', prComment({ onIssue: true }), 'issue_comment'],
    ['an edited comment', prComment({ action: 'edited' }), 'issue_comment'],
    ['@senkabot', prComment({ body: 'ask @senkabot' }), 'issue_comment'],
    ['an e-mail address', prComment({ body: 'mail me at x@senka.dev' }), 'issue_comment'],
    ['another event', prComment(), 'pull_request'],
  ] as const) {
    it(`not: ${name}`, () => assert.equal(readMention(event, body, OWNER_GH).take, false));
  }
  it('@Senka at the start of a line, any case', () => assert.equal(readMention('issue_comment', prComment({ body: 'LGTM?\n@Senka review' }), OWNER_GH).take, true));
});

describe('GitHub App sign-in', () => {
  for (const [name, pem] of [['PKCS#1 (as GitHub gives it)', PKCS1], ['PKCS#8', PKCS8]] as const) {
    it(`signs a JWT GitHub can verify, from a ${name} key`, async () => {
      const jwt = await appJwt('123', pem, 1_700_000_000);
      const v = jwtValid(jwt, publicKey);
      assert.equal(v.ok, true);
      assert.equal(v.claims['iss'], '123');
      assert.ok((v.claims['exp'] as number) - (v.claims['iat'] as number) <= 600, 'GitHub refuses a JWT over 10 minutes');
    });
  }
  it('the installation comes from the REPO, and its token is reused while valid', async () => {
    const { gh, deps } = setup();
    await deps.github.pull('owner/repo', 7);
    await deps.github.pull('owner/repo', 7);
    assert.equal(gh.installations, 1);
    assert.ok(gh.calls.includes('GET /repos/owner/repo/installation'));
  });
});

it('only the owner can look up a pull request source branch, including a fork', async () => {
  const { gh, deps } = setup();
  const lookup = (token: string, repo: string) => handle({
    method: 'POST',
    route: 'pr-ref',
    header: (name) => name === 'authorization' ? 'Bearer ' + token : null,
    raw: enc.encode(JSON.stringify({ repo, number: 7 })),
  }, deps);
  assert.equal((await lookup('invalid-token', 'owner/repo')).status, 401);
  assert.equal((await lookup('worker-token', 'owner/repo')).status, 403);
  assert.equal((await lookup('owner-token', '../repo')).status, 400);
  assert.equal(gh.calls.length, 0);
  const result = await lookup('owner-token', 'owner/repo');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { head: { repo: 'fork/repo', branch: 'feat/x' } });
});

describe('POST /webhook', () => {
  it('a bad signature is 401 and queues nothing', async () => {
    const { db, deps } = setup();
    const r = await handle(hook(prComment(), { secret: 'forged' }), deps);
    assert.equal(r.status, 401);
    assert.equal(db.enqueued.length, 0);
  });
  it('an ignored delivery is 200 with the reason, and queues nothing', async () => {
    const { db, deps } = setup();
    const r = await handle(hook(prComment({ userId: 1 })), deps);
    assert.equal(r.status, 200);
    assert.match(String(r.body['ignored']), /owner/);
    assert.equal(db.enqueued.length, 0);
  });
  it('the owner\'s @senka queues ONE pr_review for the owner, keyed by the delivery, and reacts 👀', async () => {
    const { gh, db, deps } = setup();
    const r = await handle(hook(prComment(), { delivery: 'abc-123' }), deps);
    assert.equal(r.status, 202);
    assert.deepEqual(db.enqueued, [{ owner: OWNER, kind: 'pr_review', payload: { repo: 'owner/repo', pr: 7, comment_id: 99, requested_by: 'owner', delivery: 'abc-123' }, key: 'gh:abc-123' }]);
    assert.ok(gh.calls.includes('POST /repos/owner/repo/issues/comments/99/reactions'));
  });
  it('the board refusing the job is a 500 AND a 😕 on the owner\'s comment -- never a silent loss', async () => {
    const { gh, db, deps } = setup();
    db.enqueue = async () => {
      throw new Error('could not reach the database');
    };
    const r = await handle(hook(prComment()), deps);
    assert.equal(r.status, 500);
    assert.match(String(r.body['error']), /could not queue the review: could not reach the database/);
    assert.equal(gh.calls.filter((c) => c.endsWith('/reactions')).length, 1, 'the 😕 was sent');
  });
  it('a failed 👀 does not fail the delivery: the job is already queued', async () => {
    const { gh, deps } = setup();
    gh.reactFails = true;
    const lines: string[] = [];
    const r = await handle(hook(prComment()), { ...deps, log: (l) => lines.push(l) });
    assert.equal(r.status, 202);
    assert.match(lines.join('\n'), /reaction failed/);
  });
});

describe('POST /source', () => {
  it('no token, or a token that is not a user: 401', async () => {
    const { deps } = setup();
    assert.equal((await handle(worker('source', {}, 'nobody'), deps)).status, 401);
  });
  it('an attempt that no longer holds the job is refused with the board\'s reason', async () => {
    const { db, deps } = setup();
    db.refuse = new DbError('this attempt no longer holds the job', '42501');
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.status, 403);
    assert.match(String(r.body['error']), /no longer holds/);
  });
  it('the board being DOWN is a 503, never "your attempt was fenced"', async () => {
    const { db, deps } = setup();
    db.refuse = new DbError('gateway_attempt: could not reach the database: timeout', null);
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.status, 503);
    assert.match(String(r.body['error']), /could not be asked/);
  });
  it('auth being DOWN is a 503, never "sign in first"', async () => {
    const { db, deps } = setup();
    db.authDown = true;
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.status, 503);
    assert.match(String(r.body['error']), /sign-in could not be checked/);
  });
  it('the diff is pinned to the commit the PR info named (compare base...head)', async () => {
    const { gh, deps } = setup();
    const r = await handle(worker('source', {}), deps);
    assert.ok(gh.calls.includes(`GET /repos/owner/repo/compare/${gh.baseSha}...${gh.headSha}`));
    assert.equal(r.body['via'], 'diff');
  });
  it('a PR too large for GitHub\'s diff is read file by file, and still pinned by a re-read', async () => {
    const { gh, deps } = setup();
    gh.diffTooBig = true;
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.status, 200);
    assert.equal(r.body['via'], 'files');
    assert.match(String(r.body['diff']), /m\.sql[\s\S]*delete from assets/);
  });
  it('a big file in the middle stops the diff there, and every file after it is NAMED as not shown', async () => {
    const { gh, deps } = setup();
    gh.diffTooBig = true;
    gh.files = [
      { filename: 'a.sql', patch: '+select 1;' },
      { filename: 'huge.sql', patch: '+' + 'x'.repeat(MAX_DIFF_CHARS) },
      { filename: 'c.sql', patch: '+delete from assets;' },
    ];
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.body['truncated'], true);
    assert.match(String(r.body['diff']), /a\.sql/);
    assert.doesNotMatch(String(r.body['diff']), /c\.sql/, 'nothing after the first file that does not fit');
    assert.deepEqual(r.body['omitted_files'], ['huge.sql', 'c.sql']);
  });
  it('posting fails on GitHub: a 😕 on the owner\'s @senka, not just the 👀', async () => {
    const { gh, deps } = setup();
    gh.commentAnswer = {};
    await handle(worker('comment', { review: 'one', reviewed_sha: 'a'.repeat(40) }), deps);
    assert.deepEqual(gh.reactions, ['confused']);
  });
  it('a file GitHub gives no patch for is NAMED, not dropped', async () => {
    const { gh, deps } = setup();
    gh.diffTooBig = true;
    gh.files = [{ filename: 'logo.png' }];
    const r = await handle(worker('source', {}), deps);
    assert.match(String(r.body['diff']), /logo\.png\n\(no patch from GitHub/);
  });
  it('a PR that keeps moving while read is a named 409, not a review of a mix of commits', async () => {
    const { gh, deps } = setup();
    gh.diffTooBig = true;
    gh.moveEvery = 1;
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.status, 409);
    assert.match(String(r.body['error']), /kept moving/);
  });
  it('the PR cannot be read: 502 to the worker AND a 😕 on the owner\'s @senka', async () => {
    const { gh, deps } = setup();
    const broken = new GitHub({
      appId: '123',
      privateKey: PKCS1,
      api: 'https://gh.test',
      fetch: async (input, init) => (String(input).includes('/pulls/7') && !String(input).includes('reactions') ? new Response('{"message":"Not Found"}', { status: 404 }) : gh.fetch(input, init)),
    });
    const r = await handle(worker('source', {}), { ...deps, github: broken });
    assert.equal(r.status, 502);
    assert.deepEqual(gh.reactions, ['confused']);
  });
  it('another account\'s job, or a job that is not a PR review, is refused', async () => {
    const a = setup();
    a.db.job = { ...a.db.job, ownerId: '99999999-9999-4999-8999-999999999999' };
    assert.equal((await handle(worker('source', {}), a.deps)).status, 403);
    const b = setup();
    b.db.job = { ...b.db.job, kind: 'ask' };
    assert.equal((await handle(worker('source', {}), b.deps)).status, 403);
  });
  it('the diff is of the JOB\'s repo and PR -- a repo named by the caller is ignored', async () => {
    const { gh, deps } = setup();
    const r = await handle(worker('source', { repo: 'victim/secret', pr: 1 }), deps);
    assert.equal(r.status, 200);
    assert.equal(r.body['repo'], 'owner/repo');
    assert.equal(r.body['head_sha'], gh.headSha);
    assert.match(String(r.body['diff']), /delete from assets/);
    assert.ok(!gh.calls.some((c) => c.includes('victim')));
  });
  it('a huge diff is cut and SAYS so', async () => {
    const { gh, deps } = setup();
    gh.diffText = 'x'.repeat(MAX_DIFF_CHARS + 10);
    const r = await handle(worker('source', {}), deps);
    assert.equal(r.body['truncated'], true);
    assert.equal(String(r.body['diff']).length, MAX_DIFF_CHARS);
    assert.equal(r.body['diff_chars'], MAX_DIFF_CHARS + 10);
  });
});

describe('POST /comment', () => {
  const sha = 'a'.repeat(40);
  it('posts one comment carrying the job marker, and logs it on the board', async () => {
    const { gh, db, deps } = setup();
    const r = await handle(worker('comment', { review: 'Found `delete from assets;`', reviewed_sha: sha }), deps);
    assert.equal(r.status, 201);
    assert.equal(gh.comments.length, 1);
    assert.ok(gh.comments[0]!.body.includes(marker(JOB)));
    assert.equal(db.events[0]?.kind, 'gh_comment_posted');
  });
  it('a retry finds the first comment by its marker and posts no twin', async () => {
    const { gh, deps } = setup();
    await handle(worker('comment', { review: 'one', reviewed_sha: sha }), deps);
    const again = await handle(worker('comment', { review: 'one', reviewed_sha: sha }), deps);
    assert.equal(again.status, 200);
    assert.equal(again.body['already'], true);
    assert.equal(gh.comments.length, 1);
  });
  it('a PR that moved on since the reviewed commit is SAID in the comment', async () => {
    const { gh, deps } = setup();
    gh.headSha = 'b'.repeat(40);
    const r = await handle(worker('comment', { review: 'ok', reviewed_sha: sha }), deps);
    assert.equal(r.body['moved'], true);
    assert.match(gh.comments[0]!.body, /review is of `aaaaaaa`.*moved to `bbbbbbb`/);
  });
  it('posted, then the database blips: still 201 posted -- the comment IS on the PR -- with audit_logged false', async () => {
    const { gh, db, deps } = setup();
    db.logFails = true;
    const r = await handle(worker('comment', { review: 'one', reviewed_sha: sha }), deps);
    assert.equal(r.status, 201);
    assert.equal(r.body['posted'], true);
    assert.equal(r.body['audit_logged'], false);
    assert.equal(gh.comments.length, 1);
  });
  it('another attempt already posted (recorded on the board): no second comment', async () => {
    const { gh, db, deps } = setup();
    db.claim = { state: 'posted', url: 'https://github.com/x#1' };
    const r = await handle(worker('comment', { review: 'one', reviewed_sha: sha }), deps);
    assert.equal(r.body['already'], true);
    assert.equal(gh.comments.length, 0);
  });
  it('fenced at the claim (the lease ran out after the first check): 403, nothing posted', async () => {
    const { gh, db, deps } = setup();
    db.claim = new DbError('this attempt no longer holds the job', '42501');
    const r = await handle(worker('comment', { review: 'one', reviewed_sha: sha }), deps);
    assert.equal(r.status, 403);
    assert.equal(gh.comments.length, 0);
  });
  it('GitHub answers 201 without saying which comment: not reported as posted', async () => {
    const { gh, deps } = setup();
    gh.commentAnswer = {};
    const r = await handle(worker('comment', { review: 'one', reviewed_sha: sha }), deps);
    assert.equal(r.status, 502);
  });
  it('a @senka from someone else is logged with their GitHub id (a wrong owner id must not be silent)', async () => {
    const { deps } = setup();
    const lines: string[] = [];
    await handle(hook(prComment({ userId: 777 })), { ...deps, log: (l) => lines.push(l) });
    assert.match(lines.join('\n'), /GitHub user 777.*GITHUB_OWNER_ID is 4242/);
  });
  it('an empty review or a missing sha is refused, not posted', async () => {
    const { gh, deps } = setup();
    assert.equal((await handle(worker('comment', { review: ' ', reviewed_sha: sha }), deps)).status, 400);
    assert.equal((await handle(worker('comment', { review: 'x' }), deps)).status, 400);
    assert.equal(gh.comments.length, 0);
  });
  it('a review longer than GitHub allows is cut, says so, and keeps the marker', () => {
    const body = commentBody(JOB, 'r'.repeat(MAX_COMMENT_CHARS * 2), sha, sha);
    assert.ok(body.length <= MAX_COMMENT_CHARS);
    assert.match(body, /review cut here/);
    assert.ok(body.endsWith(marker(JOB)));
  });
});

describe('failures are named', () => {
  it('GitHub refusing is a 502 with GitHub\'s message, not a 200', async () => {
    const { deps } = setup();
    const broken = new GitHub({ appId: '123', privateKey: PKCS1, api: 'https://gh.test', fetch: async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }) });
    const r = await handle(worker('source', {}), { ...deps, github: broken });
    assert.equal(r.status, 502);
    assert.match(String(r.body['error']), /Bad credentials/);
  });
  it('anything but POST is 405', async () => {
    const { deps } = setup();
    assert.equal((await handle({ ...worker('source', {}), method: 'GET' }, deps)).status, 405);
  });
});
