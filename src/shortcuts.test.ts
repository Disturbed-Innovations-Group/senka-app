/**
 * Page-wide keyboard shortcuts and the help icon that lists them.
 *
 * Tab shows/hides the sessions rail, Q the plan panel, Shift+Tab arms a Multi
 * verb for the next message. The owner asked for the icon "like Stvorio": one
 * small button in a corner whose list says which keys exist.
 *
 * Two kinds of check. The guard that keeps a bare Q from firing while the
 * owner types is LIFTED out of web/app.js and run, because "typing a q types
 * a q" is behaviour, not wiring. The rest are source assertions, like
 * composer-menus.test.ts: that the list and the handler read one registry,
 * so a key cannot be live and undocumented or documented and dead.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const app = () => readFile(join(WEB, 'app.js'), 'utf8');
const css = () => readFile(join(WEB, 'app.css'), 'utf8');

/** A function declaration from app.js, whole, by name. */
function lift(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in app.js`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name} never closes`);
}

class FakeElement {
  tagName: string;
  attrs: Record<string, string>;
  isContentEditable: boolean;
  constructor(tag: string, attrs: Record<string, string> = {}, editable = false) {
    this.tagName = tag;
    this.attrs = attrs;
    this.isContentEditable = editable;
  }
  getAttribute(n: string): string | null {
    return this.attrs[n] ?? null;
  }
}

async function typingIn(): Promise<(el: unknown) => boolean> {
  const src = lift(await app(), 'typingIn');
  // Element and HTMLElement are the browser's; one fake class stands for both.
  return new Function('Element', 'HTMLElement', `${src}; return typingIn;`)(FakeElement, FakeElement) as (el: unknown) => boolean;
}

test('a bare key never fires while focus is in a text field', async () => {
  const typing = await typingIn();
  assert.equal(typing(new FakeElement('TEXTAREA')), true, 'the composer');
  assert.equal(typing(new FakeElement('INPUT')), true, 'an input with no type is text');
  assert.equal(typing(new FakeElement('INPUT', { type: 'search' })), true, 'the rail filter');
  assert.equal(typing(new FakeElement('SELECT')), true, 'a select takes letters too');
  assert.equal(typing(new FakeElement('DIV', {}, true)), true, 'contenteditable');
});

test('outside a text field the keys are the page\'s', async () => {
  const typing = await typingIn();
  assert.equal(typing(new FakeElement('BUTTON')), false, 'a button just clicked keeps no keys');
  assert.equal(typing(new FakeElement('INPUT', { type: 'checkbox' })), false);
  assert.equal(typing(new FakeElement('BODY')), false);
  assert.equal(typing(null), false, 'no focus at all');
});

test('the help list and the key handler read ONE registry', async () => {
  const src = await app();
  assert.match(src, /const SHORTCUTS = \[/, 'one registry');
  assert.match(src, /\[data-keys-list\]'\)\.replaceChildren\(\.\.\.SHORTCUTS\.map\(/, 'the list is drawn from it');
  assert.match(src, /SHORTCUTS\.find\(\(x\) => x\.run !== undefined && x\.match\(ev\)\)/, 'the handler matches against it');
  const reg = src.slice(src.indexOf('const SHORTCUTS = ['), src.indexOf('];', src.indexOf('const SHORTCUTS = [')));
  for (const keys of ["['Tab']", "['Q']", "['Shift', 'Tab']"]) {
    assert.ok(reg.includes(`keys: ${keys}`), `${keys} is in the registry`);
  }
});

test('only Shift+Tab may fire inside the composer, and only there', async () => {
  const src = await app();
  const reg = src.slice(src.indexOf('const SHORTCUTS = ['), src.indexOf('];', src.indexOf('const SHORTCUTS = [')));
  assert.equal((reg.match(/fields: 'composer'/g) ?? []).length, 1, 'exactly one key is allowed in the composer');
  assert.match(reg, /keys: \['Shift', 'Tab'\][^}]*fields: 'composer'/, 'and it is Shift+Tab');
  assert.match(src, /typingIn\(ev\.target\) && !\(s\.fields === 'composer' && ev\.target === input\)/, 'the guard runs before the shortcut');
  assert.match(src, /ev\.defaultPrevented \|\| ev\.isComposing \|\| ev\.ctrlKey \|\| ev\.altKey \|\| ev\.metaKey/, 'combinations stay with their owners');
});

test('Enter and Send go through the armed Multi mode; sending disarms it', async () => {
  const src = await app();
  assert.match(src, /e\.key === 'Enter' && !e\.shiftKey\) \{ e\.preventDefault\(\); void sendFromComposer\(\); \}/);
  assert.match(src, /else void sendFromComposer\(\);/);
  const fn = lift(src, 'sendFromComposer');
  assert.match(fn, /if \(multiNext === null\) return send\(\);/, 'unarmed is the ordinary turn');
  assert.ok(fn.lastIndexOf('setMultiNext(null)') < fn.indexOf('sendMulti(mode)'), 'one-shot: disarmed before it fires');
  assert.ok(fn.indexOf('setMultiNext(null)') < fn.indexOf('send(true)'), 'Plan too: off before its one message goes');
  // The menu's own order: think (Chat, Plan, Research, Consensus), work, check.
  assert.match(src, /const MULTI_CYCLE = \[null, 'chat', 'plan', 'research', 'consensus', 'subtasks', 'fanout', 'review', 'verify'];/, 'the cycle comes back to off');
});

test('the icon sits in the rail foot beside the gear and the plan panel can be minimized', async () => {
  const src = await app();
  const start = src.indexOf('<div class="fo-rail-foot">');
  const foot = src.slice(start, src.indexOf('</aside>', start));
  assert.match(foot, /class="fo-keys" data-keys/, 'the icon is in the rail foot (owner, 2026-10-26)');
  assert.ok(foot.indexOf('data-act="keys"') < foot.indexOf('data-act="settings"'), 'before the gear');
  const style = await css();
  assert.match(style, /\.fo-shell\[data-side-state="closed"\] \.fo-side \{/, 'Q minimizes the panel');
  // Measured while building this: a data-side attribute on the shell made
  // $('[data-side]') -- how the panel is found -- match the shell first.
  assert.doesNotMatch(src, /shell\.dataset\['side'\]/, 'the shell never carries data-side');
  assert.match(style, /\.fo-keys:hover \.fo-keys-panel/, 'hover opens the list');
});

test('the eye beside the compass sends the status question through send()', async () => {
  const src = await app();
  const compass = src.indexOf('data-act="compass-info"');
  const eye = src.indexOf('data-act="status-eye"');
  assert.ok(compass !== -1 && eye > compass && eye < src.indexOf('data-act="route-info"'), 'right after the compass mark');
  assert.match(await css(), /\.fo-compass-mark\[hidden\] \+ \.fo-status-eye \{ display: none; \}/, 'and hidden with it');
  assert.match(src, /\$\('\[data-act="status-eye"\]'\)\.onclick = async \(\) => \{[\s\S]*?await send\(\);/);
});
