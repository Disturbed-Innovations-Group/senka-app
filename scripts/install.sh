#!/bin/bash
# ---------------------------------------------------------------------------
#  Install all of Senka on a colleague's Mac in one go -- the twin of
#  install.ps1: the tools it needs, the code, the Senka window (an app in
#  ~/Applications), the VS Code panel, and a start at every sign-in.
#
#  Usually reached through Senka-Setup.command, which only makes sure Git and
#  the clone exist and then runs this.
#
#  Each person runs their OWN Senka, with their own keys and subscriptions.
#  Nothing here copies a key from anywhere.
#
#  Two kinds of step, as on Windows:
#    REQUIRED  Node 24+, Git, the clone, its dependencies. A failure stops here,
#              with what to do about it.
#    EXTRAS    the subscription CLIs, notes, the window, the VS Code panel, the
#              start at sign-in. A failure goes into the summary and the rest
#              still installs.
#  Every step is named in the summary, including skipped ones, and why.
#
#  Safe to run again: the clone is fast-forwarded, never reset; the sign-in job
#  is only ever replaced when it is the one this script made.
#
#  Written for the bash that ships with macOS (3.2): no associative arrays, no
#  ${x,,}, no mapfile.
#
#  Usage: bash scripts/install.sh [--dir DIR] [--port 7777] [--no-auto-start]
#         [--skip-cli] [--skip-app] [--skip-extension] [--skip-obsidian]
#         [--no-launch]
# ---------------------------------------------------------------------------

DIR="$HOME/senka"
PORT=7777
NO_AUTO_START=0
SKIP_CLI=0
SKIP_APP=0
SKIP_EXTENSION=0
SKIP_OBSIDIAN=0
NO_LAUNCH=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [[ -n "${2:-}" && "$2" != --* ]] || { echo "  X --dir needs a directory" >&2; exit 2; }
      DIR="$2"; shift 2 ;;
    --port)
      [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "  X --port needs a port number" >&2; exit 2; }
      PORT="$2"; shift 2 ;;
    --no-auto-start) NO_AUTO_START=1; shift ;;
    --skip-cli) SKIP_CLI=1; shift ;;
    --skip-app) SKIP_APP=1; shift ;;
    --skip-extension) SKIP_EXTENSION=1; shift ;;
    --skip-obsidian) SKIP_OBSIDIAN=1; shift ;;
    --no-launch) NO_LAUNCH=1; shift ;;
    *) echo "  unknown option: $1"; shift ;;
  esac
done

# Public, so a new install needs no GitHub account; an older clone keeps its own origin.
REPO_URL='https://github.com/Disturbed-Innovations-Group/senka-app.git'
AGENT_LABEL='com.senka.daemon'   # app/main.js MAC_AGENT_LABEL must match
AGENT_PLIST="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
APP_BUNDLE="$HOME/Applications/Senka.app"
NODE_HOME="$HOME/.local/share/senka-node"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "  X this installer is for macOS; on Windows run Senka-Setup.cmd"
  exit 1
fi

# --- output -------------------------------------------------------------------

RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; CYAN=$'\033[36m'; GREY=$'\033[90m'; OFF=$'\033[0m'
SUMMARY=''
note() { SUMMARY="${SUMMARY}$1"$'\t'"$2"$'\t'"$3"$'\n'; }
fail() {
  echo "${RED}  X $1${OFF}"
  echo "${YELLOW}    $2${OFF}"
  echo
  exit 1
}
ok() { echo "${GREEN}  OK $1${OFF}"; }
warn() { echo "${YELLOW}  !  $1${OFF}"; }
step() { echo; echo "${CYAN}$1${OFF}"; }
port_open() { nc -z -G 1 127.0.0.1 "$PORT" >/dev/null 2>&1; }

# The usual places, so a tool installed a moment ago -- or by Homebrew -- is
# found by this same run.
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
[ -d "$NODE_HOME/bin" ] && PATH="$NODE_HOME/bin:$PATH"
export PATH

