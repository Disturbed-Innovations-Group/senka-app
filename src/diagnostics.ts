/**
 * `diagnostics`: the type and lint errors in the work folder, without an editor.
 *
 * Claude Code in VS Code reads the editor's language server after an edit. Senka
 * deliberately has no editor (docs/BOUNDARIES.md: the browser client and the
 * extension must stay interchangeable), so the daemon asks the compilers
 * directly -- the same ones the repository's own typecheck and lint run -- and
 * the answer is identical from a phone, a browser tab or the panel.
 *
 * WHICH FILES TYPESCRIPT CHECKS IS ASKED, NOT GUESSED. `tsc --listFilesOnly`
 * names the program before anything is judged. A root tsconfig that selects no
 * files but lists `references` (Vite's template; Stvorio's `typecheck` is
 * `tsc -b`) runs in build mode, exactly like the repository's script, and the
 * program is the union of the referenced ones. One that selects nothing and
 * references nothing is said as such. A named file outside every program --
 * a Deno edge function, a script, `web/app.js` -- is reported as NOT CHECKED,
 * never as "no errors": the compiler cannot have errors about a file it never
 * read. Measured 2026-10-03 by review: before this, all three shapes printed
 * "no errors".
 *
 * Plain (non-build) runs use `--noEmit` with an incremental cache kept OUTSIDE
 * the repository, so a second call is fast and the work folder gains no file.
 * Build mode writes the build info the repository's own configs already write.
 *
 * ESLint only for named files: linting a whole repository is the proof's job
 * and takes minutes; linting the three files just edited takes seconds. A file
 * the ESLint config ignores is named as ignored, not counted as clean.
 *
 * Every way of not answering is said as such. No tsconfig, no installed
 * compiler, a timeout, an exit code with no parseable error -- each comes back
 * as text naming it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { runProcess } from './proc.ts';

export interface DiagnosticsInput {
  readonly workDir: string;
  /** Files to report on, relative to workDir. Absent: everything tsc reports, and no lint. */
  readonly paths?: readonly string[];
  readonly signal?: AbortSignal;
  readonly tscTimeoutMs?: number;
  readonly eslintTimeoutMs?: number;
}

export interface Diagnostic {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly message: string;
}

const MAX_SHOWN = 60;

const norm = (p: string): string => p.split(sep).join('/').replace(/^\.\//, '');
/** Comparison key: Windows paths are case-insensitive, and tsc lower-cases some of them. */
const key = (p: string): string => (process.platform === 'win32' ? norm(p).toLowerCase() : norm(p));

/** `src/a.ts(10,5): error TS2322: Type ...` -- tsc with --pretty false. */
export function parseTsc(text: string, workDir: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+: .*)$/.exec(line.trim());
    if (m === null) continue;
    out.push({ file: rel(workDir, m[1] ?? ''), line: Number(m[2]), col: Number(m[3]), message: m[5] ?? '' });
  }
  return out;
}

/** ESLint's JSON formatter is built into both ESLint 8 and 9. */
export function parseEslint(text: string, workDir: string): Diagnostic[] | null {
  let reports: unknown;
  try {
    reports = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(reports)) return null;
  const out: Diagnostic[] = [];
  for (const report of reports) {
    if (typeof report?.filePath !== 'string' || !Array.isArray(report.messages)) return null;
    for (const item of report.messages) {
      if (typeof item?.message !== 'string') return null;
      const severity = item.severity === 2 ? 'Error' : 'Warning';
      const rule = typeof item.ruleId === 'string' ? `/${item.ruleId}` : '';
      out.push({
        file: rel(workDir, report.filePath),
        line: Number.isInteger(item.line) ? item.line : 0,
        col: Number.isInteger(item.column) ? item.column : 0,
        message: `${item.message} [${severity}${rule}]`,
      });
    }
  }
  return out;
}

/** ESLint's own note for a file its config excludes. */
export const isIgnoredNote = (d: Diagnostic): boolean => /^File ignored\b/.test(d.message);

function rel(workDir: string, file: string): string {
  const r = relative(workDir, resolve(workDir, file));
  return norm(r.startsWith('..') ? file : r);
}

/**
 * The `"path"` entries of a tsconfig's `references`. Read by pattern, not by
 * JSON.parse: tsconfig allows comments and trailing commas, and a parser that
 * fails on them is how a references-only config used to fall through to a
 * check of nothing. `compilerOptions.paths` cannot collide -- its key is
 * `paths`, and its values are arrays.
 */
