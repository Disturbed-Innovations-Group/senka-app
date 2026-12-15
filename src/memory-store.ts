import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink, utimes } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseFrontmatter } from './knowledge.ts';
import { MEMORY_INDEX, memoryType } from './memory-index.ts';
import { looksSecret } from './policy.ts';
import { redact } from './providers.ts';
import { redactSecretsOnly } from './share-redact.ts';

const LIMIT = 1024 * 1024;
const STORAGE_LIMIT = 16 * LIMIT;
const RECORD_LIMIT = 4 * LIMIT;

export class MemoryError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const conflict = () => new MemoryError(409, 'Memory changed or the name is occupied. Reload and try again.');
const unsafe = () => new MemoryError(409, 'The memory folder contains an unsafe or unsupported file.');
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const mask = (text: string) => redactSecretsOnly(redact(text)).text;
const staging = (path: string) => join(dirname(path), '.senka-memory-' + digest(pathKey(path)).slice(0, 24) + '.tmp');

function validName(name: string): boolean {
  return /^[^.\s/\\:\x00-\x1f<>|?*"][^/\\:\x00-\x1f<>|?*"]*\.md$/.test(name) && name.toLowerCase() !== MEMORY_INDEX.toLowerCase()
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\./i.test(name) && !looksSecret(name);
}

async function info(path: string) {
  try { return await lstat(path); }
  catch (e) { if (missing(e)) return null; throw e; }
}

async function safeDir(path: string): Promise<boolean> {
  if (looksSecret(path + '/')) throw unsafe();
  const folder = await info(path);
  if (folder === null) return false;
  const absolute = resolve(path);
  for (let current = absolute; ; current = dirname(current)) {
    const stat = current === absolute ? folder : await info(current);
    if (!stat?.isDirectory()) throw unsafe();
    if (dirname(current) === current) return true;
  }
}

async function read(path: string) {
  if (looksSecret(path)) throw unsafe();
  const stat = await info(path);
  if (stat === null) return null;
  if (!stat.isFile() || stat.size > STORAGE_LIMIT) throw unsafe();
  if (stat.nlink !== 1) {
    // An interrupted exclusive publish may leave its own staging link behind.
    const temp = await info(staging(path));
    if (stat.nlink !== 2 || temp?.ino !== stat.ino || temp.dev !== stat.dev || !temp.isFile()) throw unsafe();
  }
  const fd = await open(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const opened = await fd.stat();
    const expected = join(await realpath(dirname(path)), basename(path));
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== stat.nlink || opened.size > STORAGE_LIMIT
      || pathKey(await realpath(path)) !== pathKey(expected)) throw unsafe();
    const bytes = await fd.readFile();
    return { bytes, hash: digest(bytes), mode: opened.mode & 0o777, mtime: opened.mtimeMs };
  } finally { await fd.close(); }
}

type File = NonNullable<Awaited<ReturnType<typeof read>>>;
type IndexRow = { line: string; previous: string | null; next: string | null; eol: string };
type Archive = { data: string; mode: number; mtime: number; row: IndexRow | null };
type Target = 'active' | 'index' | 'archive';
type Change = { target: Target; before: string | null; data: string | null; mode?: number; mtime?: number };
type Pending = { dir: string; name: string; changes: Change[] };

