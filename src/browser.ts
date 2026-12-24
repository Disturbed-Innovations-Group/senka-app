/**
 * The built-in browser: a headless Chrome or Edge, driven over the Chrome
 * DevTools Protocol with Node's own global WebSocket. No npm dependency.
 *
 * Why it exists. Until this, a worker had two ways to look at a web page: the
 * desktop tools, which aim reliably only at 100% DPI and act on the owner's
 * real screen, and `fetch`, which is an HTTPS GET of the raw bytes. Neither
 * can prove UI work -- open the preview, click the button, read what changed,
 * see the console error. This can.
 *
 * Boundaries, each enforced where the effect happens:
 *
 *   - A FRESH profile per launch, in a temp folder under the state dir: no
 *     cookies, no saved logins, nothing of the owner's. That is why acting in
 *     it runs without asking (browser-policy.ts).
 *   - Every request the browser makes -- navigation, subresource, `fetch` from
 *     `browser_eval`, a redirect, a click, a worker's or a frame's -- passes
 *     the CDP Fetch domain, enabled on the BROWSER target so it covers every
 *     target, and is refused when it aims at (a) the daemon's own port or this
 *     browser's DevTools port, on any host, or (b) loopback/the LAN in a turn
 *     that is not the owner's. Without (a) a page on localhost could drive
 *     Senka's own API as the owner: loopback IS the owner, and the daemon
 *     checks no Origin. NOT seen: WebSocket connections (the Fetch domain
 *     does not intercept them; the daemon serves no WebSocket), and DNS
 *     names that resolve to private addresses (the same limit as `fetch`).
 *   - Popups (window.open, target=_blank) are closed as they appear: one page
 *     per session, the one the model reads.
 *   - Certificate errors are ignored only while the navigation being made is
 *     to loopback (the preview at https://localhost:8080 is self-signed). The
 *     switch is per page, not per host: set when a main-frame navigation
 *     starts, so subresources that a loopback page loads from elsewhere are
 *     also unchecked while it is on screen. Accepted: the profile is empty,
 *     there is nothing on it for a forged certificate to steal.
 *
 * One browser per session, started on first use, killed (taskkill /T) when
 * the session is deleted, when the daemon exits, and after 10 idle minutes.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gate, type ToolDefinition, type ToolResult } from './tools.ts';
import type { PolicyContext } from './policy.ts';
import { isPrivateHost } from './net-private.ts';
import { browserUrlVerdict, BROWSER_READ_TOOLS } from './browser-policy.ts';
import { MAX_BYTES as MAX_IMAGE_BYTES } from './images.ts';

// ------------------------------------------------------------------ limits

/** What one snapshot, eval result or console drain may return. */
export const OUTPUT_CAP = 12_000;
export const IDLE_MS = 10 * 60_000;
const LAUNCH_TIMEOUT_MS = 20_000;
const LOAD_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 30_000;
const CONSOLE_KEEP = 300;

// ------------------------------------------------------------- find a browser

export type BrowserFound = { readonly exe: string } | { readonly why: string };

/**
 * Chrome, then Edge, at the standard Windows paths, or Chromium and Chrome
 * at the standard Linux paths. `SENKA_BROWSER` overrides;
 * when it is set and wrong that is REPORTED, never quietly replaced by another
 * browser the owner did not name.
 */
export function findBrowser(
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (p: string) => boolean = existsSync,
): BrowserFound {
  const forced = env['SENKA_BROWSER'];
  if (forced !== undefined && forced.trim() !== '') {
    return exists(forced.trim()) ? { exe: forced.trim() } : { why: `SENKA_BROWSER is set to ${forced.trim()}, which does not exist` };
  }
  const roots = [env['ProgramFiles'], env['ProgramFiles(x86)'], env['LOCALAPPDATA']].filter(
    (r): r is string => r !== undefined && r !== '',
  );
  const tails = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ];
  const tried: string[] = [];
  for (const t of tails) {
    for (const r of roots) {
      const p = join(r, ...t);
      tried.push(p);
      if (exists(p)) return { exe: p };
    }
  }
  if (process.platform === 'linux') {
    for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
      tried.push(p);
      if (exists(p)) return { exe: p };
    }
  }
  return { why: `no Chrome or Edge found (looked in ${tried.join(', ') || 'no Program Files folders'}); set SENKA_BROWSER to a chromium browser exe` };
}

// ------------------------------------------------------------ CDP connection

type CdpListener = (method: string, params: Record<string, unknown>, sessionId: string | undefined) => void;

/** One WebSocket to the browser; page sessions ride it flattened (sessionId). */
export class Cdp {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly listeners = new Set<CdpListener>();
  private closedWhy: string | null = null;

