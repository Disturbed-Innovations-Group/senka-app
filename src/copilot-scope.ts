/**
 * Where a session that works with the Stvorio Copilot may look.
 *
 * Measured 2026-11-21 (session cf5a3257): to find the request behind four
 * rejected renders, the worker ran `grep -rl` over Senka's whole state folder
 * -- every session's log, every page version -- on its own initiative; it ran
 * 10 minutes and was killed. Owner: such work looks in its own session, its
 * canvas and its folder's Copilot session, and anywhere else only where he
 * says. For Stvorio turns, policy.ts `readFence` refuses reads outside the work
 * and session download folders except where the
 * owner named a place in a message (`namedFolders`), and `copilot_log` reads
 * the folder's Copilot session -- the one way to it, so nobody greps for it.
 */

import { bashToNative } from './path-key.ts';
import type { ToolDefinition } from './tools.ts';

/**
 * Absolute paths written in the owner's own words: `C:\x\y`, `C:/x`, `~/x`,
 * `/c/x`. Punctuation that ends a sentence is not part of the path.
 * shortcut: a folder named in words only ("the Stvorio repo") is not seen; the worker asks.
 */
export function namedFolders(texts: readonly string[], home: string): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(/(["'`])((?:[A-Za-z]:[\\/]|~[\\/]|\/(?!\/))[^"'`\r\n]+)\1|(?<![\p{L}\p{N}:/\\])(?:[A-Za-z]:[\\/]|~[\\/]|\/(?!\/))[^\s"'`<>|*?,;„“”()]*/gu)) {
      const p = m[2] ?? m[0].replace(/[.:!\]]+$/, '');
      if (p.length > 3) out.add(bashToNative(p, { home }));
    }
  }
  return [...out];
}

export function mediaLinks(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>\])]+/g)].map((m) => m[0].replace(/[.,;]+$/, ''));
}

/** Before the first binding, generation requests already have the same search scope. */
export function copilotRequest(text: string, product: string | undefined): boolean {
  const stem = product?.replace(/[aeiou]$/i, '') ?? '';
  const names = product && stem !== '' ? [product, `${stem}u`, `${stem}ju`, `${stem}ja`, `${stem}jem`] : [];
  const generation = /\b(?:generi[šs]i|napravi|renderuj|generate|render|create)\b/i.test(text);
  return /\brun_in_copilot\b/i.test(text) ||
    (generation && names.some((name) => ownerNamedLookup([text], name))) ||
    /\b(?:pogledaj|pretraži|inspect|search)\b[^.!?\r\n]*\b(?:kanvas\w*|canvas|copilot sesij\w*)\b/i.test(text);
}

/**
 * Whether the text names the product, with whatever case ending the owner's language puts on it
 * ("Stvoriju", "Stvoriom"). Case-sensitive: "stvoriti" is a verb, the product is a name.
 */
export function namesProduct(text: string, product: string | undefined): boolean {
  const stem = product?.replace(/[aeiou]$/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') ?? '';
  return stem.length > 2 && new RegExp(`(?<![\\p{L}\\p{N}_-])${stem}\\p{L}{0,4}(?![\\p{L}\\p{N}_])`, 'u').test(text);
}

export function ownerNamedLookup(texts: readonly string[], target: string): boolean {
  const literal = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(?<![\\p{L}\\p{N}_-])${literal}(?![\\p{L}\\p{N}_-])`, 'iu');
  return texts.some((text) => named.test(text));
}

/** Lookups outside the canvas must carry a location named by the owner. */
export function copilotLookupTargets(tool: string, input: Readonly<Record<string, unknown>>): unknown[] | null {
  switch (tool) {
    case 'list_projects': return ['izlistaj projekte', 'prikaži projekte', 'list projects'];
    case 'list_assets': return [input['folder'], 'pretraži biblioteku', 'pogledaj u biblioteci', 'search the library'];
    case 'list_elements': return [input['search'], 'pretraži elemente', 'search elements'];
    case 'list_copilot_sessions': return [input['search'], 'izlistaj copilot sesije', 'list copilot sessions'];
    case 'get_copilot_session': return [input['session_id']];
    case 'get_asset': return [input['asset_id']];
    case 'get_element': return [input['element_id']];
    case 'check_job': return [input['job_id']];
    case 'list_moodboards': return [input['search'], 'izlistaj moodboard', 'list moodboards'];
    case 'get_moodboard': return [input['moodboard_id'] ?? input['name']];
    case 'view_moodboard_item': return [input['item_id']];
    case 'list_review_projects': return ['izlistaj gledao projekte', 'list review projects'];
    case 'get_review_comments': return [input['asset_id']];
    case 'list_senka_reports': return ['izlistaj senka izveštaje', 'list senka reports'];
    case 'get_senka_report': return [input['report_id'] ?? input['session_key']];
    default: return null;
  }
}

/** The Senka session of a Copilot thread, from copilot-bridge-sessions.json; null when it is not known. */
export function copilotRoomOf(map: Readonly<Record<string, unknown>>, threadId: string): string | null {
  const v = map[threadId] ?? map[`thread:${threadId}`];
  return typeof v === 'string' && v !== '' ? v : null;
}

export const COPILOT_LOG_TOOL: ToolDefinition = {
  name: 'copilot_log',
  description:
    "Read the log of THIS session's Copilot session -- the folder's room this session sent its run_in_copilot work to: " +
    'what the room was asked, which tools it called (generate_image, the references it passed) and what it answered. ' +
    'Same input as history: `from`/`to` record numbers, or `pattern` (regular expression, case-insensitive). Read-only; only this folder\'s Copilot session.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      from: { type: 'number' },
      to: { type: 'number' },
    },
  },
};

/**
 * A folder id copied with a slip -- a block left out, a few characters wrong -- of the folder this
 * session already works in. Measured 2026-12-18 (e151bb41 #619): one dropped block was refused as
 * somebody else's folder and stopped the work. Two real ids differ in far more places.
 */
export function slipOf(given: string, bound: string): boolean {
  const a = given.toLowerCase().replace(/[^0-9a-z]/g, '');
  const b = bound.toLowerCase().replace(/[^0-9a-z]/g, '');
  if (a === b || b.length !== 32 || Math.abs(a.length - b.length) > 4) return false;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]! <= 4;
}