echo
echo "${CYAN}Senka install${OFF}"
echo "  into $DIR"

# --- 1. tools (required) ------------------------------------------------------

step '1. Tools'

if ! xcode-select -p >/dev/null 2>&1 || ! git --version >/dev/null 2>&1; then
  xcode-select --install >/dev/null 2>&1
  fail 'Git is not installed yet' 'A window asks to install the "command line developer tools": accept it, wait for it to finish, then run this again.'
fi
ok "$(git --version)"
note 'Git' 'ok' "$(git --version)"

node_major() {
  local m
  if ! command -v node >/dev/null 2>&1; then echo 0; return; fi
  m="$(node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
  # A node that is there but cannot start prints nothing; `[ "" -lt 24 ]` is a
  # test ERROR, which reads as false and would pass it as 24+.
  case "$m" in ''|*[!0-9]*) m=0 ;; esac
  echo "$m"
}

# Node 24 straight from nodejs.org into the home folder: no administrator
# password, no Homebrew needed. The download is checked against nodejs.org's
# own SHA-256 list before anything is unpacked.
install_node_tarball() {
  local arch tmp name sums
  case "$(uname -m)" in
    arm64) arch=arm64 ;;
    x86_64) arch=x64 ;;
    *) return 1 ;;
  esac
  tmp="$(mktemp -d)" || return 1
  sums="$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt)" || return 1
  name="$(printf '%s\n' "$sums" | awk -v a="darwin-$arch.tar.gz" '$2 ~ a"$" {print $2; exit}')"
  [ -n "$name" ] || return 1
  echo "  .. downloading $name"
  curl -fsSL -o "$tmp/$name" "https://nodejs.org/dist/latest-v24.x/$name" || return 1
  local want got
  want="$(printf '%s\n' "$sums" | awk -v n="$name" '$2 == n {print $1}')"
  got="$(shasum -a 256 "$tmp/$name" | awk '{print $1}')"
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    warn "checksum mismatch for $name"
    return 1
  fi
  rm -rf "$NODE_HOME.new" && mkdir -p "$NODE_HOME.new" || return 1
  tar -xzf "$tmp/$name" -C "$NODE_HOME.new" --strip-components 1 || return 1
  rm -rf "$NODE_HOME" && mv "$NODE_HOME.new" "$NODE_HOME" || return 1
  rm -rf "$tmp"
  PATH="$NODE_HOME/bin:$PATH"
  export PATH
}

# 24+: Senka runs TypeScript directly with --experimental-strip-types. An older
# Node fails with a syntax error that does not mention the version.
if [ "$(node_major)" -lt 24 ]; then
  if command -v brew >/dev/null 2>&1; then
    echo '  .. installing Node.js with Homebrew'
    brew install node || brew upgrade node
  fi
  if [ "$(node_major)" -lt 24 ]; then
    echo '  .. installing Node.js 24 into your home folder'
    install_node_tarball || warn 'the Node.js download did not finish'
  fi
  if [ "$(node_major)" -lt 24 ]; then
    fail 'Node.js 24 or newer is needed and could not be installed' 'Install the LTS from https://nodejs.org, open a NEW Terminal window, and run this again.'
  fi
fi
NODE_VERSION="$(node --version)"
ok "Node $NODE_VERSION"
note 'Node.js' 'ok' "$NODE_VERSION ($(command -v node))"

# --- 2. code (required) -------------------------------------------------------

step '2. Senka code'

if [ -d "$DIR/.git" ]; then
  echo "  .. updating $DIR"
  # npm install rewrites the lockfiles, and a rewritten one blocks the pull.
  # Only these, only when modified (install.ps1 does the same).
  for f in package-lock.json app/package-lock.json extension/package-lock.json; do
    if ! git -C "$DIR" diff --quiet -- "$f" 2>/dev/null; then git -C "$DIR" checkout -- "$f"; fi
  done
  git -C "$DIR" pull --ff-only || fail 'git pull did not fast-forward' "Look at 'git -C $DIR status'; nothing was changed."
