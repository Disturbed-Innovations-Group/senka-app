/**
 * scripts/hub-update.sh, the one way a hub image goes live (daily CLI update
 * and ship-it deploy), run for real by bash against fake docker, curl and
 * flock that keep containers and images as folders. What it must never do:
 * leave no serving hub, overwrite the only good one, or retry a failed
 * release every day.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBash } from './shell.ts';

const bash = findBash();
const skip = bash === null ? 'no bash on this computer' : false;
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'hub-update.sh');
const REG = 'https://registry.test';
const OLD = 'senka-hub:abc1234-claude2.1.288-codex0.153.4';
const NEW = 'senka-hub:abc1234-claude2.1.322-codex0.167.2';
const fwd = (p: string) => p.replace(/\\/g, '/');

/** A bash script as a template: %{ stands for bash's own ${, which a JS template would take. */
const sh = (parts: TemplateStringsArray) => parts.raw.join('').replaceAll('%{', '$' + '{');

const DOCKER = sh`#!/usr/bin/env bash
F="$FAKE"; echo "$*" >>"$F/docker.log"
c() { echo "$F/c/$1"; }
img() { local t="$1"; echo "$F/i/%{t//[:\/]/_}"; }
cli() { # cli <image dir> <program> args...
  local d="$1" p="$2"; shift 2
  [ "$p" = test ] && { [ -f "$F/signed-in" ]; return; }
  local v; v="$(cat "$d/$p")"
  case "$p:$1" in
    claude:--version) [ -f "$F/bad-version-$v" ] && v=0.0.1; echo "$v (Claude Code)";;
    codex:--version) echo "codex-cli $v";;
    claude:--help) echo "--output-format --input-format --verbose --model --mcp-config --strict-mcp-config --tools --system-prompt-file --json-schema --setting-sources --no-session-persistence --include-partial-messages --disable-slash-commands --effort";;
    codex:exec) if [ "$2" = --help ]; then echo "--json --skip-git-repo-check --output-schema --ephemeral --model"; else echo '{"type":"turn.completed"}'; fi;;
    claude:-p) if [ -f "$F/smoke-fail-$v" ]; then echo '{"type":"result","is_error":true}'; else echo '{"type":"result","is_error":false}'; fi;;
  esac
}
cmd="$1"; shift
case "$cmd" in
  container)
    if [ "$1" = ls ]; then
      if [ -d "$(c senka-hub)" ]; then echo senka-hub; fi
      exit 0
    fi
    shift; fmt=""; [ "$1" = -f ] && { fmt="$2"; shift 2; }
    d="$(c "$1")"; [ -d "$d" ] || exit 1
    case "$fmt" in
      *Config.Image*) cat "$d/image";;
      *State.Status*) if [ -f "$d/running" ]; then echo running; else echo exited; fi;;
      *senka.claude*) cat "$(img "$(cat "$d/image")")/claude";;
      *senka.codex*) cat "$(img "$(cat "$d/image")")/codex";;
      *) echo '[{}]';;
    esac;;
  build)
    tag=""; cv=""; xv=""
    while [ $# -gt 0 ]; do
      case "$1" in -t) tag="$2"; shift;; --build-arg) case "$2" in CLAUDE_CODE_VERSION=*) cv="%{2#*=}";; CODEX_VERSION=*) xv="%{2#*=}";; esac; shift;; esac
      shift
    done
    [ -f "$F/fail-build" ] && exit 1
    d="$(img "$tag")"; mkdir -p "$d"; echo "$cv" >"$d/claude"; echo "$xv" >"$d/codex";;
  run)
    if [ "$1" = --rm ]; then d="$(img "$4")"; p="$3"; shift 4; cli "$d" "$p" "$@"; exit; fi
    name=""; key=""; last=""
    while [ $# -gt 0 ]; do
      case "$1" in --name) name="$2"; shift;; -e) case "$2" in SENKA_HUB_KEY=*) key="%{2#*=}";; esac; shift;; --network|--env-file|--restart|--cpu-shares|--cpus|--memory|-p|-v) shift;; -d) ;; *) last="$1";; esac
      shift
    done
    [ -f "$F/fail-start" ] && exit 125
    d="$(c "$name")"; [ -d "$d" ] && exit 125
    mkdir -p "$d"; echo "$last" >"$d/image"; echo "$key" >"$d/key"; touch "$d/running";;
  exec)
    if [ "$1" = -i ]; then
      [ -f "$(c "$2")/running" ] || exit 1
      shift 2; "$@"; exit
    fi
    if [ "$2" = node ]; then
      [ -f "$(c "$1")/running" ] || exit 1
      FAKE_WORKER="$1" curl -fsS http://127.0.0.1:7791/health
      exit
    fi
    [ "$1" = -w ] && shift 2
    d="$(c "$1")"; [ -f "$d/running" ] || exit 1
    shift; cli "$(img "$(cat "$d/image")")" "$@";;
  stop) [ "$1" = -t ] && shift 2; rm -f "$(c "$1")/running";;
  start) [ -d "$(c "$1")" ] && touch "$(c "$1")/running";;
  rename) [ -d "$(c "$1")" ] && [ ! -d "$(c "$2")" ] && mv "$(c "$1")" "$(c "$2")";;
  rm) [ "$1" = -f ] && shift; rm -rf "$(c "$1")";;
  rmi) rm -rf "$(img "$1")";;
  update|logs) ;;
  *) exit 2;;
esac
`;

