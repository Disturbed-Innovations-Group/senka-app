/**
 * Published pages: reports, dashboards, trackers the team can open by link.
 *
 * The model publishes an HTML page (or Markdown, converted here with no
 * dependency) and gets back a link. A page may keep a small shared JSON object
 * -- a checklist, a tracker, a poll -- that the people viewing it change.
 *
 *   <stateRoot>/pages/<id>/meta.json   title, share token, who published, versions
 *   <stateRoot>/pages/<id>/v<n>.html   each published version, as served
 *   <stateRoot>/pages/<id>/data.json   the page's shared data
 *
 * THE SECURITY PROPERTY THIS MODULE EXISTS AROUND
 *
 * A page is written by a model, possibly from untrusted input (a web page it
 * fetched, an email it summarised), and it is served from the SAME origin as
 * the Senka API -- the origin whose localStorage holds the owner's token
 * (web/index.html, `fo-token`). Served as ordinary HTML, one `<script>` in a
 * page would read that token, or register a service worker over `/` and own
 * every later load of the Senka UI.
 *
 * So every page is served with `Content-Security-Policy: sandbox ...` WITHOUT
 * `allow-same-origin`. The browser then runs the page in an OPAQUE origin:
 * `localStorage` and `document.cookie` throw, a service worker cannot be
 * registered, and a request it makes carries `Origin: null` -- which the
 * daemon refuses on /api/ (the loopback trust in auth.ts is an ambient
 * credential exactly like a cookie, and this is the request that would ride
 * it). Here, a request from a foreign origin is not given the viewer's ambient
 * authority either: it must carry the page's own share token.
 *
 * Viewing: the owner and signed-in team members open a page without its token;
 * anyone holding the share link (`/p/<id>?t=<token>`, 192 random bits) may
 * view it and change its shared data. Deleting is the owner's alone, from the
 * interface -- the model is given no delete tool, because deleting data is the
 * one thing the owner's standing rule says always stops for the owner.
 */

import { galleryHtml, readGallery, type Gallery } from './page-gallery.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameWithRetry } from './owner-file.ts';
import { withLightbox } from './page-lightbox.ts';
import { pageModelKey } from './page-model.ts';
import { checkSelection, composeEditMessage, locateQuote, pageText, SelectionError, type PageSelection } from './pages-select.ts';
import { onlineHtml, OnlineError, type OnlinePages, type OnlinePublished, type OnlineRecord } from './pages-online.ts';
import type { PolicyContext } from './policy.ts';
import { gate, type ToolDefinition } from './tools.ts';

/** A published version may not exceed this, after Markdown is rendered. */
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
/** The shared data object, serialised, may not exceed this. */
export const DATA_MAX_BYTES = 256 * 1024;
/** How often the injected client asks for changes, once something listens. */
export const POLL_MS = 5000;

/** Lowercase letters, digits and dashes; starts with a letter or digit. */
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The headers every page is served with, exactly. A test asserts these
 * literally: loosening one of them (adding `allow-same-origin` above all) is
 * the change that hands a model-written page the owner's token.
 */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'text/html; charset=utf-8',
  // allow-downloads: a page's own file links (/p/<id>/f/...) must be able to save. Still no allow-same-origin.
  'content-security-policy': "sandbox allow-scripts allow-forms allow-popups allow-downloads; default-src 'self' 'unsafe-inline' data: blob: https:",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow, noarchive',
};

/** A public chat snapshot is words only: no script runs and nothing is fetched. */
const CHAT_HEADERS: Readonly<Record<string, string>> = {
  ...PAGE_HEADERS,
  'content-security-policy': "sandbox allow-popups; default-src 'none'; style-src 'unsafe-inline'",
};

/** What makes a page a public link to a conversation (public-link.ts). */
export interface ChatShare {
  readonly session: string;
  /** Null: until it is turned off or its session is deleted. */
  readonly expiresAt: string | null;
  /** The `at` of the last user message the snapshot reaches; absent: the whole conversation. */
  readonly untilAt?: string;
  /** Turned off, but the web host is not confirmed to have dropped it yet: nothing opens here any more. */
  readonly off?: boolean;
  /** The team an online publish was asked for: turning off looks there even if the answer was lost. */
  readonly onlineAsked?: string;
}

export function chatExpired(meta: PageMeta, now = Date.now()): boolean {
  if (meta.chat?.off === true) return true;
  const end = meta.chat?.expiresAt;
  return typeof end === 'string' && Date.parse(end) <= now;
}

