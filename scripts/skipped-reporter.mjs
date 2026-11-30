// A node:test reporter that records every SKIPPED test, as JSON, to
// $RUN_TESTS_SKIPS_FILE -- and does nothing when that is not set:
//   { "skips": [{ "file": "src/x.test.ts", "name": "...", "reason": "..." }, ...] }
//
// Why (2026-10-09): the split suite runs most files on Linux. A test that skips
// itself there (`skip: process.platform !== 'win32'`, "DPAPI not available")
// would then run NOWHERE -- its file is green on Linux and never reaches the PC.
// scripts/run-tests.mjs reads this record after a `remote` run and refuses green
// when a skip is not on scripts/remote-skips.txt.
import { writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

export default async function* skippedTests(source) {
  const skips = [];
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const skip = event.data?.skip;
    if (skip === undefined || skip === false) continue;
    const file = event.data?.file ? relative(process.cwd(), event.data.file).split(sep).join('/') : '?';
    skips.push({ file, name: String(event.data?.name ?? '?'), reason: typeof skip === 'string' ? skip : '' });
  }
  const out = process.env.RUN_TESTS_SKIPS_FILE;
  if (out) writeFileSync(out, JSON.stringify({ skips }), 'utf8');
}
