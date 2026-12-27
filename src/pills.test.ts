/**
 * Two shortcuts beside the microphone: merge, and ship it.
 *
 * The owner asked for these so he would not have to type a branch name or a
 * phrase. What they must never become is a way for a MODEL to reach production:
 * `jobq.ps1`'s own `-ShipItPhrase` guard exists because a worker deciding on
 * its own that something is a ship-it is a worker that can publish. A button
 * the owner presses is the person speaking; a tool a model can call is not.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

test('no model can reach ship it', async () => {
  /**
   * The property everything else here depends on.
   *
   * `toolset.ts` decides what a run is offered. If `ship-it` ever appears there
   * -- or in the tool dispatch in `tools.ts` -- then a model that writes the
   * right call reaches production, and the confirmation in the panel becomes a
   * thing it simply routed around.
   */
  for (const file of ['toolset.ts', 'tools.ts', 'agent-loop.ts', 'delegate.ts']) {
    const src = await read('src', file).catch(() => '');
    assert.equal(
      /ship-?it/i.test(src),
      false,
      `${file} must not know ship-it exists; a model reads its tools from these`,
    );
  }

  // And the route is not something a tool can name. It is bound to a session
  // and POST-only; a model has no way to reach it, because nothing in its
  // toolset describes it. The route lives in merge-routes.ts since 2026-10-02;
  // the daemon must still be the one that calls it.
  const routes = await read('src', 'merge-routes.ts');
  assert.match(
    routes,
    /path\.endsWith\('\/ship-it'\) && req\.method === 'POST'/,
    'one session-bound path, POST only',
  );
  assert.match(await read('src', 'daemon.ts'), /await mergeRoute\(path, req, res, \{/, 'and the daemon routes to it');
});

test('the panel asks nothing more after the press or the ticks (owner, 2026-11-16)', async () => {
  const app = await read('web', 'app.js');
  const fn = app.slice(app.indexOf('async function pillShipIt('), app.indexOf('async function postShip('));
  assert.doesNotMatch(fn, /promotes the ticked branches|merges the ticked branches/, 'no second confirmation for a ticked ship');
  assert.match(fn, /No second confirmation/);
});


test('merge takes its branch from the session, never from the request', async () => {
  /**
   * The owner's actual ask: press it and it knows which branch this session has
   * been working on. A branch arriving in a request body would also be a branch
   * anything reaching the route could name.
   */
  const daemon = await read('src', 'daemon.ts');
  // The route body is in merge-routes.ts since 2026-10-02; its declaredTarget
  // is the daemon's own, handed in.
  const routes = await read('src', 'merge-routes.ts');
  const at = routes.indexOf("path.endsWith('/merge')");
  assert.notEqual(at, -1, 'the merge route exists');
  const block = routes.slice(at, at + 3600);
  assert.match(daemon, /declaredTarget: \(where\) => this\.declaredTarget\(where\)/, 'the daemon hands in its own declaredTarget');

  // From a FOLDER the session knows about, never from the request. WHICH
  // folder changed on 2026-09-23 -- the work is often in a worktree the session
  // did not start in -- so this pins the source rather than one expression.
  assert.match(block, /snap\.movedTo\?\.dir \?\? snap\.workDir/, 'the folder comes from the session');
  assert.match(block, /currentBranch\(where\)/, 'and the branch is read from that folder');
  assert.equal(/b\['branch'\]|body.*branch/i.test(block), false, 'and never taken from the request body');

  // The integration branch cannot be merged into itself, and WHICH branch that
  // is comes from the repository: Senka has no `development` at all.
  // Since 2026-09-27 through declaredTarget, which reads it with
  // integrationBranch and refuses a target the repository does not declare.
  assert.match(block, /declaredTarget\(where\)/, 'the target is read from the repo');
  assert.match(daemon, /private async declaredTarget\(where: string\)[\s\S]{0,1400}integrationBranch\(where\)/, 'through integrationBranch');
  assert.match(block, /branch === target/, 'and compared against it, not a hard-coded name');
  assert.equal(
    /branch === 'development' \|\| branch === 'main'/.test(block),
    false,
    'no hard-coded list of integration branches',
  );
});

