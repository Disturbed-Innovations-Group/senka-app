// The repo-map experiment (docs/PLAN-mapa-projekta.md, section 6): the same ten
// questions about this repository, answered WITHOUT the map (group A) and WITH
// it in the system prompt (group B), by the same model through Senka's real
// Router and tools, each run read-only in the repository itself. Measured per
// run: whether the expected file is named, how many distinct files the worker
// read, and the provider's input tokens. The adoption rule is the plan's: B is
// as accurate as A, and reads >= 30% fewer files or spends >= 20% fewer input tokens.
//
//   node --experimental-strip-types scripts/probe-repo-map.mjs [repeats=3] [model=claude] [repo=.] [questions JSON]
// Prints no secret. Writes its table to stdout only.
import { resolve } from 'node:path';

process.env.SENKA_REAL_CLI = '1';
const { KNOWN_PROVIDERS, createProvider } = await import('../src/providers.ts');
const { Router } = await import('../src/router.ts');
const { repoMapFor } = await import('../src/repo-map.ts');

const repeats = Number(process.argv[2] ?? 3);
const id = process.argv[3] ?? 'claude';
const repo = resolve(process.argv[4] ?? '.');
const LIMIT_S = Number(process.env.PROBE_LIMIT_S ?? 300);

/** Question, and a file the right answer names (checked by substring, so a moved file fails loudly). */
const defaultQuestions = [
  ['Which file joins the worker\'s system prompt from the rules, skills and memories?', 'src/knowledge.ts'],
  ['Which file decides whether a shell command that deletes files must ask the owner?', 'src/policy.ts'],
  ['Which file writes entries into the owner\'s Obsidian vault?', 'src/journal.ts'],
  ['Which file compacts a long conversation history to fit a budget?', 'src/compact.ts'],
  ['Which file holds the agent loop that sends steps to a model and runs its tool calls?', 'src/agent-loop.ts'],
  ['Which file stores a session\'s records as JSONL and lists sessions?', 'src/state.ts'],
  ['Which file renders the session report page with the evidence section?', 'src/plan-doc.ts'],
  ['Which file hides secrets in records before a session is shared with the team?', 'src/share-redact.ts'],
  ['Which file checks a Playbook result against its result format?', 'src/playbook-result.ts'],
  ['Which file picks which MCP tools are offered to a worker within a byte budget?', 'src/toolset.ts'],
];

const questions = process.argv[5] === undefined ? defaultQuestions : JSON.parse(process.argv[5]);
if (!Array.isArray(questions) || questions.length === 0 || questions.some((pair) => !Array.isArray(pair) || pair.length !== 2 || pair.some((value) => typeof value !== 'string' || value.trim() === ''))) {
  throw new Error('Expected a JSON array of [question, expected file] pairs');
}

const cfg = KNOWN_PROVIDERS.find((p) => p.id === id);
if (!cfg) throw new Error(`no provider ${id}`);
const base = 'You are a worker inside Senka. Use only read, read_many, grep and glob to find the file. Answer in one line naming the repository-relative path. Call done with that line as the report.';

async function once(q, map) {
  const router = new Router([createProvider(cfg)]);
  const read = new Set();
  const calls = new Map();
  let unmeasured = false;
  let touched = false;
  let timedOut = false;
  const t0 = Date.now();
  const timer = setTimeout(() => { timedOut = true; }, LIMIT_S * 1000);
  try {
    const res = await router.run({
      task: q,
      ctx: { workDir: repo, scope: [], planOnly: true },
      system: map === null ? base : `${base}\n\n${map}`,
      prefer: id,
      tune: () => ({ model: cfg.model }),
      shouldStop: () => timedOut,
      onTouched: (paths) => { touched ||= paths.length > 0; },
      onEvent: (event) => {
        if (!event.callId) return;
        if (event.type === 'tool') calls.set(event.callId, event);
        if (event.type !== 'result' || !event.ok) return;
        const call = calls.get(event.callId);
        if (!call) return;
        const output = event.full ?? '';
        if (call.toolName === 'read' && typeof call.input?.path === 'string') {
          read.add(resolve(repo, call.input.path));
        } else if (call.toolName === 'read_many') {
          for (const match of output.matchAll(/^===== (.+) =====\r?\n(?!<<unreadable:)/gm)) read.add(resolve(repo, match[1]));
        } else if (call.toolName === 'grep') {
          for (const match of output.matchAll(/^(.+?):\d+: /gm)) read.add(resolve(repo, match[1]));
        } else if (call.toolName !== 'glob' && call.toolName !== 'done') {
          unmeasured = true;
        }
      },
    });
    const elapsed = Math.round((Date.now() - t0) / 1000);
    return {
      report: res?.outcome?.report ?? '',
      reads: unmeasured ? null : read.size,
      input: res?.outcome?.usage?.inputTokens ?? null,
      status: timedOut ? 'timed-out' : res?.outcome?.status ?? 'unavailable',
      touched,
      s: elapsed,
    };
  } finally {
    clearTimeout(timer);
  }
}

const median = (xs) => { const s = xs.filter((x) => x !== null).sort((a, b) => a - b); return s.length === 0 ? null : s[Math.floor(s.length / 2)]; };
const groups = { A: [], B: [] };
for (const [q, want] of questions) {
  const map = await repoMapFor(repo, q);
  for (let i = 0; i < repeats; i++) {
    for (const g of ['A', 'B']) {
      const r = await once(q, g === 'A' ? null : map);
      const ok = r.status === 'done' && r.report.includes(want);
      groups[g].push({ ok, ...r });
      console.log(`${g} ${ok ? 'OK  ' : 'MISS'} status=${r.status} files=${r.reads ?? '-'} input=${r.input ?? '-'} writes=${r.touched} ${r.s}s  ${q.slice(0, 60)}`);
    }
  }
}
for (const g of ['A', 'B']) {
  const rows = groups[g];
  const complete = rows.filter((r) => r.status === 'done');
  console.log(`\n${g}: correct ${rows.filter((r) => r.ok).length}/${rows.length}, complete ${complete.length}/${rows.length}, writes ${rows.filter((r) => r.touched).length}, measured files ${complete.filter((r) => r.reads !== null).length}, median files ${median(complete.map((r) => r.reads)) ?? '-'}, measured tokens ${complete.filter((r) => r.input !== null).length}, median input tokens ${median(complete.map((r) => r.input)) ?? '-'}`);
}
