/**
 * The guided first entry (web/onboarding.js): three steps, shown once, with a
 * way out on every step. The rules that decide where a button or a key takes
 * the tour are pure, so they are held here without a browser; the wiring is
 * held by reading the three files that must agree for the tour to load at all.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(join(HERE, '..', rel), 'utf8');

type Step = { id: string; title: string; body: string; act?: string; example?: string };
type Copy = { of: (n: number, all: number) => string; skip: string; back: string; next: string; done: string; steps: Step[] };
const tour = (await import('../web/onboarding.js' as string)) as {
  SEEN_KEY: string;
  copyFor: (lang: string) => Copy;
  advance: (step: number, action: string, count?: number) => number | null;
  keyAction: (key: string, typing: boolean) => string | null;
};

test('the tour is three steps in both of the panel\'s languages, and every step has its words', () => {
  for (const lang of ['en', 'sr']) {
    const t = tour.copyFor(lang);
    assert.deepEqual(t.steps.map((s) => s.id), ['welcome', 'folder', 'message'], lang);
    for (const s of t.steps) assert.ok(s.title !== '' && s.body !== '', `${lang}/${s.id} has a title and a sentence`);
    assert.ok(t.steps[1]?.act, `${lang}: the folder step names its button`);
    assert.ok(t.steps[2]?.example, `${lang}: the message step carries an example to fill the composer with`);
    assert.ok(t.skip !== '' && t.next !== '' && t.done !== '' && t.back !== '');
  }
  assert.equal(tour.copyFor('sr').steps[0]?.title, 'Ovo je Senka');
  assert.equal(tour.copyFor('sr').skip, 'Preskoči');
  // Every other language reads the English, the way the panel's own copy does.
  assert.equal(tour.copyFor('de').steps[0]?.title, 'This is Senka');
});

test('next walks the three steps and ends the tour; skip ends it from anywhere; back stops at the first', () => {
  assert.equal(tour.advance(0, 'next'), 1);
  assert.equal(tour.advance(1, 'next'), 2);
  assert.equal(tour.advance(2, 'next'), null, 'the last step\'s button finishes');
  for (const step of [0, 1, 2]) assert.equal(tour.advance(step, 'skip'), null, `skip ends it at step ${step}`);
  assert.equal(tour.advance(2, 'back'), 1);
  assert.equal(tour.advance(0, 'back'), 0);
  assert.equal(tour.advance(1, 'something-else'), 1, 'an unknown action moves nothing');
});

test('Enter moves on, Escape leaves, and Enter typed into a field stays with the field', () => {
  assert.equal(tour.keyAction('Enter', false), 'next');
  assert.equal(tour.keyAction('Escape', false), 'skip');
  assert.equal(tour.keyAction('Escape', true), 'skip', 'Escape leaves even from the composer');
  // Step 3: Enter in the composer sends the first message -- the tour must not eat it.
  assert.equal(tour.keyAction('Enter', true), null);
  assert.equal(tour.keyAction('a', false), null);
});

test('the page loads the tour beside the app, the daemon serves it, and Settings can show it again', () => {
  const html = read('web/index.html');
  const guard = html.indexOf('if (!detachedPreview)');
  const at = html.indexOf("import('/onboarding.js')");
  assert.ok(guard !== -1 && at > guard, 'loaded after mount, and never in the detached preview window');
  assert.match(html.slice(at, at + 200), /setupOnboarding\(token\)/);

  assert.match(read('src/daemon.ts'), /'\/onboarding\.js': \{ file: 'onboarding\.js', type: 'text\/javascript; charset=utf-8' \}/);

  const src = read('web/onboarding.js');
  assert.match(src, /window\.senkaOnboarding = \{ open: /, 'the hook Settings calls');
  assert.match(src, /if \(!seen\(\)\) void openTour\(token\)/, 'shown by itself only until it was seen');
  assert.equal(tour.SEEN_KEY, 'fo-onboarded');
  // Finishing AND skipping both count as seen: close() is the one way out, and it remembers.
  const close = src.slice(src.indexOf('const close = () => {'), src.indexOf('const go = (action) => {'));
  assert.match(close, /remember\(\);/);
  assert.match(close, /document\.removeEventListener\('keydown', onKey, true\)/, 'the key listener leaves with the tour');
  assert.match(close, /clearInterval\(tick\)/);
  assert.match(close, /clearTimeout\(swap\)/, 'a step change still fading does not draw after the tour is gone');
  // Two openings asked for at once: the language is awaited, and only the newer one is mounted.
  assert.match(src, /const mine = \+\+opening;[\s\S]*?if \(mine !== opening\) return;/);

  const settings = read('web/settings-ui.js');
  assert.match(settings, /\{ id: 'profile', label: 'Profile', groups: \['profile'\], extras: \['intro'\] \}/);
  assert.match(settings, /if \(typeof window\.senkaOnboarding\?\.open !== 'function'\) return null;/, 'absent in the editor panel, which never loads the tour');
  assert.match(settings, /dismiss\(\);\s*window\.senkaOnboarding\.open\(\);/, 'the panel closes first: the tour points at the composer under it');
});
