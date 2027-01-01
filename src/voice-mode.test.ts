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

/** The lines a talk hands on, as [role, text, turn, part, interrupted]. */
function talkOf(id = 't') {
  const lines: unknown[][] = [];
  const talk = flow.privateTalks((l: any) => lines.push([l.role, l.text, l.turn, l.part, l.interrupted]))(id);
  return { talk, lines };
}

test('a talk hands each line on once: one per speaker and turn, closed when it is whole, never reopened by a late packet', () => {
  const { talk, lines } = talkOf();
  talk.write('user', 'Probna', 1);
  assert.deepEqual(lines, [], 'a line still being heard is not handed on');
  talk.write('user', 'Probna rečenica', 1, true);
  talk.write('user', 'Probna rečenica', 1, true);
  talk.write('user', '   ', 1, true);
  talk.write('assistant', 'Proveriću', 1);
  assert.deepEqual(lines, [['user', 'Probna rečenica', 1, undefined, undefined]], 'heard whole: handed on at once, and once');
  talk.write('assistant', 'Proveriću odmah.', 1);
  talk.finish();
  assert.deepEqual(lines[1], ['assistant', 'Proveriću odmah.', 1, undefined, undefined], 'hers when her turn ends');
  // She speaks again before the owner does: the rest of the same turn is a second part, never the first one again.
  talk.write('assistant', 'Proveriću odmah.', 1);
  talk.write('assistant', 'Proveriću odmah. Gotovo je.', 1);
  talk.finish();
  assert.deepEqual(lines[2], ['assistant', 'Gotovo je.', 1, 2, undefined]);
  // The owner talks over her: the next turn closes hers as interrupted.
  talk.write('assistant', 'Proveriću odmah. Gotovo je. A sada', 1);
  talk.write('user', 'Stani', 2, true);
  assert.deepEqual(lines.slice(3), [['assistant', 'A sada', 1, 3, true], ['user', 'Stani', 2, undefined, undefined]]);
  // The end of the talk closes what is open, and nothing is taken after it.
  talk.write('assistant', 'Dobro', 2);
  talk.close();
  talk.write('assistant', 'Zakasneli paket', 2);
  talk.write('user', 'Late', 3, true);
  talk.finish();
  assert.deepEqual(lines.slice(5), [['assistant', 'Dobro', 2, undefined, true]]);
  // Another talk numbers its turns from 1 again and shares nothing with this one.
  const other = talkOf('u');
  other.talk.write('user', 'Probna rečenica', 1, true);
  assert.equal(other.lines.length, 1);
});

test('packets that arrive out of order write no sentence twice (the kept talk of 2026-12-30, replayed)', () => {
  // As the ChatGPT voice delivered it: her line is everything said since the owner last spoke, the
  // owner's final text comes again after she began, and her final text comes after his next turn began.
  const ASKED = 'Okej, imam pitanje, kolika je širina ugradnog vodokotlića';
  const TOLD = 'Samo da proverim mere ugradnog vodokotlića. Standardni je širok oko 50 centimetara.';
  const { talk, lines } = talkOf();
  talk.write('user', ASKED, 1, true);
  talk.write('assistant', 'Samo', 1);
  talk.write('user', ASKED, 1, true);
  talk.write('assistant', TOLD, 1);
  talk.write('user', 'O', 2);
  talk.write('assistant', TOLD, 2);
  talk.write('user', 'Okej', 2, true);
  talk.write('assistant', TOLD, 2);
  talk.write('assistant', TOLD + ' Znači, računaj približno 50.', 2);
  talk.finish();
  // A later turn whose late packet carries only what she said last.
  talk.write('user', 'Hvala', 3, true);
  talk.write('assistant', 'Znači, računaj približno 50.', 3);
  talk.write('assistant', 'Znači, računaj približno 50. Nema na čemu.', 3);
  talk.close();
  assert.deepEqual(lines.map((l) => [l[0], l[1]]), [
    ['user', ASKED],
    ['assistant', TOLD],
    ['user', 'Okej'],
    ['assistant', 'Znači, računaj približno 50.'],
    ['user', 'Hvala'],
    ['assistant', 'Nema na čemu.'],
  ]);
  assert.equal(new Set(lines.map((l) => `${l[0]}:${l[2]}:${l[3] ?? 1}`)).size, lines.length, 'every line has its own name');
  // The Google voice gives no sign that the owner's sentence is whole: it closes when her turn ends.
  const g = talkOf('g');
  g.talk.write('user', 'Koliko', 1);
  g.talk.write('user', 'Koliko je sati', 1);
  g.talk.write('assistant', 'Devet.', 1);
  assert.deepEqual(g.lines, []);
  g.talk.finish();
  assert.deepEqual(g.lines.map((l) => [l[0], l[1]]), [['user', 'Koliko je sati'], ['assistant', 'Devet.']]);
});

