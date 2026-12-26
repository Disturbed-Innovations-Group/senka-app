/**
 * The one fixed layout of a page that shows visual work (owner, 2026-12-02):
 * every new picture at the top, then per item the new pictures beside the old
 * ones, what changed, and what is not done. The pictures are the files in the
 * session's downloads folder, served by Senka (`/dl/`, signed), full size -- so
 * no limit on their number, and the page's lightbox opens the original.
 */

export interface GalleryItem {
  readonly title: string;
  readonly now: readonly string[];
  readonly before?: readonly string[];
  readonly changed?: readonly string[];
  readonly open?: readonly string[];
}
export interface Gallery {
  readonly lede?: string;
  readonly items: readonly GalleryItem[];
}

const texts = (v: unknown): readonly string[] | null =>
  v === undefined ? [] : Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '') ? (v as string[]) : null;

/** The gallery a publish_page call gave, checked; a string says what is wrong with it. */
export function readGallery(v: unknown): Gallery | string {
  const o = (v ?? {}) as Record<string, unknown>;
  if (!Array.isArray(o['items']) || o['items'].length === 0) return 'gallery.items must list at least one item';
  const items: GalleryItem[] = [];
  for (const [i, raw] of (o['items'] as unknown[]).entries()) {
    const it = (raw ?? {}) as Record<string, unknown>;
    const [now, before, changed, open] = [texts(it['now']), texts(it['before']), texts(it['changed']), texts(it['open'])];
    if (typeof it['title'] !== 'string' || it['title'].trim() === '') return `gallery.items[${i}].title is missing`;
    if (now === null || now.length === 0) return `gallery.items[${i}].now must list the new pictures`;
    if (before === null || changed === null || open === null) return `gallery.items[${i}]: before, changed and open are lists of texts`;
    items.push({ title: it['title'].trim(), now, before, changed, open });
  }
  return { ...(typeof o['lede'] === 'string' && o['lede'].trim() !== '' ? { lede: o['lede'].trim() } : {}), items };
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** How gallerySections looks, on its own page and on the session page (plan-doc.ts). */
export const GALLERY_SECTION_CSS = `.two{display:grid;grid-template-columns:2fr 1fr;gap:16px;align-items:start}.one,.col{display:grid;gap:16px;min-width:0}figure{margin:0;min-width:0}figcaption{font-size:14px;margin-top:4px}.save{margin-left:8px;color:inherit;text-underline-offset:3px}
.two img,.two video,.one img,.one video{display:block;width:auto;max-width:100%;height:auto;max-height:85vh;border-radius:8px}
.notes{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:16px}.notes h3{font-size:14px;margin:0 0 4px}.notes ul{margin:0;padding-left:20px}.ok li::marker{color:var(--good,#4ade80)}.todo li::marker{color:var(--warn,#c8932f)}
@media (max-width:640px){.two,.notes{grid-template-columns:1fr}}`;

const CSS = `:root{--bg:#fafaf9;--ink:#18181b;--ink-2:#52525b;--line:#e4e4e7;--accent:#c2410c;--good:#15803d;--warn:#a16207}
@media (prefers-color-scheme:dark){:root{--bg:#0c0c0e;--ink:#f4f4f5;--ink-2:#a1a1aa;--line:#27272a;--accent:#fb923c;--good:#4ade80;--warn:#facc15}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:32px 16px 64px}h1{font-size:40px;line-height:1.15;letter-spacing:-.02em;margin:0 0 12px}h2{font-size:28px;line-height:1.2;margin:0 0 16px}h3{font-size:14px;margin:0 0 4px;color:var(--ink-2)}
p{max-width:68ch;color:var(--ink-2)}img,video{display:block;width:100%;height:auto;border-radius:8px}img{cursor:zoom-in}
.all{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px}section{margin-top:56px;padding-top:24px;border-top:1px solid var(--line)}
${GALLERY_SECTION_CSS}
figcaption{color:var(--ink-2)}@media (max-width:640px){h1{font-size:28px}}@media print{section{break-inside:avoid}}`;

/** "Download" beside a file Senka itself serves; anywhere else the address may not be a file at all. */
export const saveLink = (src: string, serbian: boolean): string =>
  src.startsWith('/dl/') ? ` <a class="save" href="${esc(`${src}${src.includes('?') ? '&' : '?'}download=1`)}">${serbian ? 'Preuzmi' : 'Download'}</a>` : '';

/** One picture or clip. */
const pic = (src: string, f: string, alt: string): string =>
  /\.(mp4|webm|mov|m4v)$/i.test(f.split('?')[0] ?? f) ? `<video src="${esc(src)}" controls preload="metadata" aria-label="${esc(alt)}"></video>` : `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy">`;

/** The items: the new pictures beside the old ones, what changed, what is not done. */
export function gallerySections(g: Gallery, url: (image: string) => string, serbian: boolean): string {
  const w = serbian ? { now: 'Novo', before: 'Pre', changed: 'Promenjeno', open: 'Nije urađeno' } : { now: 'New', before: 'Before', changed: 'Changed', open: 'Not done' };
  const figs = (list: readonly string[], label: string, t: string): string => list.map((f) => `<figure>${pic(url(f), f, `${t}, ${label}`)}<figcaption>${label}${saveLink(url(f), serbian)}</figcaption></figure>`).join('');
  const list = (xs: readonly string[] | undefined, head: string, cls: string): string =>
    xs === undefined || xs.length === 0 ? '' : `<div><h3>${head}</h3><ul class="${cls}">${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
  return g.items.map((it) => {
    const old = it.before ?? [];
    const notes = list(it.changed, w.changed, 'ok') + list(it.open, w.open, 'todo');
    return `<section><h2>${esc(it.title)}</h2><div class="${old.length > 0 ? 'two' : 'one'}"><div class="col">${figs(it.now, w.now, it.title)}</div>${old.length > 0 ? `<div class="col">${figs(old, w.before, it.title)}</div>` : ''}</div>${notes === '' ? '' : `<div class="notes">${notes}</div>`}</section>`;
  }).join('');
}

/** The page. `url` turns each picture into the address it is served from (already checked by the caller). */
export function galleryHtml(title: string, g: Gallery, url: (image: string) => string, serbian: boolean): string {
  return `<!doctype html><html lang="${serbian ? 'sr-Latn' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main><h1>${esc(title)}</h1>${g.lede === undefined ? '' : `<p>${esc(g.lede)}</p>`}<div class="all">${g.items.flatMap((it) => it.now.map((f) => pic(url(f), f, it.title))).join('')}</div>${gallerySections(g, url, serbian)}</main></body></html>`;
}