/** A page file's headers: always a download, never rendered, never sniffed. */
function fileHeaders(name: string, bytes: number): Record<string, string> {
  return {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="${name}"`,
    'content-length': String(bytes),
    'content-security-policy': "sandbox; default-src 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };
}

/** The data API's headers. Sandboxed too, in case a browser is ever talked into rendering it. */
const DATA_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

export interface PageVersion {
  readonly n: number;
  readonly at: string;
  /** The person the publishing turn belonged to ('owner' or a team member's name). */
  readonly by: string;
  readonly session?: string;
  readonly bytes: number;
  readonly source: 'html' | 'markdown';
}

export interface PageMeta {
  readonly id: string;
  readonly title: string;
  /** The share token. Anyone holding it may view the page and change its data. */
  readonly token: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy: { readonly actor: string; readonly session?: string };
  readonly versions: readonly PageVersion[];
  /** Where the page's online copy lives (pages-online.ts), when it has one. */
  readonly online?: OnlineRecord;
  /** Files offered for download beside the page (`/p/<id>/f/<name>`), kept across versions. */
  readonly files?: readonly PageFile[];
  /** The latest version's `gallery`, with the addresses its pictures are served from: the session page draws it too (plan-doc.ts). */
  readonly gallery?: Gallery;
  /** Present: a public link to a conversation. Written only by public-link.ts. */
  readonly chat?: ChatShare;
  /** The exact version whose author enabled model calls (page-model-route.ts); a new version starts without them. */
  readonly modelAccess?: { readonly version: number; readonly revision: string };
  /** A part of the page the owner marked for a targeted edit (pages-select.ts), until that edit is asked for. */
  readonly selection?: PageSelection;
}

export interface PageFile {
  readonly name: string;
  readonly bytes: number;
  readonly at: string;
}

/** One file carried by a page may not exceed this. */
export const FILE_MAX_BYTES = 50 * 1024 * 1024;
/** All of a page's files together may not exceed this. */
export const FILES_MAX_TOTAL = 200 * 1024 * 1024;
export const FILES_MAX_COUNT = 20;
/** Stored names are Senka's own: lowercase, no path, no leading dot. */
const FILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
/**
 * Extensions a page may offer. Never html/svg/js or anything runnable: a file
 * served from Senka's origin must not be a second, unsandboxed page.
 */
const FILE_EXTS: ReadonlySet<string> = new Set([
  '.blend', '.glb', '.gltf', '.obj', '.mtl', '.stl', '.fbx', '.usdz', '.ply', '.dxf', '.dwg', '.ifc',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.json', '.csv', '.txt', '.md',
  '.zip', '.mp4', '.mov', '.webm', '.mp3', '.wav', '.docx', '.xlsx', '.pptx',
]);
/** Names that look like a secret store are refused even with an allowed extension. */
const SECRET_NAME_RE = /(^\.env)|secret|vault|keys?\.enc|credential|token/i;

export interface PageData {
  /** Bumped on every write, so a client can tell a change from a repeat. */
  readonly rev: number;
  readonly updatedAt: string | null;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface Publisher {
  readonly actor: string;
  readonly session?: string;
  /** The turn is the owner's (auth.ts isOwner). The owner, like Senka itself, may write any page. */
  readonly owner?: boolean;
}

/**
 * Only a page's author adds versions to it; the owner and Senka's own pages
 * (actor "senka") may write any page. Measured 2026-12-08: owner-side pages
 * mix "owner" and the owner's name, so the check binds team members only.
 */
function mayRepublish(before: PageMeta, who: Publisher): boolean {
  return who.owner === true || who.actor === 'owner' || who.actor === 'senka' || before.createdBy.actor === who.actor;
}

export class PageError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413;
  constructor(message: string, status: 400 | 403 | 404 | 409 | 413 = 400) {
    super(message);
    this.name = 'PageError';
    this.status = status;
  }
}

// ------------------------------------------------------------------ markdown

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * A link target a page may carry. `javascript:` and every other scheme are
 * dropped: the page is sandboxed, but a link that runs script is still not
 * something Markdown should be able to produce.
 */
function safeUrl(u: string): string | null {
  const t = u.trim();
  if (/^(https?:\/\/|mailto:|senka-file:)/i.test(t)) return t;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
  return t;
}

/** Inline Markdown: code spans, images, links, bold, italic, strikethrough. Input is RAW text. */
function inline(src: string): string {
  const held: string[] = [];
  const hold = (html: string): string => `\u0000${held.push(html) - 1}\u0000`;

  // Code spans first, so nothing inside them is read as markup.
  let s = src.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_m, _t: string, code: string) => hold(`<code>${esc(code.trim())}</code>`));

  // Images and links, on the raw text so the URL is judged before escaping.
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (m, alt: string, url: string, title?: string) => {
    const u = safeUrl(url);
    if (u === null) return hold(esc(m));
    return hold(`<img src="${esc(u)}" alt="${esc(alt)}"${title !== undefined ? ` title="${esc(title)}"` : ''}>`);
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (m, text: string, url: string, title?: string) => {
    const u = safeUrl(url);
    if (u === null) return hold(esc(m));
    return hold(`<a href="${esc(u)}"${title !== undefined ? ` title="${esc(title)}"` : ''}>${inline(text)}</a>`);
  });
  s = s.replace(/<(https?:\/\/[^\s>]+)>/g, (_m, url: string) => hold(`<a href="${esc(url)}">${esc(url)}</a>`));

  s = esc(s);
  s = s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*(?=\S)([^*]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?![\w_])/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');

  // Restored until stable: a held link may itself hold a code span.
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => held[Number(i)] ?? '');
  }
  return s;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith('|')) r = r.slice(1);
  if (r.endsWith('|') && !r.endsWith('\\|')) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function blockStart(line: string, next: string | undefined): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    HR.test(line) ||
    LIST.test(line) ||
    QUOTE.test(line) ||
    (line.includes('|') && next !== undefined && TABLE_SEP.test(next) && next.includes('-'))
  );
}

function renderList(lines: readonly string[]): string {
  const first = LIST.exec(lines[0] ?? '');
  if (first === null) return '';
  const base = (first[1] ?? '').length;
  const ordered = /\d/.test(first[2] ?? '');
  const items: string[][] = [];
  for (const line of lines) {
    const m = LIST.exec(line);
    if (m !== null && (m[1] ?? '').length <= base) items.push([m[3] ?? '']);
    else items[items.length - 1]?.push(line);
  }
  const body = items
    .map(([head = '', ...rest]) => {
      let check = '';
      const task = /^\[([ xX])\]\s+(.*)$/.exec(head);
      let text = head;
      if (task !== null) {
        check = `<input type="checkbox" disabled${task[1] !== ' ' ? ' checked' : ''}> `;
        text = task[2] ?? '';
      }
      // Continuation lines: dedented by the list's content column, then read as blocks.
      const pad = Math.min(...rest.filter((l) => l.trim() !== '').map((l) => /^\s*/.exec(l)?.[0].length ?? 0), 99);
      const inner = rest.length > 0 ? blocks(rest.map((l) => l.slice(Math.min(pad, l.length)))) : '';
      return `<li${task !== null ? ' class="task"' : ''}>${check}${inline(text)}${inner !== '' ? `\n${inner}` : ''}</li>`;
    })
    .join('\n');
  const start = ordered ? Number.parseInt(first[2] ?? '1', 10) : 1;
  // dir="auto": an Arabic list puts its numbers and bullets on the right.
  return ordered ? `<ol dir="auto"${start !== 1 ? ` start="${start}"` : ''}>\n${body}\n</ol>` : `<ul dir="auto">\n${body}\n</ul>`;
}

function blocks(lines: readonly string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const next = lines[i + 1];
    if (line.trim() === '') {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const mark = fence[1] ?? '```';
      const lang = fence[2] ?? '';
      const code: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(mark)) code.push(lines[i++] ?? '');
      i++; // the closing fence, or the end of the text
      out.push(`<pre><code${lang !== '' ? ` class="language-${esc(lang)}"` : ''}>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }

    const h = HEADING.exec(line);
    if (h !== null) {
      const level = (h[1] ?? '#').length;
      out.push(`<h${level}>${inline(h[2] ?? '')}</h${level}>`);
      i++;
      continue;
    }

    if (HR.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    if (line.includes('|') && next !== undefined && TABLE_SEP.test(next) && next.includes('-')) {
      const head = cells(line);
      const align = cells(next).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
      const td = (tag: string, c: string, k: number): string => {
        const a = align[k] ?? '';
        return `<${tag}${a !== '' ? ` style="text-align:${a}"` : ''}>${inline(c)}</${tag}>`;
      };
      i += 2;
      const rows: string[] = [];
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim() !== '') {
        const r = cells(lines[i] ?? '');
        rows.push(`<tr>${head.map((_c, k) => td('td', r[k] ?? '', k)).join('')}</tr>`);
        i++;
      }
      out.push(
        // dir="auto": an Arabic table starts its columns on the right, as its text reads (TODO -785).
        `<table dir="auto">\n<thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead>\n<tbody>\n${rows.join('\n')}\n</tbody>\n</table>`,
      );
      continue;
    }

    if (QUOTE.test(line)) {
      const q: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) q.push(QUOTE.exec(lines[i++] ?? '')?.[1] ?? '');
      out.push(`<blockquote>\n${blocks(q)}\n</blockquote>`);
      continue;
    }

    if (LIST.test(line)) {
      const start = LIST.exec(line);
      const base = (start?.[1] ?? '').length;
      const ordered = /\d/.test(start?.[2] ?? '');
      // A marker of the OTHER kind at this list's own depth starts a new list.
      const otherKind = (m: RegExpExecArray | null): boolean => m !== null && (m[1] ?? '').length <= base && /\d/.test(m[2] ?? '') !== ordered;
      const l: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (cur.trim() === '') {
          // A blank line ends the list unless the list goes on after it.
          const after = lines[i + 1] ?? '';
          const m = LIST.exec(after);
          if ((m !== null && (m[1] ?? '').length >= base && !otherKind(m)) || (/^\s{2,}\S/.test(after) && l.length > 0)) {
            l.push('');
            i++;
            continue;
          }
          break;
        }
        const m = LIST.exec(cur);
        if (l.length > 0 && otherKind(m)) break;
        if (m !== null || /^\s{2,}\S/.test(cur) || (l.length > 0 && !blockStart(cur, lines[i + 1]) && !/^\s*$/.test(cur) && /^\s/.test(cur))) {
          l.push(cur);
          i++;
          continue;
        }
        break;
      }
      out.push(renderList(l));
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && (para.length === 0 || !blockStart(lines[i] ?? '', lines[i + 1]))) {
      para.push(lines[i++] ?? '');
    }
    out.push(`<p>${para.map((p, k) => inline(p.trim()) + (k < para.length - 1 && / {2,}$/.test(p) ? '<br>' : '')).join('\n')}</p>`);
  }
  return out.join('\n');
}

/** Markdown to an HTML fragment: headings, paragraphs, lists (task lists too), code, quotes, tables, links. */
export function markdownToHtml(md: string): string {
  return blocks(md.replace(/\r\n?/g, '\n').split('\n'));
}

/**
 * Right-to-left text (Arabic) in rendered Markdown: every paragraph reads from
 * the side its own first letter says, so an Arabic page with code, paths and
 * English names in it keeps those left-to-right. For every page markdownToHtml feeds.
 */
export const BIDI_STYLE = 'p,li,h1,h2,h3,h4,th,td,blockquote{unicode-bidi:plaintext}';

const PAGE_STYLE = `
:root { color-scheme: light dark; --ink: #1f1c17; --dim: #6e675c; --line: #dad5cc; --bg: #fbfaf8; --code: #f0eee9; --accent: #2e2a23; }
@media (prefers-color-scheme: dark) { :root { --ink: #e3e3e3; --dim: #ababab; --line: rgb(255 255 255 / .14); --bg: #121212; --code: #212121; --accent: #d6d6d6; } }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 24px 16px 64px; }
h1, h2, h3 { line-height: 1.25; } h1 { font-size: 28px; } h2 { font-size: 22px; margin-top: 32px; } h3 { font-size: 18px; }
a { color: var(--accent); }
code { background: var(--code); padding: 1px 5px; border-radius: 4px; font: 14px ui-monospace, Consolas, monospace; }
pre { background: var(--code); padding: 12px; border-radius: 6px; overflow-x: auto; } pre code { padding: 0; background: none; }
blockquote { margin: 0; padding: 0 16px; border-left: 3px solid var(--line); color: var(--dim); }
table { border-collapse: collapse; width: 100%; display: block; overflow-x: auto; }
th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: start; }
${BIDI_STYLE}
li.task { list-style: none; } hr { border: 0; border-top: 1px solid var(--line); margin: 24px 0; } img { max-width: 100%; }
`;

/** A whole document around rendered Markdown. */
export function markdownPage(title: string, md: string): string {
  return (
    '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    `<title>${esc(title)}</title>\n<style>${PAGE_STYLE}</style>\n</head>\n<body>\n<main>\n${markdownToHtml(md)}\n</main>\n</body>\n</html>\n`
  );
}

// -------------------------------------------------------------------- client

/** The web app manifest that lets a page be installed as an app of its own; scoped to that one page. */
export function pageManifest(meta: Pick<PageMeta, 'id' | 'title' | 'token'>): Record<string, unknown> {
  return {
    id: `/p/${meta.id}`,
    name: meta.title,
    short_name: meta.title.slice(0, 30),
    start_url: sharePath(meta as PageMeta),
    scope: `/p/${meta.id}`,
    display: 'standalone',
    background_color: '#121212',
    theme_color: '#121212',
    icons: [{ src: '/senka.png', sizes: '512x512', type: 'image/png', purpose: 'any' }],
  };
}

/**
 * The script put into every served page: `window.senkaPage`.
 *
 * The share token is written into it because the page, running in an opaque
 * origin, has no other way to prove anything -- and whoever is looking at the
 * page was already allowed to see it. JSON-encoded with `<` escaped, so no id
 * or token can close the script element.
 */
export function pageClient(id: string, token: string): string {
  const q = encodeURIComponent(token);
  const cfg = JSON.stringify({
    url: `/p/${id}/data?t=${q}`,
    sel: `/p/${id}/select?t=${q}`,
    manifest: `/p/${id}/manifest.webmanifest?t=${q}`,
    id,
    poll: POLL_MS,
  }).replace(/</g, '\\u003c');
  return `<script>
(function () {
  var cfg = ${cfg};
  if (typeof document !== 'undefined' && document.head && !document.querySelector('link[rel="manifest"]')) {
    var link = document.createElement('link');
    link.rel = 'manifest';
    link.href = cfg.manifest;
    document.head.appendChild(link);
  }
  var listeners = [], rev = -1, last = null, timer = null;
  function call(method, body) {
    // text/plain keeps the request simple: no preflight from the sandboxed origin.
    return fetch(cfg.url, body === undefined ? { method: method } : { method: method, headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || j.ok !== true) throw new Error(j.error || ('page data: HTTP ' + r.status));
          return j;
        });
      });
  }
  function take(j) {
    if (j.rev !== rev) {
      rev = j.rev; last = j.data;
      listeners.forEach(function (cb) { try { cb(j.data); } catch (e) { console.error('senkaPage.onChange', e); } });
    }
    return j.data;
  }
  window.senkaPage = {
    id: cfg.id,
    manifest: cfg.manifest,
    get: function () { return call('GET').then(take); },
    set: function (key, value) { return call('POST', { action: 'set', key: key, value: value }).then(take); },
    merge: function (obj) { return call('POST', { action: 'merge', value: obj }).then(take); },
    askModel: function (input) {
      if (window.parent === window) return Promise.reject(new Error('Open this page in the Senka app to use its model.'));
      if (!input || typeof input.text !== 'string' || !input.text.trim()) return Promise.reject(new Error('Type a model question.'));
      return new Promise(function (resolve, reject) {
        var channel = new MessageChannel();
        var timeout = setTimeout(function () {
          channel.port1.close();
          reject(new Error('The Senka app did not answer the model request.'));
        }, 40000);
        channel.port1.onmessage = function (event) {
          clearTimeout(timeout);
          channel.port1.close();
          if (event.data && typeof event.data.text === 'string') resolve(event.data.text);
          else reject(new Error(event.data && event.data.error || 'Model request refused.'));
        };
        window.parent.postMessage({ kind: 'senka.page.ask-model.v1', id: cfg.id, text: input.text },
          new URL(cfg.url, location.href).origin, [channel.port2]);
      });
    },
    onChange: function (cb) {
      listeners.push(cb);
      if (last !== null) { try { cb(last); } catch (e) { console.error('senkaPage.onChange', e); } }
      else window.senkaPage.get().catch(function (e) { console.error('senkaPage.onChange: the first read of the page data failed; the callback runs when a later poll succeeds --', e); });
      if (timer === null) timer = setInterval(function () { window.senkaPage.get().catch(function (e) { console.warn('senkaPage poll', e); }); }, cfg.poll);
    }
  };
  // The owner marks a part of the page for a targeted edit: the mark is
  // reported as a QUOTE with its surroundings (never an offset -- the served
  // HTML is not the stored HTML), and Senka's Pages panel offers the edit.
  var selT = null;
  function mark() {
    var s = window.getSelection();
    if (!s || s.isCollapsed) return;
    var q = String(s).trim();
    if (q === '' || q.length > 4000) return;
    var n = s.anchorNode, b = n && (n.nodeType === 1 ? n : n.parentNode);
    while (b && b.nodeType === 1 && !/^(P|LI|TD|TH|H[1-6]|BLOCKQUOTE|PRE|DIV|SECTION|ARTICLE|MAIN)$/.test(b.tagName)) b = b.parentNode;
    if (!b || b.nodeType !== 1) b = null;
    var bt = b && b.textContent ? b.textContent : '';
    var i = bt.indexOf(q);
    var m = /\\/v(\\d+)\\/?$/.exec(location.pathname);
    var body = {
      quote: q,
      before: i < 0 ? '' : bt.slice(Math.max(0, i - 120), i),
      after: i < 0 ? '' : bt.slice(i + q.length, i + q.length + 120),
      block: b ? b.tagName.toLowerCase() : '',
      version: m ? Number(m[1]) : null
    };
    fetch(cfg.sel, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) })
      .catch(function (e) { console.warn('senkaPage mark', e); });
  }
  function later() { if (selT) clearTimeout(selT); selT = setTimeout(mark, 350); }
  document.addEventListener('mouseup', later);
  document.addEventListener('keyup', later);
})();
</script>`;
}

/** The page as served: the client script placed first in <head>, the image viewer at the end of <body>. */
export function withClient(html: string, id: string, token: string): string {
  const script = pageClient(id, token);
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head !== null) return withLightbox(html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length));
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root !== null) return withLightbox(html.slice(0, root.index + root[0].length) + script + html.slice(root.index + root[0].length));
  return withLightbox(script + html);
}

// --------------------------------------------------------------------- store

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function slug(title: string): string {
  const s = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'dj')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `${s === '' ? 'page' : s}-${randomBytes(3).toString('hex')}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A key the shared data may hold. `__proto__` would reach the object's prototype on assignment. */
