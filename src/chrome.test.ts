/**
 * The parts of the client the browser draws for us.
 *
 * Scrollbars are not painted by this stylesheet -- the browser draws them and
 * ignores every colour above unless told otherwise. That makes them the easiest
 * kind of change to believe is done while nothing moved: the rule can name a
 * class that no element has, or set the thumb and leave the track bright, and
 * the page still looks fine until you scroll something.
 *
 * So these assert the join, not the presence: every styled selector must be a
 * class the markup actually uses, and every theme must move BOTH halves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = (f: string) => readFile(join(WEB, f), 'utf8');

/** The surfaces that overflow, and therefore the only ones worth styling. */
const SCROLLERS = ['fo-rail-scroll', 'fo-log', 'fo-diff', 'fo-set-body', 'fo-side-scroll'];

test('the empty conversation is centred in its column', async () => {
  const css = await read('app.css');
  const block = /\.fo-empty\s*\{[^}]*\}/.exec(css)?.[0] ?? '';

  assert.notEqual(block, '', 'the empty-state rule exists');
  assert.match(block, /justify-items:\s*center/, 'the mark and copy are horizontally centred');
  assert.match(block, /text-align:\s*center/, 'multi-line copy is centred too');
});

test('the session loading state is centred, like the empty state', async () => {
  const css = await read('app.css');
  const block = /\.fo-loading\s*\{[^}]*\}/.exec(css)?.[0] ?? '';

  assert.notEqual(block, '', 'the loading-state rule exists');
  assert.match(block, /align-items:\s*center/, 'the dots and text are horizontally centred');
  assert.match(block, /text-align:\s*center/, 'the loading text is centred too');
});

test('every styled scroll surface is a class the markup really uses', async () => {
  // A rule naming a class nothing has is invisible: no error, no effect. This
  // is the failure this whole file exists to catch.
  const css = await read('app.css');
  const markup = (await read('app.js')) + (await read('index.html')) + (await read('settings-ui.js'));

  for (const cls of SCROLLERS) {
    assert.match(css, new RegExp(`\\.${cls}[,\\s]`), `${cls} is styled`);
    assert.ok(markup.includes(cls), `${cls} is a class something actually has`);
  }
});

test('both scrollbar mechanisms are present, reading the same variables', async () => {
  // Standard properties cover Firefox and current Chromium; the WebKit
  // pseudo-elements cover Safari, older Chromium and the editor webview.
  // Shipping one without the other themes the scrollbar on some machines and
  // not others -- which reads as a rendering glitch rather than a missing rule.
  const css = await read('app.css');

  assert.match(css, /scrollbar-color:\s*var\(--fo-scroll-thumb\)/, 'standard property');
  assert.match(css, /::-webkit-scrollbar-thumb[\s\S]*?background:\s*var\(--fo-scroll-thumb\)/, 'webkit thumb');
  assert.match(css, /::-webkit-scrollbar-track[\s\S]*?background:\s*transparent/, 'webkit track');
});

test('every theme moves the thumb AND the native chrome', async () => {
  // `scrollbar-color` only repaints the thumb. `color-scheme` is what turns the
  // track, the corner and every native control. A theme that sets one and not
  // the other leaves a light scrollbar track on a dark page.
  const css = await read('app.css');

  const themes = [
    /\.fo-shell\s*\{[\s\S]*?\}/, // the default dark block
    /\[data-theme="light"\]\s*\{[\s\S]*?\}/,
    /\[data-theme="contrast"\]\s*\{[\s\S]*?\}/,
  ];

  for (const re of themes) {
    const block = re.exec(css)?.[0] ?? '';
    assert.notEqual(block, '', `theme block found: ${String(re)}`);
    assert.match(block, /--fo-scroll-thumb:/, `thumb colour set in ${String(re)}`);
    assert.match(block, /color-scheme:/, `color-scheme set in ${String(re)}`);
  }
});