test('what was said is read back from the session: the last three exchanges, or the last one about a topic', () => {
  const rows = [
    { role: 'user', text: 'Probna rečenica' }, { role: 'assistant', text: 'Proveriću', interrupted: true },
    { role: 'user', text: 'Druga tema' },
    { role: 'user', text: 'Šta smo pričali?' }, { role: 'assistant', text: 'O probi.' },
    { role: 'user', text: 'Sutradan' },
  ];
  assert.deepEqual(flow.recentLines(rows).map((r: any) => r.text), ['Probna rečenica', 'Proveriću', 'Druga tema', 'Sutradan'], 'a question about the talk is not a topic of it');
  assert.deepEqual(flow.recentLines(rows, 'probna').map((r: any) => [r.text, r.interrupted]), [['Probna rečenica', undefined], ['Proveriću', true]]);
  assert.deepEqual(flow.recentLines(rows, 'nema toga'), []);
  assert.deepEqual(flow.recentLines([]), []);
});

test('the spoken finding comes from the verified report, never its introductory question', () => {
  const line = flow.briefAnswer({ task: 'Proveri DeepSeek', report: '1. **Šta se desilo:** U čemu je problem?\n4. **Šta sam promenila:** Vratila sam vezu. <!-- hidden -->' });
  assert.equal(line, 'Proveri DeepSeek. Vratila sam vezu.');
  for (const s of ['Možda proveri DeepSeek', 'Nemoj proveriti DeepSeek', 'Proveri DeepSeek?', 'Jesi li proverila DeepSeek']) {
    assert.equal(flow.isOwnersOrder('Proveri DeepSeek', s), false);
  }
});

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
    for (const part of ['base', 'asleep', 'eyes-closed', 'mouth-1', 'mouth-2']) {
      const file = `figure-${id}-${part}.png`;
      assert.ok(daemon.includes(`'/${file}': { file: '${file}'`), `${file} is not served`);
      assert.ok((await readFile(join(WEB, file))).length > 1000, `${file} is empty`);
    }
  }
});

test('the icon comes in six sizes, small is the default, and the page zooms her to the window (owner, 2027-01-01)', async () => {
  const main = await readFile(join(WEB, '..', 'app', 'main.js'), 'utf8');
  const cut = (start: string, end: string): string => {
    const at = main.indexOf(start);
    assert.notEqual(at, -1, start);
    return main.slice(at, main.indexOf(end, at) + end.length);
  };
  // The shipped table and functions, over what corner.json holds.
  const source = [cut('const CORNER_SIZES = ', '\n'), cut('const size = ', '\n'), cut('function cornerSize() {', '\n}')].join('');
  const windowFor = (saved: unknown): { width: number; height: number } => new Function('cornerPrefs', `${source}\nreturn cornerSize();`)(() => ({ size: saved }));
  assert.deepEqual(windowFor(undefined), { width: 304, height: 144 }, 'nothing picked: small, the one she starts in');
  assert.deepEqual(windowFor('toString'), { width: 304, height: 144 }, 'a size nobody offers is the default, not a crash');
  assert.deepEqual(['tiny', 'xsmall', 'small', 'normal', 'large', 'xlarge'].map((id) => windowFor(id)), [{ width: 232, height: 72 }, { width: 268, height: 108 }, { width: 304, height: 144 }, { width: 340, height: 180 }, { width: 394, height: 234 }, { width: 448, height: 288 }]);
  // Every place that sizes the window asks cornerSize, and a pick from the menu is saved and applied at once.
  assert.doesNotMatch(main, /CORNER_WIDTH|CORNER_HEIGHT/);
  assert.match(main, /label: 'Size',[\s\S]*?click: \(\) => \(saveCorner\(\{ size: id \}\), placeFigure\(\)\)/);
  // The page follows the window: she is drawn at 180 px and zoomed to its height.
  assert.match(await readFile(join(WEB, 'figure.js'), 'utf8'), /corner\.style\.zoom = window\.innerHeight \/ 180;\r?\n\};\r?\naddEventListener\('resize', fit\);\r?\nfit\(\);/);
  assert.match(await readFile(join(WEB, 'figure.html'), 'utf8'), /#corner \{ position: absolute; right: 0; bottom: 0; width: 180px; height: 180px;/);
});

