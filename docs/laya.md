# Laya -- local decision model, fine-tuned on the owner's requests

Laya (Convai Innovations, Apache-2.0, `pip install laya`) is a small local model
that answers typed questions -- "which of these four?" -- with probabilities.
It helps decide how demanding a request is, and so which model gets it,
alongside the keyword rules in `src/classify.ts`.

## Since 2026-10-03: a fine-tuned checkpoint that may route down

The stock checkpoints were near chance on this question (52% on 56 hand-labelled
owner requests, 4 of 14 hard ones caught -- vendor docs agree: 0.36 on unseen
typed decisions). No question wording fixed that. So the multilingual checkpoint
was fine-tuned on the owner's own requests:

- **Data:** 1566 owner requests from `~/.claude/projects` transcripts, labelled
  light/standard/hard/frontier (plus "follow-up only") by Sonnet agents against a
  written guide. A blind relabel of the 56 held-out requests agreed with the hand
  labels 82% -- the practical ceiling for this question.
- **Training:** `tehtommeh/laya-finetuning` `train/train.py`, run straight from the
  Laya venv (no Docker) on the RTX 3080 with laya-serve stopped; 4 epochs, ~5 min.
- **Learning curve** (Laya alone, hand / blind labels): 300 → 57/60%, 600 → 64/75%,
  1371 → 64/69%. Flat after ~600, so the 600-case model is the one deployed, at
  `~/.claude/laya/senka-klass` (`LAYA_SENKA_CHECKPOINT` overrides).
- **Rule** (`layaDecide` in `classify.ts`): Laya's frontier is capped at hard
  everywhere. Below hard, Laya's class wins, down to light. At hard or above,
  keywords are a floor. Measured: 63% / 78% exact against keywords' 54% / 69%,
  every hard request kept hard, 8 of 12 light ones sent light (keywords: none).
  Judges (`judges.ts`, Kimi and DeepSeek, on by default) still only raise after
  it, so 8/12 is an upper bound on the light turns seen live.

Serving: `scripts/laya_serve_senka.py` registers the checkpoint as `typed-decisions`
(a name the Laya router accepts and Senka never used) and serves it with stock
`laya.serve.create_app`. `laya-shadow.ts` asks for that name (`CHECKPOINT`), schema
`klass-v3-senka`, and treats an answer whose `routing.repo` is the hub id as no
opinion. The wrapper refuses any other model name (422) and answers `GET /senka`.
`laya-start.ps1` (the "Laya" scheduled task, every 2 min, run from
`senka-wt/live` so it follows `main`) calls a server healthy only when `/health`
is ok, `/senka` names the checkpoint AND one probe decision answers -- on
2026-10-03 a server green on the first two failed every inference with 500.
Anything less is the wrong or a broken server, and is replaced -- except a probe
the server rejects as malformed (400/422): restarting cannot fix the probe, so
that is logged in red on every run and the server is left alone.

The call starts at the top of the turn and is waited on for at most 2 s
(`LAYA_WAIT_MS` in `daemon.ts`); a late or failed answer is no opinion, and the
keywords route alone.

## History: 2026-09-24 -- up only

Until 2026-10-03 the stock checkpoint could only move a class UP one step on a
0.15 probability lead (`layaRaise`, `LAYA_MARGIN`): its confidence ran 0.03-0.17
and it put "new migration for credits" at frontier by 0.33 vs 0.32.

## Where this stands (2026-09-24)

| Phase | What | State |
|---|---|---|
| 0 | The question: one choice, `light` / `standard` / `hard` / `frontier` | done -- `QUESTION`, schema `klass-v2` |
| 1 | Laya server running locally | done -- `scripts/laya-start.ps1`, loopback only |
| 2 | Called on every turn, next to the real router | done -- `src/daemon.ts`, asked at the top of the turn |
| 3 | Measure | running -- `src/laya-report.ts`, now also counts turns Laya moved up |
| 4 | Let it route | up-only (`layaRaise`) until 2026-10-03; now `layaDecide` on the fine-tuned checkpoint |
| 5 | Node-native (ONNX) instead of Python | not needed yet |

## What was measured before trusting any of it

