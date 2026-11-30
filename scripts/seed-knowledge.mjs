#!/usr/bin/env node
/**
 * The Mac (and any non-Windows) twin of seed-knowledge.ps1: give a person the
 * notes Senka works with -- an Obsidian vault, a TODO list and a starting set of
 * rules -- their OWN, empty, in the shape Senka expects.
 *
 * Same contract as the PowerShell one, line for line:
 *   - copies kit/vault -> ~/Documents/Obsidian/Vault and kit/claude -> ~/.claude,
 *     FILE BY FILE, only where the file does not exist yet; never overwrites,
 *     never merges;
 *   - creates the vault folders Daily, Inbox, Projects, Archive;
 *   - prints one line per file: "created <path>", "kept <path>" or
 *     "failed <path>: <why>"; exits 0 when nothing failed, 1 otherwise.
 *
 * The vault path is the one the daemon hard-codes (homedir/Documents/Obsidian/
 * Vault). Bytes are copied, so the kit's UTF-8 with LF arrives unchanged.
 *
 * Usage: node scripts/seed-knowledge.mjs [--home <dir>] [--kit <dir>]
 */
import { constants, copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const here = dirname(fileURLToPath(import.meta.url));
const home = arg('--home', homedir());
const kit = resolve(arg('--kit', join(here, '..', 'kit')));

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

let failed = 0;
try {
  if (!home) throw new Error('no home folder');
  const vault = join(home, 'Documents', 'Obsidian', 'Vault');
  const targets = [
    { from: join(kit, 'vault'), to: vault },
    { from: join(kit, 'claude'), to: join(home, '.claude') },
  ];
  for (const t of targets) {
    if (!isDir(t.from)) {
      console.log(`failed ${t.from}: kit folder missing`);
      failed++;
      continue;
    }
    for (const f of walk(t.from)) {
      const rel = relative(t.from, f);
      if (rel.startsWith('..') || rel.startsWith(sep)) {
        console.log(`failed ${f}: outside the kit folder ${t.from}`);
        failed++;
        continue;
      }
      const dest = join(t.to, rel);
      try {
        if (isDir(dest)) throw new Error('exists but is a folder');
        if (isFile(dest)) {
          console.log(`kept ${dest}`);
          continue;
        }
        mkdirSync(dirname(dest), { recursive: true });
        try {
          // COPYFILE_EXCL: a file that appears between the check and the copy
          // is the person's, and stays.
          copyFileSync(f, dest, constants.COPYFILE_EXCL);
        } catch (e) {
          if (e && e.code === 'EEXIST') {
            console.log(`kept ${dest}`);
            continue;
          }
          throw e;
        }
        console.log(`created ${dest}`);
      } catch (e) {
        console.log(`failed ${dest}: ${e instanceof Error ? e.message : String(e)}`);
        failed++;
      }
    }
  }
  for (const d of ['Daily', 'Inbox', 'Projects', 'Archive']) {
    const p = join(vault, d);
    try {
      if (!isDir(p)) {
        mkdirSync(p, { recursive: true });
        console.log(`created ${p}`);
      }
    } catch (e) {
      console.log(`failed ${p}: ${e instanceof Error ? e.message : String(e)}`);
      failed++;
    }
  }
} catch (e) {
  console.log(`failed seed-knowledge: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
process.exit(failed > 0 ? 1 : 0);
