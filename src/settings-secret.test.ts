/**
 * The promise in web/settings.js's header, enforced rather than trusted.
 *
 * That header says an API key never reaches this browser's storage. The panel is
 * built from a schema by a generic renderer, and the generic path ends in
 * `save()` -> `localStorage` -- so the ONLY thing keeping that promise true is
 * that daemon-owned controls are excluded from it. This file is what makes
 * "excluded" a fact instead of an intention.
 *
 * Run against the real web/settings.js, imported as a module. A reimplementation
 * here would prove that the copy in the test is safe.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

// A minimal localStorage, so settings.js can be imported in node at all, and so
// this test can read back exactly what it was asked to persist.
const written = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => written.get(k) ?? null,
  setItem: (k: string, v: string) => {
    written.set(k, v);
  },
  removeItem: (k: string) => {
    written.delete(k);
  },
};

const mod = (await import(
  pathToFileURL(join(process.cwd(), 'web', 'settings.js')).href
)) as {
  SCHEMA: readonly { id: string; scope: string; items: readonly { key: string; type: string }[] }[];
  defaults: () => Record<string, unknown>;
  save: (values: Record<string, unknown>) => boolean;
  isDaemonOwned: (item: { type: string }) => boolean;
};

const ALL_ITEMS = mod.SCHEMA.flatMap((g) => g.items);

describe('secrets never reach browser storage', () => {
  it('the schema HAS a secret control -- otherwise this file proves nothing', () => {
    // Without this, every assertion below would pass vacuously the day the
    // control is renamed or removed.
    assert.equal(
      ALL_ITEMS.some((i) => i.type === 'secret'),
      true,
      'no control of type "secret" in SCHEMA',
    );
    // Keys and models are one card list since 2026-09-24, rendered by the
    // 'secret' control. 'providers' stays daemon-owned so an older schema entry
    // of that type could never fall through to the storing path.
    assert.equal(mod.isDaemonOwned({ type: 'providers' }), true, '"providers" must stay daemon-owned');
  });

  it('defaults() omits every daemon-owned key', () => {
    const d = mod.defaults();
    for (const item of ALL_ITEMS) {
      if (!mod.isDaemonOwned(item)) continue;
      // Present-but-undefined is NOT good enough: `k in base` in load() would
      // then accept a stored value for it, and save() would persist one.
      assert.equal(item.key in d, false, `${item.key} must not appear in defaults()`);
    }
  });

  it('every NON-daemon key still has a default, so nothing was excluded by accident', () => {
    const d = mod.defaults();
    for (const item of ALL_ITEMS) {
      if (mod.isDaemonOwned(item)) continue;
      assert.equal(item.key in d, true, `${item.key} lost its default`);
    }
  });

  it('save() STRIPS a secret even when handed one directly', () => {
    written.clear();
    const secretItem = ALL_ITEMS.find((i) => i.type === 'secret');
    assert.ok(secretItem !== undefined);

    // The failure being guarded: some future code path puts the key into the
    // values object before calling save(). Two barriers, not one.
    mod.save({ theme: 'dark', [secretItem.key]: 'sk-should-never-be-stored-12345' });

    const raw = written.get('fo-settings') ?? '';
    assert.equal(raw.includes('sk-should-never-be-stored-12345'), false);
    assert.equal(raw.includes(secretItem.key), false);
    // And the legitimate setting beside it still saved -- stripping must not
    // throw the whole write away.
    assert.equal(raw.includes('dark'), true);
  });

  it('save() strips an unknown key too, not just the known secret one', () => {
    written.clear();
    mod.save({ theme: 'light', somethingInvented: 'value-x' } as Record<string, unknown>);
    const raw = written.get('fo-settings') ?? '';
    assert.equal(raw.includes('value-x'), false);
  });

  it('the daemon-owned sections are not marked device or session scope', () => {
    // Scope drives where a value lives. Either of those scopes would route these
    // through the storing path, whatever the renderer does.
    for (const group of mod.SCHEMA) {
      if (!group.items.some((i) => mod.isDaemonOwned(i))) continue;
      assert.equal(
        group.scope === 'device' || group.scope === 'session',
        false,
        `group "${group.id}" holds a daemon-owned control but is scope "${group.scope}"`,
      );
    }
  });
});

describe('the settings UI does not wire secrets into the storing path', () => {
  it('the renderer sends secret and providers controls down their own branch', async () => {
    // Source-level, because the DOM is not available here. Narrow on purpose: it
    // asserts the ONE branch that must exist, not the shape of the whole file.
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // The condition that diverts daemon-owned controls, read as a CONDITION:
    // from an `if (` to the `{` that opens its body, so nothing inside the
    // branch is mistaken for part of the guard.
    //
    // MEASURED 2026-09-21, after FOUR probes that were green while the thing
    // they claimed to check was gone or was never being read:
    //   - a 600-character budget the fourth member outgrew (659);
    //   - a `[^)]*` span that a wrapped condition ended early;
    //   - a `lastIndexOf` landing inside the ternary that picks the builder;
    //   - a nearest-`if` walk landing on that same ternary, where every type
    //     name appears EXCEPT `providers` -- it is the fallback and is never
    //     named -- so three names were read off the wrong construct entirely.
    // Every one of those failed for a reason unrelated to secrets while the
    // code was correct, which is how a guard quietly stops guarding.
    // ...and only the one whose BODY reaches `continue`. The panel has a second,
    // near-identical condition inside `control()` that merely picks a
    // placeholder element; it names the same four types, so a probe that
    // accepted any matching condition stayed green when the real divert was
    // deleted outright. Measured: mutant A survived until this filter existed.
    const conditions = [...src.matchAll(/\bif \(/g)]
      .map((m) => {
        const from = m.index ?? 0;
        const brace = src.indexOf('{', from);
        if (brace === -1) return { condition: '', body: '' };
        // The body up to the next `}` at the same indentation is hard to find
        // without parsing; a bounded slice after the brace is enough, because
        // `continue` is the FIRST thing that distinguishes these two branches.
        return { condition: src.slice(from, brace), body: src.slice(brace, brace + 900) };
      })
      .filter((c) => c.condition.includes("item.type === 'secret'") && c.body.includes('continue;'))
      .map((c) => c.condition);

    assert.ok(
      conditions.length > 0,
      'the panel must have a condition that diverts daemon-owned controls away from the storing path',
    );
    // At least one condition must name EVERY daemon-owned type: that is the
    // guard. Checked per-condition rather than across all of them, so a type
    // mentioned somewhere else cannot stand in for one missing here.
    const full = conditions.find((c) =>
      ['secret', 'providers', 'profile', 'accounts'].every((k) => c.includes(`'${k}'`)),
    );
    for (const kind of ['secret', 'providers', 'profile', 'accounts']) {
      assert.ok(
        full !== undefined && full.includes(`'${kind}'`),
        `${kind} must be diverted from the storing path too`,
      );
    }
    // The key field must be a password input, so it is not readable in a screen
    // share or a screenshot of the panel.
    assert.match(src, /value\.type = 'password'/);
    // And it must be cleared after the request, whatever the outcome.
    assert.match(src, /finally \{[\s\S]{0,300}?value\.value = ''/);
  });

  it('the panel never writes the whole provider overlay', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // The old cards staged edits into a copy of the overlay and PUT the whole
    // list back -- which twice destroyed entries (a replace instead of a merge;
    // an empty list after a failed read). Since 2026-10-01 every change is one
    // field on one provider (`/tiers`, `/enabled`), merged by the DAEMON
    // against the file on disk, so a stale or empty copy has nothing to erase.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/host\.api\('\/api\/providers',/.test(code), false, 'no whole-overlay PUT');
    assert.match(code, /\/api\/providers\/\$\{encodeURIComponent\(a\.providerId\)\}\/enabled/, 'on/off is per provider');
  });

  it('a failed read of the saved keys turns Add off instead of saving blind', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // A 200 without `keys`, or a refusal, read as "nothing saved" would send
    // a new key to the wrong spelling of its name and leave a second copy.
    assert.match(src, /if \(!Array\.isArray\(data\.keys\)\) throw new Error\('unexpected reply'\)/);
    assert.match(src, /add\.disabled = true;\s*list\.textContent = ''/, 'Add stays off until the list loads');
  });

  it('a 200 carrying refreshError says NOT in use, rather than "in use now"', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // The key IS saved when this comes back, so the route answers 200 -- but the
    // router did not rebuild. Printing "in use now" there would be the same
    // silent failure in a new coat: the operator would believe a key is live
    // that is not.
    assert.match(src, /if \(data\.refreshError\)/, 'the key save must branch on refreshError');
    assert.match(src, /NOT in use yet/, 'and say so in words');
    // Both mutating panels, not just one.
    const branches = [...src.matchAll(/if \(data\.refreshError\)/g)];
    assert.equal(branches.length >= 2, true, 'keys AND providers must both report it');
  });

  it('the profile picker never uses createObjectURL or a blob: url', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

    // MEASURED, extension/src/extension.ts: the editor webview's CSP lists
    // `blob:` under media-src and NOT under img-src. A blob-backed preview
    // renders in the browser and is refused in the panel -- the exact
    // works-on-the-surface-you-tested failure this repo keeps recording.
    assert.doesNotMatch(code, /createObjectURL/, 'a blob url is refused by the editor webview img-src');
    assert.doesNotMatch(code, /['"`]blob:/, 'no blob: scheme anywhere in the shipped panel code');
    // And the one form that works on all three surfaces IS used.
    assert.match(code, /readAsDataURL/, 'the picker reads the file as a data: URI');
  });

  it('the profile control is daemon-owned, so a picture never reaches localStorage', async () => {
    const { readFile } = await import('node:fs/promises');
    const settings = await readFile(join(process.cwd(), 'web', 'settings.js'), 'utf8');
    assert.match(settings, /DAEMON_OWNED = new Set\(\[[^\]]*'profile'/, 'profile must be daemon-owned');

    const d = mod.defaults();
    assert.equal('profileCard' in d, false, 'no default, so save() can never carry it');
    written.clear();
    mod.save({ theme: 'dark', profileCard: 'data:image/png;base64,SHOULD-NOT-BE-STORED' });
    assert.equal((written.get('fo-settings') ?? '').includes('SHOULD-NOT-BE-STORED'), false);
  });

  it('removing a key reports a refusal instead of flickering the row back', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // The daemon refuses loudly when the store is unavailable. Swallowing that
    // made the row vanish and return with no message, and the obvious response
    // is to click again -- which fails the same silent way.
    assert.match(src, /Could not remove the key for \$\{who\}/);
    // And a refusal returns BEFORE the redraw, so the message stays on screen.
    assert.match(src, /if \(data\.ok !== true\) \{[\s\S]{0,200}?del\.disabled = false;\s*return;/);
  });

  it('a card saves under the name already stored, else the canonical one', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // A provider accepts several spellings (ANTHROPIC_API_KEY and ANTROPHIC).
    // Saving a replacement under the OTHER spelling would leave two stored
    // copies, and whichever the daemon reads first would silently win.
    assert.match(src, /const inStore = names\.find\(\(n\) => saved\.includes\(n\)\)/);
    assert.match(src, /const name = inStore \?\? names\[0\]/);
  });

  it('a switched-off provider keeps its row, so it can be switched back on', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(join(process.cwd(), 'web', 'settings-ui.js'), 'utf8');

    // The daemon keeps a retired provider out of `effective`, so the rows come
    // from /api/accounts, which carries retired ones as `enabled: false` (proven
    // in accounts.test.ts). The panel must draw them, with the switch.
    assert.match(src, /const off = a\.enabled === false/);
    assert.match(src, /if \(a\.providerId !== undefined\) buttons\.append\(onOff\(a, row\)\)/, 'the switch is drawn even when off');
  });
});
