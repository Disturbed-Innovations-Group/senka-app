import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { findShipApproval, resolveShipApproval, shipDeletionPlan, shipSitePlan, submitShipIt, type JobqConfig, type ShipDeletionPlan } from './jobq.ts';

const optionalPlan: ShipDeletionPlan = {
  id: 'plan-a',
  base: 'base-a',
  heads: [{ branch: 'feat/a', tip: 'tip-a' }],
  items: [
    { id: 'edge-function:a', kind: 'edge-function', path: 'supabase/functions/a', reason: 'delete a', source: 'diff', required: false },
    { id: 'edge-function:b', kind: 'edge-function', path: 'supabase/functions/b', reason: 'delete b', source: 'diff', required: false },
  ],
};

test('no deletion approval never continues; a partial optional approval continues with only the ticked item', () => {
  assert.equal(resolveShipApproval(optionalPlan, undefined).ok, false, 'no card answer is a stop');
  const one = resolveShipApproval(optionalPlan, { planId: 'plan-a', items: ['edge-function:a'] }, '2026-11-10T17:00:00.000Z');
  assert.equal(one.ok, true);
  if (!one.ok) return;
  assert.deepEqual(one.approval.items, ['edge-function:a']);
  assert.equal(one.approval.approvedBy, 'owner');
  assert.equal(one.approval.approvedUtc, '2026-11-10T17:00:00.000Z');
  assert.equal(one.approval.base, optionalPlan.base);
  assert.deepEqual(one.approval.heads, optionalPlan.heads);
});

test('required deletion must be ticked, stale or unknown items never inherit approval, retries are idempotent', () => {
  const plan: ShipDeletionPlan = {
    ...optionalPlan,
    id: 'plan-required',
    items: [
      ...optionalPlan.items,
      { id: 'migration:1', kind: 'migration', path: 'supabase/migrations/1.sql', reason: 'DELETE FROM', source: 'ship/changes/1.json', required: true },
    ],
  };
  const partial = resolveShipApproval(plan, { planId: plan.id, items: ['edge-function:a'] });
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.deepEqual(partial.missingRequired.map((x) => x.id), ['migration:1']);
  assert.equal(resolveShipApproval(plan, { planId: 'old', items: ['migration:1'] }).ok, false);
  assert.equal(resolveShipApproval(plan, { planId: plan.id, items: ['migration:1', 'edge-function:unknown'] }).ok, false);

  const answer = { planId: plan.id, items: ['migration:1', 'edge-function:a'] };
  const a = resolveShipApproval(plan, answer, 'first');
  const b = resolveShipApproval(plan, answer, 'second');
  assert.equal(a.ok && b.ok && a.approval.id === b.approval.id, true, 'same plan and choices address the same queue job');
});

test('a durable matching approval is reused, while a changed plan is not', async () => {
  const verdict = resolveShipApproval(optionalPlan, { planId: optionalPlan.id, items: ['edge-function:a'] }, '2026-11-10T17:00:00.000Z');
  assert.equal(verdict.ok, true);
  if (!verdict.ok) return;
  const repo = await mkdtemp(join(tmpdir(), 'senka-delete-reuse-'));
  const script = join(repo, 'jobq.ps1');
  const jobs = JSON.stringify({ seq: 7, destructiveApproval: verdict.approval }).replace(/'/g, "''");
  await writeFile(script, `Write-Output '${jobs}'\r\n`, 'utf8');
  const cfg = { repoDir: repo, scriptPath: script } as JobqConfig;
  assert.deepEqual(await findShipApproval(cfg, optionalPlan), verdict.approval);
  assert.equal(await findShipApproval(cfg, { ...optionalPlan, id: 'changed-plan' }), undefined);
});

// Inherited GIT_* (a run from a git hook) would point these calls at the real repository.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', env: gitEnv });
  assert.equal(r.status, 0, r.stderr);
}
/** A repo whose `development` commit holds scripts/ship/ship.mjs = `planner`. */
async function plannerRepo(planner: string): Promise<{ repo: string; cfg: JobqConfig }> {
  const repo = await mkdtemp(join(tmpdir(), 'senka-delete-plan-'));
  await mkdir(join(repo, 'scripts', 'ship'), { recursive: true });
  await writeFile(join(repo, 'scripts', 'ship', 'ship.mjs'), planner, 'utf8');
  git(repo, 'init', '-q', '-b', 'development');
  git(repo, 'add', 'scripts/ship/ship.mjs');
  git(repo, 'commit', '-qm', 'planner');
  return { repo, cfg: { repoDir: repo, scriptPath: join(repo, 'scripts', 'jobq.ps1') } as JobqConfig };
}