  private readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => this.onMessage(String(ev.data)));
    ws.addEventListener('close', () => this.fail('the browser connection closed'));
    ws.addEventListener('error', () => this.fail('the browser connection failed'));
  }

  static connect(url: string, timeoutMs = LAUNCH_TIMEOUT_MS): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`DevTools WebSocket did not open within ${timeoutMs} ms`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`DevTools WebSocket to ${url} failed`));
      });
    });
  }

  get closed(): string | null {
    return this.closedWhy;
  }

  on(fn: CdpListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = CALL_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (this.closedWhy !== null) return Promise.reject(new Error(this.closedWhy));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.fail('closed');
    try {
      this.ws.close();
    } catch {
      // Already closed: nothing left to release.
    }
  }

  private fail(why: string): void {
    if (this.closedWhy !== null) return;
    this.closedWhy = why;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
      this.pending.delete(id);
    }
  }

  private onMessage(raw: string): void {
    let m: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string }; sessionId?: string };
    try {
      m = JSON.parse(raw) as typeof m;
    } catch {
      return; // CDP only sends JSON; a torn frame is not something to act on.
    }
    if (typeof m.id === 'number') {
      const p = this.pending.get(m.id);
      if (p === undefined) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error !== undefined) p.reject(new Error(m.error.message ?? 'CDP error'));
      else p.resolve(m.result ?? {});
      return;
    }
    if (typeof m.method === 'string') {
      for (const l of this.listeners) {
        try {
          l(m.method, m.params ?? {}, m.sessionId);
        } catch (e) {
          console.error(`browser: event handler for ${m.method} threw: ${String(e)}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------- snapshot

export interface SnapshotElement {
  readonly ref: number;
  readonly tag: string;
  readonly role: string;
  readonly label: string;
  readonly text: string;
  readonly type?: string;
  readonly value?: string;
  readonly href?: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  /** A <select>'s option texts, " | "-joined (first 20). */
  readonly options?: string;
}

export interface SnapshotData {
  readonly title: string;
  readonly url: string;
  readonly text: string;
  readonly elements: readonly SnapshotElement[];
  /** Interactive elements on the page, including any beyond the ones numbered. */
  readonly total: number;
}

const q = (s: string): string => JSON.stringify(s);

export function formatElement(e: SnapshotElement): string {
  const name = e.label !== '' ? e.label : e.text;
  let line = `[${e.ref}] ${e.role}${name !== '' ? ` ${q(name)}` : ''}`;
  if (e.label !== '' && e.text !== '' && e.text !== e.label) line += ` text=${q(e.text)}`;
  if (e.tag === 'input' || e.tag === 'textarea' || e.tag === 'select') line += ` (${e.tag}${e.type !== undefined && e.type !== '' ? ` type=${e.type}` : ''})`;
  if (e.value !== undefined && e.value !== '') line += ` value=${q(e.value)}`;
  if (e.options !== undefined && e.options !== '') line += ` options: ${e.options}`;
  if (e.checked === true) line += ' checked';
  if (e.disabled === true) line += ' disabled';
  if (e.href !== undefined && e.href !== '') line += ` -> ${e.href}`;
  return line;
}

/**
 * The page as text a model can act on, capped at `max` characters.
 *
 * The element list is what a click needs, so it is protected: the page text is
 * cut first, and whatever was cut is SAID -- a snapshot that silently ends
 * reads as "that is the whole page".
 */
export function formatSnapshot(d: SnapshotData, max = OUTPUT_CAP, tool = 'browser'): string {
  const head = `Page: ${d.title === '' ? '(no title)' : d.title}\nURL: ${d.url}\n`;
  const text = d.text
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== ''))
    .join('\n')
    .trim();
  const lines = d.elements.map(formatElement);

  // Elements get up to 60% of the budget, text gets the rest (and any unused).
  let elemBudget = Math.floor(max * 0.6);
  const elemOut: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > elemBudget) break;
    elemOut.push(l);
    used += l.length + 1;
  }
  elemBudget = used;
  const notes: string[] = [];
  const textBudget = Math.max(0, max - head.length - elemBudget - 200);
  const textOut = text.length <= textBudget ? text : `${text.slice(0, textBudget)}…`;
  if (textOut.length < text.length) notes.push(`page text cut: ${textBudget} of ${text.length} characters shown`);
  if (elemOut.length < lines.length) notes.push(`elements cut: ${elemOut.length} of ${lines.length} numbered elements shown`);
  if (d.total > d.elements.length) notes.push(`${d.total - d.elements.length} more interactive elements were not numbered (limit reached) -- ${tool === 'browser' ? 'scroll or use a selector' : 'only numbered elements can be used'}`);

  const elemHead =
    d.elements.length === 0
      ? 'Interactive elements: none'
      : `Interactive elements (${d.elements.length}; use the number as ref in ${tool}_click / ${tool}_type):`;
  return (
    `${head}\n${textOut === '' ? '(no visible text)' : textOut}\n\n${elemHead}\n${elemOut.join('\n')}` +
    (notes.length > 0 ? `\n\n[TRUNCATED: ${notes.join('; ')}]` : '')
  ).trimEnd();
}

/** Runs in the page. Numbers every visible interactive element with data-senka-ref. */
const SNAPSHOT_JS = `(() => {
  const MAX = 300;
  for (const e of document.querySelectorAll('[data-senka-ref]')) e.removeAttribute('data-senka-ref');
  const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick]';
  const visible = (el) => {
    if (el.getClientRects().length === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const implicit = (el) => {
    const t = el.tagName.toLowerCase(); const ty = (el.getAttribute('type') || '').toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'select') return 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') {
      if (ty === 'checkbox') return 'checkbox';
      if (ty === 'radio') return 'radio';
      if (ty === 'submit' || ty === 'button' || ty === 'reset' || ty === 'image') return 'button';
      if (ty === 'range') return 'slider';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'clickable';
  };
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
  const labelOf = (el) => {
    const a = el.getAttribute('aria-label'); if (a) return a;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.innerText).join(' '); if (t.trim()) return t; }
    if (el.labels && el.labels.length > 0) return Array.from(el.labels).map((l) => l.innerText).join(' ');
    return el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || (el.tagName === 'INPUT' && ['submit','button','reset'].includes(el.type) ? el.value : '') || '';
  };
  const out = []; let total = 0;
  for (const el of document.querySelectorAll(SEL)) {
    if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
    if (!visible(el)) continue;
    total++;
    if (out.length >= MAX) continue;
    const ref = out.length + 1;
    el.setAttribute('data-senka-ref', String(ref));
    const tag = el.tagName.toLowerCase();
    const e = { ref, tag, role: el.getAttribute('role') || implicit(el), label: clean(labelOf(el)), text: tag === 'select' ? '' : clean(el.innerText) };
    if (tag === 'select') e.options = Array.from(el.options).slice(0, 20).map((o) => clean(o.text)).join(' | ');
    if (tag === 'input') e.type = el.type;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      e.value = el.type === 'password' ? (el.value ? '•'.repeat(Math.min(el.value.length, 12)) : '') : clean(tag === 'select' ? (el.selectedOptions[0] ? el.selectedOptions[0].text : el.value) : el.value);
    }
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) e.checked = el.checked;
    else if (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') e.checked = true;
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') e.disabled = true;
    if (tag === 'a') e.href = el.getAttribute('href') || '';
    out.push(e);
  }
  return { title: document.title, url: location.href, text: document.body ? document.body.innerText : '', elements: out, total };
})()`;

/** Runs in the page: find the target by ref or selector, scroll it into view, say where it is. */
function locateJs(ref: number | undefined, selector: string | undefined): string {
  return `((ref, selector) => {
    let el;
    if (ref !== null) { el = document.querySelector('[data-senka-ref="' + ref + '"]'); if (!el) return { error: 'no element [' + ref + '] -- refs come from the LAST browser_snapshot; take a new one' }; }
    else { el = document.querySelector(selector); if (!el) return { error: 'no element matches ' + JSON.stringify(selector) }; }
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    const desc = el.tagName.toLowerCase() + ((el.innerText || el.value || el.getAttribute('aria-label') || '').trim() ? ' ' + JSON.stringify((el.innerText || el.value || el.getAttribute('aria-label')).trim().replace(/\\s+/g, ' ').slice(0, 60)) : '');
    const covered = hit && hit !== el && !el.contains(hit) && !hit.contains(el) ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') : null;
    return { x, y, w: r.width, h: r.height, desc, covered, tag: el.tagName.toLowerCase() };
  })(${ref === undefined ? 'null' : String(ref)}, ${JSON.stringify(selector ?? '')})`;
}

// --------------------------------------------------------------- key table

const KEYS: Readonly<Record<string, { key: string; code: string; vk: number; text?: string }>> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};
const MODIFIERS: Readonly<Record<string, number>> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };

/** One scrollable box: what it is, where it is scrolled, and how far it can go. */
export interface ScrollBox {
  readonly desc: string;
  readonly y: number;
  readonly max: number;
}

/** Where the page and the boxes under the pointer are scrolled (see Browser.scroll). */
export interface ScrollProbe {
  readonly page: { readonly y: number; readonly max: number };
  /**
   * Every scrollable box under the pointer that is not the document, nearest
   * first, up to the body. The whole chain, not only the nearest: a wheel that
   * finds the nearest box at its end CHAINS to the next one out, and that
   * parent is what moves. Measured 2026-10-14 by an independent test: an inner
   * log at its top, its parent at 2 screens -- the wheel moved the parent, and
   * an answer that read only the inner box said "Nothing moved".
   */
  readonly boxes: readonly ScrollBox[];
}

/** Page-side expression answering a ScrollProbe for the point (x, y). Runs in the page, so it is plain JS. */
export function scrollProbe(x: number, y: number): string {
  return `((x, y) => {
    const page = { y: Math.round(scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) };
    const boxes = [];
    // The body is its own scroller only when its overflow does not go to the
    // viewport: <html> has an overflow of its own (standards mode). Otherwise
    // the body's scrolling IS the page's, already read above as scrollY.
    // Found 2026-10-14 by an independent test: html{overflow:hidden} with
    // body{overflow-y:auto} scrolled the body while the answer said "page 0 of 0".
    const bodyScrolls = document.scrollingElement !== document.body && getComputedStyle(document.documentElement).overflowY !== 'visible';
    let el = document.elementFromPoint(x, y);
    while (el && el !== document.documentElement && (el !== document.body || bodyScrolls) && boxes.length < 8) {
      const o = getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll' || o === 'overlay') && el.scrollHeight > el.clientHeight + 1) {
        const cls = [...el.classList].slice(0, 2).map((c) => '.' + c).join('');
        const desc = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls;
        boxes.push({ desc, y: Math.round(el.scrollTop), max: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)) });
      }
      el = el.parentElement;
    }
    return { page, boxes };
  })(${Math.round(x)}, ${Math.round(y)})`;
}

/**
 * The answer to browser_scroll, from where things were before and after.
 *
 * Says what moved and by how much -- the nearest scroller, any outer one the
 * wheel chained to, the page -- or, when nothing did, whether the end in that
 * direction is really reached. So a worker repeating the same wheel sees
 * progress as a changing number, and a worker at the end is told to stop.
 */
export function describeScroll(dy: number, before: ScrollProbe, after: ScrollProbe): string {
  const dir = dy > 0 ? 'down' : 'up';
  const edge = dy > 0 ? 'bottom' : 'top';
  const head = `wheel ${dir} ${Math.abs(dy)} px at the middle of the viewport`;
  const page = `page ${after.page.y} of ${after.page.max}`;
  const atEdge = (y: number, max: number): boolean => (dy > 0 ? y >= max : y <= 0);
  const way = (d: number): string => `moved ${Math.abs(d)} px ${d > 0 ? 'down' : 'up'}`;
  // The same box before and after: same place in the chain, same description.
  const was = (i: number): ScrollBox | null => {
    const b = before.boxes[i];
    return b !== undefined && b.desc === after.boxes[i]?.desc ? b : null;
  };
  const chain = after.boxes.length > 0 ? after.boxes : before.boxes;
  const paired = after.boxes.length > 0;
  const parts: string[] = [];
  let boxMoved = false;
  chain.forEach((box, i) => {
    const prev = paired ? was(i) : null;
    const moved = prev === null ? null : box.y - prev.y;
    if (moved !== null && moved !== 0) boxMoved = true;
    if (i === 0) {
      parts.push(
        `scroller under the pointer ${box.desc}: ${box.y} of ${box.max}` +
          (moved === null
            ? ''
            : moved !== 0
              ? ` (${way(moved)})`
              : atEdge(box.y, box.max)
                ? ` (did not move: already at the ${edge})`
                : ` (did not move, though not at the ${edge})`),
      );
    } else if (moved !== null && moved !== 0) {
      parts.push(`outer scroller ${box.desc} took the wheel: ${box.y} of ${box.max} (${way(moved)})`);
    }
  });
  const pageMoved = after.page.y - before.page.y;
  parts.push(pageMoved !== 0 ? `${page} (${way(pageMoved)})` : page);
  if (pageMoved !== 0 || boxMoved) return `${head}; ${parts.join('; ')}`;
  // Nothing moved. Only an end that is really there is called the end: every
  // box the wheel could chain to, and the page, at their end in that
  // direction. A wheel the page did not take is not the same fact.
  const ended = chain.every((b) => atEdge(b.y, b.max)) && atEdge(after.page.y, after.page.max);
  return (
    `${head}; ${parts.join('; ')}\n` +
    (ended
      ? `Nothing moved: the ${edge} is reached here${chain.length === 0 && after.page.max === 0 ? ' (nothing under the pointer scrolls)' : ''}. Scrolling the same way again will not change this -- try another approach (browser_eval to set scrollTop, or a different element).`
      : `Nothing moved, though the ${edge} is not reached: the page did not take the wheel. Do not repeat it blindly -- set scrollTop with browser_eval, or check what is under the middle of the viewport.`)
  );
}

export interface KeyPress {
  readonly key: string;
  readonly code: string;
  readonly vk: number;
  readonly text?: string;
  readonly modifiers: number;
}

/** "Enter", "Control+A", "Shift+Tab", "a", "F5" -> what CDP dispatches. */
export function parseKey(spec: string): KeyPress | { error: string } {
  const parts = spec.split('+').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) return { error: 'empty key' };
  let modifiers = 0;
  for (const m of parts.slice(0, -1)) {
    const bit = MODIFIERS[m.toLowerCase()];
    if (bit === undefined) return { error: `unknown modifier ${m} (Alt, Control, Meta, Shift)` };
    modifiers |= bit;
  }
  const last = parts[parts.length - 1] as string;
  const named = KEYS[last.toLowerCase()];
  const plainText = (modifiers & ~8) === 0; // only Shift (or nothing) still types text
  if (named !== undefined) {
    return { key: named.key, code: named.code, vk: named.vk, ...(named.text !== undefined && plainText ? { text: named.text } : {}), modifiers };
  }
  const f = /^f([1-9]|1[0-2])$/i.exec(last);
  if (f !== null) return { key: last.toUpperCase(), code: last.toUpperCase(), vk: 111 + Number(f[1]), modifiers };
  if ([...last].length === 1) {
    const ch = last;
    const up = ch.toUpperCase();
    const code = /[a-z]/i.test(ch) ? `Key${up}` : /[0-9]/.test(ch) ? `Digit${ch}` : '';
    const vk = /[a-z0-9]/i.test(ch) ? up.charCodeAt(0) : 0;
    return { key: ch, code, vk, ...(plainText ? { text: ch } : {}), modifiers };
  }
  return { error: `unknown key ${JSON.stringify(last)} (Enter, Tab, Escape, Backspace, Delete, Space, Arrow*, Home, End, PageUp, PageDown, F1-F12, or one character)` };
}

// ------------------------------------------------------------ one browser

const livePids = new Map<number, string | undefined>();
let exitHookInstalled = false;

/** The daemon exiting any way at all takes its browsers with it. Synchronous: 'exit' allows nothing else. */
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const [pid, dir] of livePids) {
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
        else process.kill(pid, 'SIGKILL');
      } catch {
        // Best effort at exit: there is no one left to report to.
      }
      if (dir === undefined) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // The profile of a browser that would not die may still be locked.
      }
    }
  });
}

/** How long close() waits for the killed browser to exit before removing its profile anyway. */
export const CLOSE_EXIT_WAIT_MS = 90_000;

/**
 * The longest a close() can take end to end: Browser.close (2 s) + its exit
 * wait (3 s) + the exit wait after taskkill + rm's retries (20, linear 250 ms
 * backoff, ~52 s). A caller that waits for the profile to disappear must wait
 * at least this long, or it gives up while close() is still working --
 * measured 2026-10-03 at 100% CPU, the exit came after the 90 s wait and a
 * test polling for 120 s failed on a profile about to be removed.
 */
export const CLOSE_BUDGET_MS = 5_000 + CLOSE_EXIT_WAIT_MS + 60_000;

async function killTree(pid: number): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    return;
  }
  await new Promise<void>((resolve) => {
    const k = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, shell: false });
    k.on('exit', () => resolve());
    k.on('error', (e) => {
      console.error(`browser: taskkill of ${pid} failed: ${String(e)}`);
      resolve();
    });
  });
}

export interface InstanceOptions {
  readonly exe: string;
  /** Folder the temp profile goes under. */
  readonly root: string;
  /** Saved profile directory, reserved by the caller for one live browser at a time. */
  readonly persistentProfileDir?: string;
  /** If supplied, Chromium gets this environment in place of the parent's. */
  readonly childEnv?: NodeJS.ProcessEnv;
  /** Asked per request: may pages reach loopback / the LAN? */
  readonly privateNetwork: () => boolean;
  /** Ports refused on every host (the daemon's own). */
  readonly blockedPorts: () => readonly number[];
}

const isLoopbackHost = (h: string): boolean => {
  const x = h.toLowerCase().replace(/^\[|\]$/g, '');
  return x === 'localhost' || x.endsWith('.localhost') || x === '::1' || /^127\./.test(x);
};

function effectivePort(u: URL): number {
  if (u.port !== '') return Number(u.port);
  return u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : u.protocol === 'http:' || u.protocol === 'ws:' ? 80 : -1;
}

export class BrowserInstance {
  private proc: ChildProcess | null = null;
  private cdp: Cdp | null = null;
  private page = '';
  private targetId = '';
  private mainFrame = '';
  private devtoolsPort = -1;
  private tempProfile: string | undefined;
  private exited: string | null = null;
  /** Alive but unusable (a dialog that would not close). Kept apart from `exited`, which close() reads as "nothing left to kill". */
  private broken: string | null = null;
  private ignoringCerts: boolean | null = null;
  private readonly consoleBuf: string[] = [];
  private consoleDropped = 0;
  private readonly docStatus = new Map<string, number>();
  private loads = 0;
  private starts = 0;

  private readonly o: InstanceOptions;

  constructor(o: InstanceOptions) {
    this.o = o;
  }

  /** Null while usable; otherwise why not. */
  get dead(): string | null {
    return this.exited ?? this.broken ?? this.cdp?.closed ?? null;
  }

  async launch(): Promise<void> {
    installExitHook();
    const profile = this.o.persistentProfileDir ?? join(this.o.root, `p-${randomUUID()}`);
    if (this.o.persistentProfileDir === undefined) this.tempProfile = profile;
    await mkdir(profile, { recursive: true });
    if (this.o.persistentProfileDir !== undefined) {
      // The port file can point at a DevTools endpoint from a previous launch.
      for (const file of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']) {
        await rm(join(profile, file), { force: true });
      }
    }
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--metrics-recording-only',
      '--password-store=basic',
      '--window-size=1280,800',
      'about:blank',
    ];
    const proc = spawn(this.o.exe, args, { stdio: 'ignore', windowsHide: true, shell: false, env: this.o.childEnv });
    this.proc = proc;
    let spawnError: string | null = null;
    proc.on('error', (e) => (spawnError = `could not start ${this.o.exe}: ${e.message}`));
    proc.on('exit', (code) => {
      this.exited = `the browser process exited (code ${String(code)})`;
      if (proc.pid !== undefined) livePids.delete(proc.pid);
    });
    if (proc.pid !== undefined) livePids.set(proc.pid, this.tempProfile);

    // The DevTools port is chosen by the browser (port 0) and written here.
    const portFile = join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
    let wsUrl = '';
    while (Date.now() < deadline) {
      if (spawnError !== null) throw new Error(spawnError);
      if (this.exited !== null) throw new Error(`${this.exited} before DevTools came up`);
      try {
        const [port, path] = (await readFile(portFile, 'utf8')).split(/\r?\n/);
        if (port !== undefined && path !== undefined && /^\d+$/.test(port) && path.startsWith('/')) {
          this.devtoolsPort = Number(port);
          wsUrl = `ws://127.0.0.1:${port}${path}`;
          break;
        }
      } catch {
        // Not written yet.
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (wsUrl === '') {
      await this.close();
      throw new Error(`the browser did not open DevTools within ${LAUNCH_TIMEOUT_MS} ms`);
    }

    const cdp = await Cdp.connect(wsUrl);
    this.cdp = cdp;
    cdp.on((m, p, s) => this.onEvent(m, p, s));

    const targets = (await cdp.send('Target.getTargets')) as { targetInfos?: { targetId: string; type: string }[] };
    let page = targets.targetInfos?.find((t) => t.type === 'page')?.targetId;
    if (page === undefined) page = String((await cdp.send('Target.createTarget', { url: 'about:blank' }))['targetId']);
    this.targetId = page;
    this.page = String((await cdp.send('Target.attachToTarget', { targetId: page, flatten: true }))['sessionId']);

    // The request guard sits on the BROWSER, not the page: enabled there, the
    // Fetch domain sees every request of every target -- the page, its
    // cross-site frames, workers, service workers and any popup. A guard on
    // the page alone misses all of those.
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });

    const s = this.page;
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Runtime.enable', {}, s);
    await cdp.send('Network.enable', {}, s);
    await cdp.send('Log.enable', {}, s);
    const tree = (await cdp.send('Page.getFrameTree', {}, s)) as { frameTree?: { frame?: { id?: string } } };
    this.mainFrame = tree.frameTree?.frame?.id ?? '';
    await this.setIgnoreCerts(false);
    // Popups are closed as they appear (their requests are guarded meanwhile).
    // Only now: our own page must be known first, or its creation event
    // would read as a popup.
    await cdp.send('Target.setDiscoverTargets', { discover: true });
  }

  async close(): Promise<void> {
    const pid = this.proc?.pid;
    if (pid !== undefined && this.exited === null) {
      const exitWithin = (ms: number): Promise<boolean> =>
        new Promise<boolean>((r) => {
          if (this.proc === null || this.exited !== null) return r(true);
          const t = setTimeout(() => r(false), ms);
          t.unref();
          this.proc.once('exit', () => {
            clearTimeout(t);
            r(true);
          });
        });
      // Asked first, so the browser shuts down its own way...
      if (this.cdp !== null && this.cdp.closed === null) await this.cdp.send('Browser.close', {}, undefined, 2_000).catch(() => {});
      await exitWithin(3_000);
      // ...and the whole tree killed regardless: a renderer or GPU process
      // that outlived its parent is exactly the leak this exists to prevent.
      await killTree(pid);
      // taskkill answers before Windows has released the process and its
      // files -- measured under full CPU load: 50 s between "terminated" and
      // the exit event. The profile cannot be removed before that.
      if (!(await exitWithin(CLOSE_EXIT_WAIT_MS))) console.error(`browser: pid ${pid} still has not exited ${CLOSE_EXIT_WAIT_MS / 1000} s after taskkill`);
    }
    this.cdp?.close();
    if (pid !== undefined) livePids.delete(pid);
    this.exited ??= 'closed';
    if (this.tempProfile !== undefined) {
      await rm(this.tempProfile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch((e: unknown) =>
        console.error(`browser: temp profile ${this.tempProfile} not removed: ${String(e)}`),
      );
    }
  }

  // ------------------------------------------------------------ events

  private note(line: string): void {
    this.consoleBuf.push(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
    if (this.consoleBuf.length > CONSOLE_KEEP) {
      this.consoleBuf.shift();
      this.consoleDropped++;
    }
  }

  /** Why a request is refused, or null. The boundary: see the file header. */
  requestRefusal(raw: string): string | null {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null; // Not a URL the network layer will act on.
    }
    if (u.protocol === 'file:') return 'file: URLs are refused';
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return null;
    const port = effectivePort(u);
    if (port === this.devtoolsPort || this.o.blockedPorts().includes(port)) {
      return `port ${port} is Senka's own (or this browser's DevTools); pages may never reach it`;
    }
    if (!this.o.privateNetwork() && isPrivateHost(u.hostname)) {
      return `${u.hostname} is this machine or its LAN, which only the owner's sessions may reach`;
    }
    return null;
  }

  private async setIgnoreCerts(on: boolean): Promise<void> {
    if (this.ignoringCerts === on || this.cdp === null) return;
    await this.cdp.send('Security.setIgnoreCertificateErrors', { ignore: on }, this.page);
    this.ignoringCerts = on;
  }

  private onEvent(method: string, p: Record<string, unknown>, session: string | undefined): void {
    const cdp = this.cdp;
    if (cdp === null) return;

    if (method === 'Fetch.requestPaused') {
      const req = p['request'] as { url?: string; method?: string } | undefined;
      const url = req?.url ?? '';
      const id = String(p['requestId']);
      const why = this.requestRefusal(url);
      if (why !== null) {
        this.note(`[blocked] ${req?.method ?? 'GET'} ${url}: ${why}`);
        void cdp.send('Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' }, session).catch(() => {});
        return;
      }
      // A main-frame navigation decides the certificate switch for what follows.
      const isMainDoc = p['resourceType'] === 'Document' && p['frameId'] === this.mainFrame;
      const go = async (): Promise<void> => {
        if (isMainDoc) {
          let loop = false;
          try {
            loop = isLoopbackHost(new URL(url).hostname);
          } catch {
            loop = false;
          }
          await this.setIgnoreCerts(loop).catch((e: unknown) => this.note(`[browser] certificate switch failed: ${String(e)}`));
        }
        await cdp.send('Fetch.continueRequest', { requestId: id }, session);
      };
      void go().catch((e: unknown) => {
        // Often the request's page went away meanwhile. But a request that is
        // neither continued nor failed stays paused, and the page hangs on it
        // with nothing saying why: noted for browser_console, and failed so
        // the page gets an error instead of a wait.
        this.note(`[browser] ${req?.method ?? 'GET'} ${url} could not be let through: ${String(e)}`);
        void cdp
          .send('Fetch.failRequest', { requestId: id, errorReason: 'Failed' }, session)
          .catch((f: unknown) => this.note(`[browser] ${url} could not be failed either: ${String(f)}`));
      });
      return;
    }

    if (method === 'Target.targetCreated') {
      const info = p['targetInfo'] as { type?: string; url?: string; targetId?: string } | undefined;
      const tid = info?.targetId ?? '';
      if (info?.type !== 'page' || tid === '' || tid === this.targetId) return;
      // One page per session: a second one is a page nothing reads, and the
      // model would never know it exists.
      this.note(`[popup closed] ${info.url ?? ''} -- this browser keeps one page; open it with browser_open instead`);
      void cdp.send('Target.closeTarget', { targetId: tid }).catch((e: unknown) => this.note(`[browser] popup ${tid} could not be closed: ${String(e)}`));
      return;
    }

    if (method === 'Page.javascriptDialogOpening') {
      this.note(`[dialog] ${String(p['type'])}: ${String(p['message'])} (accepted automatically)`);
      void cdp.send('Page.handleJavaScriptDialog', { accept: true }, session).catch((e: unknown) => {
        // A dialog left open blocks the page's script for good: every later
        // call would time out with no reason given. Said, and the instance
        // marked dead, so the next call starts a fresh browser and says so.
        this.note(`[dialog] could not be dismissed: ${String(e)}`);
        this.broken ??= `a JavaScript dialog could not be dismissed (${String(e)})`;
      });
      return;
    }

    if (session !== this.page && method !== 'Runtime.exceptionThrown' && method !== 'Runtime.consoleAPICalled') return;

    switch (method) {
      case 'Page.loadEventFired':
        this.loads++;
        return;
      case 'Page.frameStartedLoading':
        if (p['frameId'] === this.mainFrame) this.starts++;
        return;
      case 'Network.responseReceived': {
        if (p['type'] === 'Document') {
          const r = p['response'] as { status?: number; url?: string } | undefined;
          if (typeof p['loaderId'] === 'string' && typeof r?.status === 'number') {
            this.docStatus.set(p['loaderId'], r.status);
            if (this.docStatus.size > 50) this.docStatus.delete(this.docStatus.keys().next().value as string);
          }
          if (typeof r?.status === 'number' && r.status >= 400) this.note(`[network] document ${r.url ?? ''} -> ${r.status}`);
        } else {
          const r = p['response'] as { status?: number; url?: string } | undefined;
          if (typeof r?.status === 'number' && r.status >= 400) this.note(`[network] ${String(p['type'] ?? '')} ${r.url ?? ''} -> ${r.status}`);
        }
        return;
      }
      case 'Network.loadingFailed': {
        const reason = String(p['errorText'] ?? '');
        if (p['canceled'] === true || reason === 'net::ERR_BLOCKED_BY_CLIENT') return; // [blocked] already said it
        this.note(`[network failed] ${String(p['type'] ?? '')} request ${String(p['requestId'])}: ${reason}`);
        return;
      }
      case 'Network.requestWillBeSent':
        return;
      case 'Runtime.consoleAPICalled': {
        const args = (p['args'] as { value?: unknown; description?: string; unserializableValue?: string; type?: string }[] | undefined) ?? [];
        const text = args
          .map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : (a.unserializableValue ?? a.description ?? a.type ?? '')))
          .join(' ');
        const st = p['stackTrace'] as { callFrames?: { url?: string; lineNumber?: number }[] } | undefined;
        const at = st?.callFrames?.[0];
        this.note(`[console.${String(p['type'])}] ${text}${at?.url ? ` (${at.url}:${(at.lineNumber ?? 0) + 1})` : ''}`);
        return;
      }
      case 'Runtime.exceptionThrown': {
        const d = p['exceptionDetails'] as { text?: string; exception?: { description?: string }; url?: string; lineNumber?: number } | undefined;
        this.note(`[exception] ${d?.exception?.description ?? d?.text ?? 'uncaught exception'}${d?.url ? ` (${d.url}:${(d.lineNumber ?? 0) + 1})` : ''}`);
        return;
      }
      case 'Log.entryAdded': {
        const e = p['entry'] as { level?: string; text?: string; url?: string; source?: string } | undefined;
        if (e?.source === 'network' && /ERR_BLOCKED_BY_CLIENT/.test(e.text ?? '')) return;
        this.note(`[log.${e?.level ?? 'info'}] ${e?.text ?? ''}${e?.url ? ` (${e.url})` : ''}`);
        return;
      }
    }
  }

  // ------------------------------------------------------------ helpers

  private need(): Cdp {
    const why = this.dead;
    if (why !== null || this.cdp === null) throw new Error(why ?? 'the browser is not started');
    return this.cdp;
  }

  private async evaluate(expression: string, timeoutMs = 15_000): Promise<unknown> {
    const r = (await this.need().send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true, timeout: timeoutMs },
      this.page,
      timeoutMs + 5_000,
    )) as { result?: { value?: unknown; type?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (r.exceptionDetails !== undefined) {
      throw new PageError(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'the page threw');
    }
    return r.result?.value;
  }

  private async where(): Promise<{ url: string; title: string }> {
    const v = (await this.evaluate('({ url: location.href, title: document.title })')) as { url?: string; title?: string } | undefined;
    return { url: v?.url ?? '', title: v?.title ?? '' };
  }

  /** After an action: if it started a navigation, wait for it to load. */
  private async settle(startsBefore: number, loadsBefore: number): Promise<string> {
    await new Promise((r) => setTimeout(r, 350));
    if (this.starts === startsBefore) return '';
    const deadline = Date.now() + 15_000;
    while (this.loads === loadsBefore && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    return this.loads === loadsBefore ? ' (a navigation started and had not finished loading after 15 s)' : '';
  }

  async currentUrl(): Promise<string> {
    return (await this.where()).url;
  }

  /** The page's title, for the panel's browser view (where() is private). */
  async pageTitle(): Promise<string> {
    return (await this.where()).title;
  }

  // ------------------------------------------------------------ tools

  /** `loadMs`: how long the page may take to answer and load; a caller drawing from a dev server gives it more. */
  async open(url: string, loadMs = LOAD_TIMEOUT_MS): Promise<string> {
    const v = browserUrlVerdict(url, this.o.privateNetwork());
    if (!v.ok) throw new Error(v.reason);
    const cdp = this.need();
    const loadsBefore = this.loads;
    const nav = (await cdp.send('Page.navigate', { url: v.url.href }, this.page, loadMs + 5_000)) as {
      loaderId?: string;
      errorText?: string;
    };
    if (nav.errorText !== undefined && nav.errorText !== '') {
      const blocked = nav.errorText === 'net::ERR_BLOCKED_BY_CLIENT';
      const last = this.consoleBuf.filter((l) => l.startsWith('[blocked]')).at(-1);
      throw new Error(blocked ? `navigation refused by the browser guard${last !== undefined ? `: ${last}` : ''}` : `navigation failed: ${nav.errorText}`);
    }
    let note = '';
    if (nav.loaderId !== undefined) {
      const deadline = Date.now() + loadMs;
      while (this.loads === loadsBefore && Date.now() < deadline) {
        if (this.dead !== null) throw new Error(this.dead);
        await new Promise((r) => setTimeout(r, 50));
      }
      if (this.loads === loadsBefore) note = `\nNOTE: the load event did not fire within ${loadMs / 1000} s; the page may still be loading`;
    }
    const at = await this.where();
    const status = nav.loaderId !== undefined ? this.docStatus.get(nav.loaderId) : undefined;
    return (
      `Opened ${at.url}\nstatus: ${status !== undefined ? status : v.url.protocol === 'http:' || v.url.protocol === 'https:' ? 'unknown' : `n/a (${v.url.protocol} URL)`}\n` +
      `title: ${at.title === '' ? '(none)' : at.title}${note}`
    );
  }

  async snapshot(): Promise<string> {
    const d = (await this.evaluate(SNAPSHOT_JS)) as SnapshotData;
    return formatSnapshot(d);
  }

  private async locate(input: Readonly<Record<string, unknown>>): Promise<{ x: number; y: number; desc: string; covered: string | null; tag: string; ref?: number; selector?: string }> {
    const ref = typeof input['ref'] === 'number' ? input['ref'] : typeof input['ref'] === 'string' && /^\d+$/.test(input['ref']) ? Number(input['ref']) : undefined;
    const selector = typeof input['selector'] === 'string' && input['selector'].trim() !== '' ? input['selector'] : undefined;
    if (ref === undefined && selector === undefined) throw new Error('give `ref` (a number from browser_snapshot) or `selector` (CSS)');
    const r = (await this.evaluate(locateJs(ref, ref === undefined ? selector : undefined))) as
      | { error: string }
      | { x: number; y: number; w: number; h: number; desc: string; covered: string | null; tag: string };
    if ('error' in r) throw new Error(r.error);
    if (r.w === 0 || r.h === 0) throw new Error(`${r.desc} has no size on screen (hidden or collapsed)`);
    return { ...r, ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) };
  }

  async click(input: Readonly<Record<string, unknown>>): Promise<string> {
    const cdp = this.need();
    const t = await this.locate(input);
    const s0 = this.starts;
    const l0 = this.loads;
    const base = { x: t.x, y: t.y, button: 'left', clickCount: 1 };
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: t.x, y: t.y }, this.page);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, this.page);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base }, this.page);
    const wait = await this.settle(s0, l0);
    const at = await this.where();
    return (
      `clicked ${t.ref !== undefined ? `[${t.ref}] ` : ''}${t.desc}` +
      (t.covered !== null ? ` -- NOTE: the point was covered by ${t.covered}, which received the click` : '') +
      `\nnow at ${at.url} "${at.title}"${wait}`
    );
  }

  async type(input: Readonly<Record<string, unknown>>): Promise<string> {
    const cdp = this.need();
    const text = typeof input['text'] === 'string' ? input['text'] : '';
    const t = await this.locate(input);
    const target = t.ref !== undefined ? `document.querySelector('[data-senka-ref="${t.ref}"]')` : `document.querySelector(${JSON.stringify(t.selector)})`;
    if (t.tag === 'select') {
      const chosen = (await this.evaluate(`((el, want) => {
        const w = want.trim().toLowerCase();
        const o = Array.from(el.options).find((o) => o.value.toLowerCase() === w || o.text.trim().toLowerCase() === w);
        if (!o) return { error: 'no option ' + JSON.stringify(want) + '; options: ' + Array.from(el.options).map((o) => o.text.trim()).join(' | ') };
        el.value = o.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
        return { text: o.text.trim() };
      })(${target}, ${JSON.stringify(text)})`)) as { error: string } | { text: string };
      if ('error' in chosen) throw new Error(chosen.error);
      return `selected ${JSON.stringify(chosen.text)} in ${t.desc}`;
    }
    // Focus and select what is there, so the text REPLACES it (a fill, not an append).
    await this.evaluate(`((el) => {
      el.focus();
      if (typeof el.select === 'function' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) el.select();
      else if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
    })(${target})`);
    if (text !== '') await cdp.send('Input.insertText', { text }, this.page);
    else await this.press('Delete');
    let tail = '';
    if (input['submit'] === true) {
      const s0 = this.starts;
      const l0 = this.loads;
      await this.press('Enter');
      tail = ` and pressed Enter${await this.settle(s0, l0)}`;
    }
    const now = (await this.evaluate(`((el) => el ? (el.type === 'password' ? '•'.repeat(Math.min((el.value || '').length, 12)) : (el.value !== undefined ? el.value : el.innerText)) : null)(${target})`)) as string | null;
    return `typed ${text.length} characters into ${t.desc}${tail}` + (now !== null ? `\nvalue now: ${JSON.stringify(String(now).slice(0, 300))}` : '\n(the element is gone after that -- the page changed)');
  }

  async press(spec: string): Promise<string> {
    const cdp = this.need();
    const k = parseKey(spec);
    if ('error' in k) throw new Error(k.error);
    const common = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers };
    await cdp.send('Input.dispatchKeyEvent', { type: k.text !== undefined ? 'keyDown' : 'rawKeyDown', ...common, ...(k.text !== undefined ? { text: k.text, unmodifiedText: k.text } : {}) }, this.page);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common }, this.page);
    return `pressed ${spec}`;
  }

  /**
   * browser_press: the key, and what it left focused -- its value and the page's
   * scroll. Measured 2026-10-30 (session 7a67b828): a worker stepped a slider with
   * PageUp, and the bare "pressed PageUp" answered every press the same, so the
   * fifth was ended as "asked for the same thing" (agent-loop.ts repeatMoved
   * needs a changing answer to see the work moving).
   */
  async pressTool(spec: string): Promise<string> {
    const head = await this.press(spec);
    const state = (await this.evaluate(`(() => {
      const el = document.activeElement;
      let f = 'nothing';
      if (el && el !== document.body && el !== document.documentElement) {
        const name = (el.getAttribute('aria-label') || el.getAttribute('name') || el.id || (el.innerText || '').trim()).replace(/\\s+/g, ' ').slice(0, 60);
        f = el.tagName.toLowerCase() + (el.getAttribute('role') ? '[role=' + el.getAttribute('role') + ']' : '') + (name ? ' ' + JSON.stringify(name) : '');
        const v = el.getAttribute('aria-valuenow') ?? (el.type === 'password' ? null : el.value);
        if (v !== null && v !== undefined && v !== '') f += ' value=' + JSON.stringify(String(v).slice(0, 80));
        if (typeof el.selectionStart === 'number') f += ' caret=' + el.selectionStart;
      }
      return 'focus: ' + f + '; page scrolled ' + Math.round(scrollY);
    })()`)) as string;
    return `${head}\n${state}`;
  }

  /**
   * A real wheel at the middle of the viewport, and where it moved what.
   *
   * The wheel scrolls the box UNDER the pointer, which in an app is usually an
   * inner scroller (a log, a list), not the document. Until 2026-10-14 the
   * answer read only the document's position. Measured that day in session
   * b801d0f5: an app whose log scrolls inside a div answered "page scroll
   * position 0 of 0" to every wheel, while the log really went 35959 -> 26559.
   * Five honest steps of -200 px looked like five identical answers, and the
   * loop ended the run as "asked for the same thing". So the answer names the
   * box that scrolls under the pointer and its position before and after: a
   * wheel that moved something reads differently each time, and one that hit
   * the end says so in words.
   */
  async scroll(dy: number): Promise<string> {
    const cdp = this.need();
    const size = (await this.evaluate('({ w: innerWidth, h: innerHeight })')) as { w: number; h: number };
    const x = size.w / 2;
    const y = size.h / 2;
    const before = (await this.evaluate(scrollProbe(x, y))) as ScrollProbe;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }, this.page);
    // A wheel can animate (smooth scrolling) or land a frame late, so the
    // position is read until it has moved and settled, for at most a second.
    const key = (p: ScrollProbe): string => `${p.page.y}|${p.boxes.map((b) => b.y).join(',')}`;
    let after = before;
    let last = '';
    for (let waited = 0; waited < 1000; waited += 100) {
      await new Promise((r) => setTimeout(r, 100));
      after = (await this.evaluate(scrollProbe(x, y))) as ScrollProbe;
      const k = key(after);
      if (k !== key(before) && k === last) break;
      last = k;
    }
    return describeScroll(dy, before, after);
  }

  async screenshot(fullPage: boolean): Promise<{ text: string; mime: string; base64: string }> {
    const cdp = this.need();
    const params: Record<string, unknown> = { format: 'png' };
    let dims = '';
    if (fullPage) {
      const m = (await cdp.send('Page.getLayoutMetrics', {}, this.page)) as { cssContentSize?: { width: number; height: number } };
      const w = Math.ceil(m.cssContentSize?.width ?? 1280);
      const h = Math.min(Math.ceil(m.cssContentSize?.height ?? 800), 16_384);
      params['captureBeyondViewport'] = true;
      params['clip'] = { x: 0, y: 0, width: w, height: h, scale: 1 };
      dims = `${w}x${h}`;
    }
    const shot = (await cdp.send('Page.captureScreenshot', params, this.page)) as { data?: string };
    if (typeof shot.data !== 'string' || shot.data === '') throw new Error('the browser returned no image');
    let base64 = shot.data;
    let mime = 'image/png';
    let note = '';
    if (Buffer.byteLength(base64, 'base64') > MAX_IMAGE_BYTES) {
      // Too large for a vision model as PNG: the same frame as JPEG, and said.
      const j = (await cdp.send('Page.captureScreenshot', { ...params, format: 'jpeg', quality: 70 }, this.page)) as { data?: string };
      if (typeof j.data !== 'string' || Buffer.byteLength(j.data, 'base64') > MAX_IMAGE_BYTES) {
        throw new Error(`the screenshot is over ${MAX_IMAGE_BYTES / 1_000_000} MB even as JPEG; take it without fullPage`);
      }
      base64 = j.data;
      mime = 'image/jpeg';
      note = ' (PNG was over the image limit; sent as JPEG quality 70)';
    }
    const at = await this.where();
    const bytes = Buffer.byteLength(base64, 'base64');
    return { text: `screenshot of ${at.url}${dims !== '' ? ` (full page ${dims})` : ' (viewport 1280x800)'}: ${bytes} bytes ${mime}${note}`, mime, base64 };
  }

  drainConsole(): string {
    const lines = this.consoleBuf.splice(0);
    const dropped = this.consoleDropped;
    this.consoleDropped = 0;
    if (lines.length === 0 && dropped === 0) return 'no console messages, exceptions or failed requests since the last call';
    let out = '';
    let shown = 0;
    for (const l of lines) {
      if (out.length + l.length + 1 > OUTPUT_CAP) break;
      out += `${l}\n`;
      shown++;
    }
    const notes = [
      ...(dropped > 0 ? [`${dropped} older entries were dropped (buffer keeps ${CONSOLE_KEEP})`] : []),
      ...(shown < lines.length ? [`${lines.length - shown} entries not shown (output cap)`] : []),
    ];
    return `${out.trimEnd()}${notes.length > 0 ? `\n[TRUNCATED: ${notes.join('; ')}]` : ''}`;
  }

  /** A page value for CODE, whole. `eval` below is the model's tool and cuts its answer at OUTPUT_CAP. */
  value(js: string, timeoutMs?: number): Promise<unknown> {
    return this.evaluate(js, timeoutMs);
  }

  async eval(js: string): Promise<string> {
    const v = await this.evaluate(js);
    const s = v === undefined ? 'undefined' : (JSON.stringify(v, null, 2) ?? String(v));
    return s.length <= OUTPUT_CAP ? s : `${s.slice(0, OUTPUT_CAP)}\n[TRUNCATED: ${s.length - OUTPUT_CAP} more characters]`;
  }

  /**
   * Leave whatever page is open, for an actor who may see less than the one
   * before. Unconditional on purpose: this used to ASK the page where it was
   * first, and a page that threw or answered '' was taken as "not private"
   * and left on screen -- the check failed open. Throws when the navigation
   * fails; the caller then closes the browser rather than keep the page.
   */
  async leaveForLowering(): Promise<void> {
    await this.need().send('Page.navigate', { url: 'about:blank' }, this.page);
  }
}

