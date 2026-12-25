/**
 * The one list of hub models (hub-access.ts) and the decision per run.
 *
 * The first test is the guard the plan asks for: the SQL keeps its own copy
 * of the list (hub_known_models(), so set_hub_policy can refuse an unknown id
 * without asking TypeScript), and the two must never drift. It reads the LAST
 * migration that defines the function, so a later migration that changes the
 * list is the one compared.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HUB_MODEL_IDS,
  HUB_MODELS,
  HUB_OFF_MESSAGE,
  checkPolicyInput,
  decideKeyCall,
  decideRun,
  hubCliOf,
  parseHubPolicy,
  type HubPolicy,
} from './hub-access.ts';
import { KEY_FUNDED, KNOWN_PROVIDERS } from './providers.ts';
import { TRANSCRIPTION_MODEL } from './voice.ts';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'cloud', 'supabase', 'migrations');

function sqlModelList(): { file: string; ids: string[] } {
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  let found: { file: string; ids: string[] } | null = null;
  for (const f of files) {
    const text = readFileSync(join(MIGRATIONS, f), 'utf8');
    const m = /function\s+public\.hub_known_models\(\)[\s\S]*?array\[([^\]]*)\]/i.exec(text);
    if (m === null) continue;
    const ids = [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
    found = { file: f, ids };
  }
  assert.ok(found !== null, 'no migration defines public.hub_known_models()');
  return found;
}

test('SQL hub_known_models() and HUB_MODEL_IDS are the same list', () => {
  const { file, ids } = sqlModelList();
  assert.deepEqual([...ids].sort(), [...HUB_MODEL_IDS].sort(), `${file} and src/hub-access.ts disagree -- add a migration that redefines hub_known_models()`);
});

test('the list is read off KNOWN_PROVIDERS, nothing invented: the claude, codex and agy CLI providers and the key-funded ones, model and tiers, plus dictation', () => {
  const expected = new Set<string>([TRANSCRIPTION_MODEL]);
  for (const p of KNOWN_PROVIDERS) {
    if (!(p.wire === 'cli' && (p.cli === 'claude' || p.cli === 'codex' || p.cli === 'agy')) && !(p.wire !== 'cli' && KEY_FUNDED.has(p.id))) continue;
    for (const v of Object.values(p.tiers ?? {})) if (v !== undefined) expected.add(v);
    expected.add(p.model);
  }
  assert.deepEqual(new Set(HUB_MODEL_IDS), expected);
  // As measured on 2026-11-18 in providers.ts; a change there shows here by name.
  assert.deepEqual([...HUB_MODEL_IDS], ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gemini-4-neon-medium', 'gemini-4-carbon-high', 'kimi-for-coding', 'k3', 'k3.1-pro', 'deepseek-v4-pro', 'gemini-3.5-transcribe']);
  assert.equal(new Set(HUB_MODEL_IDS).size, HUB_MODEL_IDS.length, 'no id twice');
  assert.deepEqual(HUB_MODELS.map((m) => m.cli), ['claude', 'claude', 'claude', 'codex', 'codex', 'agy', 'agy', 'key', 'key', 'key', 'key', 'key']);
  assert.equal(hubCliOf('gemini-4-carbon-high'), 'agy', 'Gemini runs on the hub since 2026-12-01 (agy)');
  assert.equal(hubCliOf('gemini-4-carbon-low'), 'agy', 'at every depth of a listed Gemini model');
  assert.equal(hubCliOf('gpt-4o'), null, 'a model the hub does not run is not on the list');
});

test('decideKeyCall: the owner\'s tick decides; seats do not apply; a model is only good for its own provider', () => {
  const p: HubPolicy = { teamId: 't', userId: 'u', role: 'member', serverAccess: 'seats', seats: [], models: null, version: 1, budgetWeekPct: null, budget5hPct: null, reservePct: null };
  assert.deepEqual(decideKeyCall({ ...p, serverAccess: 'none' }, 'kimi', 'k3'), { ok: false, error: HUB_OFF_MESSAGE });
  assert.deepEqual(decideKeyCall(p, 'kimi', 'k3'), { ok: true }, 'every model when none is ticked by name');
  assert.deepEqual(decideKeyCall({ ...p, models: ['k3'] }, 'kimi', 'k3'), { ok: true });
  assert.equal(decideKeyCall({ ...p, models: ['claude-opus-5-6'] }, 'deepseek', 'deepseek-v4-pro').ok, false, 'unticked');
  assert.equal(decideKeyCall(p, 'deepseek', 'k3').ok, false, 'a Kimi model asked of DeepSeek');
  assert.equal(decideKeyCall(p, 'kimi', 'claude-opus-5-6').ok, false, 'a CLI model is not a key call');
  assert.deepEqual(decideKeyCall({ ...p, seats: [{ id: '00000000-0000-4000-8000-000000000001', provider: 'claude', label: 'x', status: 'ready' }] }, 'dictation', TRANSCRIPTION_MODEL), { ok: true });
});

const base: HubPolicy = { teamId: 't', userId: 'u', role: 'member', serverAccess: 'seats', seats: [], models: null, version: 3, budgetWeekPct: null, budget5hPct: null, reservePct: null };

test('decideRun: none refuses with the plan\'s words', () => {
  assert.deepEqual(decideRun({ ...base, serverAccess: 'none' }, 'claude', 'claude-sonnet-5-6'), { ok: false, error: HUB_OFF_MESSAGE });
});

test('decideRun: the grant is the provider -- any Claude id stored allows every Claude model, a GPT model is refused by name', () => {
  // An old policy that named only Sonnet stands for "Claude": Opus, which it never named, runs too.
  const p = { ...base, models: ['claude-sonnet-5-6'] };
  assert.deepEqual(decideRun(p, 'claude', 'claude-opus-5-6'), { ok: true });
  assert.deepEqual(decideRun(p, 'claude', 'claude-sonnet-5-6'), { ok: true });
  const gpt = decideRun(p, 'codex', 'gpt-6.3-astra');
  assert.equal(gpt.ok, false);
  assert.match((gpt as { error: string }).error, /gpt-6.3-astra/);
  assert.equal(decideKeyCall(p, 'kimi', 'k3').ok, false, 'Kimi not ticked');
  assert.deepEqual(decideKeyCall({ ...p, models: ['kimi-for-coding'] }, 'kimi', 'k3.1-pro'), { ok: true }, 'every Kimi model once Kimi is ticked');
  assert.equal(decideRun({ ...base, models: ['claude-opus-4-1'] }, 'claude', 'claude-opus-5-6').ok, false, 'an id off the list grants nothing');
});

test('every policy keeps at least the models it allowed before (per-model check -> per-provider check)', () => {
  const subsets = [['claude-sonnet-5-6'], ['claude-opus-5-6', 'gpt-6.2-sol'], ['k3'], ['deepseek-v4-pro', 'gemini-3.5-transcribe'], [...HUB_MODEL_IDS]];
  for (const models of subsets) {
    for (const m of HUB_MODELS) {
      const p = { ...base, models };
      const now = m.cli === 'key' ? decideKeyCall(p, m.provider, m.id) : decideRun(p, m.cli, m.id);
      const sameProvider = models.some((id) => HUB_MODELS.find((x) => x.id === id)?.provider === m.provider);
      assert.equal(now.ok, sameProvider, `${models.join(',')} -> ${m.id}`);
      if (models.includes(m.id)) assert.equal(now.ok, true, `lost ${m.id}`);
    }
  }
});

test('decideRun: null models means every listed model, never any string', () => {
  assert.deepEqual(decideRun(base, 'codex', 'gpt-6.3-astra'), { ok: true });
  assert.equal(decideRun(base, 'claude', 'claude-opus-4-1').ok, false, 'an id the hub does not list');
  assert.equal(decideRun(base, 'claude', 'gpt-6.2-sol').ok, false, 'a Codex model asked of the Claude CLI');
});

test('decideRun: seats restrict the provider; a disabled seat does not count', () => {
  const claudeSeat = { id: '00000000-0000-4000-8000-000000000001', provider: 'claude' as const, label: 'Claude — a@x', status: 'ready' };
  const p = { ...base, seats: [claudeSeat] };
  assert.deepEqual(decideRun(p, 'claude', 'claude-opus-5-6'), { ok: true });
  assert.match((decideRun(p, 'codex', 'gpt-6.2-sol') as { error: string }).error, /no Codex \(ChatGPT\) seat/);
  assert.equal(decideRun({ ...base, seats: [{ ...claudeSeat, status: 'disabled' }] }, 'claude', 'claude-opus-5-6').ok, false);
});

test('parseHubPolicy: the my_hub_policy row reads; any other shape is null (fail closed)', () => {
  const row = { team_id: 't', user_id: 'u', role: 'member', server_access: 'seats', seats: [], models: ['claude-sonnet-5-6'], version: '4' };
  assert.deepEqual(parseHubPolicy(row), { teamId: 't', userId: 'u', role: 'member', serverAccess: 'seats', seats: [], models: ['claude-sonnet-5-6'], version: 4, budgetWeekPct: null, budget5hPct: null, reservePct: null });
  assert.deepEqual(parseHubPolicy({ ...row, budget_week_pct: '20.00', budget_5h_pct: 5, reserve_pct: 30 }), { ...parseHubPolicy(row)!, budgetWeekPct: 20, budget5hPct: 5, reservePct: 30 });
  assert.equal(parseHubPolicy({ ...row, budget_week_pct: 0 }), null, 'a budget out of range is unreadable, not "no limit"');
  for (const bad of [null, 'x', [], { ...row, server_access: 'all' }, { ...row, models: 'claude-sonnet-5-6' }, { ...row, seats: [{ id: 'nope', provider: 'claude' }] }, { ...row, version: 'x' }, { ...row, team_id: undefined }]) {
    assert.equal(parseHubPolicy(bad), null, JSON.stringify(bad));
  }
});

test('checkPolicyInput: refuses an unknown model and an empty pick', () => {
  assert.equal(checkPolicyInput({ access: 'all' }), 'access is none or seats');
  assert.match(String(checkPolicyInput({ access: 'seats', models: ['claude-opus-9'] })), /unknown model id: claude-opus-9/);
  assert.match(String(checkPolicyInput({ access: 'seats', models: [] })), /at least one model/);
  assert.deepEqual(checkPolicyInput({ access: 'none', models: [] }), { access: 'none', seats: [], models: null, budgetWeekPct: null, budget5hPct: null });
  assert.deepEqual(checkPolicyInput({ access: 'seats', models: ['claude-sonnet-5-6'] }), { access: 'seats', seats: [], models: ['claude-sonnet-5-6'], budgetWeekPct: null, budget5hPct: null });
  assert.deepEqual(checkPolicyInput({ access: 'seats', models: ['k3'], budgetWeekPct: 20, budget5hPct: '' }), { access: 'seats', seats: [], models: ['k3'], budgetWeekPct: 20, budget5hPct: null });
  assert.match(String(checkPolicyInput({ access: 'seats', models: ['k3'], budgetWeekPct: 150 })), /percentage/);
});

test('a run on the hub asks a model the hub runs, never one it would refuse (TODO -764)', async () => {
  const { hubModelFor } = await import('./hub-access.ts');
  const { startHubRun } = await import('./hub-client.ts');
  const listed = HUB_MODELS.filter((m) => m.cli === 'claude').map((m) => m.id);
  // The owner's overlay named this one as Claude's standard tier on 2026-12-24; the hub never listed it.
  assert.equal(listed.includes('claude-sonnet-5-5'), false);
  assert.equal(hubModelFor('claude', 'claude-sonnet-5-5'), listed[0], 'the cheapest model the hub runs on that CLI');
  for (const id of listed) assert.equal(hubModelFor('claude', id), id, 'a listed model is kept as it is');
  assert.equal(hubModelFor('codex', 'claude-opus-5-6'), HUB_MODELS.find((m) => m.cli === 'codex')?.id, 'per CLI, never a model of another one');

  // What actually reaches the hub, through the one door every hub run takes (probe and work alike).
  const { createServer } = await import('node:http');
  const asked: string[] = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => {
      asked.push((JSON.parse(b) as { model: string }).model);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: '00000000-0000-4000-8000-000000000000' }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const child = await startHubRun({ url, token: 't' }, { mode: 'plain', model: 'claude-sonnet-5-5', system: '' });
    (child as unknown as { stop?: () => void }).stop?.();
    assert.deepEqual(asked, [listed[0]]);
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