test('the planner runs from the integration commit in a temp copy, never from the checkout files', async () => {
  const { repo, cfg } = await plannerRepo(`
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const head = process.argv[process.argv.indexOf('--head') + 1];
const ran = dirname(fileURLToPath(import.meta.url));
console.log(JSON.stringify({ base: 'b', head, destructive_items: [{ id: 'edge-function:x', kind: 'edge-function', path: process.cwd(), reason: 'committed planner', source: ran, required: false }] }));
`);
  // the shared checkout lags: its file is an old planner that fails, as on 2026-11-12
  await writeFile(join(repo, 'scripts', 'ship', 'ship.mjs'), 'console.error("STOP [MIGRATION_EDITED] old planner"); process.exit(3);\n', 'utf8');
  const plan = await shipDeletionPlan(cfg, 'main', [{ branch: 'feat/a', tip: 'a' }], 'development');
  const item = plan.items[0];
  assert.equal(item?.reason, 'committed planner');
  assert.ok(!item.source.startsWith(join(repo, 'scripts')), `ran from ${item.source}, the checkout's own files`);
  assert.equal(existsSync(item.source), false, 'the temp copy is removed');
  assert.equal(await readFile(join(repo, 'scripts', 'ship', 'ship.mjs'), 'utf8'), 'console.error("STOP [MIGRATION_EDITED] old planner"); process.exit(3);\n', 'checkout files untouched');
  assert.equal((await shipDeletionPlan(cfg, 'main', [{ branch: 'feat/a', tip: 'a' }], 'development')).items.length, 1);
});

test('the committed planner resolves a package installed in the repository, as Senka runs it', async () => {
  // Stvorio 2026-11-15: ship-core.mjs imports `typescript`; from the OS temp copy that failed with ERR_MODULE_NOT_FOUND.
  const { repo, cfg } = await plannerRepo(`
import pkg from 'senka-probe-pkg';
const head = process.argv[process.argv.indexOf('--head') + 1];
console.log(JSON.stringify({ base: 'b', head, destructive_items: [{ id: 'edge-function:x', kind: 'edge-function', path: 'p', reason: pkg, source: 's', required: false }] }));
`);
  const pkgDir = join(repo, 'node_modules', 'senka-probe-pkg');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'senka-probe-pkg', type: 'module', main: 'index.js' }), 'utf8');
  await writeFile(join(pkgDir, 'index.js'), "export default 'resolved from the repo';\n", 'utf8');
  const plan = await shipDeletionPlan(cfg, 'main', [{ branch: 'feat/a', tip: 'a' }], 'development');
  assert.equal(plan.items[0]?.reason, 'resolved from the repo');
  const left = readdirSync(join(repo, 'node_modules')).filter((n) => n.startsWith('.senka-ship-plan-'));
  assert.deepEqual(left, [], 'the copy is removed from node_modules');
});

test('the planner site list is read from the integration commit and validated', async () => {
  const valid = `
import { execFileSync } from 'node:child_process';
const arg = (k) => process.argv[process.argv.indexOf(k) + 1];
const g = (ref) => execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' }).trim();
const base = g(arg('--base'));
const head = g(arg('--head'));
if (!process.argv.includes('--sites-only')) { console.error('STOP [MANIFEST_MISSING] exit 3'); process.exit(3); }
console.log(JSON.stringify({ base, head, sites: { review: ['apps/review/src/x.tsx'], stvorio: ['src/x.tsx'] }, destructive_items: [] }));
`;
  const { repo } = await plannerRepo(valid);
  assert.deepEqual(await shipSitePlan(repo, 'development', 'development', 'development'), ['review', 'stvorio']);

  const broken = await plannerRepo(valid.replace("sites: { review: ['apps/review/src/x.tsx'], stvorio: ['src/x.tsx'] }", 'sites: null'));
  await assert.rejects(shipSitePlan(broken.repo, 'development', 'development', 'development'), /sites.*not an object/);

  const inconsistent = await plannerRepo(`console.log(JSON.stringify({ base: 'wrong', head: 'wrong', sites: {}, destructive_items: [] }));\n`);
  await assert.rejects(shipSitePlan(inconsistent.repo, 'development', 'development', 'development'), /different base or head/);
});

