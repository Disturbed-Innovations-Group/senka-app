/**
 * What a session looks like when it leaves this machine for a teammate's.
 *
 * A shared session goes into Senka Cloud (session_shares) and is read by one
 * other person. Everything on its way out passes through here, once, as a pure
 * function over the records the session already shows (after applyRewinds):
 *
 *   1. Only the CONVERSATION travels (SHAREABLE, the same allow-list the
 *      recipient's import applies). The session head (title, work folder,
 *      scope), renames, moves, baselines, approvals, mode switches, background
 *      jobs and fan-out workers stay home: a title is often the client's name,
 *      a folder names the person's disk, and anything the recipient would drop
 *      anyway has no reason to sit in the cloud for seven days.
 *      Fields that point at things on this machine (pasted image ids, a held
 *      diff, a person id) are stripped from the records that do travel.
 *   2. Every text field is capped: tool calls and results at 2 KB, the
 *      person's and the model's own words at 32 KB, everything else at 2 KB.
 *      A share is for reading what happened; a 50 KB file dump is what leaks
 *      the most while explaining the least. Each cut says how much it removed.
 *   3. Secrets: .env-style `NAME=value` lines whose name says key/token/secret/
 *      password/credential, credentials inside URLs, `Bearer` tokens, then the
 *      same `redact` every log line goes through at write time (known literal
 *      values + key shapes), then a stricter pass for vendor shapes `redact`
 *      does not know, and finally any string stored under an object key that
 *      names a credential. Deliberately blunt: a false positive costs a word,
 *      a miss costs a key handed to someone else.
 *   4. Absolute paths collapse to their last segment -- drive paths (spaces in
 *      folder names included), UNC shares, `~/...` and POSIX paths. `C:\Users\
 *      Ana Smith\client-x\src\app.ts` becomes `app.ts`. When it is unclear
 *      where a path ends, more is collapsed, never less: an eaten word is
 *      cheaper than a leaked folder name.
 *
 * Size is NOT handled here. Over the cap is the caller's 413, said out loud;
 * trimming silently until it fits would hand over a session with a hole in it
 * that nobody was told about.
 */

import { redact } from './providers.ts';
import type { Record_ } from './state.ts';

/** Per tool call / result, and the default for any other text field. Bytes of UTF-8. */
export const SHARE_TOOL_BYTES = 2048;
/** The person's message and the model's answer: the conversation itself, so a larger cap. */
export const SHARE_TEXT_BYTES = 32_768;

export interface ShareRedaction {
  readonly records: Record_[];
  /** Secrets replaced, across every pass. Paths and cuts are not counted: they are not secrets. */
  readonly redactedCount: number;
  /** UTF-8 size of `JSON.stringify(records)` -- what the caller compares against the cap. */
  readonly bytes: number;
}

/**
 * The records a share carries, on BOTH sides: the sender sends only these and
 * the recipient's import keeps only these. One list, so the two can never
 * drift into "uploaded but thrown away" -- or worse, "accepted but never
 * reviewed". Anything that grants (approval), moves (moved), switches (mode,
 * desktop) or describes this machine (session, baseline, bg, worker...) is out.
 */
export const SHAREABLE: ReadonlySet<string> = new Set(['user', 'assistant', 'tool', 'result', 'outcome', 'route', 'provider', 'supervisor', 'plan']);

/**
 * One record as it may cross between machines, or null to leave it out.
 * Strips the fields that name things on the machine it came from.
 */
export function shareableRecord(r: unknown): Record_ | null {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return null;
  const o = r as Record<string, unknown>;
  if (typeof o['t'] !== 'string' || !SHAREABLE.has(o['t']) || typeof o['at'] !== 'string') return null;
  // turnContext: the owner's local rules in full -- never sent to the team's cloud.
  const { images: _i, by: _b, proposalId: _p, proposalPath: _pp, turnContext: _tc, ...rest } = o;
  return rest as unknown as Record_;
}

const R = '[redacted]';

/**
 * `NAME=value` / `NAME: value` lines (a .env dump, a `cat .env`, a config
 * printout) whose name says it holds a credential. The name stays so the
 * reader knows WHAT was there; the value goes.
 */
