/**
 * The values a worker's `secrets.ps1 run -Keys ...` is about to inject, learned
 * BEFORE the command runs, so the redactor can hide them in whatever it prints.
 *
 * The redactor (providers.ts useKnownSecrets) knew only the daemon's own store
 * and its environment. A key the daemon was not started with -- measured
 * 2026-10-24: SENKA_SUPABASE_ACCESS_TOKEN -- reached a worker through `run` and
 * was protected by nothing but policy.ts printsSecretValue, a match on the shape
 * of the command that a new spelling slips past (TODO -405). Learning the value
 * first makes any literal printing of it come out as REDACTED, whatever the
 * spelling. An encoded print (base64, slices) is still policy.ts's to catch.
 *
 * The value is fetched through the same `secrets.ps1 run`, into a child that
 * writes it to a pipe this process reads. It is never logged, never returned,
 * and never written anywhere: it goes straight to useKnownSecrets.
 *
 * Fails CLOSED, and never throws: a run whose keys cannot be named, or a key
 * whose value cannot be learned, means the command is not run.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useKnownSecrets } from './providers.ts';

/** One `secrets.ps1 run` found in a command: the script it names and the keys it asks for. */
export interface RunRequest {
  readonly script: string;
  readonly keys: readonly string[];
}

const DEFAULT_SCRIPT = join(homedir(), '.claude', 'scripts', 'secrets.ps1');

/** The same floor as providers.ts useKnownSecrets: a shorter value is never redacted. */
const MIN_REDACTED_LENGTH = 8;

const NAME = /^[A-Za-z_]\w*$/;

/**
 * Every `secrets.ps1 run` in a command, or the reason the command must not run.
 *
 * Read per statement (`;`, `&&`, `||`, `|`, newline), so a second run in the
 * same command is learned too. A statement counts when it says `run` and
 * `-Keys` next to the script, a renamed `.ps1`, or a script held in a variable
 * (`& $s run ...`): a copy of the script still opens the same vault. The path
 * is used only when it literally names secrets.ps1; anything else is the
 * owner's script. A -Keys that cannot be read as names -- a variable, an
 * expression -- refuses the command: "nothing to learn" there would be fail-open.
 */
