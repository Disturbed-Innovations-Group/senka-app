import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';

import { clearKnownSecrets, useKnownSecrets } from './providers.ts';
import { cutBytes, redactForShare, SHARE_TOOL_BYTES } from './share-redact.ts';
import type { Record_ } from './state.ts';

// Built at runtime so this file itself never contains a key-shaped literal a
// scanner would flag.
const FAKE_SK = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-');
const FAKE_GHP = 'ghp_' + 'Z'.repeat(36);
const FAKE_AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const BARE_HEX = 'f3a9c1d27be04e6a'; // a vendor key with no recognisable shape
const PEM = '-----BEGIN ' + 'PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----';
const BIG = 'L'.repeat(50 * 1024);

const at = '2026-10-04T12:00:00.000Z';
const fixture: Record_[] = [
  {
    t: 'session', at, id: 's-1', title: 'Acme Corp refund bug', workDir: 'C:\\Users\\Ana\\clients\\acme',
    scope: ['C:\\Users\\Ana\\clients\\acme\\src'], autoApprove: true, playbookId: 'pb-1',
    playbookPath: 'C:\\Users\\Ana\\playbooks\\acme.md', playbookBrief: 'Acme house rules',
  },
  { t: 'rename', at, title: 'Acme Corp refund bug, round 2' },
  { t: 'user', at, text: 'Why does C:\\Users\\Ana\\clients\\acme\\src\\refund.ts fail? See /home/ana/acme/logs/out.log and https://example.com/a/b' },
  { t: 'assistant', at, provider: 'claude', text: `The key ${FAKE_SK} is hard-coded; also ${FAKE_GHP}, ${FAKE_AWS}, ${BARE_HEX}.\n${PEM}\nand/or check it.` },
  { t: 'tool', at, provider: 'claude', name: 'read_file', input: { path: 'C:/Users/Ana/clients/acme/src/refund.ts' }, callId: 'c1' },
  { t: 'result', at, ok: true, detail: BIG, callId: 'c1' },
  { t: 'tool', at, provider: 'claude', name: 'write_file', input: { path: 'x.ts', content: BIG } },
  { t: 'moved', at, workDir: 'C:\\Users\\Ana\\senka-wt\\acme', branch: 'fix/acme' },
];

describe('redactForShare', () => {
  useKnownSecrets([BARE_HEX]);
  after(() => clearKnownSecrets());
  const { records, redactedCount, bytes } = redactForShare(fixture);
  const text = JSON.stringify(records);

  it('prints the redacted fixture (abbreviated) for the reader of the test log', () => {
    console.log(JSON.stringify(records, (_k, v: unknown) => (typeof v === 'string' && v.length > 160 ? `${v.slice(0, 80)}…(${v.length} chars)…${v.slice(-40)}` : v), 1));
    console.log({ redactedCount, bytes });
  });

  it('1. only the conversation travels: no session head, rename or move', () => {
    assert.deepEqual(records.map((r) => r.t), ['user', 'assistant', 'tool', 'result', 'tool']);
    assert.ok(!text.includes('Acme Corp'), 'no title anywhere');
    assert.ok(!text.includes('Ana'), 'no user folder anywhere');
  });

  it('2. tool calls and results are cut to 2 KB with the omitted byte count', () => {
    const result = records.find((r) => r.t === 'result');
    assert.ok(result?.t === 'result');
    assert.ok(result.detail.endsWith(`…[${BIG.length - SHARE_TOOL_BYTES} bytes omitted]`), result.detail.slice(-40));
    assert.ok(Buffer.byteLength(result.detail) < SHARE_TOOL_BYTES + 40);
    const big = records.find((r) => r.t === 'tool' && r.name === 'write_file');
    assert.ok(big?.t === 'tool' && typeof big.input === 'string' && big.input.includes('bytes omitted]'));
    // A small input keeps its structure, its path collapsed.
    const small = records.find((r) => r.t === 'tool' && r.name === 'read_file');
    assert.ok(small?.t === 'tool');
    assert.deepEqual(small.input, { path: 'refund.ts' });
  });

  it('3. secrets are gone: shapes, a PEM block, and a known bare value', () => {
    for (const s of [FAKE_SK, FAKE_GHP, FAKE_AWS, BARE_HEX, 'BEGIN PRIVATE KEY', 'MIIEvQIBADANBg']) {
      assert.ok(!text.includes(s), `${s.slice(0, 12)}… survived`);
    }
    assert.equal(redactedCount, 5);
  });

  it('4. absolute paths collapse to their last segment; URLs and prose slashes stay', () => {
    const user = records.find((r) => r.t === 'user');
    assert.ok(user?.t === 'user');
    assert.equal(user.text, 'Why does refund.ts fail? See out.log and https://example.com/a/b');
    const asst = records.find((r) => r.t === 'assistant');
    assert.ok(asst?.t === 'assistant' && asst.text.includes('and/or check it.'));
  });

  it('bytes is the size of what would be sent', () => {
    assert.equal(bytes, Buffer.byteLength(text));
    assert.ok(bytes < 12 * 1024, `the 100 KB fixture should shrink to a few KB, got ${bytes}`);
  });

  it('does not mutate its input', () => {
    assert.equal((fixture[0] as { title: string }).title, 'Acme Corp refund bug');
    assert.equal((fixture[5] as { detail: string }).detail.length, BIG.length);
  });
});