function indexRow(index: string, name: string): { row: IndexRow; start: number; end: number; linkEnd: number } | null {
  let result = null;
  const lines = [...index.matchAll(/[^\r\n]*(?:\r?\n|$)/g)].filter((m) => m[0] !== '');
  for (const [i, m] of lines.entries()) {
    const line = m[0].replace(/\r?\n$/, '');
    const references = [...line.matchAll(/\]\((?:<([^>]+)>|([^)\r\n]+))\)/g)];
    const links = references.filter((link) => {
      const value = (link[1] ?? link[2] ?? '').replace(/^\.\//, '').replace(/\s+["'][^"']*["']$/, '');
      const matches = (v: string) => process.platform === 'win32' ? v.toLowerCase() === name.toLowerCase() : v === name;
      if (matches(value)) return true;
      try { return matches(decodeURIComponent(value).replace(/^\.\//, '')); }
      catch { return false; }
    });
    if (links.length === 0) {
      if (line.includes('(' + name + ')')) throw conflict();
      continue;
    }
    if (result !== null || references.length !== 1 || !/^\uFEFF?[ \t]*[-*+] +\[/.test(line)
      || links[0]!.index !== line.indexOf('](')) throw conflict();
    const start = m.index + (i === 0 && line.startsWith('\uFEFF') ? 1 : 0);
    const prefix = i === 0 && line.startsWith('\uFEFF') ? 1 : 0;
    result = {
      start, end: m.index + m[0].length,
      linkEnd: links[0]!.index + links[0]![0].length - prefix,
      row: {
        line: line.slice(prefix), previous: lines[i - 1]?.[0] ?? null, next: lines[i + 1]?.[0] ?? null,
        eol: m[0].slice(line.length),
      },
    };
  }
  return result;
}

function insertRow(index: string, row: IndexRow): string {
  const eol = index.includes('\r\n') ? '\r\n' : '\n';
  const find = (anchor: string | null) => {
    if (anchor === null) return undefined;
    const matches = [...index.matchAll(/[^\r\n]*(?:\r?\n|$)/g)].filter((m) => m[0] === anchor);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const next = find(row.next);
  if (next !== undefined) {
    const at = next.index === 0 && index.startsWith('\uFEFF') ? 1 : next.index;
    return index.slice(0, at) + row.line + (row.eol || eol) + index.slice(at);
  }
  const previous = find(row.previous);
  const at = previous === undefined ? index.length : previous.index + previous[0].length;
  const head = index.slice(0, at);
  const tail = index.slice(at);
  return head + (head !== '' && head !== '\uFEFF' && !head.endsWith('\n') ? eol : '') + row.line + (row.eol || (tail === '' ? '' : eol)) + tail;
}

function details(name: string, original: File, version: string) {
  const raw = original.bytes.toString('utf8');
  const parsed = parseFrontmatter(raw);
  const title = parsed.name || name.slice(0, -3);
  const type = memoryType(raw);
  const writable = Buffer.from(raw).equals(original.bytes) && raw.length <= LIMIT
    && /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(raw) && parsed.name !== '';
  const masked = mask(raw) !== raw || [title, parsed.description, parsed.body].some((s) => mask(s) !== s);
  return {
    id: digest(name), name: mask(title), description: mask(parsed.description), body: mask(parsed.body),
    type: type === null ? null : mask(type), version, masked, editable: !masked && writable,
    reason: parsed.name === '' ? 'Missing a memory name in the header.' : null,
  };
}

function amend(raw: string, description: string, body: string): string {
  const head = /^\uFEFF?---(\r?\n)([\s\S]*?)(\r?\n---)(?=\r?\n|$)/.exec(raw);
  if (head === null) throw unsafe();
  const eol = head[1]!;
  const fields = head[2]!;
  const closing = head[3]!;
  const value = "description: '" + description.replaceAll("'", "''") + "'";
  const span = /^description:[^\r\n]*(?:(?:\r?\n)[ \t]+[^# \t\r\n][^\r\n]*)*/m;
  if ([...fields.matchAll(/^description:/gm)].length > 1) throw conflict();
  const updated = span.test(fields) ? fields.replace(span, () => value) : fields + eol + value;
  const separator = /^(?:\r?\n)+/.exec(raw.slice(head[0].length))?.[0] ?? eol + eol;
  return raw.slice(0, raw.indexOf('\n') + 1) + updated + closing + separator + body.replace(/\r?\n/g, eol);
}

async function put(path: string, bytes: Buffer, before: string | null, mode = 0o600, mtime?: number): Promise<void> {
  const temp = staging(path);
  if ((await info(temp)) !== null) await unlink(temp);
  const fd = await open(temp, 'wx', mode);
  try {
    try {
      await fd.writeFile(bytes);
      if (mtime !== undefined) await fd.utimes(mtime / 1000, mtime / 1000);
      await fd.sync();
    } finally { await fd.close(); }
    if (((await read(path))?.hash ?? null) !== before) throw conflict();
    if (before === null) {
      await link(temp, path).catch((e: unknown) => {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw conflict();
        throw e;
      });
    } else await rename(temp, path);
  } finally {
    await unlink(temp).catch((e: unknown) => { if (!missing(e)) throw e; });
  }
}

export class MemoryStore {
  private readonly busy = new Map<string, { writer: boolean; done: Promise<void> }>();

  private readonly stateRoot: string;
  private readonly changed: () => void;
  private readonly allows: (dir: string) => boolean;

  constructor(stateRoot: string, changed: () => void, allows: (dir: string) => boolean) {
    this.stateRoot = stateRoot;
    this.changed = changed;
    this.allows = allows;
  }

  async key(dir: string): Promise<string> {
    const path = await realpath(dir).catch((e: unknown) => { if (missing(e)) return dir; throw e; });
    return digest(pathKey(path));
  }

  async withFolder<T>(dir: string, work: (archive: string, warning?: string) => Promise<T>, mode: 'read' | 'write' | 'writer'): Promise<T> {
    const writer = mode === 'writer';
    const key = await this.key(dir);
    for (let active = this.busy.get(key); active !== undefined; active = this.busy.get(key)) {
      if (active.writer || writer) throw new MemoryError(409, 'This memory folder is being updated. Try again shortly.');
      await active.done;
    }
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    this.busy.set(key, { writer, done });
    try {
      const folder = await this.archiveDir(dir);
      let warning: string | undefined;
      try { await this.recover(folder); }
      catch (e) {
        if (!(e instanceof MemoryError) || e.status !== 409) throw e;
        warning = 'An interrupted memory change conflicts with a newer file. The saved copies are available here for reading.';
        if (mode !== 'read') throw new MemoryError(409, warning);
      }
      return await work(folder, warning);
    } finally {
      this.busy.delete(key);
      release();
    }
  }

  private async archiveDir(dir: string): Promise<string> {
    const root = join(await realpath(this.stateRoot), 'memory-archive');
    await safeDir(root);
    const folder = join(root, await this.key(dir));
    await safeDir(folder);
    return folder;
  }

  private async apply(folder: string, pending: Pending): Promise<void> {
    const { dir, name } = pending;
    if (!this.allows(dir) || !validName(name) || folder !== await this.archiveDir(dir) || !await safeDir(dir)) throw unsafe();
    const paths = { active: join(dir, name), index: join(dir, MEMORY_INDEX), archive: join(folder, name) };
    let changed = false;
    try {
      for (const [step, change] of pending.changes.entries()) {
        const path = paths[change.target];
        if (path === undefined || !Object.hasOwn(paths, change.target)) throw unsafe();
        const bytes = change.data === null ? null : Buffer.from(change.data, 'base64');
        const current = await read(path);
        if ((current?.hash ?? null) === (bytes === null ? null : digest(bytes))) {
          if ((await info(staging(path))) !== null) await unlink(staging(path));
          continue;
        }
        if ((current?.hash ?? null) !== change.before) throw conflict();
        if (bytes !== null) {
          changed = true;
          await put(path, bytes, change.before, change.mode, change.mtime);
          continue;
        }
        // Keep the source if anything changed after the replacement copy was written.
        const earlier = pending.changes.slice(0, step);
        const keeper = change.target === 'active' ? 'archive' : 'active';
        if (change.target === 'index' || !earlier.some((c) => c.target === keeper && c.data !== null)) throw unsafe();
        for (const written of earlier) {
          if (written.data === null || (await read(paths[written.target]))?.hash !== digest(Buffer.from(written.data, 'base64'))) throw conflict();
        }
        if ((await read(path))?.hash !== change.before) throw conflict();
        changed = true;
        await unlink(path);
      }
      const journal = join(folder, 'pending.json');
      if ((await info(staging(journal))) !== null) await unlink(staging(journal));
      await unlink(journal);
    } finally {
      if (changed) this.changed();
    }
  }

  private async recover(folder: string): Promise<void> {
    const pending = await read(join(folder, 'pending.json'));
    if (pending !== null) await this.apply(folder, JSON.parse(pending.bytes.toString('utf8')) as Pending);
  }

  async recoverOnStart(): Promise<void> {
    const base = await realpath(this.stateRoot).catch((e: unknown) => { if (missing(e)) return null; throw e; });
    if (base === null) return;
    const root = join(base, 'memory-archive');
    if (!await safeDir(root)) return;
    for (const key of await readdir(root)) {
      if (!/^[a-f0-9]{64}$/.test(key)) continue;
      const folder = join(root, key);
      try { if (await safeDir(folder)) await this.recover(folder); }
      catch { console.error('Memory archive: an interrupted operation could not be recovered. Its saved copy was kept.'); }
    }
  }

  private async names(dir: string): Promise<string[]> {
    if (!await safeDir(dir)) return [];
    return (await readdir(dir)).filter(validName).sort();
  }

  private async item(dir: string, folder: string, name: string, archived: boolean) {
    const file = await read(join(archived ? folder : dir, name));
    if (file === null) throw new MemoryError(404, 'Memory no longer exists.');
    const archive = archived ? JSON.parse(file.bytes.toString('utf8')) as Archive : null;
    const original = archive === null ? file : { ...file, bytes: Buffer.from(archive.data, 'base64') };
    if (original.bytes.length > RECORD_LIMIT) throw unsafe();
    return { file, archive, detail: details(name, original, file.hash) };
  }

  async access(dir: string, archived: boolean, id?: string, action?: {
    kind: 'edit' | 'archive' | 'restore'; version: string; description?: string; body?: string;
  }) {
    return this.withFolder(dir, async (folder, warning) => {
      const activeExists = await safeDir(dir);
      const names = await this.names(archived ? folder : dir);
      if (id === undefined) {
        const entries = [];
        for (const name of names) {
          try {
            const { detail: { body: _body, ...summary } } = await this.item(dir, folder, name, archived);
            entries.push(summary);
          } catch {
            entries.push({ id: digest(name), name: mask(name), reason: 'This memory could not be opened.', description: '', type: null });
          }
        }
        return { entries, missing: !archived && !activeExists, warning };
      }
      const name = names.find((n) => digest(n) === id);
      if (name === undefined) throw new MemoryError(404, 'Memory no longer exists.');
      const { file, archive, detail } = await this.item(dir, folder, name, archived);
      if (action === undefined) return { entry: detail, warning };
      if (file.hash !== action.version) throw conflict();
      if (!await safeDir(dir)) throw new MemoryError(409, 'The active memory folder is unavailable.');
      const index = await read(join(dir, MEMORY_INDEX));
      const oldIndex = index?.bytes.toString('utf8') ?? '';
      if (index !== null && (index.bytes.length > RECORD_LIMIT || !Buffer.from(oldIndex).equals(index.bytes))) throw unsafe();
      const row = indexRow(oldIndex, name);
      const change = (target: Target, before: File | null, bytes: Buffer | null, mode?: number, mtime?: number): Change => ({
        target, before: before?.hash ?? null, data: bytes?.toString('base64') ?? null,
        ...(mode === undefined ? {} : { mode }), ...(mtime === undefined ? {} : { mtime }),
      });
      const changes: Change[] = [];
      let newIndex = oldIndex;
      if (action.kind === 'edit') {
        const { description, body } = action;
        if (!detail.editable) throw new MemoryError(409, 'This memory cannot be edited here.');
        if (description === undefined || body === undefined || description.length > 1000 || /[\r\n\x00-\x1f]/.test(description)
          || Buffer.byteLength(body) > LIMIT || body.includes('\0')) throw new MemoryError(400, 'Use a one-line description and a body of at most 1 MB.');
        if (mask(description) !== description || mask(body) !== body) throw new MemoryError(400, 'Remove credentials before saving this memory.');
        changes.push(change('active', file, Buffer.from(amend(file.bytes.toString('utf8'), description, body)), file.mode));
        if (row !== null && description !== detail.description) {
          newIndex = oldIndex.slice(0, row.start) + row.row.line.slice(0, row.linkEnd)
            + (description === '' ? '' : ' — ' + description) + row.row.eol + oldIndex.slice(row.end);
        }
      } else if (action.kind === 'archive') {
        if (await info(join(folder, name)) !== null) throw conflict();
        const record: Archive = { data: file.bytes.toString('base64'), mode: file.mode, mtime: file.mtime, row: row?.row ?? null };
        changes.push(change('archive', null, Buffer.from(JSON.stringify(record))));
        if (row !== null) newIndex = oldIndex.slice(0, row.start) + oldIndex.slice(row.end);
      } else {
        if (archive === null || row !== null || await info(join(dir, name)) !== null) throw conflict();
        changes.push(change('active', null, Buffer.from(archive.data, 'base64'), archive.mode, archive.mtime));
        if (archive.row !== null) newIndex = insertRow(oldIndex, archive.row);
      }
      if (newIndex !== oldIndex) changes.push(change('index', index, Buffer.from(newIndex), index?.mode));
      if (action.kind === 'archive') changes.push(change('active', file, null));
      if (action.kind === 'restore') changes.push(change('archive', file, null));
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (!await safeDir(folder)) throw unsafe();
      const pending: Pending = { dir, name, changes };
      const journal = Buffer.from(JSON.stringify(pending));
      if (journal.length > STORAGE_LIMIT) throw new MemoryError(413, 'This memory operation is too large to store safely.');
      await put(join(folder, 'pending.json'), journal, null);
      await this.apply(folder, pending);
      return { ok: true };
    }, action === undefined ? 'read' : 'write');
  }
}

export class MemoryConfirmations {
  private readonly pending = new Map<string, { subject: string; expires: number }>();

  issue(subject: string, now = Date.now()): string {
    for (const [token, item] of this.pending) if (item.expires <= now) this.pending.delete(token);
    if (this.pending.size >= 256) throw new MemoryError(429, 'Too many memory confirmations are open. Try again shortly.');
    const token = randomUUID();
    this.pending.set(token, { subject, expires: now + 120_000 });
    return token;
  }

  consume(token: string, subject: string, now = Date.now()): void {
    const item = this.pending.get(token);
    if (item === undefined || item.subject !== subject || item.expires <= now) {
      throw new MemoryError(409, 'Confirm archiving this version of the memory again.');
    }
    this.pending.delete(token);
  }
}