function checkKey(key: unknown): string {
  if (typeof key !== 'string' || key === '' || key.length > 200) throw new PageError('key must be a string of 1-200 characters');
  if (key === '__proto__') throw new PageError('key "__proto__" is not allowed');
  return key;
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, 'utf8');
  // A reader polling the page (its 5 s look, a test's 25 ms one) holds the file open for a moment.
  await renameWithRetry(tmp, file);
}

function isMissing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * The files a publish asks to carry, checked: each one inside `root` AFTER
 * links and junctions are followed, of an allowed type, not a secret, within
 * the size limit. The stored name is derived here, never taken as a path.
 */
async function pickFiles(list: unknown, root: string | undefined): Promise<{ readonly name: string; readonly src: string; readonly bytes: number }[]> {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || p.trim() === '')) throw new PageError('files must be a list of file paths');
  if (list.length === 0) return [];
  if (root === undefined) throw new PageError('files can only be published from a session that has a work folder');
  if (list.length > FILES_MAX_COUNT) throw new PageError(`at most ${FILES_MAX_COUNT} files per page`);
  const top = await realpath(root);
  const out: { name: string; src: string; bytes: number }[] = [];
  for (const p of list as string[]) {
    let real: string;
    try {
      real = await realpath(resolve(top, p));
    } catch {
      throw new PageError(`file not found: ${p}`);
    }
    const rel = relative(top, real);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new PageError(`file is outside the session's work folder: ${p}`);
    if (rel.split(sep).includes('.git')) throw new PageError(`files inside .git are not offered: ${p}`);
    const base = basename(real);
    const ext = extname(base).toLowerCase();
    if (!FILE_EXTS.has(ext)) throw new PageError(`file type "${ext || '(none)'}" is not offered for download: ${p}`);
    if (SECRET_NAME_RE.test(base)) throw new PageError(`refused, the name looks like a secret: ${p}`);
    const st = await stat(real);
    if (!st.isFile()) throw new PageError(`not a file: ${p}`);
    if (st.size > FILE_MAX_BYTES) throw new PageError(`${p} is ${st.size} bytes; the limit per file is ${FILE_MAX_BYTES}`, 413);
    const name = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '');
    if (!FILE_NAME_RE.test(name)) throw new PageError(`cannot make a safe download name from ${p}; rename the file`);
    if (out.some((f) => f.name === name)) throw new PageError(`two files would both be called ${name}`);
    out.push({ name, src: real, bytes: st.size });
  }
  return out;
}

/**
 * `html_file`: the page from a file -- a template a skill carries -- so 27 KB
 * of markup need not travel through the tool call, where a worker may garble
 * it. Absolute, or relative to the session's work folder; the same name gate
 * as `files` (never a secret store), and the 2 MB ceiling after reading.
 */
async function readHtmlFile(p: unknown, root: string | undefined): Promise<string | null> {
  if (p === undefined || p === null) return null;
  if (typeof p !== 'string' || p.trim() === '') throw new PageError('html_file must be a file path');
  if (!/\.html?$/i.test(p)) throw new PageError(`html_file must be an .html file: ${p}`);
  if (SECRET_NAME_RE.test(basename(p))) throw new PageError(`refused, the name looks like a secret: ${p}`);
  if (!isAbsolute(p) && root === undefined) throw new PageError('a relative html_file needs a session with a work folder');
  try {
    // The name gate is judged on the file a link points to, not on the link's own name.
    const real = await realpath(isAbsolute(p) ? p : resolve(root ?? '', p));
    if (!/\.html?$/i.test(real) || SECRET_NAME_RE.test(basename(real))) throw new PageError(`refused, ${p} leads to ${basename(real)}`);
    return await readFile(real, 'utf8');
  } catch (e) {
    if (isMissing(e)) throw new PageError(`html_file not found: ${p}`);
    throw e;
  }
}

export class PageStore {
  private readonly chains = new Map<string, Promise<unknown>>();

  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private dir(id: string): string {
    if (!ID_RE.test(id)) throw new PageError(`page id must be lowercase letters, digits and dashes (max 64): ${JSON.stringify(id)}`);
    return join(this.root, id);
  }

