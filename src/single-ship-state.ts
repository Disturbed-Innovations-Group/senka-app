/** Durable single-branch intent. Missing files are compatible with old state roots;
 * malformed/unreadable files fail closed. Atomic replacement follows ShipToldLedger.
 * No cached snapshot: an older daemon's completion must see a newer attempt. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export interface SingleShipIntent {
  readonly id: string;
  readonly repo: string;
  readonly branch: string;
  readonly tip: string;
  readonly startedAt: string;
  readonly pushedAt?: string;
  readonly builds?: readonly SingleShipBuild[];
  readonly phase: 'pending' | 'live';
  readonly why: string;
}

export interface SingleShipBuild {
  readonly site: string;
  readonly buildId?: string;
  readonly deployId?: string;
}
export class SingleShipState {
  readonly file: string;
  readonly repo: string;
  readonly branch: string;
  constructor(stateRoot: string, repo: string, branch: string) {
    this.branch = branch;
    const canonical = realpathSync.native(repo);
    this.repo = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    const key = createHash('sha256').update(`${this.repo}\0${branch}`).digest('hex');
    this.file = join(stateRoot, 'single-ships', `${key}.json`);
  }
  read(): SingleShipIntent | null {
    let text: string;
    try { text = readFileSync(this.file, 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
    const r = JSON.parse(text) as SingleShipIntent;
    if (!r || r.repo !== this.repo || r.branch !== this.branch || typeof r.id !== 'string'
      || typeof r.tip !== 'string' || !/^[a-f0-9]{40,64}$/.test(r.tip) || !['pending', 'live'].includes(r.phase)
      || typeof r.startedAt !== 'string' || typeof r.why !== 'string'
      || (r.pushedAt !== undefined && typeof r.pushedAt !== 'string')
      || (r.builds !== undefined && !Array.isArray(r.builds))) {
      throw new Error(`invalid single-branch ship state: ${this.file}`);
    }
    return r;
  }
  save(r: SingleShipIntent): void {
    mkdirSync(join(this.file, '..'), { recursive: true });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(r), 'utf8');
    renameSync(tmp, this.file);
  }
  begin(tip: string): SingleShipIntent {
    const r: SingleShipIntent = { id: randomUUID(), repo: this.repo, branch: this.branch, tip, startedAt: new Date().toISOString(), phase: 'pending', why: 'ship interrupted or live confirmation pending' };
    this.save(r);
    return r;
  }
  current(id: string): boolean { return this.read()?.id === id; }
  recordPush(id: string): void {
    this.update(id, () => ({ pushedAt: new Date().toISOString() }));
  }
  recordBuild(id: string, build: SingleShipBuild): void {
    this.update(id, (intent) => ({ builds: [...(intent.builds ?? []), build] }));
  }
  finish(id: string, why: string | null): void {
    this.update(id, () => ({ phase: why === null ? 'live' : 'pending', why: why ?? 'exact commit confirmed live' }));
  }
  private update(id: string, changes: (intent: SingleShipIntent) => Partial<SingleShipIntent>): void {
    const r = this.read();
    if (r?.id === id) this.save({ ...r, ...changes(r) });
  }
}
