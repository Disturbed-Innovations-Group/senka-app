/**
 * Turn on notifications, once, from the phone.
 *
 * Loaded by index.html beside the app rather than inside app.js: the host is
 * where the token lives, and this needs nothing from the conversation UI.
 *
 * iOS allows a permission prompt only from a tap, and only in the home-screen
 * app -- so this offers a small bar with one button, instead of asking on
 * load. Once granted, every later load quietly re-sends the subscription, so
 * a daemon that lost its list (or a phone that rotated keys) heals itself.
 *
 * All copy is English, like the rest of the UI.
 */

const DISMISSED = 'fo-push-dismissed';

function b64uToBytes(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function sameKey(sub, key) {
  const k = sub.options && sub.options.applicationServerKey;
  if (!k) return false;
  const a = new Uint8Array(k);
  const b = b64uToBytes(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function call(path, auth, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = json.error || (Array.isArray(json.failed) && json.failed.length > 0 ? json.failed.join('; ') : '');
    throw new Error(why || `${path} -> ${res.status}`);
  }
  return json;
}

/** Subscribe (or refresh) and hand the subscription to the daemon. */
async function subscribe(reg, auth) {
  const { key } = await call('/api/push/key', auth);
  if (typeof key !== 'string' || key === '') throw new Error('the daemon did not give a notification key');
  // register() resolves before the worker is active, and subscribing needs an
  // active one ("no active Service Worker" on a fresh registration).
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
  await call('/api/push/subscribe', auth, sub.toJSON());
}

function bar(text, actions) {
  const host = document.querySelector('.fo-shell') || document.body;
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.style.cssText = [
    'position:fixed',
    'left:50%',
    'transform:translateX(-50%)',
    'bottom:calc(env(safe-area-inset-bottom, 0px) + 150px)',
    'z-index:1000',
    'display:flex',
    'align-items:center',
    'gap:8px',
    'max-width:calc(100% - 32px)',
    'padding:8px 8px 8px 12px',
    'border:1px solid var(--fo-line, #3c3c3c)',
    'border-radius:var(--fo-r, 6px)',
    'background:var(--fo-raised, #2d2d30)',
    'color:var(--fo-ink, #cccccc)',
    'font:inherit',
    'font-size:14px',
  ].join(';');
  const label = document.createElement('span');
  label.textContent = text;
  el.append(label);
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = a.label;
    b.style.cssText = [
      'font:inherit',
      'font-size:14px',
      'padding:4px 10px',
      'border-radius:var(--fo-r, 6px)',
      'cursor:pointer',
      a.primary
        ? 'border:0;background:var(--fo-accent, #0098ff);color:var(--fo-on-accent, #fff)'
        : 'border:1px solid var(--fo-line, #3c3c3c);background:transparent;color:var(--fo-dim, #858585)',
    ].join(';');
    // One run at a time: a double tap must not start two subscriptions.
    b.onclick = async () => {
      if (el.dataset.busy === '1') return;
      el.dataset.busy = '1';
      for (const x of el.querySelectorAll('button')) x.disabled = true;
      try {
        await a.run(el, label);
      } finally {
        el.dataset.busy = '';
        for (const x of el.querySelectorAll('button')) x.disabled = false;
      }
    };
    el.append(b);
  }
  host.append(el);
  return el;
}

export async function setupPush(token) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
  // The Senka window (app/) is Electron, which ships Chromium WITHOUT a push
  // service: subscribe() always fails with "push service not available". And
  // Electron reports Notification.permission as 'granted' unasked, so the quiet
  // refresh below ran and showed that failure as a bar on every load (measured
  // 2026-10-10). Web Push cannot work there; the phone keeps receiving it.
  if (/\bElectron\//.test(navigator.userAgent)) return;
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  let reg;
  try {
    reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch (e) {
    console.warn('push: service worker not registered', e);
    return;
  }

  if (Notification.permission === 'granted') {
    // Quiet refresh -- but a failure is SAID on screen, because "notifications
    // are on" that silently stopped working is the incident this exists for.
    try {
      await subscribe(reg, auth);
      const { status } = await call('/api/push/key', auth);
      if (status && status.sent === 0 && Array.isArray(status.failed) && status.failed.length > 0) {
        bar(`Notifications are failing: ${status.failed[0]}`, [{ label: 'OK', primary: false, run: (el) => el.remove() }]);
      }
    } catch (e) {
      bar(`Notifications may not arrive: ${e.message}`, [{ label: 'OK', primary: false, run: (el) => el.remove() }]);
    }
    return;
  }
  if (Notification.permission === 'denied') return;
  // Offered only in the home-screen app: that is where iOS allows it, and on
  // the desktop page the bar would be noise on every load.
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (!standalone) return;
  try {
    if (localStorage.getItem(DISMISSED) === '1') return;
  } catch {
    /* no storage: offer it every time, which is still correct */
  }

  bar('Get a notification when Senka needs you?', [
    {
      label: 'Turn on',
      primary: true,
      run: async (el, label) => {
        try {
          const p = await Notification.requestPermission();
          if (p !== 'granted') {
            label.textContent = 'Notifications were not allowed.';
            setTimeout(() => el.remove(), 4000);
            return;
          }
          await subscribe(reg, auth);
          await call('/api/push/test', auth, {});
          label.textContent = 'Notifications are on.';
          setTimeout(() => el.remove(), 3000);
        } catch (e) {
          // Said on the bar, not only in a console the phone does not show.
          label.textContent = `Could not turn on: ${e.message}`;
        }
      },
    },
    {
      label: 'Not now',
      primary: false,
      run: (el) => {
        try {
          localStorage.setItem(DISMISSED, '1');
        } catch {
          /* dismissed for this load only */
        }
        el.remove();
      },
    },
  ]);
}