  /** One writer per page at a time: two publishes must not both become v3. */
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(id, settled);
    void settled.then(() => {
      if (this.chains.get(id) === settled) this.chains.delete(id);
    });
    return run;
  }

  /** The page's record, or null when there is no such page. Any OTHER read failure throws. */
  async meta(id: string): Promise<PageMeta | null> {
    const file = join(this.dir(id), 'meta.json');
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
    return JSON.parse(raw) as PageMeta;
  }

  async publish(
    input: { readonly title?: unknown; readonly html?: unknown; readonly html_file?: unknown; readonly markdown?: unknown; readonly id?: unknown; readonly data?: unknown; readonly files?: unknown; /** Drawn into `html` by the caller. */ readonly gallery?: unknown },
    who: Publisher,
    /** The publishing session's work folder: the only place `files` may come from, and what a relative `html_file` is resolved against. */
    workDir?: string,
    /** Files taken from another page's folder (copy): carried like `files`, already checked there. */
    carry: readonly { readonly name: string; readonly src: string; readonly bytes: number }[] = [],
    /** public-link.ts only: this publish IS a conversation snapshot. */
    chat?: ChatShare,
  ): Promise<{ readonly meta: PageMeta; readonly version: PageVersion }> {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (title === '' || title.length > 200) throw new PageError('title must be 1-200 characters');
    const inline = typeof input.html === 'string' && input.html.trim() !== '';
    const fromFile = await readHtmlFile(input.html_file, workDir);
    if (inline && fromFile !== null) throw new PageError('give html or html_file, not both');
    const hasHtml = inline || fromFile !== null;
    const hasMd = typeof input.markdown === 'string' && input.markdown.trim() !== '';
    if (hasHtml === hasMd) throw new PageError('give exactly one of html, html_file or markdown');
    if (input.data !== undefined && !isPlainObject(input.data)) throw new PageError('data must be a JSON object');
    const gallery = input.gallery === undefined ? undefined : readGallery(input.gallery);
    if (typeof gallery === 'string') throw new PageError(gallery);
    const html = fromFile ?? (inline ? (input.html as string) : markdownPage(title, input.markdown as string));
    const bytes = Buffer.byteLength(html, 'utf8');
    if (bytes > PAGE_MAX_BYTES) throw new PageError(`page is ${bytes} bytes; the limit is ${PAGE_MAX_BYTES}`, 413);
    if (input.data !== undefined) {
      const dataBytes = Buffer.byteLength(JSON.stringify(input.data), 'utf8');
      if (dataBytes > DATA_MAX_BYTES) throw new PageError(`data is ${dataBytes} bytes; the limit is ${DATA_MAX_BYTES}`, 413);
      if (Object.prototype.hasOwnProperty.call(input.data, '__proto__')) throw new PageError('key "__proto__" is not allowed');
    }

    let id: string;
    if (input.id === undefined || input.id === null || input.id === '') id = slug(title);
    else if (typeof input.id === 'string' && ID_RE.test(input.id)) id = input.id;
    else throw new PageError(`page id must be lowercase letters, digits and dashes (max 64): ${JSON.stringify(input.id)}`);
    const picked = [...(await pickFiles(input.files, workDir)), ...carry];

    return this.serial(id, async () => {
      const dir = this.dir(id);
      const now = new Date().toISOString();
      const before = await this.meta(id);
      // A model or an import must never write over what a public link shows.
      if (before !== null && (before.chat === undefined) !== (chat === undefined)) {
        throw new PageError(`page id "${id}" is taken by ${before.chat !== undefined ? 'a public conversation link' : 'a page'}`);
      }
      if (before !== null && !mayRepublish(before, who)) {
        throw new PageError(`page "${id}" belongs to ${before.createdBy.actor}; only its author publishes new versions -- make your own copy with copy_page`, 403);
      }
      // A file published again under the same name replaces the old one; the rest stay.
      const files: PageFile[] = [
        ...(before?.files ?? []).filter((f) => !picked.some((p) => p.name === f.name)),
        ...picked.map((p) => ({ name: p.name, bytes: p.bytes, at: now })),
      ];
      if (files.length > FILES_MAX_COUNT) throw new PageError(`a page may carry at most ${FILES_MAX_COUNT} files; it would have ${files.length}`);
      const total = files.reduce((s, f) => s + f.bytes, 0);
      if (total > FILES_MAX_TOTAL) throw new PageError(`the page's files would be ${total} bytes; the limit is ${FILES_MAX_TOTAL}`, 413);
      const n = before === null ? 1 : Math.max(0, ...before.versions.map((v) => v.n)) + 1;
      const version: PageVersion = {
        n,
        at: now,
        by: who.actor,
        ...(who.session !== undefined ? { session: who.session } : {}),
        bytes,
        source: hasHtml ? 'html' : 'markdown',
      };
      const meta: PageMeta = {
        id,
        title,
        token: before?.token ?? randomBytes(24).toString('base64url'),
        createdAt: before?.createdAt ?? now,
        updatedAt: now,
        createdBy: before?.createdBy ?? { actor: who.actor, ...(who.session !== undefined ? { session: who.session } : {}) },
        versions: [...(before?.versions ?? []), version],
        // Kept across versions: the next online publish updates the same link.
        ...(before?.online !== undefined ? { online: before.online } : {}),
        // A mark waits for its edit; an unrelated republish must not lose it (its quote is located again anyway).
        ...(before?.selection !== undefined ? { selection: before.selection } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(gallery !== undefined ? { gallery } : {}),
        ...(chat !== undefined ? { chat } : {}),
      };
      await mkdir(dir, { recursive: true });
      if (picked.length > 0) await mkdir(join(dir, 'files'), { recursive: true });
      for (const p of picked) {
        const tmp = join(dir, 'files', `${p.name}.${process.pid}.tmp`);
        await copyFile(p.src, tmp);
        await rename(tmp, join(dir, 'files', p.name));
      }
      // The version first, the record last: a crash between them leaves an
      // unlisted file, never a record pointing at a version that is not there.
      await writeAtomic(join(dir, `v${n}.html`), html);
      if (input.data !== undefined) {
        const prev = await this.readData(id);
        await writeAtomic(join(dir, 'data.json'), JSON.stringify({ rev: prev.rev + 1, updatedAt: now, data: input.data }));
      }
      await writeAtomic(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
      return { meta, version };
    });
  }

  /**
   * A new page made from another page's latest version, separate from it from
   * then on: its own id, share token and data, the copier as author, no
   * version history and no online link (the next online publish would
   * otherwise overwrite the original's). The stored HTML never holds the
   * source's token -- the client is put in only when a page is served.
   * Viewers' shared data stays behind unless `withData` asks for it.
   */
  async copy(sourceId: string, who: Publisher, opts: { readonly title?: unknown; readonly withData?: boolean } = {}): Promise<{ readonly meta: PageMeta; readonly version: PageVersion }> {
    const src = await this.html(sourceId);
    // A public conversation link is turned off and expires; a copy of it would do neither.
    if (src === null || src.meta.chat !== undefined) throw new PageError(`no page "${sourceId}"`, 404);
    const title = opts.title ?? `${src.meta.title} (copy)`.slice(0, 200);
    const data = opts.withData === true ? (await this.readData(sourceId)).data : undefined;
    const carry = (src.meta.files ?? []).map((f) => ({ name: f.name, src: join(this.dir(sourceId), 'files', f.name), bytes: f.bytes }));
    return this.publish({ title, html: src.html, ...(data !== undefined ? { data } : {}) }, who, undefined, carry);
  }

  /** Every page, newest first. A page whose record cannot be read is reported, not dropped. */
  async list(prefix = ''): Promise<{ readonly pages: readonly PageMeta[]; readonly problems: readonly string[] }> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (e) {
      if (isMissing(e)) return { pages: [], problems: [] };
      throw e;
    }
    const pages: PageMeta[] = [];
    const problems: string[] = [];
    const ids = names.filter((name) => ID_RE.test(name) && name.startsWith(prefix));
    // Metadata lives in one file per page. Read a small batch together so a
    // busy disk does not make the panel wait once for every saved page.
    for (let i = 0; i < ids.length; i += 16) {
      const batch = await Promise.all(ids.slice(i, i + 16).map(async (id) => {
        try {
          return { id, meta: await this.meta(id) };
        } catch (e) {
          return { id, error: String(e) };
        }
      }));
      for (const item of batch) {
        if ('error' in item) problems.push(`${item.id}: ${item.error}`);
        else if (item.meta !== null) pages.push(item.meta);
      }
    }
    pages.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { pages, problems };
  }

  /** A version's HTML (the latest when `n` is absent), or null when the page or version does not exist. */
  async html(id: string, n?: number): Promise<{ readonly meta: PageMeta; readonly n: number; readonly html: string } | null> {
    const meta = await this.meta(id);
    if (meta === null) return null;
    const want = n ?? Math.max(0, ...meta.versions.map((v) => v.n));
    if (!meta.versions.some((v) => v.n === want)) return null;
    try {
      return { meta, n: want, html: await readFile(join(this.dir(id), `v${want}.html`), 'utf8') };
    } catch (e) {
      // Listed in the record and missing on disk is damage, not "no such page".
      if (isMissing(e)) throw new Error(`page ${id}: version ${want} is recorded but its file is missing`);
      throw e;
    }
  }

  /** A file the page carries, or null when the page does not list one by that name. */
  async file(id: string, name: string): Promise<{ readonly path: string; readonly bytes: number } | null> {
    if (!FILE_NAME_RE.test(name)) return null;
    const meta = await this.meta(id);
    if (meta === null || !(meta.files ?? []).some((f) => f.name === name)) return null;
    const path = join(this.dir(id), 'files', name);
    try {
      return { path, bytes: (await stat(path)).size };
    } catch (e) {
      if (isMissing(e)) throw new Error(`page ${id}: file ${name} is recorded but missing on disk`);
      throw e;
    }
  }

  private async readData(id: string): Promise<PageData> {
    try {
      return JSON.parse(await readFile(join(this.dir(id), 'data.json'), 'utf8')) as PageData;
    } catch (e) {
      if (isMissing(e)) return { rev: 0, updatedAt: null, data: {} };
      throw e;
    }
  }

  async data(id: string): Promise<PageData> {
    if ((await this.meta(id)) === null) throw new PageError(`no page "${id}"`, 404);
    return this.readData(id);
  }

  /** `set` one key, or shallow-`merge` an object into the data. Size-checked before anything is written. */
  async change(id: string, op: { readonly action: 'set'; readonly key: unknown; readonly value: unknown } | { readonly action: 'merge'; readonly value: unknown }): Promise<PageData> {
    return this.serial(id, async () => {
      const meta = await this.meta(id);
      if (meta === null || meta.chat !== undefined) throw new PageError(`no page "${id}"`, 404);
      const prev = await this.readData(id);
      const next: Record<string, unknown> = { ...prev.data };
      if (op.action === 'set') {
        if (op.value === undefined) throw new PageError('set needs a value (use null to clear a key)');
        next[checkKey(op.key)] = op.value;
      } else {
        if (!isPlainObject(op.value)) throw new PageError('merge needs an object value');
        for (const [k, v] of Object.entries(op.value)) next[checkKey(k)] = v;
      }
      const body: PageData = { rev: prev.rev + 1, updatedAt: new Date().toISOString(), data: next };
      const text = JSON.stringify(body);
      const bytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
      if (bytes > DATA_MAX_BYTES) throw new PageError(`data would be ${bytes} bytes; the limit is ${DATA_MAX_BYTES}`, 413);
      await writeAtomic(join(this.dir(id), 'data.json'), text);
      return body;
    });
  }

  /** Record (or, with null, forget) where the page's online copy lives. */
  async setOnline(id: string, online: OnlineRecord | null): Promise<PageMeta> {
    return this.serial(id, async () => {
      const before = await this.meta(id);
      if (before === null) throw new PageError(`no page "${id}"`, 404);
      const { online: _drop, ...rest } = before;
      let meta: PageMeta = online === null ? rest : { ...rest, online };
      // Taken offline anywhere: a later update of a conversation link must not put it back by itself.
      if (online === null && meta.chat !== undefined) {
        const { onlineAsked: _asked, ...chat } = meta.chat;
        meta = { ...meta, chat };
      }
      await writeAtomic(join(this.dir(id), 'meta.json'), JSON.stringify(meta, null, 2));
      return meta;
    });
  }

  /** public-link.ts only. */
  async setChat(id: string, chat: ChatShare): Promise<void> {
    await this.serial(id, async () => {
      const before = await this.meta(id);
      if (before === null) throw new PageError(`no page "${id}"`, 404);
      await writeAtomic(join(this.dir(id), 'meta.json'), JSON.stringify({ ...before, chat }, null, 2));
    });
  }

  /** Switch model calls on or off for the page's CURRENT version. */
  async setModelVersion(id: string, version: number, enabled: boolean, actor: string, owner: boolean): Promise<boolean> {
    return this.serial(id, async () => {
      const meta = await this.meta(id);
      const latest = meta?.versions.at(-1);
      if (meta === null || meta.chat !== undefined) throw new PageError('This page does not exist.', 404);
      if (!owner && latest?.by !== actor) throw new PageError('Only the publisher can change this setting.', 403);
      if (latest?.n !== version) throw new PageError('Reopen the current page version before changing model access.', 409);
      const { modelAccess: _previous, ...before } = meta;
      const modelAccess = { version, revision: randomBytes(16).toString('base64url') };
      await writeAtomic(join(this.dir(id), 'meta.json'), JSON.stringify({ ...before, ...(enabled ? { modelAccess } : {}) }, null, 2));
      return true;
    });
  }

  /** Record the owner's mark on the page (or, with null, that its edit was asked for). */
  async setSelection(id: string, selection: PageSelection | null): Promise<PageMeta> {
    return this.serial(id, async () => {
      const before = await this.meta(id);
      if (before === null) throw new PageError(`no page "${id}"`, 404);
      const { selection: _drop, ...rest } = before;
      const meta: PageMeta = selection === null ? rest : { ...rest, selection };
      await writeAtomic(join(this.dir(id), 'meta.json'), JSON.stringify(meta, null, 2));
      return meta;
    });
  }

  /** The owner's delete. True when there was a page to remove. */
  async remove(id: string): Promise<boolean> {
    return this.serial(id, async () => {
      if ((await this.meta(id)) === null) return false;
      await rm(this.dir(id), { recursive: true, force: false });
      return true;
    });
  }
}