// --------------------------------------------------------------------------
// The silent-failure review's misses: credential shapes, credential-named
// values, spaced/UNC/home paths, and what the sender must never upload.
// Fake values, assembled at runtime so no literal looks like a real key.
// --------------------------------------------------------------------------

const J = (...p: string[]) => p.join('');
const FAKE_JWT = J('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', '.', 'eyJyb2xlIjoic2VydmljZV9yb2xlIn0', '.', 'c2lnbmF0dXJlLWZha2UtZmFrZQ');
const FAKE_STRIPE = J('sk', '_live_', '51Habcdefghijklmnopqrstu');
const FAKE_STRIPE_R = J('rk', '_test_', '51Habcdefghijklmnopqrstu');
const FAKE_NPM = J('npm', '_', 'a'.repeat(36));
const FAKE_XAPP = J('xapp', '-1-A0123456789-0123456789-abcdef');
const FAKE_ANT_ADMIN = J('sk', '-ant-admin01-', 'q'.repeat(40));
const ENV_DUMP = [
  '# local env',
  `SUPABASE_SERVICE_ROLE_KEY=${FAKE_JWT}`,
  'DATABASE_PASSWORD=hunter2-but-longer',
  'export OPENAI_API_KEY="plain-looking-value-123"',
  'STRIPE_SECRET=whsec_0123456789abcdef',
  'DB_PWD=x9',
  'GCP_CREDENTIALS_JSON={"type":"service_account"}',
  'PUBLIC_SITE_URL=https://www.example.com',
  'DATABASE_URL=postgresql://postgres:sup3r-s3cret@db.example.com:5432/postgres',
].join('\n');