elif [ -e "$DIR" ]; then
  fail "$DIR exists and is not a Senka clone" 'Pick another folder with --dir, or move that one away.'
else
  echo "  .. cloning into $DIR"
  git clone "$REPO_URL" "$DIR" || fail 'git clone failed' "Check the internet connection, then run this again ($REPO_URL)."
fi
ok 'code is up to date'

(cd "$DIR" && npm install --no-audit --no-fund) || fail 'npm install failed' "Run it again in $DIR and read the first error."
ok 'dependencies installed'
note 'Senka' 'ok' "$(git -C "$DIR" log -1 --format='%h %cd' --date=short)"

# The node this install used, for run-local.sh: launchd starts Senka with a
# bare PATH, where a node from nodejs.org-in-home or nvm would not be found.
mkdir -p "$DIR/state"
dirname "$(command -v node)" > "$DIR/state/node-bin"

# --- 3. subscription CLIs (extra) ---------------------------------------------

step '3. Claude and GPT (your subscriptions)'

install_cli() {
  # $1 command name, $2 label
  if command -v "$1" >/dev/null 2>&1; then
    ok "$2 found"
    note "$2" 'ok' 'already installed'
    return
  fi
  if [ "$SKIP_CLI" = 1 ]; then
    note "$2" 'skipped' '--skip-cli; Senka will not offer it until it is installed'
    return
  fi
  echo "  .. installing $2"
  if [ "$1" = claude ]; then
    curl -fsSL https://claude.ai/install.sh | bash
  else
    npm install -g @openai/codex --no-audit --no-fund
  fi
  hash -r
  if command -v "$1" >/dev/null 2>&1; then
    ok "$2 installed"
    note "$2" 'ok' 'installed now'
  else
    warn "$2 did not install"
    note "$2" 'FAILED' 'install it by hand; Senka offers it once it is there'
  fi
}
install_cli claude 'Claude CLI'
install_cli codex 'Codex CLI (GPT)'

# --- 4. your notes: vault, TODO list, rules (extra) ---------------------------

step '4. Your notes (Obsidian vault, TODO list, rules)'

VAULT_DIR="$HOME/Documents/Obsidian/Vault"
VAULT_IS_NEW=1
[ -e "$VAULT_DIR" ] && VAULT_IS_NEW=0
SEED_OUT="$(node "$DIR/scripts/seed-knowledge.mjs" --home "$HOME")"
SEED_EXIT=$?
CREATED="$(printf '%s\n' "$SEED_OUT" | grep -c '^created ')"
KEPT="$(printf '%s\n' "$SEED_OUT" | grep -c '^kept ')"
FIRST_FAIL="$(printf '%s\n' "$SEED_OUT" | grep '^failed ' | head -1)"
printf '%s\n' "$SEED_OUT" | grep '^failed ' | while read -r l; do warn "$l"; done
if [ "$SEED_EXIT" -ne 0 ] || [ -n "$FIRST_FAIL" ] || [ $((CREATED + KEPT)) -eq 0 ]; then
  why="${FIRST_FAIL:-seed-knowledge.mjs ended with $SEED_EXIT}"
  note 'Notes' 'FAILED' "$CREATED created, $KEPT kept; $why"
else
  ok "notes ready ($CREATED created, $KEPT already there)"
  note 'Notes' 'ok' "$CREATED created, $KEPT already yours (never overwritten)"
fi

# --- the credential store, measured -------------------------------------------
# One seal-and-open through the login keychain. The Mac codec is proven by
# tests only against a stand-in for /usr/bin/security; this is the real one,
# so a keychain that refuses shows up HERE, not at the first typed key.
KS_OUT="$(cd "$DIR" && node --experimental-strip-types scripts/check-keystore.ts 2>&1 | tail -1)"
if [ "$KS_OUT" = ok ]; then
  ok 'credential store works (login keychain)'
  note 'Credential store' 'ok' 'login keychain, item "Senka"'
