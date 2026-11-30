/**
 * Approving a blocked action has to start the work again, not just record it.
 *
 * Measured 2026-09-26 on the owner's screen: "Stopped for approval: desktop:
 * read the titles of open windows", the owner pressed Approve, the button said
 * "Approved — send again to continue", and nothing moved. The daemon's
 * /approve only stores the fingerprint; the turn had already ended `blocked`,
 * so no worker was waiting for it. Only a new message starts another turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function approvalActionsSource(): Promise<string> {
  const src = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const at = src.indexOf('  function approvalActions(pending) {');
  assert.ok(at !== -1, 'approvalActions exists');
  const end = src.indexOf('\n  }\n', at);
  return src.slice(at, end);
}

test('the Approve button sends the continuation itself once the approval is saved', async () => {
  const fn = await approvalActionsSource();
  const saved = fn.indexOf('/approve`');
  const resumed = fn.indexOf('await resume(sid);');
  assert.ok(saved !== -1, 'it still saves the approval');
  assert.ok(resumed !== -1, 'it resumes after approving');
  assert.ok(resumed > saved, 'the message goes only AFTER the approval is saved');
  assert.match(fn, /const resume = async \(sid\) => \{[\s\S]*await sayForOwner\(/, 'resuming is a real message');
  assert.doesNotMatch(fn, /'Approved — send again to continue'/, 'the button no longer leaves the owner to do it');
});

test('the approval and the nudge go to the session the card belongs to', async () => {
  // The confirm and the approve POST are both waits long enough to open
  // another session; reading state.sessionId after them sent the approval,
  // or the "run that action" message, to whichever session was open by then.
  const fn = await approvalActionsSource();
  const pinned = fn.indexOf('const sid = state.sessionId;');
  assert.ok(pinned !== -1 && pinned < fn.indexOf('host.confirm('), 'the session is taken before any wait');
  assert.match(fn, /host\.api\(`\/api\/session\/\$\{sid\}\/approve`/, 'the approval goes to that session');
  assert.match(fn, /if \(state\.sessionId !== sid\) \{/, 'no nudge once another session is open');
});

test('a failed resume keeps the approval and offers a retry of the nudge alone', async () => {
  const fn = await approvalActionsSource();
  assert.match(fn, /yes\.textContent = 'Approved — resumed';/, 'success is said, not left at "continuing…"');
  assert.match(fn, /yes\.onclick = \(\) => void resume\(sid\);/, 'the retry re-sends only the message');
  assert.match(fn, /approved, but the session did not resume/);
});

test('the supervisor buttons and the Approve button share one sender', async () => {
  const src = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(src.match(/async function sayForOwner\(text\)/g)?.length, 1, 'one definition');
  assert.match(src, /const say = sayForOwner;/, 'rejectedActions uses it');
});