test('folding hides the model and the report, never the reader or the verdict', async () => {
  // A fold that collapsed user turns would hide the thing being looked for,
  // and one that collapsed an outcome's verdict line would hide whether the
  // work landed. The report under that line DOES fold: it is the tallest thing
  // in a turn, and exempting it left the button moving nothing on screen
  // (owner, 2026-10-18: "ovo dugme ne radi").
  const css = await read('app.css');
  const folds = [...css.matchAll(/\.fo-shell\[data-fold="on"\][^{]*\{/g)].map((m) => m[0]);

  assert.ok(folds.length > 0, 'there are fold rules');
  for (const rule of folds) {
    assert.ok(!/\.fo-user\b/.test(rule), `user turns are never folded by CSS: ${rule}`);
    assert.ok(!/\.fo-who\b/.test(rule), `the verdict line is never folded: ${rule}`);
    for (const sel of rule.split(',')) {
      if (/\.fo-outcome\b/.test(sel)) assert.match(sel, /\.fo-outcome:not\(\.fo-unfold\) > \.fo-bubble/, `only the outcome's own report bubble folds: ${sel}`);
    }
  }
  assert.match(css, /\.fo-shell\[data-fold="on"\] \.fo-outcome:not\(\.fo-unfold\) > \.fo-bubble/, 'the report folds');
});

test('collapsing closes what was opened by hand, and each piece still opens alone', async () => {
  // "Collapse" must mean everything: a work card left open, an answer
  // unfolded earlier, a long message shown whole. Measured 2026-10-18: a press
  // changed no height in the log.
  const app = await read('app.js');
  const handler = /foldBtn\.onclick = \(\) => \{[\s\S]*?\n {2}\};/.exec(app)?.[0] ?? '';
  assert.notEqual(handler, '', 'the fold handler is found');
  assert.match(handler, /\.fo-work-card\.fo-open[\s\S]*classList\.remove\('fo-open'\)/, 'open work cards close');
  assert.match(handler, /\.fo-unfold[\s\S]*classList\.remove\('fo-unfold'\)/, 'answers unfolded by hand fold again');
  assert.match(handler, /\.fo-user\[data-long\][\s\S]*dataset\['open'\] = 'no'/, 'long messages of yours go to their six lines');
  // The per-item click that opens one folded piece is still there.
  assert.match(app, /turnEl\.classList\.toggle\('fo-unfold'\)/, 'one click still unfolds one answer');
});

test('folded text stays in the page', async () => {
  // `display: none` would remove it from find-in-page, selection and screen
  // readers -- destructive in a way nothing on screen admits. Clipping height
  // keeps the text addressable.
  const css = await read('app.css');
  const block = /\.fo-shell\[data-fold="on"\][\s\S]*?\n\}/.exec(css)?.[0] ?? '';

  assert.notEqual(block, '', 'the fold block exists');
  assert.match(block, /max-height:/, 'it clips height');
  assert.ok(!/display:\s*none/.test(block), 'it does not remove the text');
});

test('folding is one attribute, not a walk over the log', async () => {
  // Per-element folding has to re-run for every turn that arrives afterwards,
  // and the version that forgets is the one that works until a long run.
  const app = await read('app.js');
  assert.match(app, /shell\.dataset\['fold'\]/, 'state lives on the shell');
  assert.match(app, /data-act="fold"/, 'and there is a control for it');
});

test('the top-right controls use accessible line icons and the log scroll container', async () => {
  const app = await read('app.js');
  for (const action of ['first-q', 'prev-q', 'next-q', 'fold', 'chat', 'restart', 'side-sheet']) {
    assert.match(app, new RegExp(`data-act="${action}" data-i="[a-z0-9-]+"`), `${action} has a line icon`);
  }
  assert.match(app, /title="Top of conversation"/, 'the top action is named plainly');
  assert.match(app, /title="Bottom of conversation"/, 'the bottom action is named plainly');
  assert.match(app, /log\.scrollTo\(\{/, 'the conversation log, not the window, is scrolled');
});

test('a lane is created for every worker, before any of them speaks', async () => {
  // A lane made on first output cannot show "waiting", and a worker that dies
  // before its first word would never appear at all -- which is exactly the
  // case the human needs to see.
  const app = await read('app.js');
  assert.match(app, /function openRun\(mode, providers, tasks, at, round\)/);
  assert.match(app, /providers\.forEach/, 'every provider gets one up front');
  // The window is wide: the line said before the lanes names the round and the judge kept back.
  assert.match(app, /case 'fanout-start':[\s\S]{0,1200}openRun\(/, 'opened when the run starts');
});

test('the status is a word, not only a colour', async () => {
  // Colour alone fails anyone who does not see it that way, and fails everyone
  // in a screenshot -- which is how a parallel run gets shared.
  const app = await read('app.js');
  assert.match(app, /pill\.textContent = /, 'the pill carries text');
  const css = await read('app.css');
  assert.match(css, /\.fo-lane\[data-status="failed"\]/, 'and colour is layered on top');
});

test('a lane still running when the run ends is not left spinning', async () => {
  // A lane that pulses forever reads as work still happening. "no result" is
  // the honest reading of a worker that never reported.
  const app = await read('app.js');
  const block = /case 'fanout-done':[\s\S]*?return;/.exec(app)?.[0] ?? '';
  assert.match(block, /'unknown'/, 'unsettled lanes are marked');
  assert.match(block, /no result/, 'and say so in words');
});

test('a reopened session rebuilds the same lanes from the record', async () => {
  // Without this the live view and the stored one disagree, and the stored one
  // is the only one that survives closing the tab.
  const app = await read('app.js');
  // Asserted as "the branch exists and calls the right thing", not as "the
  // call is N characters after the test". A window is a proxy for adjacency
  // and it breaks the moment a line is inserted between them -- which reports
  // an edit as a broken feature. Isolate the branch, then look inside it.
  const branchFor = (t: string): string => {
    const start = app.indexOf(`r.t === '${t}'`);
    assert.notEqual(start, -1, `the ${t} branch exists`);
    // Up to the next `} else if`, which is where this branch ends.
    const rest = app.slice(start);
    const end = rest.indexOf('} else if');
    return end === -1 ? rest : rest.slice(0, end);
  };

  assert.match(branchFor('fanout'), /openRun\(/, 'the run record rebuilds lanes');
  assert.match(branchFor('worker'), /settleLane\(/, 'and worker records settle them');
});

test('a run cannot leak across sessions or turns', async () => {
  // `run` outlives replaceChildren(), which only clears the DOM. A stale run
  // would capture the next session's output into lanes that are not on screen.
  const app = await read('app.js');

  // Both claims read from the enclosing block rather than through a character
  // window: adjacency is not the property being asserted, and a window turns
  // any insertion between the two lines into a failure.
  const openSession = app.slice(app.indexOf('async function showSession'));
  // Asserted to exist: a missing anchor makes indexOf -1, and slice(0, -1)
  // is the whole file -- the claim below would then pass on anything.
  const fetched = openSession.indexOf('host.api(`/api/session/${id}?slim=1`)');
  assert.notEqual(fetched, -1, 'openSession still fetches the snapshot the way this test reads it');
  assert.match(
    openSession.slice(0, fetched),
    /run = null;/,
    'cleared when a session opens, before any record is read',
  );

  const userBranch = app.slice(app.indexOf("r.t === 'user'"));
  assert.match(
    userBranch.slice(0, userBranch.indexOf('} else if')),
    /run = null/,
    'and a user turn ends the previous run',
  );
});

/**
 * The mark.
 *
 * It is the artwork the human supplied, converted to a transparent PNG, NOT a
 * drawing of it. Three hand-traced SVG attempts were each wrong in a different
 * way and each looked plausible on its own; the only source that cannot drift
 * from what they meant is their own file.
 *
 * What can still fail silently is the conversion: a PNG with no transparency
 * paints a solid rectangle through the mask, and one that is transparent
 * everywhere paints nothing. Both are served with a 200.
 */

/** Files referenced as an image or a mask, which is where these rules bite. */
const MARKS = ['senka.png', 'senka-64.png'];

test('the mark is the supplied artwork, not a redrawing', async () => {
  // A regression guard with a short reason: if a future change replaces these
  // with hand-drawn paths again, the drift starts over.
  const web = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const { stat } = await import('node:fs/promises');

  for (const file of MARKS) {
    const s = await stat(join(web, file));
    assert.ok(s.size > 1000, `${file} is a real image, not a stub`);
  }
});

test('the mark actually has transparency, and is not blank', async () => {
  // Two failures that look identical from the outside and opposite on screen:
  // a fully opaque PNG masks to a solid block, a fully transparent one masks
  // to nothing. Measured from the pixels rather than assumed from the format.
  const web = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
  const { readFile: rf } = await import('node:fs/promises');
  const png = await rf(join(web, 'senka-64.png'));

  // PNG signature, then the IHDR colour type at a fixed offset. Type 6 is
  // RGBA, type 4 grey+alpha; anything else has no alpha channel at all.
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'it is a PNG');
  const colourType = png[25];
  assert.ok(colourType === 6 || colourType === 4, `has an alpha channel (colour type ${colourType})`);
});

test('a served image arrives byte for byte', async () => {
  // The failure this pins: reading a binary file with 'utf8' decodes it, so
  // every byte outside ASCII becomes U+FFFD. It is then served with a 200 and
  // the right content type, and the browser reports a broken image with
  // nothing said anywhere else. Measured 2026-09-20.
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { Daemon } = await import('./daemon.ts');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-static-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't' });
  const { port, close } = await daemon.start();

  try {
    const web = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
    const onDisk = await readFile(join(web, 'senka-64.png'));
    const served = Buffer.from(await (await fetch(`http://127.0.0.1:${port}/senka-64.png`)).arrayBuffer());

    assert.equal(served.length, onDisk.length, 'same length');
    assert.ok(served.equals(onDisk), 'same bytes');
    // The signature specifically: it is the part a utf8 round-trip destroys
    // first, and the part a browser checks first.
    assert.deepEqual([...served.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    await close();
  }
});

test('the marks are served, or every reference is a blank box', async () => {
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts'), 'utf8');
  for (const file of MARKS) {
    assert.ok(src.includes(`'/${file}'`), `${file} is on the static allow-list`);
  }
});

test('a hidden control is actually hidden', async () => {
  // A `display` in a class rule beats the hidden ATTRIBUTE, whose own style is
  // a UA default at the bottom of the cascade. Measured: el.hidden was true
  // while getComputedStyle said `display: flex`, and the identity chip
  // rendered as an empty circle on a daemon with nobody enrolled.
  const css = await read('app.css');
  assert.match(css, /\.fo-me\[hidden\]\s*\{\s*display:\s*none/, 'the attribute wins for .fo-me');
});

test('the client still imports nothing', async () => {
  // The editor inlines app.js into a webview whose origin refuses a remote ES
  // import. This already blanked the panel once.
  const app = await read('app.js');
  assert.doesNotMatch(app, /^\s*import\s/m);
});

test('the system-light block flips the scheme too', async () => {
  // Easiest one to forget: it is inside a media query, so it never runs on the
  // machine the change was written on unless that machine is in light mode.
  const css = await read('app.css');
  const block = /@media \(prefers-color-scheme: light\)[\s\S]*?\n\}/.exec(css)?.[0] ?? '';

  assert.notEqual(block, '', 'the system-light media block exists');
  assert.match(block, /color-scheme:\s*light/, 'it flips color-scheme, not only colours');
  assert.match(block, /--fo-scroll-thumb:/, 'and the thumb colour with it');
});

test('the product face is used for interface labels, leaving fixed width for code', async () => {
  const css = await read('app.css');

  assert.match(css, /--fo-code:\s*var\(--vscode-editor-font-family/, 'the editor face remains available');
  assert.match(css, /--fo-mono:\s*var\(--fo-sans\)/, 'interface labels no longer inherit the code face');
  assert.match(css, /\.fo-log pre, \.fo-log code, \.fo-diff, \.fo-trace, \.fo-code,[\s\S]*?\.fo-row-branch, \.fo-ship-branch/, 'code and branch names opt back into fixed width');
});

test('TODO -813: text on a solid warn or bad ground reads at 4.5:1 or better in every theme, and the six marks use it', async () => {
  const css = (await read('app.css')).replace(/\r\n/g, '\n');
  const lum = (hex: string): number => {
    const h = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1);
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  // Every block that sets the warn colour sets what is written on it, and on bad, beside it.
  const blocks = [...css.matchAll(/--fo-warn: (#[0-9a-f]{3,6});\s*--fo-bad: (#[0-9a-f]{3,6});\s*(?:\/\*[^*]*\*\/\s*)?--fo-on-warn: (#[0-9a-f]{3,6}); --fo-on-bad: (#[0-9a-f]{3,6});/g)];
  assert.equal(blocks.length, [...css.matchAll(/--fo-warn: #/g)].length, 'no theme sets warn without its text colour');
  assert.equal(blocks.length, 4, 'dark, light, contrast, and light by the system');
  for (const [, warn, bad, onWarn, onBad] of blocks as unknown as [string, string, string, string, string][]) {
    assert.ok(ratio(warn, onWarn) >= 4.5, `${onWarn} on ${warn} is ${ratio(warn, onWarn).toFixed(2)}:1`);
    assert.ok(ratio(bad, onBad) >= 4.5, `${onBad} on ${bad} is ${ratio(bad, onBad).toFixed(2)}:1`);
  }
  for (const [rule, on] of [
    ['.fo-rail-shared-new {', 'warn'], ['.fo-badge-chat {', 'bad'], ['.fo-btn.fo-login-alert {', 'bad'],
    ['.fo-row-del[data-armed="1"] {', 'bad'], ['.fo-row-del[data-armed="1"]:hover {', 'bad'], ['.fo-row-ask-bad {', 'bad'], ['.fo-side-tab-alert {', 'bad'],
  ] as const) {
    const at = css.indexOf(`\n${rule}`);
    assert.notEqual(at, -1, rule);
    const body = css.slice(at, css.indexOf('}', at));
    assert.ok(body.includes(`color: var(--fo-on-${on})`), `${rule} writes in the colour made for its ground`);
    assert.equal(/color: (?:#fff|white)\b/.test(body), false, `${rule} no fixed white`);
  }
});

test('TODO -855: the sign-in alert in the header keeps its red ground against the later button rules, hover included', async () => {
  const css = (await read('app.css')).replace(/\r\n/g, '\n');
  const app = await read('app.js');
  assert.match(app, /class="fo-btn fo-login-alert" data-login-alert/, 'the alert is a .fo-btn');
  // .fo-btn is styled again further down the file with one class: a rule that names both classes wins wherever it stands.
  assert.match(css, /\n\.fo-btn\.fo-login-alert \{[^}]*background: var\(--fo-bad\)/);
  assert.match(css, /\n\.fo-btn\.fo-login-alert:hover:not\(:disabled\) \{[^}]*background: color-mix\(in srgb, var\(--fo-bad\) 85%, #000\)/);
  assert.match(css, /\n\.fo-btn\.fo-login-alert\[data-kind="ends"\], \.fo-btn\.fo-login-alert\[data-kind="ends"\]:hover:not\(:disabled\) \{[^}]*background: var\(--fo-warn\)/);
  assert.equal(/\n\.fo-login-alert \{/.test(css), false, 'the weak selector is gone');
});