test('both shortcuts QUEUE rather than doing the work themselves', async () => {
  // The queue serialises merges behind one lock and proves the outcome with
  // --is-ancestor. A second path running its own git merge is how two sessions
  // come to merge at the same moment.
  const daemon = await read('src', 'daemon.ts');
  const routes = await read('src', 'merge-routes.ts');
  const jobq = await read('src', 'jobq.ts');

  // Since 2026-10-02 every merge from Senka goes through the daemon's own
  // queue (one orchestrator per merge); a repository with its own
  // orchestrator is driven request-then-merge from the branch's folder.
  assert.doesNotMatch(routes, /submitMerge\(/);
  // `force` carries a promotion's one rerun past mq's kept red verdict.
  assert.match(daemon, /await mergeThroughOrchestrator\(this\.opts\.mqScriptPath, job\.where, branch, target, undefined, force, mergeWaitFile\(job\.id\)\)/);
  // The target always travels with it (2026-09-26): without it mq.ps1 merges
  // into whatever the folder it runs in holds.
  assert.match(daemon, /await mergeWithMq\(this\.opts\.mqScriptPath, into \?\? where, branch, target, undefined, force\)/);
  // Since 2026-09-24 ship it names the branches the owner ticked, after the
  // daemon has checked them against what is actually waiting ("only": the one copy made from them).
  assert.match(routes, /let shipBranches = chosen\.branches;/);
  assert.match(routes, /await submitShipIt\(queue, shipBranches, 60_000, approval\)/);
  // Neither submitter runs git directly -- both go through jobq.ps1.
  assert.match(jobq, /'submit', '-Type', 'merge'/);
  assert.match(jobq, /'submit', '-Type', 'ship-it', '-ShipItPhrase'/);
});

test('a machine with no queue says so instead of failing silently', async () => {
  const daemon = await read('src', 'daemon.ts');
  const routes = await read('src', 'merge-routes.ts');
  // Ship it (POST and the waiting sheet, in merge-routes.ts since 2026-10-02)
  // and the branch bar (daemon.ts) all say it -- the routes through the
  // NO_SHIP_PATH the daemon hands them.
  assert.match(daemon, /noShipPath: NO_SHIP_PATH/, 'the routes get the daemon\'s own sentence');
  const inRoutes = routes.match(/error: d\.noShipPath/g) ?? [];
  assert.equal(inRoutes.length, 2, `both ship-it routes report it; found ${inRoutes.length}`);
  assert.match(daemon, /shipReason = NO_SHIP_PATH/, 'and the branch bar');
  assert.match(routes, /this repository has no merge queue, and this machine has no mq\.ps1 configured/, 'and merge says so too');
  assert.match(daemon, /hasMq: this\.opts\.mqScriptPath !== undefined/, 'decided by the daemon\'s own mq setting');
});

test('the Loop switch sits left of preview, on by default, and posts a boolean', async () => {
  // Owner, 2026-09-28: "jedno dugme ... levo od preview-a ... selektovano po defaultu".
  const app = await read('web', 'app.js');
  const loop = app.indexOf('data-act="pill-loop"');
  const preview = app.indexOf('data-act="pill-preview"');
  const ship = app.indexOf('data-act="pill-ship"');
  assert.ok(ship < loop && loop < preview, 'after ship it, immediately before preview');
  assert.match(app.slice(loop - 120, loop + 40), /data-act="pill-loop" data-on="yes"/, 'drawn ON');
  assert.match(app, /loop: true,/, 'the client starts with it on');
  assert.match(app, /JSON\.stringify\(\{ loop: want \}\)/, 'the click sends a boolean to the mode route');
  const daemon = await read('src', 'daemon.ts');
  assert.match(daemon, /hasLoop && typeof b\['loop'\] !== 'boolean'/, 'the route refuses anything but a boolean');
  assert.match(daemon, /loop: kind !== 'commit' && snap\.loop,/, 'the turn runs with the session value -- never on a commit turn');
});

test('the pills sit apart from the send controls', async () => {
  /**
   * Position as a safety property, not a preference. The tool row holds Send;
   * "ship it" living in that row is one slip away from it, and that slip
   * reaches production.
   */
  //
  // Amended 2026-09-24: the pills left the card's corner for the branch bar
  // ABOVE the card (a one-line textarea has no corner to hold them). The
  // property is unchanged and now stronger -- ship it is not merely above the
  // tool row, it is outside the form that holds Send.
  const app = await read('web', 'app.js');
  const bar = app.indexOf('<div class="fo-branch" data-branch>');
  const form = app.indexOf('<form class="fo-composer"');
  const ship = app.indexOf('data-act="pill-ship"');
  assert.notEqual(bar, -1, 'the branch bar exists');
  assert.ok(bar < ship && ship < form, 'ship it sits in the bar, before the form that holds Send');

  const css = await read('web', 'app.css');
  assert.match(css, /\.fo-branch \{[^}]*display: flex/, 'the bar is its own row');
});

test('a submitted job id is required, never assumed', async () => {
  // "Submitted" with no id cannot be followed up afterwards and would read as
  // success. Shared by both submitters so one cannot quietly stop checking.
  const jobq = await read('src', 'jobq.ts');
  assert.match(jobq, /function readJobId/, 'one shared reader');
  const calls = jobq.match(/return readJobId\(text\)/g) ?? [];
  assert.equal(calls.length, 2, `both submitters use it; found ${calls.length}`);
  assert.match(jobq, /submitted but no job id/, 'and a missing id is reported');
});

test('preview and meeting recording are two wordless icons, named on hover in both languages', async () => {
  const app = await read('web', 'app.js');
  const at = app.indexOf('data-act="pill-preview"');
  const pair = app.slice(at, app.indexOf('</div>', at));
  assert.match(pair, /data-meet="start" hidden/, 'the recorder sits right beside preview');
  assert.equal(pair.includes('fo-step-long'), false, 'no words on either');
  assert.ok(app.includes("tr('Record a meeting: transcript and summary', 'Snimi sastanak: zapis i sažetak')"));
  assert.ok(app.includes("tr('Open the preview in the browser', 'Otvori preview u browseru')"));
  const meeting = await read('web', 'meeting.js');
  assert.match(meeting, /startBtn.hidden = false;/, 'shown only where recording is wired');
});

test('commit, merge and ship sit behind one face, and the rail has one row of pills', async () => {
  // Owner, 2026-12-26: one button that opens like the model menu; the face names the next step.
  const app = await read('web', 'app.js');
  const at = app.indexOf('<details class="fo-menu fo-flow" name="fo-menu" data-menu="flow">');
  assert.notEqual(at, -1, 'the one face exists');
  const menu = app.slice(at, app.indexOf('</details>', at));
  const order = ['pill-commit"', 'pill-commit-mode"', 'pill-merge"', 'pill-merge-mode"', 'pill-ship"'].map((a) => menu.indexOf(`data-act="${a}`));
  assert.ok(order.every((x, i) => x !== -1 && (i === 0 || order[i - 1]! < x)), 'commit, merge, ship, in the order the work goes through them');
  // Owner, 2026-12-27: open, all three are seen; the last one is pressable once the merge has landed.
  assert.match(menu, /data-act="pill-ship" disabled/, 'ship it starts greyed, not hidden');
  assert.match(app, /const notYet = dots\?\.ship === 'off';\s*shipBtn\.disabled = !v\.ship\.enabled \|\| notYet \|\| shipping;/);
  assert.ok(at < app.indexOf('<div class="fo-branch-row"'), 'outside the scrolling row, which would clip its panel');
  // The rail: no row for Main Senka, the microphone and the job count; the logo opens Main Senka; pills at the foot.
  assert.equal(/fo-rail-main|data-act="voice-mute"|data-voice-jobs/.test(app), false, 'the row is gone');
  assert.match(app, /<button type="button" class="fo-brand-btn" data-main-senka-entry disabled>/, 'the logo is the way in');
  assert.match(app, /class="fo-rail-pills" data-rail-pills/, 'one row of pills');
  const css = await read('web', 'app.css');
  assert.match(css, /\.fo-rail \.fo-isle-sessions > \.fo-rail-copilot:not\(\.fo-rail-copilot-open\),/, 'a closed segment takes no room');
});

test('TODO -854: "ship it" is one word group on its button, so the button\'s gap never opens between "ship" and "it"', async () => {
  const app = await read('web', 'app.js');
  const at = app.indexOf('data-act="pill-ship"');
  const button = app.slice(at, app.indexOf('</button>', at));
  // The dot, then ONE element holding both words: a flex gap falls between elements, not inside one.
  assert.match(button, /<span class="fo-step-dot" data-ship-dot aria-hidden="true"><\/span><span data-ship-label>ship it<\/span>\s*$/);
});

test('the closed button names the one step the work waits for', async () => {
  // Owner, 2026-12-27: committed and merged work still read "commit - merge"; the button says what to press next.
  const app = (await read('web', 'app.js')).replace(/\r\n/g, '\n');
  const at = app.indexOf('function flowFace(');
  const flowFace = new Function(`${app.slice(at, app.indexOf('\n}\n', at) + 2)}\nreturn flowFace;`)() as
    (b: object | null, v: object, ctx: object) => { text: string; tone: string };
  const v = { merge: { ready: false }, ship: { enabled: true } };
  const ctx = { has: true, err: null, shipping: false };
  const say = (commit: string, merge: string, ship: string, more = {}, verdict = v) => flowFace({ dots: { commit, merge, ship }, ...more }, verdict, ctx);
  assert.deepEqual(say('warn', 'off', 'off'), { text: 'Commit', tone: 'warn' });
  assert.deepEqual(say('ok', 'warn', 'off'), { text: 'Merge', tone: 'warn' });
  assert.deepEqual(say('ok', 'run', 'off'), { text: 'Merging…', tone: 'run' });
  assert.deepEqual(say('ok', 'ok', 'warn'), { text: 'Ship it', tone: 'warn' });
  assert.deepEqual(say('ok', 'ok', 'ok'), { text: 'Live', tone: 'ok' });
  assert.deepEqual(say('ok', 'ok', 'warn', {}, { ...v, ship: { enabled: false } }), { text: 'Merged', tone: 'ok' }, 'never a step that cannot be pressed');
  assert.deepEqual(say('off', 'off', 'off', { state: 'no-work' }), { text: 'No changes', tone: 'off' });
  assert.deepEqual(say('off', 'off', 'off', { state: 'unmeasured' }), { text: 'Commit', tone: 'off' }, 'not measured is never green');
  assert.deepEqual(flowFace({ dots: { commit: 'ok', merge: 'ok', ship: 'warn' } }, v, { ...ctx, shipping: true }), { text: 'Shipping…', tone: 'run' });
  assert.deepEqual(flowFace({ dirty: 2 }, v, ctx), { text: 'Commit', tone: 'warn' }, 'an older daemon without dots');
});
