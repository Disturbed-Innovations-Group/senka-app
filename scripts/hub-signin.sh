#!/usr/bin/env bash
# The hub's Claude sign-in, started again from the owner's Senka, on the server,
# as root. src/hub-signin.ts drives it over ssh; nobody types it by hand.
#
# It is what was done by hand on 2026-11-25, after the hub's login had ended and
# nobody knew for 21 hours: start the CLI's own sign-in inside the hub's
# container, read the link it prints, give it the code the owner gets in his
# browser.
#
#   hub-signin.sh start token|login   start one (a sign-in left over is ended first)
#   hub-signin.sh link                the link to open, once the CLI printed it; exit 3 until then
#   hub-signin.sh code                the code, read from stdin, typed into the sign-in
#   hub-signin.sh state               waiting | done | failed: <why>
#   hub-signin.sh cancel
#
# token (the default): `claude setup-token` -- a sign-in for runs nobody attends,
#   good for about a year. What it prints is moved into the hub's own file
#   (home/.senka-claude-token.json, the hub's user only) beside the day it ends.
#   This script never prints it, and the terminal that showed it is closed and
#   its history dropped. No restart: the hub reads the file for each run
#   (src/hub-logins.ts) and proves it with a real turn.
# login: `claude auth login` -- the ordinary login in the hub's home, the kind
#   that ended without warning. Once it succeeds the hub's file says "no token",
#   so a long-lived one kept from before (there or in keys.env) cannot stand in
#   its way.
#
# The link and the code pass through this script -- the code on stdin and through
# a paste buffer, never on a command line. The token never leaves the server.
set -euo pipefail

ROOT="${HUB_ROOT:-/srv/senka-hub}"
S="${HUB_SIGNIN_SESSION:-senka-hub-signin}"
KIND="$ROOT/signin-kind"
RESULT="$ROOT/signin-result"
TOKEN_FILE="$ROOT/home/.senka-claude-token.json"
# A day short of the year it is good for: said early is right, said late is the outage.
DAYS="${HUB_TOKEN_DAYS:-364}"

# What the sign-in's terminal shows. A terminal that cannot be read is an error
# of its own, never "nothing printed yet".
pane() { tmux capture-pane -p -J -S -400 -t "$S" || { echo "the sign-in's terminal on the hub could not be read" >&2; exit 1; }; }
alive() { tmux has-session -t "$S" 2>/dev/null; }
ended() { [ "$(tmux display-message -p -t "$S" '#{pane_dead}' 2>/dev/null || echo 1)" = 1 ]; }
drop() { tmux kill-session -t "$S" 2>/dev/null || true; }
result() { echo "$1" >"$RESULT"; echo "$1"; }

# Writes the hub's sign-in file whole, by rename, readable by the hub's user only.
keep() {
  local tmp
  umask 077
  tmp="$(mktemp "$ROOT/home/.senka-claude-token.XXXXXX")"
  cat >"$tmp"
  # The hub runs as the owner of its home, not as root.
  chown --reference="$ROOT/home" "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$TOKEN_FILE"
}

case "${1:-}" in
  start)
    kind="${2:-token}"
    case "$kind" in
      token) cmd='claude setup-token' ;;
      login) cmd='claude auth login --claudeai' ;;
      *) echo "usage: hub-signin.sh start token|login" >&2; exit 64 ;;
    esac
    drop
    rm -f "$RESULT"
    echo "$kind" >"$KIND"
    # Wide, so the link is one line; kept after the CLI exits, so its outcome can be read.
    tmux new-session -d -s "$S" -x 400 -y 50 "docker exec -it senka-hub $cmd"
    tmux set-option -t "$S" remain-on-exit on >/dev/null
    echo started
    ;;
  link)
    alive || { echo "no sign-in is running on the hub" >&2; exit 1; }
    shown="$(pane)"
    link="$(grep -o 'https://claude\.ai/oauth/authorize[^[:space:]]*' <<<"$shown" | head -1 || true)"
    [ -n "$link" ] || exit 3
    echo "$link"
    ;;
  code)
    IFS= read -r code || true
    # The length apart from the pattern: a repetition count above 255 is refused by some regex libraries.
    { [[ "$code" =~ ^[A-Za-z0-9_#.-]+$ ]] && [ "${#code}" -ge 4 ] && [ "${#code}" -le 512 ]; } || { echo "that is not a sign-in code" >&2; exit 64; }
    if ! alive || ended; then echo "the sign-in is not waiting for a code -- start it again" >&2; exit 1; fi
    # Through a paste buffer filled from stdin: the code is in no process's arguments.
    printf '%s' "$code" | tmux load-buffer -b senka-signin-code -
    tmux paste-buffer -d -b senka-signin-code -t "$S"
    tmux send-keys -t "$S" Enter
    echo sent
    ;;
  state)
    if ! alive; then
      cat "$RESULT" 2>/dev/null || echo "failed: no sign-in was started"
      exit 0
    fi
    kind="$(cat "$KIND" 2>/dev/null || echo token)"
    if [ "$kind" = token ]; then
      shown="$(pane)"
      token="$(grep -o 'sk-ant-oat[0-9]*-[A-Za-z0-9_-]\{20,\}' <<<"$shown" | tail -1 || true)"
      shown=""
      if [ -n "$token" ]; then
        # From the terminal into the hub's file. Nothing here echoes it.
        printf '{"token":"%s","expiresAt":"%s","madeAt":"%s"}\n' "$token" "$(date -u -d "+$DAYS days" +%F)" "$(date -u +%FT%TZ)" | keep
        token=""
        tmux clear-history -t "$S" 2>/dev/null || true
        drop
        result done
      elif ended; then
        drop
        result "failed: the sign-in ended without giving a token -- start it again, or use the ordinary sign-in"
      else
        echo waiting
      fi
    elif ended; then
      drop
      # The CLI's own word on it, not a phrase read off the screen. Read whole, then
      # matched: a match that closes the pipe early fails the pipeline under pipefail
      # and would read as "signed out".
      if status="$(docker exec senka-hub claude auth status 2>/dev/null)" && grep -q '"loggedIn": *true' <<<"$status"; then
        printf '{"disabled":true,"madeAt":"%s"}\n' "$(date -u +%FT%TZ)" | keep
        result done
      elif grep -q '"loggedIn": *false' <<<"$status"; then
        result "failed: the sign-in ended and the hub's Claude is still signed out"
      else
        result "failed: the sign-in ended but the hub could not check Claude's login"
      fi
    else
      echo waiting
    fi
    ;;
  cancel)
    drop
    result "failed: cancelled"
    ;;
  *)
    echo "usage: hub-signin.sh start token|login | link | code | state | cancel" >&2
    exit 64
    ;;
esac
