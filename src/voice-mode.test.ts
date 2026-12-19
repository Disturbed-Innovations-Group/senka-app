/**
 * Voice mode (owner, 2026-10-13: "like ChatGPT -- switch it on and talk").
 *
 * Two halves, like vad.test.ts and composer-menus.test.ts:
 *
 *   - web/voice-flow.js, imported for real: what follows one listen (send,
 *     listen again, or stop and say why), and the text the browser voice is
 *     given, checked against src/tts.ts so the two voices cannot drift;
 *   - the markup and wiring, as source assertions: the button sits beside the
 *     microphone, the strip exists with every hook voice.js queries, and the
 *     old hands-free switch is gone from the mode menu (two switches for one
 *     loop is how they end up disagreeing).
 *
 * What these cannot prove is a real microphone and a real voice -- that is
 * proven by opening the panel and talking.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { stripForSpeech, capForSpeech } from './tts.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
// Dynamic, for the reason vad.test.ts gives: web/*.js is outside tsc's graph.
const flow = await import(pathToFileURL(join(WEB, 'voice-flow.js')).href);
const { afterListen, stateLabel, speakableText, mouthFor, MAX_FAILURES } = flow;

test('silence keeps listening and is never counted as a failure', () => {
  const r = afterListen({ heardSpeech: false, transcript: null, error: null }, 2);
  assert.deepEqual(r, { action: 'relisten', failures: 2, note: '' });
});

test('a transcript is sent and clears the failure count', () => {
  const r = afterListen({ heardSpeech: true, transcript: '  napravi novu granu ', error: null }, 2);
  assert.equal(r.action, 'submit');
  assert.equal(r.failures, 0);
});

test('an empty transcript or a failed transcription listens again, saying why', () => {
  const empty = afterListen({ heardSpeech: true, transcript: '   ', error: null }, 0);
  assert.equal(empty.action, 'relisten');
  assert.equal(empty.failures, 1);
  assert.match(empty.note, /didn't catch that/i);

  const failed = afterListen({ heardSpeech: true, transcript: null, error: 'HTTP 503' }, 0);
  assert.equal(failed.action, 'relisten');
  assert.match(failed.note, /HTTP 503/);
});

test('repeated failures stop retrying and stay on screen instead of going silent', () => {
  let failures = 0;
  let last;
  for (let i = 0; i < MAX_FAILURES; i++) {
    last = afterListen({ heardSpeech: true, transcript: '', error: null }, failures);
    failures = last.failures;
  }
  assert.equal(last.action, 'give-up');
  assert.ok(last.note.length > 0, 'giving up must say why');
});

test('every state has words on the strip', () => {
  for (const s of ['idle', 'listening', 'thinking', 'speaking', 'error']) {
    assert.ok(stateLabel(s).length > 0, s);
  }
  assert.match(stateLabel('speaking'), /interrupt/i);
});

test('the browser voice is given exactly what the server voice is given', () => {
  const samples = [
    '## Gotovo\n\n**Merge** je prošao. Vidi [log](http://x/y).\n\n```ts\nconst a = 1;\n```\n\n- jedan\n- dva\n\n| a | b |',
    'Plain sentence with `inline code` and *italics* and ~~gone~~.',
    `${'Dugačak odgovor. '.repeat(200)}`,
    '```\nunterminated fence',
  ];
  for (const s of samples) {
    assert.equal(speakableText(s), capForSpeech(stripForSpeech(s)), JSON.stringify(s.slice(0, 40)));
  }
});

test('the voice button sits in the composer beside the microphone', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const mic = src.indexOf('data-act="mic"');
  const voice = src.indexOf('data-act="voice-mode"');
  assert.ok(mic > 0 && voice > 0, 'both buttons must exist');
  // Neighbours in the template: from the end of the mic's tag to the start of
  // the voice button's, nothing but a comment.
  const between = src.slice(mic, src.lastIndexOf('<button', voice)).replace(/<!--[\s\S]*?-->/g, '');
  assert.match(between, /^data-act="mic"[^>]*><\/button>\s*$/, `mic and voice button must be neighbours, found: ${between.slice(0, 200)}`);

  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.match(css, /\.fo-voice-btn::before[\s\S]*?mask:\s*var\(--fo-glyph-voice\)/, '.fo-voice-btn wears the token');
  assert.match(css, /--fo-glyph-voice:\s*url\("data:image\/svg\+xml,/, 'the glyph is inline (webview CSP)');
});

test('the strip carries every hook voice.js queries', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const queried = [...voice.matchAll(/querySelector\('\[(data-[a-z-]+)(?:="([^"]+)")?\]'\)/g)].map((m) =>
    m[2] ? `${m[1]}="${m[2]}"` : m[1],
  );
  assert.ok(queried.length >= 8, `voice.js queries read as ${queried.length}: the scan is broken`);
  for (const q of queried) assert.ok(src.includes(q as string),`app.js has no ${q}, so voice mode would silently not wire up`);
});

test('the old hands-free switch is gone from the mode menu', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const menu = src.match(/<details[^>]*data-menu="mode"[\s\S]*?<\/details>/);
  assert.ok(menu, 'the mode menu must exist');
  assert.doesNotMatch(menu[0], /conversation-toggle|data-act="voice-mode"/);
  assert.match(menu[0], /data-act="speak-toggle"/, 'Read aloud stays in the menu');
});

test('setState is the only writer of the voice state', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const writes = [...voice.matchAll(/\.dataset\.voiceState\s*=/g)];
  assert.equal(writes.length, 2, 'bar + button, both inside setState');
  const setState = voice.match(/function setState\([\s\S]*?\n {2}\}/);
  assert.ok(setState, 'setState must exist');
  assert.equal([...setState[0].matchAll(/\.dataset\.voiceState\s*=/g)].length, 2);
});

test('the figure opens its mouth by loudness: shut on silence, half, then wide', () => {
  assert.equal(mouthFor(0), 0);
  assert.equal(mouthFor(Number.NaN), 0, 'a broken reading never opens the mouth');
  assert.equal(mouthFor(0.05), 1);
  assert.equal(mouthFor(0.3), 2);
});

test('the figure page and its pictures are served, and voice.js tells it when Senka speaks', async () => {
  const daemon = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts'), 'utf8');
  const html = await readFile(join(WEB, 'figure.html'), 'utf8');
  for (const src of html.match(/(?:src)="\/[^"]+"/g) ?? []) {
    const path = src.slice(5, -1);
    assert.ok(daemon.includes(`'${path}': { file:`), `${path} is not in the daemon's static list, so the figure would 404`);
  }
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  assert.match(voice, /new BroadcastChannel\('senka-figure'\)/);
  assert.match(voice, /postMessage\(\{ speaking: true \}\)/);
});

test('each character in the icon menu is one the page knows, with all its pictures served', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const daemon = await readFile(join(here, 'daemon.ts'), 'utf8');
  const menu = (await readFile(join(WEB, '..', 'app', 'main.js'), 'utf8')).match(/const CORNER_LOOKS = \{(.*)\}/)?.[1] ?? '';
  const ids = [...menu.matchAll(/(\w+):/g)].map((m) => m[1] as string);
  assert.deepEqual(ids, ['senka', 'iskra', 'kap', 'oblacko']);
  assert.ok((await readFile(join(WEB, 'figure.js'), 'utf8')).includes(`const LOOKS = ['${ids.join("', '")}'];`));
  for (const id of ids) {
    for (const part of ['base', 'eyes-closed', 'mouth-1', 'mouth-2']) {
      const file = `figure-${id}-${part}.png`;
      assert.ok(daemon.includes(`'/${file}': { file: '${file}'`), `${file} is not served`);
      assert.ok((await readFile(join(WEB, file))).length > 1000, `${file} is empty`);
    }
  }
});

test('the icon hidden from its own menu comes back from the one beside the clock', async () => {
  const main = await readFile(join(WEB, '..', 'app', 'main.js'), 'utf8');
  assert.match(main, /label: 'Prikaži ikonicu', click: showFigure/);
  // Shown again it lets clicks through; only a page that reports every move takes them back.
  assert.match(await readFile(join(WEB, 'figure.js'), 'utf8'), /addEventListener\('mousemove', \(e\) => shell\.hover\(corner\.contains\(e\.target\)\)\)/);
  assert.match(main, /function showFigure\(\)[\s\S]*?figure\.showInactive\(\)/);
});

test('the icon sleeps while idle and is awake otherwise, and its line says whose words it holds', async () => {
  const html = await readFile(join(WEB, 'figure.html'), 'utf8');
  const js = await readFile(join(WEB, 'figure.js'), 'utf8');
  // Asleep is how the page starts: eyes shut and the sleeping mark, until the panel says otherwise.
  assert.match(html, /<div id="corner" data-state="idle"/);
  assert.match(html, /<div id="fig" data-mouth="0" data-eyes="closed">/);
  assert.match(html, /#corner\[data-state="idle"\] #zzz \{ display: block; \}/);
  assert.match(html, /#corner:not\(\[data-state="idle"\]\) #fig \{ animation: pulse/);
  assert.match(js, /fig\.dataset\.eyes = state === 'idle' \? 'closed' : 'open';/);
  assert.match(js, /if \(awake\(\)\) fig\.dataset\.eyes = 'closed';/, 'a blink never opens the eyes of a sleeping icon');
  // Senka's words are a cloud with its tail towards her, the owner's another colour with none; the panel says which.
  assert.match(html, /#bubble\[data-who="senka"\]::after/);
  assert.doesNotMatch(html, /#bubble\[data-who="owner"\]::after/);
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  assert.match(voice, /figure\.postMessage\(\{ state: now, text, who \}\)/);
  // A turn that ends while a step is on its way waits for the step: the verdict is never read mid-click.
  assert.match(voice, /if \(stepping > 0\) \{\s*turnEnded = \(\) => ended\(spoke\);\s*return;/);
  assert.match(voice, /if \(stepping === 0 && turnEnded !== null\) \{/);
});
