import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installCommand } from './daemon.ts';

const has = (...files: string[]) => (f: string) => files.includes(f);

test('a pnpm repository installs with pnpm, never leaving a package-lock.json behind', () => {
  assert.equal(installCommand(has('pnpm-lock.yaml')), 'pnpm install --frozen-lockfile');
});

test('an npm repository keeps npm ci, and one with no lockfile npm install', () => {
  assert.equal(installCommand(has('package-lock.json')), 'npm ci --no-audit --no-fund');
  assert.equal(installCommand(has()), 'npm install --no-audit --no-fund');
});
