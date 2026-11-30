/**
 * Senka's service worker: shows the notification the daemon pushes when a
 * turn stops to ask, and opens Senka when it is tapped.
 *
 * Nothing is cached here on purpose. The page is served with no-cache and is
 * always the daemon's current build; a worker that cached it would show the
 * owner yesterday's code after an update -- the preview problem again.
 */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  // iOS requires every push to show a notification; a push that shows
  // nothing gets the subscription revoked. So there is always one.
  event.waitUntil(
    self.registration.showNotification(data.title || 'Senka', {
      body: data.body || '',
      icon: '/senka.png',
      badge: '/senka-64.png',
      tag: data.tag || undefined,
      renotify: Boolean(data.tag) && data.renotify !== false,
      data: { url: data.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of open) {
        if ('focus' in c) {
          const f = await c.focus();
          // A notification that names a session (plan ready) opens it; the bare
          // '/' only brings the window forward, so a tap never reloads work.
          if (url !== '/' && 'navigate' in c) await c.navigate(url).catch(() => null);
          return f;
        }
      }
      return self.clients.openWindow(url);
    })(),
  );
});
