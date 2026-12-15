# MCP roster (`src/mcp-roster.ts`)

Senka offers every MCP server Claude Code on this machine knows, not only
`config/mcp.json` and the top level of `~/.claude.json`.

## Sources, strongest first

| Source | File | Scope |
|---|---|---|
| `senka` | `config/mcp.json` + `config/connectors.json` | global |
| `repo` | `<repo>/.mcp.json` | that repository only; started only if approved |
| `project` | `~/.claude.json` → `projects["<repo path>"].mcpServers` | that repository only |
| `home` | `~/.claude/.mcp.json` | global |
| `plugin` | enabled plugins (`~/.claude/settings.json` `enabledPlugins` → `installed_plugins.json` → `<installPath>/.mcp.json` or `plugin.json` `mcpServers`), named `plugin_<plugin>_<server>` | global |
| `user` | `~/.claude.json` → `mcpServers` | global |

The first source that names a server wins; the roster records which weaker
sources it beat. A repository `.mcp.json` server starts only when Claude Code
approved it (`enabledMcpjsonServers` / `enableAllProjectMcpServers`) or
`config/mcp.json` says `"enabled": true` — a cloned repository must not run a
command by being opened. An unapproved entry does not hide a weaker usable one.

The one-click connectors (Gmail, Drive, Calendar, Notion) also arrive as
`senka` source, one entry per connected and enabled app (Gmail → `gmail`,
and so on). They are read from `config/connectors.json` at discovery time and
exist only while the app is connected; the OAuth headers live in memory and are
never written to a file. An explicit `config/mcp.json` server that already uses
the same name wins, and the connector is not added (it is named in the
discovery problems, not silently shadowed).

## Safety

- Everything found outside `config/mcp.json` is **owner-only** by default (it
  holds the owner's accounts). `config/mcp.json` lifts that with `"shared": true`.
  Owner-only stays sticky by name and URL (same rule as `src/mcp.ts`); a broken
  `config/mcp.json` shares nothing.
- `allowTools` / `denyTools` (glob, `*`) hide tools from the list AND from calls.
  Deny wins.
- One-click connectors are **owner-only by construction** and are **never
  shared with the team**, whatever `config/mcp.json` or a team tick says: the
  team hub skips every tool marked `connector`, and the cards only appear for
  the owner. A connector's `argGuards` also refuse calls whose ARGUMENTS cross
  a line the tool name cannot express (Notion `create_pages` writing to the
  personal memory, or creating a Skill).
- `${VAR}` / `${VAR:-default}` expand at connect time from the daemon's env
  (plus `${CLAUDE_PLUGIN_ROOT}` for plugins). A missing var: not started, reported
  as `skipped — needs VAR`. Values are never logged or returned.

A `config/mcp.json` entry without `command`/`url` is a policy overlay on a
server defined elsewhere:

```json
{
  "mcpServers": {
    "stripe": { "allowTools": ["list_*", "retrieve_*", "search_*", "get_*", "fetch_*"] },
    "plugin_context7_context7": { "shared": true },
    "supabase": { "enabled": true },
    "netlify": { "disabled": true },
    "github": { "denyTools": ["delete_*", "merge_*", "push_*", "create_*", "update_*"] }
  }
}
```

## Connecting

Servers connect in the background (20 s timeout each, or the entry's own
`connectTimeoutMs`); a hung one delays no other. A call waits 120 s, or the
entry's `callTimeoutMs`. `"serial": true` sends one call at a time to that
server, across all sessions — for a vendor that refuses parallel calls.

Perplexity (2026-10-30) is Senka's own server in `config/mcp.json`: started once
by the daemon, shared with the team on the owner's `PERPLEXITY_API_KEY` (vault →
`run-daemon.ps1` `$mcpKeys`, sealed out of the environment), `serial`, 330 s
per call. It wins over the Claude Code definitions of the same name, so
`mcp-toggle off perplexity` no longer turns it off for Senka. The same key also
makes Perplexity the first `web_search`/`research` backend, Gemini the second
(`src/research.ts`). A turn waits at most 5 s for servers starting for the first time.
Failures are retried with backoff 30 s → 5 min cap. HTTP 401/403 means a login
Senka cannot perform (OAuth): shown in the roster, not a red alarm, retried at
5 min. A one-click connector that answers 401/403 instead says
`login expired -- click Reconnect in Settings → Apps` — the owner can fix it
with one click, so it is not "a login Senka cannot perform". Project/repo
servers start on the first session in that repository.

`GET /api/mcp` (owner only; `?repo=<path>` for one repository) returns, per
scope, one row per server: name, source, origin file, transport, status
(`idle`/`connecting`/`connected`/`skipped`/`failed`), reason, missing var names,
tool count, hidden tool count, ownerOnly/shared.

`SENKA_MCP_ROSTER=0` falls back to the old two-file behaviour.

Probe (read-only, real home): `node --experimental-strip-types scripts/probe-mcp-roster.dev.mjs [repo...] [--connect <credential-free stdio server> <repo>]`.
