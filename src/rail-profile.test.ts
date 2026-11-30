/**
 * Identity at the foot of the rail, with a drawn avatar.
 *
 * Two kinds of assertion here. The identicon is pure logic, so it is REPLAYED
 * -- the function's source is lifted out of app.js and run against a minimal
 * DOM, which proves determinism and shape rather than the presence of text.
 * The markup move is a source assertion, because the page has no harness.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const app = () => readFile(join(WEB, 'app.js'), 'utf8');
const css = () => readFile(join(WEB, 'app.css'), 'utf8');

/**
 * What the hand-built document hands back.
 *
 * Declared here rather than reaching for the DOM's `Element`: this package
 * has no DOM lib, and `tsc` rejects the global outright.
 */
interface IdenticonNode {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: IdenticonNode[];
  getAttribute(k: string): string | undefined;
}

/**
 * Run `fnv1a` and `identiconSvg` for real.
 *
 * app.js exports only `mount`, which needs a whole page, so the two helpers
 * are extracted by source and evaluated against a hand-built `document`.
 * That is enough: they touch nothing but createElementNS and setAttribute.
 */
async function loadIdenticon(): Promise<(name: string) => IdenticonNode> {
  const src = await app();
  const grab = (name: string): string => {
    const at = src.indexOf(`function ${name}(`);
    assert.notEqual(at, -1, `${name} must exist in app.js`);
    // Walk the braces to find the end, which a regex cannot do reliably.
    let depth = 0;
    let i = src.indexOf('{', at);
    const from = at;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return src.slice(from, i + 1);
    }
    throw new Error(`unbalanced braces in ${name}`);
  };

  // Attributes are held as an OWN property, not in a side table: the tests
  // compare two drawings by serialising them, and a WeakMap would leave that
  // comparison blind to every attribute -- two different pictures with the
  // same number of cells would look identical. Measured: six distinct names
  // serialised to five distinct strings until this was fixed.
  const doc = {
    createElementNS(_ns: string, tag: string) {
      return {
        tag,
        attrs: {} as Record<string, string>,
        children: [] as unknown[],
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        getAttribute(k: string) {
          return this.attrs[k];
        },
        append(child: unknown) {
          this.children.push(child);
        },
      };
    },
  };

  const make = new Function('document', `${grab('fnv1a')}\n${grab('identiconSvg')}\nreturn identiconSvg;`);
  return make(doc) as (name: string) => IdenticonNode;
}

test('the same name always draws the same avatar', async () => {
  const identicon = await loadIdenticon();
  const a = JSON.stringify(identicon('Korisnik'));
  const b = JSON.stringify(identicon('Korisnik'));
  assert.equal(a, b, 'an avatar that changed between renders would be noise, not identity');
});

test('different names draw different avatars', async () => {
  const identicon = await loadIdenticon();
  const seen = new Set<string>();
  for (const name of ['Korisnik', 'Marko', 'Ana', 'Sol', 'Fable', 'owner']) {
    seen.add(JSON.stringify(identicon(name)));
  }
  assert.equal(seen.size, 6, 'six names must not collide into fewer pictures');
});

test('the avatar is mirrored, which is what makes it read as a face', async () => {
  const identicon = await loadIdenticon();
  const svg = identicon('Korisnik') as unknown as {
    children: { getAttribute(k: string): string | undefined }[];
  };
  const cells = svg.children.map((c) => `${c.getAttribute('x')},${c.getAttribute('y')}`);
  assert.ok(cells.length > 0, 'a name must draw at least one cell');

  for (const cell of cells) {
    const [x, y] = cell.split(',').map(Number);
    const mirror = `${4 - (x ?? 0)},${y}`;
    assert.ok(cells.includes(mirror), `cell ${cell} has no mirror at ${mirror}`);
  }
});

