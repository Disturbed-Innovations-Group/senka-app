// Live probe: one tiny task in the box on Kimi or DeepSeek, each in its own CLI.
// reference: secrets.ps1 run -Keys DEEPSEEK_API_KEY -- node --experimental-strip-types scripts/probe-box-own-cli.mjs deepseek
//            secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node --experimental-strip-types scripts/probe-box-own-cli.mjs kimi
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deepseekBoxCredential, kimiBoxCredential, runBox } from '../src/box-runner.ts';

const vendor = process.argv[2];
const cred = vendor === 'kimi' ? kimiBoxCredential(process.env) : vendor === 'deepseek' ? deepseekBoxCredential(process.env) : null;
if (cred === null) {
  console.log(`no credential for "${vendor}" in env`);
  process.exit(3);
}
const repo = mkdtempSync(join(tmpdir(), 'box-own-repo-'));
const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
g('init', '-q', '-b', 'main');
writeFileSync(join(repo, 'README.md'), '# probe\n');
g('add', 'README.md');
g('-c', 'user.email=p@p', '-c', 'user.name=p', 'commit', '-q', '-m', 'init');
const r = await runBox({
  worktree: repo,
  stateDir: mkdtempSync(join(tmpdir(), 'box-own-state-')),
  task: 'Create a file named hello.txt whose only content is the line: hi from the box. Then run `cat hello.txt` and answer with its content.',
  system: 'You are a worker in an isolated container. Do exactly the task.',
  credential: cred,
  timeoutMs: 8 * 60_000,
  onEvent: (d) => console.log('event:', d),
});
console.log(JSON.stringify(r, null, 1));
console.log(g('log', '--oneline', '-3'));
console.log(g('show', '--stat', '--oneline', 'HEAD'));
