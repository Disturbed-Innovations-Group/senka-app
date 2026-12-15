import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

test('Senka Setup carries the two setup scripts it runs, and they exist', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'installer', 'package.json'), 'utf8'));
  const carried = pkg.build.extraResources.map((r: { from: string }) => r.from);
  assert.deepEqual(carried.sort(), ['../Senka-Setup.cmd', '../Senka-Setup.command']);
  for (const f of carried) assert.ok(existsSync(join(root, 'installer', f)), f);
  const main = readFileSync(join(root, 'installer', 'main.js'), 'utf8');
  assert.match(main, /Senka-Setup\.cmd/);
  assert.match(main, /Senka-Setup\.command/);
});

test('the Senka Setup workflow is unsigned and uses no secret', () => {
  const wf = readFileSync(join(root, '.github', 'workflows', 'senka-setup.yml'), 'utf8');
  assert.doesNotMatch(wf, /secrets\./);
  assert.match(wf, /codesign --force --deep --sign - /, 'the Mac app gets an ad-hoc signature');
  assert.equal(JSON.parse(readFileSync(join(root, 'installer', 'package.json'), 'utf8')).build.mac.identity, null);
});
