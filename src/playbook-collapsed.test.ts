/**
 * Categories in the Playbooks tree start CLOSED when the panel loads (owner's
 * request, 2026-10-14). Before, every category was open by default and the
 * tree grew with every Playbook added.
 *
 * The panel's own renderPlaybooks (web/app.js) is run here against a tiny
 * fake DOM, so the test measures what rows are drawn, not how the code reads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface FakeEl {
  dataset: Record<string, string>;
  tag: string;
  className: string;
  textContent: string;
  title: string;
  style: Record<string, string>;
  children: FakeEl[];
  onclick: ((ev?: { stopPropagation(): void }) => void) | null;
  classList: { add(c: string): void };
  append(...els: FakeEl[]): void;
  replaceChildren(): void;
  setAttribute(k: string, v: string): void;
}

function el(tag: string): FakeEl {
  const e: FakeEl = {
    tag,
    className: '',
    textContent: '',
    title: '',
    style: {},
    dataset: {},
    children: [],
    onclick: null,
    classList: { add: (c: string) => { e.className = `${e.className} ${c}`.trim(); } },
    append: (...els: FakeEl[]) => { e.children.push(...els); },
    replaceChildren: () => { e.children = []; },
    setAttribute: () => {},
  };
  return e;
}

interface Pb { id: string; name: string; parent: string | null; workDir?: string }

async function panel(playbooks: Pb[]) {
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  const from = src.indexOf('\n  function playbookChildren(');
  const to = src.indexOf('\n  async function loadPlaybooks(', from);
  assert.ok(from !== -1 && to !== -1, 'the Playbooks tree functions are found in app.js');

  // The initial state is read from app.js itself, so a default that flips
  // back to "open" is caught here.
  const decl = /playbookExpanded: (new Set\(\))/.exec(src);
  assert.ok(decl !== null, 'the panel keeps a set of OPENED categories');

  const host = el('div');
  const state = { playbooks, playbooksProblem: null, playbookFilter: '', playbookExpanded: new Set<string>(), repoCwd: '.' };
  const document = { createElement: el };
  const run = new Function(
    'state', 'document', '$', 'pickedRepo', 'openPlaybookRow', 'newPlaybook',
    `${src.slice(from, to)}\nreturn renderPlaybooks;`,
  );
  const render = run(state, document, () => host, () => '.', () => {}, () => {}) as () => void;
  render();
  const rows = () => host.children
    .filter((r) => r.className.includes('fo-playbook-row'))
    .map((r) => r.children.find((c) => c.className === 'fo-playbook-name')?.textContent ?? '');
  const row = (name: string) => host.children.find((r) => r.children.some((c) => c.textContent === name))!;
  return { state, render, rows, row };
}

const tree: Pb[] = [
  { id: 'm', name: 'Marketing', parent: null },
  { id: 't', name: 'TikTok', parent: 'm' },
  { id: 'y', name: 'YouTube', parent: 'm' },
  { id: 'r', name: 'Repo', parent: null, workDir: 'C:/repo' },
  { id: 'r1', name: 'Bugovi', parent: 'r' },
];

test('every category is closed when the panel loads: only the roots are drawn', async () => {
  const p = await panel(tree);
  assert.deepEqual(p.rows(), ['Marketing', 'Repo']);
  const arrow = p.row('Marketing').children[0]!;
  assert.equal(arrow.dataset['i'], 'chevron-right', 'a closed category shows the closed arrow');
});

test('a click on a category opens it, a second click closes it again', async () => {
  const p = await panel(tree);
  p.row('Marketing').onclick!();
  assert.deepEqual(p.rows(), ['Marketing', 'TikTok', 'YouTube', 'Repo']);
  assert.equal(p.row('Marketing').children[0]!.dataset['i'], 'chevron-down');

  p.row('Marketing').onclick!();
  assert.deepEqual(p.rows(), ['Marketing', 'Repo']);
});

test('the arrow of a category that opens a session itself still opens the category', async () => {
  const p = await panel(tree);
  p.row('Repo').children[0]!.onclick!({ stopPropagation() {} });
  assert.deepEqual(p.rows(), ['Marketing', 'Repo', 'Bugovi']);
});

test('a search shows matches inside closed categories', async () => {
  const p = await panel(tree);
  p.state.playbookFilter = 'tik';
  p.render();
  assert.deepEqual(p.rows(), ['Marketing', 'TikTok']);
  p.state.playbookFilter = '';
  p.render();
  assert.deepEqual(p.rows(), ['Marketing', 'Repo'], 'clearing the search closes them again');
});

test('a sub-playbook made under a closed category opens that category', async () => {
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  const at = src.indexOf('\n  function newPlaybook(');
  const body = src.slice(at, src.indexOf('\n  async function startSessionFromPlaybook(', at));
  const add = body.indexOf('if (parent) state.playbookExpanded.add(parent);');
  assert.ok(add !== -1, 'the parent is opened');
  assert.ok(add < body.indexOf('await loadPlaybooks();'), 'before the tree is redrawn');
});
