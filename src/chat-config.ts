/**
 * `config/chat.json`: the team chat the Senka window shows as a column beside
 * the conversation (app/main.js). Config, not code: Senka's sources name no
 * product (the rule sign-in-apps.ts follows), so an install without the file
 * simply has no chat button.
 *
 *   { "label": "Acme", "url": "https://app.example/chat",
 *     "readRequests": ["/rest/v1/rpc/mark_read"] }
 *
 * The window loads `url` as it is -- the chat is that site's own page, signed
 * in to in the column, never a copy kept here. `readRequests` are path
 * fragments of the requests by which that page marks messages READ: the
 * window refuses them while nobody is looking at the column, because a
 * message marked read is one the phone is never told about.
 *
 * Never throws. Missing file -> no chat. A broken file -> no chat AND a
 * reason, which the daemon says at startup instead of a button that fails.
 */

import { readFileSync } from 'node:fs';

export interface ChatConfig {
  /** The name on the button and on the notifications. */
  readonly label: string;
  /** The chat page. */
  readonly url: string;
  readonly readRequests: readonly string[];
  /** The id of the sign-in app (config/sign-in.json) whose account this chat is signed in with; a sign-in with it signs the column in too. */
  readonly signInApp?: string;
}

/** https anywhere; plain http only on this machine, for a test. */
function chatUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username !== '' || u.password !== '' || u.hash !== '') return null;
  return u.toString();
}

export function loadChatConfig(file: string): { chat: ChatConfig | null; problem: string | null } {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return { chat: null, problem: null };
    return { chat: null, problem: `cannot read ${file}: ${(e as Error).message}` };
  }
  let v: unknown;
  try {
    v = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    return { chat: null, problem: `${file} is not valid JSON` };
  }
  const o = (v ?? {}) as Record<string, unknown>;
  const url = typeof o['url'] === 'string' ? chatUrl(o['url']) : null;
  if (url === null) return { chat: null, problem: `${file}: url must be https://… (or http://127.0.0.1 for a test), without a user name or a #fragment` };
  const label = typeof o['label'] === 'string' && o['label'].trim() !== '' ? o['label'].trim().slice(0, 40) : new URL(url).hostname;
  const list = o['readRequests'] ?? [];
  // A fragment that is not a plain path would match more than it names.
  if (!Array.isArray(list) || !list.every((p): p is string => typeof p === 'string' && /^\/[A-Za-z0-9_./-]{3,200}$/.test(p))) {
    return { chat: null, problem: `${file}: readRequests must be a list of request paths such as "/rest/v1/rpc/<name>"` };
  }
  const app = typeof o['signInApp'] === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(o['signInApp']) ? o['signInApp'] : undefined;
  return { chat: { label, url, readRequests: list, ...(app === undefined ? {} : { signInApp: app }) }, problem: null };
}