const CURL = sh`#!/usr/bin/env bash
url="%{@: -1}"
case "$url" in
  */health)
    d="$FAKE/c/%{FAKE_WORKER:-senka-hub}"; [ -f "$d/running" ] || exit 7
    v="$(cat "$FAKE/i/$(tr ':/' '__' <"$d/image")/claude")"; [ -f "$FAKE/sick-$v" ] && exit 7
    if [ -f "$FAKE/health-override" ]; then cat "$FAKE/health-override"; exit; fi
    n=0
    if [ -f "$d/busy" ]; then n=1; fi
    echo "{\"ok\":true,\"service\":\"senka-hub\",\"key\":\"$(cat "$d/key")\",\"running\":$n,\"pending\":$n}";;
  */latest) p="%{url%/latest}"; cat "$FAKE/reg-%{p##*/}" || exit 22;;
esac
`;

const FLOCK = sh`#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in -n) shift;; -w|-E) shift 2;; *) break;; esac; done
lock="$1"; shift
mkdir "$lock.d" 2>/dev/null || exit 75
"$@"; code=$?; rmdir "$lock.d"; exit $code
`;

interface Hub {
  readonly root: string;
  readonly fake: string;
  /** Runs the script; returns its exit code and what it printed. */
  run(...args: string[]): { code: number; out: string };
  image(name: string): string | null;
  running(name: string): boolean;
  builds(): number;
  log(): string;
  /** The login and data volumes, file by file: an update or a rollback must never change them. */
  volumes(): string;
}

const VOLUMES = [['home', '.claude', '.credentials.json'], ['home', '.codex', 'auth.json'], ['data', 'hub.json']] as const;

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function setup(): Hub {
  const tmp = mkdtempSync(join(tmpdir(), 'senka-hub-update-'));
  made.push(tmp);
  const bin = join(tmp, 'bin');
  const fake = join(tmp, 'fake');
  const root = join(tmp, 'root');
  mkdirSync(bin);
  for (const [n, body] of [['docker', DOCKER], ['curl', CURL], ['flock', FLOCK]] as const) writeFileSync(join(bin, n), body, { mode: 0o755 });
  const imgDir = (t: string) => join(fake, 'i', t.replace(/[:/]/g, '_'));
  for (const [t, c, x] of [[OLD, '2.1.288', '0.153.4']] as const) {
    mkdirSync(imgDir(t), { recursive: true });
    writeFileSync(join(imgDir(t), 'claude'), `${c}\n`);
    writeFileSync(join(imgDir(t), 'codex'), `${x}\n`);
  }
  const live = join(fake, 'c', 'senka-hub');
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, 'image'), `${OLD}\n`);
  writeFileSync(join(live, 'key'), 'key1\n');
  writeFileSync(join(live, 'running'), '');
  writeFileSync(join(fake, 'signed-in'), '');
  for (const [pkg, v] of [['@anthropic-ai/claude-code', '2.1.322'], ['@openai/codex', '0.167.2']] as const) {
    const name = pkg.split('/')[1]!;
    writeFileSync(join(fake, `reg-${name}`), `{"version":"${v}","dist":{"tarball":"${REG}/${pkg}/-/${name}-${v}.tgz"}}`);
  }
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'Dockerfile.hub'), 'ARG CLAUDE_CODE_VERSION=2.1.288\nARG CODEX_VERSION=0.153.4\n');
  writeFileSync(join(root, 'src', '.hub-rev'), 'abc1234 key1\n');
  for (const p of VOLUMES) {
    mkdirSync(join(root, ...p.slice(0, -1)), { recursive: true });
    writeFileSync(join(root, ...p), `canary ${p.join('/')}\n`);
  }
  const c = (name: string) => join(fake, 'c', name);
  return {
    root,
    fake,
    run: (...args) => {
      // PATH is set INSIDE bash: Git for Windows' bash.exe puts its own bin
      // folders (with a real curl) before whatever PATH it was given.
      const r = spawnSync(bash!, ['-c', 'export PATH="$(cygpath -u "$FAKEBIN" 2>/dev/null || echo "$FAKEBIN"):$PATH"; exec bash "$0" "$@"', fwd(SCRIPT), ...args], {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, FAKEBIN: fwd(bin), FAKE: fwd(fake), HUB_ROOT: fwd(root), HUB_REGISTRY: REG, HUB_UP_S: '2', HUB_WAIT_S: '0' },
      });
      return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    },
    image: (name) => (existsSync(join(c(name), 'image')) ? readFileSync(join(c(name), 'image'), 'utf8').trim() : null),
    running: (name) => existsSync(join(c(name), 'running')),
    builds: () => (existsSync(join(fake, 'docker.log')) ? readFileSync(join(fake, 'docker.log'), 'utf8').split('\n').filter((l) => l.startsWith('build ')).length : 0),
    log: () => (existsSync(join(root, 'update.log')) ? readFileSync(join(root, 'update.log'), 'utf8') : ''),
    volumes: () => VOLUMES.map((p) => readFileSync(join(root, ...p), 'utf8')).join(''),
  };
}

