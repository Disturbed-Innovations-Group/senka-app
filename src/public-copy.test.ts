/**
 * The public copy (public-copy.ts): what is left out really is left out, a
 * planted secret is found by rule and line, and what is meant to ship (the
 * publishable anon key, a placeholder path) is not mistaken for one.
 *
 * Every "secret" here is assembled at run time: a literal one in this file
 * would be found in the real copy, which this file is part of.
 */

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { exportTree, isExcluded, newlyListed, PUBLIC_EXCLUDE, publicTip, publish, scanText, scanTree, type Finding } from './public-copy.ts';
import { checkForUpdate } from './self-update.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const jwt = (role: string): string =>
  [Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'), Buffer.from(JSON.stringify({ iss: 'supabase', role })).toString('base64url'), 'signature-signature'].join('.');
const GH_TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const HOME = ['C:', 'Users', 'Realperson', 'senka'].join('\\');

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'senka-public-copy-'));
  roots.push(dir);
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@senka.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  git('init', '-q');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git('add', '--', ...Object.keys(files));
  git('commit', '-q', '-m', 'fixture');
  return dir;
}

describe('scanText', () => {
  it('names a secret by rule and line, and never by value', () => {
    const found = scanText('a.ts', `const ok = 1;\nconst t = '${GH_TOKEN}';\n`);
    assert.deepEqual(found, [{ file: 'a.ts', line: 2, kind: 'secret', rule: 'GitHub token' }]);
    assert.ok(!JSON.stringify(found).includes(GH_TOKEN));
  });

  it('refuses a service-role key and any other signed token, but not the anon key that ships in every client', () => {
    assert.deepEqual(scanText('c.ts', `key: '${jwt('anon')}'`), []);
    assert.deepEqual(scanText('c.ts', `key: '${jwt('service_role')}'`).map((f) => f.rule), ['Supabase service-role key']);
    assert.deepEqual(scanText('c.ts', `token: '${jwt('authenticated')}'`).map((f) => f.kind), ['secret']);
    assert.deepEqual(scanText('c.ts', "key: 'sb_publishable_6wXJ1WeQtBEykYgPNR47lw_jHoMNZ1O'"), [], 'a publishable key is public by design');
  });

  it('lists a real home folder, email and server address as personal, and leaves placeholders alone', () => {
    const kinds = (text: string): string[] => scanText('d.md', text).map((f) => f.kind);
    assert.deepEqual(kinds(`cd ${HOME}`), ['personal']);
    assert.deepEqual(kinds(['C:', 'Users', 'you', 'senka'].join('\\')), []);
    assert.deepEqual(kinds(['someone', 'gmail.com'].join('@')), ['personal']);
    assert.deepEqual(kinds('me@senka.test, a@example.com, git@github.com:org/repo.git'), []);
    assert.deepEqual(kinds(['http://100', '101', '102', '103:8080'].join('.')), ['address']);
    assert.deepEqual(kinds('http://127.0.0.1:7777 and 192.168.1.10 and version 2.1.280.0'), []);
  });
});

describe('exportTree + scanTree', () => {
  it('writes the tree without what is excluded, finds what was planted, and leaves the repository as it was', () => {
    const repo = repoWith({
      'src/app.ts': 'export const answer = 42;\n',
      'private/render.txt': `not for anyone: ${GH_TOKEN}\n`,
      'draft.md': 'a draft\n',
      'docs/setup.md': `first line\nrun it from ${HOME}\n`,
      'config/.env': 'NAME=value\n',
      'scripts/deploy.sh': `curl -H "Authorization: Bearer ${GH_TOKEN}" https://example.com\n`,
      // Not text (a NUL in it): read all the same.
      'web/icon.bin': `\u0000\u0001PNG ${GH_TOKEN}\u0000`,
    });
    const out = join(mkdtempSync(join(tmpdir(), 'senka-public-out-')), 'copy');
    roots.push(join(out, '..'));

    const made = exportTree(repo, 'HEAD', out, ['private/', 'draft.md']);
    assert.deepEqual({ files: made.files, excluded: made.excluded }, { files: 5, excluded: 2 });
    assert.ok(existsSync(join(out, 'src', 'app.ts')));
    assert.ok(!existsSync(join(out, 'private')), 'an excluded folder never reaches the copy');
    assert.ok(!existsSync(join(out, 'draft.md')));
    assert.ok(!existsSync(join(out, '.git')), 'no history travels: the copy is files only');

    const found = scanTree(out).sort((a, b) => a.file.localeCompare(b.file));
    assert.deepEqual(found, [
      { file: 'config/.env', line: 0, kind: 'secret', rule: 'a file that must not be in a repository' },
      { file: 'docs/setup.md', line: 2, kind: 'personal', rule: 'home folder of "Realperson"' },
      { file: 'scripts/deploy.sh', line: 1, kind: 'secret', rule: 'GitHub token' },
      { file: 'web/icon.bin', line: 1, kind: 'secret', rule: 'GitHub token' },
    ]);

    const status = spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.equal(status.stdout, '', 'the export used an index of its own');
  });

  it("the real exclude list keeps working material and the owner's server side out, and lets the code through", () => {
    const serverSide = ['cloud/supabase/migrations/20260929120000_team_cloud.sql', 'cloud/web/index.html', 'cloud/verify/fly.toml', 'fly.toml', 'Dockerfile', 'Dockerfile.hub', 'scripts/hub-deploy.sh', 'scripts/gateway-secrets.ps1'];
    for (const p of ['cheese-blocking/reskin_final_1080p.mp4', 'storyboard/a.blend', '.senka-tmp/x.mjs', 'storm_prompt.txt', '.claude/skills/hypergram-animation/SKILL.md', ...serverSide]) {
      assert.ok(isExcluded(p), `${p} stays private`);
    }
    for (const p of ['src/cloud.ts', 'src/hub.ts', 'src/cloud-worker.ts', 'config/copilot-bridge.json', 'kit/room/stvorio-image/SKILL.md', '.claude/skills/prompt-editor/SKILL.md', 'storyboard.md', 'runners/box/Dockerfile', 'scripts/install.ps1', 'scripts/install-linux-box.ps1', 'cloud/verify/worker.mjs', 'LICENSE']) {
      assert.ok(!isExcluded(p), `${p} is part of the public copy`);
    }
    assert.ok(PUBLIC_EXCLUDE.every((e) => !e.startsWith('src/')), 'code is never excluded');
  });
});

