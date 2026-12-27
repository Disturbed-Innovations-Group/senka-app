/**
 * "Procesi": the background processes workers started with bg_start, every
 * session's, with the tail of each and a Stop button. Owner only -- the daemon
 * answers 403 to anyone else, and then this shows nothing at all.
 *
 * Loaded by index.html beside the app, like push.js, and never able to break
 * it: a failure here is a missing button. The button appears only while at
 * least one process is running or was seen this page load.
 *
 * All copy is English, like the rest of the UI.
 */

const POLL_MS = 5_000;

function el(tag, style, text) {
  const e = document.createElement(tag);
  if (style) e.style.cssText = style;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function setupProcs(token) {
  const auth = token === '' ? {} : { authorization: `Bearer ${token}` };
  const call = async (path, method = 'GET') => {
    const res = await fetch(path, { method, headers: auth });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json.error || `${path} -> ${res.status}`), { status: res.status });
    return json;
  };

  // An icon in the rail foot with the count on it: a floating pill covered the person's name (owner, 2026-12-26).
  const foot = document.querySelector('.fo-rail-foot');
  if (!foot) {
    console.warn('procs: rail foot not found, no Processes button');
    return;
  }
  const btn = el('button', 'display:none;position:relative');
  btn.type = 'button';
  btn.className = 'fo-icon';
  btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4"></path></svg>';
  const count = el('span', 'position:absolute;top:-5px;right:-5px;min-width:15px;height:15px;padding:0 3px;box-sizing:border-box;border-radius:999px;background:var(--fo-accent);color:var(--fo-on-accent);font:600 10px/15px var(--fo-sans)');
  btn.append(count);
  const label = (text, badge) => {
    btn.title = text;
    btn.setAttribute('aria-label', text);
    count.textContent = badge;
    count.style.display = badge === '' ? 'none' : 'block';
  };
  const panel = el(
    'div',
    'position:fixed;left:12px;bottom:60px;z-index:50;display:none;width:min(560px,calc(100vw - 24px));max-height:60vh;overflow:auto;font:12px system-ui;border-radius:10px;border:1px solid #444;background:#0f1216;color:#ddd;padding:8px',
  );
  foot.insertBefore(btn, foot.querySelector('[data-keys]'));
  document.body.append(panel);
  let open = false;
  let seen = false;
  btn.onclick = () => {
    open = !open;
    panel.style.display = open ? 'block' : 'none';
    if (open) void refresh(true);
  };

  async function showTail(id, pre) {
    try {
      const r = await call(`/api/bg/${id}/output?tail=80`);
      pre.textContent = r.text;
      pre.style.display = 'block';
    } catch (e) {
      pre.textContent = String(e.message || e);
      pre.style.display = 'block';
    }
  }

  async function refresh(render) {
    let data;
    try {
      data = await call('/api/bg');
    } catch (e) {
      // Not the owner, or an older daemon without the route: nothing to show.
      if (e.status === 403 || e.status === 404) {
        btn.style.display = 'none';
        return 'stop';
      }
      label(`Processes: unavailable (${String(e.message || e)})`, '!');
      return;
    }
    const list = Array.isArray(data.processes) ? data.processes : [];
    if (data.running > 0) seen = true;
    btn.style.display = seen ? 'inline-flex' : 'none';
    label(`Processes: ${data.running} running`, data.running > 0 ? String(data.running) : '');
    // The list is redrawn when opened or after a stop, not on every poll: a
    // redraw would close the tail someone is reading.
    if (!open || !render) return;
    panel.replaceChildren();
    if (list.length === 0) panel.append(el('div', 'opacity:.7', 'No background processes.'));
    for (const p of [...list].reverse()) {
      const row = el('div', 'border-bottom:1px solid #2a2e35;padding:6px 0');
      const state = p.state === 'running' ? `running, pid ${p.pid}` : p.state === 'exited' ? `exited ${p.exitCode}` : p.state;
      const head = el('div', 'display:flex;gap:8px;align-items:center');
      head.append(el('b', '', p.name), el('span', 'opacity:.7', `${p.id} · ${state} · ${p.age} · session ${String(p.sessionId).slice(0, 8)}`));
      const pre = el('pre', 'display:none;white-space:pre-wrap;max-height:30vh;overflow:auto;background:#090b0e;padding:6px;border-radius:6px;margin:6px 0 0');
      const tail = el('button', 'margin-left:auto;font:11px system-ui', 'Tail');
      tail.onclick = () => void showTail(p.id, pre);
      head.append(tail);
      if (p.state === 'running') {
        const stop = el('button', 'font:11px system-ui;color:#f88', 'Stop');
        stop.onclick = async () => {
          stop.disabled = true;
          try {
            const r = await call(`/api/bg/${p.id}/stop`, 'POST');
            pre.textContent = r.text;
            pre.style.display = 'block';
            void refresh(true);
          } catch (e) {
            pre.textContent = `NOT stopped: ${String(e.message || e)}`;
            pre.style.display = 'block';
            stop.disabled = false;
          }
        };
        head.append(stop);
      }
      row.append(head, el('div', 'opacity:.6;font-family:monospace;margin-top:2px', p.command), ...(p.note ? [el('div', 'opacity:.6', p.note)] : []), pre);
      panel.append(row);
    }
  }

  const tick = async () => {
    const r = await refresh(false).catch(() => undefined);
    if (r !== 'stop') setTimeout(tick, POLL_MS);
  };
  void tick();
}