const UNTOUCHED = VOLUMES.map((p) => `canary ${p.join('/')}\n`).join('');

test('no candidate: a registry that cannot be read, or names a tarball elsewhere, changes nothing', { skip }, () => {
  const h = setup();
  rmSync(join(h.fake, 'reg-claude-code'));
  const r = h.run('daily');
  assert.equal(r.code, 1, r.out);
  assert.match(h.log(), /could not read @anthropic-ai\/claude-code/);

  const g = setup();
  writeFileSync(join(g.fake, 'reg-claude-code'), '{"version":"2.1.322","dist":{"tarball":"https://evil.test/claude-code-2.1.322.tgz"}}');
  const s = g.run('daily');
  assert.equal(s.code, 1, s.out);
  assert.match(g.log(), /names a tarball elsewhere -- ignored/);
  for (const x of [h, g]) {
    assert.equal(x.builds(), 0, 'nothing built');
    assert.equal(x.image('senka-hub'), OLD);
    assert.ok(x.running('senka-hub'), 'the live hub never stopped');
    assert.equal(x.volumes(), UNTOUCHED);
  }
});

test('unknown health keeps the existing hub running', { skip }, () => {
  for (const health of ['', 'not-json', '{"ok":true,"service":"senka-hub","running":"0"}']) {
    const h = setup();
    writeFileSync(join(h.fake, 'health-override'), health);
    const r = h.run('daily');
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /hub not confirmed idle/);
    assert.equal(h.image('senka-hub'), OLD);
    assert.ok(h.running('senka-hub'));
  }
});

test('a build that fails (the npm install) leaves the live hub serving and is not retried', { skip }, () => {
  const h = setup();
  writeFileSync(join(h.fake, 'fail-build'), '');
  const r = h.run('daily');
  assert.equal(r.code, 1, r.out);
  assert.match(h.log(), /candidate refused: the build failed/);
  assert.equal(h.image('senka-hub'), OLD);
  assert.ok(h.running('senka-hub'));
  assert.equal(h.image('senka-hub-prev'), null);
  assert.equal(h.volumes(), UNTOUCHED);
  assert.match(h.run('daily').out, /it failed before/);
});

test('the timer runs once a day and catches up a missed run; the service runs the daily update', { skip }, () => {
  const dir = join(import.meta.dirname, '..', 'scripts');
  const timer = readFileSync(join(dir, 'hub-update.timer'), 'utf8');
  assert.match(timer, /^OnCalendar=\*-\*-\* \d\d:\d\d:\d\d$/m, 'one time of day, every day');
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  const service = readFileSync(join(dir, 'hub-update.service'), 'utf8');
  assert.match(service, /^Type=oneshot$/m, 'systemd never starts a oneshot unit twice at once');
  assert.match(service, /^ExecStart=\/srv\/senka-hub\/hub-update\.sh daily$/m);
  assert.match(readFileSync(join(dir, 'hub-deploy.sh'), 'utf8'), /systemctl enable --now hub-update\.timer/, 'ship it installs and enables it');
});

