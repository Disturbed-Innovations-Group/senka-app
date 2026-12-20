// Is the Fly senka-heavy fallback unused long enough to turn off? (src/fly-idle.ts)
//   node --experimental-strip-types scripts/fly-idle-check.ts --since <YYYY-MM-DD the 2nd OVH slot went live>
// Exit 0 = 7 full days in a row with 0 Fly starts; 1 = not yet; 2 = cannot judge.
// It only reports: turning Fly off stays a separate step.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { flyIdleVerdict } from '../src/fly-idle.ts';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const since = arg('--since');
if (!since || !/^\d{4}-\d{2}-\d{2}$/.test(since)) { console.error('usage: fly-idle-check.ts --since YYYY-MM-DD [--file <heavy-usage.jsonl>]'); process.exit(2); }
const explicitFile = arg('--file');
if (process.argv.includes('--file') && (!explicitFile || explicitFile.startsWith('--'))) {
  console.error('--file requires a usage log path');
  process.exit(2);
}
const file = explicitFile ?? join(homedir(), '.claude', 'state', 'heavy-usage.jsonl');
// remote-run.ps1 writes `day` in the PC's local date, so today is local too.
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
let lines: string[] = [];
try {
  lines = readFileSync(file, 'utf8').split(/\r?\n/);
} catch (e) {
  if (explicitFile !== undefined || (e as NodeJS.ErrnoException).code !== 'ENOENT') {
    console.error(`Cannot read the usage log: ${(e as Error).message}`);
    process.exit(2);
  }
}
const v = flyIdleVerdict(lines, { today, since });
for (const d of v.days) console.log(`${d.day}  Fly starts: ${d.starts}`);
console.log(v.ready ? 'READY: 7 full days with 0 Fly starts -- the Fly fallback can be turned off' : `NOT YET: ${v.reason}`);
process.exit(v.ready ? 0 : 1);