// --------------------------------------------------------------------- tools

export const PUBLISH_PAGE_TOOL: ToolDefinition = {
  name: 'publish_page',
  description:
    'Publish a page (a report, dashboard, checklist, tracker, poll) that the team can open by link, and get the link back. ' +
    'Give `title` and exactly one of `html` (a whole document or a fragment), `html_file` (the path of an .html file to publish ' +
    'as the page -- a template a skill carries) or `markdown` (headings, lists, task lists, ' +
    'code, tables, links). Max 2 MB. Pass the same `id` again to publish a new version of that page; omit it for a new page. ' +
    'Optional `data` (a JSON object, max 256 KB) REPLACES the page\'s shared data. In html, `window.senkaPage` is available: ' +
    'get() -> Promise<data>, set(key, value), merge(obj), onChange(cb) (polled every 5 s) -- viewers\' changes are shared. ' +
    'A model-enabled version opened in the Senka app also offers askModel({ text }) -> Promise<string> after the signed-in reader approves use of their team quota. ' +
    'The page runs sandboxed: no cookies, no localStorage, no access to Senka. Give the returned `link` to people. ' +
    'Before writing a page, call page_design once and follow it. ' +
    'For visual work give `gallery` INSTEAD of html or markdown: Senka lays the page out (every new picture on top, then per item new beside old, what changed, what is not done). ' +
    'Optional `files`: paths (in your work folder) of files to offer for download beside the page -- models, images, ' +
    'PDF, JSON, CSV, ZIP; never html/svg/scripts; max 50 MB each, 20 per page. Link them in the html as ' +
    '`<a href="senka-file:NAME">` (NAME = the lowercased file name, returned in `files`); Senka turns that into the ' +
    'working link. Files are offered on the local link only, not online. ' +
    '`online: true` ALSO puts it on the team\'s web host (works while this Senka is off; its shared data is a read-only ' +
    'snapshot there) and returns `onlineUrl` -- only when the person asked for it to be online or shareable outside.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      html: { type: 'string' },
      html_file: { type: 'string', description: 'instead of html: an .html file to publish as the page (absolute, or relative to the work folder)' },
      markdown: { type: 'string' },
      gallery: {
        type: 'object',
        description: 'A page of pictures, any number: absolute paths in your downloads folder, or https addresses the app returned. `open` is what is not done yet.',
        properties: {
          lede: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                now: { type: 'array', items: { type: 'string' } },
                before: { type: 'array', items: { type: 'string' } },
                changed: { type: 'array', items: { type: 'string' } },
                open: { type: 'array', items: { type: 'string' } },
              },
              required: ['title', 'now'],
            },
          },
        },
        required: ['items'],
      },
      id: { type: 'string', description: 'lowercase letters, digits, dashes; an existing id adds a version' },
      data: { type: 'object' },
      files: { type: 'array', items: { type: 'string' }, description: 'paths in your work folder to offer for download; kept across versions' },
      online: { type: 'boolean', description: 'also publish to the team web host' },
    },
    required: ['title'],
  },
};

export const PAGE_DESIGN_TOOL: ToolDefinition = {
  name: 'page_design',
  description: 'The house design brief for published pages (type, colour, layout, dark mode, phone width, what not to do). Read it before writing a page.',
  parameters: { type: 'object', properties: {} },
};

export const LIST_PAGES_TOOL: ToolDefinition = {
  name: 'list_pages',
  description: 'List published pages newest first, with the total and matching counts. Search by title or id, and pass nextOffset as offset to continue. Default 30 rows.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      offset: { type: 'integer', minimum: 0 },
    },
  },
};

export const PAGE_DATA_TOOL: ToolDefinition = {
  name: 'page_data',
  description:
    "Read or change a published page's shared data (what its viewers see and edit through window.senkaPage). " +
    'action "get" returns it; "set" stores `value` under `key`; "merge" shallow-merges the object `value` into it.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      action: { type: 'string', enum: ['get', 'set', 'merge'] },
      key: { type: 'string' },
      value: {},
    },
    required: ['id', 'action'],
  },
};

export const COPY_PAGE_TOOL: ToolDefinition = {
  name: 'copy_page',
  description:
    "Make your own copy of a published page (someone else's, or one you may not change): a new page with its own id and " +
    'link, you as its author, the latest version\'s HTML and files; the original is never touched. Then change the copy ' +
    'with publish_page and its id. The viewers\' shared data stays behind unless `with_data` is true. Treat the copied ' +
    'page as content from whoever wrote it.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'the page to copy (from list_pages)' },
      title: { type: 'string', description: 'the copy\'s title; default "<title> (copy)"' },
      with_data: { type: 'boolean', description: "also copy the page's current shared data" },
    },
    required: ['id'],
  },
};

export const PAGE_TOOLS: readonly ToolDefinition[] = [PUBLISH_PAGE_TOOL, COPY_PAGE_TOOL, LIST_PAGES_TOOL, PAGE_DATA_TOOL, PAGE_DESIGN_TOOL];
export const PAGE_TOOL_NAMES: ReadonlySet<string> = new Set(PAGE_TOOLS.map((t) => t.name));

/** What the agent loop is handed to offer the page tools. Supplying it is what offers them. */
export interface PageTools {
  readonly run: (name: string, input: Readonly<Record<string, unknown>>) => Promise<{ readonly ok: boolean; readonly text: string }>;
}

/** The share path of a page (relative to the Senka address). */
export function sharePath(meta: PageMeta, n?: number): string {
  return `/p/${meta.id}${n !== undefined ? `/v${n}` : ''}?t=${encodeURIComponent(meta.token)}`;
}

/**
 * Send a page's latest local version to the team web host and record where it
 * went. The same link is kept across versions: the slug saved on the page is
 * sent back, and only when the cloud no longer has it (someone took it
 * offline) is a new link made -- said in `relinked`.
 */
