/**
 * What the built-in browser (browser.ts) may do -- pure, synchronous, and
 * called from policy.decide() so it sits in the one gate every call passes.
 *
 * The browser runs a FRESH profile: no cookies, no saved logins, nothing of
 * the owner's. So acting in it (click, type, eval) does not act with the
 * owner's authority, and runs without asking in normal mode. Plan mode still
 * refuses every tool that acts -- that is decided in policy.ts before this is
 * reached, by the READ_ONLY list.
 *
 * What IS the owner's is the network the browser sits on: this machine
 * (loopback) and the LAN. Those URLs are the owner's alone (`browserPrivateNetwork`
 * in the policy context, set by the daemon for owner turns only). The URL
 * checked here is the one the model asked for; the navigations a page makes
 * on its own (a click, a redirect, `fetch` from eval) are checked again inside
 * browser.ts, on every request, where they actually happen.
 */

import { isPrivateHost } from './net-private.ts';
import { cloudBrowserRefusal } from './cloud-browser-policy.ts';

/** Every browser tool, by name. Anything else starting `browser_` is refused. */
export const BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'browser_open',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_screenshot',
  'browser_console',
  'browser_eval',
]);

/** The ones that only look, and so survive plan mode (listed in policy.ts READ_ONLY_TOOLS). */
export const BROWSER_READ_TOOLS: ReadonlySet<string> = new Set([
  'browser_open',
  'browser_snapshot',
  'browser_screenshot',
  'browser_console',
]);

export type BrowserUrlVerdict = { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string };

/**
 * May the browser load this URL?
 *
 * http/https, `data:` (a page built in the call) and `about:blank`. Never
 * `file:` -- that is the disk, read past every path and secret rule the file
 * tools obey -- and never the browser's own schemes (`chrome:`, `devtools:`,
 * `view-source:`), nor `javascript:`, which is eval by another name.
 */
export function browserUrlVerdict(raw: string, privateNetwork: boolean): BrowserUrlVerdict {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: `not a URL: ${JSON.stringify(raw)} (give a full URL, e.g. https://example.com)` };
  }
  const p = u.protocol;
  if (p === 'file:') {
    return { ok: false, reason: 'file: URLs are refused -- the browser must not read the disk past the file tools\' rules. Use read/list for files.' };
  }
  if (p === 'about:') {
    return u.href === 'about:blank' ? { ok: true, url: u } : { ok: false, reason: `only about:blank is allowed, not ${u.href}` };
  }
  if (p === 'data:') return { ok: true, url: u };
  if (p !== 'http:' && p !== 'https:') {
    return { ok: false, reason: `${p} URLs are refused; only http, https, data: and about:blank` };
  }
  if (!privateNetwork && isPrivateHost(u.hostname)) {
    return {
      ok: false,
      reason: `${u.hostname} is this machine or its local network, which only the owner's sessions may open in the browser`,
    };
  }
  return { ok: true, url: u };
}

export type BrowserDecision = { readonly kind: 'allow' } | { readonly kind: 'deny'; readonly reason: string };

/** The browser branch of policy.decide(). Plan mode has already been decided. */
export function decideBrowser(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  privateNetwork: boolean,
  mode: 'desktop' | 'cloud_persistent' = 'desktop',
): BrowserDecision {
  if (!BROWSER_TOOL_NAMES.has(tool)) return { kind: 'deny', reason: `no such browser tool: ${tool}` };
  if (mode === 'cloud_persistent' && tool === 'browser_eval') {
    return { kind: 'deny', reason: 'browser_eval is refused in cloud persistent mode to protect saved logins' };
  }
  if (tool === 'browser_open') {
    const url = input['url'];
    if (typeof url !== 'string' || url.trim() === '') return { kind: 'deny', reason: 'browser_open needs a url' };
    if (mode === 'cloud_persistent') {
      const reason = cloudBrowserRefusal(url.trim(), []);
      return reason === null ? { kind: 'allow' } : { kind: 'deny', reason };
    }
    const v = browserUrlVerdict(url.trim(), privateNetwork);
    return v.ok ? { kind: 'allow' } : { kind: 'deny', reason: v.reason };
  }
  return { kind: 'allow' };
}
