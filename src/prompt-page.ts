/**
 * The prompt page: one published approval preview per folder of the app the
 * Copilot bridge answers (`prompt-<folder id>`, written by prompt-editor).
 * Its shared data is the ONE package being reviewed: append-only prompt
 * versions plus the ordered media refs that will travel with the chosen one.
 * The app's Copilot turns feed the same record through the bridge's observe
 * hook, so the generator and preview cannot silently keep different prompts
 * or reference inventories.
 *
 * Pure: the daemon reads the page's data, asks this what to merge, and merges
 * by top-level key. The page itself writes only `sendRequest`; edits arrive
 * from the chat as a new version and complete refs list.
 */

export const PROMPT_PAGE_PREFIX = 'prompt-';

/** The page id for a folder, or null when the id is not one the app hands out (a UUID). */
export function promptPageId(folderId: unknown): string | null {
  return typeof folderId === 'string' && /^[0-9a-f-]{8,57}$/i.test(folderId) ? `${PROMPT_PAGE_PREFIX}${folderId.toLowerCase()}` : null;
}

export interface PromptVersion {
  readonly n: number;
  readonly text: string;
  readonly at: string;
  /** Who wrote it: Senka on the computer, the person typing in the generator, the Copilot's answer there, or the person editing on the page. */
  readonly from: 'senka' | 'generator' | 'copilot' | 'person';
  readonly note?: string;
}

/** The versions a page's data holds, by n; anything malformed is left out. */
export function promptVersions(data: unknown): PromptVersion[] {
  const list = data !== null && typeof data === 'object' ? (data as { versions?: unknown }).versions : undefined;
  if (!Array.isArray(list)) return [];
  return list
    .filter((v): v is PromptVersion => v !== null && typeof v === 'object' && typeof (v as PromptVersion).n === 'number' && typeof (v as PromptVersion).text === 'string')
    .sort((a, b) => a.n - b.n);
}

/**
 * What one Copilot turn adds to the record: the generator's prompt as the
 * person had it when they asked (typed by hand, or left by an earlier
 * answer), then the prompt the answer set. Each only when it differs from the
 * latest text on the page -- a chat about the model or an element adds
 * nothing. Null: nothing to merge.
 */
export function versionsFromTurn(
  data: unknown,
  currentState: unknown,
  actions: readonly unknown[],
  at: string,
  /** The Copilot's answer: its first lines become the version's note, the short "what this is" the page shows. */
  reply?: string,
): { readonly versions: readonly PromptVersion[]; readonly current: number } | null {
  const versions = promptVersions(data);
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  const typed = text(currentState !== null && typeof currentState === 'object' ? (currentState as { prompt?: unknown }).prompt : undefined);
  const set = actions.findLast((a): a is { readonly text: string } => {
    const r = a !== null && typeof a === 'object' ? (a as { type?: unknown; text?: unknown }) : null;
    return r !== null && (r.type === 'set_prompt' || r.type === 'set_prompt_verbatim') && text(r.text) !== null;
  });
  const added: PromptVersion[] = [];
  const latest = (): PromptVersion | undefined => added.at(-1) ?? versions.at(-1);
  const same = (a: string, b: string | undefined): boolean => b !== undefined && a.trim() === b.trim();
  if (typed !== null && !same(typed, latest()?.text)) added.push({ n: (latest()?.n ?? 0) + 1, text: typed, at, from: 'generator' });
  const note = typeof reply === 'string' ? reply.trim().replace(/\s+/g, ' ').slice(0, 280) : '';
  if (set !== undefined && !same(set.text, latest()?.text)) added.push({ n: (latest()?.n ?? 0) + 1, text: set.text, at, from: 'copilot', ...(note !== '' ? { note } : {}) });
  const last = added.at(-1);
  if (last === undefined) return null;
  return { versions: [...versions, ...added], current: last.n };
}

export interface PromptRef {
  readonly tag: string;
  readonly url: string;
  readonly thumb: string;
  readonly role: string;
  readonly type: 'image' | 'video';
  /** `generator`: the generator already holds it (it came with a Copilot turn), so a send does not attach it again. */
  readonly from: string;
}

const thumbOf = (url: string): string => (/imagekit\.io/i.test(url) && !url.includes('?') ? `${url}?tr=w-240` : url);