else
  warn "credential store: $KS_OUT"
  note 'Credential store' 'FAILED' "${KS_OUT:-no answer}; typed keys will not save until this is fixed"
fi

# Obsidian is only the viewer. Offered once, with the vault it came for.
if [ "$SKIP_OBSIDIAN" = 1 ]; then
  note 'Obsidian' 'skipped' '--skip-obsidian; the vault works without it'
elif [ -d /Applications/Obsidian.app ] || [ -d "$HOME/Applications/Obsidian.app" ]; then
  ok 'Obsidian found'
  note 'Obsidian' 'ok' 'already installed'
elif [ "$VAULT_IS_NEW" = 0 ]; then
  note 'Obsidian' 'skipped' 'not installed; offered only with a new vault (obsidian.md)'
elif command -v brew >/dev/null 2>&1; then
  echo '  .. installing Obsidian'
  brew install --cask obsidian
  if [ -d /Applications/Obsidian.app ]; then ok 'Obsidian installed'; note 'Obsidian' 'ok' 'installed now'
  else warn 'Obsidian did not install'; note 'Obsidian' 'FAILED' 'download it from obsidian.md; the vault works without it meanwhile'; fi
else
  note 'Obsidian' 'skipped' 'no Homebrew; download it from obsidian.md -- the vault works without it'
fi

# --- 5. the Senka window (extra) ----------------------------------------------

step '5. Senka window'

APP_DIR="$DIR/app"
ELECTRON_APP="$APP_DIR/node_modules/electron/dist/Electron.app"
ELECTRON_BIN="$ELECTRON_APP/Contents/MacOS/Electron"
APP_READY=0

# A small app in ~/Applications that starts Electron on the clone's app/
# folder: the window runs from the clone, so a `git pull` updates it with
# everything else. Made here, on this Mac, so it carries no download
# quarantine and Gatekeeper has nothing to ask about.
make_app_bundle() {
  rm -rf "$APP_BUNDLE.new" && mkdir -p "$APP_BUNDLE.new/Contents/MacOS" "$APP_BUNDLE.new/Contents/Resources" || return 1
  cat > "$APP_BUNDLE.new/Contents/MacOS/Senka" <<EOF
#!/bin/bash
unset ELECTRON_RUN_AS_NODE
exec "$ELECTRON_BIN" "$APP_DIR" "\$@"
EOF
  chmod +x "$APP_BUNDLE.new/Contents/MacOS/Senka" || return 1
  cat > "$APP_BUNDLE.new/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Senka</string>
  <key>CFBundleDisplayName</key><string>Senka</string>
  <key>CFBundleIdentifier</key><string>com.senka.window</string>
  <key>CFBundleExecutable</key><string>Senka</string>
  <key>CFBundleIconFile</key><string>Senka</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
  # The icon from the same logo the Windows icon is made from. A failed icon
  # costs the icon, not the window.
  local src="$DIR/web/senka.png" set
  set="$(mktemp -d)/Senka.iconset"
  if [ -f "$src" ] && mkdir -p "$set"; then
    for s in 16 32 128 256 512; do
      sips -z $s $s "$src" --out "$set/icon_${s}x${s}.png" >/dev/null 2>&1
      sips -z $((s * 2)) $((s * 2)) "$src" --out "$set/icon_${s}x${s}@2x.png" >/dev/null 2>&1
    done
    iconutil -c icns "$set" -o "$APP_BUNDLE.new/Contents/Resources/Senka.icns" >/dev/null 2>&1 || warn 'Senka icon not made (the app works without it)'
  fi
  mkdir -p "$HOME/Applications" && rm -rf "$APP_BUNDLE" && mv "$APP_BUNDLE.new" "$APP_BUNDLE"
}

if [ "$SKIP_APP" = 1 ]; then
  note 'Senka window' 'skipped' "--skip-app; use http://127.0.0.1:$PORT in a browser"