/** The page's own exception, as distinct from the browser failing. */
class PageError extends Error {}

// ------------------------------------------------------------ tool defs

export const BROWSER_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'browser_open',
    description:
      'Open a URL in the built-in headless browser (fresh profile, no logins) and wait for it to load. Returns final URL, HTTP status and title. ' +
      'Use it to check web UI yourself, e.g. the dev preview. http, https, data: and about:blank only.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'browser_snapshot',
    description:
      'The current page as readable text plus a numbered list of its links, buttons, inputs and selects. The numbers are refs for browser_click/browser_type; take a new snapshot after the page changes.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_click',
    description: 'Click an element by `ref` (number from browser_snapshot) or CSS `selector`. Waits for any navigation it starts.',
    parameters: { type: 'object', properties: { ref: { type: 'number' }, selector: { type: 'string' } } },
  },
  {
    name: 'browser_type',
    description:
      'Replace the text of an input/textarea/contenteditable (by `ref` or `selector`) with `text`; for a <select>, choose the option with that text or value. `submit: true` presses Enter after.',
    parameters: {
      type: 'object',
      properties: { ref: { type: 'number' }, selector: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' } },
      required: ['text'],
    },
  },
  {
    name: 'browser_press',
    description:
      'Press a key in the page: Enter, Tab, Escape, Backspace, Arrow keys, a character, or a combo like Control+A. Answers with what is focused after it (its value) and the page scroll; when that stops changing, pressing again does nothing.',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: 'browser_scroll',
    description:
      'Turn the mouse wheel by `dy` pixels (positive = down) at the middle of the viewport. It scrolls whatever is under that point -- often an inner list or log, not the page -- and answers with that scroller\'s position before and after. When it says nothing moved, the end is reached: do not repeat the same scroll.',
    parameters: { type: 'object', properties: { dy: { type: 'number' } }, required: ['dy'] },
  },
  {
    name: 'browser_screenshot',
    description: 'A PNG screenshot of the page (viewport 1280x800, or `fullPage: true`), returned as an image you can see. `save`: a file name, to also keep it in your downloads folder (Media, and the page that shows the work).',
    parameters: { type: 'object', properties: { fullPage: { type: 'boolean' }, save: { type: 'string' } } },
  },
  {
    name: 'browser_console',
    description: 'Console messages, uncaught exceptions, failed or blocked network requests since the last call.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in the page (promises awaited) and return its JSON value.',
    parameters: { type: 'object', properties: { js: { type: 'string' } }, required: ['js'] },
  },
];

