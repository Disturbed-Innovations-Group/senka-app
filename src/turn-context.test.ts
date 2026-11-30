// What a turn's context was made of and which instructions applied (docs/PLAN-kontekst-i-primenjena-pravila.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, type KnowledgeSet } from './knowledge.ts';
import { buildTurnContext, ruleTexts, type SentStats } from './turn-context.ts';
import { planDocHtml, sessionDocParts } from './plan-doc.ts';
import { slimRecords } from './session-slim.ts';
import { shareableRecord } from './share-redact.ts';
import type { Record_ } from './state.ts';

const knowledge: KnowledgeSet = {
  rules: 'Global rule one.',
  rulesPath: 'C:\\Users\\A\\.claude\\CLAUDE.md',
  memories: [],
  skills: [],
  skipped: [{ path: 'C:\\x\\CLAUDE.local.md', why: 'unreadable' }],
  projectRules: [{ path: 'C:\\r\\senka\\CLAUDE.md', text: 'Project rule.\nSUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiJ9.abc.def\nAuthorization: Bearer secret_token_12345' }],
};
const sent: SentStats = { systemBytes: 9000, systemChars: 9000, toolBytes: 3000, toolCount: 12, historyBytes: 500, historyChars: 500, historyMessages: 2, toolResultBytes: 0, toolResultChars: 0, toolResults: 0 };

test('every block keeps its source; secrets are hidden and paths stay readable', () => {
  const pack = buildContext(knowledge, 'hi', 'BASE');
  const kinds = (pack.ruleBlocks ?? []).map((b) => [b.kind, b.source]);
  assert.deepEqual(kinds.slice(0, 4), [['base-system', 'builtin:base-system'], ['standing-rules', 'C:\\Users\\A\\.claude\\CLAUDE.md'], ['compass-note', 'builtin:compass-note'], ['project-rules', 'C:\\r\\senka\\CLAUDE.md']]);
  assert.ok((pack.ruleBlocks ?? []).some((b) => b.kind === 'skipped' && b.note === 'unreadable'));
  const tc = buildTurnContext({ blocks: pack.ruleBlocks ?? [], sent, usage: { inputTokens: 4000, outputTokens: 200 } });
  const proj = tc.rules.find((r) => r.kind === 'project-rules')!;
  assert.ok(!proj.text!.includes('eyJhbGciOiJIUzI1NiJ9') && !proj.text!.includes('secret_token_12345'), 'secrets out before anything is stored');
  assert.ok(proj.text!.includes('SUPABASE_SERVICE_ROLE_KEY'), 'the name stays');
  assert.ok(proj.redactedCount >= 2);
  assert.equal(proj.source, 'C:\\r\\senka\\CLAUDE.md');
  assert.deepEqual(tc.categories.map((c) => c.id), ['system', 'tools', 'rules', 'history', 'files']);
  assert.equal(tc.totalBytes, tc.categories.reduce((n, c) => n + c.bytes, 0));
  assert.equal(tc.categories.find((c) => c.id === 'files')!.bytes, 0);
  assert.deepEqual(tc.measuredUsage, { inputTokens: 4000, outputTokens: 200 });
  assert.equal(buildTurnContext({ blocks: [] }).measuredUsage, undefined, 'no usage reported: none, never a zero');
});

test('a rule text repeated in a later turn is stored once and still shown, never sent to the cloud, and slim drops it', () => {
  const blocks = buildContext(knowledge, 'hi', 'BASE').ruleBlocks ?? [];
  const first = buildTurnContext({ blocks, sent });
  const rec1 = { t: 'outcome', at: 'o1', provider: 'x', status: 'done', report: 'first report long enough', turnContext: first } as unknown as Record_;
  const second = buildTurnContext({ blocks, sent, known: new Set(ruleTexts([rec1]).keys()) });
  assert.ok(second.rules.every((r) => r.text === undefined), 'nothing repeated on disk');
  const rec2 = { t: 'outcome', at: 'o2', provider: 'x', status: 'done', report: 'Second report.', turnContext: second } as unknown as Record_;
  const records = [{ t: 'user', at: 'u1', text: 'a' }, rec1, { t: 'user', at: 'u2', text: 'b' }, rec2] as unknown as Record_[];
  const parts = sessionDocParts(records);
  assert.equal(parts.turnContext, second);
  const html = planDocHtml({ sessionId: 's', title: 'T', steps: [], planOnly: false, at: '2026-11-28T10:00:00Z', lang: 'sr', report: parts.report!, turnContext: second, ruleTexts: ruleTexts(records) });
  assert.match(html, /Prostor u razgovoru/);
  assert.match(html, /Primenjena pravila i uputstva/);
  assert.match(html, /\(procena\)/);
  assert.match(html, /Global rule one\./, 'the stored text is resolved by hash');
  assert.match(html, /C:\\r\\senka\\CLAUDE\.md/);
  assert.equal((shareableRecord(rec1) as unknown as Record<string, unknown>)['turnContext'], undefined);
  const slim = slimRecords([rec1])[0] as { turnContext: Record<string, unknown> };
  assert.equal(slim.turnContext['rules'], undefined);
  assert.ok(Array.isArray(slim.turnContext['categories']));
});

test('the reported turn carries one line with where its time went', () => {
  const tc = buildTurnContext({ blocks: buildContext(knowledge, 'hi', 'BASE').ruleBlocks ?? [], sent });
  const timing = { wallMs: 185_000, modelMs: 60_000, proofMs: 90_000, testsMs: 20_000, waitMs: 5_000, toolsMs: 10_000 };
  const outcome = (extra: object) => ({ t: 'outcome', at: 'o1', provider: 'x', status: 'done', report: 'A report long enough.', turnContext: tc, ...extra }) as unknown as Record_;
  const page = (records: Record_[]) => {
    const parts = sessionDocParts(records);
    return planDocHtml({ sessionId: 's', title: 'T', steps: [], planOnly: false, at: 'x', lang: 'sr', report: parts.report!, turnContext: parts.turnContext!, ...(parts.turnTiming !== null ? { turnTiming: parts.turnTiming } : {}) });
  };
  const user = { t: 'user', at: 'u1', text: 'a' } as unknown as Record_;
  assert.match(page([user, outcome({ timing })]), /Vreme poteza: 3 min 5 s \(model \(ostatak\) 1 min 0 s · testovi 20 s · proof 1 min 30 s · čekanje 5 s · ostali alati 10 s\)/);
  assert.match(page([user, outcome({})]), /Vreme poteza: nije izmereno/, 'an outcome without timing says so, never a zero');
});