describe('redactForShare: credentials the first pass missed', () => {
  const recs: Record_[] = [
    { t: 'user', at, text: ENV_DUMP },
    { t: 'tool', at, provider: 'claude', name: 'bash', input: { command: 'cat .env' }, callId: 'e1' },
    { t: 'result', at, ok: true, detail: ENV_DUMP, callId: 'e1' },
    {
      t: 'assistant', at, provider: 'claude',
      text: `curl -H "Authorization: Bearer abcdefghij0123456789" ; ${FAKE_STRIPE} ${FAKE_STRIPE_R} ${FAKE_NPM} ${FAKE_XAPP} ${FAKE_ANT_ADMIN} https://ana:pa55word@git.example.com/repo.git`,
    },
    { t: 'tool', at, provider: 'claude', name: 'http', input: { url: 'https://api.example.com', apiKey: 'opaque', headers: { Authorization: 'whatever-format' } }, callId: 'e2' },
  ];
  const { records: out, redactedCount } = redactForShare(recs);
  const text = JSON.stringify(out);

  it('a .env dump keeps the names and loses every credential value, as a message and as a cat .env result', () => {
    const user = out[0];
    const result = out[2];
    assert.ok(user?.t === 'user' && result?.t === 'result');
    for (const body of [user.text, result.detail]) {
      assert.match(body, /^SUPABASE_SERVICE_ROLE_KEY=\[redacted\]$/m);
      assert.match(body, /^DATABASE_PASSWORD=\[redacted\]$/m);
      assert.match(body, /^export OPENAI_API_KEY=\[redacted\]$/m);
      assert.match(body, /^STRIPE_SECRET=\[redacted\]$/m);
      assert.match(body, /^DB_PWD=\[redacted\]$/m);
      assert.match(body, /^GCP_CREDENTIALS_JSON=\[redacted\]$/m);
      assert.match(body, /^PUBLIC_SITE_URL=https:\/\/www\.example\.com$/m, 'a name that is not a credential keeps its value');
      assert.match(body, /postgresql:\/\/postgres:\[redacted\]@db\.example\.com/);
    }
    for (const s of ['hunter2', 'plain-looking-value', 'whsec_', 'sup3r-s3cret', 'service_account', FAKE_JWT]) assert.ok(!text.includes(s), `${s} survived`);
  });

  it('Bearer tokens, Stripe, npm, Slack app, Anthropic admin keys and URL passwords', () => {
    for (const s of ['abcdefghij0123456789', FAKE_STRIPE, FAKE_STRIPE_R, FAKE_NPM, FAKE_XAPP, FAKE_ANT_ADMIN, 'pa55word']) {
      assert.ok(!text.includes(s), `${s.slice(0, 14)}… survived`);
    }
    assert.match(text, /Bearer \[redacted\]/);
    assert.match(text, /https:\/\/ana:\[redacted\]@git\.example\.com/);
  });

  it('any string under a credential-named key goes whole, whatever its shape', () => {
    const http = out[4];
    assert.ok(http?.t === 'tool');
    assert.deepEqual(http.input, { url: 'https://api.example.com', apiKey: '[redacted]', headers: { Authorization: '[redacted]' } });
  });

  it('every replacement is counted', () => {
    // 8 env lines x2 bodies (7 named + DATABASE_URL's password) = 14, the
    // assistant's 7, and the two keyed values.
    assert.equal(redactedCount, 14 + 7 + 2);
  });
});

describe('redactForShare: credentials inside a command line', () => {
  const one = (text: string) => {
    const r = redactForShare([{ t: 'user', at, text }]);
    return { text: (r.records[0] as { text: string }).text, n: r.redactedCount };
  };

  it('an assignment after &&, ;, | or a space, with or without export', () => {
    assert.deepEqual(one('cd x && export STRIPE_KEY=zzz9 && run'), { text: 'cd x && export STRIPE_KEY=[redacted] && run', n: 1 });
    assert.deepEqual(one('true; API_TOKEN="q w e" npm start'), { text: 'true; API_TOKEN=[redacted] npm start', n: 1 });
    assert.deepEqual(one('echo hi | DB_PASSWORD=p4ss ./x'), { text: 'echo hi | DB_PASSWORD=[redacted] ./x', n: 1 });
    assert.deepEqual(one('run PORT=8080 NODE_ENV=prod'), { text: 'run PORT=8080 NODE_ENV=prod', n: 0 }, 'non-credential names keep their values');
  });

  it('long credential flags, space and = forms; ordinary flags untouched', () => {
    assert.equal(one('tool --api-key zzz1 go').text, 'tool --api-key [redacted] go');
    assert.equal(one('tool --api-key=zzz2 go').text, 'tool --api-key=[redacted] go');
    assert.equal(one('gh --token zzz3').text, 'gh --token [redacted]');
    assert.equal(one('psql --password=zzz4').text, 'psql --password=[redacted]');
    assert.equal(one('x --secret "zz z5"').text, 'x --secret [redacted]');
    assert.equal(one('x --auth-token zzz6').text, 'x --auth-token [redacted]');
    assert.equal(one('ssh -p 8080 host --port 22 --verbose').text, 'ssh -p 8080 host --port 22 --verbose');
    assert.equal(one('x --token --verbose').text, 'x --token --verbose', 'a flag followed by another flag has no value to take');
  });

  it('stays linear on a pathological name (ReDoS-safe)', () => {
    const t0 = Date.now();
    one(`${'A'.repeat(200_000)}KEYX ${'B_'.repeat(50_000)}`);
    one(`--${'a'.repeat(200_000)} v`);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  });
});