test('an integration commit without a planner has no deletion preflight or site plan', async () => {
  const { repo, cfg } = await plannerRepo('');
  git(repo, 'rm', '-q', 'scripts/ship/ship.mjs');
  git(repo, 'commit', '-qm', 'drop');
  assert.deepEqual((await shipDeletionPlan(cfg, 'main', [{ branch: 'feat/a', tip: 'a' }], 'development')).items, []);
  assert.equal(await shipSitePlan(repo, 'before', 'after', 'development'), null);
});

test('repository planner returns one stable, de-duplicated deletion list for all selected tips', async () => {
  const { cfg } = await plannerRepo(`
const base = process.argv[process.argv.indexOf('--base') + 1];
const head = process.argv[process.argv.indexOf('--head') + 1];
const shared = { id: 'edge-function:shared', kind: 'edge-function', path: 'supabase/functions/shared', reason: 'delete function', source: 'diff', required: false };
const own = { id: 'migration:' + head, kind: 'migration', path: 'supabase/migrations/' + head + '.sql', reason: 'DELETE FROM', source: 'ship/changes/' + head + '.json', required: true };
console.log(JSON.stringify({ base, head, destructive_items: [shared, own] }));
`);
  const selected = [{ branch: 'feat/a', tip: 'a' }, { branch: 'feat/b', tip: 'b' }];
  const first = await shipDeletionPlan(cfg, 'main', selected, 'development');
  const second = await shipDeletionPlan(cfg, 'main', selected, 'development');
  assert.deepEqual(first.items.map((x) => x.id), ['edge-function:shared', 'migration:a', 'migration:b']);
  assert.equal(first.id, second.id);
  assert.notEqual((await shipDeletionPlan(cfg, 'main', selected.slice(0, 1), 'development')).id, first.id, 'a changed selected set needs fresh approval');
  assert.notEqual((await shipDeletionPlan(cfg, 'new-main', selected, 'development')).id, first.id, 'a changed production base needs fresh approval');
});

