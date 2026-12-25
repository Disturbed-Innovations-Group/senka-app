/**
 * The read-only page behind a public link: one self-contained HTML document,
 * the same for the local link, the online copy and the downloaded file.
 *
 * It takes ONLY what redactForPublicLink returns. A record of any other kind
 * throws, so a mistake upstream cannot quietly put tool output on a public
 * page. No script, no external request (its own CSP says so, for the copies
 * Senka does not serve), no session title anywhere.
 */

import { BIDI_STYLE, esc, markdownToHtml } from './pages.ts';
import type { Record_ } from './state.ts';

export const CHAT_SHARE_TITLE = 'Razgovor iz Senke';
const MARK: Record<string, string> = { done: '✓', running: '▸', pending: '·' };

const STYLE = `:root{color-scheme:light dark}body{margin:0;font:15px/1.6 "Segoe UI",system-ui,sans-serif;background:#faf8f4;color:#1f1d1a}
main{max-width:760px;margin:0 auto;padding:24px 16px 64px}header{color:#6b665e;font-size:13px;border-bottom:1px solid #e5e0d6;padding-bottom:12px}
h1.t{font-size:18px;margin:0 0 4px;color:#1f1d1a}section{margin-top:20px;overflow-wrap:anywhere}section.user{background:#efeae0;border-radius:10px;padding:4px 16px}
.who{font-size:12px;color:#6b665e;margin-top:8px}pre{overflow-x:auto;padding:12px;background:#00000010;border-radius:8px}code{font-family:Consolas,monospace;font-size:13px}
table{border-collapse:collapse;display:block;overflow-x:auto}th,td{border:1px solid #e5e0d6;padding:4px 8px}ul.steps{list-style:none;padding-left:0}${BIDI_STYLE}
@media (prefers-color-scheme:dark){body{background:#141312;color:#e9e4da}h1.t{color:#e9e4da}header,.who{color:#a39d92}header,th,td{border-color:#33302b}section.user{background:#23211d}pre{background:#ffffff10}}`;

function section(r: Record_): string {
  if (r.t === 'user') return `<section class="user"><div class="who">Pitanje</div>${markdownToHtml(r.text)}</section>`;
  if (r.t === 'assistant') return `<section><div class="who">Odgovor</div>${markdownToHtml(r.text)}</section>`;
  if (r.t === 'plan') {
    const items = r.steps.map((s) => `<li>${MARK[s.state] ?? '·'} ${esc(s.text)}</li>`).join('');
    return `<section><div class="who">Koraci</div><ul class="steps">${items}</ul></section>`;
  }
  throw new Error(`a public page may not carry a "${r.t}" record`);
}

export function renderSharedChatHtml(records: readonly Record_[], opts: { readonly sharedAt: string; readonly redactedCount: number }): string {
  const day = opts.sharedAt.slice(0, 10);
  const hidden = opts.redactedCount > 0 ? ` Sakriveno podataka: ${opts.redactedCount}.` : '';
  return (
    '<!doctype html>\n<html lang="sr">\n<head>\n<meta charset="utf-8">\n' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">\n` +
    '<meta name="referrer" content="no-referrer">\n<meta name="robots" content="noindex, nofollow, noarchive">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    `<title>${CHAT_SHARE_TITLE}</title>\n<style>${STYLE}</style>\n</head>\n<body>\n<main>\n` +
    `<header><h1 class="t">${CHAT_SHARE_TITLE}</h1>Snimak od ${esc(day)}, samo za čitanje.${hidden}</header>\n` +
    `${records.map(section).join('\n')}\n</main>\n</body>\n</html>\n`
  );
}
