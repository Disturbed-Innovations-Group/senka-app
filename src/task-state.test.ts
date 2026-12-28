/**
 * One task across several repositories (owner, 2026-10-27): the task is only
 * as far as its slowest repository, and a line never shows green while one of
 * them lags. Any repositories, any number -- names here are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateLine, taskState, type BranchState, type TaskRepo } from './branch-state.ts';
import { multiRepoRule, withWorkFolder } from './agent-loop.ts';

const repo = (label: string, state: BranchState, untouched = false): TaskRepo => ({ label, state, line: stateLine(state), untouched });

test('one repository moved forward, the other not: not green, the lagging one is named', () => {
  const t = taskState([repo('app', 'on-main'), repo('api', 'in-development')]);
  assert.equal(t.state, 'in-development', 'the slowest repository leads');
  assert.equal(t.partial, true);
  assert.equal(t.line.warn, true, 'never green while a repository lags');
  assert.match(t.line.text, /behind: api\./);
  assert.match(t.line.text, /app: On main/);
  assert.match(t.line.text, /api: Everything is in development, waiting for Ship it\./);
});

test('both repositories moved forward: green, both listed', () => {
  const t = taskState([repo('app', 'on-main'), repo('api', 'on-main')]);
  assert.equal(t.state, 'on-main');
  assert.equal(t.partial, false);
  assert.equal(t.line.warn, false);
  assert.doesNotMatch(t.line.text, /behind:/);
  assert.match(t.line.text, /^app: On main.* · api: On main/);
});

test('three repositories: any one behind holds the task back', () => {
  const t = taskState([repo('a', 'live'), repo('b', 'on-main'), repo('c', 'committed')]);
  assert.equal(t.state, 'committed');
  assert.equal(t.partial, true);
  assert.match(t.line.text, /behind: c\./);
});

test('a repository this session never changed is listed, never claimed as waiting, never holds the task', () => {
  const t = taskState([repo('app', 'on-main', true), repo('api', 'in-development')]);
  assert.equal(t.state, 'in-development');
  assert.equal(t.partial, false);
  assert.match(t.line.text, /^app: this session has no changes here\. · api: Everything is in development/);
});

test('a single repository keeps its own line unchanged', () => {
  const t = taskState([repo('app', 'live')]);
  assert.deepEqual(t.line, stateLine('live'));
  assert.equal(t.partial, false);
});

test('the worker is told the multi-repository rule only when the task has another repository', () => {
  assert.doesNotMatch(withWorkFolder('S', '/w'), /also works in/);
  const told = withWorkFolder('S', '/w', ['/x/api-wt/s1']);
  assert.match(told, /also works in: \/x\/api-wt\/s1/);
  assert.match(multiRepoRule(['/r']), /never say the work is done, merged, shipped or in production while any repository of the task is behind/);
});
