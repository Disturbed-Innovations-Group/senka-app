# How Senka picks a model (2026-09-24)

Every turn is two decisions: **who** (which vendor) and **how hard** (which of
its models, and how long it reasons). A person who names a model in the picker
skips all of this: that model runs, pinned, with no reasoning field sent.

## 1. The class of the request

`src/classify.ts`, keywords in English and Serbian:

| Class | Typical request |
|---|---|
| light | a question, a lookup, "show me" |
| standard | an ordinary, well-scoped change (the default when nothing matches) |
| hard | several files, data, billing, auth, security, an unknown bug |
| frontier | architecture, a whole system, a decision expensive to reverse |

Two things can move it **up**, never down:

- **Laya** (`docs/laya.md`) -- one step, only on a clear lead (0.15) in its own
  probabilities, waited on for at most 2 s.
- **Two or more failures in a row** (`failed`, `exhausted`, or a supervisor
  `rejected`) -- the next auto turn runs one class above the strongest class
  in that run, so it keeps climbing while the failures continue. The first
  success ends the run.

## 2. Who -- and how each one is paid for

Claude first, for every class; then gpt, gemini, kimi, deepseek. A vendor that is
rate-limited, signed out, or fails is skipped for a while and the next one runs
the same class at ITS own rung.

**Subscriptions, not per-token keys** (owner's rule, 2026-09-24):

| Vendor | Route | Paid by |
|---|---|---|
| Claude | Claude CLI (`claude -p`), `src/cli-provider.ts` | the Claude subscription |
| GPT | Codex CLI (`codex exec`), same module | the ChatGPT subscription |
| Kimi | Kimi For Coding key | its subscription (prepaid) |
| DeepSeek | DeepSeek platform API key (`DEEPSEEK_API_KEY`) | per token -- the only one |
| Gemini | Antigravity CLI (`agy`), `src/agy.ts` | the Google AI Pro plan |

Only `KEY_FUNDED` in `src/providers.ts` (DeepSeek, Kimi) may ever be called
with an API key; a key found in the environment for anything else is ignored.
Voice transcription used the Gemini key and is off for the same reason
(TODO -138).

**Gemini is wired differently** (measured 2026-09-24). Google closed the
Gemini CLI to personal accounts; its replacement, `agy`, signs in with the
same Google account. But agy cannot switch its own ~57 tools off, and given
Senka's tools only as text, Gemini reached for its own and, refused, invented
an answer. So for agy:

- Senka's tools go to it as an MCP server (`src/agy-capture-mcp.mjs`) that only
  RECORDS each call; Senka runs them afterwards in the ordinary loop, through
  `policy.ts`, exactly as for Claude and GPT.
- A `PreToolUse` hook (`src/agy-gate.mjs`) denies every tool but Senka's --
  including web search and subagents, which no permission rule covers.
- Permission rules deny files, URLs and commands as a second layer.
- All of it lives in Senka's own agy profile (`%LOCALAPPDATA%\senka\agy-home`,
  handed to the child as its home); the owner's own agy is never touched.
- A step where agy's own tool completed, or the hook could not run, is refused.

Once, by hand: install agy (`irm https://antigravity.google/cli/install.ps1 | iex`)
and run `agy` to sign in with the AI Pro account.

The CLIs are used as answer engines, not agents: their own tools are off,
Senka hands them the conversation and its tool list, they answer in JSON
(text + which Senka tools to call), and Senka runs the tools through
`policy.ts` like every other worker. One CLI process per model step --
measured 7-19 s for a two-step task. API-key variables are stripped from the
CLI's environment, and the Claude CLI's background Haiku is pointed at the
main model.

## 3. How hard

No Haiku-class model does any work, at any vendor (haiku, nano, mini, flash,
lite, highspeed). A light request is the main model thinking less.

| Class | Rung | Depth | Claude | GPT | Gemini | Kimi | DeepSeek |
|---|---|---|---|---|---|---|---|
| light | standard | low | Sonnet 5 | Sol | 3.8 Flash Low | k3 | v4 Pro |
| standard | standard | medium | Sonnet 5 | Sol | 3.8 Flash Medium | k3 | v4 Pro |
| hard | hard | high | Opus 5 | Sol | 4 Argon High | k3-256k | v4 Pro |
| frontier | frontier | max | Fable 5.1 | Astra | 4 Argon High | k3-256k | v4 Pro |

agy lists two Gemini models (2026-10-16): 3.8 Flash and 4 Argon, each with
the depth in the id (`gemini-3.8-flash-low` / `-medium` / `-high`,
`gemini-4-argon-low` / `-medium` / `-high`). agy refuses `--effort` beside
such an id, so `tuningFor` (`src/classify.ts`) writes the class's depth into
the id; xhigh and max run as high, the deepest agy has.

A vendor without a rung climbs to the next one it has. Depth goes to the CLIs
as their own flags (`--effort`, `model_reasoning_effort`) and to the key
vendors in their own field (`reasoning` in `src/providers.ts`), all measured
live. Claude CLI: `--effort` low / medium / xhigh / max; Codex:
`model_reasoning_effort` low / medium / high / xhigh. A test runs every class
through the Router at both CLIs and checks that the depth on the route line is
the flag the spawned process received.

## 4. The supervisor (hard and frontier auto turns)

`src/supervisor.ts`. Fable 5.1 first, then the strongest model of each other
vendor that is up.

- **Before**: direction only -- approach, risks, what must be proven. It never
  blocks (a run-ending watcher was removed on 2026-09-22 for false positives).
- **After** a done turn that changed files: `PASS`, or `FIX` with items, which
  sends the work back as a fix round. After two fix rounds the outcome is
  `rejected` and the session asks for attention.
- Only a literal verdict line counts. A supervisor nobody can read, reach or
  hear back from in 120 s is recorded as "NOT reviewed"; the work stays done.
- Everything it says is stored in the transcript as a `supervisor` record.

## What to look at

- The grey `auto →` line under each message: vendor / model · depth, class and
  every reason (keywords, Laya, escalation).
- `supervisor gate|review` lines: red when nobody reviewed.
- `node --experimental-strip-types src/laya-report.ts`: how often Laya moved a
  turn, and how often it answered too late.
