/**
 * The one shape of every card that stops a turn and waits for the owner.
 *
 * Measured 2026-10-14 on the owner's screen: "Stopped for approval: recursive
 * delete: `cd /tmp && rm -rf stv && ... curl ...` in C:\...\session-905908dd --
 * for files git ignores ... use the remove tool instead". It showed the raw
 * command, a hint written for the worker, and said nothing of why the work
 * stopped, where it stood, what is asked of the owner, or what happens next.
 *
 * Every stop now carries these fields, in plain Serbian: why it stopped, where
 * the work stands, the ONE thing asked, and what a yes and a no each lead to.
 * The exact text stays available (an approval is bound to it), but folded.
 */

export interface StopCard {
  readonly kind: 'approval' | 'question' | 'steps' | 'failed' | 'review';
  /** Why work stopped, one sentence, plain words. */
  readonly why: string;
  /** What was done and what comes next. */
  readonly where: string;
  /** Exactly one action asked of the owner. */
  readonly ask: string;
  readonly ifYes: string;
  readonly ifNo: string;
  /** The exact command or call text, shown folded. */
  readonly exact?: string;
  /** What the folded text is, when it is not a command ("Stanje tog repoa"); absent means "Tačna komanda". */
  readonly exactLabel?: string;
}

/** Said openly instead of leaving a field empty. */
export const NO_INTENT = 'radnik nije rekao zašto mu ovo treba';
const NO_INTENT_EN = 'the worker did not say why it needs this';

const FIELDS = ['why', 'where', 'ask', 'ifYes', 'ifNo'] as const;

/** Problems with a card; empty when it is well formed. */
export function stopCardProblems(c: StopCard): string[] {
  const out: string[] = [];
  for (const f of FIELDS) {
    const v = c[f];
    if (typeof v !== 'string' || v.trim() === '') out.push(`${f} is empty`);
    else if (v.includes('\n')) out.push(`${f} is more than one line`);
  }
  // Four labelled lines plus the buttons row and the folded command: six.
  if (stopCardRows(c) > 6) out.push('more than 6 rows');
  return out;
}

export function stopCardRows(c: StopCard): number {
  return 4 + 1 + (c.exact !== undefined ? 1 : 0);
}

function clip(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
}

/**
 * What the worker said last, before the call that stopped. Its own words are the
 * best "where we are"; when it said none, that is written, not hidden.
 */
export function lastIntent(messages: readonly { readonly role: string; readonly content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m !== undefined && m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() !== '') {
      return clip(m.content, 240);
    }
  }
  return NO_INTENT;
}

interface Effect {
  readonly why: string;
  readonly ifYes: string;
  readonly ifNo: string;
}

type Lang = 'en' | 'sr';

/** [why, ifYes, ifNo] per language, by the start of what the gate said. */
const EFFECTS: ReadonlyArray<readonly [readonly string[], Readonly<Record<Lang, readonly [string, string, string]>>]> = [
  [['dropping a database object', 'deleting rows', 'truncating a table'], {
    sr: ['Komanda briše podatke iz baze, a obrisani podaci se ne mogu vratiti.', 'podaci se brišu i to se ne može poništiti', 'baza ostaje netaknuta, radnik traži drugi put'],
    en: ['The command deletes data from the database, and deleted data cannot be brought back.', 'the data is deleted and this cannot be undone', 'the database stays untouched, the worker looks for another way'],
  }],
  [['desktop:'], {
    sr: ['Radnik hoće da koristi tvoj ekran, miš ili tastaturu.', 'radnik radi tu jednu radnju na ekranu', 'ekran se ne dira, radnik traži drugi put'],
    en: ['The worker wants to use your screen, mouse or keyboard.', 'the worker does that one action on the screen', 'the screen is not touched, the worker looks for another way'],
  }],
  [['schedule:'], {
    sr: ['Radnik hoće da napravi ili izmeni posao koji se sam pokreće kasnije.', 'raspored se upisuje i posao će se pokretati sam', 'raspored se ne menja'],
    en: ['The worker wants to create or change a job that runs by itself later.', 'the schedule is written and the job will run by itself', 'the schedule does not change'],
  }],
  [['create_skill'], {
    sr: ['Radnik hoće da upiše novu proceduru u tvoju globalnu biblioteku, koja važi u svim budućim sesijama.', 'procedura se upisuje i svaka nova sesija je vidi', 'ništa se ne upisuje'],
    en: ['The worker wants to write a new procedure into your global library, used in every future session.', 'the procedure is written and every new session sees it', 'nothing is written'],
  }],
];

