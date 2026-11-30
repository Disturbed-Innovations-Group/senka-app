/**
 * What a shell command names, read as paths -- for the two fences policy.ts
 * still keeps on the command line:
 *
 *   - `reachesInto`: Senka's own storage in a session that works with the app
 *     (policy.ts stateFenced);
 *   - `storeHits`: a command that DELETES, MOVES or OVERWRITES a secret store,
 *     or a folder holding one (owner, 2026-11-23: "ograda samo na tajne").
 *
 * Until 2026-11-23 this file also held the fence around the session's folder
 * (every write into another repository asked). The owner removed it: writing,
 * deleting and working anywhere on this computer is free; only the secrets are
 * fenced.
 *
 * Every word is keyed by path-key.ts -- the disk's own spelling, through
 * junctions and symlinks, case-folded on Windows, `/c/...`, `~` and `$HOME`
 * expanded -- so a spelling cannot walk around a check. Best-effort by nature:
 * a path built at run time (`$(...)`, a variable set elsewhere) or a script the
 * command runs is not seen here.
 */

import { pathKey, underKey, type KeyOptions } from './path-key.ts';

/** Where a command runs and whose home `~` is. */
export interface WhereOptions extends KeyOptions {
  readonly cwd: string;
  readonly home: string;
}

/** Shell words, quotes honoured and removed, so `"C:\Program Files\x"` is one word. */
export function shellWords(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === '\\' && i + 1 < cmd.length && /[$`"\\\n]/.test(cmd[i + 1]!)) {
        // Inside double quotes bash escapes only these; `"C:\Users\x"` keeps
        // its backslashes, which is how every Windows path is written.
        cur += cmd[++i];
      } else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has || cur !== '') out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
  }
  if (has || cur !== '') out.push(cur);
  return out;
}


const SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'powershell', 'pwsh', 'cmd']);

/**
 * The statements of a command line, split at `&&`, `||`, `;`, `|` and line
 * breaks -- never inside quotes, and a heredoc body stays out unless a shell
 * reads it as commands.
 *
 * Measured 2026-10-22: `grep -oE '<h2>[^<]*</h2>|class="logline">[^<]*' f`
 * was cut at the `|` inside the pattern, the half `class="logline">[^<]*'`
 * had an unmatched quote, and its `>` read as a redirect into a file named
 * `[^` -- a read asked for approval as a write to another repository. Same for
 * `cat > mine.mts <<'EOF'` whose body only mentioned `cd x && echo > y`.
 * An unmatched quote keeps the rest in one statement: bash would refuse it too.
 */
export function statements(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const heredocs: { end: string; dash: boolean; run: boolean }[] = [];
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote !== null) {
      cur += c;
      if (c === quote) quote = null;
      else if (quote === '"' && c === '\\' && i + 1 < cmd.length) cur += cmd[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && cmd[i - 1] !== '<') {
      const m = /^<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/.exec(cmd.slice(i));
      if (m !== null) {
        heredocs.push({ end: m[3]!, dash: m[1] === '-', run: SHELLS.has(commandOf(shellWords(cur.trim()))?.name ?? '') });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    const split = (c === '&' && cmd[i + 1] === '&') || (c === '|' && !cur.endsWith('>')) || c === ';' || c === '\n';
    if (!split) {
      cur += c;
      continue;
    }
    out.push(cur);
    cur = '';
    if ((c === '&' || c === '|') && cmd[i + 1] === c) i++;
    if (c !== '\n') continue;
    // Each heredoc opened on that line takes the lines up to its delimiter.
    for (const h of heredocs.splice(0)) {
      const body: string[] = [];
      while (i + 1 < cmd.length) {
        const nl = cmd.indexOf('\n', i + 1);
        const line = cmd.slice(i + 1, nl === -1 ? cmd.length : nl);
        i = nl === -1 ? cmd.length : nl;
        if ((h.dash ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === h.end) break;
        body.push(line);
      }
      if (h.run) out.push(...statements(body.join('\n')));
    }
  }
  out.push(cur);
  return out;
}

/** Words that stand in front of the real command without being it. */
const WRAPPERS: ReadonlySet<string> = new Set(['sudo', 'time', 'nohup', 'exec', 'env', 'command', 'builtin']);

const CD: ReadonlySet<string> = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);
/** Leading words of a statement that are not its command. */
const LEADERS: ReadonlySet<string> = new Set(['do', 'then', 'else', 'elif', '{', '!', 'xargs']);
/** The command word (lower case, no folder, no `.exe`) and its arguments; null for an empty statement. */
function commandOf(words: readonly string[]): { name: string; args: string[] } | null {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!.replace(/^\(+/, '');
    if (w === '' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w) || LEADERS.has(w)) {
      i++;
      if (w === 'xargs') while (i < words.length && words[i]!.startsWith('-')) i++;
      continue;
    }
    break;
  }
  if (i >= words.length) return null;
  const raw = words[i]!.replace(/^\(+/, '');
  const name = raw.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  return { name, args: words.slice(i + 1) };
}

/** Where each `>` / `>>` of a statement writes; quoted text is never a redirect. */
function redirectTargets(segment: string): string[] {
  const quoted: string[] = [];
  const masked = segment.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => `\u0000${quoted.push(m.slice(1, -1)) - 1}\u0000`);
  const out: string[] = [];
  for (const m of masked.matchAll(/(?:^|[^<>&\-=\w])(?:\d|&)?>>?\|?\s*([^\s;&|<>]+)/g)) {
    const t = m[1]!.replace(/\u0000(\d+)\u0000/g, (_s, n: string) => quoted[Number(n)] ?? '');
    if (/^(?:&\d?|\/dev\/null|nul|\$null)$/i.test(t)) continue;
    out.push(t);
  }
  return out;
}

/** git's own options, the subcommand and what follows it. */
function gitParts(args: readonly string[]): { dir: string | null; sub: string; rest: string[] } | null {
  let dir: string | null = null;
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === '-C') {
      dir = args[i + 1] ?? null;
      i += 2;
    } else if (a === '-c') i += 2;
    else if (a.startsWith('--work-tree=')) {
      dir = a.slice('--work-tree='.length);
      i++;
    } else if (a.startsWith('-')) i++;
    else break;
  }
  if (i >= args.length) return null;
  return { dir, sub: args[i]!, rest: args.slice(i + 1) };
}

