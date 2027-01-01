/**
 * The image lightbox put into every published page (local and online): click
 * an image to see it full-size, zoom in/out with buttons, mouse wheel, two
 * fingers or +/- keys, drag to pan while zoomed, save the picture, Esc or the
 * backdrop closes it.
 *
 * A static string with no page data in it, so nothing here needs escaping.
 * Images inside links, buttons and other controls are left alone -- the
 * viewer must not break the page's own interactions.
 */

const LIGHTBOX_CSS = `
/* No picture on a page is ever stretched; :where() lets any object-fit the page sets win. */
:where(img){object-fit:contain}
#sk-lbx{--control:40px;--bottom:max(14px,env(safe-area-inset-bottom));--reserve:calc(var(--bottom) + var(--control) + 24px);box-sizing:border-box;padding:8px 0 var(--reserve);position:fixed;inset:0;z-index:2147483647;background:rgba(10,10,12,.92);display:none;align-items:center;justify-content:center;overflow:hidden}
#sk-lbx.sk-open{display:flex;touch-action:none}
/* !important: the page's own img rules (width:100%, aspect-ratio, cover) reach this picture too, and with a height limit they stretch or crop it. */
#sk-lbx img{width:auto!important;height:auto!important;min-width:0!important;min-height:0!important;aspect-ratio:auto!important;object-fit:contain!important;max-width:96vw!important;max-height:calc(100vh - var(--reserve) - 8px)!important;cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none}
#sk-lbx img.sk-drag{cursor:grabbing}
#sk-lbx .sk-bar{position:absolute;bottom:var(--bottom);left:50%;transform:translateX(-50%);display:flex;gap:10px;background:rgba(28,28,32,.9);padding:8px 12px;border-radius:999px;box-shadow:0 2px 12px rgba(0,0,0,.4)}
#sk-lbx .sk-bar>*{appearance:none;box-sizing:border-box;display:grid;place-items:center;border:0;border-radius:999px;min-width:var(--control);height:var(--control);padding:0 12px;font:600 17px/1 system-ui,sans-serif;color:#fff;background:#3f3f46;cursor:pointer;text-decoration:none}
#sk-lbx .sk-bar>*:hover{background:#55555e}
#sk-lbx .sk-bar>*:focus-visible{outline:2px solid #fff;outline-offset:2px}
@media (max-width:600px){#sk-lbx{--control:44px}#sk-lbx img{max-width:100vw!important}}
`;

const LIGHTBOX_HTML = `
<div id="sk-lbx" role="dialog" aria-modal="true" aria-label="Picture viewer">
<img alt="">
<div class="sk-bar">
<button type="button" data-sk="out" title="Zoom out (−)" aria-label="Zoom out"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/></svg></button>
<button type="button" data-sk="reset" title="Actual size (0)" aria-label="Actual size">1:1</button>
<button type="button" data-sk="in" title="Zoom in (+)" aria-label="Zoom in"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg></button>
<a data-sk="save" download title="Download" aria-label="Download"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/></svg></a>
<button type="button" data-sk="close" title="Close (Esc)" aria-label="Close"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
</div>
</div>
`;

