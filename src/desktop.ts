/**
 * Desktop hands: screenshot, mouse, keyboard, windows.
 *
 * Built-in tools, each with its own name, rather than commands through
 * `bash`: policy.decide sees `click` as `click`, and can ask about it, refuse
 * it in plan mode, or (Phase 3) auto-approve it -- none of which it could do
 * to a PowerShell one-liner hidden inside a shell string.
 *
 * Each call is one run of scripts/desktop.ps1 with the request as JSON on
 * stdin, through proc.ts, so the brake from Phase 1 applies here too: a
 * helper that hangs is killed with its whole tree.
 *
 * Windows only. Elsewhere the tools are not offered at all (see tools.ts),
 * and a call that arrives anyway -- replayed history -- is refused by name.
 */

import { fileURLToPath } from 'node:url';
import type { ToolDefinition, ToolResult } from './tools.ts';
import { runProcess, killedMessage } from './proc.ts';

/** Where the helper lives, resolved from this file rather than from cwd. */
const HELPER = fileURLToPath(new URL('../scripts/desktop.ps1', import.meta.url));

/**
 * A desktop action is quick; one that is not is stuck. Short on purpose: a
 * hung helper holds the whole turn.
 */
const DESKTOP_TIMEOUT_MS = 30_000;

const xy = {
  x: { type: 'number', description: 'Horizontal pixel in the latest screenshot' },
  y: { type: 'number', description: 'Vertical pixel in the latest screenshot' },
} as const;

/**
 * The definitions. Descriptions are short because every built-in is sent on
 * every call; the coordinate rule is stated once, on screenshot, and repeated
 * only as "in the latest screenshot". So is the rule about the person: the
 * hands move the one real mouse and keyboard, so while they run the person
 * cannot use the computer (owner, 2026-10-11: a worker reading mail by
 * clicking through Outlook took the machine from them). A route with no
 * screen -- PowerShell/COM, an API, the built-in browser -- runs in the
 * background and is preferred whenever one exists.
 */
export const DESKTOP_TOOL_DEFS: readonly ToolDefinition[] = [
  {
    name: 'screenshot',
    description:
      'Capture the primary screen and return it as an image. Take one before clicking: every desktop coordinate is a pixel in the latest screenshot. (Aim verified at 100% display scaling only.) The desktop tools move the person\'s real mouse and keyboard, so they cannot use the computer meanwhile: when the job can be done without the screen -- PowerShell/COM through bash (e.g. Outlook mail via the Outlook.Application COM object), an API, or the built-in browser -- do it that way, in the background, and click only when there is no such route.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'click',
    description: 'Click at a point in the latest screenshot.',
    parameters: {
      type: 'object',
      properties: {
        ...xy,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean', description: 'Double-click' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'mouse_move',
    description: 'Move the pointer without clicking, e.g. to hover.',
    parameters: { type: 'object', properties: { ...xy }, required: ['x', 'y'] },
  },
  {
    name: 'type',
    description: 'Type text into the focused window. Newlines press Enter.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'key',
    description: 'Press a key or combination, e.g. "enter", "ctrl+s", "alt+tab", "ctrl+shift+t".',
    parameters: { type: 'object', properties: { combo: { type: 'string' } }, required: ['combo'] },
  },
  {
    name: 'scroll',
    description: 'Scroll by notches. Positive dy scrolls down, positive dx right. Optionally at a point first.',
    parameters: {
      type: 'object',
      properties: { dy: { type: 'integer' }, dx: { type: 'integer' }, ...xy },
    },
  },
  {
    name: 'list_windows',
    description: 'List visible top-level windows by title.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'focus_window',
    description: 'Bring to the front the first visible window whose title contains the given text.',
    parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
  },
];

type Helper = Record<string, unknown> & { ok?: boolean; error?: string };

/**
 * Run one helper action. Exported for tests, which need the `cursor` action
 * that no worker is offered.
 */
export async function callHelper(request: Record<string, unknown>, signal?: AbortSignal): Promise<Helper> {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'desktop control is only available on Windows' };
  }
  const out = await runProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER],
    {
      stdin: JSON.stringify(request),
      timeoutMs: DESKTOP_TIMEOUT_MS,
      ...(signal !== undefined ? { signal } : {}),
    },
  );

  const killed = killedMessage(out, DESKTOP_TIMEOUT_MS);
  if (killed !== null) return { ok: false, error: `desktop helper ${killed}` };

  let parsed: unknown;
  try {
    parsed = JSON.parse(out.stdout.toString('utf8'));
  } catch {
    // Not JSON means the helper died before answering -- a parse error in the
    // script, or PowerShell itself missing. Its own words are the evidence.
    return { ok: false, error: `desktop helper gave no answer (exit ${out.code}): ${out.text.slice(0, 800)}` };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { ok: false, error: `desktop helper answered with ${typeof parsed}` };
  }
  const h = parsed as Helper;
  // The exit code and the answer must agree. A zero exit with ok:false, or
  // the reverse, is a helper bug -- reported, never resolved in either
  // direction by guessing.
  if ((out.code === 0) !== (h.ok === true)) {
    return { ok: false, error: `desktop helper contradicted itself (exit ${out.code}, ok ${String(h.ok)}): ${h.error ?? ''}` };
  }
  return h;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Only the fields each action takes are forwarded, after type checks. The
 * model writes the input; the helper should never see a field nobody vetted.
 */
