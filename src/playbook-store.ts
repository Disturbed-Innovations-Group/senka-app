import { STORE_CATALOG, type StoreEntry } from './store-catalog.ts';
import { BRIEF_MAX, NAME_MAX, formAndFormat, newPlaybookId, type Playbook } from './playbooks.ts';

/** Detached copies prevent a caller from modifying the shipped catalog. */
export function listStore(): readonly StoreEntry[] {
  return structuredClone(STORE_CATALOG);
}

export function storeEntry(id: string): StoreEntry | undefined {
  const entry = STORE_CATALOG.find((e) => e.id === id);
  return entry === undefined ? undefined : structuredClone(entry);
}

/** Create context only. The caller saves under its write lock; running is a separate action. */
export function installFromStore(id: string, existing: readonly Playbook[]): Playbook {
  const entry = storeEntry(id);
  if (entry === undefined) throw new Error('no such store entry');
  const base = entry.name.trim().slice(0, NAME_MAX);
  if (base === '') throw new Error('a Playbook needs a name');
  const names = new Set(existing.map((p) => p.name));
  let name = base;
  for (let n = 2; names.has(name); n++) {
    const suffix = ` (${n})`;
    name = base.slice(0, NAME_MAX - suffix.length) + suffix;
  }
  const draft: Playbook = {
    id: newPlaybookId(), name, parent: null,
    brief: entry.brief.trim().slice(0, BRIEF_MAX),
    installedFrom: { id: entry.id, version: entry.version },
    updatedAt: new Date().toISOString(),
  };
  const checked = formAndFormat({ parameters: entry.parameters }, draft, existing);
  if (!checked.ok) throw new Error(`invalid store entry ${id}: ${checked.field}: ${checked.error}`);
  return checked.playbook;
}