test('the icon stands beside the chat field until it is dragged, and snaps back from its menu (owner, 2027-01-01)', async () => {
  const main = await readFile(join(WEB, '..', 'app', 'main.js'), 'utf8');
  const from = main.indexOf('let docked = null;');
  const source = main.slice(from, main.indexOf('/** (Re)load the figure', from));
  let prefs: { right?: number; bottom?: number } = {};
  let placed: unknown = null;
  let minimized = false;
  let composer = { right: 1870, bottom: 1380 };
  const electron = {
    screen: {
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 2560, height: 1392 } }],
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1392 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1392 } }),
    },
  };
  const figure = { isDestroyed: () => false, setBounds: (b: unknown) => { placed = b; } };
  const win = { isVisible: () => true, isMinimized: () => minimized, getContentBounds: () => ({ x: 0, y: 0 }) };
  const page = { webContents: { executeJavaScript: async () => composer, getZoomFactor: () => 1 } };
  const { follow, place } = new Function('require', 'figure', 'win', 'page', 'showing', 'cornerDrag', 'cornerPrefs', 'cornerSize', 'CORNER_SIZES', 'size',
    `${source}
return { follow: followComposer, place: placeFigure };`)(
    () => electron, figure, win, page, 'senka', null, () => prefs, () => ({ width: 304, height: 144 }), { small: ['Small', 144] }, () => 'small');
  await follow();
  assert.deepEqual(placed, { x: 1710, y: 1236, width: 304, height: 144 }, 'her square starts at the field, bottoms level');
  minimized = true;
  composer = { right: 500, bottom: 500 };
  await follow();
  place();
  assert.deepEqual(placed, { x: 1710, y: 1236, width: 304, height: 144 }, 'the window is away: she stays');
  minimized = false;
  prefs = { right: 900, bottom: 700 };
  place();
  await follow();
  assert.deepEqual(placed, { x: 596, y: 556, width: 304, height: 144 }, 'dragged: she stays where she was put');
  assert.match(main, /label: 'Snap next to the chat field', click: \(\) => \(saveCorner\(\{ right: undefined, bottom: undefined \}\), placeFigure\(\), followComposer\(\)\)/);
  assert.match(main, /setInterval\(\(\) => void followComposer\(\), 500\)/);
  assert.match(await readFile(join(WEB, 'app.js'), 'utf8'), /<form class="fo-composer" data-composer>/);
});

