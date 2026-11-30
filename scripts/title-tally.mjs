/**
 * Print every live session's id and resolved title, one per line.
 *
 * Exists to be run BEFORE and AFTER the title work and diffed. A change in
 * this output that nobody asked for is the failure mode: 45 logs written by
 * earlier versions of the daemon must keep resolving to exactly the titles
 * they resolve to today.
 *
 * Reads through the real store rather than parsing the files here, so the
 * tally measures what the daemon would serve, not what a second parser thinks
 * the bytes mean.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/state.ts';

const root = process.argv[2] ?? join(homedir(), 'fable-os', 'state');
const rows = await new Store(root).list();

for (const { id, title } of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
  console.log(`${id}\t${JSON.stringify(title)}`);
}
console.log(`# ${rows.length} sessions`);