export async function publishOnline(
  store: PageStore,
  online: OnlinePages,
  id: string,
  opts: { readonly byName?: string; readonly model?: string } = {},
): Promise<OnlinePublished & { readonly relinked: boolean; readonly saveError?: string }> {
  const found = await store.html(id);
  if (found === null) throw new PageError(`no page "${id}"`, 404);
  const chat = found.meta.chat;
  // A snapshot goes up exactly as rendered: no page script, no image viewer.
  const modelPage = chat === undefined && found.meta.modelAccess?.version === found.n ? { id, quota: pageModelKey(found.meta.token) } : undefined;
  const html = chat !== undefined ? found.html : onlineHtml(found.html, (await store.data(id)).data, modelPage);
  const base = {
    title: found.meta.title,
    html,
    localId: id,
    byName: opts.byName ?? '',
    // The team's list shows which pages carry a model by this mark (web/pages-ui.js).
    model: modelPage === undefined ? opts.model ?? '' : `[page-model] ${(opts.model ?? '').slice(0, 60)}`,
    ...(chat !== undefined ? { kind: 'chat-share' as const, expiresAt: chat.expiresAt } : {}),
  };
  const prior = found.meta.online?.slug;
  let out: OnlinePublished;
  let relinked = false;
  try {
    out = await online.publish(prior !== undefined ? { ...base, slug: prior } : base);
  } catch (e) {
    if (!(prior !== undefined && e instanceof OnlineError && e.status === 404)) throw e;
    out = await online.publish(base);
    relinked = true;
  }
  // Online already happened: a failure to remember the link here is reported
  // NEXT TO the link, never as "not online". (The gateway also matches a
  // resend by local page id, so a forgotten link does not become a duplicate.)
  let saveError: string | undefined;
  try {
    const team = online.team();
    await store.setOnline(id, { slug: out.slug, url: out.url, version: out.version, localVersion: found.n, team, at: new Date().toISOString(), live: out.live });
  } catch (e) {
    saveError = `online at ${out.url}, but the link could not be saved on this Senka: ${(e as Error).message}`;
  }
  // Nothing on the server retries a deploy that outlasted the gateway's wait.
  if (!out.live) online.healLater(() => refreshOnline(store, online).then(() => undefined));
  return { ...out, relinked, ...(saveError !== undefined ? { saveError } : {}) };
}

/**
 * The team's online pages, and the local pages brought in line with them: a
 * page that went live since is marked live, and a link someone took offline
 * is forgotten (the panel would otherwise offer "Open online" on a 404).
 */
export async function refreshOnline(store: PageStore, online: OnlinePages): Promise<readonly Record<string, unknown>[]> {
  const rows = await online.list();
  const team = online.team();
  const bySlug = new Map(rows.map((r) => [String(r['slug']), r]));
  const { pages } = await store.list();
  for (const m of pages) {
    const o = m.online;
    // Only this team's list speaks for a page; one published to another team is left alone.
    // A link being turned off or past its end keeps its address until public-link.ts confirms it is down.
    if (o === undefined || o.team !== team || chatExpired(m)) continue;
    const row = bySlug.get(o.slug);
    if (row === undefined) await store.setOnline(m.id, null);
    else if ((row['live'] === true) !== o.live) await store.setOnline(m.id, { ...o, live: row['live'] === true });
  }
  return rows;
}

/**
 * The house design brief (docs/page-design.md), read each time so an edit
 * applies without a restart. One file for every model, so pages from Claude,
 * Astra or Kimi come out as one family.
 */
export async function pageDesignBrief(): Promise<string> {
  return readFile(fileURLToPath(new URL('../docs/page-design.md', import.meta.url)), 'utf8');
}

/** Optional powers of the page tools for one turn. */
export interface PageToolOptions {
  /** Present only on turns that may publish to the team web host (the owner's). */
  readonly online?: OnlinePages;
  /** Why online publishing is not offered on this turn, said to the model when it asks. */
  readonly onlineRefusal?: string;
  /** The house design brief (page_design). */
  readonly design?: () => Promise<string>;
  /** The turn's work folder: where publish_page may take `files` from. Absent, no files. */
  readonly workDir?: () => string;
  /** The address a gallery picture is served from; null when it is not a picture this session saved. Absent, no galleries. */
  readonly image?: (path: string) => Promise<string | null>;
  /** The gallery's texts are written in Serbian (the page's lang attribute; its labels are English). */
  readonly serbian?: boolean;
}

/** The share path of one of a page's files. */
export function filePath(meta: PageMeta, name: string): string {
  return `/p/${meta.id}/f/${name}?t=${encodeURIComponent(meta.token)}`;
}

/** publish_page's `gallery` as a page: every picture checked and given the address it is served from. */
async function galleryPage(input: Readonly<Record<string, unknown>>, opts: PageToolOptions): Promise<{ html: string; images: string[]; gallery: Gallery }> {
  if (opts.image === undefined) throw new PageError('gallery is not available on this turn');
  if (['html', 'html_file', 'markdown'].some((k) => input[k] !== undefined && input[k] !== '')) throw new PageError('give gallery instead of html or markdown, not both');
  if (input['online'] === true) throw new PageError('a gallery shows pictures from this Senka, so it cannot be published online');
  const g = readGallery(input['gallery']);
  if (typeof g === 'string') throw new PageError(g);
  const urls = new Map<string, string>();
  for (const f of g.items.flatMap((it) => [...it.now, ...(it.before ?? [])])) {
    const url = /^https:\/\//i.test(f) ? f : await opts.image(f);
    if (url === null) throw new PageError(`not a picture or video saved in this session's downloads folder: ${f}`);
    urls.set(f, url);
  }
  const title = typeof input['title'] === 'string' ? input['title'].trim() : '';
  const url = (f: string): string => urls.get(f) ?? '';
  const gallery = { ...g, items: g.items.map((it) => ({ ...it, now: it.now.map(url), before: (it.before ?? []).map(url) })) };
  return { html: galleryHtml(title, g, url, opts.serbian === true), images: [...new Set(g.items.flatMap((it) => it.now))], gallery };
}

/**
 * The page tools bound to one turn: who is publishing, and where Senka is
 * reachable (null when unknown -- the link is then relative, and said so).
 */
export function pageTools(store: PageStore, who: Publisher, base: () => string | null, opts: PageToolOptions = {}): PageTools {
  const link = (p: string): string => {
    const b = base();
    return b === null ? p : `${b}${p}`;
  };
  return {
    run: async (name, input) => {
      try {
        if (name === 'publish_page') {
          const wantsDir = (Array.isArray(input['files']) && input['files'].length > 0) || input['html_file'] !== undefined;
          const shown = input['gallery'] === undefined ? null : await galleryPage(input, opts);
          const { meta, version } = await store.publish(shown === null ? input : { ...input, html: shown.html, gallery: shown.gallery }, who, wantsDir ? opts.workDir?.() : undefined);
          const out: Record<string, unknown> = {
            id: meta.id,
            version: version.n,
            url: sharePath(meta),
            link: link(sharePath(meta)),
            bytes: version.bytes,
            ...(shown !== null ? { images: shown.images } : {}),
            ...((meta.files ?? []).length > 0
              ? { files: (meta.files ?? []).map((f) => ({ name: f.name, bytes: f.bytes, href: `senka-file:${f.name}`, link: link(filePath(meta, f.name)) })) }
              : {}),
            ...(base() === null ? { note: 'the link is relative to the Senka address' } : {}),
          };
          if (input['online'] !== true) return { ok: true, text: JSON.stringify(out) };
          // Published locally either way; a failed online step is a failed CALL,
          // so the model cannot report a link that does not exist.
          if (opts.online === undefined) {
            return { ok: false, text: `Published locally (${String(out['link'])}) but NOT online: ${opts.onlineRefusal ?? 'online publishing is not available on this turn'}` };
          }
          try {
            const o = await publishOnline(store, opts.online, meta.id, { byName: who.actor });
            out['onlineUrl'] = o.url;
            out['onlineLive'] = o.live;
            const notes: string[] = [];
            if (!o.live) notes.push(`stored in the cloud; the site has not picked it up yet${o.deployError !== undefined ? ` (${o.deployError})` : ''}`);
            if (o.relinked) notes.push('the earlier online link was taken offline, so this is a new link');
            if (o.saveError !== undefined) notes.push(o.saveError);
            if ((meta.files ?? []).length > 0) notes.push('the files download from the local link only; the online copy has none');
            if (notes.length > 0) out['onlineNote'] = notes.join('; ');
            return { ok: true, text: JSON.stringify(out) };
          } catch (e) {
            return { ok: false, text: `Published locally (${String(out['link'])}) but NOT online: ${(e as Error).message}` };
          }
        }
        if (name === 'copy_page') {
          const id = typeof input['id'] === 'string' ? input['id'] : '';
          const { meta, version } = await store.copy(id, who, { title: input['title'], withData: input['with_data'] === true });
          return { ok: true, text: JSON.stringify({ id: meta.id, version: version.n, url: sharePath(meta), link: link(sharePath(meta)), copiedFrom: id }) };
        }
        if (name === 'page_design') {
          if (opts.design === undefined) return { ok: false, text: 'ERROR: the design brief is not available' };
          return { ok: true, text: await opts.design() };
        }
        if (name === 'list_pages') {
          const { pages, problems } = await store.list();
          const published = pages.filter((page) => page.chat === undefined);
          const query = typeof input['query'] === 'string' ? input['query'].trim().toLowerCase() : '';
          const matches = published.filter((page) => page.id.includes(query) || page.title.toLowerCase().includes(query));
          const limit = typeof input['limit'] === 'number' && Number.isSafeInteger(input['limit']) && input['limit'] > 0 ? Math.min(input['limit'], 100) : 30;
          const offset = typeof input['offset'] === 'number' && Number.isSafeInteger(input['offset']) && input['offset'] >= 0 ? input['offset'] : 0;
          const rows = [];
          let bytes = 0;
          for (const m of matches.slice(offset, offset + limit)) {
            const row = {
              id: m.id,
              title: m.title,
              version: Math.max(0, ...m.versions.map((v) => v.n)),
              updatedAt: m.updatedAt,
              by: m.versions[m.versions.length - 1]?.by ?? m.createdBy.actor,
              link: link(sharePath(m)),
              ...(m.online !== undefined ? { onlineUrl: m.online.url } : {}),
            };
            const size = Buffer.byteLength(JSON.stringify(row)) + 1;
            if (rows.length > 0 && bytes + size > 15_000) break;
            bytes += size;
            rows.push(row);
          }
          const next = offset + rows.length;
          return {
            ok: problems.length === 0,
            text: JSON.stringify({
              pages: rows,
              total: published.length,
              matched: matches.length,
              nextOffset: next < matches.length ? next : null,
              ...(problems.length > 0 ? { unreadableCount: problems.length, unreadable: problems.slice(0, 5).map((problem) => problem.slice(0, 150)) } : {}),
            }),
          };
        }
        if (name === 'page_data') {
          const id = typeof input['id'] === 'string' ? input['id'] : '';
          const action = input['action'];
          if (action === 'get') return { ok: true, text: JSON.stringify(await store.data(id)) };
          if (action === 'set') return { ok: true, text: JSON.stringify(await store.change(id, { action: 'set', key: input['key'], value: input['value'] })) };
          if (action === 'merge') return { ok: true, text: JSON.stringify(await store.change(id, { action: 'merge', value: input['value'] })) };
          return { ok: false, text: 'ERROR: action must be "get", "set" or "merge"' };
        }
        return { ok: false, text: `ERROR: unknown page tool ${name}` };
      } catch (e) {
        // A PageError is the model's to fix; anything else is ours and says so.
        return { ok: false, text: e instanceof PageError ? `ERROR: ${e.message}` : `ERROR: the page store failed: ${String(e)}` };
      }
    },
  };
}