function gitIn(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@senka.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

describe('publish', () => {
  it('puts each release on top of the last: an installed copy updates by a plain fast-forward, with no sign-in and no private commit', async () => {
    const repo = repoWith({ 'src/app.ts': 'export const v = 1;\n', 'private/notes.txt': 'not for anyone\n' });
    const base = mkdtempSync(join(tmpdir(), 'senka-public-remote-'));
    roots.push(base);
    // The public repository: a folder stands in for the address, so nothing here needs a sign-in -- as nothing will there.
    const pub = join(base, 'public.git');
    assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', pub]).status, 0);
    const release = (n: number): string | null =>
      publish(repo, exportTree(repo, 'HEAD', join(base, `copy-${n}`), ['private/']).tree, pub, publicTip(repo, pub), `Senka ${n}`);

    const first = release(1);
    assert.ok(first !== null, 'an empty public repository takes the first publication');
    const installed = join(base, 'installed');
    assert.equal(spawnSync('git', ['clone', '-q', pub, installed]).status, 0);
    assert.ok(existsSync(join(installed, 'src', 'app.ts')));
    assert.ok(!existsSync(join(installed, 'private')), 'what is left out is not in the public repository');
    assert.equal((await checkForUpdate(installed)).state, 'current');
    assert.equal(release(2), null, 'the same copy again is not a release');

    writeFileSync(join(repo, 'src', 'app.ts'), 'export const v = 2;\n');
    gitIn(repo, 'add', '--', 'src/app.ts');
    gitIn(repo, 'commit', '-q', '-m', 'next');
    const second = release(3);
    assert.ok(second !== null);
    const offered = await checkForUpdate(installed);
    assert.equal(offered.state === 'available' && offered.behind, 1, `the installed copy is offered the release (${JSON.stringify(offered)})`);
    gitIn(installed, 'pull', '-q', '--ff-only');
    assert.equal(gitIn(installed, 'rev-parse', 'HEAD'), second);
    assert.equal((await checkForUpdate(installed)).state, 'current');

    assert.equal(gitIn(pub, 'rev-list', '--count', 'main'), '2', 'one commit per release');
    assert.notEqual(spawnSync('git', ['-C', pub, 'cat-file', '-e', gitIn(repo, 'rev-parse', 'HEAD')]).status, 0, 'no private commit travelled');
    assert.equal(gitIn(pub, 'log', '-1', '--format=%an <%ae> | %cn <%ce>', 'main'), 'Senka <senka@noreply.invalid> | Senka <senka@noreply.invalid>', 'not signed with the identity of whoever ran it');
    assert.equal(gitIn(repo, 'status', '--porcelain'), '', 'the private repository is as it was');
  });

  it('newlyListed names what the public copy does not show yet, by file and rule, never by value', () => {
    const f = (file: string, rule: string, kind: Finding['kind'] = 'personal'): Finding => ({ file, line: 1, kind, rule });
    const shown = [f('a.md', 'email address'), f('b.ts', 'network address', 'address')];
    assert.deepEqual(newlyListed(shown, shown), []);
    assert.deepEqual(newlyListed([...shown, f('a.md', 'email address'), f('c.md', 'home folder of "x"'), f('k.ts', 'GitHub token', 'secret')], shown), ['a.md  email address', 'c.md  home folder of "x"']);
    assert.deepEqual(newlyListed([], shown), [], 'a detail that went away is nobody\'s to accept');
    assert.deepEqual(newlyListed(shown, []), ['a.md  email address', 'b.ts  network address'], 'the first publication: everything listed is new');
  });
});
