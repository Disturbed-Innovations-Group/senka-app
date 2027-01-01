/**
 * Codex on the hub (hub.ts, cli-provider.ts hubCodexStep).
 *
 * A computer with a hub and no Codex of its own runs its Codex steps there. The
 * hub builds the command line itself (codexArgs), writes the answer schema and
 * the pictures under its own names, and the prompt crosses on stdin. A
 * stand-in CLI is started BY THE HUB and reports what it was given.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { addPerson, startHub } from './hub.ts';
import { readSpec } from './hub-protocol.ts';
import { AvailabilityService } from './availability-service.ts';
import { cliProvider, codexRunsOnHub, codexUsageText } from './cli-provider.ts';
import { PlanUsage, parseCodexRateLimits } from './plan-usage.ts';
import { KNOWN_PROVIDERS, availability } from './providers.ts';

import { liveText } from './cli-live.ts';
import { withCodexLive } from './codex-live.ts';

const FAKE_CODEX = `
import { readFileSync, statSync } from 'node:fs';
const argv = process.argv.slice(2);
const image = argv.find((a) => a.startsWith('--image='));
const file = image === undefined ? '' : image.slice('--image='.length);
const schema = argv[argv.indexOf('--output-schema') + 1];
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  const seen = {
    readOnly: argv.includes('read-only') && argv.includes('shell_tool'),
    model: argv[argv.indexOf('-m') + 1],
    schemaKeys: Object.keys(JSON.parse(readFileSync(schema, 'utf8')).properties).join(','),
    image: file === '' ? 'none' : statSync(file).size + ':' + readFileSync(file).subarray(0, 4).toString('hex'),
    stdinHead: stdin.split('\\n')[0],
  };
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ text: JSON.stringify(seen), tool_calls: [] }) } }));
});
`;

async function asComputer(base: string, token: string, fn: () => Promise<void>): Promise<void> {
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN', 'SENKA_FAKE_CLI_JS', 'SENKA_REAL_CLI'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  process.env['SENKA_HUB_URL'] = base;
  process.env['SENKA_HUB_TOKEN'] = token;
  delete process.env['SENKA_FAKE_CLI_JS'];
  delete process.env['SENKA_REAL_CLI'];
  try {
    await fn();
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
}

test('a Codex step from a computer with no Codex runs on the hub, with the hub\'s own arguments, schema and picture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-codex-'));
  const fake = join(dir, 'fake-codex.mjs');
  writeFileSync(fake, FAKE_CODEX);
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-a'), true);
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env: { ...process.env, SENKA_FAKE_CLI_JS: fake }, log: () => undefined });
  const base = `http://127.0.0.1:${hub.port}`;
  try {
    await asComputer(base, 'tok-a', async () => {
      const service = new AvailabilityService();
      assert.equal(codexRunsOnHub(service), true, 'a hub and no local Codex: Codex goes to the hub');
      const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'gpt')!;
      assert.deepEqual(availability(cfg), { ok: true }, 'Codex is offered although this computer has none');
      const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300_000, 7)]);
      const turn = await cliProvider(cfg, 'codex', cfg.model, 'high', 30_000, service).send(
        [{ role: 'user', content: 'what is this?', images: [{ mime: 'image/png', base64: bytes.toString('base64') }] }],
        [],
        'test system',
      );
      const seen = JSON.parse(turn.text) as Record<string, unknown>;
      assert.equal(seen['readOnly'], true, 'the hub ran codex read-only with its shell off');
      assert.equal(seen['model'], cfg.model);
      assert.equal(seen['schemaKeys'], 'text,tool_calls', 'the hub wrote the answer schema');
      assert.equal(seen['image'], `${bytes.length}:89504e47`, 'the picture arrived byte for byte');
      assert.equal(seen['stdinHead'], 'SYSTEM INSTRUCTIONS:', 'the instructions led the prompt on stdin');
    });
    assert.equal(hub.running(), 0);
  } finally {
    await hub.close();
  }
});

test('a computer with a Codex of its own keeps using it, and without a hub nothing changes', () => {
  const saved = process.env['SENKA_HUB_URL'];
  delete process.env['SENKA_HUB_URL'];
  try {
    assert.equal(codexRunsOnHub(new AvailabilityService()), false, 'no hub: local Codex as before');
  } finally {
    if (saved !== undefined) process.env['SENKA_HUB_URL'] = saved;
  }
});

test('a local Codex that is installed but not signed in leaves Codex to the hub; a signed-in one stays local', () => {
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  process.env['SENKA_HUB_URL'] = 'http://127.0.0.1:9';
  process.env['SENKA_HUB_TOKEN'] = 'tok';
  const local = (state: 'ready' | 'unavailable'): AvailabilityService =>
    Object.assign(new AvailabilityService(), {
      command: () => ({ cmd: 'codex', pre: [] }),
      snapshot: () => ({ state, why: state === 'ready' ? '' : 'codex is not signed in', checkedAt: Date.now() }),
    }) as unknown as AvailabilityService;
  try {
    assert.equal(codexRunsOnHub(local('unavailable')), true, 'installed, not signed in: the hub runs Codex');
    assert.equal(codexRunsOnHub(local('ready')), false, 'installed and signed in: local Codex as before');
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
});

test('the spec for Codex is checked: plain only, pictures only for Codex, nothing else accepted', () => {
  assert.equal(typeof readSpec({ cli: 'codex', mode: 'plain', model: 'gpt-6-astra', system: '' }), 'object');
  assert.equal(typeof readSpec({ cli: 'codex', mode: 'live', model: 'gpt-6-astra', system: '', tools: [{ name: 'read', description: 'r' }] }), 'object', 'codex runs live: one process, Senka tools over MCP');
  assert.equal(typeof readSpec({ cli: 'codex', mode: 'live', model: 'gpt-6-astra', system: '' }), 'string', 'live needs the tool list');
  assert.equal(typeof readSpec({ cli: 'codex', mode: 'capture', model: 'gpt-6-astra', system: '', tools: [{ name: 'read', description: 'r' }] }), 'string', 'codex has no capture mode');
  assert.equal(typeof readSpec({ cli: 'gemini', mode: 'plain', model: 'm', system: '' }), 'string', 'an unknown CLI is refused');
  assert.equal(typeof readSpec({ mode: 'plain', model: 'claude-opus-5-6', system: '', images: [{ mime: 'image/png', base64: 'AAAA' }] }), 'string', 'claude takes pictures on stdin, not here');
  assert.equal(typeof readSpec({ cli: 'codex', mode: 'plain', model: 'm', system: '', images: [{ mime: '../../etc/passwd', base64: 'AAAA' }] }), 'string', 'a mime is not a path');
  assert.equal(typeof readSpec({ cli: 'codex', mode: 'plain', model: 'm', system: '', images: [{ mime: 'image/png', base64: 'not base64 !!' }] }), 'string');
  const ok = readSpec({ cli: 'codex', mode: 'plain', model: 'm', system: '', images: [{ mime: 'image/png', base64: 'AAAA' }], args: ['--dangerously-bypass-approvals-and-sandbox'] });
  assert.equal(typeof ok, 'object');
  assert.equal((ok as unknown as Record<string, unknown>)['args'], undefined, 'the computer cannot add arguments');
});

test('GPT Chat through the hub streams pieces before the completed answer, even without tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-codex-chat-'));
  const fake = join(dir, 'chat.mjs');
  writeFileSync(fake, `
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'app-server') process.exit(3);
const send = (m) => console.log(JSON.stringify(m));
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 0) send({ id: 0, result: {} });
  if (m.id === 1) {
    if (m.params.sandbox !== 'read-only') process.exit(4);
    send({ id: 1, result: { thread: { id: 'chat' } } });
  }
  if (m.id === 2) {
    if (!m.params.input[0].text.includes('zdravo')) process.exit(5);
    for (const delta of ['Dobar ', 'dan']) send({ method: 'item/agentMessage/delta', params: { delta } });
    setTimeout(() => {
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Dobar dan' } } });
      send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
    }, 1200);
  }
});
`);
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-a'), true);
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env: { ...process.env, SENKA_FAKE_CLI_JS: fake }, log: () => undefined });
  try {
    await asComputer(`http://127.0.0.1:${hub.port}`, 'tok-a', async () => {
      const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'gpt')!;
      const service = new AvailabilityService();
      const step = cliProvider(cfg, 'codex', cfg.model, 'high', 30_000, service);
      const provider = withCodexLive(step, () => step, cfg.model, 'high', service);
      const parts: string[] = [];
      let last = 0;
      const turn = await liveText.run((text) => {
        parts.push(text);
        last = Date.now();
      }, () => provider.send([{ role: 'user', content: 'zdravo' }], [], 'test'));
      assert.deepEqual(parts, ['Dobar ', 'dan']);
      assert.ok(Date.now() - last >= 600, 'both pieces arrived before the final answer');
      assert.equal(turn.text, parts.join(''));
    });
  } finally {
    await hub.close();
  }
});

/** A stand-in `codex app-server` that answers account/rateLimits/read with these two windows. */
function fakeAppServer(dir: string, name: string, fiveHour: number, weekly: number): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    `import { createInterface } from 'node:readline';
if (process.argv[2] !== 'app-server') process.exit(3);
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === 2) console.log(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { rateLimits: { primary: { usedPercent: ${fiveHour}, windowDurationMins: 300, resetsAt: 2000000000 }, secondary: { usedPercent: ${weekly}, windowDurationMins: 10080, resetsAt: 2100000000 } } } }));
});
`,
  );
  return file;
}

