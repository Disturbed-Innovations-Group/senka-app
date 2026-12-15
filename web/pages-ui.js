/**
 * Published pages: the list the owner and the team open (src/pages.ts).
 *
 * Loaded by index.html beside the app, like push.js: the host is where the
 * token lives. Adds one button to the rail foot; the list opens over the app.
 *
 * Titles are model-written, so everything is built with textContent -- never
 * innerHTML. The pages themselves open in a new tab, where the daemon serves
 * them sandboxed; nothing here renders page content.
 *
 * Two lists: the pages on THIS Senka (each can be put online, or updated
 * online), and the team's pages on the web host (src/pages-online.ts), which
 * may come from any colleague's Senka. Taking a page offline asks first.
 */

function el(tag, css, text) {
  const e = document.createElement(tag);
  if (css) e.style.cssText = css;
  if (text !== undefined) e.textContent = text;
  return e;
}

const BTN =
  'font:inherit;font-size:13px;padding:3px 9px;border-radius:var(--fo-r, 6px);cursor:pointer;' +
  'border:1px solid var(--fo-line, #3c3c3c);background:transparent;color:var(--fo-ink, #cccccc)';

const ROW =
  'display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px;border:1px solid var(--fo-line, #3c3c3c);border-radius:var(--fo-r, 6px)';
const DIM = 'color:var(--fo-dim, #858585);font-size:12px';
const TITLE = 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