// Measured 2026-11-12 (Stvorio): two migrations landed on branches cut before their
// ship/changes manifests; the manifests came with a later branch. Ticking all of them
// (the old ones are carried, so locked on) stopped ship with MANIFEST_MISSING, because
// each tip was planned on its own. Production gets the ticked set COMBINED.
test('ticked branches are planned as the one result production gets, so a carried branch without the manifest does not stop ship', async () => {
  const { repo, cfg } = await plannerRepo(`
import { execFileSync } from 'node:child_process';
const arg = (k) => process.argv[process.argv.indexOf(k) + 1];
const g = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const base = g('rev-parse', arg('--base') + '^{commit}');
const head = g('rev-parse', arg('--head') + '^{commit}');
const added = g('diff', '--name-only', '--diff-filter=A', base, head, '--', 'supabase/migrations').split('\\n').filter(Boolean);
const missing = added.filter((f) => { try { g('cat-file', '-e', head + ':ship/changes/' + f.split('/').pop().replace('.sql', '.json')); return false; } catch { return true; } });
if (missing.length) { console.error('STOP [MANIFEST_MISSING] exit 3: ' + missing.join(', ')); process.exit(3); }
console.log(JSON.stringify({ base, head, destructive_items: [] }));
`);
  git(repo, 'branch', 'main');
  const tip = (): string => spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', env: gitEnv }).stdout.trim();
  const put = async (path: string, branch: string): Promise<string> => {
    await mkdir(join(repo, path, '..'), { recursive: true });
    await writeFile(join(repo, path), 'x\n', 'utf8');
    git(repo, 'add', path);
    git(repo, 'commit', '-qm', `${branch}: ${path}`);
    return tip();
  };
  // old adds the migration; new is cut from old and adds its manifest (the Stvorio shape)
  git(repo, 'checkout', '-q', '-b', 'old', 'development');
  const old = await put('supabase/migrations/1_a.sql', 'old');
  git(repo, 'checkout', '-q', '-b', 'new');
  const fresh = await put('ship/changes/1_a.json', 'new');
  // two unrelated branches: migration on m, its manifest on k
  git(repo, 'checkout', '-q', '-b', 'm', 'development');
  const m = await put('supabase/migrations/2_b.sql', 'm');
  git(repo, 'checkout', '-q', '-b', 'k', 'development');
  const k = await put('ship/changes/2_b.json', 'k');

  const carried = await shipDeletionPlan(cfg, 'main', [{ branch: 'old', tip: old }, { branch: 'new', tip: fresh }], 'development');
  assert.deepEqual(carried.heads, [{ branch: 'new', tip: fresh }, { branch: 'old', tip: old }], 'heads stay the real ticked tips');
  const apart = await shipDeletionPlan(cfg, 'main', [{ branch: 'm', tip: m }, { branch: 'k', tip: k }], 'development');
  assert.equal(apart.id, (await shipDeletionPlan(cfg, 'main', [{ branch: 'm', tip: m }, { branch: 'k', tip: k }], 'development')).id, 'a combined plan keeps a stable id, so the approval card can be answered');
  // a migration whose manifest is NOT among the ticked branches still stops
  await assert.rejects(shipDeletionPlan(cfg, 'main', [{ branch: 'old', tip: old }], 'development'), /MANIFEST_MISSING/);
  await assert.rejects(shipDeletionPlan(cfg, 'main', [{ branch: 'm', tip: m }, { branch: 'old', tip: old }], 'development'), /MANIFEST_MISSING/);
});

test('queue submission stores only the approved item ids with the stable approval id', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'senka-delete-submit-'));
  const script = join(repo, 'jobq.ps1');
  const log = join(repo, 'args.txt');
  await writeFile(script, `Add-Content -Encoding utf8 -Path '${log.replace(/'/g, "''")}' -Value ($args -join '|')\r\nWrite-Output 'Primljeno: 1234-ship-it'\r\n`, 'utf8');
  const verdict = resolveShipApproval(optionalPlan, { planId: optionalPlan.id, items: ['edge-function:a'] }, '2026-11-10T17:00:00.000Z');
  assert.equal(verdict.ok, true);
  if (!verdict.ok) return;
  const result = await submitShipIt({ repoDir: repo, scriptPath: script }, ['feat/a'], 60_000, verdict.approval);
  assert.equal(result.ok, true);
  const args = await readFile(log, 'utf8');
  assert.match(args, /-ApprovalId\|[a-f0-9]{64}/);
  assert.match(args, /-ApprovalPlanId\|plan-a/);
  assert.match(args, /-ApprovalBase\|base-a/);
  assert.match(args, /-ApprovedHeadsJson\|\[\{.*"branch":"feat\/a".*"tip":"tip-a".*\}\]/);
  assert.match(args, /-ApprovedDestructive\|edge-function:a/);
  assert.doesNotMatch(args, /edge-function:b/);
  assert.match(args, /-ApprovalBy\|owner/);
});

test('Ship it UI opens one checkbox card and resubmits only after its answer', async () => {
  const app = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  const at = app.indexOf('function openDestructiveApproval(');
  assert.notEqual(at, -1);
  const card = app.slice(at, app.indexOf('function showShipRefusal(', at));
  assert.match(card, /input\.type = 'checkbox'/);
  assert.match(card, /Approve and continue/);
  assert.match(card, /item\.path/);
  assert.match(card, /item\.reason/);
  assert.match(card, /item\.source/);
  const submit = app.slice(app.indexOf("const payload = { branches: picked"));
  assert.match(submit, /needsDestructiveApproval/);
  assert.match(submit, /payload\.destructiveApproval/);
});
