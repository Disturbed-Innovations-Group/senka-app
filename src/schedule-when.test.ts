/**
 * The schedules panel (web/schedule-ui.js) shows next/last run times. A time
 * that is not a date must show as what it is, never as "Invalid Date"
 * (bug hunt 2026-11-14, finding 6: toLocaleString returns that, it does not throw).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { fmtWhen, schedulesSection } = (await import('../web/schedule-ui.js' as string)) as {
  fmtWhen: (iso: unknown) => string;
  schedulesSection: (host: unknown) => unknown;
};

test('a schedule time that is not a date is shown as written, not as "Invalid Date"', () => {
  assert.equal(fmtWhen('not-a-date'), 'not-a-date');
  assert.equal(fmtWhen(''), '-');
  assert.equal(fmtWhen(undefined), '-');
  const iso = '2026-11-14T10:00:00.000Z';
  assert.equal(fmtWhen(iso), new Date(iso).toLocaleString());
});

test('closing Settings removes the listeners of its schedule lists', async () => {
  const g = globalThis as Record<string, unknown>;
  const had = { window: g['window'], document: g['document'] };
  const live = new Set<() => void>();
  const nodes: { isConnected: boolean }[] = [];
  let panelOpen = true;
  g['document'] = {
    createElement: () => {
      const n = { isConnected: true, append() {} };
      nodes.push(n);
      return n;
    },
    querySelector: () => (panelOpen ? {} : null),
  };
  g['window'] = {
    addEventListener: (_: string, fn: () => void) => live.add(fn),
    removeEventListener: (_: string, fn: () => void) => live.delete(fn),
    dispatchEvent: () => [...live].forEach((fn) => fn()),
  };
  try {
    schedulesSection({ api: async () => ({ schedules: [] }) });
    await new Promise((r) => setImmediate(r));
    assert.equal(live.size, 1);
    // The shipped close handler itself, lifted out of settings-ui.js.
    const src = readFileSync(new URL('../web/settings-ui.js', import.meta.url), 'utf8');
    const at = src.indexOf('const dismiss = () => {', src.indexOf('export function openSettings('));
    assert.notEqual(at, -1);
    const body = src.slice(at, src.indexOf('};', at) + 2);
    const scrim = {
      remove: () => {
        panelOpen = false;
        for (const n of nodes) n.isConnected = false;
      },
    };
    const dismiss = new Function('scrim', 'document', 'onKey', 'onClose', `${body} return dismiss;`)(scrim, { removeEventListener() {} }) as () => void;
    dismiss();
    assert.equal(live.size, 0);
  } finally {
    Object.assign(g, had);
  }
});
