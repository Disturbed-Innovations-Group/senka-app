/**
 * Desktop hands: screenshot, mouse, keyboard, windows.
 *
 * Built-in tools, each with its own name, rather than commands through
 * `bash`: policy.decide sees `click` as `click`, and can ask about it, refuse
 * it in plan mode, or (Phase 3) auto-approve it -- none of which it could do
 * to a PowerShell one-liner hidden inside a shell string.
 *
 * One scripts/desktop.ps1 stays running (`serve`): a JSON line in, a JSON line
 * out, one at a time, so an action costs no PowerShell start. It is killed when
 * it hangs or is aborted, and ends by itself when the daemon does (stdin
 * closes). It holds the brake: Esc twice stops the hands, a real mouse move
 * pauses them, and SEND/PAY/DELETE/INSTALL wait for a real click
 * (desktop-guard.ts).
 *
 * Windows only. Elsewhere the tools are not offered at all (see tools.ts),
 * and a call that arrives anyway -- replayed history -- is refused by name.
 */

import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ToolDefinition, ToolResult } from './tools.ts';
import { clickNeedsYes, keyNeedsYes, type Element } from './desktop-guard.ts';

/** Where the helper lives, resolved from this file rather than from cwd. */
const HELPER = fileURLToPath(new URL('../scripts/desktop.ps1', import.meta.url));

/**
 * A desktop action is quick; one that is not is stuck. Short on purpose: a
 * hung helper holds the whole turn.
 */
const DESKTOP_TIMEOUT_MS = 30_000;
/** The confirmation window closes itself after 60 s; this only catches a hung one. */
const CONFIRM_TIMEOUT_MS = 75_000;
/** An idle helper is let go, hooks and all. */
const IDLE_MS = 5 * 60_000;

const screenProp = { type: 'integer', description: 'Monitor: 0 primary (default), 1, 2... others' } as const;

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
      'Capture a screen (the primary one unless `screen` says otherwise) and return it as an image. Take one before clicking: every desktop coordinate is a pixel in the latest screenshot. (Aim verified at 100% display scaling only.) The desktop tools move the person\'s real mouse and keyboard, so they cannot use the computer meanwhile: when the job can be done without the screen -- PowerShell/COM through bash (e.g. Outlook mail via the Outlook.Application COM object), an API, or the built-in browser -- do it that way, in the background, and click only when there is no such route.',
    parameters: { type: 'object', properties: { screen: screenProp } },
  },
  {
    name: 'click',
    description: 'Click at a point in the latest screenshot, or on a control by its `name` (give x and y only when it has none). Send, pay, delete and install wait for the person to confirm.',
    parameters: {
      type: 'object',
      properties: {
        ...xy,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean', description: 'Double-click' },
        name: { type: 'string', description: "The control's visible name, e.g. \"Save\"" },
        window: { type: 'string', description: 'With name: part of the window title; default the window in front' },
        screen: screenProp,
      },
    },
  },
  {
    name: 'mouse_move',
    description: 'Move the pointer without clicking, e.g. to hover.',
    parameters: { type: 'object', properties: { ...xy, screen: screenProp }, required: ['x', 'y'] },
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
      properties: { dy: { type: 'integer' }, dx: { type: 'integer' }, ...xy, screen: screenProp },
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

interface Running {
  readonly child: ChildProcess;
  answer: ((h: Helper) => void) | null;
  idle: NodeJS.Timeout | null;
}

let running: Running | null = null;
let queue: Promise<unknown> = Promise.resolve();
const stopListeners = new Set<() => void>();

/** Told when the owner presses Esc twice while the hands are running. */
export function onOwnerStop(listener: () => void): () => void {
  stopListeners.add(listener);
  return () => stopListeners.delete(listener);
}

/** A new message from the owner lifts a stop or a pause. */
export function resumeDesktop(): void {
  if (running !== null) void callHelper({ action: 'resume' });
}

export function closeDesktopHelper(): void {
  if (running?.idle) clearTimeout(running.idle);
  running?.child.kill();
  running = null;
}

function start(): Running {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER, 'serve'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const r: Running = { child, answer: null, idle: null };
  let trouble = '';
  child.stderr?.on('data', (d) => (trouble = (trouble + String(d)).slice(-800)));
  child.stdin?.on('error', () => {});
  createInterface({ input: child.stdout! }).on('line', (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      trouble = (trouble + line).slice(-800);
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;
    if ((parsed as { event?: unknown }).event === 'stop') {
      for (const l of stopListeners) l();
      return;
    }
    r.answer?.(parsed as Helper);
  });
  const gone = (why: string): void => {
    if (running === r) running = null;
    r.answer?.({ ok: false, error: `desktop helper gave no answer (${why}): ${trouble}` });
  };
  child.on('error', (e) => gone(e.message));
  child.on('exit', (code) => gone(`exit ${String(code)}`));
  // It must never keep the daemon (or a test) alive on its own.
  child.unref();
  for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as { unref?: () => void } | null)?.unref?.();
  return r;
}

