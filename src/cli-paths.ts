/**
 * Where the subscription CLIs live on a Mac (and any other non-Windows system).
 *
 * Windows keeps its own spelling in cli-command.ts and accounts.ts, unchanged:
 * npm's global folder is %APPDATA%\npm there. Everywhere else npm installs
 * globals under the PREFIX of the node that runs it -- <prefix>/lib/node_modules,
 * with launchers in <prefix>/bin -- and that prefix is where `node` itself sits:
 * /opt/homebrew (Homebrew on Apple silicon), /usr/local (the nodejs.org
 * installer, Homebrew on Intel), ~/.nvm/versions/node/<v> (nvm). So it is read
 * from process.execPath, which is right for all three without asking a shell.
 * A person with a custom `npm config prefix` sets SENKA_NPM_ROOT (or the
 * per-tool overrides SENKA_CLAUDE_BIN / SENKA_CODEX_JS).
 *
 * Claude's own installer (`curl -fsSL https://claude.ai/install.sh | bash`)
 * puts the binary at ~/.local/bin/claude, outside npm -- so that is looked for
 * first, and npm's launcher is the fallback.
 *
 * Paths only. Whether the file is there is decided by availability-worker,
 * which reports "not installed" by name.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface PosixCliPaths {
  readonly claude: string;
  readonly codexJs: string;
  readonly geminiJs: string;
  readonly agy: string;
  readonly kimiJs: string;
  readonly dshJs: string;
}

export function posixCliPaths(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  exists: (p: string) => boolean = existsSync,
): PosixCliPaths {
  const home = env['HOME'] ?? '';
  const binDir = dirname(execPath);
  const npmRoot = env['SENKA_NPM_ROOT'] ?? join(dirname(binDir), 'lib', 'node_modules');
  const localClaude = join(home, '.local', 'bin', 'claude');
  return {
    claude: home !== '' && exists(localClaude) ? localClaude : join(binDir, 'claude'),
    codexJs: join(npmRoot, '@openai', 'codex', 'bin', 'codex.js'),
    geminiJs: join(npmRoot, '@google', 'gemini-cli', 'bundle', 'gemini.js'),
    agy: join(home, '.local', 'bin', 'agy'),
    kimiJs: join(npmRoot, '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'),
    dshJs: join(home, '.local', 'share', 'senka', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  };
}