- Its own server warns at startup: *"this checkpoint ships invalid temperatures
  ... Treat confidence from the affected entries as uncalibrated."* Sample
  requests came back with confidence 0.03-0.18. Thresholds on that number mean
  nothing until the report shows otherwise.
- **The answer depends on the order the options are listed in.** The same
  request ("napravi novu migraciju za kredite") came back `hard`, `standard`,
  `hard` with only the order of `light/standard/hard` changed. The shadow always
  sends one fixed order, so its records are comparable with each other -- but
  this is a real weakness of the model, not a detail.
- Serbian requests are answered by the `english` checkpoint (recorded per line
  as `checkpoint`, so the report can split by it).
- Choices on obvious cases are sensible: a lookup -> `light`, a typo or rename
  -> `standard`, a billing migration or an unknown bug -> `hard`.
- About 0.8-1.0 s per call. It is never awaited by a turn, so a turn does not
  wait for it: measured, a turn finished in 205 ms while Laya took 811 ms.

## Using it

```powershell
powershell -NoProfile -File scripts/laya-start.ps1    # start (idempotent); refuses any bind but 127.0.0.1
powershell -NoProfile -File scripts/laya-status.ps1   # running? on which address? healthy?
powershell -NoProfile -File scripts/laya-stop.ps1     # stop
powershell -NoProfile -File scripts/laya-decide.ps1 -State 'fix the typo'   # ask it once, by hand
node --experimental-strip-types src/laya-report.ts    # what the shadow log says so far
```

Laya is installed in `~/.claude/laya/.venv` (Python 3.14, laya 0.3.11). To
reinstall: `python -m venv ~/.claude/laya/.venv` then
`~/.claude/laya/.venv/Scripts/python.exe -m pip install "laya[serve]"`.

**It does not start on its own.** After a reboot, run `laya-start.ps1`. Until
then the shadow log collects `unavailable` records (one per five minutes, with
the skipped count), which the report shows as failures -- the gap is visible,
not silent.

Turning the shadow off: set `SENKA_LAYA_SHADOW=0` for the daemon.

## The shadow log

`state/laya-shadow.jsonl`, one line per turn (gitignored, like all of `state/`):

- `schema`: which question in which option order (`klass-v1:light>standard>hard`).
  Change the wording or order in `QUESTION` -> bump it; the report warns when
  schemas are mixed, because Laya's answers depend on the order.
- `source`: `auto` (keyword router chose) or `explicit` (you named the model)
- `keywordKlass`, `provider`: what the real router did
- `layaKlass`, `layaP`, `layaConfidence`, `checkpoint`: what Laya would have done
- `latencyMs`, or `error` (+ `suppressed`) when Laya did not answer
- `textLen`, `textHash`: never the words themselves
- `lostBefore`: lines the disk refused just before this one

A turn whose Laya call is still in flight when the daemon stops (the last ~1 s)
is not recorded. Measured once, by killing a probe mid-call; acceptable for a
measurement log, and it only ever loses the newest line.

## When to go to phase 4

`src/laya-report.ts` ends with one sentence. It says `ENFORCE JUSTIFIED` only
when all of these hold:

- at least **50 turns where you named the model yourself** -- the only real label
- Laya matches those choices **at least 10 points better** than the keyword rules
- **under 5%** of calls failed

Even then, start with low-risk routes only, and never let it move work DOWN
from a strong model without a high bar. It never gets a say on anything
destructive -- that stays with `policy.ts`.

## Things that went wrong on the way (so they are not repeated)

- `laya-serve` binds `0.0.0.0` by default: an unauthenticated model server on
  the LAN for a day. `LAYA_HOST=127.0.0.1` is now set by the start script and
  the bind is read back from the socket table.
- Started from Git Bash, `$!` is an MSYS pid: no script could see or stop the
  server. And the venv's `python.exe` is a redirector that spawns the real one,
  so even a Windows pid of what you started is not what holds the port.
- A server started with `Start-Process` inherits the caller's output handles,
  and the caller waits forever. That is also why `laya-mcp-server --help` hung
  three turns in a row: an MCP server waits on stdin. The start script uses
  `Win32_Process.Create`, which inherits nothing.
- The request shape that works is `questions` as an **object** keyed by name,
  with `criteria` -- a list with `choices` returns 400.
