// Is the Fly senka-heavy fallback unused long enough to turn off? (src/fly-idle.ts)
//   node --experimental-strip-types scripts/fly-idle-check.ts --since <YYYY-MM-DD the 2nd OVH slot went live>
// Exit 0 = 7 full days in a row with 0 Fly starts; 1 = not yet; 2 = cannot judge.
// It only reports: turning Fly off stays a separate step.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { flyIdleVerdict } from '../src/fly-idle.ts';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const since = arg('--since');
if (!since || !/^\d{4}-\d{2}-\d{2}$/.test(since)) { console.error('usage: fly-idle-check.ts --since YYYY-MM-DD [--file <heavy-usage.jsonl>]'); process.exit(2); }
const file = arg('--file') ?? join(homedir(), '.claude', 'state', 'heavy-usage.jsonl');
// remote-run.ps1 writes `day` in the PC's local date, so today is local too.
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
const v = flyIdleVerdict(lines, { today, since });
for (const d of v.days) console.log(`${d.day}  Fly starts: ${d.starts}`);
console.log(v.ready ? 'READY: 7 full days with 0 Fly starts -- the Fly fallback can be turned off' : `NOT YET: ${v.reason}`);
process.exit(v.ready ? 0 : 1);