else
  echo '  .. installing Electron (about 250 MB, once)'
  if ! (cd "$APP_DIR" && npm install --no-audit --no-fund); then
    warn 'Senka window: npm install in app/ failed'
    note 'Senka window' 'FAILED' "npm install in $APP_DIR failed (Senka still works in a browser)"
  elif [ ! -x "$ELECTRON_BIN" ] || [ ! -f "$APP_DIR/node_modules/electron/path.txt" ]; then
    # On Windows, Electron's postinstall under Node 24.16 stopped after one
    # file and still exited 0 (install.ps1 Repair-ElectronBinary). Whether it
    # does so here is not known yet -- so it is CHECKED, never assumed.
    warn "Senka window: Electron is incomplete in $APP_DIR/node_modules/electron"
    note 'Senka window' 'FAILED' 'Electron did not unpack; run this again (Senka still works in a browser)'
  elif make_app_bundle; then
    APP_READY=1
    ok "Senka window installed: $APP_BUNDLE"
    note 'Senka window' 'ok' "$APP_BUNDLE (drag it to the Dock to keep it there)"
  else
    warn 'Senka window: could not make the app'
    note 'Senka window' 'FAILED' "could not write $APP_BUNDLE (Senka still works in a browser)"
  fi
fi

# --- 6. the VS Code panel (extra) ---------------------------------------------

step '6. VS Code panel'

CODE_BIN="$(command -v code 2>/dev/null)"
VSCODE_CLI='/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
[ -z "$CODE_BIN" ] && [ -x "$VSCODE_CLI" ] && CODE_BIN="$VSCODE_CLI"
if [ "$SKIP_EXTENSION" = 1 ]; then
  note 'VS Code panel' 'skipped' '--skip-extension'
elif [ -z "$CODE_BIN" ]; then
  note 'VS Code panel' 'skipped' 'VS Code not found; run this again after installing it'
else
  VSIX="$DIR/extension/senka.vsix"
  if (cd "$DIR/extension" && npm install --no-audit --no-fund && npm run compile && npm run package -- --out "$VSIX") \
    && "$CODE_BIN" --install-extension "$VSIX" --force; then
    ok 'VS Code panel installed (reload VS Code to see it)'
    note 'VS Code panel' 'ok' 'reload VS Code; the Senka icon is in the activity bar'
  else
    warn 'VS Code panel did not install'
    note 'VS Code panel' 'FAILED' 'building or installing the extension failed; see the lines above'
  fi
fi

# --- 7. start at sign-in (extra) ----------------------------------------------

step '7. Start at sign-in'