/** A hub whose own Codex reports 67% / 14% (the owner's reading of 2026-10-28). */
async function limitsHub(fn: (base: string, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-codex-limits-'));
  const fake = fakeAppServer(dir, 'hub-codex.mjs', 67, 14);
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-a'), true);
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env: { ...process.env, SENKA_FAKE_CLI_JS: fake }, log: () => undefined });
  try {
    await fn(`http://127.0.0.1:${hub.port}`, dir);
  } finally {
    await hub.close();
  }
}

test("codex-limits (a): a member with no Codex of their own sees the hub's reading in the Subscription OpenAI row, not 'No reading'", async () => {
  await limitsHub(async (base, dir) => {
    await asComputer(base, 'tok-a', async () => {
      const service = new AvailabilityService();
      assert.equal(codexRunsOnHub(service), true, 'no local Codex: Codex runs on the hub');
      const usage = new PlanUsage(join(dir, 'empty-codex-home'));
      const before = usage.snapshot().rows.find((r) => r.provider === 'codex')!;
      assert.equal(before.windows.length, 0, 'before: the OpenAI row has no reading');
      await usage.refreshCodex(() => codexUsageText(service));
      const row = usage.snapshot().rows.find((r) => r.provider === 'codex')!;
      assert.equal(row.note, undefined, 'no "No reading" note any more');
      assert.deepEqual(Object.fromEntries(row.windows.map((w) => [w.key, w.usedPercent])), { five_hour: 67, seven_day: 14 }, 'the hub reading is in the row');
    });
  });
});

