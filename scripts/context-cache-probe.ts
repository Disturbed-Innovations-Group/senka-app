/**
 * Context cache probe (docs/PLAN-kontekst-usteda.md, Faza 0 and 1).
 *
 * Two consecutive messages of one session, sent through the REAL Claude path
 * (cliProvider -> live CLI process), with the real context Senka builds for
 * this folder: the owner's rules file, the repository's CLAUDE.md, the
 * Obsidian map, memories and skills, the loop's own additions. Prints, per
 * call, what the vendor reported: fresh input, read from cache, written to
 * cache. The second call is the one that shows whether a new message reuses
 * what the first one cached.
 *
 * Cases (--case, repeatable; default all three):
 *   same    the second message sends the first one's exact instructions and tools
 *   system  instructions built for the second request, tools unchanged
 *   real    instructions AND the skill tool built for the second message, by the rule the
 *           agent loop uses (agent-loop.ts skillCatalogueWords) -- what a turn does
 *
 * Every rules file is only read. A nonce at the top of the instructions keeps
 * one probe run from reusing another's cache. Spends subscription tokens
 * (about 40-60 thousand per call).
 *
 *   SENKA_REAL_CLI=1 node --experimental-strip-types scripts/context-cache-probe.ts [--model claude-sonnet-5-5] [--case real] [--out file.json]
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ContextEngine } from '../src/context-engine.ts';
import { cliProvider } from '../src/cli-provider.ts';
import { KNOWN_PROVIDERS, type Message, type Provider } from '../src/providers.ts';
import { releaseParked } from '../src/cli-live.ts';
import { TOOLS, type ToolDefinition } from '../src/tools.ts';
import { skillTool } from '../src/skills.ts';
import { beforeBoundary, splitSystem } from '../src/cache-boundary.ts';
import { skillCatalogueWords, stepBudgetNote, withIdentity, withWorkFolder } from '../src/agent-loop.ts';

const arg = (name: string): string[] => process.argv.flatMap((a, i) => (a === `--${name}` ? [process.argv[i + 1] ?? ''] : []));
const model = arg('model')[0] ?? 'claude-sonnet-5-5';
const cases = arg('case').length > 0 ? arg('case') : ['same', 'system', 'real'];
const out = arg('out')[0];
const workDir = process.cwd();
const claudeDir = join(homedir(), '.claude');
const vault = join(homedir(), 'Documents', 'Obsidian', 'Vault');

// Two requests with different words, so memories, skills and the skill tool's catalogue differ.
const REQUESTS = [
  'Proveri zašto merge red i ship it za Stvorio stoje, i šta čeka u development grani.',
  'Kako radi keš i kontekst tokena kad Senka šalje poruku modelu?',
];
const ASK = '\n\n(Merenje keša: odgovori samo rečju OK kroz StructuredOutput. Ne pozivaj nijedan alat.)';

const BASE = [
  'You are a worker inside Senka. The system, not you, holds authority.',
  'You request tools; the daemon decides whether to run them and reports the result.',
  'When the task is complete, call done: its report is the answer in six points, and how it was proven goes in its evidence.',
].join('\n');

interface Call {
  readonly case: string;
  readonly message: 1 | 2;
  readonly stableBytes: number;
  readonly volatileBytes: number;
  readonly tools: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly fresh: number;
  readonly output: number;
  readonly answer: string;
}

async function main(): Promise<void> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cache-probe-'));
  const options = {
    stateRoot,
    knowledge: { rulesFile: join(claudeDir, 'CLAUDE.md'), skillsDir: join(claudeDir, 'skills') },
    skills: {
      userSkillsDir: join(claudeDir, 'skills'),
      claudeSettingsPath: join(claudeDir, 'settings.json'),
      installedPluginsPath: join(claudeDir, 'plugins', 'installed_plugins.json'),
      teamSkillsDir: join(stateRoot, 'team-skills'),
    },
    claudeProjectsDir: join(claudeDir, 'projects'),
    vault: existsSync(vault) ? vault : null,
    vaultOff: { path: vault, why: 'VAULT MAP NOT LOADED: no vault on this computer' },
  };
  const engine = new ContextEngine(options);
  const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'claude');
  if (cfg === undefined) throw new Error('no claude provider in KNOWN_PROVIDERS');
  const provider: Provider = cliProvider(cfg, 'claude', model, 'low');
  const calls: Call[] = [];
  // The project map is indexed in the background on first use: built once here, so every case sees it.
  await engine.prepare({ options, snap: { id: 'probe-warmup', workDir }, text: REQUESTS[0]!, system: BASE, firstTurn: false });
  await new Promise((r) => setTimeout(r, 8_000));
  try {
    for (const name of cases) {
      const nonce = randomBytes(6).toString('hex');
      const build = async (request: string, history: Message[]): Promise<{ system: string; tools: ToolDefinition[] }> => {
        const r = await engine.prepare({
          options,
          snap: { id: `probe-${nonce}`, workDir },
          text: request,
          system: `Probe run ${nonce}.\n${BASE}`,
          firstTurn: false,
        });
        for (const w of r.context?.warnings ?? []) if (/NOT LOADED/.test(w)) console.error(`warning: ${w}`);
        // What agent-loop.ts adds on every step, where it puts it (in front of the cache boundary).
        const looped = beforeBoundary(r.system, withIdentity(withWorkFolder('', workDir), 'claude', 'Claude (subscription)', undefined, 'sr').trim());
        const system = `${looped}\n\n${stepBudgetNote(60, 0, false).split('\n')[0] ?? ''}`;
        const tools = [...TOOLS, ...(r.skillIndex !== null ? [skillTool(r.skillIndex.entries, skillCatalogueWords(history, request))] : [])];
        return { system, tools };
      };
      const m1: Message[] = [{ role: 'user', content: `${REQUESTS[0]}${ASK}`, human: true }];
      const first = await build(`${REQUESTS[0]}${ASK}`, []);
      const second = name === 'same' ? first : await build(`${REQUESTS[1]}${ASK}`, m1);
      const secondTools = name === 'real' ? second.tools : first.tools;
      const t1 = await send(provider, m1, first.tools, first.system, name, 1, calls);
      const m2: Message[] = [...m1, { role: 'assistant', content: t1 || 'OK' }, { role: 'user', content: `${REQUESTS[1]}${ASK}`, human: true }];
      await send(provider, m2, secondTools, second.system, name, 2, calls);
    }
  } finally {
    await rm(stateRoot, { recursive: true, force: true });
  }
  console.log('\ncase    msg  stable/volatile KB  tools   input  cacheRead  cacheWrite  fresh  output');
  for (const c of calls) {
    console.log(
      `${c.case.padEnd(7)} ${String(c.message).padStart(3)}  ${(c.stableBytes / 1024).toFixed(1).padStart(6)}/${(c.volatileBytes / 1024).toFixed(1).padEnd(6)}    ${String(c.tools).padStart(5)} ${String(c.input).padStart(7)} ${String(c.cacheRead).padStart(10)} ${String(c.cacheWrite).padStart(11)} ${String(c.fresh).padStart(6)} ${String(c.output).padStart(7)}`,
    );
  }
  if (out !== undefined) await writeFile(out, JSON.stringify({ at: new Date().toISOString(), model, workDir, calls }, null, 2), 'utf8');
}

async function send(provider: Provider, messages: Message[], tools: ToolDefinition[], system: string, name: string, n: 1 | 2, calls: Call[]): Promise<string> {
  const turn = await provider.send(messages, tools, system);
  // A probe never answers a tool call: a parked process is let go at once.
  if (turn.toolCalls.length > 0) await releaseParked([{ role: 'assistant', content: '', toolCalls: turn.toolCalls }]);
  const u = turn.usage;
  const { stable, volatile } = splitSystem(system);
  const input = u?.inputTokens ?? 0;
  const cacheRead = u?.cachedTokens ?? 0;
  const cacheWrite = u?.cacheWriteTokens ?? 0;
  calls.push({
    case: name, message: n,
    stableBytes: Buffer.byteLength(stable), volatileBytes: Buffer.byteLength(volatile), tools: tools.length,
    input, cacheRead, cacheWrite, fresh: input - cacheRead - cacheWrite, output: u?.outputTokens ?? 0,
    answer: (turn.text || turn.toolCalls.map((c) => c.name).join(',')).slice(0, 40),
  });
  console.log(`${name} message ${n}: input ${input}, cache read ${cacheRead}, cache write ${cacheWrite}${turn.toolCalls.length > 0 ? ` (asked for ${turn.toolCalls.map((c) => c.name).join(', ')})` : ''}`);
  return turn.text;
}

await main();
process.exit(0);
