/**
 * Visual work is not done until the person can SEE it (owner, 2026-12-02: "ne
 * možeš da uradiš nešto i da mi kažeš uradio sam, a da mi ne daš prikaz").
 *
 * Every visual job -- a 3D scene, images, video, how a screen looks -- names at
 * `done` what changed and the picture that shows it, and Senka checks each one:
 * newer than the last save of what it shows, opened after it was made, and on a
 * page published after it. Work that is not visual is never asked for anything.
 *
 * shortcut: Senka cannot tell WHICH room changed, so whether the list covers the
 * request is the reviewer's question (supervisor.ts); files a shell command
 * edits are not seen as screen work, only the write and edit tools.
 */
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { filesSince } from './downloads.ts';
import { mediaKind } from './media-links.ts';
import { canonicalPath } from './worktree.ts';

const SLACK_MS = 2_000;
/** Files a 3D program saves. */
const SCENE = /\.(blend|c4d|max|ma|mb|usdz?|fbx|glb|gltf|umap|uasset)$/i;
/** Files that decide how a screen looks; tests, scratch and dependencies are not. */
const SCREEN = /\.(css|scss|less|html?|tsx|jsx|vue|svelte)$|(?:^|\/)web\/.*\.m?js$/i;
const NOT_SCREEN = /\.(test|spec)\.[a-z]+$|(?:^|\/)(\.scratch|node_modules|downloads|dist)\//i;
/** A 3D program being RUN, not merely named in a search. */
const SCENE_RUN = /(?:^|[\s;&|"'\\/])(?:blender(?:\.exe)?["']?\s+(?:-|["']?[^\s"']*\.blend)|c4dpy(?:\.exe)?["']?\s+\S|unrealeditor(?:-cmd)?(?:\.exe)?["']?\s+\S)/i;
const SCENE_MCP = /(?:^|__)(?:blender|c4d|cinema4d|unreal)\w*__/i;
const LOOKS_ONLY = /__(?:get|list|read|search|describe|find)_?\w*$/i;
const APP_MAKES = /__(?:generate|edit|upscale|animate)_(?:image|video|model|3d)\w*$|__generate_3d\w*$/i;

/** What one run did that could be seen. Filled as its calls succeed. */
export class VisualWork {
  /** Screen files written by the write and edit tools. */
  readonly screen = new Set<string>();
  /** A 3D program was driven, or the app made a picture. */
  scene = false;
  app = false;
  /** Addresses an app's tools answered with: the only ones that may stand for a picture. */
  readonly answered = new Set<string>();
  /** When each local picture was opened. */
  readonly opened = new Map<string, number>();
  /** Every page published: when, and the pictures on it (canonical paths or addresses). */
  readonly pages: { readonly at: number; readonly images: ReadonlySet<string> }[] = [];