// ------------------------------------------------------------ manager

/** What the agent loop is handed: the tools to offer, and how to run one. */
export interface BrowserHandle {
  readonly tools: readonly ToolDefinition[];
  call(name: string, input: Readonly<Record<string, unknown>>): Promise<ToolResult>;
}

export interface BrowserManagerOptions {
  /** Where temp profiles go (e.g. <state>/browser). */
  readonly root: string;
  readonly found?: BrowserFound;
  readonly idleMs?: number;
  /** Ports no page may reach on any host: the daemon's own. Asked per request. */
  readonly blockedPorts?: () => readonly number[];
}

interface Entry {
  instance: Promise<BrowserInstance> | null;
  privateNetwork: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
  chain: Promise<unknown>;
}

export class BrowserManager {
  readonly found: BrowserFound;
  private readonly sessions = new Map<string, Entry>();

  private readonly o: BrowserManagerOptions;

  constructor(o: BrowserManagerOptions) {
    this.o = o;
    this.found = o.found ?? findBrowser();
  }

  status(): { readonly available: true; readonly exe: string; readonly running: number } | { readonly available: false; readonly why: string } {
    return 'exe' in this.found ? { available: true, exe: this.found.exe, running: this.sessions.size } : { available: false, why: this.found.why };
  }

  /**
   * The browser for one session, as one actor may use it. Undefined when no
   * browser exists on this machine -- the tools are then simply not offered.
   * `readOnly` offers only the looking tools (for a delegate).
   */
  handle(sessionId: string, opts: { readonly privateNetwork: boolean; readonly readOnly?: boolean }): BrowserHandle | undefined {
    if (!('exe' in this.found)) return undefined;
    const tools = opts.readOnly === true ? BROWSER_TOOLS.filter((t) => BROWSER_READ_TOOLS.has(t.name)) : BROWSER_TOOLS;
    return {
      tools,
      call: (name, input) => {
        if (!tools.some((t) => t.name === name)) return Promise.resolve({ ok: false, error: `${name} is not offered to this worker` });
        return this.run(sessionId, opts.privateNetwork, name, input);
      },
    };
  }

