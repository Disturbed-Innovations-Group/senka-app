/**
 * A short map of a large repository for a worker (docs/PLAN-mapa-projekta.md;
 * Aider's repo map): the files that matter for a request, each with its key
 * declarations, inside a byte budget. TypeScript's own compiler API reads the
 * declarations -- `typescript` is already a runtime dependency, so no
 * tree-sitter. The context worker can use the last index while a newer one
 * is being built, with its commit shown in the map.
 */
import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import { foldKey, underKey } from './path-key.ts';
import { looksSecret } from './policy.ts';

const run = promisify(execFile);
export const MAP_CAP = 12_000;
const TS_FILE = /\.(ts|tsx|mts|cts)$/;
const OTHER_FILE = /\.(mjs|cjs|js|ps1|sql)$/;
const FILE_MAX = 400_000;

export interface FileEntry {
  readonly path: string;
  readonly symbols: readonly string[];
  /** Repository-relative files this one imports. */
  readonly imports: readonly string[];
}

/** The declarations a reader looks for first: exported functions, classes, interfaces, types, consts. */
export function symbolsOf(path: string, text: string): { symbols: string[]; imports: string[] } {
  if (!TS_FILE.test(path)) {
    // shortcut: a line scan for the languages without a parser here; a file still shows, with what the scan finds.
    const symbols = [...text.matchAll(/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(|^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(TABLE|FUNCTION|VIEW)\s+([A-Za-z0-9_."]+)/gim)]
      .map((m) => (m[1] !== undefined ? `function ${m[1]}()` : `${(m[2] ?? '').toUpperCase()} ${m[3]}`));
    return { symbols: symbols.slice(0, 30), imports: [] };
  }
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const symbols: string[] = [];
  const imports: string[] = [];
  const exported = (n: ts.Node): boolean => (ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export) !== 0;
  const params = (n: ts.SignatureDeclarationBase): string => n.parameters.map((p) => p.name.getText(sf)).join(', ');
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith('.')) imports.push(st.moduleSpecifier.text);
    else if (ts.isExportDeclaration(st) && st.moduleSpecifier !== undefined && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text.startsWith('.')) imports.push(st.moduleSpecifier.text);
    if (!exported(st)) continue;
    if (ts.isFunctionDeclaration(st) && st.name) symbols.push(`function ${st.name.text}(${params(st)})`);
    else if (ts.isClassDeclaration(st) && st.name) {
      const methods = st.members.flatMap((m) => (ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name) && !(ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Private) ? [m.name.text] : []));
      symbols.push(`class ${st.name.text}${methods.length > 0 ? ` { ${methods.slice(0, 12).join(', ')}${methods.length > 12 ? ', …' : ''} }` : ''}`);
    } else if (ts.isInterfaceDeclaration(st)) symbols.push(`interface ${st.name.text}`);
    else if (ts.isTypeAliasDeclaration(st)) symbols.push(`type ${st.name.text}`);
    else if (ts.isEnumDeclaration(st)) symbols.push(`enum ${st.name.text}`);
    else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) symbols.push(`const ${d.name.text}`);
  }
  return { symbols, imports };
}

/** Every tracked source file of the repository, with its declarations and imports resolved to repository paths. */
export async function indexRepo(root: string, opts: { readonly tests?: boolean } = {}): Promise<FileEntry[]> {
  const { stdout } = await run('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
  const files = stdout.split('\0').filter((f) => (TS_FILE.test(f) || OTHER_FILE.test(f)) && !f.includes('node_modules/') && (opts.tests === true || !/\.test\.[a-z]+$/.test(f)));
  const known = new Set(files);
  const out: FileEntry[] = [];
  const dir = foldKey(await realpath(root));
  for (const f of files) {
    const target = await realpath(join(root, f)).catch(() => null);
    if (target === null || !underKey(dir, foldKey(target)) || looksSecret(foldKey(target))) continue;
    const size = await stat(target).then((s) => s.isFile() ? s.size : Infinity, () => Infinity);
    if (size > FILE_MAX) continue;
    const text = await readFile(target, 'utf8').catch(() => null);
    if (text === null || Buffer.byteLength(text) > FILE_MAX) continue;
    const { symbols, imports } = symbolsOf(f, text);
    const resolved = imports.flatMap((spec) => {
      const base = posix.normalize(posix.join(posix.dirname(f), spec));
      const hit = [base, `${base}.ts`, `${base}.tsx`, base.replace(/\.js$/, '.ts'), `${base}/index.ts`].find((c) => known.has(c));
      return hit === undefined ? [] : [hit];
    });
    out.push({ path: f, symbols, imports: resolved });
  }
  return out;
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));

/**
 * Files ranked for a request: how many files import it (its weight in the
 * graph, in-degree first as the plan says) plus how many of the request's
 * words its path and declarations share. A file the request names outright
 * always comes first. Deterministic: ties by path.
 */
export function rankFiles(index: readonly FileEntry[], request: string): FileEntry[] {
  const indeg = new Map<string, number>();
  for (const f of index) for (const i of f.imports) indeg.set(i, (indeg.get(i) ?? 0) + 1);
  let maxIn = 1;
  for (const n of indeg.values()) maxIn = Math.max(maxIn, n);
  const ask = words(request);
  const named = (f: FileEntry): boolean => request.includes(f.path) || request.includes(posix.basename(f.path));
  const score = (f: FileEntry): number => {
    const own = words(`${f.path} ${f.symbols.join(' ')}`);
    let hit = 0;
    for (const w of ask) if (own.has(w)) hit++;
    // A word of the request outweighs the graph: the graph only orders what the request does not decide.
    return (named(f) ? 100 : 0) + hit + (0.5 * (indeg.get(f.path) ?? 0)) / maxIn;
  };
  return [...index].map((f) => ({ f, s: score(f) })).sort((a, b) => b.s - a.s || a.f.path.localeCompare(b.f.path)).map((x) => x.f);
}

/** The map as the worker reads it, within `cap` bytes; what did not fit is said, never dropped quietly. */
export function renderMap(ranked: readonly FileEntry[], cap = MAP_CAP, at?: string): string {
  const head = `# Project map${at ? ` (to commit ${at.slice(0, 8)})` : ''}\n\nAn index of this repository's files and their key declarations, most relevant first. It is a map, not the code: read a file before changing it.\n`;
  let out = head;
  let used = Buffer.byteLength(out, 'utf8');
  let left = 0;
  for (const f of ranked) {
    const block = `\n${f.path}\n${f.symbols.slice(0, 20).map((s) => `  ${s}`).join('\n')}${f.symbols.length > 20 ? `\n  ⋮ ${f.symbols.length - 20} more` : ''}\n`;
    const size = Buffer.byteLength(block, 'utf8');
    if (used + size > cap - 80) {
      left++;
      continue;
    }
    out += block;
    used += size;
  }
  return left > 0 ? `${out}\n[... ${left} file(s) left out of the ${cap}-byte budget]\n` : out;
}

interface Index {
  readonly head: string;
  readonly indexMtime: number;
  readonly entries: FileEntry[];
}

const cache = new Map<string, Index>();
const refreshing = new Map<string, Promise<Index>>();

export function cachedRepoMap(root: string, request: string, cap = MAP_CAP): string {
  const hit = cache.get(root);
  return hit === undefined || hit.entries.length === 0 ? '' : renderMap(rankFiles(hit.entries, request), cap, hit.head);
}

export async function repoMapFor(root: string, request: string, cap = MAP_CAP): Promise<string> {
  let pending = refreshing.get(root);
  if (pending === undefined) {
    pending = (async () => {
      const git = (args: string[]) => run('git', ['-C', root, ...args], { timeout: 10_000 });
      const [head, indexFile] = await Promise.all([
        git(['rev-parse', '--verify', '--quiet', 'HEAD']).then((r) => r.stdout.trim(), (error: { code?: string | number }) => {
          if (error.code === 1) return '';
          throw error;
        }),
        git(['rev-parse', '--path-format=absolute', '--git-path', 'index']).then((r) => r.stdout.trim()),
      ]);
      const indexMtime = await stat(indexFile).then((s) => s.mtimeMs, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      });
      const old = cache.get(root);
      if (old?.head === head && old.indexMtime === indexMtime) return old;
      const entry = { head, indexMtime, entries: await indexRepo(root) };
      cache.set(root, entry);
      return entry;
    })().finally(() => refreshing.delete(root));
    refreshing.set(root, pending);
  }
  await pending;
  return cachedRepoMap(root, request, cap);
}
