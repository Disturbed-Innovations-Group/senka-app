/**
 * Team skills on disk: the mirror (add / replace / delete, other teams' folders,
 * names that would be paths), the refusal to mirror into a folder that is not
 * ours, the 'team' source's place at the bottom of the skill index, and
 * writeSkill's refusal to write into the synced folder. Offline: no cloud.
 */

import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { CloudError, type TeamSkillRow } from './cloud.ts';
import { buildSkillIndex, cachedSkillIndex, resetSkillCache, TEAM_SKILLS_MARKER, writeSkill } from './skills.ts';
import { syncTeamSkillsDir, TeamSkills, unavailableReason } from './team-skills.ts';

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
async function temp(): Promise<string> {
  const r = await mkdtemp(join(tmpdir(), 'senka-team-skills-'));
  roots.push(r);
  return r;
}

const TEAM = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const row = (name: string, body: string): TeamSkillRow => ({ name, body, published_by: null, updated_at: '2026-10-04T00:00:00Z' });
const md = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n\nbody of ${name}\n`;

describe('syncTeamSkillsDir', () => {
  it('adds, replaces and deletes so the folder matches the table', async () => {
    const root = join(await temp(), 'team-skills');
    const first = await syncTeamSkillsDir(root, TEAM, [row('ship-it', md('ship-it', 'v1')), row('review', md('review', 'r'))]);
    assert.deepEqual([...first.written].sort(), ['review', 'ship-it']);
    assert.ok((await stat(join(root, TEAM_SKILLS_MARKER))).isFile(), 'the marker claims the folder');

    const second = await syncTeamSkillsDir(root, TEAM, [row('ship-it', md('ship-it', 'v2')), row('review', md('review', 'r'))]);
    assert.deepEqual(second.written, ['ship-it']);
    assert.deepEqual(second.unchanged, ['review']);
    assert.match(await readFile(join(root, TEAM, 'ship-it', 'SKILL.md'), 'utf8'), /description: v2/);

    const third = await syncTeamSkillsDir(root, TEAM, [row('ship-it', md('ship-it', 'v2'))]);
    assert.deepEqual(third.removed, ['review']);
    assert.deepEqual(await readdir(join(root, TEAM)), ['ship-it']);
  });

  it('refuses a name that would be a path, and writes nothing for it', async () => {
    const base = await temp();
    const root = join(base, 'team-skills');
    const r = await syncTeamSkillsDir(root, TEAM, [
      row('../escape', 'x'),
      row('..\\escape', 'x'),
      row('Upper', 'x'),
      row(' padded', 'x'),
      row('fine', md('fine', 'ok')),
    ]);
    assert.deepEqual(r.written, ['fine']);
    assert.deepEqual(r.skipped.map((s) => s.name), ['../escape', '..\\escape', 'Upper', ' padded']);
    assert.deepEqual((await readdir(base)).sort(), ['team-skills'], 'nothing landed beside the root');
    assert.deepEqual(await readdir(join(root, TEAM)), ['fine']);
  });

  it('switching teams removes the old team folder; no team empties the root', async () => {
    const root = join(await temp(), 'team-skills');
    await syncTeamSkillsDir(root, OTHER, [row('old', md('old', 'o'))]);
    const r = await syncTeamSkillsDir(root, TEAM, [row('new', md('new', 'n'))]);
    assert.deepEqual(r.removed, [`${OTHER}/*`]);
    await syncTeamSkillsDir(root, null, []);
    assert.deepEqual((await readdir(root)).filter((n) => !n.startsWith('.')), []);
  });

  it('refuses to mirror into a non-empty folder it did not create', async () => {
    const root = await temp();
    await writeFile(join(root, 'precious.txt'), 'keep me');
    await assert.rejects(syncTeamSkillsDir(root, TEAM, []), /not created by the team skills sync/);
    assert.equal(await readFile(join(root, 'precious.txt'), 'utf8'), 'keep me');
  });

  it('a stamp the disk refuses is recorded in failed, never thrown over the sync result', async () => {
    const root = join(await temp(), 'team-skills');
    await syncTeamSkillsDir(root, TEAM, []);
    // `.synced` as a DIRECTORY: the stamp's rename onto it fails.
    await mkdir(join(root, '.synced', 'x'), { recursive: true });
    const r = await syncTeamSkillsDir(root, TEAM, [row('one', md('one', 'o'))]);
    assert.deepEqual(r.written, ['one']);
    assert.deepEqual(r.failed.map((f) => f.name), ['.synced']);
  });
});

describe('the team source in the skill index', () => {
  it('is the lowest precedence: a user skill of the same name shadows it, and the index says so', async () => {
    const base = await temp();
    const paths = {
      userSkillsDir: join(base, 'skills'),
      claudeSettingsPath: join(base, 'settings.json'),
      installedPluginsPath: join(base, 'installed.json'),
      teamSkillsDir: join(base, 'team-skills'),
    };
    await mkdir(join(paths.userSkillsDir, 'ship-it'), { recursive: true });
    await writeFile(join(paths.userSkillsDir, 'ship-it', 'SKILL.md'), md('ship-it', 'mine'));
    await syncTeamSkillsDir(paths.teamSkillsDir, TEAM, [row('ship-it', md('ship-it', 'team')), row('team-only', md('wrong-frontmatter-name', 'team'))]);

    const index = await buildSkillIndex(paths);
    const byName = new Map(index.entries.map((e) => [e.name, e]));
    assert.equal(byName.get('ship-it')?.source, 'user');
    assert.equal(byName.get('ship-it')?.description, 'mine');
    // Named by its folder, not by frontmatter someone else wrote.
    assert.equal(byName.get('team-only')?.source, 'team');
    assert.ok(index.skipped.some((s) => /team skill "ship-it" is shadowed by your user skill/.test(s.why)));
  });

  it('a sync that changes a SKILL.md invalidates the cached index', async () => {
    resetSkillCache();
    const base = await temp();
    const paths = { userSkillsDir: join(base, 'skills'), claudeSettingsPath: join(base, 's.json'), installedPluginsPath: join(base, 'i.json'), teamSkillsDir: join(base, 'team-skills') };
    await syncTeamSkillsDir(paths.teamSkillsDir, TEAM, [row('a', md('a', 'first'))]);
    assert.equal((await cachedSkillIndex(paths)).entries.find((e) => e.name === 'a')?.description, 'first');
    // Directory mtimes have coarse resolution on some filesystems.
    await new Promise((r) => setTimeout(r, 30));
    await syncTeamSkillsDir(paths.teamSkillsDir, TEAM, [row('a', md('a', 'second'))]);
    assert.equal((await cachedSkillIndex(paths)).entries.find((e) => e.name === 'a')?.description, 'second');
  });

  it('writeSkill refuses the synced folder, at its root and inside a team folder', async () => {
    const root = join(await temp(), 'team-skills');
    await syncTeamSkillsDir(root, TEAM, []);
    for (const dir of [root, join(root, TEAM)]) {
      const r = await writeSkill(dir, 'sneaky', 'd', 'b', false);
      assert.equal(r.ok, false);
      assert.match((r as { error: string }).error, /synced team skills folder/);
    }
    await assert.rejects(stat(join(root, TEAM, 'sneaky')));
  });
});

describe('TeamSkills', () => {
  const signedIn = { signedIn: true, teamId: TEAM };

  it('maps the unavailable reasons', async () => {
    assert.equal(unavailableReason(new CloudError('x', 404, 'PGRST202')), 'schema');
    assert.equal(unavailableReason(new CloudError('x', 404, '42P01')), 'schema');
    assert.equal(unavailableReason(new CloudError('x', 404, 'PGRST205')), 'schema');
    assert.equal(unavailableReason(new CloudError('x', 404)), null, 'a bare 404 (wrong URL) is not "schema"');
    assert.equal(unavailableReason(new CloudError('could not reach the cloud: x', 0)), 'offline');
    assert.equal(unavailableReason(new CloudError('create or join a team first', 409)), 'no-team');
    assert.equal(unavailableReason(new CloudError('sign in to the cloud first', 401)), 'no-team');
    assert.equal(unavailableReason(new CloudError('the cloud sign-in expired; sign in again', 401)), null, 'an expired sign-in must be seen');
    assert.equal(unavailableReason(new CloudError('only the owner or an admin can publish', 400, '42501')), null);

  });

  it('logs each unavailable reason once, and again after a good sync in between', async () => {
    const lines: string[] = [];
    let mode: 'schema' | 'offline' | 'ok' = 'schema';
    const ts = new TeamSkills({
      root: join(await temp(), 'team-skills'),
      cloud: {
        status: () => signedIn,
        listTeamSkills: () =>
          mode === 'ok'
            ? Promise.resolve([])
            : Promise.reject(mode === 'schema' ? new CloudError('missing', 404, 'PGRST205') : new CloudError('could not reach', 0)),
      },
      log: (l) => lines.push(l),
    });
    assert.deepEqual(await ts.sync(), { available: false, reason: 'schema' });
    assert.deepEqual(await ts.sync(), { available: false, reason: 'schema' });
    assert.equal(lines.length, 1, 'same reason twice: one line');
    mode = 'offline';
    await ts.sync();
    assert.equal(lines.length, 2, 'a different reason is said');
    mode = 'ok';
    await ts.sync();
    mode = 'schema';
    await ts.sync();
    assert.equal(lines.length, 3, 'after a good sync the old reason is said again');
  });

  it('no team SELECTED leaves the mirror alone; only a confirmed empty team list empties it', async () => {
    const root = join(await temp(), 'team-skills');
    await syncTeamSkillsDir(root, TEAM, [row('keep-me', md('keep-me', 'k'))]);
    const kept = () => readdir(join(root, TEAM));

    // Off a team the sync asks the cloud nothing: it goes by what the cloud already answered (status().teamsListed).
    let listed: number | null = 2;
    const ts = new TeamSkills({ root, cloud: { status: () => ({ signedIn: true, teamId: null, teamsListed: listed }), listTeamSkills: () => Promise.reject(new Error('not called')) }, log: () => {} });
    assert.deepEqual(await ts.sync(), { available: false, reason: 'no-team-selected' });
    assert.deepEqual(await kept(), ['keep-me']);

    listed = null;
    assert.deepEqual(await ts.sync(), { available: false, reason: 'no-team' });
    assert.deepEqual(await kept(), ['keep-me'], 'the cloud has not answered: disk untouched');

    listed = 0;
    assert.deepEqual(await ts.sync(), { available: false, reason: 'no-team' });
    await assert.rejects(kept(), 'confirmed no team: the copies go');
  });

  it('a folder it cannot read is not "missing": the sync refuses instead of claiming it', async () => {
    const base = await temp();
    const root = join(base, 'not-a-dir');
    await writeFile(root, 'a file where the root should be');
    // stat of root/.senka-team-skills -> ENOTDIR, not ENOENT.
    await assert.rejects(syncTeamSkillsDir(root, TEAM, []), /ENOTDIR|not a directory/i);
    assert.equal(await readFile(root, 'utf8'), 'a file where the root should be');
  });

  it('one row the disk refuses does not stop the rest; no temp file left; the stamp still moves', async () => {
    const root = join(await temp(), 'team-skills');
    await syncTeamSkillsDir(root, TEAM, []);
    // SKILL.md as a DIRECTORY: rename onto it fails.
    await mkdir(join(root, TEAM, 'blocked', 'SKILL.md'), { recursive: true });
    const r = await syncTeamSkillsDir(root, TEAM, [row('blocked', md('blocked', 'b')), row('fine', md('fine', 'f'))]);
    assert.deepEqual(r.written, ['fine']);
    assert.deepEqual(r.failed.map((f) => f.name), ['blocked']);
    assert.deepEqual((await readdir(join(root, TEAM, 'blocked'))).filter((n) => n.endsWith('.tmp')), [], 'temp file removed');
    assert.equal(await readFile(join(root, '.synced'), 'utf8'), r.at);

    const lines: string[] = [];
    const ts = new TeamSkills({ root, cloud: { status: () => signedIn, listTeamSkills: async () => [row('blocked', md('blocked', 'b'))] }, log: (l) => lines.push(l) });
    const out = await ts.sync();
    assert.equal(out.available, true);
    assert.equal((ts.status()['last'] as { outcome: string }).outcome, 'partial');
    assert.ok(lines.some((l) => /could not write "blocked"/.test(l)));
  });

  it('syncFresh runs AFTER an in-flight sync, so it sees a change made meanwhile', async () => {
    let table = [row('old', md('old', 'o'))];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const ts = new TeamSkills({
      root: join(await temp(), 'team-skills'),
      cloud: {
        status: () => signedIn,
        listTeamSkills: async () => {
          calls++;
          const snapshot = table;
          if (calls === 1) await gate;
          return snapshot;
        },
      },
      log: () => {},
    });
    const first = ts.sync();
    table = [row('old', md('old', 'o')), row('new', md('new', 'n'))];
    const fresh = ts.syncFresh();
    release();
    const a = await first;
    const b = await fresh;
    assert.ok(a.available && b.available);
    assert.deepEqual(a.rows.map((r) => r.name), ['old'], 'the in-flight run read the table before the change');
    assert.deepEqual(b.rows.map((r) => r.name), ['old', 'new'], 'the fresh run sees it');
  });

  it('a record the owner gave the team lands beside the skills; a database without the table keeps the skills', async () => {
    const root = join(await temp(), 'team-skills');
    const given = { kind: 'rule' as const, name: 'prvo-zakljucak', title: 'Prvo zaključak', body: 'Prvo zaključak.', published_by: null, updated_at: '2026-12-22T00:00:00Z' };
    const ts = new TeamSkills({ root, cloud: { status: () => signedIn, listTeamSkills: async () => [row('tone', md('tone', 'd'))], listTeamKnowledge: async () => [given] } });
    await ts.sync();
    assert.deepEqual((await readdir(join(root, TEAM))).sort(), ['tim-rule-prvo-zakljucak', 'tone']);
    const down = new TeamSkills({ root, cloud: { status: () => signedIn, listTeamSkills: async () => [row('tone', md('tone', 'd'))], listTeamKnowledge: () => Promise.reject(new CloudError('db down', 500)) }, log: () => undefined });
    await down.sync();
    assert.deepEqual((await readdir(join(root, TEAM))).sort(), ['tim-rule-prvo-zakljucak', 'tone'], 'a failed read keeps the records already here');
    const old = new TeamSkills({ root: join(await temp(), 'team-skills'), cloud: { status: () => signedIn, listTeamSkills: async () => [row('tone', md('tone', 'd'))], listTeamKnowledge: () => Promise.reject(new CloudError('no table', 404, 'PGRST205')) } });
    const r = await old.sync();
    assert.ok(r.available && r.report.written.includes('tone'), 'the skills still sync');
  });

  it('not signed in: touches nothing', async () => {
    const root = join(await temp(), 'team-skills');
    const ts = new TeamSkills({ root, cloud: { status: () => ({ signedIn: false }), listTeamSkills: () => Promise.reject(new Error('must not be called')) } });
    assert.deepEqual(await ts.sync(), { available: false, reason: 'no-team' });
    await assert.rejects(stat(root));
  });

  it('a real failure is thrown to the caller, and a background sync logs it instead', async () => {
    const lines: string[] = [];
    const ts = new TeamSkills({
      root: join(await temp(), 'team-skills'),
      cloud: { status: () => signedIn, listTeamSkills: () => Promise.reject(new CloudError('boom', 500)) },
      log: (l) => lines.push(l),
    });
    await assert.rejects(ts.sync(), /boom/);
    ts.start(60_000);
    ts.stop();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(lines.some((l) => /sync failed: boom/.test(l)));
  });
});