test('a newer release is built beside the live hub, proven with a real turn, and promoted; the old one is kept; a second run does nothing', { skip }, () => {
  const h = setup();
  const r = h.run('daily');
  assert.equal(r.code, 0, r.out);
  assert.equal(h.image('senka-hub'), NEW);
  assert.ok(h.running('senka-hub'));
  assert.equal(h.image('senka-hub-prev'), OLD, 'the hub that served is kept, stopped');
  assert.equal(h.running('senka-hub-prev'), false);
  assert.match(h.log(), /claude 2\.1\.322 answered a real turn/);
  assert.match(h.log(), /now serving senka-hub:abc1234-claude2\.1\.322-codex0\.167\.2/);
  assert.equal(existsSync(join(h.root, 'swap-pending')), false);
  assert.equal(h.volumes(), UNTOUCHED);

  const again = h.run('daily');
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /up to date: claude 2\.1\.322, codex 0\.167\.2/);
  assert.equal(h.builds(), 1, 'nothing built twice');
});

test('a candidate that is not what was asked for is refused before the live hub is touched, and not retried', { skip }, () => {
  const h = setup();
  writeFileSync(join(h.fake, 'bad-version-2.1.322'), '');
  const r = h.run('daily');
  assert.equal(r.code, 1, r.out);
  assert.match(h.log(), /candidate refused: claude --version says '0\.0\.1 \(Claude Code\)', not 2\.1\.322/);
  assert.equal(h.image('senka-hub'), OLD);
  assert.ok(h.running('senka-hub'), 'the live hub never stopped');
  assert.equal(h.image('senka-hub-prev'), null);
  assert.equal(existsSync(join(h.fake, 'i', NEW.replace(/[:/]/g, '_'))), false, 'the refused image is removed');

  const again = h.run('daily');
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /skipping claude@2\.1\.322 codex@0\.167\.2: it failed before/);
  assert.equal(h.builds(), 1, 'no daily retry loop');
});

for (const fault of ['sick', 'smoke-fail'] as const) {
  test(`a candidate that fails after the swap (${fault}) is rolled back to the hub that served`, { skip }, () => {
    const h = setup();
    writeFileSync(join(h.fake, `${fault}-2.1.322`), '');
    const r = h.run('daily');
    assert.equal(r.code, 1, r.out);
    assert.match(h.log(), fault === 'sick' ? /did not answer \/health with key key1/ : /claude 2\.1\.322 failed a real turn/);
    assert.match(h.log(), /rolled back: senka-hub:abc1234-claude2\.1\.288-codex0\.153\.4 is serving again/);
    assert.equal(h.image('senka-hub'), OLD);
    assert.ok(h.running('senka-hub'));
    assert.equal(h.image('senka-hub-prev'), null, 'one hub, no leftover');
    assert.equal(h.volumes(), UNTOUCHED, 'the login and data survive the rollback');
    assert.equal(existsSync(join(h.root, 'swap-pending')), false);
    assert.match(readFileSync(join(h.root, 'update-failed'), 'utf8'), /^claude@2\.1\.322 codex@0\.167\.2$/m);
  });
}

test('a run cut off after the swap is undone by the next run, which then finishes the update cleanly', { skip }, () => {
  const h = setup();
  // What a kill between the swap and the proof leaves: the unproven candidate
  // live, the old hub kept stopped, the marker.
  const c = (n: string) => join(h.fake, 'c', n);
  const imgDir = join(h.fake, 'i', NEW.replace(/[:/]/g, '_'));
  mkdirSync(imgDir, { recursive: true });
  writeFileSync(join(imgDir, 'claude'), '2.1.322\n');
  writeFileSync(join(imgDir, 'codex'), '0.167.2\n');
  renameSync(c('senka-hub'), c('senka-hub-prev'));
  rmSync(join(c('senka-hub-prev'), 'running'));
  mkdirSync(c('senka-hub'));
  writeFileSync(join(c('senka-hub'), 'image'), `${NEW}\n`);
  writeFileSync(join(c('senka-hub'), 'key'), 'key1\n');
  writeFileSync(join(c('senka-hub'), 'running'), '');
  writeFileSync(join(h.root, 'swap-pending'), `${NEW}\n`);

  const r = h.run('daily');
  assert.equal(r.code, 0, r.out);
  assert.match(h.log(), /was cut off before it was proven/);
  assert.match(h.log(), /claude 2\.1\.322 answered a real turn/, 'proven this time, not trusted');
  assert.equal(h.image('senka-hub'), NEW);
  assert.equal(h.image('senka-hub-prev'), OLD, 'the last good one, once');
  assert.equal(existsSync(join(h.root, 'swap-pending')), false);
});

