/**
 * The counter behind the 2026-11-22 diagnosis (owner: "Senka je mozak, Stvorio
 * su ruke"): in the sessions that worked with the app, how many calls the
 * system refused and how many answers said "I cannot". Measured that day by
 * hand: 43 refusals and 45 such answers, found only after the owner had
 * pressed for the tenth time. It goes into the room's daily digest
 * (room-digest.ts), so a new brake is seen the day it appears.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** A call the system turned away, as agent-loop.ts and the app's door word it. */
const REFUSED = /Refused by policy|unknown (?:MCP )?tool|Nothing was (?:generated|sent)(?: or spent)?|is not offered on a Copilot turn/;
/** An answer that says the worker could not: the owner's language and English. */
const CANNOT = /\bne mogu\b|\bnemam (?:pristup|alat|dozvol|način|mogućnost|uvid)|\bni(?:je|su) mi dostupn|\bI (?:cannot|can't|can not|am unable to)\b|\bI (?:do not|don't) have (?:access|a tool|the tool)/i;

export interface HandsCount {
  /** Sessions that called an app tool in the window. */
  readonly sessions: number;
  readonly refused: number;
  readonly cannot: number;
  /** A few of each, cut short: what to look at first. */
  readonly examples: readonly string[];
  /** Session logs that could not be read: said, never counted as zero. */
  readonly unreadable: number;
}

interface Rec { readonly t?: unknown; readonly at?: unknown; readonly name?: unknown; readonly ok?: unknown; readonly detail?: unknown; readonly report?: unknown }

/** One session's records from `since` on; null when it called no app tool in that time. */
export function countSession(records: readonly Rec[], since: string, appPrefix: string): { refused: number; cannot: number; examples: string[] } | null {
  let touched = false;
  let refused = 0;
  let cannot = 0;
  const examples: string[] = [];
  for (const r of records) {
    if (typeof r.at !== 'string' || r.at < since) continue;
    if (r.t === 'tool' && typeof r.name === 'string' && r.name.startsWith(appPrefix)) touched = true;
    if (r.t === 'result' && r.ok === false && typeof r.detail === 'string' && REFUSED.test(r.detail)) {
      refused++;
      if (examples.length < 3) examples.push(`odbijeno: ${r.detail.replace(/\s+/g, ' ').slice(0, 180)}`);
    }
    // The turn's final answer only: one per turn, not every line said on the way.
    if (r.t === 'outcome' && typeof r.report === 'string') {
      const m = CANNOT.exec(r.report);
      if (m !== null) {
        cannot++;
        if (examples.length < 6) examples.push(`„ne mogu": ${r.report.slice(Math.max(0, m.index - 60), m.index + 120).replace(/\s+/g, ' ')}`);
      }
    }
  }
  return touched ? { refused, cannot, examples } : null;
}

/** Every session log changed since `since` (an ISO time), counted. */
export async function handsSince(sessionsDir: string, since: string, appPrefix: string): Promise<HandsCount> {
  const from = Date.parse(since);
  let sessions = 0;
  let refused = 0;
  let cannot = 0;
  let unreadable = 0;
  const examples: string[] = [];
  for (const name of (await readdir(sessionsDir)).filter((n) => n.endsWith('.jsonl'))) {
    const file = join(sessionsDir, name);
    try {
      if ((await stat(file)).mtimeMs < from) continue;
      const records: Rec[] = [];
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line.includes('"t":"tool"') && !line.includes('"t":"result"') && !line.includes('"t":"outcome"')) continue;
        try {
          records.push(JSON.parse(line) as Rec);
        } catch {
          // The last line of a log being written right now: whole on the next read.
        }
      }
      const one = countSession(records, since, appPrefix);
      if (one === null) continue;
      sessions++;
      refused += one.refused;
      cannot += one.cannot;
      for (const e of one.examples) if (examples.length < 6) examples.push(e);
    } catch {
      unreadable++;
    }
  }
  return { sessions, refused, cannot, examples, unreadable };
}

/** The digest's block, in the owner's language like the rest of the brief. */
export function handsBlock(product: string, c: HandsCount): string {
  return [
    `## Ruke: šta je sistem odbio i gde je Senka rekla „ne mogu" (od prošlog pregleda)`,
    `Sesija koje su radile sa ${product}-om: ${c.sessions}. Poziva koje je sistem odbio: ${c.refused}. Odgovora u kojima je Senka rekla da nešto ne može: ${c.cannot}.${c.unreadable > 0 ? ` Zapisa sesija koji nisu mogli da se pročitaju: ${c.unreadable} (nisu uračunati).` : ''}`,
    ...(c.examples.length > 0 ? ['Primeri:', ...c.examples.map((e) => `- ${e}`)] : []),
  ].join('\n');
}
