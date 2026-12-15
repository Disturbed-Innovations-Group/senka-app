// A node:test reporter that records what failed, as JSON, to
// $PROOF_TEST_FAILURES_FILE -- and does nothing when that is not set:
//   { "files": ["<abs path>", ...], "pass": <n>, "fail": <n> }
//
// Both proofs set it -- scripts/proof.ps1 (commit gate) and the machine's hook
// proof (~/.claude/hooks/proof.ps1, which the merge orchestrator runs) -- so they
// can re-run ONLY the failed files once, via `npm run test:rerun -- <files>`: the
// full suite had 1-3 failures per run, each time in a different file, each
// passing alone (measured 2026-10-06/07, 1 green run in 11). The console output
// stays the spec reporter's; this one only records.
//
// A failure with no file is recorded as "?" -- a path no tree holds -- so the
// proof refuses the rerun rather than re-running a subset and calling it green.
// The rerun is recorded the same way, and only a rerun that ran tests (pass > 0)
// and failed none (fail 0) counts as green: an exit code alone could be a run of
// nothing.
import { writeFileSync } from 'node:fs';

export default async function* failedFiles(source) {
  const files = new Set();
  let pass = 0;
  let fail = 0;
  for await (const event of source) {
    if (event.type === 'test:pass') pass++;
    // A failing `todo` test leaves node's own run green: not a failure here either.
    if (event.type === 'test:fail' && (event.data?.todo === undefined || event.data.todo === false)) {
      fail++;
      files.add(event.data?.file || '?');
    }
  }
  const out = process.env.PROOF_TEST_FAILURES_FILE;
  if (out) writeFileSync(out, JSON.stringify({ files: [...files], pass, fail }), 'utf8');
}