const LIGHTBOX_JS = `
(function () {
  if (document.getElementById('sk-lbx')) return;
  var box = document.createElement('div');
  box.innerHTML = ${JSON.stringify(LIGHTBOX_HTML)};
  var lbx = box.firstElementChild;
  document.addEventListener('DOMContentLoaded', function () {
    if (!lbx.isConnected) document.body.appendChild(lbx);
  });
  if (document.body) document.body.appendChild(lbx);
  var img = lbx.querySelector('img');
  var scale = 1, tx = 0, ty = 0, lastFocus = null;
  var MIN = 0.2, MAX = 8;
  function apply() {
    img.style.transform = scale === 1 && tx === 0 && ty === 0 ? '' : 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  }
  function set(s) { scale = Math.min(MAX, Math.max(MIN, s)); if (scale === 1) { tx = 0; ty = 0; } apply(); }
  function actualSize() {
    if (!img.naturalWidth || !img.width) return;
    tx = 0; ty = 0;
    scale = img.naturalWidth / parseFloat(getComputedStyle(img).width);
    apply();
  }
  function open(src, alt) {
    img.src = src; img.alt = alt || ''; set(1);
    // Senka's own file comes down as a file; an address elsewhere opens beside the page, which it must not replace.
    var save = lbx.querySelector('[data-sk="save"]');
    var own = new URL(src, location.href).pathname.indexOf('/dl/') === 0;
    save.href = own ? src + (src.indexOf('?') < 0 ? '?' : '&') + 'download=1' : src;
    save.target = own || src.indexOf('data:') === 0 || src.indexOf('blob:') === 0 ? '' : '_blank';
    save.rel = 'noopener';
    lbx.classList.add('sk-open');
    lastFocus = document.activeElement;
    document.documentElement.style.overflow = 'hidden';
    var c = lbx.querySelector('[data-sk="close"]');
    if (c) c.focus();
  }
  function close() {
    lbx.classList.remove('sk-open');
    fingers = {}; pinch = null; drag = null;
    img.removeAttribute('src');
    document.documentElement.style.overflow = '';
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) {} }
  }
  lbx.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('button') : null;
    if (b) {
      var a = b.getAttribute('data-sk');
      if (a === 'close') close();
      else if (a === 'in') set(scale * 1.4);
      else if (a === 'out') set(scale / 1.4);
      else if (a === 'reset') actualSize();
      return;
    }
    if (e.target === lbx) close();
  });
  document.addEventListener('keydown', function (e) {
    if (!lbx.classList.contains('sk-open')) return;
    if (e.key === 'Escape') { close(); e.preventDefault(); }
    else if (e.key === '+' || e.key === '=') set(scale * 1.4);
    else if (e.key === '-') set(scale / 1.4);
    else if (e.key === '0') actualSize();
  });
  img.addEventListener('wheel', function (e) {
    e.preventDefault();
    set(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
  }, { passive: false });
  // Two fingers zoom around the point between them; the page behind stays as it is.
  var fingers = {}, pinch = null;
  function pair() {
    var k = Object.keys(fingers);
    if (k.length !== 2) return null;
    var a = fingers[k[0]], b = fingers[k[1]];
    var rect = img.getBoundingClientRect();
    return { gap: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x - rect.left - rect.right) / 2 + tx, y: (a.y + b.y - rect.top - rect.bottom) / 2 + ty };
  }
  function lift(e) {
    if (e.pointerType !== 'touch') return;
    delete fingers[e.pointerId];
    if (pinch && !pair()) { pinch = null; if (scale < 1) set(1); }
  }
  lbx.addEventListener('pointerdown', function (e) {
    if (e.pointerType !== 'touch') return;
    fingers[e.pointerId] = { x: e.clientX, y: e.clientY };
    var p = pair();
    if (p) { pinch = { gap: p.gap, scale: scale, x: (p.x - tx) / scale, y: (p.y - ty) / scale }; drag = null; }
  });
  lbx.addEventListener('pointermove', function (e) {
    if (!fingers[e.pointerId]) return;
    fingers[e.pointerId] = { x: e.clientX, y: e.clientY };
    var p = pinch && pair();
    if (!p) return;
    scale = Math.min(MAX, Math.max(MIN, pinch.scale * p.gap / pinch.gap));
    tx = p.x - pinch.x * scale; ty = p.y - pinch.y * scale;
    apply();
  });
  lbx.addEventListener('pointerup', lift);
  lbx.addEventListener('pointercancel', lift);
  // Drag to pan only while zoomed; a click without a drag closes nothing here.
  var drag = null;
  img.addEventListener('pointerdown', function (e) {
    if (scale <= 1 || pinch || (e.pointerType === 'touch' && Object.keys(fingers).length > 0)) return;
    drag = { x: e.clientX - tx, y: e.clientY - ty };
    img.classList.add('sk-drag');
    try { img.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
  });
  img.addEventListener('pointermove', function (e) {
    if (!drag) return;
    tx = e.clientX - drag.x; ty = e.clientY - drag.y;
    apply();
  });
  img.addEventListener('pointerup', function () { drag = null; img.classList.remove('sk-drag'); });
  img.addEventListener('pointercancel', function () { drag = null; img.classList.remove('sk-drag'); });
  // Open on any image that is not part of a link, button or other control.
  document.addEventListener('click', function (e) {
    if (e.button !== 0 || lbx.contains(e.target)) return;
    var t = e.target;
    if (!t || t.tagName !== 'IMG') return;
    if (t.closest && t.closest('a,button,input,select,textarea,label,[role="button"],[role="link"]')) return;
    var src = t.currentSrc || t.src;
    if (!src) return;
    e.preventDefault();
    e.stopPropagation();
    open(src, t.alt);
  }, true);
})();
`;

/** The style and script of the viewer, as one string for the page. The markup is built by the script itself. */
export const LIGHTBOX = `<style>${LIGHTBOX_CSS}</style><script>${LIGHTBOX_JS}</script>`;

/**
 * The page with the viewer added at the end of <body> (or appended when the
 * page has no body end-tag, e.g. a bare Markdown fragment).
 */
export function withLightbox(html: string): string {
  const body = /<\/body(\s[^>]*)?>/i.exec(html);
  if (body !== null) return html.slice(0, body.index) + LIGHTBOX + html.slice(body.index);
  return html + LIGHTBOX;
}
