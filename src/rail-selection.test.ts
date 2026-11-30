/**
 * The rail's selection arithmetic, run rather than read.
 *
 * `selectionState()` and the count in `deleteSelected()` are what decide how
 * many transcripts disappear when somebody clicks "Delete 3". A test that
 * greps app.js for the right-looking lines proves the text is present, not
 * that it computes anything -- and this project carries no DOM library, so
 * mounting the real panel is not available either.
 *
 * So the two functions are lifted out of the real file by name and evaluated.
 * The file on disk is the source, never a fixture: what breaks six months from
 * now is somebody editing app.js, and a copy here would stay green through it.
 * If the extraction stops matching, the test says so rather than passing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

/**
 * Pull one top-level `function name(...) { ... }` out of the client by brace
 * matching.
 *
 * Throws when it cannot find it, so a rename in app.js fails this file loudly
 * instead of leaving it asserting over nothing.
 */
function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);

  let depth = 0;
  let started = false;
  for (let i = head; i < src.length; i++) {
    const c = src[i];
    if (c === '{') {
      depth++;
      started = true;
    } else if (c === '}') {
      depth--;
      if (started && depth === 0) return src.slice(head, i + 1);
    }
  }
  throw new Error(`${name}() has unbalanced braces`);
}

/** `selectionState` bound to a state object this test controls. */
async function selectionState(state: {
  sessions: { id: string }[];
  running: Set<string>;
  selected: Set<string>;
}): Promise<{ ids: string[]; skipped: number }> {
  const src = await readFile(APP, 'utf8');
  const fn = lift(src, 'selectionState');
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const make = new Function('state', `${fn}; return selectionState();`) as (s: unknown) => {
    ids: string[];
    skipped: number;
  };
  return make(state);
}

const sessions = (...ids: string[]) => ids.map((id) => ({ id }));

test('a session that vanished from the rail stops counting', async () => {
  // The rail is redrawn from a 15s poll. A session someone else deleted must
  // drop out of the selection, or the bar offers to delete a row that is not
  // there and the batch delivers fewer than it promised.
  const state = {
    sessions: sessions('a', 'b'),
    running: new Set<string>(),
    selected: new Set(['a', 'b', 'gone']),
  };

  const { ids, skipped } = await selectionState(state);

  assert.deepEqual(ids.sort(), ['a', 'b']);
  assert.equal(skipped, 0, 'a vanished session is not "skipped", it is forgotten');
  assert.deepEqual([...state.selected].sort(), ['a', 'b'], 'and it is pruned from the selection itself');
});

test('a session mid-turn is kept, counted, and not deleted', async () => {
  // Deleting one row stops its turn on purpose -- the person is looking at
  // that row. A sweep is not aimed the same way, and this machine keeps ten
  // sessions open at once.
  const state = {
    sessions: sessions('a', 'busy'),
    running: new Set(['busy']),
    selected: new Set(['a', 'busy']),
  };

  const { ids, skipped } = await selectionState(state);

  assert.deepEqual(ids, ['a']);
  assert.equal(skipped, 1, 'the bar must be able to SAY one was kept');
  assert.ok(state.selected.has('busy'), 'still ticked -- it was kept, not dismissed');
});

test('everything ticked is running: nothing to delete, and the bar knows', async () => {
  const state = {
    sessions: sessions('x', 'y'),
    running: new Set(['x', 'y']),
    selected: new Set(['x', 'y']),
  };

  const { ids, skipped } = await selectionState(state);

  assert.deepEqual(ids, [], 'a batch of zero must not proceed');
  assert.equal(skipped, 2);
});

test('an empty selection asks for nothing', async () => {
  const { ids, skipped } = await selectionState({
    sessions: sessions('a'),
    running: new Set(),
    selected: new Set(),
  });
  assert.deepEqual(ids, []);
  assert.equal(skipped, 0);
});

test('the deleted count cannot exceed what actually went', async () => {
  // `gone = ids.length - failed.length`, and `failed` is only appended to when
  // `host.api` throws. Both hosts throw on a non-ok response, so a refused
  // delete cannot be counted as done -- the arithmetic rides on that, and this
  // pins it in the file where it would be edited.
  const src = await readFile(APP, 'utf8');
  const body = lift(src, 'deleteSelected');

  assert.match(
    body,
    /const gone = ids\.length - failed\.length - kept\.length;/,
    'the count is a subtraction over BOTH the failures and the refusals, not a tally',
  );
  // The delete must be AWAITED before the id leaves the selection, or a
  // rejected promise removes it anyway and the row reads as deleted.
  const order = body.indexOf('await host.api');
  const prune = body.indexOf('state.selected.delete(id)');
  assert.ok(order !== -1 && prune !== -1, 'both statements are present');
  assert.ok(order < prune, 'the delete is awaited BEFORE the id is dropped from the selection');
});

test('the batch asks the daemon to refuse a running session, not stop it', async () => {
  // The client's own running check reads a poll up to fifteen seconds old.
  // Without `?ifIdle` the daemon stops the turn and deletes anyway, so a
  // session that started work since it was ticked is killed after the bar
  // said it would be kept -- and a transcript does not come back.
  const src = await readFile(APP, 'utf8');
  const body = lift(src, 'deleteSelected');

  assert.match(body, /\?ifIdle/, 'the batch delete passes ifIdle');
  // Counted apart from failures: a session kept because it started work is
  // the promise being honoured, not a fault, and the bar says so separately.
  assert.match(body, /kept\.push\(id\)/, 'a refusal is recorded as kept');
  assert.ok(!/includes\('409'\)/.test(body), 'host.api throws the daemon MESSAGE, never the status code');
});

test('the batch re-reads the rail from the daemon before reporting', async () => {
  // The whole point of a batch is that several things changed at once, so the
  // client's own idea of the list is the least trustworthy thing in the room.
  const src = await readFile(APP, 'utf8');
  const body = lift(src, 'deleteSelected');
  assert.match(body, /await refreshStatus\(\)/, 'the list is re-read from the daemon');
});