export function runRequests(cmd: string, cwd: string): readonly RunRequest[] | { readonly refuse: string } {
  const out: RunRequest[] = [];
  const flat = cmd.replace(/`\r?\n/g, ' ');
  for (const statement of flat.split(/;|&&|\|\||\||\r?\n/)) {
    const verb = /(?:^|[\s"'(])run\b|-Verb[:\s]+["']?run\b/i.exec(statement);
    if (verb === null) continue;
    // Only the script's own words: after the run's ` -- ` or -Command they are
    // the child's. Cut AFTER the verb -- an outer `powershell -Command "& ... run"`
    // carries a -Command of its own before it.
    const after = statement.slice(verb.index);
    const cut = after.search(/\s--\s|\s-Command\s/i);
    const ours = statement.slice(0, verb.index) + (cut === -1 ? after : after.slice(0, cut));
    const keysAt = /-Keys\b:?\s*/i.exec(ours);
    if (keysAt === null) continue;
    const names = /secr[\w*?-]*\.ps1\b/i.test(ours) || /\.ps1\b/i.test(ours) || /&\s*[$(]/.test(ours);
    if (!names) continue;

    const raw = ours.slice(keysAt.index + keysAt[0].length).match(/^(@\([^)]*\)|(?:["']?[\w$]+["']?\s*,\s*)*["']?[\w$]+["']?)/)?.[1] ?? '';
    const keys = raw.replace(/^@\(|\)$/g, '').split(/[\s,"']+/).filter((s) => s !== '');
    if (keys.length === 0 || !keys.every((k) => NAME.test(k))) {
      return { refuse: `Senka could not tell which keys this secrets.ps1 run injects (-Keys ${raw === '' ? 'without a value' : 'is not a list of names'}), so it could not hide them; the command was not run. Name the keys literally: -Keys NAME[,NAME].` };
    }

    const literal = /([^\s"'&;|()]*secrets\.ps1)\b/i.exec(ours)?.[1];
    let script = DEFAULT_SCRIPT;
    if (literal !== undefined && !/[*?$]/.test(literal)) {
      script = /^~[\\/]/.test(literal) ? resolve(homedir(), literal.slice(2)) : isAbsolute(literal) ? literal : resolve(cwd, literal);
    }
    out.push({ script, keys: [...new Set(keys)] });
  }
  return out;
}

/** The first run in a command, for callers that only ask "is there one" (tests). */
export function runRequest(cmd: string, cwd: string): RunRequest | null {
  const all = runRequests(cmd, cwd);
  return 'refuse' in all ? null : (all[0] ?? null);
}

/** Runs the script for one key and returns what the child wrote. Injected in tests. */
export type LearnExec = (
  script: string,
  key: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{ readonly code: number | null; readonly stdout: string }>;

// The child prints the one variable it was given, as JSON, and nothing else.
const PRINT_ONE = fileURLToPath(new URL('./secret-learn-child.mjs', import.meta.url));

const defaultExec: LearnExec = (script, key, timeoutMs, signal) =>
  new Promise((done) => {
    // No `--`: under -File PowerShell binds it as a parameter named '' ("ambiguous",
    // measured 2026-10-25); the child's words fall through to -Command positionally.
    const child = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, 'run', '-Keys', key, process.execPath, PRINT_ONE, key],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...(signal !== undefined ? { signal } : {}) },
    );
    let out = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      done({ code: null, stdout: '' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout: out });
    });
  });

/** How long one key may take; the vault decrypts in well under a second. */
export const LEARN_TIMEOUT_MS = 30_000;

/**
 * Learn the keys a command's `secrets.ps1 run` will inject. Null when there is
 * nothing to learn or every key was learned; otherwise the reason the command
 * must not run. The reason names keys and paths, never values. Never rejects.
 */
export async function learnRunSecrets(cmd: string, cwd: string, exec: LearnExec = defaultExec, signal?: AbortSignal): Promise<string | null> {
  try {
    const reqs = runRequests(cmd, cwd);
    if ('refuse' in reqs) return reqs.refuse;
    const failed: string[] = [];
    const short: string[] = [];
    for (const req of reqs) {
      if (!existsSync(req.script)) return `secrets.ps1 is not at ${req.script}, so this run would fail anyway; the owner's script is ${DEFAULT_SCRIPT}. The command was not run.`;
      for (const key of req.keys) {
        if (signal?.aborted === true) return 'Stopped before the secrets.ps1 run could start; the command was not run.';
        const { code, stdout } = await exec(req.script, key, LEARN_TIMEOUT_MS, signal);
        // The script prints its own banner ("Running with 1 secret(s) injected")
        // on the same pipe: the child's JSON is the last line.
        const last = stdout.trim().split(/\r?\n/).pop() ?? '';
        let value: unknown = null;
        try {
          value = JSON.parse(last);
        } catch {
          value = null;
        }
        if (code !== 0 || typeof value !== 'string' || value === '') failed.push(key);
        else if (value.length < MIN_REDACTED_LENGTH) short.push(key);
        else useKnownSecrets([value]);
      }
    }
    if (failed.length > 0) {
      return `Senka could not learn ${failed.join(', ')} before this secrets.ps1 run, so it could not hide the value if the command printed it; the command was not run. Check the name with secrets.ps1 list.`;
    }
    if (short.length > 0) {
      return `${short.join(', ')} is shorter than ${MIN_REDACTED_LENGTH} characters, too short to hide reliably in output; the command was not run.`;
    }
    return null;
  } catch (e) {
    // A spawn that throws, or anything unforeseen: refused, never a dead turn.
    return `Senka could not learn the keys of this secrets.ps1 run (${(e as Error).name}); the command was not run.`;
  }
}