function send(request: Record<string, unknown>, signal?: AbortSignal): Promise<Helper> {
  if (signal?.aborted) return Promise.resolve({ ok: false, error: 'desktop helper aborted' });
  const r = (running ??= start());
  if (r.idle) clearTimeout(r.idle);
  const limit = request['action'] === 'confirm' ? CONFIRM_TIMEOUT_MS : DESKTOP_TIMEOUT_MS;
  return new Promise((resolve) => {
    const done = (h: Helper): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      r.answer = null;
      r.idle = setTimeout(() => running === r && closeDesktopHelper(), IDLE_MS);
      r.idle.unref();
      resolve(h);
    };
    const drop = (why: string): void => {
      done({ ok: false, error: why });
      r.child.kill();
      if (running === r) running = null;
    };
    const abort = (): void => drop('desktop helper aborted');
    const timer = setTimeout(() => drop(`desktop helper timed out after ${limit / 1000} s`), limit);
    signal?.addEventListener('abort', abort, { once: true });
    r.answer = done;
    r.child.stdin?.write(`${JSON.stringify(request)}\n`);
  });
}

/**
 * Run one helper action. Exported for tests, which need the `cursor` action
 * that no worker is offered.
 */
export function callHelper(request: Record<string, unknown>, signal?: AbortSignal): Promise<Helper> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'desktop control is only available on Windows' });
  }
  const next = queue.then(() => send(request, signal));
  queue = next;
  return next;
}

/** Ask what is there; an answer that did not come is "unknown", which asks. */
async function probe(at: Record<string, unknown>, signal?: AbortSignal): Promise<Element | null> {
  const h = await callHelper({ action: 'probe', ...at }, signal);
  const e = h.ok === true ? (h['element'] as Partial<Element> | null | undefined) : null;
  if (e === null || e === undefined) return null;
  return { name: String(e.name ?? ''), type: String(e.type ?? ''), window: String(e.window ?? '') };
}

/**
 * The owner's yes before SEND, PAY, DELETE or INSTALL. Null when the action may
 * go ahead; otherwise why it did not.
 */
async function gate(req: Record<string, unknown>, signal?: AbortSignal): Promise<string | null> {
  let at: Record<string, unknown> = {};
  let decide: (el: Element | null) => string | null;
  if (req['action'] === 'click') {
    at = { x: req['x'], y: req['y'], ...(req['screen'] !== undefined ? { screen: req['screen'] } : {}) };
    decide = clickNeedsYes;
  } else if (req['action'] === 'key') {
    const combo = String(req['combo']);
    if (!/enter|return|space|del|backspace|alt\s*\+\s*s/i.test(combo)) return null;
    decide = (el) => keyNeedsYes(combo, el);
  } else if (req['action'] === 'type' && String(req['text']).includes('\n')) {
    decide = (el) => keyNeedsYes('enter', el);
  } else return null;

  const before = await probe(at, signal);
  const why = decide(before);
  if (why === null) return null;
  const where = before?.window ? `\nProzor: ${before.window.slice(0, 120)}` : '';
  const text = req['action'] === 'type' ? `\nTekst: ${String(req['text']).slice(0, 200)}` : '';
  const h = await callHelper({ action: 'confirm', text: `Senka hoće: ${why}.${where}${text}` }, signal);
  if (h.ok !== true || h['confirmed'] !== true) return `not done: the person did not confirm (${why}). Do not try another way; ask them.`;
  const after = await probe(at, signal);
  if (JSON.stringify(after) !== JSON.stringify(before)) return 'not done: the screen changed while the person was confirming. Look again, then ask again.';
  return null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Only the fields each action takes are forwarded, after type checks. The
 * model writes the input; the helper should never see a field nobody vetted.
 */
function request(tool: string, input: Readonly<Record<string, unknown>>): Record<string, unknown> | string {
  const screen = input['screen'] === undefined ? undefined : num(input['screen']);
  if (screen === null || (screen !== undefined && (!Number.isInteger(screen) || screen < 0))) return 'screen must be 0, 1, 2...';
  const on = screen === undefined ? {} : { screen };
  const x = num(input['x']);
  const y = num(input['y']);
  switch (tool) {
    case 'screenshot':
      return { action: tool, ...on };
    case 'list_windows':
      return { action: tool };
    case 'mouse_move':
      if (x === null || y === null) return 'x and y must be numbers';
      return { action: tool, x, y, ...on };
    case 'click': {
      const name = typeof input['name'] === 'string' && input['name'].trim() !== '' ? input['name'] : undefined;
      if (name === undefined && (x === null || y === null)) return 'x and y must be numbers (or give the control name)';
      const button = input['button'] ?? 'left';
      if (button !== 'left' && button !== 'right' && button !== 'middle') return 'button must be left, right or middle';
      const find = name === undefined ? {} : { name, ...(typeof input['window'] === 'string' ? { window: input['window'] } : {}) };
      return { action: tool, x, y, button, double: input['double'] === true, ...find, ...on };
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
      return { action: tool, dx, dy, ...(x !== null && y !== null ? { x, y } : {}), ...on };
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
  let pressed = '';

  if (typeof req['name'] === 'string') {
    const found = await callHelper({ action: 'find', name: req['name'], ...(req['window'] !== undefined ? { window: req['window'] } : {}), ...(req['screen'] !== undefined ? { screen: req['screen'] } : {}) }, signal);
    if (found.ok !== true) return { ok: false, error: found.error ?? 'the control was not found' };
    req['x'] = found['x'];
    req['y'] = found['y'];
    // A name can match by a part of it: the answer says what was really pressed.
    if (typeof found['label'] === 'string') pressed = ` on ${String(found['kind'] ?? 'control')} "${found['label']}"`;
  }
  const refused = await gate(req, signal);
  if (refused !== null) return { ok: false, error: refused };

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
      return { ok: true, content: `${tool} done${pressed}${into}` };
  }
}
