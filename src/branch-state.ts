/**
 * Jedno mereno stanje grane — čista funkcija iz činjenica.
 *
 * Više mesta su čitala ista merenja i svako je pravilo svoj zaključak:
 * kompas je govorio "sve je u developmentu", dugme Ship it "nema šta da se
 * pošalje", a linija na dnu pokazivala crveno — sve tačno, sve zajedno
 * protivrečno. Vlasnik 2026-10-24: "zašto stoji i kako može da stoji kad smo
 * rekli da ne sme da staji?"
 *
 * Ova funkcija prima samo izmerene činjenice i vraća jedno stanje. Ne meri
 * ništa sama — merenje je posao pozivaoca (daemon.ts branchFacts). Ako ulaz
 * nije izmeren, izlaz kaže "unmeasured", nikad ne izmišlja.
 */

/** Jedno mereno stanje. Redosled važan: `worstState` poredi po njemu. */
export type BranchState =
  /** git ne odgovara / folder nije repo / izmeravanje nije uspelo */
  | 'unmeasured'
  /** Sesijska grana je i dalje na početnom commitu i nema izmena. */
  | 'no-work'
  /** grana više ne postoji, a rad nije pronađen ni u development-u ni u main-u */
  | 'gone'
  /** ima izmena koje auto-commit nije uspeo da svrsta */
  | 'uncommitted'
  /** spajanje je palo ili stoji — traži vlasnika */
  | 'merge-stuck'
  /** commitovano, ali još nije u integracionoj grani */
  | 'committed'
  /** spajanje je predato redu, čeka */
  | 'merging'
  /** u integracionoj grani, čeka Ship it */
  | 'in-development'
  /** commitovi su i u produkcijskoj grani; produkcija nije dokazana */
  | 'on-main'
  /** dokazano da živi proces izvršava taj kod */
  | 'live';

/** Činjenice iz kojih se stanje izvodi. null = "nije izmereno". */
export interface BranchFacts {
  readonly isRepo?: boolean | null;
  readonly gitError?: string | null;
  readonly branch?: string | null;
  /** branch tip commit hash, when known; used to detect if branch was deleted externally. */
  readonly branchExists?: boolean | null;
  readonly target?: string | null;
  readonly dirty?: number | null;
  readonly ahead?: number | null;
  readonly noWork?: boolean;
  readonly inProduction?: boolean | null;
  /** origin/<production> was fetched and compared; null/false is not verified. */
  readonly remoteVerified?: boolean | null;
  readonly production?: string | null;
  readonly lastMerge?: { readonly state: string; readonly target?: string } | null;
  readonly scratchCount?: number | null;
  readonly runningCommit?: string | null;
  readonly runningClean?: boolean | null;
  readonly runningHealthy?: boolean | null;
  readonly headCommit?: string | null;
  /** git measured HEAD as an ancestor of runningCommit: the running daemon carries this work, even when newer. */
  readonly runningContainsHead?: boolean | null;
  /**
   * A repository that is not this daemon's own: production measured by the one
   * rule (session-merge.ts measureProduction) -- the production branch and every
   * site of its senka.json serve HEAD. false = measured, not there yet.
   */
  readonly shippedLive?: boolean | null;
}

/** Iz činjenica u jedno stanje. Čista funkcija — testira se bez gita. */
export function branchState(f: BranchFacts): BranchState {
  if (typeof f.gitError === 'string' && f.gitError !== '') return 'unmeasured';
  if (f.isRepo === false) return 'unmeasured';
  // A detached HEAD is measured by its commit: git answered, there is only no branch name.
  const detached = f.branch === 'detached' && typeof f.headCommit === 'string' && f.headCommit !== '';
  const branchKnown = f.branch !== undefined && f.branch !== null && (f.branch !== 'detached' || detached);
  const branchExists = f.branchExists !== false;
  const dirtyKnown = typeof f.dirty === 'number';
  const aheadKnown = typeof f.ahead === 'number';

  // If the branch used to exist and git says it is gone now, and its work is not
  // in either target or production, it is genuinely gone.
  if (branchKnown && !branchExists) {
    const inProd = f.inProduction === true;
    const onTarget = f.branch === f.target;
    if (!onTarget && !inProd) return 'gone';
  }

  if (!branchKnown || !dirtyKnown || !aheadKnown) return 'unmeasured';

  const target = f.target ?? 'development';
  const onTarget = f.branch === target;
  const production = typeof f.production === 'string' && f.production !== target ? f.production : null;

  const stuck =
    f.lastMerge !== null && f.lastMerge !== undefined &&
    (f.lastMerge.state === 'failed' || f.lastMerge.state === 'needs-owner');
  if (stuck) return 'merge-stuck';

  if (typeof f.dirty === 'number' && f.dirty > 0) return 'uncommitted';
  if (f.noWork === true) return 'no-work';

  if (onTarget) {
    if (production !== null && f.inProduction === true) return 'on-main';
    return 'in-development';
  }

  // A detached commit already in production may be a ship merge the integration branch never gets.
  if (typeof f.ahead === 'number' && f.ahead > 0 && !(detached && f.inProduction === true)) return 'committed';

  // No separate production branch: the integration branch is production, live only once its sites show it.
  if (production === null) return f.shippedLive === true ? 'live' : f.shippedLive === false ? 'on-main' : 'in-development';
  if (f.remoteVerified !== true || f.inProduction !== true) return 'in-development';

  if (typeof f.runningCommit !== 'string' || f.runningCommit === '') return f.shippedLive === true ? 'live' : 'on-main';
  if (typeof f.headCommit !== 'string' || f.headCommit === '') return 'on-main';
  if (f.runningCommit !== f.headCommit && f.runningContainsHead !== true) return 'on-main';
  // Both measurements are of the running daemon and its current checkout.
  if (f.runningClean !== true) return 'on-main';
  if (f.runningHealthy !== true) return 'on-main';
  return 'live';
}

