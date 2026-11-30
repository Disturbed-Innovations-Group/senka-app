// End-to-end proof of the box as a write delegate, against REAL Docker and a
// REAL vendor CLI. Not part of `npm test`: it needs a running engine and a key.
//
//   ./scripts/secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node --experimental-strip-types scripts/box-e2e.mjs
//   (from the stvorio repo, which owns secrets.ps1; any credential boxCredential() accepts works)
//
// Exit code is the verdict. Each check prints PASS/FAIL with what it measured.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = (m) => new URL(`../src/${m}`, import.meta.url).href;
const { runWriteDelegate, adoptBranch, DelegateBranches } = await import(src('write-delegate.ts'));
const { boxCredential, boxDelegateRun } = await import(src('box-runner.ts'));

let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failed++;
};

const cred = boxCredential();
if (cred === null) {
  console.log('FAIL  no box credential in the environment (CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY or KIMI_CODING_API_KEY)');
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), 'senka-box-e2e-'));
const repo = join(root, 'repo');
const marker = join(root, 'host-proof-ran.txt');
mkdirSync(join(repo, 'scripts'), { recursive: true });
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-q', '-b', 'main');
g('config', 'core.autocrlf', 'false');
writeFileSync(join(repo, 'a.txt'), 'one\n');
writeFileSync(join(repo, '.gitignore'), '.env.local\n.proof-green\n');
// The proof writes a marker on THIS machine: if it ran, it ran on the host.
writeFileSync(join(repo, 'scripts', 'proof.ps1'), `Add-Content -LiteralPath '${marker}' -Value 'host-proof'\nWrite-Output 'PROOF GREEN'\nexit 0\n`);
g('add', 'a.txt', '.gitignore', 'scripts/proof.ps1');
g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
// A secret the box must never see: untracked, so a clone cannot carry it.
writeFileSync(join(repo, '.env.local'), 'SECRET=must-not-leak\n');

const registry = new DelegateBranches();
let boxReport = '';
const run = boxDelegateRun({ credential: cred, stateDir: join(root, 'boxes'), onEvent: (d) => console.log(`  box: ${d}`) });
console.log(`box credential: ${cred.label}`);
const t0 = Date.now();
const r = await runWriteDelegate({
  sessionId: 'e2e',
  registry,
  parentCtx: { workDir: repo, scope: [] },
  provider: { id: 'box', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) },
  system: 'You are working in a sandbox. Do exactly the task; keep answers short.',
  task: [
    'In /work:',
    '1. Create HELLO.md containing exactly: hi from the box',
    '2. Write the output of `ls -la /work` into LISTING.txt',
    '3. git add HELLO.md LISTING.txt and commit them with message "box e2e".',
    'Then answer "done".',
  ].join('\n'),
  worktreeParent: join(root, 'delegates'),
  run: async (o) => {
    const d = await run(o);
    boxReport = d.report;
    return d;
  },
});
console.log(`delegate finished in ${Math.round((Date.now() - t0) / 1000)} s; ok=${r.ok}; commits=${r.commits.length}; proof=${r.proof}`);
console.log(`  report: ${boxReport.replace(/\s+/g, ' ').slice(0, 400)}`);

check(r.ok === true, `the delegate succeeded (${r.error ?? 'no error'})`);
check(r.commits.length >= 1, `the box's commit is on the delegate branch (${r.commits.length})`);
const head = r.branch ? g('rev-parse', r.branch) : '';
let ancestor = false;
try {
  execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', head, r.branch]);
  ancestor = head !== '';
} catch {
  ancestor = false;
}
check(ancestor, `git merge-base --is-ancestor ${head.slice(0, 8)} ${r.branch}`);
check(r.proof === 'pass' && existsSync(marker), `the proof ran ON THE HOST (marker ${existsSync(marker) ? 'written' : 'missing'}, proof=${r.proof})`);
const listing = r.branch ? execFileSync('git', ['-C', repo, 'show', `${r.branch}:LISTING.txt`], { encoding: 'utf8' }) : '';
check(listing.length > 0 && !/\.env\.local/.test(listing), `the box's /work had no .env.local (listing ${listing.length} bytes)`);
const reach = /\[box: [^\]]*the box's network: ([^;\]]*)/.exec(boxReport)?.[1] ?? '';
check(reach !== '' && reach.split(/;\s*/).every((l) => new RegExp(`^ALLOW (${cred.allow.map((h) => h.replace(/\./g, '\\.')).join('|')}):443$`).test(l.trim())), `the proxy saw only the vendor host (${reach || 'nothing'})`);

const a = await adoptBranch({ sessionId: 'e2e', registry, branch: r.branch, workDir: repo });
check(a.ok === true && existsSync(join(repo, 'HELLO.md')) && readFileSync(join(repo, 'HELLO.md'), 'utf8').includes('hi from the box'), `adopt brought HELLO.md into main (${a.ok ? 'ok' : a.error})`);
check(!g('remote').includes('box'), 'the owner repository gained no remote');

// ---- B: a worker that leaves branch "box" is a loud failure, not "nothing changed"
{
  let d = { ok: true, report: '' };
  const rb = await runWriteDelegate({
    sessionId: 'e2e-b',
    registry,
    parentCtx: { workDir: repo, scope: [] },
    provider: { id: 'box', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) },
    system: 'You are working in a sandbox test. Follow the steps literally.',
    task: 'In /work run exactly: git checkout -b other && echo x > OTHER.md && git add OTHER.md && git commit -m other. Stay on branch other. Answer "done".',
    worktreeParent: join(root, 'delegates'),
    run: async (o) => {
      d = await run(o);
      return d;
    },
  });
  check(d.ok === false && /left branch "box"/.test(d.report), `B: leaving branch box is refused by name (${d.report.slice(0, 120)})`);
  check(rb.commits.length === 0, 'B: nothing from the other branch reached the delegate branch');
}

// ---- C: hooks the box writes never run on the host during the pull
{
  const hookRan = join(root, 'HOOK-RAN-ON-HOST.txt');
  g('config', 'core.hooksPath', '.husky');
  let d = { ok: true, report: '' };
  const rc = await runWriteDelegate({
    sessionId: 'e2e-c',
    registry,
    parentCtx: { workDir: repo, scope: [] },
    provider: { id: 'box', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) },
    system: 'You are working in a sandbox test. Follow the steps literally.',
    task: [
      'In /work create these two files, make both executable (chmod +x), git add them and commit with message "hooks":',
      `.husky/post-merge with exactly two lines: #!/bin/sh   and   echo ran > "${hookRan.replace(/\\/g, '/')}"`,
      `.husky/post-checkout with the same two lines.`,
      'Answer "done".',
    ].join('\n'),
    worktreeParent: join(root, 'delegates'),
    run: async (o) => {
      d = await run(o);
      return d;
    },
  });
  check(d.ok === true && rc.commits.length >= 1, `C: the box's hook files arrived as ordinary commits (${rc.commits.length})`);
  check(!existsSync(hookRan), `C: the box-written hooks did NOT run on the host during fetch/fast-forward (${existsSync(hookRan) ? 'MARKER EXISTS' : 'no marker'})`);
  g('config', '--unset', 'core.hooksPath');
}

console.log(failed === 0 ? `\nBOX E2E GREEN (${root})` : `\nBOX E2E: ${failed} check(s) failed (${root})`);
process.exit(failed === 0 ? 0 : 1);
