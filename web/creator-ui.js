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
const KIND = { skill: 'veština', mcp: 'MCP server', rule: 'pravilo', finding: 'nalaz', decision: 'odluka', incident: 'incident' };
const errText = (e) => (e instanceof Error ? e.message : String(e));

export function creatorSection(host) {
  const box = el('div', 'fo-set-group fo-creator');
  box.append(el('h3', 'fo-set-title', 'Tim / Kreator'));
  box.append(el('p', 'fo-set-note', 'TIM = napravljeno za ljude koji koriste Senku. KREATOR = napravljeno za tebe, koji Senku održavaš. Ceo sistem premešten ovde važi za tim od sledećeg ship it; zapis (veština, MCP server) važi odmah. Premeštaš samo ti.'));
  const counts = el('p', 'fo-set-help');
  const msg = el('p', 'fo-set-help');
  const waiting = el('div', 'fo-set-sub');
  const cols = el('div', 'fo-creator-cols');
  cols.style.display = 'grid';
  cols.style.gridTemplateColumns = '1fr 1fr';
  cols.style.gap = '12px';
  const col = { TIM: el('div', 'fo-set-sub'), KREATOR: el('div', 'fo-set-sub') };
  cols.append(col.TIM, col.KREATOR);
  const recTitle = el('h4', 'fo-set-title', 'Zapisi');
  const records = el('div', 'fo-set-sub');
  const logTitle = el('h4', 'fo-set-title', 'Trag premeštanja');
  const log = el('ul', 'fo-set-sub');
  box.append(counts, msg, waiting, cols, recTitle, records, logTitle, log);

  const say = (text, bad = false) => {
    msg.textContent = text;
    msg.className = bad ? 'fo-set-help fo-err' : 'fo-set-help';
  };

  const card = (s) => {
    const c = el('div', 'fo-dict-row');
    c.style.flexWrap = 'wrap';
    c.append(el('strong', undefined, s.ime));
    const marks = s.marked.code + s.marked.other;
    const facts = [`${s.files} fajlova`, `put: ${s.kanal}`];
    if (s.zakljucan) facts.push(`brava: ${s.zakljucan}`);
    if (marks > 0) facts.push(`označeno: ${s.marked.other} fajlova ostaje u javnoj kopiji${s.marked.code > 0 ? `, ${s.marked.code} fajlova koda još radi kod tima` : ''}`);
    if (s.waitingShip) facts.push(`premešteno u ${s.waitingShip} · čeka ship it`);
    c.append(el('span', 'fo-set-help', facts.join(' · ')));
    if (s.markedFiles.length > 0) {
      const d = el('details');
      d.style.flexBasis = '100%';
      d.append(el('summary', 'fo-set-help', `Označeni fajlovi (${s.markedFiles.length})`));
      const ul = el('ul');
      for (const f of s.markedFiles) {
        const use = f.usedByTeam === undefined ? '' : f.usedByTeam.length > 0 ? ` · kod tima ga koristi: ${f.usedByTeam.join(', ')} -- gašenjem bi to prestalo` : ' · nijedan deo tima ga ne koristi';
        ul.append(el('li', 'fo-set-help', `${f.file}${use}`));
      }
      d.append(ul);
      c.append(d);
    }
    if (!s.zakljucan && !s.waitingShip) {
      const b = el('button', 'fo-btn', s.namena === 'TIM' ? 'Vrati kreatoru' : 'Dodeli timu');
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
      const ok = window.confirm(`${s.ime}: ${s.namena} -> ${to}\n\n${p.preview.says.join('\n')}\n\nSenka otvara radnu sesiju koja menja registar, dokazuje i šalje u development. Nastaviti?`);
      if (!ok) { b.disabled = false; return; }
      await host.api('/api/creator/system', { method: 'POST', body: JSON.stringify({ id: s.id, to, confirm: true }) });
      say(`${s.ime}: premeštanje u ${to} je otvoreno kao radna sesija; za tim važi od sledećeg ship it.`);
      refresh();
    } catch (e) {
      b.disabled = false;
      say(errText(e), true);
    }
  };

  const moveRecord = async (r, b) => {
    const to = OTHER[r.namena];
    if (to === 'KREATOR' && !window.confirm(`Tim gubi "${r.title ?? r.name}" odmah. Nastaviti?`)) return;
    b.disabled = true;
    try {
      await host.api('/api/creator/move', { method: 'POST', body: JSON.stringify({ kind: r.kind, name: r.name, to }) });
      say(`"${r.title ?? r.name}" je sada ${to}${r.kind === 'skill' || r.kind === 'mcp' ? '' : ' -- kod člana važi od njegove sledeće sinhronizacije (do 15 min)'}.`);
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
      const by = r.by ? ` · objavio ${r.by}${r.at ? ` ${String(r.at).slice(0, 10)}` : ''}` : '';
      row.append(el('span', 'fo-set-help', `${r.namena} · ${kind} · ${r.title ?? r.name}${by}${r.isNew ? ' · novo' : ''}`));
      const b = el('button', 'fo-btn', r.namena === 'TIM' ? 'Vrati kreatoru' : 'Dodeli timu');
      b.type = 'button';
      b.onclick = () => moveRecord(r, b);
      row.append(b);
      records.append(row);
    }
  };

  const paint = (data) => {
    const by = { TIM: [], KREATOR: [] };
    for (const s of data.systems) by[s.namena].push(s);
    counts.textContent = `TIM: ${by.TIM.length} sistema · KREATOR: ${by.KREATOR.length} sistema · čeka dodelu: ${data.waiting.length + (data.newRecords ?? []).length}`;
    for (const n of ['TIM', 'KREATOR']) {
      col[n].replaceChildren(el('h4', 'fo-set-title', n), ...by[n].map(card));
    }
    waiting.replaceChildren();
    if (data.waiting.length > 0) {
      waiting.append(el('p', 'fo-set-help fo-err', 'Čeka dodelu (nema mesto u registru):'));
      const ul = el('ul');
      for (const w of data.waiting) ul.append(el('li', undefined, w));
      waiting.append(ul);
    }
    for (const r of data.newRecords ?? []) {
      const row = el('div', 'fo-dict-row');
      row.append(el('span', 'fo-set-help fo-err', `Novo, čeka dodelu: ${KIND[r.kind] ?? r.kind} · ${r.title ?? r.name}`));
      const keep = el('button', 'fo-btn', 'Ostavi kreatoru');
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
      const give = el('button', 'fo-btn', 'Dodeli timu');
      give.type = 'button';
      give.onclick = () => moveRecord(r, give);
      row.append(keep, give);
      waiting.append(row);
    }
    log.replaceChildren(...data.moves.map((m) => el('li', 'fo-set-help', `${String(m.at).slice(0, 16).replace('T', ' ')} · ${m.who} · ${m.kind} ${m.name}: ${m.from} -> ${m.to}`)));
    if (data.moves.length === 0) log.append(el('li', 'fo-set-help', 'Još ništa nije premeštano.'));
  };

  const refresh = () => {
    host.api('/api/creator').then(paint).catch((e) => say(errText(e), true));
    host.api('/api/creator/records').then(paintRecords).catch((e) => say(errText(e), true));
  };
  refresh();
  return box;
}