function request(tool: string, input: Readonly<Record<string, unknown>>): Record<string, unknown> | string {
  const x = num(input['x']);
  const y = num(input['y']);
  switch (tool) {
    case 'screenshot':
    case 'list_windows':
      return { action: tool };
    case 'mouse_move':
      if (x === null || y === null) return 'x and y must be numbers';
      return { action: tool, x, y };
    case 'click': {
      if (x === null || y === null) return 'x and y must be numbers';
      const button = input['button'] ?? 'left';
      if (button !== 'left' && button !== 'right' && button !== 'middle') return 'button must be left, right or middle';
      return { action: tool, x, y, button, double: input['double'] === true };
    }
    case 'type': {
      const text = input['text'];
      if (typeof text !== 'string' || text === '') return 'text must be a non-empty string';
      return { action: tool, text };
    }
    case 'key': {
      const combo = input['combo'];
      if (typeof combo !== 'string' || combo.trim() === '') return 'combo must be a non-empty string';
      return { action: tool, combo };
    }
    case 'scroll': {
      const dx = input['dx'] === undefined ? 0 : num(input['dx']);
      const dy = input['dy'] === undefined ? 0 : num(input['dy']);
      if (dx === null || dy === null || !Number.isInteger(dx) || !Number.isInteger(dy)) return 'dx and dy must be integers';
      if (dx === 0 && dy === 0) return 'dx or dy must be non-zero';
      if (Math.abs(dx) > 50 || Math.abs(dy) > 50) return 'scroll at most 50 notches at a time';
      if ((x === null) !== (y === null)) return 'give both x and y, or neither';
      return { action: tool, dx, dy, ...(x !== null && y !== null ? { x, y } : {}) };
    }
    case 'focus_window': {
      const title = input['title'];
      if (typeof title !== 'string' || title.trim() === '') return 'title must be a non-empty string';
      return { action: tool, title };
    }
    default:
      return `not a desktop tool: ${tool}`;
  }
}

/** Execute a desktop tool. Policy has already been consulted by the caller. */
export async function runDesktop(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const req = request(tool, input);
  if (typeof req === 'string') return { ok: false, error: req };

  const h = await callHelper(req, signal);
  if (h.ok !== true) return { ok: false, error: h.error ?? 'desktop helper failed without saying why' };

  // Input actions name the window that actually received the input. Focus
  // can move between the approval and the event -- a notification, the
  // person's own click -- and "typed 12 characters" into the wrong app must
  // not read like success into the right one.
  const target = h['target'] as { title?: unknown; pid?: unknown } | undefined;
  const into =
    target !== undefined && target !== null && typeof target === 'object'
      ? ` -> window "${String(target.title)}" [pid ${String(target.pid)}]`
      : '';

  switch (tool) {
    case 'screenshot': {
      if (typeof h['png'] !== 'string' || h['png'] === '') return { ok: false, error: 'screenshot came back empty' };
      // The model aims every click by these numbers. A size that did not come
      // back is a failure, never "undefinedxundefined".
      for (const k of ['width', 'height', 'physicalWidth', 'physicalHeight']) {
        if (typeof h[k] !== 'number') return { ok: false, error: `screenshot answer is missing ${k}` };
      }
      return {
        ok: true,
        content:
          `Screenshot of the primary screen, ${String(h['width'])}x${String(h['height'])} pixels ` +
          `(physical ${String(h['physicalWidth'])}x${String(h['physicalHeight'])}). ` +
          'Coordinates for click, mouse_move and scroll are pixels in this image.',
        images: [{ mime: 'image/png', base64: h['png'] }],
      };
    }
    case 'list_windows': {
      // Not an array is a malformed answer, not an empty desktop.
      if (!Array.isArray(h['windows'])) return { ok: false, error: 'window list came back malformed' };
      const wins = h['windows'] as { title?: unknown; pid?: unknown }[];
      return {
        ok: true,
        content: wins.length === 0 ? '(no visible windows)' : wins.map((w) => `${String(w.title)}  [pid ${String(w.pid)}]`).join('\n'),
      };
    }
    case 'focus_window':
      return { ok: true, content: `focused: ${String(h['title'])}` };
    case 'type':
      return { ok: true, content: `typed ${String(h['characters'])} characters${into}` };
    default:
      return { ok: true, content: `${tool} done${into}` };
  }
}