  /**
   * A look at one session's browser, for the panel's "Browser" view.
   *
   * Owner-only at the route (the daemon checks): a colleague asking about the
   * owner's session must not learn even its URL, let alone see its page. Null
   * when the session has no browser running (one starts on the worker's first
   * browser tool call, and an idle one closes itself), so the panel can say
   * "nothing open" rather than manufacture a browser just to look at it.
   *
   * The chain is queued through the same per-session `run` as the worker's own
   * calls: a screenshot taken mid-click is a picture of a race, and peeking
   * must never be able to disturb the page the work is on.
   */
  async peek(sessionId: string): Promise<{ url: string; title: string; shot: { mime: string; base64: string } | null } | null> {
    if (!('exe' in this.found)) return null;
    const e = this.sessions.get(sessionId);
    if (e?.instance === null || e === undefined) return null;
    const inst = await e.instance.catch(() => null);
    if (inst === null || inst.dead !== null) return null;
    // A FUNCTION, not a started promise: the chain must be the one that starts
    // it. Started eagerly, the look ran beside the worker's click, and a
    // rejection there (page torn down mid-navigation) had no handler until the
    // chain caught up -- an unhandledRejection, which restarts the daemon.
    const look = async () => {
      const at = await inst.currentUrl();
      const t = await inst.pageTitle();
      let shot: { mime: string; base64: string } | null = null;
      try {
        const s = await inst.screenshot(false);
        shot = { mime: s.mime, base64: s.base64 };
      } catch {
        // A page that cannot be painted still reports where it is.
      }
      return { url: at, title: t, shot };
    };
    const next = e.chain.then(look);
    e.chain = next.catch(() => {});
    return next;
  }