RUNNER="$DIR/scripts/run-local.sh"
xml_text() { printf '%s' "$1" | sed 's/\&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }
runner_xml="$(xml_text "$RUNNER")"
dir_xml="$(xml_text "$DIR")"
GUI="gui/$(id -u)"
if [ "$NO_AUTO_START" = 1 ]; then
  note 'Start at sign-in' 'skipped' '--no-auto-start; the Senka window starts it when opened'
elif [ -f "$AGENT_PLIST" ] && ! grep -Fq -- "<string>$runner_xml</string>" "$AGENT_PLIST"; then
  # Someone else's job under this name: replacing it would quietly change how
  # Senka starts on this Mac.
  warn "$AGENT_PLIST already exists and starts Senka another way; left as it is."
  note 'Start at sign-in' 'kept' "existing $AGENT_LABEL left untouched"
else
  mkdir -p "$HOME/Library/LaunchAgents"
  # No KeepAlive: run-local.sh is the supervisor (it restarts on exit 75 and
  # stops on anything else, exactly like the Windows task).
  cat > "$AGENT_PLIST.new" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$runner_xml</string>
    <string>--port</string>
    <string>$PORT</string>
  </array>
  <key>WorkingDirectory</key><string>$dir_xml</string>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$dir_xml/state/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$dir_xml/state/launchd.err.log</string>
</dict>
</plist>
EOF
  if [ -f "$AGENT_PLIST" ] && cmp -s "$AGENT_PLIST.new" "$AGENT_PLIST" && launchctl print "$GUI/$AGENT_LABEL" >/dev/null 2>&1; then
    # Already registered exactly like this and loaded: touch nothing. A
    # bootout here would STOP the running Senka -- and every update runs this
    # step -- cutting off whatever it was doing. Moving onto new code is step
    # 9's job, through /api/restart, which waits until nothing is running.
    rm -f "$AGENT_PLIST.new"
    ok 'Senka starts when you sign in (already set up)'
    note 'Start at sign-in' 'ok' "LaunchAgent $AGENT_LABEL (unchanged)"
  elif plutil -lint "$AGENT_PLIST.new" >/dev/null && mv "$AGENT_PLIST.new" "$AGENT_PLIST"; then
    # bootout first: bootstrap refuses a label that is already loaded. A
    # bootout of a job that was not loaded fails, and that is fine. Reached
    # only on a first install or when the job's definition CHANGED.
    launchctl bootout "$GUI/$AGENT_LABEL" >/dev/null 2>&1
    if launchctl bootstrap "$GUI" "$AGENT_PLIST"; then
      ok 'Senka starts when you sign in'
      note 'Start at sign-in' 'ok' "LaunchAgent $AGENT_LABEL"
    else
      warn 'launchctl did not load the sign-in job'
      note 'Start at sign-in' 'FAILED' "launchctl bootstrap $GUI $AGENT_PLIST failed"
    fi
  else
    rm -f "$AGENT_PLIST.new"
    warn 'could not write the sign-in job'
    note 'Start at sign-in' 'FAILED' "could not write $AGENT_PLIST"
  fi
  # RunAtLoad starts it on bootstrap; an agent that was already loaded and
  # running is left as it is (step 9 moves it onto new code).
  port_open || launchctl kickstart "$GUI/$AGENT_LABEL" >/dev/null 2>&1
fi

# --- 8. open it ---------------------------------------------------------------

if [ "$NO_LAUNCH" = 0 ]; then
  if [ "$APP_READY" = 1 ]; then
    # The window waits for the daemon itself, and starts it if nothing listens.
    open "$APP_BUNDLE"
  else
    if ! port_open; then
      nohup /bin/bash "$RUNNER" --port "$PORT" >/dev/null 2>&1 &
    fi
    for _ in $(seq 1 50); do port_open && break; sleep 0.5; done
    open "http://127.0.0.1:$PORT"
  fi
fi

# A started job only means something was launched. Whether Senka answers is its
# own line, so "ok" above never stands in for it.
if [ "$NO_AUTO_START" = 0 ] || { [ "$NO_LAUNCH" = 0 ] && [ "$APP_READY" = 0 ]; }; then
  for _ in $(seq 1 60); do port_open && break; sleep 0.5; done
  if port_open; then note 'Senka running' 'ok' "answering on port $PORT"
  else note 'Senka running' 'FAILED' "nothing on port $PORT after 30 s; see $DIR/state/run-local.log"; fi
else
  note 'Senka running' 'skipped' 'not started by this run; the Senka window starts it'
fi

# --- 9. onto the new code -----------------------------------------------------

# A Senka that was already running keeps the code it loaded. Ask it which
# commit it loaded and from where, and restart it (it waits until nothing is
# running) when it is THIS copy on an older commit. Same rule as install.ps1.
senka_call() {
  # $1 method, $2 path. Prints "<status> <body>"; empty when nothing answered.
  # -k for https on loopback only, where a Tailscale certificate never names
  # 127.0.0.1.
  local base out
  for base in "http://127.0.0.1:$PORT" "https://127.0.0.1:$PORT"; do
    out="$(curl -sk -m 15 -X "$1" -w '\n%{http_code}' "$base$2" 2>/dev/null)" || continue
    printf '%s %s' "$(printf '%s' "$out" | tail -n 1)" "$(printf '%s' "$out" | sed '$d')"
    return 0
  done
  return 1
}
repo_top() { git -C "$1" rev-parse --show-toplevel 2>/dev/null; }

if ! port_open; then
  note 'New code in use' 'skipped' 'Senka is not running; it loads the new code when it starts'
else
  DISK="$(git -C "$DIR" rev-parse HEAD)"
  V="$(senka_call GET /api/version)"
  STATUS="${V%% *}"
  BODY="${V#* }"
  RESTART=0
  if [ -z "$V" ]; then
    note 'New code in use' 'FAILED' "something holds port $PORT but did not answer as Senka; restart Senka by hand"
  elif [ "$STATUS" != 200 ]; then
    note 'New code in use' 'FAILED' "Senka answered /api/version with $STATUS; restart it by hand"
  else
    # One parse; a body that is not the expected JSON exits 1, so "could not
    # read" never passes for "runs from somewhere else".
    PARSED="$(printf '%s' "$BODY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);if(typeof j.dir!=="string")process.exit(1);process.stdout.write(j.dir+"\n"+String(j.running?.full??""))}catch{process.exit(1)}})')"
    PARSE_OK=$?
    RUN_DIR="$(printf '%s\n' "$PARSED" | sed -n 1p)"
    RUN_SHA="$(printf '%s\n' "$PARSED" | sed -n 2p)"
    if [ "$PARSE_OK" -ne 0 ]; then
      note 'New code in use' 'FAILED' "could not read Senka's /api/version answer; restart it by hand"
    elif [ "$(repo_top "$RUN_DIR")" != "$(repo_top "$DIR")" ]; then
      note 'New code in use' 'skipped' "the Senka on port $PORT runs from $RUN_DIR, not from this copy; left alone"
    elif [ "$RUN_SHA" = "$DISK" ]; then
      note 'New code in use' 'ok' "Senka already runs ${DISK:0:7}"
    else
      RESTART=1
    fi
  fi
  if [ "$RESTART" = 1 ]; then
    R="$(senka_call POST /api/restart)"
    RS="${R%% *}"
    if [ "$RS" = 200 ] || [ "$RS" = 202 ]; then
      case "$R" in *'"deferred":true'*|*'"deferred": true'*) WHEN='as soon as nothing is running' ;; *) WHEN='now' ;; esac
      note 'New code in use' 'ok' "Senka restarts onto ${DISK:0:7} $WHEN"
    else
      note 'New code in use' 'FAILED' "Senka did not accept the restart (${R:-no answer}); restart it by hand"
    fi
  fi
