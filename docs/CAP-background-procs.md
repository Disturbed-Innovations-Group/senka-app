# Background processes (`bg_*` tools)

`bash` waits for its command for 10 minutes (`DEFAULT_BASH_TIMEOUT_MS`). A command
still running then is not killed: it goes on here, and the worker gets its id
(`adopt`; a database client is still killed, at 60 s). Killed as before only where
these tools are not offered (delegates, Copilot turns). A dev server, a build in
watch mode, a proof or anything else long starts here in the first place
(`LONG_WORK_RULE` in `src/no-prompt.ts`, told to every worker and in every Playbook).

Code: `src/background.ts` (all logic), `src/bg-host.mjs` (the process each job runs under), tests `src/background-restart.test.ts`, `src/background.test.ts`, UI `web/procs.js`.

## Tools

| Tool | What | Policy |
|---|---|---|
| `bg_start(command, name?, cwd?)` | Starts the command in Git Bash (`-lc`, the same shell as `bash`). Returns an id at once; a command that dies within ~1.5 s is reported as a failure with its output. | Judged **exactly like `bash`**: denied git verbs, broad staging, secret reads are refused; recoverable destruction asks (unless auto-approve); irreversible destruction always asks. Denied in plan mode. `cwd` must be inside the work folder. Commit-gate applies. An approval for `bash` is not an approval for `bg_start` (the fingerprint names the tool). |
| `bg_output(id, tail?, grep?)` | Last lines of the ring (default 100, max 2000), stdout+stderr interleaved, timestamped, stderr marked `!`. | read-only (allowed in plan mode) |
| `bg_list()` | This session's processes: id, name, command, pid, state/exit code, age. | read-only |
| `bg_wait(id, pattern?, timeoutSec<=600)` | Returns when a line printed **after the call** matches, the process exits, the timeout passes, or Stop is pressed. | read-only |
| `bg_stop(id)` | Kills the whole tree (`taskkill /T /F` + the run marker, `proc.ts killTree`) and reports what was measured. | allowed; own session only |
| `bg_watch(id, pattern, message?, resume?)` | Outlives the turn. Fires once when the pattern appears or the process exits non-zero: a `bg` record in the session log, an SSE `bg` event, and a Web Push to the owner (only for the owner's own sessions). With `resume: true` the session is sent a follow-up turn with the matching lines when it is idle (queued until then). | allowed; own session only |

A worker sees only its own session's processes (another session's id answers
"no background process ... in this session"). Delegates and Copilot turns are not
offered the tools.

## Lifecycle

- Output: `<stateRoot>/bg/<id>.log`, rotated to `<id>.log.1` past 20 MB; the index is `<stateRoot>/bg/records.json`.
- Killed when the session is deleted and on `close()`. The restart exit (75) kills those of finished sessions.
- **A job someone still waits for survives a restart** (the same rule as for holding it, below).
  Its host writes `<id>.log` while there is no daemon and `<id>.exit` when it ends; the next start
  finds it by pid + id on the command line, reads on, and its watches still fire. A daemon that
  crashed leaves its jobs the same way. An adopted `bash` command does not survive: it hangs on the daemon's pipes.
- A record left `running` whose process is not found is marked `lost` (its pid is NOT killed: it may belong to something else by now).
- The same command is not started twice in one session and folder while it runs.
- Limits: 8 running per session, 16 in total; refused with the reason.
- A running process holds a restart (`restartHolds`, `restart-hold.ts`) only while someone
  still waits for it: its session is mid-turn, its session's last turn did not end cleanly
  done (a question, an approval, a stop, plan steps open), or a `bg_watch` is set on it.
  The self-restart after a merge and `POST /api/restart` (without `?now=1`) wait for those.
  The process of a FINISHED session (last turn `done`, or tucked away by the owner) does
  not hold it: once nothing else holds, such processes are stopped one at a time, the holds
  read again before each stop and after the last, and only then Senka leaves -- a turn
  accepted while a tree is killed still holds, and keeps its own process. A restart held
  longer than 5 minutes (`SENKA_RESTART_NOTICE_MIN`) tells the owner once, by push, which
  sessions and processes hold it; a push that reached no device is tried again after the
  same wait. `/api/status` carries `background: { running, bySession, limits }`.

## Owner routes

`GET /api/bg`, `GET /api/bg/<id>/output?tail=&grep=`, `POST /api/bg/<id>/stop` -- owner only (403 otherwise).
The "Procesi" button (bottom left) appears once a process has been seen.