export function referencePaths(tsconfigText: string): string[] {
  const out: string[] = [];
  for (const m of tsconfigText.matchAll(/"path"\s*:\s*"([^"]+)"/g)) if (m[1] !== undefined) out.push(m[1]);
  return out;
}

const refConfig = (base: string, p: string): string => {
  const abs = resolve(base, p);
  return abs.endsWith('.json') ? abs : join(abs, 'tsconfig.json');
};

type Program = { readonly ok: true; readonly files: ReadonlySet<string> } | { readonly ok: false; readonly why: string };

/** The files one tsconfig's program contains, as tsc itself lists them. */
async function program(inp: DiagnosticsInput, tsc: string, config: string): Promise<Program> {
  const r = await runProcess(process.execPath, [tsc, '--listFilesOnly', '-p', config], {
    cwd: inp.workDir,
    timeoutMs: 90_000,
    ...(inp.signal !== undefined ? { signal: inp.signal } : {}),
  });
  if (r.killed !== undefined) return { ok: false, why: `listing ${rel(inp.workDir, config)} ${r.killed === 'timeout' ? 'timed out' : 'was stopped'}` };
  if (r.code !== 0) return { ok: false, why: `tsc could not read ${rel(inp.workDir, config)}: ${r.text.trim().slice(-600)}` };
  const files = new Set<string>();
  for (const line of r.text.split(/\r?\n/)) {
    const l = line.trim();
    if (l !== '') files.add(key(rel(inp.workDir, l)));
  }
  return { ok: true, files };
}

function section(title: string, found: readonly Diagnostic[], wanted: ReadonlySet<string> | null): string {
  const mine = wanted === null ? found : found.filter((d) => wanted.has(key(d.file)));
  const elsewhere = found.length - mine.length;
  const lines = mine.slice(0, MAX_SHOWN).map((d) => `${d.file}:${d.line}:${d.col} ${d.message}`);
  if (mine.length > MAX_SHOWN) lines.push(`... ${mine.length - MAX_SHOWN} more`);
  const head =
    mine.length === 0
      ? `${title}: no errors${wanted !== null ? ' in the named files' : ''}`
      : `${title}: ${mine.length} error${mine.length === 1 ? '' : 's'}${wanted !== null ? ' in the named files' : ''}`;
  const tail = elsewhere > 0 ? `\n(${elsewhere} more in other files -- call diagnostics without paths to see them)` : '';
  return [head, ...lines].join('\n') + tail;
}

