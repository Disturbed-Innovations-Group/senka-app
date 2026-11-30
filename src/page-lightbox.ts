/**
 * The image lightbox put into every published page (local and online): click
 * an image to see it full-size, zoom in/out with buttons, mouse wheel or
 * +/- keys, drag to pan while zoomed, Esc or the backdrop closes it.
 *
 * A static string with no page data in it, so nothing here needs escaping.
 * Images inside links, buttons and other controls are left alone -- the
 * viewer must not break the page's own interactions.
 */

const LIGHTBOX_CSS = `
#sk-lbx{position:fixed;inset:0;z-index:2147483647;background:rgba(10,10,12,.92);display:none;align-items:center;justify-content:center;overflow:hidden}
#sk-lbx.sk-open{display:flex}
#sk-lbx img{max-width:96vw;max-height:88vh;cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none}
#sk-lbx img.sk-drag{cursor:grabbing}
#sk-lbx .sk-bar{position:absolute;bottom:max(14px,env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);display:flex;gap:10px;background:rgba(28,28,32,.9);padding:8px 12px;border-radius:999px;box-shadow:0 2px 12px rgba(0,0,0,.4)}
#sk-lbx button{appearance:none;border:0;border-radius:999px;min-width:40px;height:40px;padding:0 12px;font:600 17px/1 system-ui,sans-serif;color:#fff;background:#3f3f46;cursor:pointer}
#sk-lbx button:hover{background:#55555e}
#sk-lbx button:focus-visible{outline:2px solid #fff;outline-offset:2px}
@media (max-width:600px){#sk-lbx img{max-width:100vw;max-height:82vh}#sk-lbx button{min-width:44px;height:44px}}
`;

const LIGHTBOX_HTML = `
<div id="sk-lbx" role="dialog" aria-modal="true" aria-label="Pregled slike">
<img alt="">
<div class="sk-bar">
<button type="button" data-sk="out" title="Umanji (−)" aria-label="Umanji">−</button>
<button type="button" data-sk="reset" title="Stvarna veličina (0)" aria-label="Stvarna veličina">1:1</button>
<button type="button" data-sk="in" title="Uvećaj (+)" aria-label="Uvećaj">+</button>
<button type="button" data-sk="close" title="Zatvori (Esc)" aria-label="Zatvori">&#10005;</button>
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
  function open(src, alt) {
    img.src = src; img.alt = alt || ''; set(1);
    lbx.classList.add('sk-open');
    lastFocus = document.activeElement;
    document.documentElement.style.overflow = 'hidden';
    var c = lbx.querySelector('[data-sk="close"]');
    if (c) c.focus();
  }
  function close() {
    lbx.classList.remove('sk-open');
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
      else if (a === 'reset') set(1);
      return;
    }
    if (e.target === lbx) close();
  });
  document.addEventListener('keydown', function (e) {
    if (!lbx.classList.contains('sk-open')) return;
    if (e.key === 'Escape') { close(); e.preventDefault(); }
    else if (e.key === '+' || e.key === '=') set(scale * 1.4);
    else if (e.key === '-') set(scale / 1.4);
    else if (e.key === '0') set(1);
  });
  img.addEventListener('wheel', function (e) {
    e.preventDefault();
    set(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
  }, { passive: false });
  // Drag to pan only while zoomed; a click without a drag closes nothing here.
  var drag = null;
  img.addEventListener('pointerdown', function (e) {
    if (scale <= 1) return;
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
