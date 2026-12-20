// A node:test reporter that records what happened to each test FILE, as JSON,
// to $SENKA_CHECK_RECORD_FILE -- and does nothing when that is not set:
//   { "files": { "src/x.test.ts": { "ms": 1234, "pass": 3, "fail": 0, "skips": ["a test name"] } } }
//
// scripts/check.mjs reads it for three things the exit code cannot give:
//   * how long each file took (ms: its own process, start to end), which is
//     what the next check's estimate and its split between computers use;
//   * a verdict per file, so a part run on the second computer is green only
//     for the files it really ran;
//   * the tests a file skipped, so a test that skips itself on Linux is run
//     again on Windows instead of nowhere (scripts/remote-skips.txt).
// The console output stays the spec reporter's; this one only records.
import { writeFileSync } from 'node:fs';
import { basename, relative, sep } from 'node:path';

export default async function* checkRecord(source) {
  const files = new Map();
  for await (const event of source) {
    const d = event.data;
    if (!d?.file) continue;
    const rel = relative(process.cwd(), d.file).split(sep).join('/');
    let f = files.get(rel);
    if (f === undefined) {
      f = { ms: 0, pass: 0, fail: 0, skips: [] };
      files.set(rel, f);
    }
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      if (event.type === 'test:pass') f.pass++;
      else if (d.todo === undefined || d.todo === false) f.fail++;
      if (d.skip !== undefined && d.skip !== false) f.skips.push(String(d.name ?? '?'));
    } else if (event.type === 'test:complete' && d.nesting === 0 && typeof d.name === 'string' && basename(d.name) === basename(d.file)) {
      // The file's own entry: its whole process, start-up included.
      f.ms = Math.max(f.ms, Math.round(d.details?.duration_ms ?? 0));
    } else if (event.type === 'test:summary') {
      // Per file where the runner gives one (Node 22.12+); without the start-up.
      f.ms = Math.max(f.ms, Math.round(d.duration_ms ?? 0));
    }
  }
  const out = process.env.SENKA_CHECK_RECORD_FILE;
  if (out) writeFileSync(out, JSON.stringify({ files: Object.fromEntries(files) }), 'utf8');
}
