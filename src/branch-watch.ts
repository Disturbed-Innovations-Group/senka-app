/**
 * Praćenje grana koje imaju aktivne sesije, bez da se meri svaka sesija
 * posebno. Jednom u 30 s Senka pročita sve refs (HEAD) za grane koje joj
 * trebaju u svim repouima, poredi sa prethodnim i invalidira samo one
 * sesije kod kojih se nešto pomerilo.
 *
 * Prate se samo aktivne sesije (nečekirane kao completed); čekirana ispada,
 * a ponovo aktivirana se vraća i odmah meri (`track`).
 *
 * Ne gleda sadržaj fajlova — to je previše skupo. Gleda ref-ove:
 * - sesijina sopstvena grana
 * - integraciona grana (development)
 * - produkcijska grana (main)
 * - origin/<production>
 *
 * Ako se bilo koji od njih pomeri, sesija se ponovo meri.
 */

import { git, headFromFiles } from './worktree.ts';

/** Poslednja poznata vrednost jednog ref-a. */
interface RefWatch {
  readonly repo: string;
  readonly ref: string;
  readonly hash: string;
}

/** Sesija koju pratimo: gde je, koje grane/targete zanima. */
export interface TrackedSession {
  readonly id: string;
  readonly repoDir: string;
  readonly branch: string | null;
  readonly target: string | null;
  readonly production: string | null;
  /** The commit of a detached HEAD: it has no ref, so a checkout is seen by this. */
  readonly head?: string;
}

/** The refs whose move changes where this session's work stands. */
function refsOf(s: TrackedSession): string[] {
  const refs: string[] = s.branch === 'detached' ? [] : [`refs/heads/${s.branch}`];
  if (s.target !== null && s.target !== s.branch) refs.push(`refs/heads/${s.target}`);
  if (s.production !== null && s.production !== s.branch) refs.push(`refs/heads/${s.production}`);
  if (s.production !== null) refs.push(`refs/remotes/origin/${s.production}`);
  return refs;
}

export class BranchWatcher {
  private readonly refs = new Map<string, RefWatch>();
  private inFlight = false;
  private watching = new Set<string>();

  /**
   * Prima listu aktivnih sesija i callback za one koje treba ponovo izmeriti.
   * Ne meri git ovde — samo priprema ref-ove koje treba pročitati.
   */
  prepare(
    sessions: readonly TrackedSession[],
  ): Map<string, Set<string>> {
    const byRepo = new Map<string, Set<string>>();
    for (const s of sessions) {
      if (s.branch === null) continue;
      const refs = refsOf(s);
      if (refs.length === 0) continue;
      const existing = byRepo.get(s.repoDir) ?? new Set<string>();
      for (const r of refs) existing.add(r);
      byRepo.set(s.repoDir, existing);
    }
    return byRepo;
  }

  /**
   * Čita zadate ref-ove u repou, vraća mapu ref -> hash ili null ako nije
   * pronađen. Ne čeka u skupu sa drugim repouima jer to zakomplikuje greške.
   */
  async readRefs(repoDir: string, refs: Iterable<string>): Promise<Map<string, string | null> | null> {
    const wanted = [...refs];
    // Jedan git poziv za sve ref-ove repoa; preko 100 imena ne staje u Windows komandu, pa se čitaju sve. Ref koji ne postoji ostaje null,
    // da bi se kasnije ponovno pojavljivanje (grana ponovo napravljena) videlo.
    const r = await git(['for-each-ref', '--format=%(refname) %(objectname)', ...(wanted.length > 100 ? ['refs/heads', 'refs/remotes/origin'] : wanted)], repoDir);
    // git nije odgovorio: ovaj krug se preskače, umesto da sve grane izgledaju obrisane.
    if (r.code !== 0) return null;
    const found = new Map<string, string>();
    for (const line of r.text.split('\n')) {
      const [name, hash] = line.trim().split(' ');
      if (name !== undefined && hash !== undefined && hash !== '') found.set(name, hash);
    }
    return new Map(wanted.map((ref) => [ref, found.get(ref) ?? null]));
  }

  /**
   * Sužava praćenje na ove sesije (aktivne, nečekirane kao completed) i vraća
   * one koje su ušle od prošlog poziva: prvi krug posle starta i sesija koja
   * je ponovo aktivirana. Njih pozivalac meri odmah, jer im ref-ovi nisu menjani.
   */
  track(ids: Iterable<string>): string[] {
    const next = new Set(ids);
    const joined = [...next].filter((id) => !this.watching.has(id));
    this.watching = next;
    return joined;
  }

  /**
   * Upoređuje pročitane ref-ove sa prethodnim i vraća set sesija koje treba
   * ponovo izmeriti. Uvek ažurira interno stanje.
   *
   * Prvi put kad se ref vidi — bilo da postoji ili ne — ne prijavljuje se kao
   * promena; inače bi svako učitavanje Senke obojilo sve sesije žutom
   * upozorenjem.
   */
  changed(
    sessions: readonly TrackedSession[],
    readings: Map<string, Map<string, string | null>>,
  ): Set<string> {
    const changed = new Set<string>();
    for (const s of sessions) {
      if (s.branch === null) continue;
      const repoRefs = readings.get(s.repoDir);
      if (repoRefs === undefined) continue;
      const seen = refsOf(s).map((ref) => [ref, repoRefs.get(ref) ?? null] as const);
      if (s.head !== undefined) seen.push(['HEAD', s.head]);
      for (const [ref, hash] of seen) {
        const key = `${s.repoDir}\x00${ref}`;
        const before = this.refs.get(key);
        if (before !== undefined && before.hash !== (hash ?? '__missing__')) {
          changed.add(s.id);
        }
        this.refs.set(key, { repo: s.repoDir, ref, hash: hash ?? '__missing__' });
      }
    }
    return changed;
  }

  /**
   * Pokreće ceo ciklus: pripremi, pročitaj, uporedi. Ako je već u letu,
   * preskače se. Vraća set ID-jeva sesija koje treba osvežiti.
   */
  async tick(sessions: readonly TrackedSession[]): Promise<Set<string>> {
    if (this.inFlight) return new Set<string>();
    this.inFlight = true;
    try {
      const byRepo = this.prepare(sessions);
      const readings = new Map<string, Map<string, string | null>>();
      // Worktree-ovi jednog repoa dele grane: jedno čitanje po repou, ne po folderu.
      const shared = new Map<string, { readonly dirs: string[]; readonly refs: Set<string> }>();
      for (const [repoDir, refs] of byRepo) {
        const key = (await headFromFiles(repoDir))?.common ?? repoDir;
        const group = shared.get(key) ?? { dirs: [], refs: new Set<string>() };
        group.dirs.push(repoDir);
        for (const ref of refs) group.refs.add(ref);
        shared.set(key, group);
      }
      for (const { dirs, refs } of shared.values()) {
        const read = await this.readRefs(dirs[0]!, refs);
        if (read !== null) for (const dir of dirs) readings.set(dir, read);
      }
      return this.changed(sessions, readings);
    } finally {
      this.inFlight = false;
    }
  }
}
