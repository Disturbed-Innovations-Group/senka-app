#!/bin/bash
# ---------------------------------------------------------------------------
#  Senka setup for macOS -- the twin of Senka-Setup.cmd.
#
#  Double-click it (Finder opens it in Terminal), or, when it came through
#  Slack or mail and macOS will not open it, in Terminal:
#      bash ~/Downloads/Senka-Setup.command
#  (a downloaded file loses its "may run" bit; `bash <file>` does not need it).
#
#  It makes sure Git exists, clones (or updates) Senka into ~/senka, and hands
#  over to scripts/install.sh for everything else: Node, the subscription
#  CLIs, the Senka app, the VS Code panel, and the start at sign-in.
#
#  Senka comes from the public repository Disturbed-Innovations-Group/senka-app:
#  no GitHub account and no sign-in are needed. A copy installed earlier from
#  the private repository keeps updating from there.
#
#  Run again at any time to update: it pulls, it never resets.
#  Arguments are passed through to install.sh, e.g. --skip-app.
# ---------------------------------------------------------------------------

SENKA_DIR="${SENKA_DIR:-$HOME/senka}"
SENKA_REPO='https://github.com/Disturbed-Innovations-Group/senka-app.git'

finish() {
  echo
  read -r -p '  Press Return to close this window. ' _
  exit "$1"
}

echo
echo '  Senka setup'
echo

# --- Git: part of Apple's command line developer tools ------------------------
if ! xcode-select -p >/dev/null 2>&1 || ! git --version >/dev/null 2>&1; then
  xcode-select --install >/dev/null 2>&1
  echo '  X Git is not installed yet.'
  echo '    A window asks to install the "command line developer tools":'
  echo '    accept it, wait until it finishes, then run this again.'
  finish 1
fi

# --- the clone ----------------------------------------------------------------
if [ -d "$SENKA_DIR/.git" ]; then
  echo "  .. updating $SENKA_DIR"
  # npm install rewrites the lockfiles, and a rewritten one blocks the pull.
  git -C "$SENKA_DIR" checkout -- package-lock.json app/package-lock.json extension/package-lock.json 2>/dev/null
  # A pull that cannot fast-forward is reported by install.sh, which pulls again.
  git -C "$SENKA_DIR" pull --ff-only
elif [ -e "$SENKA_DIR" ]; then
  echo "  X $SENKA_DIR exists and is not a Senka copy."
  echo '    Move that folder away and run this again.'
  finish 1
else
  echo "  .. downloading Senka into $SENKA_DIR"
  if ! git clone "$SENKA_REPO" "$SENKA_DIR"; then
    if ! curl -s -o /dev/null -m 15 https://github.com; then
      echo '  X github.com does not answer from this Mac.'
      echo '    Check the internet connection (or a VPN / firewall), then run this again.'
    else
      echo "  X Senka could not be downloaded from $SENKA_REPO."
      echo '    Read the line above, then run this again.'
    fi
    finish 1
  fi
fi

/bin/bash "$SENKA_DIR/scripts/install.sh" --dir "$SENKA_DIR" "$@"
RESULT=$?
echo
[ "$RESULT" -ne 0 ] && echo '  Setup stopped. Read the red line above; nothing you had was removed.'
finish "$RESULT"