  /** One call that succeeded. `dir` is the folder it ran in. */
  saw(name: string, input: unknown, dir: string, said = '', now: number = Date.now()): void {
    const o = (input ?? {}) as Record<string, unknown>;
    const path = typeof o['path'] === 'string' ? o['path'] : '';
    if (name.includes('__')) for (const m of said.matchAll(/https:\/\/[^\s"'`<>\)\]]+/g)) this.answered.add(m[0]);
    if ((name === 'write' || name === 'edit') && path !== '') {
      const p = path.replaceAll('\\', '/');
      if (SCREEN.test(p) && !NOT_SCREEN.test(p)) this.screen.add(resolve(dir, path));
    } else if (name === 'view_media' && path !== '') this.opened.set(canonicalPath(resolve(dir, path)), now);
    else if (name === 'browser_screenshot') {
      // Saved into downloads and returned as an image in the same answer: made and seen.
      const saved = /^Saved: (.+)$/m.exec(said)?.[1];
      if (saved !== undefined) this.opened.set(canonicalPath(saved.trim()), now);
    } else if ((name === 'bash' || name === 'powershell' || name === 'bg_start') && SCENE_RUN.test(String(o['command'] ?? ''))) this.scene = true;
    else if (SCENE_MCP.test(name) && !LOOKS_ONLY.test(name)) this.scene = true;
    else if (APP_MAKES.test(name) || (/__run_in_copilot$/.test(name) && o['renders'] === true)) this.app = true;
  }

  /** publish_page's answer: `images` are the pictures its gallery carries. */
  published(answer: string, now: number = Date.now()): void {
    try {
      const images = (JSON.parse(answer) as { images?: unknown }).images;
      if (!Array.isArray(images)) return;
      this.pages.push({ at: now, images: new Set(images.filter((x): x is string => typeof x === 'string').map((x) => (isUrl(x) ? x : canonicalPath(x)))) });
    } catch {
      // Not a page's JSON answer: no pictures.
    }
  }
}

const isUrl = (s: string): boolean => /^https?:\/\//i.test(s);

export interface VisualVerdict {
  /** This run did visual work that has to be shown. */
  readonly visual: boolean;
  /** What is missing; empty when it is shown, or when the work is not visual. */
  readonly missing: readonly string[];
  /** The worker's reason that nothing visible changed, for the reviewer. */
  readonly noChange?: string;
}

/**
 * The verdict at `done` (or at an ending without one: `input` null).
 * `dirs` are the session's downloads folders, `sinceMs` when the run began.
 */
export async function visualVerdict(w: VisualWork, input: unknown, dirs: readonly string[], sinceMs: number): Promise<VisualVerdict> {
  const saved = (await Promise.all(dirs.map((d) => filesSince(d, sinceMs)))).flat();
  const pictures = saved.filter((f) => ['image', 'video'].includes(mediaKind(`http://x/${encodeURIComponent(basename(f))}`)));
  const scenes = saved.filter((f) => SCENE.test(f));
  const o = (input ?? {}) as { visual?: unknown; noVisualChange?: unknown; scene?: unknown };
  if (typeof o.scene === 'string' && o.scene.trim() !== '' && isAbsolute(o.scene)) scenes.push(o.scene);
  const made = pictures.length > 0 || scenes.length > 0 || w.app;
  if (!made && w.screen.size === 0 && !w.scene) return { visual: false, missing: [] };
  // A run that only looked at a scene, or edited a screen file nobody will see differently, says so; the reviewer reads the reason.
  if (!made && typeof o.noVisualChange === 'string' && o.noVisualChange.trim() !== '') return { visual: false, missing: [], noChange: o.noVisualChange.trim() };

  const list = Array.isArray(o.visual) ? (o.visual as { what?: unknown; image?: unknown }[]) : [];
  if (list.length === 0) return { visual: true, missing: ['`visual` names nothing: give one entry per thing that changed, `{what, image}`'] };
  const times = await Promise.all([...scenes, ...w.screen].map(async (f) => (await stat(f).catch(() => null))?.mtimeMs ?? 0));
  const lastSave = Math.max(0, ...times);
  const roots = dirs.map((d) => `${canonicalPath(d)}/`);
  const missing: string[] = [];
  for (const [i, e] of list.entries()) {
    const what = typeof e?.what === 'string' ? e.what.trim() : '';
    const image = typeof e?.image === 'string' ? e.image.trim() : '';
    const name = what === '' ? `visual[${i}]` : what;
    if (what === '') missing.push(`${name}: say what changed (\`what\`)`);
    if (image === '') {
      missing.push(`${name}: no \`image\``);
      continue;
    }
    if (isUrl(image)) {
      if (!w.answered.has(image)) missing.push(`${name}: ${image} is not an address the app returned in this run`);
      if (!w.pages.some((p) => p.images.has(image))) missing.push(`${name}: ${image} is not on a published page`);
      continue;
    }
    const st = isAbsolute(image) ? await stat(image).catch(() => null) : null;
    if (st === null || !st.isFile() || st.size === 0) {
      missing.push(`${name}: ${image} is not a file on disk (absolute path)`);
      continue;
    }
    const key = canonicalPath(image);
    if (!roots.some((r) => key.startsWith(r))) missing.push(`${name}: ${image} is outside this session's downloads folder, so it is not shown in Media -- copy it there`);
    if (st.mtimeMs < lastSave - SLACK_MS) missing.push(`${name}: ${image} is OLDER than the last save of what it shows -- make it again`);
    if ((w.opened.get(key) ?? 0) < st.mtimeMs - SLACK_MS) missing.push(`${name}: ${image} was not opened with view_media after it was made`);
    if (!w.pages.some((p) => p.at >= st.mtimeMs - SLACK_MS && p.images.has(key))) missing.push(`${name}: ${image} is not on a page published after it was made (publish_page with \`gallery\`)`);
  }
  return { visual: true, missing };
}

/** The send-back, with exactly what is missing. */
export function visualMessage(missing: readonly string[]): string {
  return [
    'NOT DONE. This is visual work (a 3D scene, images, video or how a screen looks), and it is not done until the person can see it. Missing:',
    ...missing.map((m) => `- ${m}`),
    'Render or capture what changed into your downloads folder, open each picture with view_media, publish one page for this work with publish_page and its `gallery` (same id again = a new version), and call done with `visual`: [{what, image}]. Only when nothing anyone can see changed: `noVisualChange` with the reason.',
  ].join('\n');
}

/** The line put on the report of a run that ended without showing its work. */
export function visualOpenLine(missing: readonly string[], serbian: boolean): string {
  const n = missing.length;
  return serbian ? `Nije završeno: prikaz urađenog nije potpun (nedostaje ${n}). Spisak je na stranici sesije.` : `Not finished: what was done is not fully shown (${n} missing). The list is on the session page.`;
}
