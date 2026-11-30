// PreToolUse hook for the Kimi Code CLI, in the step's own Kimi home (kimi-live.ts).
//
// The agent file admits Senka's MCP tools and, when the conversation carries
// pictures, Kimi's own ReadMediaFile: the CLI takes no image on stdin, so a
// pasted picture reaches Kimi as a file it opens -- agy's view_file pattern
// (agy.ts). This hook is the line on what it may open: EXACTLY one of the files
// Senka wrote for the step (argv[2], a JSON list of paths), decided by
// agy-gate-lib.mjs as agy's are. Every other tool of Kimi's own is denied.
// Measured 2026-11-01 on Kimi Code 2.3.1: payload { tool_name, tool_input }
// on stdin; exit 2 blocks and the model reads stderr as the tool's result.
//
// Fails CLOSED: unreadable input or list, any other argument, any exception.
import { readFileSync } from 'node:fs';
import { isListedMedia } from './agy-gate-lib.mjs';

/** Also in kimi-live.ts (KIMI_GATE_REFUSAL): parseKimi accepts an unlisted read only when it was refused with these words. */
const REFUSAL = "Only the attachment files Senka listed may be opened with ReadMediaFile; use Senka's tools for everything else.";
const ARGS = new Set(['path', 'region', 'full_resolution']);

let ok = false;
try {
  const e = JSON.parse(readFileSync(0, 'utf8'));
  const input = e.tool_input ?? {};
  ok =
    e.tool_name === 'ReadMediaFile' &&
    Object.keys(input).every((k) => ARGS.has(k)) &&
    isListedMedia(input.path, readFileSync(process.argv[2], 'utf8'));
} catch {
  ok = false;
}
if (!ok) {
  process.stderr.write(REFUSAL);
  process.exit(2);
}