test('a second instance does nothing while one holds the lock', { skip }, () => {
  const h = setup();
  mkdirSync(join(h.root, 'update.lock.d'));
  const r = h.run('daily');
  assert.equal(r.code, 75, r.out);
  assert.match(r.out, /holds the lock/);
  assert.equal(existsSync(join(h.fake, 'docker.log')), false, 'not one docker call');
});

test('a deploy keeps the CLIs a daily update moved, and leaves its source for the next daily run', { skip }, () => {
  const h = setup();
  assert.equal(h.run('daily').code, 0);
  const next = join(h.root, '..', 'next');
  mkdirSync(next);
  writeFileSync(join(next, 'Dockerfile.hub'), 'ARG CLAUDE_CODE_VERSION=2.1.288\nARG CODEX_VERSION=0.153.4\n');
  const r = h.run('deploy', fwd(next), 'def5678', 'key2');
  assert.equal(r.code, 0, r.out);
  assert.equal(h.image('senka-hub'), 'senka-hub:def5678-claude2.1.322-codex0.167.2', 'not back down to the Dockerfile floor');
  assert.equal(readFileSync(join(h.root, 'src', '.hub-rev'), 'utf8').trim(), 'def5678 key2');
  assert.equal(h.run('daily').code, 0);
  assert.equal(h.image('senka-hub'), 'senka-hub:def5678-claude2.1.322-codex0.167.2');
});

test('the rejected standby never sees a public start and leaves the same key serving', { skip }, () => {
  const h = setup();
  assert.equal(h.run('daily').code, 0);
  const candidate = join(h.root, '..', 'refused');
  mkdirSync(candidate);
  writeFileSync(join(candidate, 'Dockerfile.hub'), 'ARG CLAUDE_CODE_VERSION=2.1.323\nARG CODEX_VERSION=0.167.2\n');
  writeFileSync(join(h.fake, 'sick-2.1.323'), '');
  const r = h.run('deploy', fwd(candidate), 'def5678', 'key2');
  assert.equal(r.code, 1, r.out);
  assert.equal(readFileSync(join(h.root, 'route', 'active'), 'utf8').trim(), '0');
  assert.equal(h.image('senka-hub'), NEW);
  assert.ok(h.running('senka-hub'));
  assert.equal(h.image('senka-hub-next'), null);
  assert.equal(existsSync(join(h.root, 'handoff')), false);
  assert.equal(h.volumes(), UNTOUCHED);
});

test('a busy worker drains after the key switches, without stopping the deployment caller', { skip }, () => {
  const h = setup();
  assert.equal(h.run('daily').code, 0);
  assert.ok(h.running('senka-hub-gate'));
  const live = join(h.fake, 'c', 'senka-hub');
  writeFileSync(join(live, 'busy'), 'waiting for key2');
  const next = join(h.root, '..', 'under-load');
  mkdirSync(next);
  writeFileSync(join(next, 'Dockerfile.hub'), 'ARG CLAUDE_CODE_VERSION=2.1.322\nARG CODEX_VERSION=0.167.2\n');
  const r = h.run('deploy', fwd(next), 'def5678', 'key2');
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(h.root, 'route', 'active'), 'utf8').trim(), '1');
  assert.equal(readFileSync(join(live, 'key'), 'utf8').trim(), 'key2');
  assert.equal(h.running('senka-hub-prev'), true);
  assert.ok(existsSync(join(h.root, 'route', 'retire-0')));
  assert.equal(existsSync(join(h.root, 'handoff')), false);
  assert.equal(h.volumes(), UNTOUCHED);
});

test('a deploy reads CRLF Dockerfile versions without treating carriage returns as part of semver', { skip }, () => {
  const h = setup();
  const next = join(h.root, '..', 'next-crlf');
  mkdirSync(next);
  writeFileSync(join(next, 'Dockerfile.hub'), 'ARG CLAUDE_CODE_VERSION=2.1.322\r\nARG CODEX_VERSION=0.167.2\r\n');
  // Git Bash normalizes CRLF while Linux preserves it, so make the parser receive
  // the exact bytes observed on the hub server.
  writeFileSync(join(h.root, '..', 'bin', 'sed'), `#!/usr/bin/env bash
case "$*" in
  *CLAUDE_CODE_VERSION*) printf '2.1.322\\r\\n';;
  *CODEX_VERSION*) printf '0.167.2\\r\\n';;
esac
`, { mode: 0o755 });
  const r = h.run('deploy', fwd(next), 'def5678', 'key2');
  assert.equal(r.code, 0, r.out);
  assert.equal(h.image('senka-hub'), 'senka-hub:def5678-claude2.1.322-codex0.167.2');
});
