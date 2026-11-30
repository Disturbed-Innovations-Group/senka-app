# Senka as an MCP server

Senka can be driven from Claude Code, the Stvorio Copilot, or any MCP client:
hand it a job, keep working, check back.

- Endpoint: `POST /mcp` on the daemon's own server (Streamable HTTP, JSON
  responses; no SSE stream -- `GET /mcp` answers 405).
- Protocol versions: `2025-11-25` (latest), `2025-06-18`, `2025-03-26`.
- Code: `src/mcp-server.ts`; bridge: `scripts/senka-mcp-stdio.mjs`.

## Tools

| Tool | What it does |
|---|---|
| `senka_list_sessions(limit?)` | Sessions, newest first, with state |
| `senka_start(prompt, repo?, provider?, title?)` | Opens a session, starts the turn, returns the session id at once |
| `senka_send(session, text)` | Follow-up turn in an existing session (refused while one runs) |
| `senka_status(session, lines?)` | `running` / `idle` / `needs-approval` / `done` / `failed`, last log lines, `finalAnswer` when done, `pendingApproval` summary |
| `senka_wait(session, timeoutSec<=120)` | Returns when the turn stops running, or on timeout (`timedOut: true`) |
| `senka_stop(session)` | Asks the running turn to stop |
| `senka_fanout(prompt, mode consensus\|fanout, providers?)` | Opens a session and runs the existing fan-out route |

**Approvals are not offered.** A caller cannot approve Senka's gated actions --
the caller is very often another model, and that would be the model approving
itself. `senka_status` says an approval is pending and that it must be given
by a human in the Senka panel.

## Auth

Exactly the daemon's: loopback (or the shared `SENKA_TOKEN`) is the owner; a
personal token (`senka invite <name>`) is that person, and every turn they
start is recorded with `by: <name>`. From another machine with no token:
401. Cross-origin browser requests and non-`application/json` bodies are
refused (403 / 415).

## Register with Claude Code

stdio (works with the Tailscale / self-signed certificate on 127.0.0.1 --
the bridge accepts an unverified certificate ONLY for loopback):

```
claude mcp add senka -- node C:\Users\Korisnik\senka-wt\live\scripts\senka-mcp-stdio.mjs
```

The bridge finds the daemon from `~/.senka/daemon.json` (scheme + port, always
at 127.0.0.1), else `https://127.0.0.1:7777`. Overrides, by env var name:
`SENKA_MCP_URL` (e.g. `http://127.0.0.1:7788`) and `SENKA_TOKEN` (only needed
when the target is not loopback).

HTTP, for a client that trusts the daemon's certificate (e.g. over Tailscale,
by the certificate's own name):

```
claude mcp add --transport http senka https://<cert-name>:7777/mcp --header "Authorization: Bearer <personal token>"
```

## Proof

`src/mcp-server.test.ts`: handshake + version negotiation, tools/list,
tools/call round trip against a throwaway daemon with a stub provider,
401/403 from another machine, personal-token attribution read back from the
log, `senka_wait` timeout, transport guards, and the stdio bridge spawned as a
real child process.