/**
 * Why Senka's own work on main is not "live": the one fact branchState stopped
 * on, in words for the state line. null when nothing about the running daemon
 * holds it back (another repository, not on main yet, or live).
 */
export function runtimeWhy(f: BranchFacts, lang: 'en' | 'sr' = 'sr'): string | null {
  if (branchState(f) !== 'on-main' || f.remoteVerified !== true || f.inProduction !== true) return null;
  if (typeof f.production !== 'string' || f.production === f.target || f.branch === f.target) return null;
  const en = lang === 'en';
  if (typeof f.runningCommit !== 'string' || f.runningCommit === '') {
    return en ? 'which code the running Senka executes was not measured' : 'nije izmereno koji kod živa Senka izvršava';
  }
  if (typeof f.headCommit !== 'string' || f.headCommit === '') return en ? 'this branch\'s commit was not measured' : 'commit ove grane nije izmeren';
  if (f.runningCommit !== f.headCommit && f.runningContainsHead === null) {
    return en ? 'git could not tell whether the running Senka holds this work' : 'git nije mogao da kaže da li živa Senka nosi ovaj rad';
  }
  if (f.runningCommit !== f.headCommit && f.runningContainsHead !== true) {
    return en ? 'the running Senka executes older code without this work — it waits for a restart' : 'živa Senka izvršava stariji kod bez ovog rada — čeka restart';
  }
  if (f.runningClean === false) return en ? 'the running Senka\'s folder has uncommitted changes' : 'folder žive Senke ima necommitovane izmene';
  if (f.runningClean !== true) return en ? 'whether the running Senka\'s folder is clean was not measured' : 'nije izmereno da li je folder žive Senke čist';
  if (f.runningHealthy !== true) return en ? 'the running Senka did not pass its health check' : 'živa Senka nije prošla proveru zdravlja';
  return null;
}

/** Redosled od najgoreg ka najboljem — za `worstState`. */
const ORDER: readonly BranchState[] = [
  'unmeasured',
  'gone',
  'uncommitted',
  'merge-stuck',
  'committed',
  'merging',
  'in-development',
  'on-main',
  'no-work',
  'live',
];

/** Najgore stanje iz skupa — jedan repo sa problemom vodi liniju. */
export function worstState(states: readonly BranchState[]): BranchState {
  let worst: BranchState = 'live';
  for (const s of states) {
    if (ORDER.indexOf(s) < ORDER.indexOf(worst)) worst = s;
  }
  return worst;
}

/** Jedan repo zadatka, već izmeren. `untouched`: ova sesija tamo nema svog rada. */
export interface TaskRepo {
  readonly label: string;
  readonly state: BranchState;
  readonly line: { readonly text: string; readonly warn: boolean };
  readonly untouched?: boolean;
}

/**
 * Stanje CELOG zadatka preko svih repoa u kojima je sesija radila (vlasnik
 * 2026-10-27: "ako radimo u dva repoa, dva repoa na kraju moraju da budu
 * pomereni napred"). Najslabiji repo vodi; repo koji je ispred ostalih ne sme
 * da obeleži zadatak kao gotov. `partial` = repoi nisu na istom mestu, pa
 * linija nije zelena i imenuje repo koji zaostaje. Repo bez rada ove sesije se
 * nabraja, ali ne zadržava zadatak.
 */