  private entry(sessionId: string): Entry {
    let e = this.sessions.get(sessionId);
    if (e === undefined) {
      e = { instance: null, privateNetwork: false, idle: undefined, chain: Promise.resolve() };
      this.sessions.set(sessionId, e);
    }
    return e;
  }

  private run(sessionId: string, privateNetwork: boolean, name: string, input: Readonly<Record<string, unknown>>): Promise<ToolResult> {
    const e = this.entry(sessionId);
    // One call at a time per session: two clicks racing on one page is not a test of anything.
    const next = e.chain.then(() => this.runNow(sessionId, e, privateNetwork, name, input));
    e.chain = next.catch(() => {});
    return next;
  }

  private async runNow(sessionId: string, e: Entry, privateNetwork: boolean, name: string, input: Readonly<Record<string, unknown>>): Promise<ToolResult> {
    if (e.idle !== undefined) clearTimeout(e.idle);
    const lowered = e.privateNetwork && !privateNetwork;
    e.privateNetwork = privateNetwork;
    let pre = '';
    try {
      let inst = e.instance === null ? null : await e.instance.catch(() => null);
      if (inst !== null && inst.dead !== null) {
        pre = `[the previous browser had stopped (${inst.dead}); started a fresh one -- earlier page state is gone]\n`;
        await inst.close();
        inst = null;
      }
      // Lowered from the owner's reach to a turn that may not see this
      // machine or its LAN: whatever was open goes, without asking the page
      // what it is. If even that fails, the whole browser goes -- a fresh one
      // is started below -- rather than leave the page for this turn to read.
      if (lowered && inst !== null) {
        try {
          await inst.leaveForLowering();
          pre += '[the page the previous turn had open was closed: this turn may not see this machine or its LAN]\n';
        } catch (err) {
          pre += `[the previous page could not be cleared (${(err as Error).message}); the browser was closed and a fresh one started]\n`;
          e.instance = null;
          await inst.close();
          inst = null;
        }
      }
      if (inst === null) {
        if (!('exe' in this.found)) return { ok: false, error: this.found.why };
        const fresh = new BrowserInstance({
          exe: this.found.exe,
          root: this.o.root,
          privateNetwork: () => e.privateNetwork,
          blockedPorts: this.o.blockedPorts ?? (() => []),
        });
        const starting = fresh.launch().then(() => fresh);
        e.instance = starting;
        try {
          inst = await starting;
        } catch (err) {
          e.instance = null;
          await fresh.close();
          return { ok: false, error: `the browser could not start: ${(err as Error).message}` };
        }
      }
      const r = await this.dispatch(inst, name, input);
      return r.ok ? { ...r, content: `${pre}${r.content}` } : r;
    } catch (err) {
      const msg = (err as Error).message;
      return { ok: false, error: err instanceof PageError ? `the page threw: ${msg}` : `${name} failed: ${msg}` };
    } finally {
      e.idle = setTimeout(() => void this.closeSession(sessionId), this.o.idleMs ?? IDLE_MS);
      e.idle.unref?.();
    }
  }