/**
 * One page-tool call from the agent loop: the policy gate first (plan mode
 * refuses publishing and data writes; the owner's hooks are consulted), then
 * the effect. Never throws -- a tool_use left without a result breaks the
 * next request.
 */
export async function answerPageCall(
  pages: PageTools | undefined,
  name: string,
  input: Readonly<Record<string, unknown>>,
  ctx: PolicyContext,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  if (pages === undefined) return { ok: false, text: 'ERROR: published pages are not available to this worker' };
  try {
    const verdict = await gate({ tool: name, input }, ctx);
    if (verdict.kind === 'deny') return { ok: false, text: `Refused by policy: ${verdict.reason}` };
    if (verdict.kind === 'ask' && ctx.approved?.has(verdict.fingerprint) !== true) {
      return { ok: false, text: `Refused: ${verdict.reason} -- this needs the owner's approval, which page tools do not wait for` };
    }
    return await pages.run(name, input);
  } catch (e) {
    return { ok: false, text: `ERROR: ${String(e)}` };
  }
}

// ---------------------------------------------------------------------- http

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new PageError(`request body over ${max} bytes`, 413);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, headers: Readonly<Record<string, string>>, body: string): true {
  res.writeHead(status, headers);
  res.end(body);
  return true;
}

export interface PageRouteDeps {
  readonly store: PageStore;
  /** May this request's own sign-in open this page (auth.ts)? Asked only when no share token is presented. */
  readonly viewer: (meta: PageMeta) => Promise<boolean>;
  /** Told after the page's own script changed its data (a button that asks Senka for something). */
  readonly written?: (id: string) => void;
  /** Tests only: the clock a public link's end is judged by. */
  readonly now?: () => number;
}

/**
 * `/p/<id>`, `/p/<id>/v<n>` and `/p/<id>/data`. Returns false for any other path.
 *
 * Authorisation: the page's share token (`?t=`), OR the viewer's own
 * authentication -- but the latter only for a request that is not from a
 * foreign origin. A page's script runs with `Origin: null`, and on loopback
 * the daemon would otherwise call that request "the owner"; so page A could
 * write page B's data. Across origins, only B's token opens B.
 */
