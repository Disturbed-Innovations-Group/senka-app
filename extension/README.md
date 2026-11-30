# Senka — editor client

Talks to the Senka daemon from inside VS Code. It holds no logic of its own:
it sends text, renders what comes back, and shows diffs using the editor's own
viewer. Which model runs, what policy allows and where the conversation lives all
stay in the daemon.

That constraint is deliberate. The moment this extension decides anything, Fable
OS is tied to one editor — the dependency the whole project exists to remove. The
browser client and this one stay interchangeable, and both can be open at once on
the same session.

## Install

```powershell
cd C:\Users\Korisnik\senka\extension
npm install
npm run package          # produces senka-0.1.0.vsix
code --install-extension senka-0.1.0.vsix
```

Reload the window. A `◉` icon appears in the activity bar.

## Use

| | |
|---|---|
| Open the panel | click `◉` in the activity bar, or `Ctrl+Shift+F1` |
| Ask about code | select it, right-click → **Senka: Ask about the selection** |
| Open a file the model mentioned | click the `path:line` in any message |
| Review a change | **Review the diff** on the outcome, then Apply or Reject |
| Start over | **Senka: Start a new session** from the command palette |

## Settings

| Setting | Default | What it does |
|---|---|---|
| `fableOs.url` | `http://127.0.0.1:7777` | Where the daemon listens. Point it at a Tailscale address to use a daemon on another machine. |
| `fableOs.reviewWrites` | `true` | Every file change arrives as a diff you accept or reject. Turn off to let the model write directly. |

## How review works

With `reviewWrites` on, a `write` or `edit` never touches the disk. The daemon
holds the before and after text, the extension shows them as a diff, and the file
is written only when you choose Apply.

The apply re-reads the file first. If it changed while you were looking — another
session, your own editor, a rebase — the apply is **refused**. You approved a diff
against a specific state; writing it over something else is a different change,
and would destroy whatever appeared in between.

Dismissing the dialog without choosing leaves the proposal held, so you can review
it again rather than losing it.

## What it cannot do

Destructive commands (`reset --hard`, `DELETE FROM`) still stop for approval, and
that approval is currently only grantable in the browser client. The panel says so
rather than pretending the turn finished.