/**
 * The page's references after a Copilot turn. Pending refs chosen in the chat
 * remain; refs marked as generator-owned exactly mirror the generator's current
 * inventory, including removals. A matching tag becomes generator-owned so the
 * send path cannot attach the same file twice. Null: nothing changed.
 */
export function refsFromTurn(data: unknown, media: readonly { readonly url: string; readonly tag: string; readonly kind: 'image' | 'video' }[]): PromptRef[] | null {
  const raw = data !== null && typeof data === 'object' ? (data as { refs?: unknown }).refs : undefined;
  const refs = (Array.isArray(raw) ? raw : []).filter((r): r is PromptRef => r !== null && typeof r === 'object' && typeof (r as PromptRef).tag === 'string');
  const tags = new Set(media.map((m) => m.tag));
  const out = [
    ...refs.filter((r) => r.from !== 'generator' && !tags.has(r.tag)),
    ...media.map((m): PromptRef => {
      const old = refs.find((r) => r.tag === m.tag);
      return { tag: m.tag, url: m.url, thumb: thumbOf(m.url), role: old?.role ?? '', type: m.kind, from: 'generator' };
    }),
  ];
  const same = refs.length === out.length && refs.every((ref, i) => {
    const next = out[i];
    return next !== undefined && ref.tag === next.tag && ref.url === next.url && ref.thumb === next.thumb && ref.role === next.role && ref.type === next.type && ref.from === next.from;
  });
  return same ? null : out;
}

/** A send the page asked for (its "Pošalji" button), as `sendRequest` in the data. */
export interface PromptSendRequest {
  readonly id: string;
  readonly version: number;
  readonly generator: 'image' | 'video';
  readonly at: string;
  readonly state: 'queued' | 'sending' | 'done' | 'failed';
  readonly error?: string;
}

/**
 * What a queued send carries to the app: EXACTLY the text of the version the
 * page shows (only the video tags renamed for the image page of a "both"
 * draft), and the references the generator does not hold yet. Null: nothing
 * is queued. `error`: queued but cannot go, in words for the page.
 */
export function promptSend(data: unknown):
  | null
  | { readonly request: PromptSendRequest; readonly error: string }
  | { readonly request: PromptSendRequest; readonly folderId: string; readonly prompt: string; readonly references: readonly string[] } {
  const d = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const req = d['sendRequest'] as PromptSendRequest | undefined;
  if (req === undefined || req === null || typeof req !== 'object' || req.state !== 'queued' || typeof req.id !== 'string') return null;
  const draft = d['draft'] !== null && typeof d['draft'] === 'object' ? (d['draft'] as Record<string, unknown>) : {};
  const v = promptVersions(d).find((x) => x.n === req.version);
  if (v === undefined) return { request: req, error: `version v${String(req.version)} is not on the page` };
  if (req.generator !== 'image' && req.generator !== 'video') return { request: req, error: 'no generator was named (image or video)' };
  const folderId = typeof draft['folderId'] === 'string' ? draft['folderId'] : '';
  if (promptPageId(folderId) === null) return { request: req, error: 'the page does not know its folder in the app' };
  const prompt = req.generator === 'image' && draft['generator'] === 'both' ? v.text.replace(/#ref(\d+)/g, '#image$1') : v.text;
  const limit = typeof draft['limit'] === 'number' ? draft['limit'] : 4000;
  if (prompt.trim() === '') return { request: req, error: 'the prompt is empty' };
  if (prompt.length > limit) return { request: req, error: `the prompt has ${prompt.length} characters, and the generator takes at most ${limit}` };
  const refs = Array.isArray(d['refs']) ? (d['refs'] as PromptRef[]) : [];
  const validRefs = refs.filter((r) => r !== null && typeof r === 'object' && typeof r.tag === 'string' && typeof r.url === 'string' && /^https:\/\//.test(r.url));
  const requiredTags = [...new Set(v.text.match(/#(?:ref|image|video)\d+|#(?:startFrame|endFrame)|@[A-Za-z0-9_]+/g) ?? [])];
  const missingTags = requiredTags.filter((tag) => !validRefs.some((ref) => ref.tag === tag));
  if (missingTags.length > 0) return { request: req, error: `the prompt asks for ${missingTags.join(', ')}, but that media is not chosen for the review` };
  const references = validRefs.filter((r) => r.from !== 'generator').map((r) => r.url).slice(0, 16);
  return { request: req, folderId, prompt, references };
}