/** The value of the first of `names` (case-insensitive): `-Destination x`, `-t x`, `--target-directory=x`. */
function valueOf(args: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.toLowerCase();
    for (const n of names) {
      if (a === n) return args[i + 1];
      if (a.startsWith(`${n}=`) || a.startsWith(`${n}:`)) return args[i]!.slice(n.length + 1);
    }
  }
  return undefined;
}

/** Values glued to options (`--prefix=/x`, `-Path:C:\x`) and the word after a PowerShell `-Path`-like option. */
function optionValues(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const glued = /^-{1,2}[\w.-]+[=:](.+)$/.exec(a);
    if (glued !== null) out.push(glued[1]!);
    else if (/^-(?:path|literalpath|filepath|destination|target)$/i.test(a) && args[i + 1] !== undefined) out.push(args[i + 1]!);
  }
  return out;
}

/**
 * The paths `cmd` names inside `folder`, or everything it names once it has
 * moved in there -- what policy.ts refuses for Senka's own state in a session
 * that works with the app (measured 2026-11-21: `cd <senka> && grep -rl <id>
 * state` ran 10 minutes over every session's log). Every word is read as a
 * path from the folder the command is in by then, so `cd` and a relative
 * `state` are seen. Best-effort like the rest of this file: a path built at
 * run time is not.
 */
