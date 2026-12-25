import type { Record_ } from './state.ts';

// Only these labels reach the shared rail. Never copy arbitrary words from a private brief.
const topics: Record<string, string> = {
  senka: 'senk[aeiuo]?|senkin.*',
  dopunio: 'dopunio|dopuni[oj]a',
  copilot: 'copilot.*',
  sesije: 'sesij.*|sessions?|razgovor.*',
  pretraga: 'pretrag.*|pretraz.*|search|pronadji|nadji',
  tagovi: 'tag|tags|tagov.*|oznak.*',
  glas: 'glas|glasov.*|glasu|glasa|voice|govor.*|diktat.*|budjen.*',
  mikrofon: 'mikrofon.*|microphone|mute|mic',
  zvuk: 'zvuk.*|audio|slusalic.*|zvucnik.*',
  memorija: 'memorij.*|pamcenj.*|memory|zaborav.*|obsidian',
  video: 'video.*|videi|snimak|klip.*|seedance|kling|veo',
  slike: 'slik.*|slicic.*|fotograf.*|image.*|flux',
  animacija: 'animacij.*|animation.*|pokret|pokreti|pokreta',
  dizajn: 'dizajn.*|design|layout|izgled.*|stil.*',
  prikaz: 'prikaz.*|panel.*|ekran.*|interfejs.*|zaglavl.*|ui',
  telefon: 'telefon.*|mobiln.*|android|iphone',
  pristup: 'pristup.*|dozvol.*|odobrenj.*|prijav.*|login|nalog.*',
  bezbednost: 'bezbed.*|sigurnost.*|security|zabran.*',
  objava: 'objav.*|deploy.*|produkcij.*|ship',
  git: 'git|github|gran[aeui]|merge.*|commit.*|worktree.*',
  testovi: 'test.*|prover.*|proof',
  popravka: 'poprav.*|isprav.*|gresk.*|zastoj.*|kvar.*|bug|fix',
  automatizacija: 'automat.*|zakaz.*|playbook.*|plejbuk.*',
  zadaci: 'zadat.*|zadac.*|obavez.*|todo|to-do',
  planiranje: 'plan|planov.*|planir.*|predlog.*',
  modeli: 'model.*|opus|claude|gpt.*|chatgpt|gemini|kimi|deepseek',
  integracija: 'integracij.*|mcp|api|poveziv.*',
  krediti: 'kredit.*|naplat.*|placanj.*|saldo|cen[aeu]|refund.*',
  fajlovi: 'fajl.*|datotek.*|folder.*|upload.*|download.*',
  jezik: 'jezik.*|prevod.*|arapsk.*|englesk.*|srpsk.*',
  poruke: 'poruk.*|chat|odgovor.*|poruc.*',
  uputstva: 'instrukcij.*|uputstv.*|pravil.*|prompt.*',
  pozadina: 'pozadin.*|background',
  verzije: 'verzij.*|azurir.*|update.*',
  mreza: 'mrez.*|server.*|cloud|internet.*|konekcij.*',
  brzina: 'brzin.*|ubrz.*|spor[aoie]|kasnj.*|trajanj.*|performans.*',
  dokumenti: 'dokument.*|pdf|izvestaj.*|docx',
  podaci: 'podat.*|podac.*|baza|baze|sql|supabase',
  sajt: 'sajt.*|web|stranic.*|netlify',
  troskovi: 'tros.*|token.*|budzet.*',
  istorija: 'istorij.*|history|arhiv.*',
  obavestenja: 'obavestenj.*|notifikacij.*|alarm.*',
  saradnja: 'tim|tima|kolega|koleg.*|deljenj.*|share',
  agenti: 'agent.*|radnik.*|worker.*|delegir.*',
  komande: 'komand.*|terminal.*|shell|powershell',
};
export const vocabulary = Object.keys(topics).join(', ');
const labels = Object.entries(topics).map(([tag, pattern]) => ({
  tag, matches: new RegExp('^(?:' + pattern + ')$'),
}));

function words(text: string): string[] {
  return text.toLowerCase().replaceAll('đ', 'dj').normalize('NFD').replace(/\p{M}/gu, '').match(/[a-z0-9-]+/g) ?? [];
}

export function modelTags(text: string): string[] {
  const tags = new Set<string>();
  for (const raw of text.split(',')) {
    const value = raw.trim().replace(/^#/, '');
    if (!/^[\p{L}-]{2,32}$/u.test(value)) continue;
    const word = words(value);
    if (word.length !== 1) continue;
    const label = labels.find((l) => l.tag === word[0] || l.matches.test(word[0]!));
    if (label) tags.add(label.tag);
  }
  return [...tags].slice(0, 6);
}

const cache = new WeakMap<object, { title: string; task: string | undefined; stored: unknown; tags: string[] }>();

// Old and manually named sessions use the same vocabulary locally. No writes during a status poll.
export function sessionTags(records: readonly Record_[], title: string, task?: string): string[] {
  const first = records.find((r) => r.t === 'user');
  const name = title === 'session' || title === 'untitled' ? '' : title;
  if (!first && !name) return [];
  const stored = records.find((r) => r.t === 'rename' && r.autoTags !== undefined);
  const request = first?.shown ?? first?.text;
  const next = typeof request === 'string' && request.length < 100
    ? records.find((r) => r !== first && r.t === 'user') : undefined;
  const anchor = next ?? first;
  const hit = anchor && cache.get(anchor);
  if (hit && hit.title === title && hit.task === task && hit.stored === stored) return hit.tags;
  const proposed = stored?.t === 'rename' && Array.isArray(stored.autoTags)
    ? modelTags(stored.autoTags.filter((t) => typeof t === 'string').slice(0, 6).join(',')) : [];
  const tags = new Set(proposed);
  if (tags.size < 3) {
    // A short opening ("nastavi") often needs the next visible question to make sense.
    const more = next?.t === 'user' ? next.shown ?? next.text : '';
    const parts = [name, task, typeof request === 'string' ? request.slice(0, 320) : '', typeof more === 'string' ? more.slice(0, 200) : ''];
    const tokens = words(parts.join(' ')).slice(0, 100);
    for (const word of tokens) {
      const label = labels.find((l) => l.tag === word || l.matches.test(word));
      if (label) tags.add(label.tag);
      if (tags.size === 6) break;
    }
  }
  const result = [...tags];
  if (anchor) cache.set(anchor, { title, task, stored, tags: result });
  return result;
}
