/**
 * Independent verification by gpt: a turn with no available worker must not
 * inherit the green success frame. Existing review tests cover failed reviews,
 * but all_unavailable is a separate terminal outcome rendered by drawAnswer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('an unavailable-worker answer has a warning or failure colour on both its label and frame', async () => {
  const [app, sheet] = await Promise.all([
    readFile(new URL('../web/app.js', import.meta.url), 'utf8'),
    readFile(new URL('../web/app.css', import.meta.url), 'utf8'),
  ]);
  const source = app.match(/^  function drawAnswer\([^]*?^  }/m)?.[0];
  assert.ok(source, 'the shared live and replay answer renderer exists');

  // Execute the shipped status-to-class mapping; only the DOM insertion is
  // replaced. No prose or earlier work card exists in this failed first turn.
  const draw = new Function('turn', 'taskCard', 'log', 'ASK_MARK',
    `${source}\nreturn drawAnswer;`)(
    (kind: string, _label: string, _text: string, extra: string) =>
      `fo-turn fo-${kind} ${extra}`,
    () => null, {}, '\u0000ask',
  ) as (label: string, report: string, status: string, prose: null, streamed: boolean) => string;

  const css = sheet.replace(/\/\*[^]*?\*\//g, '');
  // Resolve the simple class selectors used by the outcome palette, including
  // grouped selectors, specificity and source order. A base green rule alone
  // is therefore a failure, even if the renderer correctly names the status.
  function colour(classes: string, child: string, property: string): string {
    const present = new Set(classes.split(/\s+/));
    let value = '';
    let specificity = -1;
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const selector of rule[1]!.split(',')) {
        const match = selector.trim().match(/^((?:\.[\w-]+)+)\s+\.([\w-]+)$/);
        if (!match || match[2] !== child) continue;
        const required = match[1]!.slice(1).split('.');
        if (!required.every((name) => present.has(name))) continue;
        for (const declaration of rule[2]!.split(';')) {
          const colon = declaration.indexOf(':');
          if (declaration.slice(0, colon).trim() !== property) continue;
          if (required.length >= specificity) {
            specificity = required.length;
            value = declaration.slice(colon + 1).trim();
          }
        }
      }
    }
    return value;
  }

  const success = draw('gpt · done', 'Finished.', 'done', null, false);
  const failure = draw('gpt · all_unavailable', 'Every worker is unavailable.', 'all_unavailable', null, false);
  const observed: Record<string, string> = {};
  for (const [child, property] of [['fo-who', 'color'], ['fo-bubble', 'border-color']] as const) {
    assert.match(colour(success, child, property), /var\(--fo-ok\)/, 'success control resolves the existing green palette');
    observed[child] = colour(failure, child, property);
  }
  assert.deepEqual(
    Object.values(observed).map((value) => /var\(--fo-(?:warn|bad)\)/.test(value) && !/var\(--fo-ok\)/.test(value)),
    [true, true],
    `No worker finished: neither label nor frame may advertise success. Resolved colours: ${JSON.stringify(observed)}`,
  );

  assert.match(app, /'production-unconfirmed': \['The branch was sent, but production is not confirmed\.'/);
  assert.match(app, /'production-unconfirmed': \['Grana je poslata, ali produkcija nije potvrđena\.'/);

  // Every failed status, not only this one: none may resolve to green.
  for (const status of ['failed', 'merge-failed', 'production-unconfirmed', 'no_eligible_worker', 'rejected', 'interrupted']) {
    const classes = draw('x', 'y', status, null, false);
    for (const [child, property] of [['fo-who', 'color'], ['fo-bubble', 'border-color']] as const) {
      const value = colour(classes, child, property);
      assert.ok(/var\(--fo-bad\)/.test(value), `${status} ${child} must be red, got: ${value}`);
    }
  }
});
