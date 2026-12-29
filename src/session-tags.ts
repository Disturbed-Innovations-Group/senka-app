import type { Record_ } from './state.ts';

// Labels are English, like the rest of the panel; the patterns read both languages, and the old Serbian
// labels already stored in session logs. Dopunio is a product's name.
// Only these labels reach the shared rail. Never copy arbitrary words from a private brief.
const topics: Record<string, string> = {
  senka: 'senk[aeiuo]?|senkin.*',
  dopunio: 'dopunio|dopuni[oj]a',
  copilot: 'copilot.*',
  sessions: 'sesij.*|sessions?|razgovor.*',
  search: 'pretrag.*|pretraz.*|search|pronadji|nadji',
  tags: 'tag|tags|tagov.*|oznak.*',
  voice: 'glas|glasov.*|glasu|glasa|voice|govor.*|diktat.*|budjen.*',
  microphone: 'mikrofon.*|microphone|mute|mic',
  sound: 'zvuk.*|audio|slusalic.*|zvucnik.*',
  memory: 'memorij.*|pamcenj.*|memory|zaborav.*|obsidian',
  video: 'video.*|videi|snimak|klip.*|seedance|kling|veo',
  images: 'slik.*|slicic.*|fotograf.*|image.*|flux',
  animation: 'animacij.*|animation.*|pokret|pokreti|pokreta',
  design: 'dizajn.*|design|layout|izgled.*|stil.*',
  display: 'prikaz.*|panel.*|ekran.*|interfejs.*|zaglavl.*|ui',
  phone: 'telefon.*|mobiln.*|android|iphone',
  access: 'pristup.*|dozvol.*|odobrenj.*|prijav.*|login|nalog.*',
  security: 'bezbed.*|sigurnost.*|security|zabran.*',
  release: 'objav.*|deploy.*|produkcij.*|ship',
  git: 'git|github|gran[aeui]|merge.*|commit.*|worktree.*',
  tests: 'test.*|prover.*|proof',
  fixes: 'poprav.*|isprav.*|gresk.*|zastoj.*|kvar.*|bug|fix',
  automation: 'automat.*|zakaz.*|playbook.*|plejbuk.*',
  tasks: 'zadat.*|zadac.*|obavez.*|todo|to-do',
  planning: 'plan|planov.*|planir.*|predlog.*',
  models: 'model.*|opus|claude|gpt.*|chatgpt|gemini|kimi|deepseek',
  integration: 'integracij.*|mcp|api|poveziv.*',
  credits: 'kredit.*|naplat.*|placanj.*|saldo|cen[aeu]|refund.*',
  files: 'fajl.*|datotek.*|folder.*|upload.*|download.*',
  language: 'jezik.*|prevod.*|arapsk.*|englesk.*|srpsk.*',
  messages: 'poruk.*|chat|odgovor.*|poruc.*',
  instructions: 'instrukcij.*|uputstv.*|pravil.*|prompt.*',
  background: 'pozadin.*|background',
  versions: 'verzij.*|azurir.*|update.*',
  network: 'mrez.*|server.*|cloud|internet.*|konekcij.*',
  speed: 'brzin.*|ubrz.*|spor[aoie]|kasnj.*|trajanj.*|performans.*',
  documents: 'dokument.*|pdf|izvestaj.*|docx',
  data: 'podat.*|podac.*|baza|baze|sql|supabase',
  website: 'sajt.*|web|stranic.*|netlify',
  costs: 'tros.*|token.*|budzet.*',
  history: 'istorij.*|history|arhiv.*',
  notifications: 'obavestenj.*|notifikacij.*|alarm.*',
  team: 'saradnj.*|tim|tima|kolega|koleg.*|deljenj.*|share',
  agents: 'agent.*|radnik.*|worker.*|delegir.*',
  commands: 'komand.*|terminal.*|shell|powershell',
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