test('the icon hidden from its own menu comes back from the one beside the clock', async () => {
  const main = await readFile(join(WEB, '..', 'app', 'main.js'), 'utf8');
  assert.match(main, /label: 'Show the icon', click: showFigure/);
  // Hidden for good: remembered across starts, offered only when the tray can bring it back, and that way back forgets it.
  assert.match(main, /tray === null \? \[\] : \[\{ label: 'Hide the icon for good'/);
  assert.match(main, /if \(figure === null && cornerPrefs\(\)\.hidden !== true\) createFigure\(\);/);
  assert.match(main, /function showFigure\(\) \{\s*saveCorner\(\{ hidden: undefined \}\);/);
  // Shown again it lets clicks through; only a page that reports every move takes them back.
  assert.match(await readFile(join(WEB, 'figure.js'), 'utf8'), /addEventListener\('mousemove', \(e\) => shell\.hover\(corner\.contains\(e\.target\)\)\)/);
  assert.match(main, /function showFigure\(\)[\s\S]*?figure\.showInactive\(\)/);
});

test('the icon follows the voice at once: asleep the moment the talk ends, a green light under it while it is on (owner, 2026-12-19)', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  // Every change of state is told to the icon in the same breath, not at the next second's reading.
  const setState = voice.match(/function setState\([\s\S]*?\n {2}\}/);
  assert.ok(setState);
  assert.match(setState[0], /tellFigure\(\);/);
  // The voice off is the icon asleep, whatever a session is doing or asking: a click that ended the talk left it awake.
  const now = voice.match(/function tellFigure\(\) \{[\s\S]*?const now = ([^;]+);/)?.[1];
  assert.ok(now);
  const icon = new Function('active', 'state', 'asking', 'working', `return (${now});`) as (active: boolean, state: string, asking: boolean, working: boolean) => string;
  assert.equal(icon(false, 'listening', true, true), 'idle', 'a worker\'s approval or a working session cannot keep it awake');
  assert.equal(icon(true, 'listening', true, false), 'waiting', 'an approval still shows while the voice is on');
  assert.equal(icon(true, 'listening', false, true), 'working');
  assert.equal(icon(true, 'speaking', false, false), 'speaking');
  // The click and the key end the talk through the page's own End.
  assert.match(voice, /addEventListener\('senka-talk', \(\) => \{\s*if \(active\) endBtn\.click\(\);/);
  // Today's Google bill stays on the strip; beside the icon only when most of the day's money is gone.
  assert.match(voice, /spendLine = s\.spentUsd >= s\.limitUsd \* 0\.8 \? null : detailEl\.textContent;/);

  const html = await readFile(join(WEB, 'figure.html'), 'utf8');
  const js = await readFile(join(WEB, 'figure.js'), 'utf8');
  assert.match(html, /#corner:not\(\[data-state="idle"\]\) #nap \{ --on: #4fd38a;/, 'green while she is on');
  assert.match(html, /#corner:not\(\[data-state="idle"\]\) #nap::before \{[^}]*background: var\(--on\)/);
  assert.match(js, /const doing = DOING\[state\] \?\? state;/);
  // The mute button: its word is said to the panel, and the icon says she is muted.
  assert.match(js, /channel\.postMessage\(\{ mute: 'toggle' \}\)/);
  assert.match(voice, /if \(e\.data\?\.mute === 'toggle'\) setHushed\(!hushed\);/);
  assert.doesNotMatch(html, /#corner\[data-state="idle"\] #mute \{ display: none; \}/);
  for (const s of ['idle', 'listening', 'thinking', 'speaking', 'working', 'waiting', 'error']) assert.match(js, new RegExp(`${s}: '`), `${s} has its word`);
});

test('a Google bill that answers after the talk ended is thrown away, one that answers in time is shown', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const start = voice.indexOf('  async function showGoogleSpend(seq) {');
  assert.notEqual(start, -1);
  const source = voice.slice(start, voice.indexOf('\n  }', start) + 4);
  type Bill = { spentUsd: number; limitUsd: number };
  for (const ended of [false, true]) {
    let release: (b: Bill) => void = () => {};
    const body = new Promise<Bill>((resolve) => {
      release = resolve;
    });
    const env = { fetch: async () => ({ ok: true, json: () => body }), host: { token: '' }, liveSeq: 1, active: true, detailEl: { textContent: '', hidden: true }, spendLine: null as string | null };
    // The shipped function over this state: End lands between the answer and its body.
    const show = new Function('env', `with (env) {\n${source}\nreturn showGoogleSpend;\n}`)(env) as (seq: number) => Promise<void>;
    const pending = show(1);
    await Promise.resolve();
    if (ended) {
      env.active = false;
      env.liveSeq++;
    }
    release({ spentUsd: 0.19, limitUsd: 2 });
    await pending;
    const line = ended ? '' : 'Google voice today: $0.19 of $2';
    assert.equal(env.detailEl.textContent, line);
    assert.equal(env.detailEl.hidden, ended);
    assert.equal(env.spendLine, ended ? null : line);
  }
});

test('the icon sleeps while idle and is awake otherwise, and its line says whose words it holds', async () => {
  const html = await readFile(join(WEB, 'figure.html'), 'utf8');
  const js = await readFile(join(WEB, 'figure.js'), 'utf8');
  // Asleep is how the page starts: eyes shut and the sleeping mark, until the panel says otherwise.
  assert.match(html, /<div id="corner" data-state="idle"/);
  assert.match(html, /<div id="fig" data-mouth="0" data-eyes="closed">/);
  assert.match(html, /#corner\[data-state="idle"\] #zzz \{ display: block; \}/);
  // Asleep is told by the night layer, never by greying the character out.
  assert.match(html, /#corner\[data-state="idle"\] #fig \.asleep \{ visibility: visible; \}/);
  assert.doesNotMatch(html, /\[data-state="idle"\] #fig \{ filter/);
  // The frame behind her: white awake, grey asleep; and an open window takes a new version by itself.
  assert.match(html, /#fig \.rim \{ --rim: #fff;/);
  assert.match(html, /#corner\[data-state="idle"\] #fig \.rim \{ --rim: #8b8d92; \}/);
  assert.match(js, /now !== loaded\) return location\.reload\(\)/);
  assert.match(html, /#corner:not\(\[data-state="idle"\]\) #fig \{ animation: pulse/);
  assert.match(js, /fig\.dataset\.eyes = state === 'idle' \? 'closed' : 'open';/);
  assert.match(js, /if \(awake\(\)\) fig\.dataset\.eyes = 'closed';/, 'a blink never opens the eyes of a sleeping icon');
  // Senka's words are a cloud with its tail towards her, the owner's another colour with none; the panel says which.
  assert.match(html, /#bubble\[data-who="senka"\]::after/);
  assert.doesNotMatch(html, /#bubble\[data-who="owner"\]::after/);
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  assert.match(voice, /figure\.postMessage\(\{ state: now, text, who, muted, mic, jobs \}\)/);
  // A turn that ends while a step is on its way waits for the step: the verdict is never read mid-click.
  assert.match(voice, /if \(stepping > 0\) \{\s*turnEnded = \(\) => ended\(spoke\);\s*return;/);
  assert.match(voice, /if \(stepping === 0 && turnEnded !== null\) \{/);
});

test('TODO -611: in the classic voice the words for sleep end the talk themselves and are never sent on as a task', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const fn = voice.match(/function submitAsMessage\(text\) \{[\s\S]*?\n {2}\}/);
  assert.ok(fn, 'submitAsMessage must exist');
  const run = (said: string): { ended: number; proposed: unknown[] } => {
    const seen = { ended: 0, proposed: [] as unknown[] };
    new Function('record', 'end', 'setState', 'propose', 'tr', `let ownerTurn = 0;\n${fn[0]}\nreturn submitAsMessage;`)(
      () => true, () => void seen.ended++, () => {}, (p: unknown) => void seen.proposed.push(p), (en: string) => en,
    )(said);
    return seen;
  };
  for (const said of ['idi na spavanje', 'Idi na spavanje.', 'Senka, idi na spavanje!', 'spavaj', 'Laku noć.', 'laku noc', 'To je sve.', 'Go to sleep.', 'Good night']) {
    assert.deepEqual(run(said), { ended: 1, proposed: [] }, said);
  }
  // A sentence that only contains the words is still something to do.
  for (const said of ['idi na spavanje posle ovog zadatka', 'napiši mi poruku za laku noć', 'to je sve što treba da stoji u naslovu']) {
    const out = run(said);
    assert.equal(out.ended, 0, said);
    assert.deepEqual(out.proposed, [{ kind: 'task', session: 'current', task: said }], said);
  }
});
