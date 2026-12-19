/**
 * The desktop hands: gated like every tool, and aimed where the model looked.
 *
 * Three layers, by how much they touch the person's machine:
 *
 *   - policy     -- always: pure decisions, nothing runs.
 *   - read       -- on Windows: a real screenshot, the coordinate arithmetic
 *                   on synthetic screens, window listing. No effect on the
 *                   person's desktop, so it runs in every proof.
 *   - input      -- only with SENKA_DESKTOP_INPUT_TESTS=1: it moves the
 *                   pointer and types into a Notepad it opens. A proof that
 *                   runs on every commit must not move or type into whatever
 *                   the person is using, nor fail because they are using it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { decide, DESKTOP_TOOLS, type PolicyContext } from './policy.ts';
import { execute, TOOLS } from './tools.ts';
import { callHelper, closeDesktopHelper, DESKTOP_TOOL_DEFS } from './desktop.ts';

const WIN = process.platform === 'win32';
const INPUT = process.env['SENKA_DESKTOP_INPUT_TESTS'] === '1';

const base: PolicyContext = { workDir: process.cwd(), scope: [] };
const fp = (tool: string, input: Record<string, unknown>): string => `${tool}:${JSON.stringify(input)}`;

// ---------------------------------------------------------------- policy

test('every desktop tool asks, outside plan mode', () => {
  for (const def of DESKTOP_TOOL_DEFS) {
    const d = decide({ tool: def.name, input: { x: 1, y: 2 } }, base);
    assert.equal(d.kind, 'ask', `${def.name} did not ask`);
    assert.match((d as { reason: string }).reason, /^desktop: /);
  }
});

test('every desktop tool is refused in plan mode -- none is on the read-only list', () => {
  for (const name of DESKTOP_TOOLS) {
    const d = decide({ tool: name, input: {} }, { ...base, planOnly: true });
    assert.equal(d.kind, 'deny', `${name} passed plan mode`);
  }
});

test('an approval binds to the exact call: yes for one click is not yes for the next', () => {
  const approved = new Set([fp('click', { x: 10, y: 20 })]);
  assert.equal(decide({ tool: 'click', input: { x: 10, y: 20 } }, { ...base, approved }).kind, 'allow');
  assert.equal(decide({ tool: 'click', input: { x: 11, y: 20 } }, { ...base, approved }).kind, 'ask');
});

test('autoApprove (recoverable git destruction) does NOT approve desktop actions', () => {
  // A different switch for a different thing. Collapsing them would turn a
  // flag about `git stash` into permission to click.
  const d = decide({ tool: 'click', input: { x: 1, y: 1 } }, { ...base, autoApprove: true });
  assert.equal(d.kind, 'ask');
});

test('the approval for typing shows the whole text and every Enter it presses', () => {
  const text = `${'a'.repeat(200)}\nrm -rf x\n`;
  const d = decide({ tool: 'type', input: { text } }, base) as { reason: string };
  assert.ok(d.reason.includes('rm -rf x'), 'the tail past 80 characters is shown');
  assert.match(d.reason, /\\n/, 'newlines are visible');
  assert.match(d.reason, /presses Enter 2x/);
});

test('an oversized scroll is refused before the helper runs', async () => {
  const input = { dy: 100_000 };
  const r = await execute({ tool: 'scroll', input }, { ...base, approved: new Set([fp('scroll', input)]) });
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /at most 50/);
});

test('the definitions and the gate name the same eight tools', () => {
  assert.deepEqual(DESKTOP_TOOL_DEFS.map((d) => d.name).sort(), [...DESKTOP_TOOLS].sort());
});

test('every desktop tool offered in TOOLS goes through the desktop ask-branch', () => {
  // The class, not the instance: a desktop tool added to the definitions but
  // forgotten in the gate would fall through decide() to the final allow.
  const defs = new Set(DESKTOP_TOOL_DEFS.map((d) => d.name));
  for (const t of TOOLS) {
    if (!defs.has(t.name)) continue;
    assert.ok(DESKTOP_TOOLS.has(t.name), `${t.name} is offered but not gated`);
    assert.equal(decide({ tool: t.name, input: {} }, base).kind, 'ask', `${t.name} did not ask`);
  }
});

test('desktop tools are offered only on Windows', () => {
  const offered = TOOLS.filter((t) => DESKTOP_TOOLS.has(t.name)).length;
  assert.equal(offered, WIN ? DESKTOP_TOOLS.size : 0);
});

test('without approval the tool stops for the person and nothing runs', async () => {
  const r = await execute({ tool: 'click', input: { x: 5, y: 5 } }, base);
  assert.equal(r.ok, false);
  assert.equal('needsApproval' in r && r.needsApproval, true);
});

test('bad input is refused before the helper runs', async () => {
  const input = { x: 'ten', y: 5 };
  const r = await execute({ tool: 'click', input }, { ...base, approved: new Set([fp('click', input)]) });
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /x and y must be numbers/);
});

// ------------------------------------------------------- read / move (live)

test('screenshot returns a real PNG with the size it claims', { skip: !WIN }, async () => {
  const r = await execute({ tool: 'screenshot', input: {} }, { ...base, approved: new Set([fp('screenshot', {})]) });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
  const ok = r as { content: string; images?: readonly { mime: string; base64: string }[] };
  assert.equal(ok.images?.length, 1);
  const png = Buffer.from(ok.images![0]!.base64, 'base64');
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'PNG magic bytes');
  // IHDR width/height at bytes 16..23, big-endian.
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  assert.ok(w > 0 && h > 0);
  assert.match(ok.content, new RegExp(`${w}x${h} pixels`), 'the text names the size of the image actually sent');
  assert.ok(Math.max(w, h) <= 1568, 'scaled to the long-edge limit');
});

test('the helper reads the window in front and refuses missing controls and non-web addresses', { skip: !WIN }, async () => {
  try {
    const s = await callHelper({ action: 'state' });
    assert.equal(s.ok, true, s.error);
    assert.equal(typeof s['title'], 'string');
    assert.ok('address' in s && 'focus' in s);
    const f = await callHelper({ action: 'find', name: 'no control anywhere is called this 7c1e' });
    assert.equal(f.ok, false);
    assert.match(f.error ?? '', /no control named/);
    const o = await callHelper({ action: 'open', address: 'calc.exe' });
    assert.equal(o.ok, false);
    assert.match(o.error ?? '', /only a web address/);
  } finally {
    closeDesktopHelper();
  }
});

test('coordinate arithmetic round-trips on synthetic screens', { skip: !WIN }, async () => {
  // The part of the DPI contract that can drift in code: screen size ->
  // factor -> screenshot size, and screenshot pixel -> physical pixel.
  const cases = [
    { pw: 3840, ph: 2160, factor: 1568 / 3840, w: 1568, h: 882 },
    { pw: 2560, ph: 1440, factor: 0.6125, w: 1568, h: 882 },
    { pw: 1280, ph: 720, factor: 1, w: 1280, h: 720 },
  ];
  for (const c of cases) {
    for (const [x, y] of [[0, 0], [Math.floor(c.w / 2), Math.floor(c.h / 2)], [c.w - 1, c.h - 1], [123.4, 77.7]] as const) {
      const m = await callHelper({ action: 'map', physicalWidth: c.pw, physicalHeight: c.ph, x, y });
      assert.equal(m.ok, true, m.error);
      assert.ok(Math.abs(Number(m['factor']) - c.factor) < 1e-9, `${c.pw}x${c.ph}: factor ${String(m['factor'])}`);
      assert.equal(m['width'], c.w);
      assert.equal(m['height'], c.h);
      const px = Number(m['physicalX']);
      const py = Number(m['physicalY']);
      assert.ok(px >= 0 && px < c.pw && py >= 0 && py < c.ph, `${c.pw}x${c.ph}: (${x},${y}) mapped off screen to (${px},${py})`);
      // Back into screenshot space: within one screenshot pixel of where we started.
      assert.ok(Math.abs(px * c.factor - x) <= 1, `${c.pw}x${c.ph}: x ${x} -> ${px} -> ${px * c.factor}`);
      assert.ok(Math.abs(py * c.factor - y) <= 1, `${c.pw}x${c.ph}: y ${y} -> ${py} -> ${py * c.factor}`);
    }
  }
});

test('coordinate round-trip at the current display scaling', { skip: !WIN || !INPUT }, async () => {
  // Move to the centre of the SCREENSHOT's pixel space, then read the pointer
  // back through the OS. On this machine the display runs at 100%, so this
  // does NOT observe DPI awareness (measured: removing it did not fail this
  // test). It proves the live path end to end at the current scaling only.
  //
  // Opt-in, like the typing test: it moves the person's pointer, and its
  // outcome depends on their desktop. Measured 2026-09-24 in the full suite:
  // SetCursorPos(1280, 720) read back (2334, 1312) in the same process, twice
  // -- something on the machine was holding the pointer. The helper reported
  // it loudly, which is correct; a proof that fails on the person's desktop
  // state is not.
  const before = await callHelper({ action: 'cursor' });
  assert.equal(before.ok, true, before.error);
  const W = Number(before['width']);
  const H = Number(before['height']);
  const cx = Math.floor(W / 2);
  const cy = Math.floor(H / 2);
  try {
    const moved = await execute(
      { tool: 'mouse_move', input: { x: cx, y: cy } },
      { ...base, approved: new Set([fp('mouse_move', { x: cx, y: cy })]) },
    );
    assert.equal(moved.ok, true, JSON.stringify(moved));
    // The helper's own read-back, taken in the same process right after the
    // move. A separate `cursor` call a second later raced the person's hand:
    // measured in the full suite, pointer at 1420 after a move to 784.
    const at = await callHelper({ action: 'mouse_move', x: cx, y: cy });
    assert.equal(at.ok, true, at.error);
    assert.ok(Math.abs(Number(at['x']) - cx) <= 1, `x: asked ${cx}, pointer at ${String(at['x'])}`);
    assert.ok(Math.abs(Number(at['y']) - cy) <= 1, `y: asked ${cy}, pointer at ${String(at['y'])}`);
  } finally {
    // Put the person's pointer back where it was.
    await callHelper({ action: 'mouse_move', x: Number(before['x']), y: Number(before['y']) });
  }
});

test('a point outside the screenshot is refused, not clamped', { skip: !WIN }, async () => {
  const input = { x: 99_999, y: 5 };
  const r = await execute({ tool: 'mouse_move', input }, { ...base, approved: new Set([fp('mouse_move', input)]) });
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /outside the screenshot/);
});

test('list_windows answers with titles', { skip: !WIN }, async () => {
  const r = await execute({ tool: 'list_windows', input: {} }, { ...base, approved: new Set([fp('list_windows', {})]) });
  assert.equal(r.ok, true, JSON.stringify(r));
});

// ------------------------------------------------------------ input (opt-in)

test('focus, type and keys reach a real window', { skip: !WIN || !INPUT }, async () => {
  const marker = `senka-proof-${Date.now()}`;
  const allow = (tool: string, input: Record<string, unknown>) =>
    execute({ tool, input }, { ...base, approved: new Set([fp(tool, input)]) });

  const saved = await new Promise<string>((res) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { windowsHide: true });
    let t = '';
    p.stdout.on('data', (d: Buffer) => { t += d.toString('utf8'); });
    p.on('close', () => res(t));
  });

  const pad = spawn('notepad.exe', [], { detached: false });
  try {
    await new Promise((r) => setTimeout(r, 2_000));
    const focused = await allow('focus_window', { title: 'Notepad' });
    assert.equal(focused.ok, true, JSON.stringify(focused));

    // A new tab, so an existing Notepad document is never touched.
    await allow('key', { combo: 'ctrl+n' });
    await new Promise((r) => setTimeout(r, 500));
    const typed = await allow('type', { text: marker });
    assert.equal(typed.ok, true, JSON.stringify(typed));
    // The result names the window that actually received the keys.
    assert.match((typed as { content: string }).content, /-> window ".*Notepad.*" \[pid \d+\]/);
    assert.equal((await allow('key', { combo: 'ctrl+a' })).ok, true);
    assert.equal((await allow('key', { combo: 'ctrl+c' })).ok, true);
    await new Promise((r) => setTimeout(r, 300));

    const clip = await new Promise<string>((res) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { windowsHide: true });
      let t = '';
      p.stdout.on('data', (d: Buffer) => { t += d.toString('utf8'); });
      p.on('close', () => res(t));
    });
    assert.equal(clip.trim(), marker, 'what was typed is what the window holds');
  } finally {
    // By the window's TITLE, which carries the marker: Windows 11 Notepad
    // hands a launch to another process, so `pad.pid` is often already gone
    // while the window stays open. Measured 2026-09-24 -- the first run left
    // the Notepad on screen.
    spawn(
      'powershell.exe',
      ['-NoProfile', '-Command', `Get-Process notepad -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*${marker}*' } | Stop-Process -Force`],
      { windowsHide: true },
    );
    spawn('taskkill', ['/pid', String(pad.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    spawn('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -Value $input'], { windowsHide: true }).stdin.end(saved);
  }
});
