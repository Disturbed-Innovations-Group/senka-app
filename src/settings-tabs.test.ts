/**
 * Every settings group reaches a tab.
 *
 * The panel used to be one scroll of twelve groups. It is now five tabs, and
 * the mapping between them lives in a `TABS` constant listing SCHEMA ids by
 * hand. That is the fault this file exists for: a group added to SCHEMA and
 * not named in TABS does not error, does not warn, and does not render -- it
 * is simply absent, and the way anyone finds out is by going looking for a
 * setting that used to be there.
 *
 * The constants are lifted out of the shipped files and evaluated, never
 * grepped: a regex over the source counts text it cannot read, and would stay
 * green through a group renamed inside a string it happened to match.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

/**
 * The ids of every group the schema declares.
 *
 * `pathToFileURL`, never the bare path: on Windows an absolute path starts
 * `C:\` and the ESM loader reads that leading `c:` as a URL scheme it does not
 * support. The import throws with a message about protocols rather than about
 * the file, which reads as the module being broken.
 */
async function schemaIds(): Promise<string[]> {
  const mod = (await import(pathToFileURL(join(WEB, 'settings.js')).href)) as {
    SCHEMA: { id: string; title: string }[];
  };
  return mod.SCHEMA.map((g) => g.id);
}

/**
 * `TABS` out of settings-ui.js, by brace matching.
 *
 * The module cannot simply be imported: it touches `document` at load. So the
 * one declaration is lifted and evaluated on its own. If it is ever renamed
 * or reshaped, this throws rather than silently testing nothing.
 */
async function tabs(): Promise<{ id: string; label: string; groups: string[]; extras: string[] }[]> {
  const src = await readFile(join(WEB, 'settings-ui.js'), 'utf8');
  const at = src.indexOf('const TABS = [');
  assert.notEqual(at, -1, 'TABS is no longer declared in web/settings-ui.js');

  const open = src.indexOf('[', at);
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.notEqual(end, -1, 'TABS has unbalanced brackets');

  const literal = src.slice(open, end + 1);
  return JSON.parse(JSON.stringify(eval(`(${literal})`))) as ReturnType<typeof tabs> extends Promise<infer T>
    ? T
    : never;
}

test('every schema group is shown on exactly one tab', async () => {
  const ids = await schemaIds();
  const placed = (await tabs()).flatMap((t) => t.groups);

  for (const id of ids) {
    const times = placed.filter((p) => p === id).length;
    assert.equal(times, 1, `group "${id}" appears on ${times} tabs; it must appear on exactly one`);
  }
});

test('no tab names a group the schema does not have', async () => {
  // The opposite fault, and the quieter one: a tab pointing at a deleted or
  // renamed group renders one section short and says nothing about it.
  const ids = new Set(await schemaIds());
  for (const t of await tabs()) {
    for (const g of t.groups) {
      assert.ok(ids.has(g), `tab "${t.id}" names "${g}", which is not in SCHEMA`);
    }
  }
});

test('the daemon-built sections are all placed too', async () => {
  // These are not in SCHEMA -- the UI builds them from the daemon's status --
  // so nothing above would notice if one stopped being rendered.
  const extras = (await tabs()).flatMap((t) => t.extras).sort();
  assert.deepEqual(extras, ['apps', 'balance', 'boundaries', 'cloud', 'computers', 'creator', 'facts', 'intro', 'memory', 'phone', 'reach', 'schedules', 'skills', 'team'], 'every UI-built section is on a tab');

  // And each one is a branch the builder actually answers to. A name with no
  // branch returns null and the section silently disappears.
  const src = await readFile(join(WEB, 'settings-ui.js'), 'utf8');
  for (const name of extras) {
    assert.match(src, new RegExp(`name === '${name}'`), `buildExtra has no branch for "${name}"`);
  }
});

test('the tabs have distinct ids and readable labels', async () => {
  const ts = await tabs();
  assert.ok(ts.length >= 2, 'a single tab is not a tab strip');
  assert.equal(new Set(ts.map((t) => t.id)).size, ts.length, 'tab ids are unique');
  for (const t of ts) {
    assert.ok(t.label.trim() !== '', `tab "${t.id}" has no label`);
    // Long labels wrap the strip onto a second line on a narrow window.
    assert.ok(t.label.length <= 12, `tab label "${t.label}" is too long for the strip`);
  }
});
