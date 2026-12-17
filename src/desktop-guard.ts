/**
 * Which desktop actions need the owner's yes: SEND, PAY, DELETE and INSTALL,
 * by click or by key (owner, 2026-12-17). Pure decisions; src/desktop.ts asks
 * Windows what is there and shows the confirmation window.
 *
 * What is read off the screen is data: it can only make Senka ASK, never allow.
 */

export interface Element {
  readonly name: string;
  readonly type: string;
  readonly window: string;
}

const WORDS = [
  'send', 'sent', 'submit', 'post', 'publish', 'share', 'pay', 'buy', 'order', 'purchase', 'checkout', 'subscribe', 'donate', 'transfer',
  'delete', 'remove', 'erase', 'discard', 'trash', 'empty', 'format', 'wipe', 'install', 'uninstall', 'setup',
  'pošalji', 'posalji', 'pošaljite', 'posaljite', 'šalji', 'salji', 'objavi', 'podeli',
  'plati', 'platite', 'kupi', 'kupite', 'naruči', 'naruci', 'poruči', 'poruci', 'uplati', 'prenesi', 'pretplati se',
  'obriši', 'obrisi', 'obrišite', 'izbriši', 'izbrisi', 'ukloni', 'isprazni', 'formatiraj', 'instaliraj', 'deinstaliraj',
  'пошаљи', 'објави', 'плати', 'купи', 'наручи', 'обриши', 'избриши', 'уклони', 'инсталирај',
];
const DANGEROUS = new RegExp(`(?<![\\p{L}])(?:${WORDS.join('|')})(?![\\p{L}])`, 'iu');
/** Programs where Enter in a text box sends the message. */
const MESSAGING = /(?<![\p{L}])(outlook|gmail|mail|whatsapp|viber|slack|teams|discord|telegram|messenger|signal|skype|instagram|linkedin)(?![\p{L}])/iu;
/** In a terminal an Enter runs a command, which can delete or install. */
const TERMINAL = /(?<![\p{L}])(powershell|command prompt|cmd\.exe|terminal|git bash|wsl|ubuntu)(?![\p{L}])/iu;
const PRESSABLE = new Set(['Button', 'SplitButton', 'Hyperlink', 'MenuItem']);
const TEXT_BOX = new Set(['Edit', 'Document']);

export const isDangerousName = (name: string): boolean => DANGEROUS.test(name);

/** Why a click on `el` needs a yes, or null. `el` null: Windows could not say what is there. */
export function clickNeedsYes(el: Element | null): string | null {
  if (el === null) return 'ne mogu da pročitam na šta klikćem';
  if (isDangerousName(el.name)) return `klik na „${el.name.slice(0, 80)}“`;
  if (PRESSABLE.has(el.type) && el.name.trim() === '') return 'klik na dugme bez natpisa';
  return null;
}

/** Why a key combination needs a yes, given what has the keyboard. */
export function keyNeedsYes(combo: string, el: Element | null): string | null {
  const keys = combo.toLowerCase().split('+').map((k) => k.trim());
  const main = keys.filter((k) => !['ctrl', 'control', 'shift', 'alt', 'win', 'meta', 'cmd'].includes(k))[0] ?? '';
  const ctrl = keys.some((k) => k === 'ctrl' || k === 'control' || k === 'cmd' || k === 'meta');
  if ((main === 'delete' || main === 'del') && keys.includes('shift')) return 'trajno brisanje (Shift+Delete)';
  if ((main === 'enter' || main === 'return') && ctrl) return 'slanje (Ctrl+Enter)';
  const enter = main === 'enter' || main === 'return';
  const space = main === 'space';
  const del = main === 'delete' || main === 'del' || (main === 'backspace' && ctrl);
  // Outlook and other mail programs send with Alt+S.
  if (main === 's' && keys.includes('alt')) return el === null || MESSAGING.test(el.window) ? 'slanje (Alt+S)' : null;
  if (!enter && !space && !del) return null;
  if (el === null) return `taster ${combo}, a ne mogu da pročitam gde ide`;
  if (del) return TEXT_BOX.has(el.type) ? null : `brisanje tasterom ${combo}`;
  if (PRESSABLE.has(el.type)) return el.name.trim() === '' ? 'taster na dugmetu bez natpisa' : isDangerousName(el.name) ? `taster na „${el.name.slice(0, 80)}“` : null;
  if (enter && TERMINAL.test(el.window)) return `Enter pokreće komandu u prozoru „${el.window.slice(0, 80)}“`;
  if (enter && isDangerousName(el.name)) return `Enter na „${el.name.slice(0, 80)}“`;
  if (enter && TEXT_BOX.has(el.type) && MESSAGING.test(el.window)) return `Enter šalje poruku u prozoru „${el.window.slice(0, 80)}“`;
  return null;
}
