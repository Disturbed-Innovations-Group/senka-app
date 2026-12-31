/**
 * The chat column's one door to the Senka window (app/main.js createChat).
 *
 * The column shows the chat site's own page, and that page is somebody
 * else's code: it gets a small bridge to the window and nothing more --
 * no Node, no file, no way to the daemon or to the Senka page beside it.
 *
 *   senkaDesktop.notify(n)   a notification for the person. The WINDOW shows
 *                            it in the corner of the screen. The page
 *                            decides when to send it and cannot show a
 *                            browser notification itself.
 *                            n = { id, title, body, tag, url, silent }, with
 *                            `url` a path on the page's own site.
 *   senkaDesktop.close()     the page's close button: shut the column.
 *   senkaDesktop.setMediaViewerOpen(open) gives the chat viewer the whole window.
 *   senkaDesktop.looking()   whether a person is looking at this page now.
 *                            The window knows what the document cannot: that
 *                            the column is closed, that another window is in
 *                            front, that nobody has touched the machine for
 *                            minutes. A `senka-looking` event on `window`
 *                            says when the answer changed. A page marks
 *                            messages read only while this is true.
 *   senkaDesktop.onOpen(fn)  fn(path) when a notification was clicked: show
 *                            that conversation. Returns the unsubscribe.
 */

const { contextBridge, ipcRenderer } = require('electron');

// Seed the in-memory profile before the site's auth client starts. Only the
// configured main frame can receive this, and only on its first load or retry.
if (process.isMainFrame) {
  const login = ipcRenderer.sendSync('senka-chat:seed');
  if (login) {
    try {
      localStorage.setItem(login.name, login.value);
    } catch {
      // The window checks the actual stored session and retries failed writes.
    }
  }
}

let looking = false;
let pendingOpen = null;
const openers = new Set();

ipcRenderer.on('senka-chat:looking', (_e, value) => {
  looking = value === true;
  window.dispatchEvent(new Event('senka-looking'));
});

ipcRenderer.on('senka-chat:open', (_e, path) => {
  if (openers.size === 0) pendingOpen = path;
  for (const fn of openers) fn(path);
});

contextBridge.exposeInMainWorld('senkaDesktop', {
  notify: (n) => ipcRenderer.send('senka-chat:notify', n),
  close: () => ipcRenderer.send('senka-chat:close'),
  setMediaViewerOpen: (open) => ipcRenderer.send('senka-chat:media-viewer', open),
  looking: () => looking,
  onOpen: (fn) => {
    if (typeof fn !== 'function') return () => {};
    openers.add(fn);
    if (pendingOpen !== null) {
      const path = pendingOpen;
      pendingOpen = null;
      fn(path);
    }
    return () => openers.delete(fn);
  },
});
