# One-click connectors (`src/connectors.ts`, `config/connectors.json`)

Gmail, Google Drive, Google Calendar and Notion, connected from Settings → Apps
on the owner's own account -- never the team's. A connected app becomes a
`senka`-source roster entry and inherits the roster's guards (owner-only
filtering, the allowlist); the team hub skips connector tools.

## What each app may do

| App | Allowed | Never offered |
|---|---|---|
| Gmail | read, drafts | send, reply, forward, trash, spam, labels, filters |
| Drive | read, `create_file` | update, trash, copy, share requests |
| Calendar | read (`.readonly` scopes only) | create, update, delete, respond |
| Notion | search, read, `notion-create-pages` (14 tools by exact name) | every change to an existing page or database, comments, memory, Skills, agents |

`notion-create-pages` is also guarded by its arguments: `parent: "memory"` and
`is_skill: true` are refused.

Endpoints: Google's `https://{gmail,drive,calendar}mcp.googleapis.com/mcp/v1self`
and `https://mcp.notion.com/mcp`. The tool lists were read from the vendors'
documentation; **not yet measured** with a real `tools/list` (it needs the
owner's approval first). A tool that is not on the allowlist does not appear.

## The flow

1. **Connect** (owner only). The daemon builds an OAuth 2.0 + PKCE address and
   opens it in the browser of the computer Senka runs on.
2. The provider redirects to a one-off listener on `127.0.0.1:<random port>` --
   not the daemon's port, which speaks only TLS when it has a certificate. It
   answers only a pending `state` (10 minutes, one use).
3. Notion has no hand-made client: Senka registers a public client at
   `https://mcp.notion.com/register` on each Connect.
4. The refresh token (and Notion's client id) go to
   `scripts/connector-vault.ps1` over stdin, which stores them in the existing
   DPAPI vault by name. The access token stays in memory.
5. A rotated refresh token is saved again at once. Refreshes run one at a time.
   `invalid_grant` turns the card into **Reconnect**.

One Google approval covers the three Google cards. Turning one off hides it; the
login is revoked and removed when the last one goes off.

At startup the five names are taken out of `process.env` (`sealNames`), so no
shell or CLI worker inherits them.

## Before the first Connect (the owner, once)

1. Google Cloud → a **Desktop app** OAuth client named "Senka", Personal mode
   onboarding.
2. `secrets.ps1 set GOOGLE_SENKA_CLIENT_ID` and
   `secrets.ps1 set GOOGLE_SENKA_CLIENT_SECRET`.
3. Notion needs no preparation.
4. After the update that brings this, restart the whole Senka **task** once (or
   the computer): the launcher reads its list of key names only when it starts,
   and a restart from the panel does not re-read it.

## After the first Connect: check the vault

No test reaches the real vault or its writer (a worker may not). So on the first
Connect check once, by name only: `secrets.ps1 list` still shows every earlier
name plus the new ones. Take a copy of the vault file before that first Connect.

## Files

- `config/connectors.json` -- the catalog and the OAuth addresses. No secrets.
- `scripts/connector-vault.ps1` -- `-Action store|remove -Name <NAME>`.
- `src/connectors.ts` -- `ConnectorHub`, used by the routes and the roster.
- `state/connectors.json` -- which logins exist and which cards are off. No tokens.
- `src/connectors.test.ts` -- fake OAuth and MCP servers on loopback.