  private async dispatch(b: BrowserInstance, name: string, input: Readonly<Record<string, unknown>>): Promise<ToolResult> {
    switch (name) {
      case 'browser_open': {
        const url = typeof input['url'] === 'string' ? input['url'].trim() : '';
        return { ok: true, content: await b.open(url) };
      }
      case 'browser_snapshot':
        return { ok: true, content: await b.snapshot() };
      case 'browser_click':
        return { ok: true, content: await b.click(input) };
      case 'browser_type':
        return { ok: true, content: await b.type(input) };
      case 'browser_press': {
        const k = typeof input['key'] === 'string' ? input['key'] : '';
        return { ok: true, content: await b.pressTool(k) };
      }
      case 'browser_scroll': {
        const dy = typeof input['dy'] === 'number' && Number.isFinite(input['dy']) ? Math.max(-20_000, Math.min(20_000, input['dy'])) : NaN;
        if (Number.isNaN(dy) || dy === 0) return { ok: false, error: 'browser_scroll needs a non-zero number `dy`' };
        return { ok: true, content: await b.scroll(dy) };
      }
      case 'browser_screenshot': {
        const s = await b.screenshot(input['fullPage'] === true);
        return { ok: true, content: s.text, images: [{ mime: s.mime, base64: s.base64 }] };
      }
      case 'browser_console':
        return { ok: true, content: b.drainConsole() };
      case 'browser_eval': {
        const js = typeof input['js'] === 'string' ? input['js'] : '';
        if (js.trim() === '') return { ok: false, error: 'browser_eval needs `js`' };
        return { ok: true, content: await b.eval(js) };
      }
      default:
        return { ok: false, error: `unknown browser tool ${name}` };
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const e = this.sessions.get(sessionId);
    if (e === undefined) return;
    this.sessions.delete(sessionId);
    if (e.idle !== undefined) clearTimeout(e.idle);
    const inst = e.instance === null ? null : await e.instance.catch(() => null);
    await inst?.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.closeSession(id)));
  }
}