fi

# --- summary ------------------------------------------------------------------

echo
echo "${CYAN}Summary${OFF}"
printf '%s' "$SUMMARY" | while IFS=$'\t' read -r s st d; do
  case "$st" in ok) c="$GREEN" ;; FAILED) c="$RED" ;; *) c="$GREY" ;; esac
  printf '%s  %-18s %-8s %s%s\n' "$c" "$s" "$st" "$d" "$OFF"
done

echo
echo "${CYAN}Left for you, once:${OFF}"
echo '  1. Sign in to your subscriptions, in a NEW Terminal window:  claude   then   codex login'
echo '  2. In Senka, Settings -> Accounts: any API keys you have (Kimi, DeepSeek, ...)'
echo '  3. In Senka, Settings -> Team: Create account, then Join with the code you were sent'
echo "  4. In Obsidian: Open folder as vault -> $VAULT_DIR"
echo "     Your rules: $HOME/.claude/CLAUDE.md -- a starting set, yours to change"
echo
echo "  Senka:  ~/Applications/Senka.app, or http://127.0.0.1:$PORT"
echo '  Update: Senka offers it in Settings when GitHub has a newer version; or run Senka-Setup.command again'
echo
# Extras that failed are in the summary above; like install.ps1, they do not
# fail the run -- only a REQUIRED step does (exit 1 at that step).
exit 0