test("codex-limits (b): the owner's computer with a signed-in Codex reads its own limits; the hub is not asked", async () => {
  await limitsHub(async (base, dir) => {
    const local = fakeAppServer(dir, 'local-codex.mjs', 5, 9);
    await asComputer(base, 'tok-a', async () => {
      const service = Object.assign(new AvailabilityService(), {
        command: () => ({ cmd: process.execPath, pre: [local] }),
        snapshot: () => ({ state: 'ready', why: '', checkedAt: Date.now() }),
      }) as unknown as AvailabilityService;
      assert.equal(codexRunsOnHub(service), false, 'a working local Codex stays local');
      const w = parseCodexRateLimits((await codexUsageText(service)) ?? '');
      assert.deepEqual({ five: w?.['five_hour']?.usedPercent, week: w?.['seven_day']?.usedPercent }, { five: 5, week: 9 }, 'the local Codex answered (the hub would have said 67/14)');
    });
  });
});

test('codex-limits (c): /hub/codex-limits refuses a wrong token exactly as /hub/logins does, and tells a right one', async () => {
  await limitsHub(async (base) => {
    const ask = (path: string, token: string): Promise<Response> => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    const logins = await ask('/hub/logins', 'wrong');
    await logins.text();
    const limits = await ask('/hub/codex-limits', 'wrong');
    await limits.text();
    assert.equal(limits.status, logins.status, 'the same gate as /hub/logins');
    assert.equal(limits.status, 403);
    const ok = await ask('/hub/codex-limits', 'tok-a');
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { limits: string };
    assert.equal(parseCodexRateLimits(body.limits)?.['five_hour']?.usedPercent, 67);
  });
});