export function taskState(repos: readonly TaskRepo[]): {
  readonly state: BranchState;
  readonly partial: boolean;
  readonly line: { readonly text: string; readonly warn: boolean };
} {
  const first = repos[0];
  if (first === undefined) return { state: 'unmeasured', partial: false, line: stateLine('unmeasured') };
  if (repos.length === 1) return { state: first.state, partial: false, line: first.line };
  const touched = repos.filter((r) => r.untouched !== true);
  const counted = touched.length > 0 ? touched : [first];
  const state = worstState(counted.map((r) => r.state));
  const partial = new Set(counted.map((r) => r.state)).size > 1;
  const lagging = partial ? counted.filter((r) => r.state === state).map((r) => r.label) : [];
  const head = partial ? `Posao nije ceo na istom mestu, zaostaje: ${lagging.join(', ')}. ` : '';
  const parts = repos.map((r) => `${r.label}: ${r.untouched === true ? 'ova sesija ovde nema izmena.' : r.line.text}`);
  return { state, partial, line: { text: head + parts.join(' · '), warn: partial || counted.some((r) => r.line.warn) } };
}

/**
 * Jedna linija na dnu sesije — ljudski tekst za stanje. Boja dolazi iz CSS-a
 * po `state`, tekst je ovde da bi bio testiran.
 *
 * Nikad ne tvrdi više nego što stanje kaže. "live" je jedino koje sme da kaže
 * "produkcija je ažurna"; "on-main" kaže da je na main-u, ne i da radi.
 */
export function stateLine(state: BranchState, ctx: {
  readonly target?: string | null;
  readonly production?: string | null;
  readonly scratchCount?: number | null;
  readonly behindMain?: number | null;
  readonly branchLabel?: string | null;
  /** The language of the person whose session it is (Settings -> Profile). */
  readonly lang?: 'en' | 'sr';
  /** Why production is not confirmed (measureProduction's answer): said on the "on-main" line, never a bare "not checked". */
  readonly prodWhy?: string | null;
  /** The target of the merge job that stopped: a Ship it to production is not "merging into development". */
  readonly stuckTarget?: string | null;
} = {}): { readonly text: string; readonly warn: boolean } {
  const target = ctx.target ?? 'development';
  const prod = ctx.production ?? 'main';
  const shipStuck = typeof ctx.stuckTarget === 'string' && ctx.stuckTarget === prod && prod !== target;
  const en = ctx.lang === 'en';
  const why = typeof ctx.prodWhy === 'string' && ctx.prodWhy.trim() !== '' ? ctx.prodWhy.trim().replace(/\.$/, '') : null;
  const scratch = typeof ctx.scratchCount === 'number' && ctx.scratchCount > 0
    ? en ? ` · ${ctx.scratchCount} scratch files (not part of the work)` : ` · ${ctx.scratchCount} privremenih fajlova (nije deo rada)`
    : '';
  const behind = typeof ctx.behindMain === 'number' && ctx.behindMain > 0
    ? en ? ` · the branch is ${ctx.behindMain} commits behind ${prod}` : ` · grana je ${ctx.behindMain} commitova iza ${prod}-a`
    : '';

  if (en) {
    switch (state) {
      case 'unmeasured':
        return { text: 'Branch state not measured — git did not answer.', warn: true };
      case 'no-work':
        return { text: `This session has no changes to publish.${scratch}${behind}`, warn: false };
      case 'gone':
        return { text: `Branch ${ctx.branchLabel ?? 'this one'} was deleted, and its work was found neither in ${target} nor in ${prod}.`, warn: true };
      case 'uncommitted':
        return { text: `There are uncommitted changes${scratch}.`, warn: true };
      case 'merge-stuck':
        return { text: shipStuck ? `Ship it to ${prod} stopped — see the merge queue.` : `Merging into ${target} stopped — see the merge queue.`, warn: true };
      case 'committed':
        return { text: `Committed, not merged into ${target} yet.`, warn: true };
      case 'merging':
        return { text: `Merging into ${target} is queued, waiting its turn.`, warn: false };
      case 'in-development':
        return { text: `Everything is in ${target}, waiting for Ship it.${scratch}${behind}`, warn: false };
      case 'on-main':
        return why === null
          ? { text: `On ${prod}; production not checked.${scratch}${behind}`, warn: false }
          : { text: `On ${prod}; not confirmed in production: ${why}.${scratch}${behind}`, warn: true };
      case 'live':
        return { text: `Live in production.${scratch}${behind}`, warn: false };
    }
  }

  switch (state) {
    case 'unmeasured':
      return { text: 'Stanje grane nije izmereno — git nije odgovorio.', warn: true };
    case 'no-work':
      return { text: `Ova sesija nema izmena za objavu.${scratch}${behind}`, warn: false };
    case 'gone':
      return { text: `Grana ${ctx.branchLabel ?? 'ova'} je obrisana, a njen rad nije pronađen ni u ${target} ni u ${prod}-u.`, warn: true };
    case 'uncommitted':
      return { text: `Ima necommitovanih izmena${scratch}.`, warn: true };
    case 'merge-stuck':
      return { text: shipStuck ? `Ship it ka ${prod}-u je stao — vidi merge red.` : `Spajanje u ${target} je stalo — vidi merge red.`, warn: true };
    case 'committed':
      return { text: `Commitovano, nije još spojeno u ${target}.`, warn: true };
    case 'merging':
      return { text: `Spajanje u ${target} je u redu, čeka na red.`, warn: false };
    case 'in-development':
      return { text: `Sve je u ${target}, čeka Ship it.${scratch}${behind}`, warn: false };
    case 'on-main':
      return why === null
        ? { text: `Na ${prod}-u; produkcija nije proverena.${scratch}${behind}`, warn: false }
        : { text: `Na ${prod}-u; u produkciji nije potvrđeno: ${why}.${scratch}${behind}`, warn: true };
    case 'live':
      return { text: `Živo u produkciji.${scratch}${behind}`, warn: false };
  }
}

