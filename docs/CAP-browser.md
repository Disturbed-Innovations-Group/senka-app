# Built-in browser (`src/browser.ts`)

A headless Chrome (or Edge) driven over the Chrome DevTools Protocol with Node 24's global
`WebSocket`. No npm dependency. Lets a worker prove UI work itself: open the preview, click,
fill forms, read the page and the console, screenshot.

## Tools

| Tool | Does | Plan mode | Normal mode |
|---|---|---|---|
| `browser_open(url)` | navigate, wait for load; final URL + HTTP status + title | allowed | allowed |
| `browser_snapshot()` | page text + numbered interactive elements (refs), capped ~12k chars, cut is stated | allowed | allowed |
| `browser_screenshot(fullPage?)` | PNG as an image attachment on the tool message (JPEG if over 3.5 MB, said) | allowed | allowed |
| `browser_console()` | console, uncaught exceptions, failed/blocked requests since last call | allowed | allowed |
| `browser_click(ref\|selector)` | real mouse click at the element's centre; waits for navigation | refused | allowed, no ask |
| `browser_type(ref\|selector, text, submit?)` | replaces the field's text; chooses an option in a `<select>` | refused | allowed, no ask |
| `browser_press(key)` | Enter, Tab, Escape, arrows, `Control+A`, one character... | refused | allowed, no ask |
| `browser_scroll(dy)` | mouse wheel | refused | allowed, no ask |
| `browser_eval(js)` | evaluate in page, JSON result (capped) | refused | allowed, no ask |

Acting runs without asking because the profile is FRESH per launch (temp folder under
`<state>/browser/`): no cookies, no logins, nothing of the owner's.

## Boundaries

- URLs: http, https, `data:`, `about:blank`. `file:`, `javascript:`, `chrome:` etc. refused
  (browser-policy.ts, inside `policy.decide`).
- Loopback / LAN (same `isPrivateHost` as `fetch`, now in `src/net-private.ts`) are **owner-only**:
  `PolicyContext.browserPrivateNetwork`, set by the daemon from `turnPerson` + `isOwner`, the same
  way MCP visibility is decided. Absent = not owner.
- Every request of every target (page, frames, workers, popups) passes the CDP Fetch domain,
  enabled on the BROWSER target, and is failed when it aims at the daemon's own port or this
  browser's DevTools port (any host, owner included -- loopback IS the owner and the daemon checks
  no Origin), or at a private host in a non-owner turn. Checked where it happens, so a click, a
  redirect or `fetch()` from `browser_eval` cannot route around the URL check.
- Popups are closed; one page per session.
- Certificate errors are ignored only while the main-frame navigation is to loopback (the preview
  is self-signed). Per page, not per host: subresources a loopback page loads from elsewhere are
  unchecked too while it is on screen. Accepted: the profile holds nothing to steal.
- Not seen by the guard: WebSocket connections (Fetch does not intercept them; the daemon serves
  none) and DNS names resolving to private addresses (same limit as `fetch`).

## Lifecycle

One browser per session, started on first use; killed (`Browser.close`, then `taskkill /T /F`)
on session delete, daemon close/restart, process exit (sync hook), and after 10 idle minutes.
Temp profile removed after the process has exited. No Chrome/Edge (or `SENKA_BROWSER` pointing at
nothing) = tools not offered; `/api/status.browser` and the startup line say why.

## Cloud persistent mode (prepared, not deployed)

The browser can find Chromium on Linux and launch it with a saved profile and a caller-supplied environment. Production hosts come from `config/sign-in.json` (plus `SENKA_CLOUD_PROD_HOSTS`), never from code, so the cloud image must ship that file. The cloud policy refuses JavaScript evaluation, private networks, and production, infrastructure, and merge destinations. It can also restrict requests to an explicit list of hosts. Use the existing `redactSecretsOnly` from `src/share-redact.ts` on text returned by the cloud browser.

Later phases need Chromium and a managed policy in the Dockerfile, a persistent Fly volume in `fly.toml`, the `browser_task` job kind with request checks and result redaction, the takeover UI, and a Supabase migration.
