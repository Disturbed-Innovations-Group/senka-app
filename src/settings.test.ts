/**
 * What the settings panel may and may not change.
 *
 * Most of these are not about a control working -- they are about the three
 * things that must stay impossible no matter what anyone flips. A settings
 * panel is the natural place for a safety boundary to erode: every item in it
 * is, by definition, something someone wanted to be able to change.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Daemon } from './daemon.ts';
import { decide } from './policy.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

const read = (f: string) => readFile(join(WEB, f), 'utf8');

test('an API key can be set, but never displayed or stored in the browser', async () => {
  // THIS TEST WAS REVERSED, deliberately, and the old rule is recorded rather
  // than deleted. It used to assert the panel offered no way to set an API key
  // at all, because a field holding a secret puts it through the page, the DOM
  // and any screenshot. That reason was real and still is.
  //
  // What changed is the alternative. Keys arrived only from a second
  // repository's secrets.ps1, so this daemon could not run without it, and an
  // operator holding an API key had no way in. The risk is now ANSWERED instead
  // of avoided, and the answers are what this test pins down:
  //
  //   - the control exists, and it is write-only
  //   - its value never enters localStorage (defaults() omits it, save() strips it)
  //   - nothing reads a key back, so there is nothing to display
  //
  // The daemon-side half -- encryption at rest, policy denying workers the file,
  // the redactor knowing the values -- is proven in keys.test.ts,
  // keys-lookup.test.ts and keys-e2e.test.ts.
  const src = await read('settings.js');
  const ui = await read('settings-ui.js');

  // The control exists. Asserting the negative of the old rule is not enough:
  // a renamed control type would make every assertion below vacuous.
  assert.match(src, /type:\s*'secret'/, 'the key control must exist');

  // And it is excluded from browser storage BY MECHANISM, not by convention.
  assert.match(src, /DAEMON_OWNED/, 'daemon-owned control types are listed');
  assert.match(src, /isDaemonOwned/, 'and the list is consulted');
  // save() must filter rather than trust its caller: the second barrier.
  assert.match(src, /const allowed = defaults\(\)/, 'save() strips keys it does not own');

  // No key NAME is hard-coded into the panel. The names come from the daemon's
  // live provider list, so the panel cannot drift from what providers look for
  // -- and this machine's ANTROPHIC spelling is never duplicated here.
  for (const forbidden of ['ANTHROPIC', 'OPENAI', 'GOOGLE_AI', 'DEEPSEEK', 'KIMI']) {
    assert.ok(!src.includes(forbidden), `key names come from the daemon, not from settings.js (${forbidden})`);
  }

  // Write-only, in the renderer: a password field, cleared after the request
  // whatever its outcome.
  assert.match(ui, /value\.type = 'password'/, 'the key field is a password input');
  assert.match(ui, /finally \{[\s\S]{0,300}?value\.value = ''/, 'the field is cleared even on failure');
});

test('the panel never puts the token on screen', async () => {
  // The boundary is DISPLAY, not touch. The panel may put the token into a
  // link the human copies -- that is the one thing that stops a 43-character
  // secret being typed on a phone keyboard, which is how one ended up pasted
  // into a chat window. What it must never do is render the value, where a
  // screenshot or a shoulder captures it.
  //
  // This test was stricter before: it banned the string `fo-token` outright.
  // That forbade the copy link as well, and it would have been the wrong
  // thing to relax quietly, so the distinction is written down here.
  const ui = await read('settings-ui.js');
  const code = ui.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  // Never set as the visible content of an element.
  assert.ok(!/textContent\s*=\s*[^;]*\btoken\b/.test(code), 'the token is never element text');
  assert.ok(!/el\([^)]*,\s*token\b/.test(code), 'and never passed as a label');

  // No token field in the schema it renders: that would be an input carrying
  // a secret through the DOM.
  assert.ok(!/\btoken\s*:/.test(code), 'no token field in the schema it renders');
});

test('a token the panel does handle goes to the clipboard, not the screen', async () => {
  // The positive half of the rule above. Without this, a future change could
  // satisfy the ban by removing the feature rather than by keeping it safe.
  const ui = await read('settings-ui.js');
  assert.match(ui, /clipboard\.writeText/, 'the link is copied');
  assert.match(ui, /contains your access token/, 'and the risk is stated in words');

  // The fallback, when the clipboard is refused: it shows the ADDRESS, never
  // the link. A visible field holding a working credential is a screenshot
  // away from being someone else's, which is the rule this panel keeps.
  const fallback = /catch \{[\s\S]*?field\.value = ([^;]+);/.exec(ui)?.[1] ?? '';
  assert.notEqual(fallback, '', 'there is a fallback');
  assert.ok(!/\btoken\b/.test(fallback), `the fallback field carries no token: ${fallback}`);
});

test('the panel states the boundary rather than leaving it absent', async () => {
  // A panel that silently omits these leaves the reader hunting for a field
  // that does not exist. Naming it is shorter than the search.
  const ui = await read('settings-ui.js');
  assert.match(ui, /Not settings/);
  assert.match(ui, /'Reading an API key back'/);
  assert.match(ui, /vault/);
});

test('no setting can make auto-approval cover irreversible deletion', async () => {
  // The policy gate is the enforcement; this pins that no client value reaches
  // it in a way that could widen it. autoApprove is the ONLY approval-shaped
  // flag the session carries, and it is already proven not to cover deletion.
  const schema = await read('settings.js');
  const approvalKeys = [...schema.matchAll(/key:\s*'([a-zA-Z]*[Aa]pprove[a-zA-Z]*)'/g)].map((m) => m[1]);

  assert.deepEqual(approvalKeys, ['autoApprove'], 'exactly one approval flag, and it is the known one');

  // And that one still stops for a database delete, with the flag on.
  const ctx = { workDir: process.cwd(), scope: [], autoApprove: true };
  for (const cmd of ['psql -c "DROP TABLE x"', 'psql -c "DELETE FROM assets"']) {
    assert.equal(decide({ tool: 'bash', input: { command: cmd } }, ctx).kind, 'ask', cmd);
  }
});

test('every setting declares where its value lives', async () => {
  // The scope is what tells the reader whether a change does anything now, at
  // the next session, or after a restart -- the single most common way a
  // settings panel lies.
  const src = await read('settings.js');
  const groups = [...src.matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1]);
  const scopes = [...src.matchAll(/scope:\s*'(device|session|daemon)'/g)].map((m) => m[1]);

  assert.ok(groups.length > 0, 'there are groups');
  assert.equal(scopes.length, groups.length, 'every group declares a scope');
});

test('the client is injected with settings, never importing them', async () => {
  // The editor panel inlines app.js into a webview whose origin refuses a
  // remote ES import. An import here would work in the browser and blank the
  // panel -- correct on the surface you tested.
  const app = await read('app.js');
  assert.doesNotMatch(app, /^\s*import\s/m, 'app.js has no import statement');
  assert.match(app, /host\.settings/, 'it takes them from the host instead');
});

test('a missing settings module degrades to the old behaviour', async () => {
  // The extension can be older than the daemon. An absent module must hide the
  // button, not break the page.
  const app = await read('app.js');
  assert.match(app, /host\.settings \?\? null/, 'absence is handled explicitly');
  assert.match(app, /settingsBtn\.hidden = true/, 'and hides the control');
});

test('the daemon serves the settings modules', async () => {
  // They are separate files, so the allow-list has to name them: a client that
  // imports a 404 is a blank page.
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-set-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't' });
  const { port, close } = await daemon.start();

  try {
    for (const p of ['/settings.js', '/settings-ui.js']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type') ?? '', /javascript/, p);
    }
  } finally {
    await close();
  }
});

test('the static allow-list stays an allow-list', async () => {
  // Adding files is fine; a directory handler is not. This daemon runs shell
  // commands, and a path-traversal bug in one is not a static-file bug.
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts'), 'utf8');
  assert.match(src, /const STATIC: Record<string, \{ file: string; type: string \}>/);
  assert.ok(!/readdir\(join\(HERE, '\.\.', 'web'/.test(src), 'no directory listing of web/');
});

test('appearance is applied through variables, not layout', async () => {
  // A setting that rewrote the markup would break the moment the markup
  // changed, and silently: the control still moves, nothing happens.
  const src = await read('settings.js');
  assert.match(src, /setProperty\('--fo-scale'/);
  assert.match(src, /setProperty\('--fo-text-scale'/);
  assert.match(src, /dataset\['theme'\]/);
  assert.ok(!/innerHTML/.test(src), 'applying a preference never rewrites markup');
});

test('the stylesheet actually reads what the panel writes', async () => {
  // Measured concern: a variable nothing consumes is a setting that appears to
  // save and does nothing.
  const css = await read('app.css');
  for (const token of ['--fo-scale', '--fo-text-scale', '--fo-gap', '--fo-measure-composer']) {
    assert.match(css, new RegExp(`var\\(${token}\\b`), `${token} is consumed`);
  }
  assert.match(css, /\[data-theme="light"\]/);
  assert.match(css, /\[data-theme="contrast"\]/);
  assert.match(css, /\[data-density="compact"\]/);
});

test('the conversation spans the window; only the composer keeps a width and its slider', async () => {
  // Owner, 2026-10-15, after the Claude Code panel in VS Code: no reading
  // column for your messages, the work or the answers -- the three sliders of
  // 2026-10-05 are gone -- so the work fills a wide screen instead of sitting
  // in a strip down its middle. The composer keeps its own width, as before.
  const css = await read('app.css');
  const src = await read('settings.js');
  for (const re of [/--fo-measure-user/, /--fo-measure-work/, /--fo-measure-answer/, /--fo-measure:/, /var\(--fo-measure[,)]/]) {
    assert.doesNotMatch(css, re, `${re} is gone from the stylesheet`);
    assert.doesNotMatch(src, re, `${re} is gone from the settings`);
  }
  for (const key of ['widthUser', 'widthWork', 'widthAnswer']) {
    assert.doesNotMatch(src, new RegExp(`key: '${key}'`), `${key} is no longer a setting`);
  }
  const turn = /\n\.fo-turn \{[^}]*\}/.exec(css)?.[0] ?? '';
  assert.match(turn, /width: 100%/, 'a turn fills its column');
  assert.doesNotMatch(turn, /max-width/, 'with no cap');
  const card = /\n\.fo-work-card \{[^}]*\}/.exec(css)?.[0] ?? '';
  assert.doesNotMatch(card, /max-width|border:|background:/, 'the work card has no cap, no frame and no fill');
  assert.match(src, /key: 'widthComposer'/, 'the composer still has its slider');
  assert.match(src, /setProperty\('--fo-measure-composer'/, 'and it is written');
  assert.match(css, /\.fo-composer \{[^}]*max-width: var\(--fo-measure-composer\)/, 'and read');
});

test('three background colours: picked ones are written, unpicked ones hand back to the theme', async () => {
  // The owner asked for three colours (2026-10-06): the page, the conversation
  // behind the messages, and the messages. Called for real against a stand-in
  // shell, not grepped: what matters is which variables end up set.
  const mod = await import(new URL('../web/settings.js', import.meta.url).href);
  const props = new Map<string, string>();
  const shell = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (k: string, v: string) => void props.set(k, v),
      removeProperty: (k: string) => void props.delete(k),
    },
  };

  mod.applyAppearance(shell, { ...mod.defaults(), colorBg: '#112233', colorChat: '#445566', colorMsg: '#778899' });
  assert.equal(props.get('--fo-bg'), '#112233');
  assert.equal(props.get('--fo-chat-bg'), '#445566');
  assert.equal(props.get('--fo-msg-bg'), '#778899');

  // Reset (''), and anything that is not a #rrggbb, removes the override so
  // the theme's own colour applies again -- including after a theme switch.
  mod.applyAppearance(shell, { ...mod.defaults(), colorBg: '', colorChat: 'red; display:none', colorMsg: undefined });
  for (const v of ['--fo-bg', '--fo-chat-bg', '--fo-msg-bg']) assert.ok(!props.has(v), `${v} handed back to the theme`);

  // Defaults are empty, so nobody's page changes colour the day this ships.
  const d = mod.defaults();
  assert.deepEqual([d.colorBg, d.colorChat, d.colorMsg], ['', '', '']);

  // And the stylesheet reads what is written, with the old colour as fallback.
  const css = await read('app.css');
  assert.match(css, /\n\.fo-main \{[^}]*background: var\(--fo-chat-bg, transparent\)/, 'the conversation reads its colour');
  assert.match(css, /\n\.fo-bubble \{[^}]*var\(--fo-msg-bg, var\(--fo-panel\)\)/, 'a message reads its colour');
  assert.match(css, /\.fo-user \.fo-bubble \{\s*background: var\(--fo-msg-bg, color-mix\(/, 'your messages too');
  assert.match(css, /\.fo-assistant \.fo-bubble \{ background: var\(--fo-msg-bg, var\(--fo-raised\)\)/, 'and the answers');
});

test('the old single width carries over to the composer', async () => {
  // Someone who chose "Full width" before the split must not see the composer
  // snap back to the reading column. It used to carry over to all three
  // sliders; since 2026-10-15 the composer's is the only one left.
  const src = await read('settings.js');
  assert.match(src, /saved\.width === 'full' && !\('widthComposer' in saved\)\) base\.widthComposer = WIDTH_FULL/);
  assert.doesNotMatch(src, /base\[k\] = WIDTH_FULL/, 'no loop over widths that no longer exist');
});

test('the conversation text size is independent of the interface text size', async () => {
  // A custom property inherits its COMPUTED value, so the shell's --fo-font
  // reaches the log already multiplied by --fo-scale. The log must re-derive
  // the type scale from --fo-text-scale itself, or the second slider moves
  // nothing -- a setting that appears to save and does nothing.
  const css = await read('app.css');
  const log = css.match(/\n\.fo-log \{[^}]*\}/);
  assert.ok(log, '.fo-log rule found');
  for (const token of ['--fo-font:', '--fo-font-sm:', '--fo-font-xs:', '--fo-font-code:']) {
    assert.match(log[0], new RegExp(`${token} calc\\([^)]*var\\(--fo-text-scale\\)`), `${token} re-derived in .fo-log`);
  }
  assert.ok(!/var\(--fo-scale\)/.test(log[0]), 'the log never reads the interface scale');
  const textarea = css.match(/\n\.fo-composer textarea \{[^}]*\}/);
  assert.ok(textarea, '.fo-composer textarea rule found');
  assert.match(textarea[0], /var\(--fo-text-scale\)/, 'the composer text follows the conversation size');
});

test('a size saved before the split carries over to the conversation', async () => {
  // Someone who raised the single old slider to read comfortably must not see
  // the conversation drop back to 100% the day a second slider appears.
  const src = await read('settings.js');
  assert.match(src, /!\('textScale' in saved\) && typeof saved\.scale === 'number'/);
  assert.match(src, /base\.textScale = saved\.scale/);
});

test('saved settings merge over defaults, so a new setting is never undefined', async () => {
  // Someone who saved yesterday must not get `undefined` for a control added
  // today -- that reads as a broken control rather than a new one.
  const src = await read('settings.js');
  assert.match(src, /const base = defaults\(\)/);
  assert.match(src, /if \(k in base\)/, 'unknown keys from storage are ignored');
});
