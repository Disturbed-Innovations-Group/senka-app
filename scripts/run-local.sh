#!/bin/bash
# ---------------------------------------------------------------------------
#  Start Senka on THIS Mac, for a colleague's own install -- the twin of
#  run-local.ps1.
#
#  No key is passed: keys are typed into Senka's Settings -> Accounts (stored
#  encrypted, wrapped by the login keychain -- src/keys.ts), and the
#  subscription tools (claude, codex) are signed in on the person's account.
#
#  Loopback only. Restarts when Senka asks (exit code 75, e.g. after an
#  update), stops on any other exit.
#
#  Started by the LaunchAgent scripts/install.sh registers, or by the Senka
#  window. Both give it launchd's bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), on
#  which neither node nor git from Homebrew, nor ~/.local/bin/claude, can be
#  found -- so the usual places are added here, plus the folder install.sh
#  recorded for the node it used (state/node-bin).
#
#  Usage: bash scripts/run-local.sh [--port 7777]
# ---------------------------------------------------------------------------

PORT=7777
while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "--port needs a port number" >&2; exit 2; }
      PORT="$2"; shift 2 ;;
    *) shift ;;
  esac
done

REPO="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$REPO/state"
mkdir -p "$STATE"
LOG="$STATE/run-local.log"

PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -f "$STATE/node-bin" ]; then
  PATH="$(cat "$STATE/node-bin"):$PATH"
fi
export PATH

export SENKA_PORT="$PORT"
export SENKA_BIND=127.0.0.1
# The subscription CLIs are how Claude and GPT are reached.
export SENKA_REAL_CLI=1
# This launcher brings Senka back when it asks, so the panel may offer a restart.
export SENKA_SUPERVISED=runner
# Inherited from a terminal inside VS Code, it would turn Electron into plain node.
unset ELECTRON_RUN_AS_NODE

RESTART_REQUESTED=75
cd "$REPO" || exit 1
while true; do
  echo "$(date '+%Y-%m-%dT%H:%M:%S') starting Senka on 127.0.0.1:$PORT" >> "$LOG"
  if ! command -v node >/dev/null 2>&1; then
    echo "$(date '+%Y-%m-%dT%H:%M:%S') node not found on PATH=$PATH -- run Senka-Setup.command again" >> "$LOG"
    exit 127
  fi
  # In the background and waited for, so a TERM to THIS script (the Senka
  # window quitting a daemon it started, launchctl stopping the job) reaches
  # node too. Run in the foreground, bash would die and leave node running
  # with nobody watching it.
  # The trap is set BEFORE node starts, so no TERM can land in a gap where it
  # would end bash alone.
  pid=''
  trap 'if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null; wait "$pid"; fi; exit 143' TERM INT HUP
  node --experimental-strip-types "$REPO/src/daemon.ts" \
    > "$STATE/run-local.out.log" 2> "$STATE/run-local.err.log" &
  pid=$!
  wait "$pid"
  code=$?
  trap - TERM INT HUP
  echo "$(date '+%Y-%m-%dT%H:%M:%S') Senka exited with code $code" >> "$LOG"
  if [ "$code" -ne "$RESTART_REQUESTED" ]; then exit "$code"; fi
  sleep 2
done
