// Repeatable backfill preview: the rail builds this same index on read, without rewriting logs.
import { Store } from '../src/state.ts';
import { readFile } from 'node:fs/promises';

const [root, query = '#microphone', limit = '5'] = process.argv.slice(2);
if (!root || !/^#[\p{L}0-9-]+$/u.test(query) || !/^\d+$/.test(limit)) {
  throw new Error('Usage: node scripts/session-tags.mjs <state directory> [#tag] [sample size]');
}
const rows = await new Store(root).list(true);
const sample = rows.slice(0, Number(limit));
for (const row of sample) console.log(row.title.slice(0, 65), row.autoTags);
console.log('Total, with tags, with 3-6:', rows.length, rows.filter(r => r.autoTags.length).length, rows.filter(r => r.autoTags.length >= 3).length);

// Exercise the actual panel predicate on the sample, with completed sessions visible.
const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.indexOf('  function ' + name + '(');
  if (start < 0) throw new Error('Missing ' + name);
  return source.slice(start, source.indexOf('\n  }', start) + 4);
}
const filter = new Function('state', 'localStorage', 'key', extract('repoKey') + extract('filterSessions') + '; return filterSessions;')(
  { personal: { tags: {} } }, { getItem: () => '1' }, String);
console.log(query, filter(sample, query, '').map(r => r.title));
