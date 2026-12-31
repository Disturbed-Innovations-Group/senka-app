/**
 * What is spoken in voice mode is written into the session open on screen
 * (owner, 2026-12-31: "priču vezuje za sesiju i stavlja čet u sesiju"), as
 * `voice` records (state.ts): shown there, found by search, and read by a
 * worker only when it asks (history-tool.ts) -- toMessages never replays one.
 *
 * web/voice-flow.js closes each line once, web/app.js names the session that
 * was open when it closed, and the `voice` action of /api/session/:id
 * (daemon.ts) writes what this file let through.
 */

import type { Record_ } from './state.ts';

export type VoiceRecord = Extract<Record_, { t: 'voice' }>;
export type VoiceLine = Omit<VoiceRecord, 't' | 'at'>;

const MAX_TEXT = 4_000;

/** What a body may hold, cleaned; null when it is not a spoken line. */
export function voiceLineFrom(b: Readonly<Record<string, unknown>>): VoiceLine | null {
  const { talk, turn, role, text, part } = b;
  if (
    typeof talk !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(talk) ||
    (role !== 'user' && role !== 'assistant') ||
    typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0 ||
    typeof text !== 'string' || text.trim() === '' ||
    (part !== undefined && (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 2))
  ) return null;
  return {
    role,
    text: text.trim().slice(0, MAX_TEXT),
    talk,
    turn,
    ...(part !== undefined ? { part } : {}),
    ...(b['interrupted'] === true ? { interrupted: true as const } : {}),
  };
}

/** The name of one line: the talk, the turn, who spoke, and which part of that turn. A line is written once. */
export const voiceKey = (l: Pick<VoiceLine, 'talk' | 'turn' | 'role' | 'part'>): string => `${l.talk}:${l.turn}:${l.role}:${l.part ?? 1}`;