/**
 * Run one browser tool call through the SAME gate as every other tool
 * (policy.decide + the owner's hooks), immediately before the effect.
 */
export async function runBrowserTool(
  handle: BrowserHandle,
  name: string,
  input: Readonly<Record<string, unknown>>,
  ctx: PolicyContext,
): Promise<ToolResult> {
  const verdict = await gate({ tool: name, input }, ctx);
  if (verdict.kind === 'deny') return { ok: false, error: `Refused by policy: ${verdict.reason}` };
  if (verdict.kind === 'ask' && ctx.approved?.has(verdict.fingerprint) !== true) {
    return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint };
  }
  const r = await handle.call(name, input);
  const save = name === 'browser_screenshot' && typeof input['save'] === 'string' ? input['save'].trim() : '';
  if (!r.ok || save === '' || r.images?.[0] === undefined) return r;
  if (ctx.downloads === undefined || ctx.planOnly === true) return { ok: false, error: 'browser_screenshot: nothing can be saved on this turn; call it without `save`' };
  const dir = await ctx.downloads.dir();
  const file = join(dir, `${basename(save.replace(/\\/g, '/')).replace(/\.png$/i, '').replace(/[^\w .-]/g, '_')}.png`);
  try {
    await mkdir(dir, { recursive: true });
    // Never over an earlier picture: that one is the "before".
    await writeFile(file, Buffer.from(r.images[0].base64, 'base64'), { flag: 'wx' });
  } catch (e) {
    return { ok: false, error: `browser_screenshot: not saved as ${file}: ${(e as NodeJS.ErrnoException).code === 'EEXIST' ? 'that name is taken, give another' : (e as Error).message}` };
  }
  return { ...r, content: `${r.content}\nSaved: ${file}` };
}