/**
 * Boja linije u UI-u — odvojena od teksta da bi se lako menjala bez da se
 * diraju testovi teksta.
 *
 * Boje odgovaraju vlasnikovom zahtevu 2026-10-26:
 * - live = svetlo zeleno (najbolje)
 * - on-main, in-development = zeleno (dobro)
 * - merging = plavo (u toku)
 * - merge-stuck, uncommitted, committed, gone = žuto/crveno (pažnja)
 * - unmeasured = sivo
 */
export function stateTone(state: BranchState): 'live' | 'ready' | 'run' | 'warn' | 'unknown' {
  switch (state) {
    case 'live':
      return 'live';
    case 'on-main':
    case 'in-development':
      return 'ready';
    case 'merging':
      return 'run';
    case 'uncommitted':
    case 'committed':
    case 'merge-stuck':
    case 'gone':
      return 'warn';
    case 'no-work':
    case 'unmeasured':
      return 'unknown';
  }
}

/** One dot per delivery pill (owner, 2026-11-16): off = nothing to do yet, warn = waits, run = Senka works on it, ok = done and measured. */
export type StepDot = 'off' | 'warn' | 'run' | 'ok';

/** The three dots, read from the ONE measured state -- a task's worst repository, so green means every repository is there. */
export function stepDots(state: BranchState): { readonly commit: StepDot; readonly merge: StepDot; readonly ship: StepDot } {
  switch (state) {
    case 'uncommitted':
      return { commit: 'warn', merge: 'off', ship: 'off' };
    case 'committed':
      return { commit: 'ok', merge: 'warn', ship: 'off' };
    case 'merging':
      return { commit: 'ok', merge: 'run', ship: 'off' };
    case 'merge-stuck':
      // Stuck is not in progress: a blinking dot would claim work that is not moving.
      return { commit: 'ok', merge: 'warn', ship: 'off' };
    case 'in-development':
    case 'on-main':
      return { commit: 'ok', merge: 'ok', ship: 'warn' };
    case 'live':
      return { commit: 'ok', merge: 'ok', ship: 'ok' };
    default:
      // Not measured: never green on a guess.
      return { commit: 'off', merge: 'off', ship: 'off' };
  }
}

/** Work that is not live is measured again this often: a deploy finishes without moving any ref. */
export const BRANCH_RECHECK_MS = 5 * 60_000;
/** A restart or a long list must not measure every session in one round. */
export const BRANCH_RECHECK_PER_TICK = 5;
/** A state nobody confirmed for this long is not shown as the present. Several rounds, so a busy queue is not "stale". */
export const BRANCH_STALE_MS = 30 * 60_000;

/**
 * The rail's delivery with the time it was LAST checked. `stale`: not checked
 * for too long (or never since the daemon started), unless it is already live --
 * shipped work does not come back.
 */
export function deliveryChecked<T extends { readonly at: string; readonly state: string }>(
  delivery: T, checkedAt: string | undefined, now: number,
): T & { readonly checkedAt: string; readonly stale: boolean } {
  const at = checkedAt !== undefined && checkedAt > delivery.at ? checkedAt : delivery.at;
  return { ...delivery, checkedAt: at, stale: delivery.state !== 'live' && !(now - Date.parse(at) <= BRANCH_STALE_MS) };
}

/** What a worker is told about the rail's line: trusted only while it is fresh. */
export function railLineText(
  line: { readonly at: string; readonly state: string; readonly text: string }, checkedAt: string | undefined, now: number,
): string {
  const d = deliveryChecked(line, checkedAt, now);
  return d.stale
    ? `The rail's state line is STALE (last checked ${d.checkedAt}): ${line.text} Do not answer from it -- measure the production branch and the live site yourself, and say the line is out of date.`
    : `The rail's state line (last checked ${d.checkedAt}; the same measurement that shows "in production" -- answer whether the work is shipped or live from this line, not from your own git check): ${line.text}`;
}
