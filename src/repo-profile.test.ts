import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveProfile, parseProfile, readRepoProfile } from './repo-profile.ts';

const ID = 'd0005fe1-5916-47c8-b545-5bd9490b3995';

test('senka.json is read; a broken one throws instead of reading as "no sites"', () => {
  const p = parseProfile(JSON.stringify({ sites: [{ name: 'Gledao', shipId: 'review', paths: ['apps/review/'], version: 'https://gledao.com/build-info.json', netlifySiteId: ID, deploy: 'npm run deploy:review' }] }));
  assert.equal(p.source, 'file');
  assert.deepEqual(p.sites[0], { name: 'Gledao', shipId: 'review', paths: ['apps/review/'], except: [], version: 'https://gledao.com/build-info.json', netlifySiteId: ID, deploy: 'npm run deploy:review' });
  assert.throws(() => parseProfile('{}'), /sites/);
  assert.throws(() => parseProfile(JSON.stringify({ sites: [{ version: 'http://x' }] })), /https/);
  assert.throws(() => parseProfile(JSON.stringify({ sites: [{ shipId: 'review' }, { shipId: 'review' }] })), /unique/);
  assert.throws(() => parseProfile(JSON.stringify({ sites: [{ shipId: 'Review site' }] })), /planner site key/);
  assert.deepEqual(p.backends, [], 'no backends listed: none');
});

test('senka.json backends: a Supabase project and its vault key name, checked before they reach a command line', () => {
  const b = { name: 'Stvorio', supabaseProject: 'gkaphrfttecamzkjcxjy', tokenKey: 'SUPABASE_ACCESS_TOKEN', migrations: 'supabase/migrations/', functions: 'supabase/functions/' };
  assert.deepEqual(parseProfile(JSON.stringify({ sites: [], backends: [b] })).backends, [b]);
  assert.throws(() => parseProfile(JSON.stringify({ sites: [], backends: [{ supabaseProject: 'nope', tokenKey: 'X' }] })), /project ref/);
  assert.throws(() => parseProfile(JSON.stringify({ sites: [], backends: [{ supabaseProject: 'gkaphrfttecamzkjcxjy', tokenKey: 'X; rm' }] })), /vault key/);
});

test('no senka.json: a Netlify link folder is one site Netlify builds; none = no site', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rp-'));
  assert.deepEqual(deriveProfile(dir), { sites: [], backends: [], source: 'derived' });
  await mkdir(join(dir, '.netlify'));
  await writeFile(join(dir, '.netlify', 'state.json'), JSON.stringify({ siteId: ID }));
  const p = await readRepoProfile(dir);
  assert.equal(p.source, 'derived');
  assert.deepEqual(p.sites.map((s) => [s.netlifySiteId, s.deploy, s.version]), [[ID, 'netlify-build', null]]);
});