function when(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

async function call(path, auth, method, body, signal) {
  const res = await fetch(path, {
    method: method || 'GET',
    signal,
    headers: { ...auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.error || `${path} -> ${res.status}`);
  return json;
}

function copyButton(label, url) {
  const copy = el('button', BTN, label);
  copy.type = 'button';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
      copy.textContent = 'Copied';
    } catch {
      // No clipboard (plain http off this machine): show it to copy by hand.
      window.prompt(label, url);
    }
    setTimeout(() => (copy.textContent = label), 2000);
  };
  return copy;
}

function openLink(label, url) {
  const a = el('a', BTN + ';text-decoration:none', label);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

/** A page opened with its model: the reader allows the calls here, outside the page, and the page asks over a message channel. */
function openPageWithModel(page, auth) {
  const dialog = el('dialog', 'width:min(980px,calc(100% - 24px));padding:12px;border:1px solid var(--fo-line);border-radius:var(--fo-r);background:var(--fo-raised);color:var(--fo-ink)');
  const header = el('div', 'display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px');
  const allow = el('button', BTN, 'Allow model calls');
  allow.type = 'button';
  const close = el('button', BTN, 'Close');
  close.type = 'button';
  const status = el('span', DIM, 'Calls use your own team quota: up to 20 per page and 100 per member in 24 hours.');
  status.setAttribute('role', 'status');
  header.append(el('strong', '', page.title), allow, close, status);
  const frame = el('iframe', 'display:block;width:100%;height:min(72vh,800px);border:0;background:white');
  frame.title = page.title;
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-downloads');
  if (typeof page.frameHtml === 'string') {
    frame.srcdoc = page.frameHtml;
  } else {
    const address = new URL(page.share, location.origin);
    address.pathname = `/p/${encodeURIComponent(page.id)}/v${page.version}`;
    frame.src = address.href;
  }
  dialog.append(header, frame);

  const endpoint = page.onlineSlug
    ? `/api/pages/online/${encodeURIComponent(page.onlineSlug)}/model`
    : `/api/pages/${encodeURIComponent(page.id)}/model`;
  let grant = '';
  // A reload of the frame may be another page: the approval was for the one before.
  let generation = 0;
  let pending = false;
  let controller = new AbortController();
  function invalidate() {
    generation++;
    grant = '';
    allow.disabled = false;
    controller.abort();
    controller = new AbortController();
  }
  frame.addEventListener('load', invalidate);
  close.onclick = () => dialog.close();
  allow.onclick = async () => {
    const opened = generation;
    allow.disabled = true;
    try {
      const approved = await call(`${endpoint}/grant`, auth, 'POST', { version: page.version });
      if (opened !== generation) return;
      grant = approved.grant;
      status.textContent = 'Allowed for this visit. The page can ask the model now.';
    } catch (e) {
      if (opened !== generation) return;
      allow.disabled = false;
      status.textContent = e.message;
    }
  };
  async function onMessage(event) {
    const input = event.data;
    const port = event.ports[0];
    if (event.source !== frame.contentWindow || event.origin !== 'null' || !port) return;
    if (input?.id !== page.id || input.kind !== 'senka.page.ask-model.v1' || typeof input.text !== 'string') return;
    const opened = generation;
    const answer = (value) => {
      if (opened === generation) port.postMessage(value);
      port.close();
    };
    if (!grant || pending || input.text.length > 2000) {
      answer({ error: !grant ? 'Allow model calls in the Senka window first.' : pending ? 'The model is already answering.' : 'The question is too long.' });
      return;
    }
    pending = true;
    try {
      const reply = await call(`${endpoint}/ask`, auth, 'POST', { grant, version: page.version, request: crypto.randomUUID(), text: input.text }, controller.signal);
      answer({ text: reply.text });
    } catch (e) {
      if (opened === generation) status.textContent = e.message;
      answer({ error: e.message });
    } finally {
      pending = false;
    }
  }
  dialog.addEventListener('close', () => {
    invalidate();
    window.removeEventListener('message', onMessage);
    dialog.remove();
  }, { once: true });
  window.addEventListener('message', onMessage);
  document.body.append(dialog);
  dialog.showModal();
}

function liveNote(r) {
  return r.live ? 'online' : `stored, the site has not picked it up yet${r.deployError ? ` (${r.deployError})` : ''}`;
}

function openList(auth) {
  const scrim = el(
    'div',
    'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:48px 16px',
  );
  const card = el(
    'div',
    'width:min(760px,100%);max-height:calc(100vh - 96px);overflow:auto;border:1px solid var(--fo-line, #3c3c3c);' +
      'border-radius:var(--fo-r, 6px);background:var(--fo-raised, #2d2d30);color:var(--fo-ink, #cccccc);padding:16px;font-size:14px',
  );
  const head = el('div', 'display:flex;align-items:center;justify-content:space-between;margin-bottom:12px');
  head.append(el('strong', 'font-size:16px', 'Pages'));
  const close = el('button', BTN, 'Close');
  close.type = 'button';
  head.append(close);
  const status = el('div', 'color:var(--fo-dim, #858585);margin-bottom:8px', 'Loading...');
  const list = el('div', 'display:flex;flex-direction:column;gap:8px');
  const bookmarksHead = el('strong', 'display:block;font-size:14px;margin:20px 0 8px', 'Your bookmarks');
  const bookmarksList = el('div', 'display:flex;flex-direction:column;gap:8px');
  const onlineHead = el('strong', 'display:block;font-size:14px;margin:20px 0 8px', 'Online -- team web host');
  const onlineStatus = el('div', 'color:var(--fo-dim, #858585);margin-bottom:8px', 'Loading...');
  const onlineList = el('div', 'display:flex;flex-direction:column;gap:8px');
  const chatsHead = el('strong', 'display:block;font-size:14px;margin:20px 0 8px', 'Public conversation links');
  const chatsStatus = el('div', 'color:var(--fo-dim, #858585);margin-bottom:8px', 'Loading...');
  const chatsList = el('div', 'display:flex;flex-direction:column;gap:8px');
  card.append(head, status, list, chatsHead, chatsStatus, chatsList, bookmarksHead, bookmarksList, onlineHead, onlineStatus, onlineList);
  scrim.append(card);
  document.body.append(scrim);

  // Every way out (Close, backdrop, Escape) takes the Escape listener with it.
  const done = () => {
    document.removeEventListener('keydown', onKey);
    scrim.remove();
  };
  close.onclick = done;
  scrim.onclick = (e) => {
    if (e.target === scrim) done();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') done();
  };
  document.addEventListener('keydown', onKey);

  // Made from a session's share button (src/public-link.ts); turned off from here too.
  const loadChats = async () => {
    chatsList.replaceChildren();
    try {
      const { links, problems } = await call('/api/public-links', auth);
      chatsStatus.textContent =
        (links.length === 0 ? 'None.' : `${links.length} link${links.length === 1 ? '' : 's'}`) + (problems?.length ? ` -- unreadable: ${problems.join('; ')}` : '');
      for (const l of links) {
        const row = el('div', ROW);
        const info = el('div', 'flex:1;min-width:200px');
        const ends = l.turningOff ? 'being turned off, the web host has not dropped it yet' : l.expired ? 'ended' : l.expiresAt ? `until ${when(l.expiresAt)}` : 'until turned off';
        info.append(el('div', TITLE, l.sessionTitle || l.session), el('div', DIM, `${ends}${l.online ? ' -- online' : ' -- local'} -- ${when(l.updatedAt)}`));
        const url = new URL(l.share, location.origin).toString();
        row.append(info, openLink('Open', url), copyButton('Copy local link', url));
        if (l.online) row.append(copyButton('Copy online link', l.online.url));
        const off = el('button', BTN, 'Turn off');
        off.type = 'button';
        off.onclick = async () => {
          if (!window.confirm('Turn this public link off? Whoever has it can no longer open it.')) return;
          off.disabled = true;
          try {
            await call(`/api/session/${encodeURIComponent(l.session)}/public-link`, auth, 'DELETE');
            await loadChats();
          } catch (e) {
            chatsStatus.textContent = String(e.message || e);
            off.disabled = false;
          }
        };
        row.append(off);
        chatsList.append(row);
      }
    } catch (e) {
      chatsStatus.textContent = String(e.message || e);
    }
  };
  void loadChats();

  const loadOnline = async () => {
    onlineList.replaceChildren();
    onlineStatus.textContent = 'Loading...';
    try {
      const { pages, site } = await call('/api/pages/online', auth);
      onlineStatus.textContent =
        pages.length === 0 ? 'Nothing online yet.' : `${pages.length} online page${pages.length === 1 ? '' : 's'} -- anyone with a link can open it`;
      if (site && site.current === false) {
        // The site is behind the cloud: say why, and offer the repair.
        const behind = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px;color:var(--fo-danger, #f48771)');
        behind.append(el('span', '', `The site has not caught up${site.deploying ? ' (a deploy is running)' : ''}${site.lastError ? `: ${site.lastError}` : ''}`));
        const sync = el('button', BTN, 'Sync now');
        sync.type = 'button';
        sync.onclick = async () => {
          sync.disabled = true;
          sync.textContent = 'Syncing...';
          try {
            await call('/api/pages/online/sync', auth, 'POST', {});
            await Promise.all([load(), loadOnline()]);
          } catch (e) {
            sync.disabled = false;
            sync.textContent = 'Sync now';
            onlineStatus.textContent = `Not synced: ${e.message}`;
          }
        };
        behind.append(sync);
        onlineList.append(behind);
      }
      for (const p of pages) {
        const row = el('div', ROW);
        const info = el('div', 'flex:1 1 240px;min-width:0');
        info.append(el('div', TITLE, p.title));
        const withModel = typeof p.model === 'string' && p.model.startsWith('[page-model]');
        const who = [p.by_name, withModel ? p.model.slice('[page-model]'.length).trim() : p.model].filter(Boolean).join(' · ');
        info.append(el('div', DIM, `v${p.version} · ${when(p.updated_at)}${who ? ` · ${who}` : ''}${p.live === false ? ' · not live yet' : ''}`));
        row.append(info, openLink('Open', p.url), copyButton('Copy link', p.url));
        if (withModel && p.live === true) {
          const model = el('button', BTN, 'Open with model');
          model.type = 'button';
          model.onclick = async () => {
            model.disabled = true;
            try {
              const c = await call(`/api/pages/online/${encodeURIComponent(p.slug)}/model/content`, auth, 'POST', {});
              openPageWithModel({ id: c.page, onlineSlug: p.slug, title: p.title, version: c.version, frameHtml: c.html }, auth);
            } catch (e) {
              onlineStatus.textContent = `Not opened: ${e.message}`;
            } finally {
              model.disabled = false;
            }
          };
          row.append(model);
        }
        if (p.can_remove) {
          const off = el('button', BTN + ';color:var(--fo-danger, #f48771)', 'Take offline');
          off.type = 'button';
          off.onclick = async () => {
            if (
              !window.confirm(
                `Take "${p.title}" offline? Its link stops working for everyone, and its online copy and versions are deleted from the cloud. The page on this Senka (if any) stays.`,
              )
            )
              return;
            off.disabled = true;
            try {
              const r = await call(`/api/pages/online/${encodeURIComponent(p.slug)}`, auth, 'DELETE');
              await Promise.all([load(), loadOnline()]);
              if (!r.offline) onlineStatus.textContent = `Removed from the cloud; the site still shows it until the next deploy${r.deployError ? ` (${r.deployError})` : ''}.`;
            } catch (e) {
              off.disabled = false;
              onlineStatus.textContent = `Not taken offline: ${e.message}`;
            }
          };
          row.append(off);
        }
        onlineList.append(row);
      }
    } catch (e) {
      onlineStatus.textContent = `Online pages unavailable: ${e.message}`;
    }
  };

  const load = async () => {
    list.replaceChildren();
    status.textContent = 'Loading...';
    try {
      const [{ pages, problems }, personal] = await Promise.all([call('/api/pages', auth), call('/api/me/personal', auth)]);
      bookmarksList.replaceChildren();
      const bookmarks = Array.isArray(personal.bookmarks) ? personal.bookmarks : [];
      if (bookmarks.length === 0) bookmarksList.append(el('div', DIM, 'No bookmarks yet.'));
      for (const bookmark of bookmarks) {
        const row = el('div', ROW);
        const info = el('div', 'flex:1 1 240px;min-width:0');
        info.append(el('div', TITLE, bookmark.label || bookmark.url), el('div', DIM, bookmark.url));
        const forget = el('button', BTN + ';color:var(--fo-danger, #f48771)', 'Remove');
        forget.type = 'button';
        forget.onclick = async () => { await call('/api/me/bookmarks', auth, 'POST', { remove: bookmark.id }); await load(); };
        row.append(info, openLink('Open', bookmark.url), forget);
        bookmarksList.append(row);
      }
      status.textContent =
        pages.length === 0 ? 'No pages yet. Ask Senka to publish one.' : `${pages.length} page${pages.length === 1 ? '' : 's'} on this Senka`;
      if (Array.isArray(problems) && problems.length > 0) status.textContent += ` -- ${problems.length} could not be read: ${problems.join('; ')}`;
      for (const p of pages) {
        const row = el('div', ROW);
        const info = el('div', 'flex:1 1 240px;min-width:0');
        info.append(el('div', TITLE, p.title));
        info.append(el('div', DIM, `v${p.version} · ${when(p.updatedAt)} · ${p.by}`));
        const on = p.online;
        if (on) {
          const stale = on.localVersion !== p.version;
          info.append(el('div', DIM, `Online: v${on.localVersion}${stale ? ' (older than this page)' : ''}${on.live ? '' : ' -- not live yet'}`));
        }
        const url = new URL(p.share, location.origin).toString();
        const appUrl = new URL(p.share + (p.share.includes('?') ? '&' : '?') + 'app=1', location.origin).toString();
        row.append(info, openLink('Open', url), openLink('Open as app', appUrl), copyButton('Copy share link', url));
        // A part the owner marked on the page itself (the page's script reports
        // it): the instruction goes to the session that published the page,
        // which then publishes a new version changing only that part.
        if (p.selection) {
          const box = el('div', 'flex:1 1 100%;display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--fo-line, #3c3c3c);padding-top:8px');
          box.append(el('div', DIM, `Marked part${p.selection.version ? ` (v${p.selection.version})` : ''} -- the publishing session applies your instruction:`));
          // Model-written text: textContent only, never innerHTML.
          box.append(el('div', 'font-size:13px;border-left:3px solid var(--fo-line, #3c3c3c);padding:2px 8px;white-space:pre-wrap;word-break:break-word', p.selection.quote));
          const form = el('form', 'display:flex;gap:6px');
          const input = el('input', 'flex:1;font:inherit;font-size:13px;padding:3px 8px;border-radius:var(--fo-r, 6px);border:1px solid var(--fo-line, #3c3c3c);background:transparent;color:inherit');
          input.type = 'text';
          input.maxLength = 4000;
          input.placeholder = 'What should change in the marked part?';
          input.setAttribute('aria-label', 'Instruction for the marked part');
          const go = el('button', BTN, 'Send edit');
          go.type = 'submit';
          form.append(input, go);
          form.onsubmit = async (e) => {
            e.preventDefault();
            const instruction = input.value.trim();
            if (instruction === '') return;
            go.disabled = true;
            go.textContent = 'Sending...';
            try {
              await call(`/api/pages/${encodeURIComponent(p.id)}/edit`, auth, 'POST', { instruction, at: p.selection.at });
              await load();
              status.textContent = `Edit for "${p.title}" sent to the session that published it -- the new version appears there.`;
            } catch (err) {
              go.disabled = false;
              go.textContent = 'Send edit';
              status.textContent = `Edit not sent: ${err.message}`;
            }
          };
          box.append(form);
          row.append(box);
        }
        if (on) row.append(openLink('Open online', on.url), copyButton('Copy online link', on.url));
        const label = on ? 'Update online' : 'Publish online';
        const pub = el('button', BTN, label);
        pub.type = 'button';
        pub.title = 'Put the latest version on the team web host: its link works while this Senka is off';
        pub.onclick = async () => {
          pub.disabled = true;
          pub.textContent = 'Publishing...';
          try {
            const r = await call(`/api/pages/${encodeURIComponent(p.id)}/online`, auth, 'POST', {});
            await Promise.all([load(), loadOnline()]);
            status.textContent =
              `"${p.title}": ${liveNote(r)} -- ${r.url}` +
              (r.relinked ? ' (a NEW link: the old one was taken offline)' : '') +
              (r.saveError ? ` -- ${r.saveError}` : '');
          } catch (e) {
            pub.disabled = false;
            pub.textContent = label;
            status.textContent = `Not published online: ${e.message}`;
          }
        };
        const copy = el('button', BTN, 'Make a copy');
        copy.type = 'button';
        copy.title = 'Your own page from this one: its own link, the original stays as it is';
        copy.onclick = async () => {
          copy.disabled = true;
          try {
            const r = await call(`/api/pages/${encodeURIComponent(p.id)}/copy`, auth, 'POST', {});
            await load();
            status.textContent = `Copied: "${r.title}" is your own page now.`;
          } catch (e) {
            copy.disabled = false;
            status.textContent = `Not copied: ${e.message}`;
          }
        };
        row.append(copy);
        if (p.modelEnabled) {
          const open = el('button', BTN, 'Open with model');
          open.type = 'button';
          open.onclick = () => openPageWithModel(p, auth);
          row.append(open);
        }
        const model = el('button', BTN, p.modelEnabled ? 'Turn model off' : 'Turn model on');
        model.type = 'button';
        model.title = 'Let this version of the page ask a model, on the quota of whoever reads it and only after they allow it';
        model.onclick = async () => {
          model.disabled = true;
          try {
            await call(`/api/pages/${encodeURIComponent(p.id)}/model/enable`, auth, 'POST', { version: p.version, enabled: !p.modelEnabled });
            await load();
            if (on) status.textContent = 'The online copy follows once you press "Update online".';
          } catch (e) {
            model.disabled = false;
            status.textContent = `Not changed: ${e.message}`;
          }
        };
        row.append(model);
        const del = el('button', BTN + ';color:var(--fo-danger, #f48771)', 'Delete');
        del.type = 'button';
        del.onclick = async () => {
          const extra = on ? ' Its online copy stays online -- take it offline in the list below.' : '';
          if (!window.confirm(`Delete "${p.title}" with all its versions and shared data from this Senka? This cannot be undone.${extra}`)) return;
          try {
            await call(`/api/pages/${encodeURIComponent(p.id)}`, auth, 'DELETE');
            await load();
          } catch (e) {
            status.textContent = `Not deleted: ${e.message}`;
          }
        };
        row.append(pub, del);
        list.append(row);
      }
    } catch (e) {
      status.textContent = `Pages could not be loaded: ${e.message}`;
    }
  };
  void load();
  void loadOnline();
}

export function setupPages(token) {
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  const foot = document.querySelector('.fo-rail-foot');
  if (!foot) {
    console.warn('pages: rail foot not found, no Pages button');
    return;
  }
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'fo-icon';
  b.title = 'Pages';
  b.setAttribute('aria-label', 'Pages');
  // A line drawing in the panel's own ink, like the icons beside it -- the
  // emoji it replaced was a solid white sheet (owner, 2026-10-26).
  b.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M8 3h7l4 4v11a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"></path><path d="M15 3v4h4"></path><path d="M9.5 12h6M9.5 15.5h4"></path></svg>';
  b.onclick = () => openList(auth);
  // The side panel's marked-part badge (web/app.js) opens this same list.
  document.addEventListener('senka:open-pages', () => openList(auth));
  const gear = foot.querySelector('[data-act="settings"]');
  foot.insertBefore(b, gear);
}
