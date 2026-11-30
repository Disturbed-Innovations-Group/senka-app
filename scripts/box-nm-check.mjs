// Checkpoint proof for the box's node_modules: a repository's OWN checks run
// inside an --internal box (no registry, no network) from the lockfile-keyed
// read-only volume -- green on HEAD, red on a deliberate type break and a
// deliberate test break. Needs Docker; no vendor key.
//
//   node --experimental-strip-types scripts/box-nm-check.mjs <repo> [branch] [mutate-type-file] [mutate-test-file]
//
// Exit code is the verdict.

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const src = (m) => new URL(`../src/${m}`, import.meta.url).href;
const { ensureNodeModules, imageTag, BOX_DIR, NM_CACHE_DIRS, boxChecks } = await import(src('box-runner.ts'));

const [repo, branch = 'HEAD', typeFile, testFile] = process.argv.slice(2);
if (repo === undefined) {
  console.log('usage: box-nm-check.mjs <repo> [branch] [mutate-type-file] [mutate-test-file]');
  process.exit(2);
}
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failed++;
};

const image = imageTag(readFileSync(join(BOX_DIR, 'Dockerfile'), 'utf8'));
const root = mkdtempSync(join(tmpdir(), 'senka-nm-check-'));
const work = join(root, 'work');
const ref = branch === 'HEAD' ? execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim() : branch;
execFileSync('git', ['clone', '-q', '--single-branch', '--no-tags', '--branch', ref, repo, work]);
console.log(`clone of ${repo} @ ${ref} -> ${work}`);

const t0 = Date.now();
const nm = await ensureNodeModules('docker', image, work, (s) => console.log(`note: ${s}`));
check(nm !== null && nm.ok, `node_modules volume ready: ${nm === null ? 'no lockfile' : nm.ok ? nm.volume : nm.why} (${Math.round((Date.now() - t0) / 1000)} s)`);
if (nm === null || !nm.ok) process.exit(1);

const checks = boxChecks(readFileSync(join(work, 'package.json'), 'utf8'));
console.log(`repo checks: ${checks.join(', ')}`);
// Nothing to run is not a pass.
check(checks.length > 0, `the repository defines checks to run (${checks.join(', ') || 'none'})`);
if (typeFile !== undefined) check(checks.includes('typecheck'), 'a type mutation was asked for and the repo has a typecheck script');
if (testFile !== undefined) check(checks.includes('test'), 'a test mutation was asked for and the repo has a test script');

const net = `senka-nmcheck-${Date.now()}`;
execFileSync('docker', ['network', 'create', '--internal', net]);
const run = (label) => {
  const script = checks.map((c) => `npm run -s ${c} > /tmp/${c}.log 2>&1; echo "${c}=$?"; tail -5 /tmp/${c}.log; grep -E "^ *(FAIL|×) " /tmp/${c}.log | head -20`).join('; ') + `; node -e "fetch('https://registry.npmjs.org/',{signal:AbortSignal.timeout(5000)}).then(()=>console.log('REGISTRY REACHABLE'),e=>console.log('registry unreachable: '+e.cause?.code))"`;
  const t = Date.now();
  const r = spawnSync(
    'docker',
    ['run', '--rm', '--network', net, '-v', `${work}:/work`, '-v', `${nm.volume}:/work/node_modules:ro`, ...NM_CACHE_DIRS.flatMap((d) => ['--tmpfs', `/work/node_modules/${d}:mode=1777`]), '-w', '/work', image, 'bash', '-c', script],
    { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' }, maxBuffer: 64 * 1024 * 1024, timeout: 40 * 60_000 },
  );
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  console.log(`--- ${label} (${Math.round((Date.now() - t) / 1000)} s) ---\n${out.trim()}\n---`);
  const codes = Object.fromEntries(checks.map((c) => [c, Number((out.match(new RegExp(`^${c}=(\\d+)`, 'm')) ?? [])[1] ?? NaN)]));
  return { codes, out };
};

// NM_ONLY=test: only the test mutation (to name what fails), skipping HEAD and the type run.
const only = process.env.NM_ONLY ?? '';
try {
  if (only === '') {
    const head = run('HEAD');
    check(!/REGISTRY REACHABLE/.test(head.out), 'the box cannot reach the npm registry');
    for (const c of checks) check(head.codes[c] === 0, `HEAD: ${c} green (exit ${head.codes[c]})`);
  }

  if (only === '' && typeFile !== undefined && checks.includes('typecheck')) {
    const p = join(work, typeFile);
    const before = readFileSync(p, 'utf8');
    appendFileSync(p, `\nexport const __senkaMutation: number = 'not a number';\n`);
    const m = run('MUTATION: type');
    check(m.codes['typecheck'] !== 0 && m.codes['typecheck'] !== undefined && !Number.isNaN(m.codes['typecheck']), `mutated type: typecheck red (exit ${m.codes['typecheck']})`);
    writeFileSync(p, before);
  }
  if (testFile !== undefined && checks.includes('test')) {
    const p = join(work, testFile);
    const before = readFileSync(p, 'utf8');
    const isNodeTest = /from 'node:test'/.test(before);
    appendFileSync(p, isNodeTest
      ? `\nimport { test as __t } from 'node:test';\nimport __a from 'node:assert/strict';\n__t('senka mutation', () => __a.equal(1, 2));\n`
      : `\nimport { it as __it, expect as __ex } from 'vitest';\n__it('senka mutation', () => __ex(1).toBe(2));\n`);
    const m = run('MUTATION: test');
    check(m.codes['test'] !== 0 && !Number.isNaN(m.codes['test']), `mutated test: test red (exit ${m.codes['test']})`);
    writeFileSync(p, before);
  }
} finally {
  spawnSync('docker', ['network', 'rm', net]);
}
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
