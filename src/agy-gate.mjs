// PreToolUse hook for the Antigravity CLI (agy), in Senka's own agy profile.
//
// agy always hands its model ~57 built-in tools (run_command, view_file,
// search_web, browser_*, invoke_subagent, ...) and no flag or agent setting
// removes them (measured 2026-09-24: `tools: []` and `tools: [finish]` in an
// agent file left all 57 in place). Permission rules do not cover every one --
// search_web, invoke_subagent and schedule ran with every rule set to deny.
// This hook sees EVERY tool call before it runs, so it is the one place that
// can refuse them all. Measured 2026-10-02: it runs BEFORE agy's permission
// rules, and since then it is also the only guard on file reads (agy.ts).
//
// Allowed (agy-gate-lib.mjs decides):
//   - call_mcp_tool on the "senka" server -- Senka's own tools, which the
//     capture server only records (agy-capture-mcp.mjs);
//   - view_file on a path that is EXACTLY one of the media files Senka wrote
//     for this step (SENKA_AGY_MEDIA, a JSON list of absolute paths). agy's
//     stdin takes text only, so a pasted picture or video reaches Gemini only
//     as a file it opens; nothing else on disk is readable.
// Everything else is denied, with a reason the model reads: measured, it
// switches to Senka's tool on the next step instead of guessing an answer.
//
// Every decision is also written to SENKA_AGY_GATE_LOG, so Senka can PROVE the
// gate ran for each tool step rather than infer it from the absence of trouble.
//
// Fails CLOSED: unreadable input, a missing or empty media list, a path that
// does not resolve, or any exception at all is a deny.
import { appendFileSync } from 'node:fs';
import { decide } from './agy-gate-lib.mjs';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let d;
  try {
    d = decide(raw, process.env.SENKA_AGY_MEDIA);
  } catch {
    // Still a deny -- logged under the tool's own name, so Senka's count of
    // decisions points at the right tool rather than at an empty one.
    let name = '';
    try {
      name = String(JSON.parse(raw)?.toolCall?.name ?? '');
    } catch {
      name = '';
    }
    d = { name, server: '', ok: false };
  }
  const log = process.env.SENKA_AGY_GATE_LOG;
  if (log) {
    try {
      appendFileSync(log, `${JSON.stringify({ name: d.name, server: d.server, ...(d.path !== undefined ? { path: d.path } : {}), decision: d.ok ? 'allow' : 'deny' })}\n`, 'utf8');
    } catch {
      // The decision still stands; Senka refuses the step when a tool step has
      // no logged decision, so a lost line cannot turn into a pass.
    }
  }
  process.stdout.write(
    JSON.stringify(
      d.ok
        ? { decision: 'allow' }
        : {
            decision: 'deny',
            reason:
              (d.name === 'search_web' ? 'For web search use Senka’s web_search if offered. ' :
                d.name === 'read_url_content' ? 'For reading this page use Senka’s fetch if offered. ' : '') +
              `Tool ${d.name || '(unnamed)'} is disabled here. You have no tools of your own: the only tools are Senka's, ` +
              'called through call_mcp_tool with server "senka" (and view_file, only on the media files named in the conversation). ' +
              'Use them, and never state a result you have not received.',
          },
    ),
  );
});
