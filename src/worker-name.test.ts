/**
 * The working line and the rail row name WHO is working, not just that someone is.
 *
 * Owner's request: "when it says working, I want to see Kimi working or Claude
 * Code working -- and not only Kimi, but which model too." The name comes from
 * two daemon facts, and both paths are pinned here because each half alone is
 * the wrong answer:
 *
 *   - the route record carries the provider's LABEL ("Claude (subscription)")
 *     and the model the router PLANNED;
 *   - the usage-model broadcast carries the model that actually RAN, which
 *     differs on a plan-limit downgrade or a fallback mid-turn.
 *
 * Source assertions, like route-mark.test.ts: the display is DOM assembled by
 * a live panel, and what a refactor breaks here is a lookup property, not a
 * shape a browser test would catch sooner.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');
const DAEMON = join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts');

test('the working line is drawn from the worker map, never from a guess', async () => {
  const app = await readFile(APP, 'utf8');

  // working(true) builds the line with an EMPTY span and paints it from the
  // map: the name must come from noteWorker, not from whatever the last turn
  // happened to be.
  const at = app.indexOf("el.innerHTML = '<i></i><i></i><i></i><span></span>'");
  assert.notEqual(at, -1, 'working() builds an empty span, painted by paintWorker');
  assert.match(app, /paintWorker\(el\)/, 'working() paints the line as it is made');
  assert.match(app, /state\.worker\.get\(state\.sessionId\)/, 'paintWorker reads THIS session’s worker');
  assert.match(app, /'working'/, 'plain "working" survives when nothing is known');
});

test('the daemon names the planned worker on the route record, and the panel learns it', async () => {
  const daemon = await readFile(DAEMON, 'utf8');
  const app = await readFile(APP, 'utf8');

  // workerLabel exists so the line can say "Claude (subscription)" without the
  // panel holding a second copy of the registry.
  assert.match(daemon, /workerLabel: this\.labelOf\(/, 'routeSays carries the provider’s label');
  assert.match(app, /noteWorker\(\{ id: e\.provider, label: typeof e\.workerLabel/, 'the route event fills the worker map');
});

test('what RAN replaces what was planned', async () => {
  const daemon = await readFile(DAEMON, 'utf8');
  const app = await readFile(APP, 'utf8');

  // The model id off the usage record is live-only: the usage record itself is
  // never stored, so without this broadcast a reconnected panel could not know
  // the model until the outcome.
  assert.match(daemon, /type: 'usage-model'/, 'the daemon broadcasts the model as it answers');
  assert.match(daemon, /type: 'usage-model'.*model: e\.model/, 'the daemon hands the model id to the panel');
  assert.match(app, /case 'usage-model':/, 'the panel learns from it');
  assert.match(app, /model: f\.model !== undefined \? f\.model : old\.model/, 'a name with no model does not erase the one that ran');
});

test('a provider failing mid-turn moves the name, and says so in the log', async () => {
  const daemon = await readFile(DAEMON, 'utf8');
  const app = await readFile(APP, 'utf8');

  assert.match(daemon, /onHandoff: \(failed, next, reason\)/, 'the router tells the daemon about a handover and its reason');
  assert.match(daemon, /type: 'provider-failed'/, 'and the panel hears it');
  assert.match(daemon, /nextLabel, reason/, 'the original reason reaches the panel');
  assert.match(app, /case 'provider-failed':/, 'the panel moves the name at once');
  assert.match(app, /e\.reason \? ' \(' \+ e\.reason/, 'the handover line says why the first worker failed');
  assert.match(app, /takes over/, 'and the handover is a line in the conversation');
});

test('a running row in the rail names its worker', async () => {
  const app = await readFile(APP, 'utf8');

  // The row reads the SAME map the working line reads -- two places, one fact.
  assert.match(app, /const wk = busy \? state\.worker\.get\(s\.id\) : undefined/, 'the rail reads the worker map');
  assert.match(app, /fo-row-worker/, 'and draws it on the row');
});

test('a reopened session still running names its worker from the stored outcome', async () => {
  const app = await readFile(APP, 'utf8');

  // The usage record is never stored, so the replay has one place left to
  // learn the model from: the outcome of the turn that is STILL running.
  assert.match(app, /r\.t === 'outcome' && typeof r\.model === 'string'/, 'the replay learns the model from the outcome');
  assert.match(app, /state\.running\.has\(id\)\) working\(true\)/, 'and still shows the line when the session is running');
});