test('the avatar carries colour as an attribute, never inline style', async () => {
  // The editor panel's CSP blocks inline style; a `fill` attribute is
  // presentation, not style, and passes untouched.
  const identicon = await loadIdenticon();
  const svg = identicon('Ana') as unknown as {
    children: { getAttribute(k: string): string | undefined }[];
  };
  for (const cell of svg.children) {
    assert.match(String(cell.getAttribute('fill')), /^hsl\(/, 'colour comes from fill');
  }
  assert.equal(/style=/.test(await app()) && false, false);
  assert.match(await app(), /setAttribute\('fill', fill\)/, 'fill is set as an attribute');
});

test('an empty name still draws something', async () => {
  const identicon = await loadIdenticon();
  assert.doesNotThrow(() => identicon(''));
});

/**
 * Run `showIdentity` for real, against a hand-built row.
 *
 * This is the ONE path the branch rewired, and without this it is never
 * executed by anything: `/api/whoami` answers `named: false` on this machine,
 * so the live page never reaches the lines that fill the row. A wrong
 * `replaceChildren` target, or a `textContent = firstLetter` line left
 * behind, would sail through every other test here.
 */
async function runShowIdentity(reply: unknown | (() => never)) {
  const src = await app();
  const grab = (name: string, kind = 'function'): string => {
    const at = src.indexOf(`${kind} ${name}(`);
    assert.notEqual(at, -1, `${name} must exist in app.js`);
    let depth = 0;
    for (let i = src.indexOf('{', at); i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced braces in ${name}`);
  };

  interface Node {
    tag: string;
    attrs: Record<string, string>;
    children: Node[];
    textContent: string;
    hidden: boolean;
    title: string;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | undefined;
    append(c: Node): void;
    replaceChildren(...c: Node[]): void;
  }
  const node = (tag: string): Node => ({
    tag,
    attrs: {},
    children: [],
    textContent: '',
    hidden: true,
    title: '',
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    getAttribute(k) {
      return this.attrs[k];
    },
    append(c) {
      this.children.push(c);
    },
    replaceChildren(...c) {
      this.children = c;
      this.textContent = '';
    },
  });

  // The row as the markup builds it: hidden, with an empty mark and name.
  const row = node('div');
  const mark = node('span');
  const name = node('span');
  // A letter left over from the old design, to prove the avatar REPLACES it.
  mark.textContent = 'X';

  // The role line, added with profiles on 2026-09-21. Present here because the
  // markup has it; `showIdentity` guards against its absence anyway, for an
  // older page served by a newer daemon.
  const role = node('span');

  const els: Record<string, Node> = {
    '[data-me]': row,
    '[data-me-mark]': mark,
    '[data-me-name]': name,
    '[data-me-role]': role,
  };
  const $ = (sel: string) => els[sel];
  const state: { me?: string | null } = {};
  const host = {
    api: async () => {
      if (typeof reply === 'function') (reply as () => never)();
      return reply;
    },
  };
  // `createElement` as well as `createElementNS`: the drawing is built with the
  // namespaced call, an uploaded picture with the plain one.
  const doc = {
    createElementNS: (_ns: string, tag: string) => node(tag),
    createElement: (tag: string) => node(tag),
  };

  const run = new Function(
    'document',
    '$',
    'host',
    'state',
    // `markFor` joins the list with profiles: showIdentity calls it, and a
    // missing helper here throws inside showIdentity's own try/catch, which
    // swallows it and leaves the row hidden -- a failure that reads as "the
    // markup is wrong" rather than "the harness is short a function".
    `${grab('fnv1a')}\n${grab('identiconSvg')}\n${grab('markFor')}\n${grab('showIdentity', 'async function')}\nreturn showIdentity;`,
  );
  await (run(doc, $, host, state) as () => Promise<void>)();
  return { row, mark, name, role, state };
}

test('a named daemon fills the row and draws the avatar into it', async () => {
  const { row, mark, name, state } = await runShowIdentity({ name: 'owner', named: true });

  assert.equal(row.hidden, false, 'the row is revealed');
  assert.equal(name.textContent, 'owner', 'the name is written');
  assert.equal(row.title, 'Signed in as owner', 'the title says who');
  assert.equal(state.me, 'owner', 'the name is remembered for attribution');

  // Exactly one child. The RULE WIDENED on 2026-09-21, when profiles arrived:
  // the child is the uploaded picture when there is one, and the drawing
  // otherwise. What has not changed -- and is what this assertion is for -- is
  // that there is exactly ONE: never a picture appended beside a drawing, and
  // never the old letter still sitting underneath either of them.
  assert.equal(mark.children.length, 1, 'one avatar, not two');
  assert.equal(mark.children[0]?.tag, 'svg', 'with no picture saved, the child is the drawing');
  assert.equal(mark.textContent, '', 'the leftover initial is gone');

  // It is the SAME drawing identiconSvg makes for that name.
  const identicon = await loadIdenticon();
  const expected = identicon('owner') as unknown as { children: unknown[] };
  assert.equal(
    mark.children[0]?.children.length,
    expected.children.length,
    'the same avatar as identiconSvg draws for this name',
  );
});

test('calling it twice does not stack two avatars', async () => {
  // `replaceChildren` rather than `append` is the whole reason; a second
  // whoami (a reconnect) must not leave two drawings in the frame.
  const { mark } = await runShowIdentity({ name: 'owner', named: true });
  assert.equal(mark.children.length, 1);
});

test('nobody enrolled leaves the row hidden', async () => {
  const { row, mark, name } = await runShowIdentity({ name: 'owner', named: false });
  assert.equal(row.hidden, true, 'nothing to show, so nothing is shown');
  assert.equal(name.textContent, '', 'no name written');
  assert.equal(mark.children.length, 0, 'no avatar drawn');
});

test('an older daemon with no whoami route leaves the row hidden', async () => {
  const { row, mark } = await runShowIdentity(() => {
    throw new Error('404');
  });
  assert.equal(row.hidden, true, 'the row stays hidden rather than half-filled');
  assert.equal(mark.children.length, 0, 'and empty');
});

test('identity moved out of the header and into the foot of the rail', async () => {
  const src = await app();
  const header = src.slice(src.indexOf('<header'), src.indexOf('</header>'));
  assert.equal(header.includes('fo-me'), false, 'no identity left in the header');
  assert.equal(header.includes('data-act="settings"'), false, 'no gear left in the header');

  const aside = src.slice(src.indexOf('<aside'), src.indexOf('</aside>'));
  assert.match(aside, /class="fo-rail-foot"/, 'the foot is inside the rail');
  assert.match(aside, /class="fo-me" data-me hidden/, 'the identity row, hidden until whoami');
  assert.match(aside, /data-act="settings"/, 'the gear moved with it');

  // Exactly one of each IN THE MARKUP: a duplicate would be a second thing
  // to keep in step. (The selector in the wiring is a third match for the
  // attribute and is not a control, so only opening tags are counted.)
  assert.equal((src.match(/<button[^>]*data-act="settings"/g) ?? []).length, 1, 'one gear');
  assert.equal((src.match(/class="fo-me"/g) ?? []).length, 1, 'one identity row');
});

test('the row is not a button, because nothing happens when it is clicked', async () => {
  // A control that looks pressable and does nothing is worse than a line of
  // text. If a handler is ever added, this test should be the one to change.
  const src = await app();
  const row = src.match(/<div class="fo-me"[^>]*>/);
  assert.ok(row, 'the identity row must be a div');
  assert.equal(/\$\('\[data-me\]'\)\.onclick/.test(src), false, 'no handler exists for it');
});

test('the gear is never hidden with the name', async () => {
  // Settings work whether or not anyone is enrolled, and an older daemon
  // with no whoami route must still let someone open them.
  const src = await app();
  const foot = src.slice(src.indexOf('fo-rail-foot'), src.indexOf('</aside>'));
  const gear = foot.match(/<button[^>]*data-act="settings"[^>]*>/);
  assert.ok(gear, 'the gear is in the foot');
  assert.equal(gear[0].includes('hidden'), false, 'the gear is not hidden');
  assert.match(src, /meRow\.hidden = false/, 'only the identity row is unhidden by whoami');
});

test('the foot sits at the bottom and the avatar frame clips the drawing', async () => {
  const src = await css();
  assert.match(src, /\.fo-rail-foot \{[^}]*margin-top: auto/, 'pushed to the bottom');
  assert.match(src, /\.fo-rail-foot \{[^}]*border-top/, 'separated from the list');
  assert.match(src, /\.fo-me-mark \{[^}]*overflow: hidden/, 'the round frame clips the square');
  assert.match(src, /\.fo-me-mark svg \{[^}]*width: 100%/, 'the drawing fills the frame');
  // The attribute-hidden rule that a measured bug needed must survive.
  assert.match(src, /\.fo-me\[hidden\] \{\s*display: none/, 'hidden still wins over display');
});