//
// The NAME is matched as one plain token and judged in the callback (CRED_NAME),
// never by a pattern with an alternation between two stars: no part of these
// regexes can backtrack over the same characters two ways (ReDoS-safe, tested
// on a 200 KB name).
const CRED_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL/i;
/** A whole line: `NAME=value` / `NAME: value` / `"name": value`, value to end of line. */
const ENV_LINE = /^(\s*(?:export\s+)?["']?)([A-Za-z0-9_.-]+)(["']?\s*[=:]\s*)(.+)$/gm;
/**
 * The same assignment INSIDE a line: `cd x && export STRIPE_KEY=zzz`,
 * `FOO=1 API_TOKEN=abc npm run x`. After a start, whitespace, `;`, `&`, `|`
 * or `(`; `=` only (a colon mid-line is prose far more often than config).
 */
const ENV_INLINE = /(^|[\s;&|(])((?:export\s+)?)([A-Za-z0-9_.-]+)=("[^"\n]*"|'[^'\n]*'|[^\s;&|"']+)/gm;
/** Long CLI flags whose name says credential: `--api-key zzz`, `--token=zzz`. Short flags (`-p 8080`) are left alone. */
const FLAG_NAME = /api[-_]?key|token|secret|password|passwd|pwd|credential|auth/i;
const CLI_FLAG = /(^|[\s;&|(])(--[A-Za-z][A-Za-z0-9_-]*)(=|[ \t]+)("[^"\n]*"|'[^'\n]*'|[^\s;&|"'-][^\s;&|"']*)/gm;
/** `scheme://user:password@host` -> `scheme://user:[redacted]@host`. */
const URL_CREDS = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):([^\s@/]+)@/gi;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;

/**
 * Shapes `redact` does not catch. `sk-` is repeated with a lower length floor:
 * `redact` wants 16+ characters, and a truncated or short-form key still
 * identifies the account it came from.
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
  // A JWT: Supabase service-role and anon keys, session tokens.
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{10,}/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

/** An object key that says its value is a credential: the whole value goes, whatever it looks like. */
const SECRET_KEY = /key|token|secret|password|passwd|auth|credential/i;

// Path segments may contain spaces when another separator FOLLOWS them
// (`Ana Smith\`), but never END in a space: "notes.md and /home/..." is two
// paths with prose between, not one folder called "notes.md and ". The last
// segment stops at whitespace. Colons, quotes and the characters Windows
// forbids end a segment.
const SEG = String.raw`(?:[^\\/\r\n"'<>|*?:\`]*[^\\/\s"'<>|*?:\`])?`;
const LAST = String.raw`[^\\/\s"'<>|*?:\`]*`;
const WIN_PATH = new RegExp(String.raw`\b[A-Za-z]:[\\/](?:${SEG}[\\/])*${LAST}`, 'g');
const UNC_PATH = new RegExp(String.raw`(?<![\w\\])\\\\[^\\\s"'<>|*?:]+\\(?:${SEG}\\)*${LAST}`, 'g');
const HOME_PATH = new RegExp(String.raw`(?<![\w.:/~])~[\\/](?:${SEG}[\\/])*${LAST}`, 'g');
// POSIX: a slash NOT preceded by a word character, a dot, a colon or another
// slash (so `and/or`, `example.com/a/b` and `https://` stay), and at least
// two segments (so a lone `/tmp` in prose stays).
const POSIX_PATH = new RegExp(String.raw`(?<![\w.:/~\\])\/(?:(?:[^/\r\n"'<>\`:]*[^/\s"'<>\`:])\/)+[^/\s"'<>\`:]*`, 'g');

function basename(p: string): string {
  const parts = p.split(/[\\/]+/).filter((s) => s !== '');
  const last = parts[parts.length - 1] ?? '';
  // A bare drive (`C:\`) has no last segment worth keeping.
  return /^[A-Za-z]:$/.test(last) ? '' : last;
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

const already = (v: string): boolean => /^\s*["']?(?:\[redacted\]|REDACTED)["']?\s*$/.test(v);

function cleanString(s: string, tally: { n: number }): string {
  return secretsOut(s, tally).replace(UNC_PATH, basename).replace(WIN_PATH, basename).replace(HOME_PATH, basename).replace(POSIX_PATH, basename);
}

/** Credentials and secret shapes out, paths KEPT: for the owner's own turn page, where the source path is the point. */
export function redactSecretsOnly(s: string): { readonly text: string; readonly redactedCount: number } {
  const tally = { n: 0 };
  const text = secretsOut(s, tally);
  return { text, redactedCount: tally.n };
}

function secretsOut(s: string, tally: { n: number }): string {
  // Credential-NAMED values first: they carry no shape for the patterns below.
  let out = s.replace(ENV_LINE, (whole, lead: string, name: string, sep: string, value: string) => {
    if (!CRED_NAME.test(name) || already(value)) return whole;
    tally.n++;
    return `${lead}${name}${sep}${R}`;
  });
  out = out.replace(ENV_INLINE, (whole, pre: string, exp: string, name: string, value: string) => {
    if (!CRED_NAME.test(name) || already(value)) return whole;
    tally.n++;
    return `${pre}${exp}${name}=${R}`;
  });
  out = out.replace(CLI_FLAG, (whole, pre: string, flag: string, sep: string, value: string) => {
    if (!FLAG_NAME.test(flag) || already(value)) return whole;
    tally.n++;
    return `${pre}${flag}${sep}${R}`;
  });
  out = out.replace(URL_CREDS, (_w, head: string) => {
    tally.n++;
    return `${head}:${R}@`;
  });
  out = out.replace(BEARER, (_w, word: string) => {
    tally.n++;
    return `${word} ${R}`;
  });
  // `redact` writes REDACTED; count only the ones it added.
  const before = count(out, 'REDACTED');
  out = redact(out);
  tally.n += count(out, 'REDACTED') - before;
  for (const re of SECRET_SHAPES) {
    out = out.replace(re, () => {
      tally.n++;
      return R;
    });
  }
  return out;
}

/**
 * Any value, cleaned the way a shared session is: credentials, tokens, secret
 * shapes and local paths out. For other things that leave this machine for
 * the team's cloud -- the Stvorio room's observations (room-observer.ts).
 */
export function redactValue<T>(v: T): T {
  return cleanDeep(v, { n: 0 }) as T;
}

/** Every string inside a value, cleaned; a string under a credential-named key is replaced whole. */
function cleanDeep(v: unknown, tally: { n: number }, key?: string): unknown {
  if (typeof v === 'string') {
    if (key !== undefined && SECRET_KEY.test(key) && v !== '' && !already(v)) {
      tally.n++;
      return R;
    }
    return cleanString(v, tally);
  }
  if (Array.isArray(v)) return v.map((x) => cleanDeep(x, tally));
  if (v !== null && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = cleanDeep(x, tally, k);
    return o;
  }
  return v;
}

/** Cut to `max` UTF-8 bytes without splitting a character, and say how much went. */
export function cutBytes(s: string, max = SHARE_TOOL_BYTES): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) return s;
  // A cut through a multi-byte character decodes to U+FFFD; drop it rather
  // than ship a replacement character the source never had.
  const head = buf.subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '');
  const omitted = buf.length - Buffer.byteLength(head, 'utf8');
  return `${head}…[${omitted} bytes omitted]`;
}

