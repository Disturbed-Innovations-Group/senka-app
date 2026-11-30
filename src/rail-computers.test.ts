import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
const source = app.match(/function computerTone\(entry\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(source);
const tone = new Function(`${source}; return computerTone;`)();

test('computer status requires evidence and respects disabled machines', () => {
  assert.equal(tone(undefined), 'unknown');
  assert.equal(tone({ enabled: true }), 'unknown');
  assert.equal(tone({ enabled: true, online: null }), 'unknown');
  assert.equal(tone({ enabled: false, reach: { ok: false } }), 'off');
  assert.equal(tone({ enabled: false, online: true }), 'off');
  assert.equal(tone({ enabled: true, reach: { ok: false }, online: true }), 'bad');
  assert.equal(tone({ enabled: true, reach: { ok: true }, online: false }), 'ok');
  assert.equal(tone({ enabled: true, online: false }), 'bad');
  assert.equal(tone({ enabled: true, online: true }), 'ok');
});

test('Computers and Servers are tabs with safe hiding and horizontal access', () => {
  // Shortened so the four tabs fit (owner, 2026-11-26); the full name stays for hover and screen readers.
  assert.match(app, /data-side-tab="computers"[^>]*title="Computers" aria-label="Computers">Comp</);
  assert.match(app, /data-side-tab="servers"[^>]*>Servers/);
  assert.equal((app.match(/<details class="fo-workspace-mode" data-workspace-picker>/g) ?? []).length, 1, 'one mode control remains');
  assert.equal((app.match(/data-workspace-sessions-label/g) ?? []).length, 0, 'the rail has no repeated mode heading');
  assert.match(app, /data-workspace-mode-now data-workspace-mode-name>\$\{state\.workspaceMode === 'creative' \? 'Creative' : 'Coding'\} sessions/, 'the one mode pill names its session list');
  assert.match(app, /\$\('\[data-workspace-mode-now\]'\)\.textContent = `\$\{button\.textContent\} sessions`;/, 'changing modes also changes the single mode pill');
  assert.match(css, /\.fo-rail-mode-stack \{[^}]*margin-right: auto/, 'the mode stack keeps the session controls on the right');
  assert.ok(app.indexOf('data-workspace-picker') < app.indexOf('<div data-sessions></div>'), 'mode control is above the session list');
  assert.match(app, /class="fo-comp" data-computers hidden/);
  assert.match(app, /class="fo-srv" data-srv hidden/);
  assert.match(css, /overflow-x: auto/);
  assert.match(css, /:has\(\[data-computers\]\[hidden\]\) \[data-side-tab="computers"\]/);
  assert.match(css, /:has\(\[data-srv\]\[hidden\]\) \[data-side-tab="servers"\]/);
  assert.match(css, /:not\(\[data-tab="computers"\]\) \[data-computers\]/);
  assert.match(css, /:not\(\[data-tab="servers"\]\) \[data-srv\]/);
  assert.match(app, /hidden = !machines.some\(\(c\) => computerTone\(c\) === 'bad'\)/);
  assert.match(app, /clearInterval\(computersTimer\)/);
  assert.match(app, /setInterval\(\(\) => \{ if \(!document.hidden\) void renderComputers\(\); \}, 30000\)/);
});

test('rail renders safe text, load, waiting and failures; an API refusal hides it', async () => {
  class Node {
    children: any[] = [];
    dataset: Record<string, string> = {};
    hidden = false;
    className = '';
    textContent = '';
    append(...children: any[]) { this.children.push(...children); }
    replaceChildren(...children: any[]) { this.children = children; }
  }
  const sec = new Node();
  const alert = new Node();
  const sysCard = { dataset: { tab: 'computers' } };
  let cleared = false;
  const query = (selector: string) => selector === '[data-computers]' ? sec : selector === '[data-computers-alert]' ? alert : { click: () => { sysCard.dataset.tab = 'sys'; } };
  const data = {
    self: { name: 'Here', budgetThreads: 8, holders: [{ threads: 2, what: '<b>test</b>', since: new Date().toISOString() }], waiting: [{}] },
    computers: [{ enabled: true, name: 'Down', kind: 'server', reach: { ok: false, why: '<script>offline</script>', at: new Date().toISOString() } }],
  };
  let refused = false;
  let down = false;
  const host = { api: async () => { if (refused) throw Object.assign(new Error('only the owner'), { status: 403 }); if (down) throw new Error('fetch failed'); return data; } };
  const retries: (() => void)[] = [];
  const at = app.indexOf('  async function renderComputers()');
  const end = app.indexOf('  void renderComputers();', at);
  const age = app.match(/function computerAge\(since\) \{[\s\S]*?\n\}/)![0];
  const render = new Function('$', 'host', 'document', 'sysCard', 'clearInterval', 'setTimeout', `${source}\n${age}\nlet computersTimer = 1;\n${app.slice(at, end)}; return renderComputers;`)(query, host, { createElement: () => new Node() }, sysCard, () => { cleared = true; }, (f: () => void) => retries.push(f));
  await render();
  assert.equal(sec.children[0].dataset.tone, 'ok');
  assert.equal(sec.children[1].dataset.tone, 'bad');
  assert.equal(sec.children[0].children[1].textContent, '2 of 8 threads in use');
  assert.match(sec.children[0].children[2].textContent, /^<b>test<\/b> — started/);
  assert.equal(sec.children[0].children[3].textContent, '1 waiting');
  assert.equal(sec.children[1].children[1].textContent, 'Server — <script>offline</script>');
  assert.equal(alert.hidden, false);

  // The daemon restarting (after ship it): hidden for now, read again by itself, back when it answers.
  down = true;
  await render();
  assert.equal(sec.hidden, true);
  assert.equal(retries.length, 1, 'a failed read is tried again -- the hidden tab cannot be clicked');
  down = false;
  retries.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.equal(sec.hidden, false, 'the tab comes back without a window reload');
  assert.equal(retries.length, 0, 'a good read schedules nothing more');

  refused = true;
  await render();
  assert.equal(sec.hidden, true);
  assert.equal(alert.hidden, true);
  assert.equal(sysCard.dataset.tab, 'sys');
  assert.equal(cleared, true);
  assert.equal(retries.length, 0, 'not the owner: stays hidden, never asked again');
});
