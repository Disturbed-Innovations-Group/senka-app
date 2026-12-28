/**
 * `config/sign-in.json`: the apps whose accounts may sign in to Senka Cloud
 * (cloud.ts signInWithApp). Config, not code: Senka's sources name no product
 * (the same rule copilot-bridge.ts follows), so a fresh install that ships no
 * such file simply offers email and password.
 *
 *   { "apps": [ { "id": "acme", "label": "Acme", "url": "https://<ref>.supabase.co",
 *                 "key": "<publishable key>",
 *                 "sendCode": { "path": "/functions/v1/<sender>", "body": { ... } } } ] }
 *
 * Every value is public: the app's own pages ship the same URL and key. This
 * list decides which BUTTONS exist and where a code is sent; which apps the
 * cloud TRUSTS is the cloud function's own list (SIGN_IN_APPS), so an edited
 * file here cannot open anyone's account.
 *
 * Never throws. Missing file -> no apps. A broken file -> no apps AND a
 * reason, which the daemon reports at startup instead of a button that fails.
 */

import { readFileSync } from 'node:fs';

import { validCloudUrl, type SignInApp } from './cloud.ts';

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function loadSignInApps(file: string): { apps: SignInApp[]; problem: string | null } {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return { apps: [], problem: null };
    return { apps: [], problem: `cannot read ${file}: ${(e as Error).message}` };
  }
  let v: unknown;
  try {
    v = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    return { apps: [], problem: `${file} is not valid JSON` };
  }
  const list = (v as { apps?: unknown } | null)?.apps;
  if (!Array.isArray(list)) return { apps: [], problem: `${file}: "apps" must be a list` };
  const apps: SignInApp[] = [];
  for (const [i, a] of list.entries()) {
    const o = (a ?? {}) as Record<string, unknown>;
    const id = typeof o['id'] === 'string' ? o['id'] : '';
    const label = typeof o['label'] === 'string' && o['label'].trim() !== '' ? o['label'].trim() : id;
    const url = typeof o['url'] === 'string' ? validCloudUrl(o['url']) : null;
    const key = typeof o['key'] === 'string' ? o['key'].trim() : '';
    const where = `${file}: apps[${i}]`;
    if (!ID.test(id)) return { apps: [], problem: `${where}: id must be lowercase letters, digits and dashes` };
    if (url === null) return { apps: [], problem: `${where}: url must be https://… (or http://127.0.0.1 for a test)` };
    if (key === '') return { apps: [], problem: `${where}: key is required` };
    if (apps.some((x) => x.id === id)) return { apps: [], problem: `${where}: the id ${id} is listed twice` };
    let sendCode: SignInApp['sendCode'];
    if (o['sendCode'] !== undefined) {
      const s = (o['sendCode'] ?? {}) as Record<string, unknown>;
      const path = typeof s['path'] === 'string' ? s['path'] : '';
      // Only a function or Auth path on THAT project: never a full URL, which
      // would send the person's email to wherever the file pointed.
      if (!/^\/(functions|auth)\/v1\/[A-Za-z0-9_/-]+$/.test(path)) return { apps: [], problem: `${where}: sendCode.path must be /functions/v1/<name> or /auth/v1/<name>` };
      const body = s['body'] ?? {};
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return { apps: [], problem: `${where}: sendCode.body must be an object` };
      sendCode = { path, body: body as Record<string, unknown> };
    }
    let registerKey: SignInApp['registerKey'];
    if (o['registerKey'] !== undefined) {
      const k = (o['registerKey'] ?? {}) as Record<string, unknown>;
      const path = typeof k['path'] === 'string' ? k['path'] : '';
      // One table of THAT project's REST API, written as the signed-in person: the app's own row rules decide.
      if (!/^\/rest\/v1\/[a-z0-9_]+$/.test(path)) return { apps: [], problem: `${where}: registerKey.path must be /rest/v1/<table>` };
      const body = k['body'] ?? {};
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return { apps: [], problem: `${where}: registerKey.body must be an object` };
      registerKey = { path, body: body as Record<string, unknown> };
    }
    apps.push({ id, label, url, key, ...(sendCode === undefined ? {} : { sendCode }), ...(registerKey === undefined ? {} : { registerKey }) });
  }
  return { apps, problem: null };
}