/** Every string field of a record capped: the conversation's own text at 32 KB, everything else at 2 KB. */
function capDeep(v: unknown, max: number): unknown {
  if (typeof v === 'string') return cutBytes(v, max);
  if (Array.isArray(v)) return v.map((x) => capDeep(x, max));
  if (v !== null && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = capDeep(x, max);
    return o;
  }
  return v;
}

// ---------------------------------------------------------------- public link

/*
 * A public link is read by ANYONE who has it, so it carries less than a share
 * to a teammate (owner, 2026-12-04): what the person wrote, what the model
 * answered and its plan. An allow-list built from scratch -- every record that
 * leaves is a new object holding only the fields named here.
 *
 * The model's answer is read from the turn's `done` outcome, not from the
 * streamed `assistant` records: those are the narration between tool calls,
 * and a `done` answer is stored nowhere else.
 */

/** Turns the daemon starts by itself: their instruction is not the person's message. */
const SYSTEM_AUTHORS: ReadonlySet<string> = new Set(['supervisor', 'auto-commit', 'merge queue', 'model', 'subtasks']);
const SYSTEM_TEXT = /^(?:\[Senka, background watch\]|\[Merge queue returned|All \d+ subtasks of this task have finished|Senka restarted to load new code)/;
const COMMIT_TEXT = /^Commit the work on this branch\. Stage each file by name/;
/** Outcomes written by Senka itself (delivery notes, the reviewer, errors), never the model's answer. */
const SENKA_OUTCOMES: ReadonlySet<string> = new Set(['-', 'merge', 'supervisor', 'owner', 'auto-commit', 'consensus', 'fanout', 'scatter']);

// Every quantifier is bounded or runs over one character class: no backtracking blow-up.
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,24}/gu;
const QUOTED_EMAIL = /"[^"\n@]{1,64}"@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,24}/gu;
const ANY_URL = /\b[a-z][a-z0-9+.-]{1,20}:\/\/(?:\[[0-9a-f:.]{2,45}\])?[^\s<>"'`()[\]]*/gi;
const LOCAL_BARE = /(?<![\w./-])(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:\/[^\s<>"'`()[\]]*)?/gi;
/** `/p/<id>?t=…` and `/dl/…?s=…`: the address itself is the key to a page or a file. */
const SENKA_PATH = /(?<![\w./:])\/(?:p|dl)\/[^\s<>"'`()[\]]+/g;
/** `/c/<slug>/`: a public conversation link's address (pages-gateway CHAT_SLUG), with or without its host. */
const CHAT_PATH = /(?:[\w.-]{1,253})?\/c\/[a-z2-7]{26}(?![\w-])\/?/g;
const KEY_PARAM = /([?&](?:t|s|sig|signature|token|key|code|auth)=)(?!\[)[^\s&"'<>)\]]+/gi;
const MD_LINK = /(!?)\[([^[\]\n]{0,500})\]\(\s*([^()\s]{1,2000})(?:\s+"[^"\n]{0,500}")?\s*\)/g;
const PRIVATE_HOST = /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.|\[)|\.(?:local|localhost|internal|lan|ts\.net)$/i;
const GONE = '[link]';

/** A public web address without its query; anything private, local or carrying a Senka key is gone. */
function publicUrl(raw: string, tally: { n: number }): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    tally.n++;
    return GONE;
  }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.') || PRIVATE_HOST.test(u.hostname) || /^\/(?:p|dl|c)\//.test(u.pathname)) {
    tally.n++;
    return GONE;
  }
  if (u.search === '' && u.username === '' && u.password === '' && u.hash === '') return raw;
  if (u.search !== '' || u.username !== '' || u.password !== '') tally.n++;
  return `${u.origin}${u.pathname}`;
}

function publicText(s: string, tally: { n: number }): string {
  return s
    .replace(/[ \t]*<!--\s*senka:[\s\S]*?-->/g, '')
    .replace(MD_LINK, (whole, bang: string, label: string, url: string) => {
      // `handlers[name](arg)` in code is not a link.
      if (!/[./:]/.test(url)) return whole;
      if (bang !== '' || !/^https?:\/\//i.test(url)) return (tally.n++, label);
      const safe = publicUrl(url, tally);
      return safe === GONE ? label : `[${label}](${safe})`;
    })
    .replace(ANY_URL, (m) => publicUrl(m, tally))
    .replace(LOCAL_BARE, () => (tally.n++, GONE))
    .replace(SENKA_PATH, () => (tally.n++, GONE))
    .replace(CHAT_PATH, () => (tally.n++, GONE))
    .replace(KEY_PARAM, (_m, head: string) => (tally.n++, `${head}${R}`))
    .replace(QUOTED_EMAIL, () => (tally.n++, '[email]'))
    .replace(EMAIL, () => (tally.n++, '[email]'))
    .trim();
}

/** What the person typed. A Copilot turn's `text` is the worker's whole brief (web/app.js shownText). */
function typed(r: Extract<Record_, { t: 'user' }>): string {
  if (typeof r.shown === 'string') return r.shown;
  const stateAt = r.text.indexOf('\nCurrent generator state (JSON):\n');
  const msgAt = stateAt < 0 ? -1 : r.text.indexOf('\n\nMessage:\n', stateAt);
  return msgAt < 0 ? r.text : r.text.slice(msgAt + '\n\nMessage:\n'.length);
}

export interface PublicRedaction {
  /** Only `user`, `assistant` and `plan` records, ready to render. */
  readonly records: Record_[];
  readonly redactedCount: number;
}

/**
 * The public snapshot of a session's records (rewinds and picks already
 * applied). `untilAt` is the `at` of a user message: the snapshot ends with
 * that message's turn. Null when no such message exists -- never "so share
 * everything".
 */
export function redactForPublicLink(records: readonly Record_[], opts: { readonly untilAt?: string } = {}): PublicRedaction | null {
  const tally = { n: 0 };
  const dropped = new Set(records.flatMap((r) => (r.t === 'dropped' ? [...r.ats] : [])));
  const out: Record_[] = [];
  let steps: Extract<Record_, { t: 'plan' }> | null = null;
  let answer: Extract<Record_, { t: 'outcome' }> | null = null;
  let delivery = false;
  let found = false;
  const say = (at: string, text: string | undefined): void => {
    const clean = publicText(text ?? '', tally);
    if (clean !== '') out.push({ t: 'assistant', at, provider: '', text: clean });
  };
  const endTurn = (): void => {
    if (!delivery) {
      if (steps !== null) {
        out.push({ t: 'plan', at: steps.at, provider: '', steps: steps.steps.map((s) => ({ id: '', text: publicText(s.text, tally), state: s.state })) });
      }
      if (answer !== null) {
        say(answer.at, answer.report);
        say(answer.at, answer.plan);
      }
    }
    steps = null;
    answer = null;
  };
  for (const r of records) {
    if (r.t === 'user') {
      if (dropped.has(r.at)) continue;
      const commit = r.by === 'auto-commit' || COMMIT_TEXT.test(r.text);
      const system = commit || (r.by !== undefined && SYSTEM_AUTHORS.has(r.by)) || SYSTEM_TEXT.test(r.text);
      if (found && !system && r.midTurn !== true) break;
      if (r.midTurn !== true) {
        endTurn();
        delivery = commit || r.by === 'merge queue';
      }
      if (r.at === opts.untilAt) found = true;
      if (!system) {
        const text = publicText(typed(r), tally);
        if (text !== '') out.push({ t: 'user', at: r.at, text });
      }
    } else if (r.t === 'flush') {
      endTurn();
      delivery = false;
    } else if (r.t === 'plan') {
      steps = r;
    } else if (r.t === 'outcome' && r.status === 'done' && !SENKA_OUTCOMES.has(r.provider)) {
      answer = r;
    }
  }
  endTurn();
  if (opts.untilAt !== undefined && !found) return null;
  // The same secret, path and size passes as a share to a teammate.
  const shared = redactForShare(out);
  return { records: shared.records, redactedCount: tally.n + shared.redactedCount };
}

export function redactForShare(records: readonly Record_[]): ShareRedaction {
  const tally = { n: 0 };
  const out: Record_[] = [];
  for (const r of records) {
    const allowed = shareableRecord(r);
    if (allowed === null) continue;
    // Secrets and paths first, THEN the cut: cutting first could slice a known
    // key in half, and half a literal no longer matches the literal.
    let rec = cleanDeep(allowed, tally) as Record_;
    if (rec.t === 'tool') {
      const raw = typeof rec.input === 'string' ? rec.input : JSON.stringify(rec.input ?? null);
      // Small inputs keep their structure; only an oversized one becomes text.
      rec = Buffer.byteLength(raw, 'utf8') > SHARE_TOOL_BYTES ? { ...rec, input: cutBytes(raw) } : (capDeep(rec, SHARE_TOOL_BYTES) as Record_);
    } else if (rec.t === 'user' || rec.t === 'assistant') {
      rec = { ...(capDeep(rec, SHARE_TOOL_BYTES) as Record_), text: cutBytes(rec.text, SHARE_TEXT_BYTES) } as Record_;
    } else {
      rec = capDeep(rec, SHARE_TOOL_BYTES) as Record_;
    }
    out.push(rec);
  }
  return { records: out, redactedCount: tally.n, bytes: Buffer.byteLength(JSON.stringify(out), 'utf8') };
}