async function typescript(inp: DiagnosticsInput, named: readonly string[]): Promise<string> {
  const tsconfig = join(inp.workDir, 'tsconfig.json');
  if (!existsSync(tsconfig)) return 'TypeScript: not checked -- no tsconfig.json in the work folder';
  const tsc = join(inp.workDir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) return 'TypeScript: not checked -- typescript is not installed in this folder (node_modules/typescript missing; run npm install)';

  // What would be checked, before checking it.
  const root = await program(inp, tsc, tsconfig);
  if (!root.ok) return `TypeScript: not checked -- ${root.why}`;
  let build = false;
  let covered: ReadonlySet<string> = root.files;
  if (root.files.size === 0) {
    const refs = referencePaths(readFileSync(tsconfig, 'utf8')).map((p) => refConfig(inp.workDir, p));
    if (refs.length === 0) return 'TypeScript: not checked -- tsconfig.json selects no files and references no other config';
    build = true;
    const union = new Set<string>();
    for (const cfg of refs) {
      const p = await program(inp, tsc, cfg);
      if (!p.ok) return `TypeScript: not checked -- ${p.why}`;
      for (const f of p.files) union.add(f);
    }
    if (union.size === 0) return 'TypeScript: not checked -- tsconfig.json and the configs it references select no files';
    covered = union;
  }

  const outside = named.filter((p) => !covered.has(key(p)));
  const inside = named.filter((p) => covered.has(key(p)));
  const label = build ? 'TypeScript (tsc -b)' : 'TypeScript (tsc --noEmit)';
  const outsideNote =
    outside.length === 0 ? '' : `\nNOT checked by TypeScript (in no tsconfig program here): ${outside.join(', ')}`;
  if (named.length > 0 && inside.length === 0) {
    return `${label}: none of the named files is part of this folder's TypeScript project, so none was checked${outsideNote}`;
  }

  const cache = join(tmpdir(), 'senka-tsbuildinfo', `${createHash('sha256').update(resolve(inp.workDir)).digest('hex').slice(0, 16)}.tsbuildinfo`);
  const args = build ? [tsc, '-b', '--pretty', 'false'] : [tsc, '--noEmit', '-p', tsconfig, '--incremental', '--tsBuildInfoFile', cache, '--pretty', 'false'];
  const r = await runProcess(process.execPath, args, {
    cwd: inp.workDir,
    timeoutMs: inp.tscTimeoutMs ?? 180_000,
    ...(inp.signal !== undefined ? { signal: inp.signal } : {}),
  });
  if (r.killed !== undefined) return `${label}: not finished -- ${r.killed === 'timeout' ? 'timed out' : 'stopped'} before it answered`;
  const found = parseTsc(r.text, inp.workDir);
  if (r.code !== 0 && found.length === 0) {
    // Failed without one error we can read: a config error, a crash. Shown
    // raw rather than read as a clean pass.
    return `${label}: exited ${r.code} without a readable error:\n${r.text.trim().slice(-2000)}`;
  }
  // Said in the result: build mode writes the build info the repository's own
  // configs name, inside the repository. In a shared checkout that new file
  // must not be mistaken for another session's work.
  const buildNote = build ? '\n(tsc -b updated the build info files this repository\'s tsconfigs name, as its own typecheck does)' : '';
  return section(label, found, named.length > 0 ? new Set(inside.map(key)) : null) + outsideNote + buildNote;
}

async function eslint(inp: DiagnosticsInput, paths: readonly string[]): Promise<string | null> {
  const configured = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json'].some((f) =>
    existsSync(join(inp.workDir, f)),
  );
  if (!configured) return null; // a repository without lint: nothing to say
  const bin = join(inp.workDir, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (!existsSync(bin)) return 'ESLint: not checked -- configured but not installed in this folder (run npm install)';
  const files = paths.filter((p) => /\.(c|m)?(t|j)sx?$/.test(p));
  if (files.length === 0) return null;

  // No --no-warn-ignored: the "File ignored" note is how an excluded file is
  // told apart from a clean one.
  const r = await runProcess(process.execPath, [bin, '--format', 'json', ...files], {
    cwd: inp.workDir,
    timeoutMs: inp.eslintTimeoutMs ?? 90_000,
    ...(inp.signal !== undefined ? { signal: inp.signal } : {}),
  });
  if (r.killed !== undefined) return `ESLint: not finished -- ${r.killed === 'timeout' ? 'timed out' : 'stopped'} before it answered`;
  // Exit 1 is "problems found"; anything else is ESLint itself failing.
  if (r.code !== 0 && r.code !== 1) return `ESLint: exited ${r.code}:\n${r.text.trim().slice(-2000)}`;
  const all = parseEslint(r.stdout.toString('utf8'), inp.workDir);
  if (all === null) return `ESLint: not checked -- invalid JSON output:\n${r.text.trim().slice(-2000)}`;
  const ignored = [...new Set(all.filter(isIgnoredNote).map((d) => d.file))];
  const found = all.filter((d) => !isIgnoredNote(d));
  if (r.code === 1 && found.length === 0) return `ESLint: reported problems it did not list:\n${r.text.trim().slice(-2000)}`;
  const ignoredNote = ignored.length === 0 ? '' : `\nNOT checked by ESLint (ignored by its config): ${ignored.join(', ')}`;
  if (ignored.length === files.length) return `ESLint: every named file is ignored by its config, so none was checked${ignoredNote}`;
  return section('ESLint', found, null) + ignoredNote;
}

export async function runDiagnostics(inp: DiagnosticsInput): Promise<string> {
  const paths = [...new Set((inp.paths ?? []).map(norm).filter((p) => p !== ''))];
  // One after the other, not together: both are CPU-bound, and on this
  // machine two at once is slower than two in a row (and starves the daemon).
  const parts = [await typescript(inp, paths)];
  if (paths.length > 0) {
    const lint = await eslint(inp, paths);
    if (lint !== null) parts.push(lint);
  }
  return parts.join('\n\n');
}
