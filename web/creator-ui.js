/**
 * Settings -> "Tim / Kreator" (owner, 2026-12-22): every part of Senka and every
 * record, in two columns -- TIM (made for the people who use Senka) and KREATOR
 * (made for whoever maintains it) -- and moving them. The tab is drawn only when
 * the daemon's status says creatorPage; every route refuses anyone else anyway
 * (src/creator-routes.ts). Every call goes through host.api (the bearer token).
 */

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className !== undefined) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

const OTHER = { TIM: 'KREATOR', KREATOR: 'TIM' };
const KIND = { skill: 'skill', mcp: 'MCP server', rule: 'rule', finding: 'finding', decision: 'decision', incident: 'incident' };
/** The registry's own values (config/systems.json), as the page names them. */
const SIDE = { TIM: 'TEAM', KREATOR: 'CREATOR' };
const errText = (e) => (e instanceof Error ? e.message : String(e));

export function creatorSection(host) {
  const box = el('div', 'fo-set-group fo-creator');
  box.append(el('h3', 'fo-set-title', 'Team / Creator'));
  box.append(el('p', 'fo-set-note', 'TEAM = made for the people who use Senka. CREATOR = made for you, who maintain it. A whole system moved here reaches the team with the next ship it; a record (skill, MCP server) at once. Only you can move them.'));
  const counts = el('p', 'fo-set-help');
  const msg = el('p', 'fo-set-help');
  const waiting = el('div', 'fo-set-sub');
  const cols = el('div', 'fo-creator-cols');
  cols.style.display = 'grid';
  cols.style.gridTemplateColumns = '1fr 1fr';
  cols.style.gap = '12px';
  const col = { TIM: el('div', 'fo-set-sub'), KREATOR: el('div', 'fo-set-sub') };
  cols.append(col.TIM, col.KREATOR);
  const recTitle = el('h4', 'fo-set-title', 'Records');
  const records = el('div', 'fo-set-sub');
  const logTitle = el('h4', 'fo-set-title', 'Move history');
  const log = el('ul', 'fo-set-sub');
  box.append(counts, msg, waiting, cols, recTitle, records, logTitle, log);

  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };

  /** System ids are the registry's own; the page says the name. */
  let names = new Map();
  const nameOf = (id) => names.get(id) ?? id;

  const card = (s) => {
    const c = el('div', 'fo-dict-row');
    c.style.flexWrap = 'wrap';
    c.append(el('strong', undefined, s.ime));
    const marks = s.marked.code + s.marked.other;
    const facts = [`${s.files} files`, `channel: ${s.kanal}`];
    if (s.zakljucan) facts.push(`locked: ${s.zakljucan}`);
    if (marks > 0) facts.push(`marked: ${s.marked.other} files stay in the public copy${s.marked.code > 0 ? `, ${s.marked.code} code files still run for the team` : ''}`);
    if (s.waitingShip) facts.push(`moved to ${SIDE[s.waitingShip] ?? s.waitingShip} · waiting for ship it`);
    c.append(el('span', 'fo-set-help', facts.join(' · ')));
    if (s.markedFiles.length > 0) {
      const d = el('details');
      d.style.flexBasis = '100%';
      d.append(el('summary', 'fo-set-help', `Marked files (${s.markedFiles.length})`));
      const ul = el('ul');
      for (const f of s.markedFiles) {
        const use = f.usedByTeam === undefined ? '' : f.usedByTeam.length > 0 ? ` · used by the team in: ${f.usedByTeam.map(nameOf).join(', ')} -- turning it off would stop that` : ' · no part of the team uses it';
        ul.append(el('li', 'fo-set-help', `${f.file}${use}`));
      }
      d.append(ul);
      c.append(d);
    }
    if (!s.zakljucan && !s.waitingShip) {
      const b = el('button', 'fo-btn', s.namena === 'TIM' ? 'Return to creator' : 'Give to team');
      b.type = 'button';
      b.onclick = () => moveSystem(s, b);
      c.append(b);
    }
    return c;
  };

  const moveSystem = async (s, b) => {
    const to = OTHER[s.namena];
    b.disabled = true;
    try {
      const p = await host.api('/api/creator/system', { method: 'POST', body: JSON.stringify({ id: s.id, to }) });
      const ok = window.confirm(`${s.ime}: ${SIDE[s.namena]} -> ${SIDE[to]}\n\n${p.preview.says.join('\n')}\n\nSenka opens a work session that changes the registry, proves it and sends it to development. Go on?`);
      if (!ok) { b.disabled = false; return; }
      await host.api('/api/creator/system', { method: 'POST', body: JSON.stringify({ id: s.id, to, confirm: true }) });
      say(`${s.ime}: the move to ${SIDE[to]} is open as a work session; the team gets it with the next ship it.`);
      refresh();
    } catch (e) {
      b.disabled = false;
      say(errText(e), true);
    }
  };

  const moveRecord = async (r, b) => {
    const to = OTHER[r.namena];
    if (to === 'KREATOR' && !window.confirm(`The team loses "${r.title ?? r.name}" at once. Go on?`)) return;
    b.disabled = true;
    try {
      await host.api('/api/creator/move', { method: 'POST', body: JSON.stringify({ kind: r.kind, name: r.name, to }) });
      say(`"${r.title ?? r.name}" is now ${SIDE[to]}${r.kind === 'skill' || r.kind === 'mcp' ? '' : ' -- a member gets it with their next sync (up to 15 min)'}.`);
      refresh();
    } catch (e) {
      b.disabled = false;
      say(errText(e), true);
    }
  };

  const paintRecords = (data) => {
    records.replaceChildren();
    for (const w of data.why ?? []) records.append(el('p', 'fo-set-help fo-err', w));
    for (const r of data.rows ?? []) {
      const row = el('div', 'fo-dict-row');
      const kind = KIND[r.kind] ?? r.kind;
      const by = r.by ? ` · published by ${r.by}${r.at ? ` ${String(r.at).slice(0, 10)}` : ''}` : '';
      row.append(el('span', 'fo-set-help', `${SIDE[r.namena] ?? r.namena} · ${kind} · ${r.title ?? r.name}${by}${r.isNew ? ' · new' : ''}`));
      const b = el('button', 'fo-btn', r.namena === 'TIM' ? 'Return to creator' : 'Give to team');
      b.type = 'button';
      b.onclick = () => moveRecord(r, b);
      row.append(b);
      records.append(row);
    }
  };

  const paint = (data) => {
    names = new Map(data.systems.map((s) => [s.id, s.ime]));
    const by = { TIM: [], KREATOR: [] };
    for (const s of data.systems) by[s.namena].push(s);
    counts.textContent = `TEAM: ${by.TIM.length} systems · CREATOR: ${by.KREATOR.length} systems · waiting for a place: ${data.waiting.length + (data.newRecords ?? []).length}`;
    for (const n of ['TIM', 'KREATOR']) {
      col[n].replaceChildren(el('h4', 'fo-set-title', SIDE[n]), ...by[n].map(card));
    }
    waiting.replaceChildren();
    if (data.waiting.length > 0) {
      waiting.append(el('p', 'fo-set-help fo-err', 'Waiting for a place (not in the registry):'));
      const ul = el('ul');
      for (const w of data.waiting) ul.append(el('li', undefined, w));
      waiting.append(ul);
    }
    for (const r of data.newRecords ?? []) {
      const row = el('div', 'fo-dict-row');
      row.append(el('span', 'fo-set-help fo-err', `New, waiting for a place: ${KIND[r.kind] ?? r.kind} · ${r.title ?? r.name}`));
      const keep = el('button', 'fo-btn', 'Keep with creator');
      keep.type = 'button';
      keep.onclick = async () => {
        keep.disabled = true;
        try {
          await host.api('/api/creator/seen', { method: 'POST', body: JSON.stringify({ kind: r.kind, name: r.name }) });
          refresh();
        } catch (e) {
          keep.disabled = false;
          say(errText(e), true);
        }
      };
      const give = el('button', 'fo-btn', 'Give to team');
      give.type = 'button';
      give.onclick = () => moveRecord(r, give);
      row.append(keep, give);
      waiting.append(row);
    }
    log.replaceChildren(...data.moves.map((m) => el('li', 'fo-set-help', `${String(m.at).slice(0, 16).replace('T', ' ')} · ${m.who} · ${m.kind} ${m.kind === 'system' ? nameOf(m.name) : m.name}: ${SIDE[m.from] ?? m.from} -> ${SIDE[m.to] ?? m.to}`)));
    if (data.moves.length === 0) log.append(el('li', 'fo-set-help', 'Nothing was moved yet.'));
  };

  const refresh = () => {
    host.api('/api/creator').then(paint).catch((e) => say(errText(e), true));
    host.api('/api/creator/records').then(paintRecords).catch((e) => say(errText(e), true));
  };
  refresh();
  return box;
}
