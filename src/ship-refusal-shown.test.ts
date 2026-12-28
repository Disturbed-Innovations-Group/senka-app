/**
 * A refused Ship it must be SEEN (owner, 2026-10-30): both refusal shapes the
 * route sends are run through the real route -- each is written to the daemon
 * log -- and the panel's real showShipRefusal is run on a minimal DOM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mergeRoute, type MergeRouteDeps } from './merge-routes.ts';
import { chooseShipBranches } from './daemon.ts';

async function refusal(over: Partial<Record<string, unknown>>, body: Record<string, unknown>) {
  let answer: { ok: boolean; error?: string } | undefined;
  const d = {
    store: { load: async () => ({ id: 'abcdef12-0000', workDir: 'C:\\repo' }) },
    queueFor: async () => null,
    hasMq: true,
    noShipPath: 'no production path here',
    repoRootOf: async () => 'C:\\repo',
    shipPlan: async () => ({
      ok: true,
      integration: 'development',
      production: 'main',
      waiting: [
        { branch: 'wip/a', tip: 'a'.repeat(40), at: '2026-10-30T10:00:00Z', carries: [] },
        { branch: 'wip/b', tip: 'b'.repeat(40), at: '2026-10-30T11:00:00Z', carries: ['wip/a'] },
      ],
    }),
    chooseShipBranches,
    body: async () => body,
    json: (_res: ServerResponse, _status: number, value: unknown) => {
      answer = value as { ok: boolean; error?: string };
      return undefined;
    },
    ...over,
  } as unknown as MergeRouteDeps;
  const logged: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
  try {
    assert.equal(await mergeRoute('/api/session/abcdef12-0000/ship-it', { method: 'POST' } as IncomingMessage, {} as ServerResponse, d), true);
  } finally {
    console.error = was;
  }
  assert.ok(answer !== undefined && answer.ok === false && typeof answer.error === 'string');
  return { error: answer.error, logged };
}

/** The panel's own showShipRefusal, run on just enough DOM to hold what it builds. */
async function shown(error: string) {
  const app = (await readFile(new URL('../web/app.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const start = app.indexOf('  function showShipRefusal(error) {');
  assert.notEqual(start, -1);
  const src = app.slice(start, app.indexOf('\n  }\n', start) + 4);
  type El = { className: string; textContent: string; attrs: Record<string, string>; dataset: Record<string, string>; kids: El[]; parent?: El; type?: string; title?: string; onclick?: unknown; setAttribute: (k: string, v: string) => void; append: (...k: El[]) => void; remove: () => void };
  const make = (): El => {
    const e: El = {
      className: '', textContent: '', attrs: {}, dataset: {}, kids: [],
      setAttribute: (k, v) => void (e.attrs[k] = v),
      append: (...k) => k.forEach((c) => { c.parent = e; e.kids.push(c); }),
      remove: () => { if (e.parent) e.parent.kids = e.parent.kids.filter((x) => x !== e); },
    };
    return e;
  };
  const page = make();
  const document = { createElement: make, addEventListener: () => undefined, removeEventListener: () => undefined };
  const root = { querySelector: () => page };
  new Function('document', 'root', `${src}\nshowShipRefusal(${JSON.stringify(error)});`)(document, root);
  const all = (e: El): El[] => [e, ...e.kids.flatMap(all)];
  const dialog = all(page).find((e) => e.attrs['role'] === 'alertdialog');
  assert.ok(dialog, 'an alertdialog is on the page');
  const text = all(dialog).map((e) => e.textContent).join(' | ');
  return text;
}

test('ship it with no production path: logged, and the panel shows NOTHING was shipped with the reason', async () => {
  const r = await refusal({ hasMq: false }, { branches: ['wip/a'] });
  assert.equal(r.error, 'no production path here');
  assert.ok(r.logged.some((l) => /ship it: session abcdef12 NOT shipped -- no production path here/.test(l)), r.logged.join('\n'));
  const text = await shown(r.error);
  assert.match(text, /NOTHING was shipped/);
  assert.match(text, /no production path here/);
});

test('ship it of a branch that carries an unticked one: logged, and the panel shows NOTHING was shipped with the reason', async () => {
  const r = await refusal({}, { branches: ['wip/b'] });
  assert.match(r.error, /carry wip\/a.*nothing was shipped/);
  assert.ok(r.logged.some((l) => /ship it: session abcdef12 NOT shipped -- .*carry wip\/a/.test(l)), r.logged.join('\n'));
  const text = await shown(r.error);
  assert.match(text, /NOTHING was shipped/);
  assert.match(text, /carry wip\/a/);
});
