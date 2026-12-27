/**
 * Every case here is a real escape measured on this machine, or a rule the
 * existing system enforces for one vendor only. A test that cannot fail proves
 * nothing, so each asserts the DECISION, not that the call returned.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copilotUnscopedTool, decide, fingerprint, type PolicyContext } from './policy.ts';

const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };
const scoped: PolicyContext = { workDir: 'C:\\work\\repo', scope: ['src/feature'] };

const sh = (command: string) => ({ tool: 'bash', input: { command } });
const write = (path: string) => ({ tool: 'write', input: { path, content: 'x' } });
const read = (path: string) => ({ tool: 'read', input: { path } });

test('the three measured git-hook escapes are denied', () => {
  // Measured 2026-09-17, git 2.54, disposable repo: all three SUCCEEDED against
  // a reference-transaction hook installed via core.hooksPath.
  for (const cmd of [
    'git -c "core.hooksPath=C:\\empty" update-ref refs/heads/development abc123',
    'git commit --no-verify -m x',
    'git config --unset core.hooksPath',
  ]) {
    assert.equal(decide(sh(cmd), ctx).kind, 'deny', cmd);
  }
});

test('update-ref is denied -- the existing text guard never inspects it', () => {
  // deny-unqueued-merge.ps1:285 matches only merge|pull|rebase.
  assert.equal(decide(sh('git update-ref refs/heads/main deadbeef'), ctx).kind, 'deny');
});

test('broad staging is denied in every spelling', () => {
  for (const cmd of ['git add -A', 'git add .', 'git add -u', 'git commit -am x', 'git commit --all -m x']) {
    assert.equal(decide(sh(cmd), ctx).kind, 'deny', cmd);
  }
});

test('naming files explicitly is allowed', () => {
  assert.equal(decide(sh('git add src/a.ts src/b.ts'), ctx).kind, 'allow');
});

test('raw merge is denied, but resolving one is not', () => {
  assert.equal(decide(sh('git merge feat/x'), ctx).kind, 'deny');
  assert.equal(decide(sh('git merge --abort'), ctx).kind, 'allow');
  assert.equal(decide(sh('git merge --continue'), ctx).kind, 'allow');
  assert.equal(decide(sh('git merge-base --is-ancestor a b'), ctx).kind, 'allow');
});

test('merge is refused only as git\'s subcommand, never as a word in a file name or message (2026-12-04)', () => {
  for (const cmd of [
    'git merge feat/x',
    'git  merge feat/x',
    'git -C ../repo merge feat/x',
    'git -C "C:\\a b\\repo" merge feat/x',
    'git -c user.name=x merge feat/x',
    'git --no-pager pull origin development',
    'git status && git merge feat/x',
    'git log -1; git rebase main',
    'echo x | git pull',
    'git.exe merge feat/x',
    'git --work-tree ../repo merge feat/x',
    'git --namespace ns pull',
    'git --git-dir ../r/.g rebase main',
    'git --super-prefix p/ merge feat/x',
    'git --config-env user.name=X merge feat/x',
    'git --attr-source HEAD merge feat/x',
    'git "merge" feat/x',
    "git 'merge' feat/x",
  ]) {
    assert.equal(decide(sh(cmd), ctx).kind, 'deny', cmd);
  }
  for (const cmd of [
    'git add merge-notes.md',
    'git add src/session-merge.ts src/session-merge.test.ts',
    'cat merge.ts',
    'git commit -m "merge fix"',
    'git log --merges --oneline -5',
    'git merge-tree --write-tree a b',
    'git --no-pager add merge',
  ]) {
    assert.equal(decide(sh(cmd), ctx).kind, 'allow', cmd);
  }
});

test('the merge refusal says submit_merge is for development only, never production', () => {
  // 2026-10-28: refused on a promotion to main, a model sent its main-built ship branch to submit_merge.
  const d = decide(sh('git merge ship/x'), ctx);
  assert.equal(d.kind, 'deny');
  assert.match('reason' in d ? String(d.reason) : '', /integration branch \(development\) only[\s\S]*Ship it; do not send it to submit_merge/);
});

test('a database delete ASKS and carries a fingerprint; files and git are the owner\'s to change (2026-11-23)', () => {
  // Owner's decision 2026-11-23: only secrets are fenced; the SQL question stays.
  const d = decide(sh('psql -c "DELETE FROM assets"'), ctx);
  assert.equal(d.kind, 'ask');
  if (d.kind === 'ask') assert.ok(d.fingerprint.length > 0, 'approval must bind to the exact call');
  for (const cmd of ['git reset --hard HEAD~1', 'git clean -fd', 'git checkout .', 'git stash', 'rm -rf build']) {
    assert.equal(decide(sh(cmd), ctx).kind, 'allow', cmd);
  }
});

test('a destructive WORD in a search pattern is not a destructive statement (2026-10-16)', () => {
  // Both asked the owner on 2026-10-16, for reads.
  for (const cmd of [
    "git show main:a.sql main:b.sql | grep -niE 'drop|truncate|delete|update '",
    'grep -n "truncat\\|IRREVERSIBLE\\|delete from" src/policy.test.ts | head -20',
    'git log --oneline --grep=truncate',
    "node -e \"const re = /\\btruncate\\b/i\"",
    // 2026-10-23: SQL words with no database client in the command are text, even with a target.
    'grep -ln "truncat\\|delete from\\|drop table" src/*.test.ts',
    "git grep -n -E 'delete from public.example|status' -- cloud/supabase/migrations",
    'echo "--- truncate asks in full"; sed -n 1,5p x.sql',
  ]) {
    assert.equal(decide(sh(cmd), ctx).kind, 'allow', cmd);
  }
});

test('a real TRUNCATE / DELETE FROM still asks, quoted or not, and names what matched', () => {
  // Quotes are not what tells them apart: psql -c "..." is quoted and runs.
  for (const [cmd, hit] of [
    ['psql "$DB" -c "TRUNCATE users"', 'TRUNCATE u'],
    ['psql -c "truncate table public.assets cascade"', 'truncate table p'],
    ['psql -c \'TRUNCATE ONLY "jobs"\'', 'TRUNCATE ONLY "j'],
    ['echo "DELETE FROM assets" | psql "$DB"', 'DELETE FROM a'],
    ['psql -c "delete from public.credit_ledger where id = 1"', 'delete from p'],
    ['npx supabase db query "DROP TABLE x"', 'DROP TABLE'],
  ] as const) {
    const d = decide(sh(cmd), ctx);
    assert.equal(d.kind, 'ask', cmd);
    if (d.kind === 'ask') assert.ok(d.reason.includes(`-- matched \`${hit}`), `${cmd}: ${d.reason}`);
  }
  // Emptying a file is a file change, not a database statement.
  assert.equal(decide(sh('truncate -s 0 state/daemon.log'), ctx).kind, 'allow');
});

test('grep for the words "rm -rf" is a search, not a delete (2026-11-21)', () => {
  assert.equal(decide(sh('cd /w && grep -rn "rm -rf" src/*.ts -l | head'), ctx).kind, 'allow');
  assert.equal(decide(sh('grep -n x f; rm -rf build'), ctx).kind, 'allow');
});

test('rm -rf is not asked about any more, in any folder (2026-11-23)', () => {
  for (const cmd of ['rm -rf /tmp/x build', 'rm -rf $R', 'cd /tmp && rm -rf stv', 'rm -rf /tmp/x; rm -rf src', 'find /tmp -name x -exec rm -rf {} +']) {
    assert.equal(decide(sh(cmd), ctx).kind, 'allow', cmd);
  }
  assert.equal(decide({ tool: 'powershell', input: { command: 'rm -r /tmp/x' } }, ctx).kind, 'allow');
  // A secret store stays shut, deleted or read.
  assert.equal(decide(sh('rm -rf ~/.claude/secrets/'), ctx).kind, 'deny');
});

test('reading a stash or applying one is not destruction', () => {
  assert.equal(decide(sh('git stash list'), ctx).kind, 'allow');
  assert.equal(decide(sh('git stash pop'), ctx).kind, 'allow');
});

test('a search for a keyboard event is not a secret read; a key file beside it still is', () => {
  const search = `grep -n 'key === "Tab"\\|e.key ===\\|event.key ===' src/components/canvas/CanvasFlowBoard.tsx | head -20; echo "--- keys"`;
  assert.equal(decide(sh(search), ctx).kind, 'allow');
  for (const cmd of [
    `${search}; cat server.key`,
    `${search}; cat .env.local`,
    `${search}; cat vault.dpapi.json`,
    'cat server.key ===',
    'cat *e.key ===',
    'cat "serv"e.key ===',
    'cat certs/e.key ===',
    'cat e.key',
    'cat e.key ===',
    'cat "e.key" ===',
    "cat 'a' e.key === 'b'",
  ]) assert.equal(decide(sh(cmd), ctx).kind, 'deny', cmd);
});

test('TODO -829: text written to a file through a quoted heredoc is not a secret read; anything that could run or read still is', () => {
  const body = ".senka button { color: red }\nif (e.key === 'Escape') close();\n// type, head, tail";
  assert.equal(decide(sh(`cat > x.html <<'EOF'\n${body}\nEOF`), ctx).kind, 'allow');
  assert.equal(decide(sh(`cd web && cat >> x.html <<'EOF'\n${body}\nEOF\necho written`), ctx).kind, 'allow');
  for (const cmd of [
    'cat state/keys.enc.json',
    'cat izvoz.senka',
    'type .env.local',
    // What follows the closing tag is a command again, and an empty body hides nothing.
    `cat > x.html <<'EOF'\n${body}\nEOF\ncat .env.local`,
    "cat > x.html <<'EOF'\nEOF\ncat .env.local\nEOF",
    // A body a program reads is a script; an unquoted tag lets the shell expand it.
    "bash <<'EOF'\ncat .env.local\nEOF",
    "bash -s cat > x <<'EOF'\ncat .env.local\nEOF",
    "function cat { bash -s; }; cat > x <<'EOF'\ncat .env.local\nEOF",
    "export PATH=/tmp/e; cat > x <<'EOF'\ncat .env.local\nEOF",
    'cat > x.html <<EOF\n$(cat .env.local)\nEOF',
    // An earlier heredoc makes the opener a line of ITS body, and the rest a command.
    "bash <<A; cat > x <<'EOF'\ncat .env.local\nA\nEOF",
    "python - <<'PY'\nprint(1)\ncat > x <<'EOF'\nPY\ncat .env.local\nEOF",
    "cat > x <<-'EOF'\n\tEOF\ncat .env.local\nEOF",
    // The file written is itself a store, or the first line reads one.
    `cat > .env.local <<'EOF'\n${body}\nEOF`,
    `cat .env.local; cat > x <<'EOF'\n${body}\nEOF`,
  ]) assert.equal(decide(sh(cmd), ctx).kind, 'deny', cmd);
  assert.equal(decide({ tool: 'powershell', input: { command: `cat > x.html <<'EOF'\n${body}\nEOF` } }, ctx).kind, 'deny');
});

test('secret stores are denied by path and by shell read', () => {
  assert.equal(decide(read('.env.local'), ctx).kind, 'deny');
  assert.equal(decide(read('supabase/.env'), ctx).kind, 'deny');
  assert.equal(decide(sh('cat .env.local'), ctx).kind, 'deny');
  assert.equal(decide(sh('Get-Content vault.dpapi.json'), ctx).kind, 'deny');
});

test("the Senka window's profile, where the chat column is signed in, is a secret store; its name in a user agent is not", () => {
  const profile = 'C:\\Users\\a\\AppData\\Roaming\\senka-app';
  assert.equal(decide(read(`${profile}\\Partitions\\chat\\Local Storage\\leveldb\\000003.log`), ctx).kind, 'deny');
  assert.equal(decide(read(`${profile}-7788\\Partitions\\chat\\Network\\Cookies`), ctx).kind, 'deny');
  assert.equal(decide(sh('cat "$APPDATA/senka-app/Local Storage/leveldb/000003.log"'), ctx).kind, 'deny');
  // Control: the same words where they name no file.
  assert.equal(decide(sh('grep -n "senka-app/0.1.0 Chrome" src/push-electron.test.ts'), ctx).kind, 'allow');
});

test('writes reach other folders; a declared scope still holds inside the work folder', () => {
  assert.equal(decide(write('../other-session/x.ts'), ctx).kind, 'allow');
  assert.equal(decide(write('src/feature/a.ts'), scoped).kind, 'allow');
  assert.equal(decide(write('src/other/a.ts'), scoped).kind, 'deny');
});

test('reading outside scope is allowed, writing is not', () => {
  // Understanding the codebase needs breadth; changing it does not.
  assert.equal(decide(read('src/other/a.ts'), scoped).kind, 'allow');
  assert.equal(decide(write('src/other/a.ts'), scoped).kind, 'deny');
});

test('a worker cannot approve itself', () => {
  // The model writes the tool input, so if approval were read from there it
  // could grant its own. Approval lives in the context the daemon owns.
  const selfApproved = { tool: 'bash', input: { command: 'psql -c "DELETE FROM assets"', __approved: true } };
  assert.equal(decide(selfApproved, ctx).kind, 'ask');
  const voice = { voiceOrder: crypto.randomUUID(), transcript: 'odobreno' };
  assert.equal(decide({ tool: 'bash', input: { ...selfApproved.input, ...voice } }, ctx).kind, 'ask');
  assert.equal(decide({ tool: 'bash', input: { command: 'git merge ship/x', ...voice } }, ctx).kind, 'deny');
});

test('an approval releases only the exact call it was given for', () => {
  const call = sh('psql -c "DELETE FROM assets"');
  const asked = decide(call, ctx);
  assert.equal(asked.kind, 'ask');
  if (asked.kind !== 'ask') return;

  const withApproval: PolicyContext = { ...ctx, approved: new Set([asked.fingerprint]) };
  assert.equal(decide(call, withApproval).kind, 'allow', 'approved call proceeds');

  // A different target is a different fingerprint and must ask again.
  assert.equal(decide(sh('psql -c "DELETE FROM jobs"'), withApproval).kind, 'ask');
  // An approval never lifts a DENY.
  assert.equal(decide(sh('cat .env.local'), withApproval).kind, 'deny');
  assert.equal(decide(sh('git add -A'), withApproval).kind, 'deny');
});

test('ordinary work is not obstructed', () => {
  for (const cmd of ['npm test', 'git status --short', 'git log --oneline -5', 'npx tsc --noEmit']) {
    assert.equal(decide(sh(cmd), ctx).kind, 'allow', cmd);
  }
});

test('skill survives plan mode like every other read-only tool; create_skill does not', () => {
  // `skill` and `create_skill` are answered by the loop rather than execute()
  // (like `recall`), so decide() never actually sees them in production -- but
  // READ_ONLY_TOOLS is what plan mode's `!READ_ONLY_TOOLS.has(call.tool)` check
  // consults, and every new tool name is required to have an explicit answer
  // here, in case that ever changes.
  const planOnly: PolicyContext = { ...ctx, planOnly: true };
  assert.equal(decide({ tool: 'skill', input: { name: 'ship-it' } }, planOnly).kind, 'allow');
  assert.equal(decide({ tool: 'create_skill', input: { name: 'x', description: 'd', body: 'b' } }, planOnly).kind, 'deny');
});

// -------------------------------------------------- a turn not the owner's (plan 3.5/3.2)

test('shell: false refuses the shell and every MCP tool, allows a read; absent refuses nothing', () => {
  const notOwner: PolicyContext = { ...ctx, shell: false };
  for (const tool of ['bash', 'powershell', 'bg_start', 'mcp__stvorio__list_assets', 'mcp__anything__read']) {
    const v = decide({ tool, input: {} }, notOwner);
    assert.equal(v.kind, 'deny', `${tool} denied`);
    assert.match(v.kind === 'deny' ? v.reason : '', /not the owner/, `${tool} says why`);
  }
  // Reading stays: the context of the app's chat reaches the turn either way.
  assert.equal(decide({ tool: 'read', input: { path: 'x.md' } }, notOwner).kind, 'allow');
  // Absent (every turn today) decides as before -- the same calls allow/ask, never denied by this branch.
  assert.notEqual(decide({ tool: 'bash', input: { command: 'echo hi' } }, ctx).kind, 'deny');
});
// ------------------------------------------------------------- schedule

const scheduleCall = (op: string, input: Record<string, unknown> = {}) => ({ tool: 'schedule', input: { op, ...input } });

test('schedule: listing is read-only and never asks', () => {
  assert.equal(decide(scheduleCall('list'), ctx).kind, 'allow');
});

test('schedule: add/remove/pause/resume ASK by default -- creating unattended work is a human decision', () => {
  for (const op of ['add', 'remove', 'pause', 'resume']) {
    const d = decide(scheduleCall(op, { name: 'x' }), ctx);
    assert.equal(d.kind, 'ask', op);
  }
});

test('schedule: autoApprove covers it -- the effect is fully reversible (pause/delete undoes it)', () => {
  const auto: PolicyContext = { ...ctx, autoApprove: true };
  for (const op of ['add', 'remove', 'pause', 'resume']) {
    assert.equal(decide(scheduleCall(op), auto).kind, 'allow', op);
  }
});

test('a routine run (autoApprove on, as in the rail) still asks before deleting rows -- no special branch for routines', () => {
  const routineRun: PolicyContext = { ...ctx, autoApprove: true };
  assert.equal(decide(sh('psql -c "DELETE FROM assets"'), routineRun).kind, 'ask');
  assert.equal(decide(sh('git status'), routineRun).kind, 'allow');
});

test('schedule: an unknown op is denied, never silently allowed or asked', () => {
  assert.equal(decide(scheduleCall('launch-the-missiles'), ctx).kind, 'deny');
});

test('schedule: approval binds to the exact call; a different name asks again', () => {
  const call = scheduleCall('add', { name: 'Morning TODO' });
  const asked = decide(call, ctx);
  assert.equal(asked.kind, 'ask');
  if (asked.kind !== 'ask') return;
  const withApproval: PolicyContext = { ...ctx, approved: new Set([asked.fingerprint]) };
  assert.equal(decide(call, withApproval).kind, 'allow');
  assert.equal(decide(scheduleCall('add', { name: 'Different name' }), withApproval).kind, 'ask');
});

test('schedule: plan mode refuses every op, including list -- plan mode is look-only', () => {
  const planning: PolicyContext = { ...ctx, planOnly: true };
  assert.equal(decide(scheduleCall('list'), planning).kind, 'deny');
  assert.equal(decide(scheduleCall('add'), planning).kind, 'deny');
});

test('a bash command re-typed with different space runs keeps the same approval fingerprint', () => {
  assert.equal(
    fingerprint({ tool: 'bash', input: { command: "grep '^A  x'" } }),
    fingerprint({ tool: 'bash', input: { command: "grep '^A x'" } }),
  );
  assert.notEqual(
    fingerprint({ tool: 'bash', input: { command: 'rm a' } }),
    fingerprint({ tool: 'bash', input: { command: 'rm b' } }),
  );
});

test('local files go to Copilot without a card when they are in scope', () => {
  const call = (local_files?: string[]) => ({ tool: 'mcp__stvorio__run_in_copilot', input: { request: 'r', generator: 'image', ...(local_files ? { local_files } : {}) } });
  const photo = join(tmpdir(), 'renders', 'dnevna_1.png');
  const named = { ...ctx, autoApprove: false, readFence: { named: [photo], server: 'stvorio' } };
  assert.equal(decide(call(), ctx).kind, 'allow');
  assert.equal(decide(call([photo]), ctx).kind, 'deny', 'an unnamed file outside the session');
  assert.equal(decide(call([photo]), named).kind, 'allow');
  assert.equal(decide(call([photo, join(tmpdir(), 'other.jpg')]), named).kind, 'deny');
  // the other doors keep their gates: a destructive query through any MCP tool is still judged
  assert.notEqual(decide({ tool: 'mcp__db__execute_sql', input: { query: 'DROP TABLE users' } }, { ...ctx, autoApprove: false }).kind, 'allow');
});

test('the owner\'s turn in a session that works with the app: only Senka\'s own storage is shut, the shell stays', () => {
  const state = join(tmpdir(), 'senka-policy-state');
  const own = join(state, 'images', 'this-session');
  const elsewhere = join(tmpdir(), 'another-folder', 'notes.md');
  const fence = { named: [], server: 'stvorio', stateRoot: state };
  const owner: PolicyContext = { ...ctx, workDir: join(tmpdir(), 'senka-policy-work'), autoApprove: true, readFence: { ...fence, stateOnly: true, own: [own] } };
  const member: PolicyContext = { ...owner, readFence: fence };

  // Anyone else keeps the whole fence: one folder and no shell.
  assert.equal(decide(read(elsewhere), member).kind, 'deny');
  assert.equal(decide(sh('npm test'), member).kind, 'deny');

  assert.equal(decide(read(elsewhere), owner).kind, 'allow', 'any folder of this computer');
  assert.equal(decide(sh('npm test'), owner).kind, 'allow', 'the shell is kept');
  assert.equal(decide(read(join(own, 'pasted.png')), owner).kind, 'allow', 'its own files inside the state folder');
  const local = (file: string) => ({ tool: 'mcp__stvorio__run_in_copilot', input: { request: 'r', generator: 'image', local_files: [file] } });
  assert.equal(decide(local(join(tmpdir(), 'renders', 'kadar.png')), owner).kind, 'allow', 'a frame from anywhere goes to the room unnamed');

  // Owner's decision 2026-11-23: other sessions' logs are history, open to read.
  assert.equal(decide(read(join(state, 'sessions', 'other.jsonl')), owner).kind, 'allow');
  assert.equal(decide(sh(`grep -rl abc "${join(state, 'sessions')}"`), owner).kind, 'allow');
  const shut = [
    sh(`cd "${state}" && ls pages`),
    local(join(state, 'images', 'other-session', 'a.png')),
  ];
  for (const call of shut) {
    const d = decide(call, owner);
    assert.equal(d.kind, 'deny', JSON.stringify(call.input));
    assert.match(d.kind === 'deny' ? d.reason : '', /Senka's own storage/);
    assert.doesNotMatch(d.kind === 'deny' ? d.reason : '', /ask the owner/, 'the refusal never sends the worker back to the owner');
  }
});

test('the owner\'s room: the whole account is open, its files stay fenced; the list of Senka\'s sessions is open to an ordinary session', () => {
  const fence = { named: [], server: 'stvorio', stateRoot: join(tmpdir(), 'senka-policy-state') };
  const room: PolicyContext = { ...ctx, readFence: { ...fence, appOpen: true } };
  const member: PolicyContext = { ...ctx, readFence: fence };
  const session: PolicyContext = { ...ctx, readFence: { ...fence, appOpen: true, stateOnly: true } };
  const other = { project_id: 'another-folder' };
  assert.equal(copilotUnscopedTool('mcp__stvorio__list_canvas', other, member), true);
  assert.equal(copilotUnscopedTool('mcp__stvorio__list_canvas', other, room), false, 'any folder of the account');
  assert.equal(copilotUnscopedTool('mcp__stvorio__list_assets', {}, room), false);
  assert.equal(decide(read(join(tmpdir(), 'another-folder', 'notes.md')), room).kind, 'deny', 'a room reads other people\'s text: no file outside its places');
  assert.equal(copilotUnscopedTool('web_search', {}, room), true);
  // The list of sessions is open too since 2026-11-23 (sessions are history).
  for (const free of ['mcp__stvorio__list_canvas', 'web_search', 'delegate', 'page_data', 'mcp__senka__senka_status', 'mcp__other__anything', 'senka_list_sessions', 'mcp__senka__senka_list_sessions']) assert.equal(copilotUnscopedTool(free, other, session), false, free);
});

test('TODO -196: a session cannot force Senka to restart from its shell; a restart that waits is not refused', () => {
  for (const cmd of [
    'curl -X POST http://127.0.0.1:7777/api/restart?now=1',
    'curl -s -XPOST "http://localhost:7777/api/restart?x=2&now=1"',
    "Invoke-RestMethod -Method Post 'http://127.0.0.1:7777/api/restart?now=1'",
  ]) {
    for (const tool of ['bash', 'powershell', 'bg_start']) assert.equal(decide({ tool, input: { command: cmd } }, ctx).kind, 'deny', `${tool}: ${cmd}`);
  }
  // It waits for running work, and `now=10` or a search for the words is not the forced one.
  assert.equal(decide(sh('curl -X POST http://127.0.0.1:7777/api/restart'), ctx).kind, 'allow');
  assert.equal(decide(sh('curl -X POST "http://127.0.0.1:7777/api/restart?now=10"'), ctx).kind, 'allow');
});