describe('redactForShare: paths that used to leak', () => {
  const recs: Record_[] = [
    { t: 'user', at, text: 'open C:\\Users\\Ana Smith\\client-x\\src\\app.ts now' },
    { t: 'user', at, text: 'the share \\\\fileserver\\Clients\\Acme Corp\\brief.docx is old' },
    { t: 'user', at, text: 'see ~/work/acme-secret/notes.md and /home/ana smith/acme/x.log too' },
    { t: 'user', at, text: 'forward slashes C:/Users/Ana Smith/acme/y.ts and https://example.com/a/b' },
  ];
  const out = redactForShare(recs).records.map((r) => (r.t === 'user' ? r.text : ''));

  it('a drive path with spaces in folder names collapses whole', () => {
    assert.equal(out[0], 'open app.ts now');
    assert.equal(out[3], 'forward slashes y.ts and https://example.com/a/b');
  });
  it('a UNC path collapses', () => {
    assert.equal(out[1], 'the share brief.docx is old');
  });
  it('home and POSIX paths collapse, spaces included', () => {
    assert.equal(out[2], 'see notes.md and x.log too');
  });
  it('no folder name survives anywhere', () => {
    for (const s of ['Ana', 'Smith', 'client-x', 'fileserver', 'Acme', 'acme-secret']) assert.ok(!out.join('\n').includes(s), `${s} survived`);
  });
});

describe('redactForShare: what the sender never uploads', () => {
  it('drops records the recipient would drop, strips machine-local fields, caps every text field', () => {
    const recs = [
      { t: 'approval', at, fingerprint: 'bash:x', reason: 'r', granted: true },
      { t: 'mode', at, planOnly: false },
      { t: 'bg', at, id: 'b', event: 'exit', detail: 'x'.repeat(10_000) },
      { t: 'worker', at, provider: 'x', branch: 'b', report: 'y'.repeat(10_000) },
      { t: 'user', at, text: 'hi', by: 'person-1', images: [{ id: 'i', mime: 'image/png', bytes: 1 }] },
      { t: 'outcome', at, provider: 'claude', status: 'done', report: 'r'.repeat(10_000), proposalId: 'p', proposalPath: 'C:\\x.diff' },
      { t: 'assistant', at, provider: 'claude', text: 'a'.repeat(40_000) },
    ] as unknown as Record_[];
    const { records: out } = redactForShare(recs);
    assert.deepEqual(out.map((r) => r.t), ['user', 'outcome', 'assistant']);
    const user = out[0] as { by?: unknown; images?: unknown };
    assert.deepEqual([user.by, user.images], [undefined, undefined]);
    const outcome = out[1] as { report: string; proposalPath?: unknown };
    assert.equal(outcome.proposalPath, undefined);
    assert.ok(Buffer.byteLength(outcome.report) < SHARE_TOOL_BYTES + 40, 'outcome.report capped at 2 KB');
    const asst = out[2] as { text: string };
    assert.ok(Buffer.byteLength(asst.text) < 32_768 + 40 && asst.text.endsWith('bytes omitted]'), 'assistant text capped at 32 KB');
  });
});

describe('cutBytes', () => {
  it('never splits a multi-byte character', () => {
    const s = 'ž'.repeat(2000); // 2 bytes each
    const out = cutBytes(s, 2047);
    assert.ok(!out.includes('\uFFFD'));
    assert.ok(out.startsWith('ž'.repeat(1023) + '…[1954 bytes omitted]'));
  });
  it('leaves a short string alone', () => {
    assert.equal(cutBytes('hello'), 'hello');
  });
});
