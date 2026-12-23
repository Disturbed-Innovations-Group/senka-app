/**
 * "in prod" is green only once the backend the work changed is in production
 * too (owner, 2026-10-31): its edge functions deployed after the merge, its
 * migrations' objects present on the production database.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { backendInProduction, backendReader, changesAgain, checksSql, migrationChecks, splitStatements, upsertChecks, type BackendReader } from './backend-prod.ts';
import { measureProduction } from './session-merge.ts';
import type { Backend } from './repo-profile.ts';

const MIGRATION = `-- 360 reference video on an element; a comment with a ; in it
ALTER TABLE public.elements ADD COLUMN IF NOT EXISTS reference_video_url text;
COMMENT ON COLUMN public.elements.reference_video_url IS 'set by it; really';
CREATE OR REPLACE FUNCTION public.attach_reference_360_video()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.elements SET reference_video_url = NEW.wasabi_url WHERE id = 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER attach_ref AFTER UPDATE OF wasabi_url ON public.generations FOR EACH ROW EXECUTE FUNCTION public.attach_reference_360_video();
CREATE POLICY "own rows" ON public.elements FOR SELECT USING (true);
CREATE INDEX IF NOT EXISTS elements_ref_idx ON public.elements (reference_video_url);
CREATE TABLE public.tmp_gone (id int);
DROP TABLE public.tmp_gone;
`;

test('a migration is read as the objects it leaves behind; comments and quoted ; do not split it', () => {
  assert.equal(splitStatements(MIGRATION).length, 8);
  const checks = migrationChecks(MIGRATION);
  assert.deepEqual(checks.map((c) => c.label), [
    'column public.elements.reference_video_url',
    'function public.attach_reference_360_video',
    'trigger attach_ref on public.generations',
    'policy "own rows" on public.elements',
    'index public.elements_ref_idx',
  ], 'a table the file drops again is not looked for');
  const fn = checks.find((c) => c.kind === 'function');
  assert.equal(fn?.body?.includes('UPDATEpublic.elements'), true, 'the body, without whitespace, so a stale function reads as missing');
  const sql = checksSql(checks);
  assert.match(sql, /^select /);
  assert.equal((sql.match(/ as c\d+/g) ?? []).length, 5);
  assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter)\s+(into|table|from|public)/i, 'catalog reads only');
  assert.deepEqual(migrationChecks('-- nothing\nselect 1;'), []);
  const col = checks[0];
  assert.ok(col !== undefined);
  assert.equal(changesAgain('ALTER TABLE public.elements DROP COLUMN reference_video_url;', col), true, 'dropped later');
  assert.equal(changesAgain('CREATE INDEX i ON public.elements (reference_video_url);', col), false, 'only named later: still missing');
  assert.equal(changesAgain('CREATE OR REPLACE FUNCTION public.attach_reference_360_video() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;', fn ?? col), true, 'a function replaced later');
});

test('policy checks match command and role separately from their predicates', () => {
  const checks = migrationChecks(`
    CREATE POLICY queue_jobs ON public.jobs FOR INSERT TO authenticated
      WITH CHECK (auth.uid() = owner_id);
    CREATE POLICY edit_jobs ON public.jobs AS RESTRICTIVE FOR UPDATE TO authenticated
      USING (auth.uid() = owner_id) WITH CHECK (state IN ('pending', 'running'));
    CREATE POLICY read_jobs ON public.jobs TO authenticated;
  `);
  assert.deepEqual(checks.map((c) => c.definition), [
    'PERMISSIVE|INSERT|authenticated', 'RESTRICTIVE|UPDATE|authenticated', 'PERMISSIVE|ALL|authenticated',
  ]);
  assert.deepEqual(checks.map((c) => c.needles), [
    ['auth.uid', 'uid', 'owner_id'],
    ["'pending'", "'running'", 'auth.uid', 'uid', 'owner_id', 'state', 'pending', 'running'],
    [],
  ]);
  const sql = checksSql(checks);
  assert.match(sql, /concat\(permissive, '\|', cmd, '\|', array_to_string\(roles, ','\)\) = 'PERMISSIVE\|INSERT\|authenticated'/);
  assert.doesNotMatch(sql, /position\('(insert|update|authenticated)'/);
});

const DYNAMIC_POLICY_AND_CONSTRAINT = `
DO $$
DECLARE
  table_name text;
BEGIN
  FOR table_name IN SELECT * FROM (VALUES ('generated_images'), ('generated_videos')) AS v(tbl)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "Own rows" ON public.%I', table_name);
    EXECUTE format(
      'CREATE POLICY "Own rows" ON public.%I FOR SELECT USING (auth.uid() = user_id)',
      table_name);
  END LOOP;
END $$;
ALTER TABLE public.collection_items DROP CONSTRAINT IF EXISTS collection_items_item_type_check;
ALTER TABLE public.collection_items ADD CONSTRAINT collection_items_item_type_check
  CHECK (item_type = ANY (ARRAY['image', 'video']));
`;

test('dynamic policies and a replaced constraint are production checks, while a missing object still fails', async () => {
  const checks = migrationChecks(DYNAMIC_POLICY_AND_CONSTRAINT);
  assert.deepEqual(checks.map((c) => c.label), [
    'policy "Own rows" on public.generated_images',
    'policy "Own rows" on public.generated_videos',
    'constraint collection_items_item_type_check on public.collection_items',
  ]);
  const sql = checksSql(checks);
  assert.match(sql, /pg_policies/);
  assert.match(sql, /pg_constraint/);
  assert.match(sql, /auth\.uid/);
  assert.match(sql, /item_type/);
  assert.match(sql, /'image'/);
  assert.deepEqual(migrationChecks(`DROP POLICY "Own rows" ON public.generated_images;
    ALTER TABLE public.collection_items DROP CONSTRAINT collection_items_item_type_check;`), [], 'a real removal leaves no object that could be falsely confirmed');

  const r = await shipped({ 'supabase/migrations/20261108160000_dynamic.sql': DYNAMIC_POLICY_AND_CONSTRAINT });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { c0: true, c1: true, c2: true })), { kind: 'in' });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { c0: false, c1: true, c2: true })), {
    kind: 'not-yet',
    missing: 'migration 20261108160000_dynamic.sql: policy "Own rows" on public.generated_images is not on Stvorio DB',
  });
});

const BACKEND: Backend = { name: 'Stvorio DB', supabaseProject: 'gkaphrfttecamzkjcxjy', tokenKey: 'SUPABASE_ACCESS_TOKEN', migrations: 'supabase/migrations/', functions: 'supabase/functions/' };

async function shipped(files: Record<string, string>): Promise<{ dir: string; tip: string; brought: string; changed: string[]; mergedMs: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-bp-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await mkdir(join(dir, 'supabase', 'functions', 'other'), { recursive: true });
  await writeFile(join(dir, 'supabase', 'functions', 'other', 'index.ts'), 'other', 'utf8');
  g('add', '-A');
  g('commit', '-qm', 'first');
  g('branch', 'development');
  g('checkout', '-q', '-b', 'feat/x');
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(dir, p, '..'), { recursive: true });
    await writeFile(join(dir, p), text, 'utf8');
    g('add', p);
  }
  g('commit', '-qm', 'work');
  const tip = String(g('rev-parse', 'HEAD').stdout).trim();
  g('checkout', '-q', 'development');
  g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/x' into development", 'feat/x');
  const brought = String(g('rev-parse', 'HEAD').stdout).trim();
  g('checkout', '-q', 'main');
  g('merge', '-q', '--no-ff', '-m', 'ship', 'development');
  const mergedMs = Number(String(g('log', '-1', '--format=%ct', brought).stdout).trim()) * 1000;
  return { dir, tip, brought, changed: Object.keys(files), mergedMs };
}

const reader = (fns: Record<string, number>, row: Record<string, unknown> | null): BackendReader & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    async functions() {
      asked.push('functions');
      return new Map(Object.entries(fns));
    },
    async query(_b, sql) {
      asked.push(sql);
      return row === null ? { why: 'database down' } : [row];
    },
  };
};

test('an edge function is in production only once deployed after the merge that changed it', async () => {
  const r = await shipped({ 'supabase/functions/gen/index.ts': 'v2' });
  const before = reader({ gen: r.mergedMs - 60_000 }, null);
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, before), { kind: 'not-yet', missing: 'edge function gen on Stvorio DB was last deployed before this work' });
  assert.equal((await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, null))).kind, 'not-yet', 'never deployed');
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({ gen: r.mergedMs + 60_000 }, null)), { kind: 'in' });
  // Shared dependencies follow real imports through aliases, re-exports and dynamic import; comments do not count.
  const s = await shipped({
    'supabase/functions/deno.json': JSON.stringify({ imports: { '@shared/': './_shared/' } }),
    'supabase/functions/_shared/x.ts': 'export const x = 1;',
    'supabase/functions/_shared/barrel.ts': 'export * from "./x.ts";',
    'supabase/functions/gen/index.ts': 'export const load = () => import("@shared/barrel.ts");',
    'supabase/functions/comment-only/index.ts': '// import "../_shared/x.ts"\nexport {};',
  });
  assert.deepEqual(
    await backendInProduction(s.dir, s.brought, 'main', ['supabase/functions/_shared/x.ts'], BACKEND, reader({ gen: 0, 'comment-only': s.mergedMs + 60_000 }, null)),
    { kind: 'not-yet', missing: 'edge function gen on Stvorio DB was last deployed before this work' },
  );
  assert.deepEqual(
    await backendInProduction(s.dir, s.brought, 'main', ['supabase/functions/_shared/x.ts'], BACKEND, reader({ gen: s.mergedMs + 60_000 }, null)),
    { kind: 'in' },
    'a comment that only names a shared file creates no false deploy requirement',
  );

  const broken = await shipped({ 'supabase/functions/_shared/x.ts': 'x', 'supabase/functions/gen/index.ts': 'import "../_shared/missing.ts";' });
  assert.equal(
    (await backendInProduction(broken.dir, broken.brought, 'main', ['supabase/functions/_shared/x.ts'], BACKEND, reader({ gen: broken.mergedMs + 60_000 }, null))).kind,
    'unknown',
    'a missing imported file blocks confirmation instead of passing green',
  );
});

test('shared edge dependencies can import tracked files outside the backend directories', async () => {
  const shared = 'supabase/functions/_shared/x.ts';
  const r = await shipped({
    [shared]: 'export const x = 1;',
    'supabase/functions/gen/index.ts': 'export { x } from "../_shared/x.ts";',
    'supabase/functions/pipeline-geometry/index.ts': 'import type { Database } from "../../../src/integrations/supabase/types.ts";',
    'src/integrations/supabase/types.ts': 'export type Database = {};',
  });
  assert.deepEqual(
    await backendInProduction(r.dir, r.brought, 'main', [shared], BACKEND, reader({ gen: r.mergedMs + 60_000 }, null)),
    { kind: 'in' },
  );
});

test('a literal column default is measured on production and a later default supersedes it', async () => {
  const sql = 'ALTER TABLE public.review_shares ALTER COLUMN allow_downloads SET DEFAULT true;';
  const checks = migrationChecks(sql);
  assert.deepEqual(checks, [{
    kind: 'column-default',
    schema: 'public',
    table: 'review_shares',
    name: 'allow_downloads',
    defaultExpression: 'true',
    label: 'default public.review_shares.allow_downloads = true',
  }]);
  assert.match(checksSql(checks), /pg_attrdef/);
  assert.match(checksSql(checks), /pg_get_expr/);
  assert.equal(changesAgain('ALTER TABLE public.review_shares ALTER COLUMN allow_downloads SET DEFAULT false;', checks[0]!), true);

  const r = await shipped({ 'supabase/migrations/20261113190000_share_downloads_default_on.sql': sql });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { c0: true })), { kind: 'in' });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { c0: false })), {
    kind: 'not-yet',
    missing: 'migration 20261113190000_share_downloads_default_on.sql: default public.review_shares.allow_downloads = true is not on Stvorio DB',
  });
});

test('a migration is in production by its objects, never by a ledger; unreadable is unknown, never in', async () => {
  const r = await shipped({ 'supabase/migrations/20261031100000_x.sql': 'ALTER TABLE public.elements ADD COLUMN reference_video_url text;' });
  const missing = reader({}, { c0: false });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, missing), { kind: 'not-yet', missing: 'migration 20261031100000_x.sql: column public.elements.reference_video_url is not on Stvorio DB' });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { c0: true })), { kind: 'in' });
  assert.equal((await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, null))).kind, 'unknown');
  const opaque = await shipped({ 'supabase/migrations/20261031110000_y.sql': 'UPDATE public.elements SET x = 1;' });
  assert.equal((await backendInProduction(opaque.dir, opaque.brought, 'main', opaque.changed, BACKEND, reader({}, {}))).kind, 'unknown', 'nothing to look for is never in');
  // Frontend-only work asks the backend nothing.
  const fe = await shipped({ 'src/a.ts': 'a' });
  const quiet = reader({}, null);
  assert.deepEqual(await backendInProduction(fe.dir, fe.brought, 'main', fe.changed, BACKEND, quiet), { kind: 'in' });
  assert.deepEqual(quiet.asked, []);
});

test('measureProduction: in main and the site serves it, but the migration is not run -- not in prod', async () => {
  const r = await shipped({ 'supabase/migrations/20261031100000_x.sql': 'CREATE TABLE public.t (id int);' });
  const landed = { root: r.dir, where: r.dir, target: 'development' };
  assert.deepEqual(await measureProduction(landed, r.tip, [], undefined, [BACKEND], reader({}, { c0: false })), { kind: 'not-yet', branch: 'main', missing: 'migration 20261031100000_x.sql: table public.t is not on Stvorio DB' });
  assert.deepEqual(await measureProduction(landed, r.tip, [], undefined, [BACKEND], reader({}, { c0: true })), { kind: 'in', branch: 'main' });
  assert.equal((await measureProduction(landed, r.tip, [], undefined, [BACKEND], null)).kind, 'unknown', 'a backend with no reader is never in');
});

test('a fast-forward landing still measures its changed migration on the production backend', async () => {
  const r = await shipped({ 'supabase/migrations/20261031100000_x.sql': 'CREATE TABLE public.t (id int);' });
  spawnSync('git', ['branch', '-f', 'development', r.tip], { cwd: r.dir, encoding: 'utf8' });
  const landed = { root: r.dir, where: r.dir, target: 'development' } as const;
  assert.deepEqual(
    await measureProduction(landed, r.tip, [], undefined, [BACKEND], reader({}, { c0: true })),
    { kind: 'in', branch: 'main' },
  );
});

// Stvorio supabase/migrations/20261106100000_happyhorse_1_1_pricing.sql, as shipped 2026-11-07.
const HAPPYHORSE = `-- HappyHorse 1.1 pricing (generate-video-happyhorse, text / image / reference modes).
-- base = 720p cost; 480p 0.07/0.14 = 0.50; 1080p 0.18/0.14 = 1.2857 rounded UP to 1.29 ($0.1806),
INSERT INTO public.model_pricing
  (category, model_key, display_name, base_cost_per_unit, cost_unit, billing_unit, min_billable_units,
   provider, generator_type,
   quality_480p_multiplier, quality_720p_multiplier, quality_1080p_multiplier, quality_1440p_multiplier, quality_4k_multiplier,
   audio_multiplier, is_active, is_free)
VALUES
  ('video', 'happyhorse-1.1', 'HappyHorse 1.1', 0.140000, 'second', 'sec', 3, 'happyhorse', 'video', 0.50, 1.00, 1.29, 1.29, 1.29, 1.0, true, false)
ON CONFLICT (model_key) DO UPDATE SET
  base_cost_per_unit        = EXCLUDED.base_cost_per_unit,
  display_name              = EXCLUDED.display_name,
  quality_1080p_multiplier  = EXCLUDED.quality_1080p_multiplier,
  updated_at                = now(),
  is_free                   = false,
  is_active                 = true;
`;

test('a file that only upserts rows is looked for by each row key and the values it writes', () => {
  assert.deepEqual(migrationChecks(HAPPYHORSE), [], 'no schema object in it');
  const [row, ...more] = upsertChecks(HAPPYHORSE);
  assert.equal(more.length, 0);
  assert.equal(row?.label, "row public.model_pricing (model_key = 'happyhorse-1.1')");
  assert.deepEqual(row?.match, [
    ['model_key', "'happyhorse-1.1'"],
    ['base_cost_per_unit', '0.140000'],
    ['display_name', "'HappyHorse 1.1'"],
    ['quality_1080p_multiplier', '1.29'],
    ['is_free', 'false'],
    ['is_active', 'true'],
  ], 'now() is not a value that can be looked for');
  assert.equal(checksSql(row === undefined ? [] : [row]),
    `select (exists(select 1 from "public"."model_pricing" where "model_key" is not distinct from 'happyhorse-1.1' and "base_cost_per_unit" is not distinct from 0.140000 and "display_name" is not distinct from 'HappyHorse 1.1' and "quality_1080p_multiplier" is not distinct from 1.29 and "is_free" is not distinct from false and "is_active" is not distinct from true)) as c0`);
  // Several rows, a composite key, a comma and a quote inside a value.
  const two = upsertChecks(`INSERT INTO t (a, b, note) VALUES ('x', 1, 'one, it''s'), ('y', 2, lower('Z')) ON CONFLICT (a, b) DO NOTHING;`);
  assert.deepEqual(two.map((c) => c.label), ["row public.t (a = 'x', b = 1)", "row public.t (a = 'y', b = 2)"]);
  assert.deepEqual(two[1]?.match, [['a', "'y'"], ['b', '2']], 'DO NOTHING: the key alone');
  // Anything it cannot be sure of is not confirmed by rows.
  for (const sql of [
    "INSERT INTO t (a) VALUES ('x') ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b WHERE t.b < 2;",
    "INSERT INTO t (a, b) VALUES ('x', 1) ON CONFLICT (a) DO UPDATE SET b = t.b + 1;",
    "INSERT INTO t (a) VALUES (now()) ON CONFLICT (a) DO NOTHING;",
    "INSERT INTO t (a) VALUES (NULL) ON CONFLICT (a) DO NOTHING;",
    "INSERT INTO t (a) VALUES ('x') ON CONFLICT DO NOTHING;",
    "INSERT INTO t (a) VALUES ('x');",
    "INSERT INTO t (a) SELECT a FROM u ON CONFLICT (a) DO NOTHING;",
    "INSERT INTO t (a) VALUES ('x') ON CONFLICT (a) DO NOTHING; UPDATE t SET b = 1;",
    "INSERT INTO t (a) VALUES ('x') ON CONFLICT (a) DO NOTHING RETURNING a;",
  ]) assert.deepEqual(upsertChecks(sql), [], sql);
  assert.equal(upsertChecks("BEGIN; INSERT INTO t (a) VALUES ('x') ON CONFLICT (a) DO NOTHING; COMMIT;").length, 1);
  assert.ok(row !== undefined);
  assert.equal(changesAgain("UPDATE public.model_pricing SET base_cost_per_unit = 0.2 WHERE model_key = 'happyhorse-1.1';", row), true, 'repriced later');
  assert.equal(changesAgain("UPDATE public.model_pricing SET base_cost_per_unit = 0.2 WHERE model_key = 'ltx-2-5-pro';", row), false, 'another row');
});

test('an upsert-only migration ships green by its rows; a missing row names its key; a mixed file is judged by its objects', async () => {
  const r = await shipped({ 'supabase/migrations/20261106100000_happyhorse_1_1_pricing.sql': HAPPYHORSE });
  const there = reader({}, { c0: true });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, there), { kind: 'in', checked: ["row public.model_pricing (model_key = 'happyhorse-1.1')"] });
  assert.match(there.asked[0] ?? '', /from "public"\."model_pricing" where "model_key" is not distinct from 'happyhorse-1\.1'/);
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { c0: false })),
    { kind: 'not-yet', missing: "migration 20261106100000_happyhorse_1_1_pricing.sql: row public.model_pricing (model_key = 'happyhorse-1.1') is not on Stvorio DB" });
  const landed = { root: r.dir, where: r.dir, target: 'development' };
  assert.deepEqual(await measureProduction(landed, r.tip, [], undefined, [BACKEND], reader({}, { c0: true })), { kind: 'in', branch: 'main', checked: ["row public.model_pricing (model_key = 'happyhorse-1.1')"] });
  // INSERT beside ALTER: only the column is looked for, never the row.
  const mixed = await shipped({ 'supabase/migrations/20261106110000_m.sql': "ALTER TABLE public.t ADD COLUMN c int;\nINSERT INTO public.t (a) VALUES ('x') ON CONFLICT (a) DO NOTHING;" });
  const asked = reader({}, { c0: true });
  assert.deepEqual(await backendInProduction(mixed.dir, mixed.brought, 'main', mixed.changed, BACKEND, asked), { kind: 'in' });
  assert.doesNotMatch(asked.asked[0] ?? '', /is not distinct from/);
});

test('a migration that only writes rows is confirmed by the check its manifest declares', async () => {
  const file = 'supabase/migrations/20261219120000_pricing.sql';
  const manifest = 'ship/changes/pricing.json';
  const sql = "select exists (select 1 from public.t where a = 'x') as present";
  const work = (check: string) => shipped({
    [file]: "INSERT INTO public.t (a) SELECT a FROM public.u ON CONFLICT (a) DO NOTHING;",
    [manifest]: JSON.stringify({ migrations: [{ file, object_check: { sql: check } }] }),
  });
  const r = await work(sql);
  const there = reader({}, { present: true });
  assert.deepEqual(await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, there), { kind: 'in', checked: [`20261219120000_pricing.sql by its own check in ${manifest}`] });
  assert.deepEqual(there.asked, [sql]);
  assert.equal((await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, { present: false }))).kind, 'not-yet');
  assert.equal((await backendInProduction(r.dir, r.brought, 'main', r.changed, BACKEND, reader({}, {}))).kind, 'unknown');
  // Anything but one SELECT is never sent.
  const bad = await work('select 1 as present; delete from public.t');
  const asked = reader({}, { present: true });
  assert.equal((await backendInProduction(bad.dir, bad.brought, 'main', bad.changed, BACKEND, asked)).kind, 'unknown');
  assert.deepEqual(asked.asked, []);
});

test('backendReader keeps an answer a minute and turns a failed child into a reason', async () => {
  let now = 0;
  let calls = 0;
  const read = backendReader(async (_b, mode) => {
    calls++;
    return mode === 'functions' ? { ok: true, functions: [{ slug: 'gen', updatedAt: 5 }] } : { ok: false, error: '401' };
  }, () => now);
  assert.deepEqual(await read.functions(BACKEND), new Map([['gen', 5]]));
  await read.functions(BACKEND);
  assert.equal(calls, 1);
  now += 61_000;
  await read.functions(BACKEND);
  assert.equal(calls, 2);
  assert.deepEqual(await read.query(BACKEND, 'select 1'), { why: 'the database was not read: 401' });
});
