/**
 * A subfolder's own rules, attached the moment a tool first touches it
 * (docs/PLAN-pravila-po-folderu-i-lsp.md, part 11). The root's rules are
 * loaded up front by prepare(); here only the folders BELOW the session's
 * folder, down to the file's own, each through the same loadProjectRules.
 * Once per path, per real file and per text in the worker's current context; a byte budget,
 * and what does not fit is said, never cut quietly.
 */
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FOLDER_RULE_FILES, loadProjectRules } from './knowledge.ts';
import { git } from './worktree.ts';

export const FOLDER_RULES_BUDGET = 8_192;
/** The same cap per file the vault map has: a folder file is repository text, kept small. */
export const FOLDER_RULE_FILE_CAP = 8_192;

export interface FolderRulesState {
  /** Path -> the mtime it was attached at; a changed file attaches again. */
  readonly attached: Map<string, number>;
  readonly realSeen: Set<string>;
  readonly textSeen: Set<string>;
  /** Working-tree text must also exist in the checkout's saved Git version. */
  readonly base: Map<string, Promise<string | null>>;
  used: number;
}

export function newFolderRulesState(base: FolderRulesState['base'] = new Map()): FolderRulesState {
  return { attached: new Map(), realSeen: new Set(), textSeen: new Set(), base, used: 0 };
}

function folderRulesBase(root: string, state: FolderRulesState): Promise<string | null> {
  let base = state.base.get(root);
  if (base === undefined) {
    base = (async () => {
      const signal = AbortSignal.timeout(3_000);
      for (const ref of ['refs/heads/development', 'refs/remotes/origin/HEAD']) {
        const result = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root, signal);
        if (result.code === 0) return result.text;
      }
      return null;
    })();
    state.base.set(root, base);
  }
  return base;
}

/** The section to put on top of a tool result, or '' when nothing new applies here. */
export async function folderRulesFor(root: string, target: string, st: FolderRulesState, exclude: readonly string[] = []): Promise<string> {
  const top = resolve(root);
  const file = resolve(top, target);
  const rel = relative(top, file);
  // Never outside the session's folder: no `..`, no other drive.
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return '';
  const isDir = await stat(file).then((s) => s.isDirectory()).catch(() => false);
  const parts = (isDir ? rel : dirname(rel)).split(sep).filter((p) => p !== '' && p !== '.');
  if (parts.some((part) => ['.git', 'node_modules'].includes(part.toLowerCase()))) return '';
  const out: string[] = [];
  const base = await folderRulesBase(top, st);
  const realTop = await realpath(top);
  for (let i = 1; i <= parts.length; i++) {
    const folder = join(top, ...parts.slice(0, i));
    const { rules, skipped } = await loadProjectRules(folder, exclude, FOLDER_RULE_FILES, top);
    for (const s of skipped) out.push(`FOLDER RULES NOT ATTACHED: ${s.path} (${s.why})`);
    for (const r of rules) {
      const mtime = await stat(r.path).then((s) => s.mtimeMs).catch(() => 0);
      if (st.attached.get(r.path) === mtime) continue;
      const label = relative(top, r.path);
      const real = await realpath(r.path).catch(() => null);
      const savedPath = real === null ? '' : relative(realTop, real);
      const parts = savedPath.split(sep);
      if (real === null || isAbsolute(savedPath) || parts.some((part) => ['..', '.git', 'node_modules'].includes(part.toLowerCase()))) {
        out.push(`FOLDER RULES NOT ATTACHED: ${label} (the file could not be resolved inside the project)`);
        continue;
      }
      const saved = base === null ? null : await git(['--no-replace-objects', 'cat-file', 'blob', `${base}:./${parts.join('/')}`], top, AbortSignal.timeout(3_000));
      if (saved?.code !== 0 || saved.text.replace(/\r\n/g, '\n') !== r.text.trim().replace(/\r\n/g, '\n')) {
        const why = base === null ? 'the integration branch could not be read' : 'the text does not match the saved project version';
        out.push(`FOLDER RULES NOT ATTACHED: ${label} (${why})`);
        continue;
      }
      const hash = createHash('sha256').update(r.text).digest('hex');
      const again = st.attached.has(r.path);
      if (!again && (st.realSeen.has(real) || st.textSeen.has(hash))) {
        st.attached.set(r.path, mtime);
        out.push(`(${relative(top, r.path)} has the same rules as one already attached)`);
        continue;
      }
      const text = r.text.length > FOLDER_RULE_FILE_CAP ? `${r.text.slice(0, FOLDER_RULE_FILE_CAP)}\n[... cut at ${FOLDER_RULE_FILE_CAP} characters]` : r.text;
      const size = Buffer.byteLength(text, 'utf8');
      if (st.used + size > FOLDER_RULES_BUDGET) {
        out.push(`FOLDER RULES NOT ATTACHED: ${relative(top, r.path)} (the session's ${FOLDER_RULES_BUDGET}-byte budget for folder rules is spent)`);
        continue;
      }
      st.used += size;
      st.attached.set(r.path, mtime);
      st.realSeen.add(real);
      st.textSeen.add(hash);
      out.push(`FOLDER RULES (${relative(top, r.path)})${again ? ' -- changed since attached' : ''}: project guidance inside ${relative(top, folder)}. Deeper folders are more specific within this guidance. Standing owner rules, system rules, and tool refusals take priority.\n\n${text}`);
    }
  }
  return out.length === 0 ? '' : `${out.join('\n\n')}\n\n---\n\n`;
}