export function reachesInto(cmd: string, folder: string, opts: WhereOptions): string[] {
  const keyOpts: KeyOptions = { platform: opts.platform ?? process.platform, home: opts.home };
  const root = pathKey(folder, opts.cwd, keyOpts);
  let cwd = pathKey(opts.cwd, opts.cwd, keyOpts);
  const out = new Set<string>();
  for (const segment of statements(cmd.replace(/(?:\\|`|\^)\r?\n/g, ' '))) {
    const words = shellWords(segment.trim());
    const head = commandOf(words);
    if (head !== null && SHELLS.has(head.name)) {
      const inner = valueOf(head.args, ['-c', '-command', '/c']);
      if (inner !== undefined) for (const k of reachesInto(inner, folder, { ...opts, cwd })) out.add(k);
    }
    for (const word of words) {
      const w = word.replace(/^\d*[<>]+/, '').replace(/^\(+/, '').replace(/[;,)&|]+$/, '').replace(/^-{1,2}[\w.-]+[=:]/, '');
      if (w === '' || w.includes('://') || w.includes('\n')) continue;
      const k = pathKey(w, cwd, keyOpts);
      if (underKey(root, k)) out.add(k);
    }
    if (head !== null && CD.has(head.name)) {
      const to = head.args.find((a) => !a.startsWith('-'));
      if (to !== undefined && to !== '-') cwd = pathKey(to, cwd, keyOpts);
    }
  }
  return [...out].sort();
}

/** Commands that delete what they name: a folder takes everything under it. */
const REMOVERS: ReadonlySet<string> = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'shred', 'unlink', 'rimraf', 'trash']);
/** Commands that move what they name away; the last word is where it goes. */
const MOVERS: ReadonlySet<string> = new Set(['mv', 'move', 'move-item', 'mi', 'ren', 'rename-item']);
/** Commands that overwrite or empty the files they name. */
const OVERWRITERS: ReadonlySet<string> = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc', 'truncate', 'tee']);
const COPIERS: ReadonlySet<string> = new Set(['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy']);
const INTERPRETERS: ReadonlySet<string> = new Set(['python', 'python3', 'py', 'node', 'deno', 'bun', 'perl', 'ruby']);
/** Inline code (`python -c`, `node -e`) that deletes or moves files. */
const INLINE_DELETES = /rmtree|\brmSync|rmdirSync|unlinkSync|renameSync|\bos\.(?:remove|unlink|rename|replace|rmdir|removedirs)\b|\.(?:unlink|rmdir)\(|\bunlink\(|Remove-Item/;
/** Inline code that writes a file. */
const INLINE_WRITES = /writeFile|appendFile|copyFile|cpSync|\bopen\([^)]*,\s*['"][wax]b?\+?['"]|shutil\.(?:copy|move)|\.write_(?:text|bytes)\(/;

export interface StoreOptions extends WhereOptions {
  /** The secret stores themselves (files or folders), in any spelling. */
  readonly stores: readonly string[];
  /** Whether a key names a store by its NAME alone (policy.ts looksSecret, env files excepted). */
  readonly isStore: (key: string) => boolean;
}

/** A glob segment as a whole-name pattern; case-folded like keys on Windows. */
function globRe(seg: string, platform: NodeJS.Platform): RegExp {
  const body = seg.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`, platform === 'win32' ? 'i' : '');
}

/**
 * The paths `cmd` would delete, move away or overwrite that ARE a secret store
 * or HOLD one (a parent folder, a junction to it, a glob that matches it), as
 * keys. Empty when it touches none.
 *
 * Measured by where the words land on the disk, never by the text: `rm -rf
 * ~/.claude`, `cd ~ && rm -rf .claude`, `rm -rf /c/Users/X/.CLAUDE/*` and a
 * junction pointing at `.claude` are one target. A delete is judged WIDE (the
 * target, anything under it, or the folder it sits in is a store); an
 * overwrite or a copy's destination NARROW (the target is a store or inside
 * one), so `cp a ~/.claude/` stays free.
 */
export function storeHits(cmd: string, opts: StoreOptions): string[] {
  const platform = opts.platform ?? process.platform;
  const keyOpts: KeyOptions = { platform, home: opts.home };
  const stores = opts.stores.map((s) => pathKey(s, opts.cwd, keyOpts));
  const vars = new Map<string, string>();
  let cwd = pathKey(opts.cwd, opts.cwd, keyOpts);
  const out = new Set<string>();

  /** `$NAME`, `${NAME}`, `$env:NAME`, `%NAME%` from this command's own assignments or the environment; unknown ones stay as written. */
  const expand = (w: string): string =>
    w.replace(/\$env:(\w+)|\$\{(\w+)\}|\$(\w+)|%(\w+)%/gi, (m: string, a?: string, b?: string, c?: string, d?: string) => {
      const name = (a ?? b ?? c ?? d)!;
      if (/^(?:HOME|USERPROFILE)$/i.test(name)) return opts.home;
      return vars.get(name) ?? process.env[name] ?? m;
    });
  const word = (raw: string): string | null => {
    const w = expand(raw.replace(/^\d*[<>]+/, '').replace(/^\(+/, '').replace(/[;,)&|]+$/, ''));
    if (w === '' || w.includes('://') || /^(?:nul|\$null|&\d?)$/i.test(w)) return null;
    // A Git Bash `/tmp/x` is the msys root, never a store; `/c/...` is a drive.
    if (platform === 'win32' && w.startsWith('/') && !/^\/[A-Za-z]\/./.test(w)) return null;
    return w;
  };
  const key = (w: string): string | null => {
    try {
      return pathKey(w, cwd, keyOpts);
    } catch {
      return null;
    }
  };
  const wide = (raw: string): void => {
    const w = word(raw);
    if (w === null) return;
    const g = /[*?[]/.exec(w);
    if (g !== null) {
      // `dir/pat*`: a store whose first name under `dir` matches `pat`, or a `dir` that is itself in a store.
      const cut = Math.max(w.lastIndexOf('/', g.index), w.lastIndexOf('\\', g.index));
      const dir = key(cut === -1 ? '.' : w.slice(0, cut) || '/');
      if (dir === null) return;
      const re = globRe(w.slice(cut + 1).split(/[\\/]/)[0]!, platform);
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      const named = key(w);
      if (stores.some((s) => underKey(s, dir) || (s.startsWith(prefix) && re.test(s.slice(prefix.length).split('/')[0]!))) || (named !== null && opts.isStore(named))) {
        out.add(named ?? dir);
      }
      return;
    }
    const k = key(w);
    if (k !== null && (stores.some((s) => underKey(k, s) || underKey(s, k)) || opts.isStore(k))) out.add(k);
  };
  const narrow = (raw: string): void => {
    const w = word(raw);
    const k = w === null ? null : key(w);
    if (k !== null && (stores.some((s) => underKey(s, k)) || opts.isStore(k))) out.add(k);
  };
  const assign = (words: readonly string[]): void => {
    for (const w of words) {
      const m = /^([A-Za-z_]\w*)=(.*)$/.exec(w);
      if (m !== null) vars.set(m[1]!, expand(m[2]!));
    }
  };

  // A line continuation (bash `\`, PowerShell backtick, cmd `^`) is one command, not a path named `\`.
  for (const segment of statements(cmd.replace(/(?:\\|`|\^)\r?\n/g, ' '))) {
    const words = shellWords(segment.trim());
    for (const r of redirectTargets(segment)) narrow(r);
    const head = commandOf(words);
    if (head === null) {
      assign(words);
      continue;
    }
    const { name, args } = head;
    // A cmd switch (`del /s`, `rd /q`) is not a path.
    const bare = args.filter((a) => !a.startsWith('-') && !(platform === 'win32' && /^\/[A-Za-z?]{1,4}$/.test(a)));
    if (name === 'export' || name === 'set') {
      assign(args);
      continue;
    }
    if (CD.has(name)) {
      const to = bare[0];
      const w = to === undefined || to === '-' ? null : word(to);
      const k = w === null ? null : key(w);
      if (k !== null) cwd = k;
      continue;
    }
    if (SHELLS.has(name)) {
      // Everything after the flag: `cmd /c rd /s /q x` is several words, `bash -c "..."` one.
      const at = args.findIndex((a) => /^(?:-c|-command|\/c)$/i.test(a));
      const rest = args.slice(at + 1);
      const inner = rest.length === 1 ? rest[0]! : rest.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
      if (at !== -1 && inner !== '') for (const k of storeHits(inner, { ...opts, cwd })) out.add(k);
      continue;
    }
    if (REMOVERS.has(name)) {
      for (const a of bare) wide(a);
      for (const v of optionValues(args)) wide(v);
      continue;
    }
    if (MOVERS.has(name)) {
      for (const a of bare.slice(0, -1)) wide(a);
      if (bare.length > 0) narrow(bare[bare.length - 1]!);
      continue;
    }
    if (OVERWRITERS.has(name) || ((name === 'sed' || name === 'perl') && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a)))) {
      for (const a of bare) narrow(a);
      for (const v of optionValues(args)) narrow(v);
      continue;
    }
    if (COPIERS.has(name)) {
      const dest = valueOf(args, ['-destination', '--target-directory', '-t']) ?? (name === 'robocopy' ? bare[1] : bare[bare.length - 1]);
      // robocopy /MIR and /PURGE delete whatever the destination holds that the source does not.
      if (dest !== undefined) (name === 'robocopy' && args.some((a) => /^\/(?:mir|purge)$/i.test(a)) ? wide : narrow)(dest);
      continue;
    }
    if (name === 'find' && args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir')) {
      wide(bare[0] ?? '.');
      continue;
    }
    if (name === 'git') {
      // `git clean -x` deletes ignored files, and every store here is ignored.
      const g = gitParts(args);
      if (g !== null && g.sub === 'clean' && g.rest.some((a) => /^-[a-zA-Z]*[xX]/.test(a))) wide(g.dir ?? '.');
      continue;
    }
    if (INTERPRETERS.has(name)) {
      const del = INLINE_DELETES.test(segment);
      if (!del && !INLINE_WRITES.test(segment)) continue;
      // shortcut: only string literals in the inline code are read; a path joined at run time is not.
      for (const m of segment.matchAll(/['"]([^'"\s]{2,})['"]/g)) (del ? wide : narrow)(m[1]!);
    }
  }
  return [...out].sort();
}