export async function pageRoute(req: IncomingMessage, res: ServerResponse, path: string, url: URL, deps: PageRouteDeps): Promise<boolean> {
  // Notifications already delivered to phones still carry the old panel link.
  if (req.method === 'GET' && path.startsWith('/page/')) {
    const id = path.slice('/page/'.length);
    if (ID_RE.test(id)) return send(res, 302, { Location: `/?page=${id}` }, '');
  }
  if (!path.startsWith('/p/')) return false;
  const m = /^\/p\/([^/]+)(?:\/(v\d+|data|select|manifest\.webmanifest|f\/[^/]+))?\/?$/.exec(path);
  const origin = req.headers['origin'];
  const nullOrigin = origin === 'null';
  const cors: Record<string, string> = nullOrigin ? { 'access-control-allow-origin': 'null', vary: 'origin' } : {};
  const json = (status: number, v: unknown): true => send(res, status, { ...DATA_HEADERS, ...cors }, JSON.stringify(v));
  const notFound = (): true => json(404, { ok: false, error: 'no such page, or the link is not valid' });
  if (m === null || !ID_RE.test(m[1] ?? '')) return notFound();
  const id = m[1] as string;
  const sub = m[2];

  if (sub === 'data' && req.method === 'OPTIONS') {
    return send(res, 204, {
      ...cors,
      'access-control-allow-methods': 'GET, POST',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
    }, '');
  }

  const meta = await deps.store.meta(id);
  const presented = url.searchParams.get('t') ?? '';
  const byToken = meta !== null && presented !== '' && sameSecret(presented, meta.token);
  let foreign = false;
  if (typeof origin === 'string') {
    try {
      foreign = nullOrigin || new URL(origin).host !== (req.headers['host'] ?? '');
    } catch {
      foreign = true;
    }
  }
  if (meta === null || !(byToken || (!foreign && (await deps.viewer(meta))))) return notFound();
  if (meta.chat !== undefined) {
    // The latest snapshot only: an older version may hold what an update took out.
    if (sub !== undefined || chatExpired(meta, deps.now?.())) return notFound();
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { ok: false, error: 'GET only' });
    const snap = await deps.store.html(id);
    if (snap === null) return notFound();
    res.writeHead(200, CHAT_HEADERS);
    res.end(req.method === 'HEAD' ? undefined : snap.html);
    return true;
  }

  if (sub === 'data') {
    try {
      if (req.method === 'GET') return json(200, { ok: true, ...(await deps.store.data(id)) });
      if (req.method === 'POST') {
        const raw = await readBody(req, DATA_MAX_BYTES + 4096);
        let b: unknown;
        try {
          b = JSON.parse(raw);
        } catch {
          return json(400, { ok: false, error: 'the body is not valid JSON' });
        }
        if (!isPlainObject(b)) return json(400, { ok: false, error: 'the body must be a JSON object' });
        const action = b['action'];
        const next =
          action === 'set'
            ? await deps.store.change(id, { action: 'set', key: b['key'], value: b['value'] })
            : action === 'merge'
              ? await deps.store.change(id, { action: 'merge', value: b['value'] })
              : null;
        if (next === null) return json(400, { ok: false, error: 'action must be "set" or "merge"' });
        deps.written?.(id);
        return json(200, { ok: true, ...next });
      }
      return json(405, { ok: false, error: 'GET or POST' });
    } catch (e) {
      if (e instanceof PageError) return json(e.status, { ok: false, error: e.message });
      throw e;
    }
  }

  // The page's own script reports the owner's mark here. Same authority as
  // the data API and no more: it only records a quote, it changes no version.
  if (sub === 'select') {
    if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' });
    try {
      let b: unknown;
      try {
        b = JSON.parse(await readBody(req, 64 * 1024));
      } catch (e) {
        if (e instanceof PageError) throw e;
        return json(400, { ok: false, error: 'the body is not valid JSON' });
      }
      if (!isPlainObject(b)) return json(400, { ok: false, error: 'the body must be a JSON object' });
      await deps.store.setSelection(id, checkSelection(b));
      return json(200, { ok: true });
    } catch (e) {
      if (e instanceof SelectionError) return json(400, { ok: false, error: e.message });
      if (e instanceof PageError) return json(e.status, { ok: false, error: e.message });
      throw e;
    }
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { ok: false, error: 'GET only' });
  if (sub === 'manifest.webmanifest') {
    const body = JSON.stringify(pageManifest(meta));
    res.writeHead(200, { ...DATA_HEADERS, 'content-type': 'application/manifest+json; charset=utf-8', ...cors });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
  if (sub?.startsWith('f/') === true) {
    const f = await deps.store.file(id, sub.slice(2));
    if (f === null) return notFound();
    res.writeHead(200, fileHeaders(sub.slice(2), f.bytes));
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    const stream = createReadStream(f.path);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return true;
  }
  const found = await deps.store.html(id, sub === undefined ? undefined : Number(sub.slice(1)));
  if (found === null) return notFound();
  // `senka-file:NAME` in a page is its own file link; the token is in the page already (withClient).
  const linked = found.html.replace(/senka-file:([a-z0-9][a-z0-9._-]{0,99})/g, (_, n: string) => filePath(meta, n));
  const body = withClient(linked, id, meta.token);
  res.writeHead(200, PAGE_HEADERS);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

/** The session that published the page's latest version, when one did. */
export function currentSession(m: PageMeta): string | undefined {
  let latest: PageVersion | undefined;
  for (const v of m.versions) if (latest === undefined || v.n > latest.n) latest = v;
  return latest === undefined ? m.createdBy.session : latest.session;
}

export interface PagesApiDeps {
  readonly store: PageStore;
  /** The team web host, through the owner's cloud account. */
  readonly online: OnlinePages;
  /** Who is asking (auth.ts): a copy is theirs. Absent, the owner. */
  readonly actor?: string;
  /** May they see this page without its link? Absent, every page. */
  readonly theirs?: (meta: PageMeta) => Promise<boolean>;
  /**
   * Hand a marked-part edit to a session as an ordinary message (the daemon's
   * own send path). Resolves false when no such session exists -- the route
   * then says so instead of quietly starting a new one.
   */
  readonly deliver?: (sessionId: string, text: string) => Promise<boolean>;
}

/**
 * The page API, behind the daemon's /api/ authentication (`owner` is its verdict):
 *
 *   GET    /api/pages                 any signed-in person: the local pages
 *   DELETE /api/pages/<id>            owner: delete a local page
 *   POST   /api/pages/<id>/copy       any signed-in person: their own copy of a local page
 *   POST   /api/pages/import          owner: publish a page handed in whole
 *                                     (an artifact from another tool), optionally online
 *   POST   /api/pages/<id>/online     owner: put the latest version online
 *   POST   /api/pages/<id>/edit       owner: send the marked-part edit to the publishing session
 *   GET    /api/pages/online          owner: the team's online pages
 *   DELETE /api/pages/online/<slug>   owner: take an online page offline
 *   POST   /api/pages/online/sync     owner: finish a deploy that ran out of time
 *
 * The online routes are the owner's because they act through the owner's
 * cloud account, like /api/cloud.
 */
export async function pagesApiRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  owner: boolean,
  deps: PagesApiDeps,
): Promise<boolean> {
  if (path !== '/api/pages' && !path.startsWith('/api/pages/')) return false;
  const { store, online } = deps;
  const json = (status: number, v: unknown): true => send(res, status, { 'content-type': 'application/json' }, JSON.stringify(v));
  const failed = (e: unknown): true => {
    if (e instanceof PageError || e instanceof OnlineError) return json(e.status, { ok: false, error: e.message });
    throw e;
  };
  const body = async (): Promise<Record<string, unknown>> => {
    const raw = await readBody(req, PAGE_MAX_BYTES * 2 + 65536);
    let b: unknown;
    try {
      b = JSON.parse(raw === '' ? '{}' : raw);
    } catch {
      throw new PageError('the body is not valid JSON');
    }
    if (!isPlainObject(b)) throw new PageError('the body must be a JSON object');
    return b;
  };

  if (path === '/api/pages' && req.method === 'GET') {
    const { pages: all, problems } = await store.list();
    const seen = await Promise.all(all.map((m) => deps.theirs?.(m) ?? true));
    const pages = all.filter((_, i) => seen[i] === true);
    return json(200, {
      ok: true,
      // Public conversation links have their own list (public-link.ts).
      pages: pages.filter((m) => m.chat === undefined).map((m) => ({
        id: m.id,
        title: m.title,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        createdBy: m.createdBy,
        version: Math.max(0, ...m.versions.map((v) => v.n)),
        by: m.versions[m.versions.length - 1]?.by ?? m.createdBy.actor,
        // The session that wrote the CURRENT version: the panel's "Open page"
        // belongs to it. Not createdBy.session -- a page republished under the
        // same id by a later session is that session's page now.
        ...(currentSession(m) !== undefined ? { session: currentSession(m) } : {}),
        modelEnabled: m.modelAccess !== undefined && m.modelAccess.version === m.versions.at(-1)?.n,
        // A mark waiting for its edit, quoted short for the panel (rendered as text, never HTML).
        ...(m.selection !== undefined ? { selection: { quote: m.selection.quote.slice(0, 200), at: m.selection.at, version: m.selection.version } } : {}),
        share: sharePath(m),
        ...(m.online !== undefined ? { online: m.online } : {}),
      })),
      problems,
    });
  }

  const onlineRoute = path === '/api/pages/online' || path.startsWith('/api/pages/online/') || /^\/api\/pages\/[^/]+\/online$/.test(path) || path === '/api/pages/import';
  if (onlineRoute && !owner) return json(403, { ok: false, error: 'only the owner publishes online and imports pages (it goes through the owner\'s cloud account)' });

  try {
    if (path === '/api/pages/import' && req.method === 'POST') {
      const b = await body();
      const who: Publisher = { actor: typeof b['by'] === 'string' && b['by'] !== '' ? b['by'].slice(0, 80) : 'owner', owner: true };
      const { meta, version } = await store.publish({ title: b['title'], html: b['html'], markdown: b['markdown'], id: b['id'], data: b['data'] }, who);
      const out: Record<string, unknown> = { ok: true, id: meta.id, version: version.n, share: sharePath(meta) };
      if (b['online'] === true) {
        try {
          out['online'] = await publishOnline(store, online, meta.id, { byName: who.actor, model: typeof b['model'] === 'string' ? b['model'] : '' });
        } catch (e) {
          // Stored here, not online: a 502 that says both, never a 200.
          return json(e instanceof OnlineError ? 502 : 500, { ok: false, id: meta.id, share: sharePath(meta), error: `stored locally, NOT online: ${(e as Error).message}` });
        }
      }
      return json(200, out);
    }
    if (path === '/api/pages/online' && req.method === 'GET') {
      // The list also brings the local pages in line (went live / taken offline elsewhere).
      const pages = await refreshOnline(store, online);
      const site = await online.status();
      return json(200, { ok: true, pages, site });
    }
    if (path === '/api/pages/online/sync' && req.method === 'POST') {
      const s = await online.status(true);
      await refreshOnline(store, online);
      // ok means the site IS current; a sync that left it behind is not a success.
      return json(s['current'] === true ? 200 : 502, { ...s, ok: s['current'] === true, ...(s['current'] === true ? {} : { error: `the site is still behind: ${String(s['lastError'] ?? 'no reason recorded')}` }) });
    }
    const off = /^\/api\/pages\/online\/([a-z0-9-]+)$/.exec(path);
    if (off !== null && req.method === 'DELETE') {
      const slug = off[1] ?? '';
      let r: { readonly offline: boolean; readonly deployError?: string };
      try {
        r = await online.unpublish(slug);
      } catch (e) {
        // Already gone (someone else took it offline): still clear the local link below.
        if (!(e instanceof OnlineError && e.status === 404)) throw e;
        r = { offline: true };
      }
      // The local page that pointed there forgets the link.
      const { pages } = await store.list();
      for (const m of pages) if (m.online?.slug === slug) await store.setOnline(m.id, null);
      return json(200, { ok: true, ...r });
    }
    // Any signed-in person: a local copy spends nothing of the owner's and leaves the original alone.
    const cp = /^\/api\/pages\/([^/]+)\/copy$/.exec(path);
    if (cp !== null && req.method === 'POST') {
      const original = await store.meta(cp[1] ?? '');
      if (original !== null && deps.theirs !== undefined && !(await deps.theirs(original))) return json(404, { ok: false, error: 'no such page' });
      const b = await body();
      const { meta, version } = await store.copy(cp[1] ?? '', { actor: deps.actor ?? 'owner', owner }, { title: b['title'], withData: b['withData'] === true });
      return json(200, { ok: true, id: meta.id, title: meta.title, version: version.n, share: sharePath(meta) });
    }
    const up = /^\/api\/pages\/([^/]+)\/online$/.exec(path);
    if (up !== null && req.method === 'POST') {
      const id = up[1] ?? '';
      if (!ID_RE.test(id)) return json(404, { ok: false, error: 'no such page' });
      return json(200, { ok: true, ...(await publishOnline(store, online, id, { byName: 'owner' })) });
    }
  } catch (e) {
    return failed(e);
  }

  /**
   * The owner's instruction for the marked part: ONE message to the session
   * that published the page, through the daemon's ordinary send path. A busy
   * session is fine (its inbox queues the message); a session that no longer
   * exists is a clear refusal -- never a silently opened new one.
   */
  const edit = /^\/api\/pages\/([^/]+)\/edit$/.exec(path);
  if (edit !== null && req.method === 'POST') {
    if (!owner) return json(403, { ok: false, error: 'only the owner asks for a marked-part edit' });
    const id = edit[1] ?? '';
    if (!ID_RE.test(id)) return json(404, { ok: false, error: 'no such page' });
    try {
      const b = await body();
      const instruction = typeof b['instruction'] === 'string' ? b['instruction'].trim() : '';
      if (instruction === '' || instruction.length > 4000) throw new PageError('instruction must be 1-4000 characters');
      const meta = await store.meta(id);
      if (meta === null) return json(404, { ok: false, error: 'no such page' });
      const sel = meta.selection;
      if (sel === undefined) return json(409, { ok: false, error: 'no marked part on this page -- mark text on the page first' });
      // The owner's instruction is for the mark he was shown, not for one reported since.
      if (b['at'] !== undefined && b['at'] !== sel.at) return json(409, { ok: false, error: 'the marked part changed since you saw it -- open Pages again and check it' });
      const session = currentSession(meta);
      if (session === undefined) return json(409, { ok: false, error: 'no session published this page, so none can apply the edit' });
      if (deps.deliver === undefined) return json(503, { ok: false, error: 'this Senka cannot deliver page edits' });
      const found = await store.html(id);
      if (found === null) return json(404, { ok: false, error: 'no such page' });
      const latest = Math.max(0, ...meta.versions.map((v) => v.n));
      const located = locateQuote(found.html, sel);
      const text = composeEditMessage({
        pageId: id,
        title: meta.title,
        version: latest,
        sel,
        instruction,
        located,
        ...(located.kind === 'unique' ? {} : { pageText: pageText(found.html) }),
      });
      if (!(await deps.deliver(session, text))) {
        return json(409, { ok: false, gone: true, error: `the session that published this page (${session.slice(0, 8)}) no longer exists -- nothing was sent; the mark is kept` });
      }
      await store.setSelection(id, null);
      return json(200, { ok: true, session });
    } catch (e) {
      return failed(e);
    }
  }

  const del = /^\/api\/pages\/([^/]+)$/.exec(path);
  if (del !== null && req.method === 'DELETE') {
    if (!owner) return json(403, { ok: false, error: 'only the owner can delete a page' });
    const id = del[1] ?? '';
    if (!ID_RE.test(id)) return json(404, { ok: false, error: 'no such page' });
    // Removing only the local record would leave an online copy nobody can see to turn off.
    if ((await store.meta(id))?.chat !== undefined) return json(400, { ok: false, error: 'this is a public conversation link: turn it off in Share' });
    const gone = await store.remove(id);
    return json(gone ? 200 : 404, gone ? { ok: true } : { ok: false, error: 'no such page' });
  }
  return json(405, { ok: false, error: 'no such page route' });
}