const GIT_EFFECT: Readonly<Record<Lang, readonly [string, string, string]>> = {
  sr: ['Komanda menja ili briše rad u gitu (može se vratiti), pa čeka tebe.', 'komanda se izvršava tačno onako kako je napisana', 'radnik traži drugi put bez te komande'],
  en: ['The command changes or removes work in git (it can be brought back), so it waits for you.', 'the command runs exactly as written', 'the worker looks for another way without that command'],
};

/** Plain words for what a gated action does, by what the gate said. */
function effectOf(reason: string, lang: Lang): Effect {
  const hit = EFFECTS.find(([starts]) => starts.some((p) => reason.startsWith(p)));
  const [why, ifYes, ifNo] = (hit?.[1] ?? GIT_EFFECT)[lang];
  return { why, ifYes, ifNo };
}

/**
 * The fragment policy.ts askDetail says tripped the check (`-- matched `x``),
 * or null when the reason names none. The LAST one is taken: the command shown
 * before it could itself contain those words.
 */
export function triggerOf(reason: string): string | null {
  const at = reason.lastIndexOf(' -- matched `');
  if (at < 0) return null;
  const rest = reason.slice(at + ' -- matched `'.length);
  const end = rest.indexOf('`');
  const hit = (end < 0 ? rest : rest.slice(0, end)).trim();
  return hit === '' ? null : clip(hit, 80);
}

/** The card for a gated action waiting for a yes. */
export function approvalCard(reason: string, exact: string, intent: string, lang: Lang = 'sr'): StopCard {
  const e = effectOf(reason, lang);
  const hit = triggerOf(reason);
  return {
    kind: 'approval',
    // The words that stopped it come first: the owner then sees at a glance
    // whether `TRUNCATE users` is in the command or only a word in a search.
    why: hit === null ? e.why : lang === 'en' ? `The command contains “${hit}”. ${e.why}` : `U komandi stoji „${hit}”. ${e.why}`,
    where: intent === NO_INTENT && lang === 'en' ? NO_INTENT_EN : intent,
    ask: lang === 'en' ? 'Press “Approve” if it is fine; if not, write what to do instead.' : 'Pritisni „Odobri” ako je u redu; ako nije, napiši šta da radi umesto toga.',
    ifYes: e.ifYes,
    ifNo: e.ifNo,
    exact: clip(exact, 2000),
  };
}

/** Out of steps: made by the system from the plan, not by the worker. */
export function stepsCard(done: string, next: string): StopCard {
  return {
    kind: 'steps',
    why: 'Potrošeni su svi koraci za ovaj potez pre nego što je rad završen.',
    where: `${done} · sledeće: ${next}`,
    ask: 'Pritisni „Nastavi” ili pošalji bilo koju poruku.',
    ifYes: 'rad se nastavlja od sledećeg koraka, bez ponavljanja',
    ifNo: 'rad ostaje na grani, ništa se ne gubi',
  };
}

const FAIL_WHY: Readonly<Record<string, string>> = {
  stall: 'Radnik je stao u mestu: ponavljao je isto bez napretka.',
  repeat: 'Radnik je ponavljao isti poziv koji ne vodi nigde.',
  provider: 'Model koji je radio nije odgovorio.',
  tool: 'Alat koji je radnik pozvao vratio je grešku.',
  steps: 'Potrošeni su svi koraci pre kraja.',
  other: 'Potez je pukao pre kraja.',
};

/** A turn that fell over. `kind` is fix-it.ts fixKind(). */
export function failedCard(kind: string, done: string, next: string): StopCard {
  return {
    kind: 'failed',
    why: FAIL_WHY[kind] ?? FAIL_WHY['other']!,
    where: `${done} · sledeće: ${next}`,
    ask: 'Pritisni „Nastavi” ili pošalji bilo koju poruku.',
    ifYes: 'radnik nastavlja od mesta gde je stao',
    ifNo: 'rad ostaje na grani, ništa se ne gubi',
  };
}

/** A question from the worker (ask_owner) in the same four fields. */
export function questionCard(input: {
  readonly problem: string;
  readonly question: string;
  readonly expected?: string;
  readonly options?: readonly string[];
  readonly where?: string;
}): StopCard {
  const opts = input.options ?? [];
  return {
    kind: 'question',
    why: clip(input.problem, 300) || NO_INTENT,
    where: clip(input.where ?? '', 300) || NO_INTENT,
    ask: clip(`${input.question}${input.expected ? ` (${input.expected})` : ''}`, 300),
    ifYes: opts[0] !== undefined ? `1: ${clip(opts[0], 160)}` : 'radnik nastavlja po tvom odgovoru',
    ifNo: opts[1] !== undefined ? `2: ${clip(opts[1], 160)}` : 'radnik traži drugi put',
  };
}
