/**
 * web/push.js in the Senka window (Electron).
 *
 * Electron ships Chromium without a push service, so subscribe() always fails
 * ("Registration failed - push service not available"), and it reports
 * Notification.permission as 'granted' without asking. Together that drew a
 * "Notifications may not arrive" bar on every load of the window (measured
 * 2026-10-10). setupPush must not start the push path there at all -- and must
 * still start it in a real browser, which is the control.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { setupPush } = (await import('../web/push.js' as string)) as { setupPush: (token: string) => Promise<void> };

/** Browser globals push.js reads, with a counter on the first push-path call. */
function browser(userAgent: string): { registers: () => number; restore: () => void } {
  let registers = 0;
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const set = (name: string, value: unknown): void => {
    saved.set(name, Object.getOwnPropertyDescriptor(g, name));
    Object.defineProperty(g, name, { value, configurable: true, writable: true });
  };
  set('navigator', {
    userAgent,
    serviceWorker: {
      register: async () => {
        registers++;
        // Ends setupPush right after the call being counted.
        throw new Error('stub: no service worker in this test');
      },
    },
  });
  // In a page `window` IS the global; push.js asks it for both names.
  const notification = { permission: 'granted' };
  set('window', { PushManager: function PushManager() {}, Notification: notification });
  set('Notification', notification);
  return {
    registers: () => registers,
    restore: () => {
      for (const [name, d] of saved) {
        if (d === undefined) delete g[name];
        else Object.defineProperty(g, name, d);
      }
    },
  };
}

const ELECTRON =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) senka-app/0.1.0 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36';
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

test('the Senka window (Electron) never starts the push path', async () => {
  const b = browser(ELECTRON);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await setupPush('');
    assert.equal(b.registers(), 0);
  } finally {
    console.warn = warn;
    b.restore();
  }
});

test('control: a real browser with permission granted does start it', async () => {
  const b = browser(CHROME);
  const warn = console.warn;
  console.warn = () => {};
  try {
    await setupPush('');
    assert.equal(b.registers(), 1);
  } finally {
    console.warn = warn;
    b.restore();
  }
});
